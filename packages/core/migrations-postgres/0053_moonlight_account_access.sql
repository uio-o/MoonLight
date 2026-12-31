SET search_path TO octafuse_gateway, public;

ALTER TABLE moonlight_upstream_groups
  ADD COLUMN manual_ratio NUMERIC(18, 8) CHECK (manual_ratio >= 0),
  ADD COLUMN manual_models JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN ignored BOOLEAN NOT NULL DEFAULT FALSE;

-- Discovery items already reference resources, which in turn reference local groups.
-- Keep the explicit group link on the discovery side so the foreign keys stay acyclic.
ALTER TABLE moonlight_discovery_items
  ADD COLUMN local_group_id TEXT UNIQUE,
  ADD FOREIGN KEY (account_id, local_group_id)
    REFERENCES moonlight_upstream_groups(supplier_account_id, id) ON DELETE SET NULL (local_group_id),
  ADD CONSTRAINT moonlight_discovery_local_group_kind CHECK (local_group_id IS NULL OR kind = 'group');

ALTER TABLE moonlight_resources ADD COLUMN key_discovery JSONB;

ALTER TABLE moonlight_discovery_accounts
  ADD COLUMN management_base TEXT,
  ADD COLUMN pending_rotation TEXT,
  ADD COLUMN renewable BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE moonlight_discovery_accounts d SET management_base = s.base_url
FROM moonlight_supplier_accounts a JOIN moonlight_discovery_sites s ON s.provider_id = a.provider_id
WHERE d.account_id = a.id AND d.management_token IS NOT NULL;
