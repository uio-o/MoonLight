SET search_path TO octafuse_gateway, public;

-- A provider may remain as the endpoint source after a resource receives its own credential.
-- Restrict deletion so the ON DELETE CASCADE chain cannot erase mapped resources and history.
ALTER TABLE moonlight_resources
  DROP CONSTRAINT moonlight_resources_credential_ref_fkey,
  ADD CONSTRAINT moonlight_resources_credential_ref_fkey
    FOREIGN KEY (credential_ref) REFERENCES providers(id) ON DELETE RESTRICT;
