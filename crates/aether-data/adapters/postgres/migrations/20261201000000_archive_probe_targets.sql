ALTER TABLE channel_probe_targets ADD COLUMN archived boolean NOT NULL DEFAULT false;
ALTER TABLE channel_probe_targets ADD COLUMN pelican_review_required boolean NOT NULL DEFAULT false;
ALTER TABLE channel_probe_targets ADD CONSTRAINT archived_probe_is_disabled CHECK (NOT archived OR NOT enabled);
DROP TRIGGER disable_model_quiz ON channel_probe_targets;
DROP FUNCTION clear_disabled_quiz();

CREATE OR REPLACE FUNCTION public.pause_following_pelican() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF public.probe_daily_rate(NEW.freq, NEW.interval_n, NEW.week_days) > public.probe_daily_rate(OLD.freq, OLD.interval_n, OLD.week_days) THEN
        IF NEW.kind = 'model' AND NEW.pelican_config->>'source' = 'model' THEN
            NEW.pelican_review_required := true;
        ELSIF NEW.kind = 'channel' THEN
            UPDATE public.channel_probe_targets SET pelican_review_required = true
            WHERE channel_id = NEW.channel_id AND key_id = NEW.key_id AND endpoint_id = NEW.endpoint_id
              AND kind = 'model' AND pelican_config->>'source' = 'channel';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE VIEW public.pelican_target_state AS
SELECT m.id, (m.enabled AND NOT m.pelican_review_required AND m.pelican_config->>'paused'='false') AS active, jsonb_build_object(
    'id', m.id, 'enabled', m.enabled, 'requires_confirmation', m.pelican_review_required, 'channel', m.channel_id, 'key', m.key_id,
    'endpoint', m.endpoint_id, 'model', m.model_name, 'config', m.pelican_config,
    'model_schedule', jsonb_build_object('freq',m.freq,'interval_n',m.interval_n,'at_time',m.at_time,'week_days',m.week_days,'offset_minutes',m.offset_minutes),
    'channel_schedule', CASE WHEN c.enabled THEN jsonb_build_object('freq',c.freq,'interval_n',c.interval_n,'at_time',c.at_time,'week_days',c.week_days,'offset_minutes',c.offset_minutes) END,
    'last_claim', floor(extract(epoch FROM claim.claimed_at))::bigint, 'claim_id', claim.run_id
) AS state
FROM public.channel_probe_targets m
LEFT JOIN public.channel_probe_targets c ON c.kind = 'channel' AND (c.channel_id,c.key_id,c.endpoint_id) = (m.channel_id,m.key_id,m.endpoint_id)
LEFT JOIN public.pelican_generation_claims claim ON (claim.channel_id,claim.model_name) = (m.channel_id,m.model_name)
WHERE m.kind = 'model';
