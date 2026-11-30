ALTER TABLE public.channel_probe_runs ADD COLUMN pelican_svg bytea
    CHECK (pelican_svg IS NULL OR (kind = 'pelican' AND octet_length(pelican_svg) <= 131072));

ALTER TABLE public.channel_probe_targets ADD COLUMN pelican_config jsonb;

CREATE TABLE public.pelican_generation_claims (
    channel_id varchar(64) NOT NULL,
    model_name varchar(255) NOT NULL,
    claimed_at timestamptz NOT NULL,
    run_id varchar(64) NOT NULL,
    dispatched boolean NOT NULL DEFAULT false,
    PRIMARY KEY (channel_id, model_name)
);

CREATE FUNCTION public.probe_daily_rate(freq text, step integer, days text)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE lower(trim(freq)) WHEN 'min' THEN 1440.0 / greatest(step, 1)
                     WHEN 'minute' THEN 1440.0 / greatest(step, 1)
                     WHEN 'minutes' THEN 1440.0 / greatest(step, 1)
                     WHEN 'hours' THEN 24.0 / greatest(step, 1)
                     WHEN 'daily' THEN 1.0
                     WHEN 'weekly' THEN (SELECT greatest(count(DISTINCT trim(day)), 1) FROM unnest(string_to_array(days, ',')) day WHERE trim(day) IN ('1','2','3','4','5','6','7')) / 7.0
                     WHEN 'hour' THEN 24.0 / greatest(step, 1)
                     WHEN 'day' THEN 1.0
                     WHEN 'week' THEN (SELECT greatest(count(DISTINCT trim(day)), 1) FROM unnest(string_to_array(days, ',')) day WHERE trim(day) IN ('1','2','3','4','5','6','7')) / 7.0
                     ELSE 1440.0 END
$$;

CREATE FUNCTION public.pause_following_pelican() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.enabled AND NOT NEW.enabled AND NEW.kind = 'model' THEN
        NEW.pelican_config := NULL;
    END IF;
    IF public.probe_daily_rate(NEW.freq, NEW.interval_n, NEW.week_days) > public.probe_daily_rate(OLD.freq, OLD.interval_n, OLD.week_days) OR (OLD.enabled AND NOT NEW.enabled) THEN
        IF NEW.kind = 'model' AND NEW.pelican_config->>'source' = 'model' THEN
            NEW.pelican_config := NEW.pelican_config || '{"paused":true}'::jsonb;
        ELSIF NEW.kind = 'channel' THEN
            UPDATE public.channel_probe_targets SET pelican_config = pelican_config || '{"paused":true}'::jsonb
            WHERE channel_id = NEW.channel_id AND key_id = NEW.key_id AND endpoint_id = NEW.endpoint_id
              AND kind = 'model' AND pelican_config->>'source' = 'channel';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER invalidate_pelican_consent BEFORE UPDATE OF enabled, freq, interval_n, week_days
ON public.channel_probe_targets FOR EACH ROW EXECUTE FUNCTION public.pause_following_pelican();

CREATE VIEW public.pelican_target_state AS
SELECT m.id, (m.enabled AND m.pelican_config->>'paused'='false') AS active, jsonb_build_object(
    'id', m.id, 'enabled', m.enabled, 'channel', m.channel_id, 'key', m.key_id,
    'endpoint', m.endpoint_id, 'model', m.model_name, 'config', m.pelican_config,
    'model_schedule', jsonb_build_object('freq',m.freq,'interval_n',m.interval_n,'at_time',m.at_time,'week_days',m.week_days,'offset_minutes',m.offset_minutes),
    'channel_schedule', CASE WHEN c.enabled THEN jsonb_build_object('freq',c.freq,'interval_n',c.interval_n,'at_time',c.at_time,'week_days',c.week_days,'offset_minutes',c.offset_minutes) END,
    'last_claim', floor(extract(epoch FROM claim.claimed_at))::bigint, 'claim_id', claim.run_id
) AS state
FROM public.channel_probe_targets m
LEFT JOIN public.channel_probe_targets c ON c.kind = 'channel' AND (c.channel_id,c.key_id,c.endpoint_id) = (m.channel_id,m.key_id,m.endpoint_id)
LEFT JOIN public.pelican_generation_claims claim ON (claim.channel_id,claim.model_name) = (m.channel_id,m.model_name)
WHERE m.kind = 'model';
