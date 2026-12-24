-- MoonLight user/group/key authorization and auditable billing extensions.
SET search_path TO octafuse_gateway, public;

ALTER TABLE moonlight_gateway_groups
  ADD COLUMN IF NOT EXISTS billing_mode TEXT NOT NULL DEFAULT 'model_price'
    CHECK (billing_mode IN ('model_price', 'upstream_cost')),
  ADD COLUMN IF NOT EXISTS billing_multiplier NUMERIC(18, 8) NOT NULL DEFAULT 1
    CHECK (billing_multiplier >= 0),
  ADD COLUMN IF NOT EXISTS break_even_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE moonlight_resources
  ADD COLUMN IF NOT EXISTS cost_multiplier NUMERIC(18, 8) NOT NULL DEFAULT 1
    CHECK (cost_multiplier >= 0);

ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS moonlight_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS moonlight_group_id TEXT REFERENCES moonlight_gateway_groups(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS moonlight_model_access_mode TEXT NOT NULL DEFAULT 'all'
    CHECK (moonlight_model_access_mode IN ('all', 'allowlist', 'denylist')),
  ADD COLUMN IF NOT EXISTS moonlight_model_ids JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(moonlight_model_ids) = 'array');

CREATE TABLE IF NOT EXISTS moonlight_user_group_authorizations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  gateway_group_id TEXT NOT NULL REFERENCES moonlight_gateway_groups(id) ON DELETE CASCADE,
  granted_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, gateway_group_id)
);

CREATE INDEX IF NOT EXISTS idx_moonlight_keys_group ON api_keys(moonlight_group_id, status);
CREATE INDEX IF NOT EXISTS idx_moonlight_user_group_authorizations_group
  ON moonlight_user_group_authorizations(gateway_group_id, user_id);

-- A request id is the idempotency key. Cost, user charge, and cash received are separate facts.
CREATE TABLE IF NOT EXISTS moonlight_settlements (
  request_id TEXT PRIMARY KEY REFERENCES api_key_request_logs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  gateway_group_id TEXT REFERENCES moonlight_gateway_groups(id) ON DELETE SET NULL,
  upstream_cost NUMERIC(18, 6) NOT NULL DEFAULT 0 CHECK (upstream_cost >= 0),
  user_charge NUMERIC(18, 6) NOT NULL DEFAULT 0 CHECK (user_charge >= 0),
  cash_income NUMERIC(18, 6) NOT NULL DEFAULT 0 CHECK (cash_income >= 0),
  currency TEXT NOT NULL,
  calculation_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS moonlight_cash_ledger (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT REFERENCES moonlight_settlements(request_id) ON DELETE SET NULL,
  entry_kind TEXT NOT NULL CHECK (entry_kind IN ('cash_received', 'refund')),
  amount NUMERIC(18, 6) NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL,
  external_ref TEXT,
  actor_id TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uk_moonlight_cash_external_ref
  ON moonlight_cash_ledger(external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_moonlight_settlements_user_time
  ON moonlight_settlements(user_id, settled_at DESC);
CREATE INDEX IF NOT EXISTS idx_moonlight_cash_user_time
  ON moonlight_cash_ledger(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS moonlight_admin_audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  before_state JSONB,
  after_state JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_moonlight_admin_audit_subject_time
  ON moonlight_admin_audit_logs(subject_type, subject_id, created_at DESC);
