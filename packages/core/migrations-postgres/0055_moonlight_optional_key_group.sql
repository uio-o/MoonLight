SET search_path TO octafuse_gateway, public;

-- A callable key can be used before its upstream group is known.
ALTER TABLE moonlight_resources
  DROP CONSTRAINT resource_group_kind,
  ADD CONSTRAINT resource_group_kind CHECK (
    resource_kind <> 'authorized_account' OR upstream_group_id IS NULL
  );
