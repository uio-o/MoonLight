SET search_path TO octafuse_gateway, public;

-- Same JSON shape as models.pricing_profile. A NULL override uses the exact catalogue ID.
ALTER TABLE moonlight_gateway_models ADD COLUMN IF NOT EXISTS pricing_profile TEXT;
ALTER TABLE moonlight_resource_model_mappings ADD COLUMN IF NOT EXISTS upstream_pricing_profile TEXT;
ALTER TABLE moonlight_gateway_groups ADD COLUMN IF NOT EXISTS sticky_idle_ttl_seconds INTEGER
  NOT NULL DEFAULT 3600 CHECK (sticky_idle_ttl_seconds > 0);

-- NULL is unknown. An explicit free price is still recorded as zero.
ALTER TABLE moonlight_settlements ALTER COLUMN upstream_cost DROP NOT NULL;
CREATE INDEX IF NOT EXISTS ml_settlement_affinity ON moonlight_settlements
  (gateway_group_id, user_id, (calculation_snapshot->>'affinity'), settled_at DESC)
  WHERE calculation_snapshot->>'status' = 'success';

-- Record the binding change in the same transaction, including changes made outside the console.
CREATE OR REPLACE FUNCTION octafuse_gateway.audit_moonlight_key_group() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO octafuse_gateway.user_audit_logs
    (id, user_id, api_key_id, event_type, source, change_payload)
  VALUES (gen_random_uuid()::text, NEW.user_id, NEW.id, 'moonlight_key_group_changed', 'moonlight',
    json_build_object('previous_group_id', OLD.moonlight_group_id, 'group_id', NEW.moonlight_group_id)::text);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS moonlight_key_group_audit ON api_keys;
CREATE TRIGGER moonlight_key_group_audit AFTER UPDATE OF moonlight_group_id ON api_keys
  FOR EACH ROW WHEN (OLD.moonlight_group_id IS DISTINCT FROM NEW.moonlight_group_id)
  EXECUTE FUNCTION octafuse_gateway.audit_moonlight_key_group();
