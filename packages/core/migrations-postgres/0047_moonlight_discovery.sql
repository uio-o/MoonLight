SET search_path TO octafuse_gateway, public;

-- The management target is pinned separately from mutable inference endpoints.
CREATE TABLE moonlight_discovery_sites (
  provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
  base_url TEXT NOT NULL
);

CREATE TABLE moonlight_discovery_accounts (
  account_id TEXT PRIMARY KEY REFERENCES moonlight_supplier_accounts(id) ON DELETE CASCADE,
  management_token TEXT,
  subject TEXT,
  summary JSONB,
  snapshot_id TEXT,
  attempt_id TEXT NOT NULL,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  running BOOLEAN NOT NULL DEFAULT TRUE,
  failure JSONB
);

-- Model IDs are scoped to their group. Key IDs survive changes to their binding.
CREATE TABLE moonlight_discovery_items (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  account_id TEXT NOT NULL REFERENCES moonlight_discovery_accounts(account_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('group','key','model')),
  external_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  group_key TEXT,
  metadata JSONB NOT NULL,
  first_snapshot TEXT NOT NULL,
  last_snapshot TEXT NOT NULL,
  removed_at TIMESTAMPTZ,
  ignored BOOLEAN NOT NULL DEFAULT FALSE,
  resource_id TEXT UNIQUE REFERENCES moonlight_resources(id) ON DELETE SET NULL,
  linked_group_key TEXT,
  UNIQUE (account_id, kind, scope, external_id),
  CHECK (resource_id IS NULL OR kind = 'key'),
  CHECK (NOT ignored OR kind = 'group')
);
CREATE INDEX moonlight_discovery_group_items ON moonlight_discovery_items(account_id, group_key, kind);
