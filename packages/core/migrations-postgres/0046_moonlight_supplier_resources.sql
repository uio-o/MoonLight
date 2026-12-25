SET search_path TO octafuse_gateway, public;

-- New accounts inherit protocol endpoints. Preserve existing discovery URLs.
ALTER TABLE moonlight_supplier_accounts ALTER COLUMN base_url DROP NOT NULL;
ALTER TABLE moonlight_upstream_groups ADD UNIQUE (supplier_account_id, id);
ALTER TABLE moonlight_resources
  ADD COLUMN resource_kind TEXT NOT NULL DEFAULT 'legacy'
    CHECK (resource_kind IN ('legacy', 'api_key', 'authorized_account')),
  ADD CONSTRAINT resource_group_kind CHECK (
    resource_kind = 'legacy' OR (resource_kind = 'api_key') = (upstream_group_id IS NOT NULL)
  ),
  DROP CONSTRAINT moonlight_resources_upstream_group_id_fkey;

-- Quarantine invalid links before enforcing ownership. Never infer account authorization.
UPDATE moonlight_resources r SET upstream_group_id = NULL, status = 'disabled'
WHERE upstream_group_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM moonlight_upstream_groups g WHERE g.id = r.upstream_group_id AND g.supplier_account_id = r.supplier_account_id
);
UPDATE moonlight_resources r SET credential_ref = NULL, status = 'disabled'
WHERE credential_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM providers p WHERE p.id = r.credential_ref);
ALTER TABLE moonlight_resources
  ADD FOREIGN KEY (supplier_account_id, upstream_group_id)
    REFERENCES moonlight_upstream_groups(supplier_account_id, id) ON DELETE CASCADE,
  ADD FOREIGN KEY (credential_ref) REFERENCES providers(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX moonlight_one_direct_account ON moonlight_resources(supplier_account_id)
  WHERE resource_kind = 'authorized_account';
CREATE INDEX moonlight_provider_credentials ON moonlight_resources(credential_ref);

CREATE TABLE moonlight_resource_credentials (
  resource_id TEXT PRIMARY KEY REFERENCES moonlight_resources(id) ON DELETE CASCADE,
  api_key TEXT NOT NULL CHECK (btrim(api_key) <> '')
);

-- Persist the group/model pair independently of the last resource. Either edge can be added first.
CREATE TABLE moonlight_group_models (
  gateway_group_id TEXT NOT NULL REFERENCES moonlight_gateway_groups(id) ON DELETE CASCADE,
  gateway_model_id TEXT NOT NULL REFERENCES moonlight_gateway_models(id) ON DELETE CASCADE,
  PRIMARY KEY (gateway_group_id, gateway_model_id)
);
INSERT INTO moonlight_group_models
SELECT DISTINCT gr.gateway_group_id, m.gateway_model_id FROM octafuse_gateway.moonlight_gateway_group_resources gr
JOIN octafuse_gateway.moonlight_resource_model_mappings m USING (resource_id);

CREATE FUNCTION moonlight_keep_group_models() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO octafuse_gateway.moonlight_group_models
  SELECT gr.gateway_group_id, m.gateway_model_id FROM octafuse_gateway.moonlight_gateway_group_resources gr
  JOIN octafuse_gateway.moonlight_resource_model_mappings m USING (resource_id)
  WHERE gr.resource_id = NEW.resource_id ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER keep_group_models AFTER INSERT OR UPDATE OF gateway_group_id, resource_id
  ON octafuse_gateway.moonlight_gateway_group_resources FOR EACH ROW EXECUTE FUNCTION moonlight_keep_group_models();
CREATE TRIGGER keep_mapped_models AFTER INSERT OR UPDATE OF gateway_model_id, resource_id
  ON octafuse_gateway.moonlight_resource_model_mappings FOR EACH ROW EXECUTE FUNCTION moonlight_keep_group_models();
