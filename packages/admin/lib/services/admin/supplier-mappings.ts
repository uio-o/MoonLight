import type { GatewayRepositories } from '@octafuse/core';
import { badRequest, notFound } from './errors';

type PgClient = Extract<GatewayRepositories['client'], { driver: 'postgres' }> ;

function requiredText(value: unknown, field: string, limit: number): string {
	if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
		throw badRequest(`Invalid ${field}`);
	}
	return value.trim();
}

export async function listSupplierMappings(client: PgClient, site: string, resourceId: string) {
	return client.raw.begin('isolation level repeatable read read only', async sql => {
		const [resource] = await sql`SELECT r.id FROM octafuse_gateway.moonlight_resources r
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			WHERE r.id = ${resourceId} AND a.provider_id = ${site}`;
		if (!resource) throw notFound('Supplier resource not found');
		const models = await sql`SELECT id, name FROM octafuse_gateway.moonlight_gateway_models WHERE enabled ORDER BY name, id`;
		const mappings = await sql`SELECT m.id, m.gateway_model_id, gm.name AS gateway_model_name, m.upstream_model_name,
			m.upstream_protocol, m.enabled, m.updated_at,
			(SELECT count(DISTINCT gm_ref.gateway_group_id)::int
			 FROM octafuse_gateway.moonlight_group_models gm_ref
			 JOIN octafuse_gateway.moonlight_effective_group_model_resources gr
				ON gr.gateway_group_id = gm_ref.gateway_group_id AND gr.gateway_model_id = gm_ref.gateway_model_id AND gr.resource_id = m.resource_id AND gr.enabled
			 WHERE gm_ref.gateway_model_id = m.gateway_model_id) AS group_reference_count,
			(SELECT COALESCE(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name) ORDER BY g.name, g.id), '[]'::jsonb)
			 FROM octafuse_gateway.moonlight_group_models gm_ref
			 JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = gm_ref.gateway_group_id
			 JOIN octafuse_gateway.moonlight_effective_group_model_resources gr
				ON gr.gateway_group_id = g.id AND gr.gateway_model_id = gm_ref.gateway_model_id AND gr.resource_id = m.resource_id AND gr.enabled
			 WHERE gm_ref.gateway_model_id = m.gateway_model_id) AS groups
			FROM octafuse_gateway.moonlight_resource_model_mappings m
			JOIN octafuse_gateway.moonlight_gateway_models gm ON gm.id = m.gateway_model_id
			WHERE m.resource_id = ${resourceId} ORDER BY gm.name, m.upstream_model_name, m.id`;
		return { models, mappings };
	});
}

export async function saveSupplierMapping(client: PgClient, site: string, actor: string, resourceId: string, data: unknown) {
	if (!data || typeof data !== 'object' || Array.isArray(data)) throw badRequest('Invalid input');
	const body = data as Record<string, unknown>;
	if (Object.keys(body).some(key => !['gateway_model_id', 'upstream_model_name', 'upstream_protocol', 'enabled'].includes(key))) throw badRequest('Unknown field');
	const modelId = requiredText(body.gateway_model_id, 'gateway_model_id', 160);
	const upstream = requiredText(body.upstream_model_name, 'upstream_model_name', 256);
	const protocol = requiredText(body.upstream_protocol, 'upstream_protocol', 32);
	if (!['openai', 'anthropic', 'gemini'].includes(protocol)) throw badRequest('Invalid upstream_protocol');
	if (typeof body.enabled !== 'boolean') throw badRequest('Invalid enabled');
	const enabled = body.enabled;
	return client.raw.begin(async sql => {
		const [resource] = await sql`SELECT r.id FROM octafuse_gateway.moonlight_resources r
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			WHERE r.id = ${resourceId} AND a.provider_id = ${site} FOR UPDATE OF r`;
		if (!resource) throw notFound('Supplier resource not found');
		// Serialize mapping creation with the catalogue-delete trigger on this model row.
		const [model] = await sql`SELECT id FROM octafuse_gateway.moonlight_gateway_models
			WHERE id = ${modelId} AND enabled FOR UPDATE`;
		if (!model) throw notFound('Gateway model not found');
		const [before] = await sql`SELECT id, enabled FROM octafuse_gateway.moonlight_resource_model_mappings
			WHERE resource_id = ${resourceId} AND gateway_model_id = ${modelId}
				AND upstream_model_name = ${upstream} AND upstream_protocol = ${protocol} FOR UPDATE`;
		const [mapping] = await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
			(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, enabled)
			VALUES (${crypto.randomUUID()}, ${resourceId}, ${modelId}, ${upstream}, ${protocol}, ${enabled})
			ON CONFLICT (resource_id, gateway_model_id, upstream_model_name, upstream_protocol) DO UPDATE
			SET enabled = EXCLUDED.enabled, updated_at = NOW() RETURNING id, gateway_model_id, upstream_model_name, upstream_protocol, enabled, updated_at`;
		await sql`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs
			(id, actor_id, action, subject_type, subject_id, before_state, after_state)
			VALUES (${crypto.randomUUID()}, ${actor}, 'supplier.mapping.save', 'resource_model_mapping', ${mapping.id},
			${before ? JSON.stringify(before) : null}::text::jsonb,
			${JSON.stringify({ site, resource_id: resourceId, ...mapping })}::text::jsonb)`;
		return mapping;
	});
}

export async function disableSupplierMapping(client: PgClient, site: string, actor: string, resourceId: string, mappingId: string) {
	return client.raw.begin(async sql => {
		const [mapping] = await sql`SELECT m.id, m.gateway_model_id, m.upstream_model_name, m.upstream_protocol, m.enabled
			FROM octafuse_gateway.moonlight_resource_model_mappings m
			JOIN octafuse_gateway.moonlight_resources r ON r.id = m.resource_id
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			WHERE m.id = ${mappingId} AND m.resource_id = ${resourceId} AND a.provider_id = ${site} FOR UPDATE OF m`;
		if (!mapping) throw notFound('Mapping not found');
		const groups = await sql`SELECT g.id, g.name FROM octafuse_gateway.moonlight_group_models gm_ref
			JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = gm_ref.gateway_group_id
			JOIN octafuse_gateway.moonlight_effective_group_model_resources gr
				ON gr.gateway_group_id = g.id AND gr.gateway_model_id = gm_ref.gateway_model_id AND gr.resource_id = ${resourceId} AND gr.enabled
			WHERE gm_ref.gateway_model_id = ${mapping.gateway_model_id} ORDER BY g.name, g.id`;
		if (mapping.enabled) {
			await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET enabled = FALSE, updated_at = NOW() WHERE id = ${mappingId}`;
			await sql`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs
				(id, actor_id, action, subject_type, subject_id, before_state, after_state)
				VALUES (${crypto.randomUUID()}, ${actor}, 'supplier.mapping.disable', 'resource_model_mapping', ${mappingId},
				${JSON.stringify(mapping)}::text::jsonb, ${JSON.stringify({ ...mapping, enabled: false, site, resource_id: resourceId })}::text::jsonb)`;
		}
		return { ...mapping, enabled: false, group_reference_count: groups.length, groups };
	});
}
