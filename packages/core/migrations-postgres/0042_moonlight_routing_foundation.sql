-- MoonLight phase one routing foundation. Existing OctaFuse provider and route tables remain intact.
SET search_path TO octafuse_gateway, public;

CREATE TABLE IF NOT EXISTS moonlight_supplier_accounts (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('new_api', 'sub2api', 'custom')),
  base_url TEXT NOT NULL,
  credential_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'error')),
  last_discovered_at TIMESTAMPTZ,
  last_discovery_status TEXT CHECK (last_discovery_status IS NULL OR last_discovery_status IN ('success', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider_id, name)
);

CREATE TABLE IF NOT EXISTS moonlight_upstream_groups (
  id TEXT PRIMARY KEY,
  supplier_account_id TEXT NOT NULL REFERENCES moonlight_supplier_accounts(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (supplier_account_id, external_id)
);

CREATE TABLE IF NOT EXISTS moonlight_resources (
  id TEXT PRIMARY KEY,
  supplier_account_id TEXT NOT NULL REFERENCES moonlight_supplier_accounts(id) ON DELETE CASCADE,
  upstream_group_id TEXT REFERENCES moonlight_upstream_groups(id) ON DELETE SET NULL,
  external_id TEXT NOT NULL,
  name TEXT NOT NULL,
  credential_ref TEXT,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'unhealthy')),
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (supplier_account_id, external_id)
);

CREATE TABLE IF NOT EXISTS moonlight_gateway_models (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS moonlight_resource_model_mappings (
  id TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL REFERENCES moonlight_resources(id) ON DELETE CASCADE,
  gateway_model_id TEXT NOT NULL REFERENCES moonlight_gateway_models(id) ON DELETE CASCADE,
  upstream_model_name TEXT NOT NULL,
  upstream_protocol TEXT NOT NULL,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (resource_id, gateway_model_id, upstream_model_name, upstream_protocol)
);

CREATE TABLE IF NOT EXISTS moonlight_gateway_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  selection_strategy TEXT NOT NULL DEFAULT 'priority' CHECK (selection_strategy IN ('priority', 'weighted', 'sticky_priority')),
  prefer_request_protocol BOOLEAN NOT NULL DEFAULT TRUE,
  -- PRD 1.2 R4：新建分组两项默认开启。
  allow_protocol_conversion BOOLEAN NOT NULL DEFAULT TRUE,
  policy_version INTEGER NOT NULL DEFAULT 1 CHECK (policy_version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS moonlight_gateway_group_resources (
  gateway_group_id TEXT NOT NULL REFERENCES moonlight_gateway_groups(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL REFERENCES moonlight_resources(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL DEFAULT 0 CHECK (priority >= 0),
  weight INTEGER NOT NULL DEFAULT 1 CHECK (weight > 0),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (gateway_group_id, resource_id)
);

CREATE INDEX IF NOT EXISTS idx_moonlight_resources_group ON moonlight_resources(upstream_group_id, status);
CREATE INDEX IF NOT EXISTS idx_moonlight_mapping_model ON moonlight_resource_model_mappings(gateway_model_id, enabled);
CREATE INDEX IF NOT EXISTS idx_moonlight_group_resources_order ON moonlight_gateway_group_resources(gateway_group_id, enabled, priority, resource_id);
