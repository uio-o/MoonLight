-- The shared OctaFuse model catalogue is the source for gateway model identities.
SET search_path TO octafuse_gateway, public;

-- Keep existing MoonLight names intact. A pre-existing custom name can collide with
-- a shared catalogue model ID, so allocate a deterministic unique display name.
CREATE OR REPLACE FUNCTION octafuse_gateway.moonlight_catalog_model_name(model_id TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  candidate TEXT := model_id;
  suffix INTEGER := 0;
BEGIN
  -- A transaction-level advisory lock serializes the check-and-insert name allocation.
  PERFORM pg_advisory_xact_lock(80480048);
  LOOP
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM octafuse_gateway.moonlight_gateway_models existing
      WHERE existing.name = candidate AND existing.id <> model_id
    ) AND NOT EXISTS (
      SELECT 1 FROM octafuse_gateway.models catalog
      WHERE catalog.id = candidate AND catalog.id <> model_id
    );
    suffix := suffix + 1;
    candidate := model_id || ' [catalog ' || suffix || ']';
  END LOOP;
  RETURN candidate;
END;
$$;

INSERT INTO moonlight_gateway_models (id, name)
SELECT id, octafuse_gateway.moonlight_catalog_model_name(id) FROM models
ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION octafuse_gateway.moonlight_register_catalog_model() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name)
  VALUES (NEW.id, octafuse_gateway.moonlight_catalog_model_name(NEW.id))
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS moonlight_register_catalog_model ON models;
CREATE TRIGGER moonlight_register_catalog_model
  AFTER INSERT ON models
  FOR EACH ROW EXECUTE FUNCTION octafuse_gateway.moonlight_register_catalog_model();

-- Model deletion runs through the shared catalogue. Re-check references after it
-- has acquired the gateway-model row lock so a concurrent mapping cannot cascade away.
CREATE OR REPLACE FUNCTION octafuse_gateway.moonlight_protect_referenced_model() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM octafuse_gateway.moonlight_resource_model_mappings WHERE gateway_model_id = OLD.id)
    OR EXISTS (SELECT 1 FROM octafuse_gateway.moonlight_group_models WHERE gateway_model_id = OLD.id) THEN
    RAISE EXCEPTION 'MoonLight gateway model % is still referenced', OLD.id
      USING ERRCODE = '23503', CONSTRAINT = 'moonlight_gateway_model_referenced';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS moonlight_protect_referenced_model ON moonlight_gateway_models;
CREATE TRIGGER moonlight_protect_referenced_model
  BEFORE DELETE ON moonlight_gateway_models
  FOR EACH ROW EXECUTE FUNCTION octafuse_gateway.moonlight_protect_referenced_model();

CREATE OR REPLACE FUNCTION octafuse_gateway.moonlight_remove_catalog_model() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = OLD.id;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS moonlight_remove_catalog_model ON models;
CREATE TRIGGER moonlight_remove_catalog_model
  AFTER DELETE ON models
  FOR EACH ROW EXECUTE FUNCTION octafuse_gateway.moonlight_remove_catalog_model();
