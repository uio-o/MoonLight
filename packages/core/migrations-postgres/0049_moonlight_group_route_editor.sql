SET search_path TO octafuse_gateway, public;

-- Keep legacy group-wide attachments for unedited groups. Once converted, even an
-- explicitly empty route must not inherit those attachments or future mappings.
ALTER TABLE moonlight_gateway_groups ADD COLUMN model_routing_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE moonlight_group_models
  ADD COLUMN prefer_request_protocol BOOLEAN,
  ADD COLUMN allow_protocol_conversion BOOLEAN,
  ADD COLUMN sticky_enabled BOOLEAN,
  ADD COLUMN sticky_idle_ttl_seconds INTEGER CHECK (sticky_idle_ttl_seconds BETWEEN 1 AND 86400),
  ADD COLUMN tier_strategies JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(tier_strategies) = 'object');

CREATE TABLE moonlight_group_model_resources (
  gateway_group_id TEXT NOT NULL,
  gateway_model_id TEXT NOT NULL,
  resource_id TEXT NOT NULL REFERENCES moonlight_resources(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL CHECK (priority >= 0),
  position INTEGER NOT NULL CHECK (position >= 0),
  weight INTEGER NOT NULL CHECK (weight > 0),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (gateway_group_id, gateway_model_id, resource_id),
  FOREIGN KEY (gateway_group_id, gateway_model_id)
    REFERENCES moonlight_group_models(gateway_group_id, gateway_model_id) ON DELETE CASCADE
);
CREATE INDEX moonlight_group_model_resources_reverse ON moonlight_group_model_resources(resource_id, gateway_model_id);

CREATE VIEW moonlight_effective_group_model_resources AS
  SELECT gr.gateway_group_id, gr.gateway_model_id, gr.resource_id, gr.priority, gr.position, gr.weight, gr.enabled
  FROM moonlight_group_model_resources gr
  JOIN moonlight_gateway_groups g ON g.id = gr.gateway_group_id AND g.model_routing_enabled
  UNION ALL
  SELECT gr.gateway_group_id, m.gateway_model_id, gr.resource_id, gr.priority, 0, gr.weight, gr.enabled
  FROM moonlight_gateway_group_resources gr
  JOIN moonlight_gateway_groups g ON g.id = gr.gateway_group_id AND NOT g.model_routing_enabled
  JOIN (SELECT DISTINCT resource_id, gateway_model_id FROM moonlight_resource_model_mappings) m USING (resource_id);

CREATE OR REPLACE FUNCTION moonlight_keep_group_models() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO octafuse_gateway.moonlight_group_models (gateway_group_id, gateway_model_id)
  SELECT gr.gateway_group_id, m.gateway_model_id FROM octafuse_gateway.moonlight_gateway_group_resources gr
  JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = gr.gateway_group_id AND NOT g.model_routing_enabled
  JOIN octafuse_gateway.moonlight_resource_model_mappings m USING (resource_id)
  WHERE gr.resource_id = NEW.resource_id ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TABLE moonlight_group_route_receipts (
  request_id UUID PRIMARY KEY,
  actor_id TEXT NOT NULL,
  group_id TEXT NOT NULL REFERENCES moonlight_gateway_groups(id) ON DELETE CASCADE,
  policy_version INTEGER NOT NULL,
  request_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
