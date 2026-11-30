ALTER TABLE public.channel_probe_runs DROP CONSTRAINT channel_probe_runs_check;
ALTER TABLE public.channel_probe_runs ADD CONSTRAINT channel_probe_runs_pelican_kind_check
    CHECK (pelican_svg IS NULL OR kind = 'pelican');

CREATE INDEX idx_channel_probe_runs_pelican_expiry
    ON public.channel_probe_runs (created_at_unix_secs) WHERE pelican_svg IS NOT NULL;
