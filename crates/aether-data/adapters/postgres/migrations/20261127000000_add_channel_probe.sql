-- Channel health probes. Two independent questions per channel, deliberately
-- kept apart because they fail for different reasons and cost different money:
--
--   kind = 'channel'  one fixed GET of the upstream model list. Answers "is this
--                    key still accepted and is this endpoint still alive". Names
--                    no model, so it cannot tell you whether a model can generate.
--   kind = 'model'    one fixed "reply with OK only" round trip. Answers "can this
--                    model actually produce output for me" - routing, model
--                    resolution, capacity, quota and token emission all get
--                    exercised. There is no light/deep mode: a model list already
--                    answers the cheap question, so a second cheap mode buys
--                    nothing.
--
-- Cadence is stored per target rather than globally. Four tiers
-- (min / hour / day / week) with a per-target minute offset, so that targets
-- sharing a dense cadence do not all fire on :00 and :30 and stampede the
-- upstream into rate limiting the probe itself.
--
-- Run stamps are unix seconds, matching the other worker-owned run tables. The
-- scheduler compares stamps, never wall-clock dates, so no timezone conversion
-- happens on the hot path.
CREATE TABLE IF NOT EXISTS public.channel_probe_targets (
    id character varying(64) PRIMARY KEY,
    kind character varying(16) NOT NULL,
    channel_id character varying(64) NOT NULL,
    key_id character varying(64) NOT NULL,
    endpoint_id character varying(64) NOT NULL,
    model_name character varying(255),
    enabled boolean NOT NULL DEFAULT true,
    freq character varying(8) NOT NULL DEFAULT 'hour',
    interval_n integer NOT NULL DEFAULT 1,
    at_time character varying(5) NOT NULL DEFAULT '18:00',
    week_days character varying(32) NOT NULL DEFAULT '1',
    offset_minutes integer NOT NULL DEFAULT 0,
    probe_message text NOT NULL DEFAULT '请只回复 OK',
    last_run_at_unix_secs bigint,
    last_status character varying(16),
    last_latency_ms bigint,
    last_status_code integer,
    last_reason text,
    consecutive_failures integer NOT NULL DEFAULT 0,
    created_at_unix_secs bigint NOT NULL,
    updated_at_unix_secs bigint NOT NULL
);

-- A model-level target is scoped by model name; a channel-level target is not,
-- and two channel rows for the same triple would race each other.
--
-- `NULLS NOT DISTINCT` is load-bearing, not decoration. A plain unique index
-- treats NULL as distinct from NULL in PostgreSQL, so every sync pass would
-- insert a *fresh* channel row for the same (channel, key, endpoint) triple —
-- the insert mints a new id each time, so nothing would ever conflict, and the
-- target table would grow by one row per channel per five minutes. With
-- `NULLS NOT DISTINCT` a NULL model_name conflicts with a NULL model_name, which
-- is exactly the semantics `StoredChannelProbeTarget::scope_key` already
-- expresses in Rust. Requires PostgreSQL 15+; the project floor is 15.19.
CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_probe_targets_scope
    ON public.channel_probe_targets (kind, channel_id, key_id, endpoint_id, model_name)
    NULLS NOT DISTINCT;
CREATE INDEX IF NOT EXISTS idx_channel_probe_targets_due
    ON public.channel_probe_targets (kind, enabled, last_run_at_unix_secs);

CREATE TABLE IF NOT EXISTS public.channel_probe_runs (
    id character varying(64) PRIMARY KEY,
    target_id character varying(64) NOT NULL REFERENCES public.channel_probe_targets(id) ON DELETE CASCADE,
    kind character varying(16) NOT NULL,
    channel_id character varying(64) NOT NULL,
    key_id character varying(64) NOT NULL,
    endpoint_id character varying(64) NOT NULL,
    model_name character varying(255),
    status character varying(16) NOT NULL,
    trigger_source character varying(16) NOT NULL DEFAULT 'schedule',
    latency_ms bigint,
    status_code integer,
    reason text,
    detail_json jsonb,
    created_at_unix_secs bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_channel_probe_runs_target
    ON public.channel_probe_runs (target_id, created_at_unix_secs DESC);
CREATE INDEX IF NOT EXISTS idx_channel_probe_runs_channel
    ON public.channel_probe_runs (channel_id, kind, created_at_unix_secs DESC);
