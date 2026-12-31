import { moonlightEndpoints, usableMoonlightEndpoints, type GatewayRepositories } from '@octafuse/core';
import type { TransactionSql } from 'postgres';
import { isMappingProtocol, mappingOperations, type MappingEndpoint } from '@/lib/moonlight-mapping-operations';
import { badRequest, conflict, notFound } from './errors';

type PgClient = Extract<GatewayRepositories['client'], { driver: 'postgres' }>;

function requiredText(value: unknown, field: string, limit: number): string {
	if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
		throw badRequest(`Invalid ${field}`);
	}
	return value.trim();
}

async function readReferences(sql: TransactionSql, resourceId: string) {
	return sql`SELECT gr.gateway_model_id, g.id, g.name, gr.priority, g.enabled,
		EXISTS (SELECT 1 FROM octafuse_gateway.moonlight_effective_group_model_resources other
			JOIN octafuse_gateway.moonlight_resource_model_mappings m
				ON m.resource_id = other.resource_id AND m.gateway_model_id = other.gateway_model_id AND m.enabled
			WHERE other.gateway_group_id = g.id AND other.gateway_model_id = gr.gateway_model_id
				AND other.enabled AND other.resource_id <> gr.resource_id) AS "otherMappedResource"
		FROM octafuse_gateway.moonlight_effective_group_model_resources gr
		JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = gr.gateway_group_id
		JOIN octafuse_gateway.moonlight_group_models gm ON gm.gateway_group_id = g.id AND gm.gateway_model_id = gr.gateway_model_id
		WHERE gr.resource_id = ${resourceId} AND gr.enabled ORDER BY g.name, g.id`;
}

function impact(groups: unknown, alternatives: number) {
	return JSON.stringify([groups, alternatives]);
}

export async function listSupplierMappings(client: PgClient, site: string, resourceId: string, canReadRoutes: boolean) {
	return client.raw.begin('isolation level repeatable read read only', async sql => {
		const [resource] = await sql`SELECT r.id, p.id AS provider_id, p.endpoints FROM octafuse_gateway.moonlight_resources r
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			LEFT JOIN octafuse_gateway.moonlight_resource_credentials rc ON rc.resource_id = r.id
			LEFT JOIN octafuse_gateway.providers p ON p.id = COALESCE(r.credential_ref, CASE WHEN rc.resource_id IS NOT NULL THEN a.provider_id END)
			WHERE r.id = ${resourceId} AND a.provider_id = ${site}`;
		if (!resource) throw notFound('Supplier resource not found');
		const models = await sql`SELECT id, name FROM octafuse_gateway.moonlight_gateway_models WHERE enabled ORDER BY name, id`;
		const mappings = await sql`SELECT m.id, m.gateway_model_id, gm.name AS gateway_model_name, m.upstream_model_name,
			m.upstream_protocol, m.enabled, m.updated_at, m.xmin::text AS version, m.capabilities AS mapping_capabilities
			FROM octafuse_gateway.moonlight_resource_model_mappings m
			JOIN octafuse_gateway.moonlight_gateway_models gm ON gm.id = m.gateway_model_id
			WHERE m.resource_id = ${resourceId} ORDER BY gm.name, m.upstream_model_name, m.id`;
		const references = canReadRoutes ? await readReferences(sql, resourceId) : null;
		const enabledByModel = Map.groupBy(mappings.filter(mapping => mapping.enabled), mapping => mapping.gateway_model_id);
		return { models, mappings: mappings.map(row => {
			const { mapping_capabilities, ...mapping } = row;
			const groups = references?.filter(group => group.gateway_model_id === mapping.gateway_model_id) ?? null;
			const alternatives = (enabledByModel.get(mapping.gateway_model_id)?.length ?? 0) - Number(mapping.enabled);
			const endpoints = moonlightEndpoints({ upstream_model_name: row.upstream_model_name, upstream_protocol: row.upstream_protocol, mapping_capabilities });
			return { ...mapping, groups, alternatives, group_reference_count: groups?.length ?? null, impact: groups && impact(groups, alternatives),
				endpoints: endpoints.map(endpoint => ({ protocol: endpoint.protocol, operation: endpoint.operation, source: endpoint.source,
					usable: !!resource.provider_id && !!usableMoonlightEndpoints({ endpoints: resource.endpoints }, resource.provider_id, endpoint) })) };
		}) };
	});
}

function parseCapabilities(input: unknown) {
	if (input === undefined) return null;
	if (!input || typeof input !== 'object' || Object.keys(input).some(key => key !== 'endpoints')) throw badRequest('Invalid capabilities');
	const { endpoints } = input as { endpoints?: unknown };
	if (!Array.isArray(endpoints) || !endpoints.length || endpoints.length > 6) throw badRequest('Invalid endpoints');
	const unique = new Map<string, MappingEndpoint>();
	for (const endpoint of endpoints) {
		if (!endpoint || typeof endpoint !== 'object' || Object.keys(endpoint).some(key => !['protocol', 'operation'].includes(key))) throw badRequest('Invalid endpoint');
		const { protocol, operation } = endpoint;
		if (!isMappingProtocol(protocol) || !(mappingOperations[protocol] as readonly string[]).includes(operation)) throw badRequest('Unsupported protocol and operation');
		unique.set(protocol + ':' + operation, { protocol, operation });
	}
	return { endpoints: [...unique.values()] };
}

export async function saveSupplierMapping(client: PgClient, site: string, actor: string, resourceId: string, data: unknown) {
	if (!data || typeof data !== 'object' || Array.isArray(data)) throw badRequest('Invalid input');
	const body = data as Record<string, unknown>;
	if (Object.keys(body).some(key => !['gateway_model_id', 'upstream_model_name', 'upstream_protocol', 'enabled', 'capabilities', 'confirm_new'].includes(key))) throw badRequest('Unknown field');
	const modelId = requiredText(body.gateway_model_id, 'gateway_model_id', 160);
	const upstream = requiredText(body.upstream_model_name, 'upstream_model_name', 256);
	const protocol = requiredText(body.upstream_protocol, 'upstream_protocol', 32);
	if (!isMappingProtocol(protocol)) throw badRequest('Invalid upstream_protocol');
	if (typeof body.enabled !== 'boolean') throw badRequest('Invalid enabled');
	const enabled = body.enabled;
	const capabilities = parseCapabilities(body.capabilities);
	if (body.confirm_new !== undefined && body.confirm_new !== true) throw badRequest('Invalid confirm_new');
	return client.raw.begin(async sql => {
		const [resource] = await sql`SELECT r.id FROM octafuse_gateway.moonlight_resources r
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			WHERE r.id = ${resourceId} AND a.provider_id = ${site} FOR UPDATE OF r`;
		if (!resource) throw notFound('Supplier resource not found');
		// Serialize mapping creation with the catalogue-delete trigger on this model row.
		const [model] = await sql`SELECT id FROM octafuse_gateway.moonlight_gateway_models
			WHERE id = ${modelId} AND enabled FOR UPDATE`;
		if (!model) throw notFound('Gateway model not found');
		const [before] = await sql`SELECT id, enabled, capabilities FROM octafuse_gateway.moonlight_resource_model_mappings
			WHERE resource_id = ${resourceId} AND gateway_model_id = ${modelId}
				AND upstream_model_name = ${upstream} AND upstream_protocol = ${protocol} FOR UPDATE`;
		if (before && (body.confirm_new || capabilities)) throw conflict('Mapping already exists');
		const [mapping] = await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
			(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, enabled, capabilities)
			VALUES (${crypto.randomUUID()}, ${resourceId}, ${modelId}, ${upstream}, ${protocol}, ${enabled}, COALESCE(${capabilities ? JSON.stringify(capabilities) : null}::text::jsonb, '{}'::jsonb))
			ON CONFLICT (resource_id, gateway_model_id, upstream_model_name, upstream_protocol) DO UPDATE
			SET enabled = EXCLUDED.enabled,
				updated_at = NOW() RETURNING id, gateway_model_id, upstream_model_name, upstream_protocol, enabled, capabilities, updated_at`;
		await sql`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs
			(id, actor_id, action, subject_type, subject_id, before_state, after_state)
			VALUES (${crypto.randomUUID()}, ${actor}, 'supplier.mapping.save', 'resource_model_mapping', ${mapping.id},
			${before ? JSON.stringify(before) : null}::text::jsonb,
			${JSON.stringify({ site, resource_id: resourceId, ...mapping })}::text::jsonb)`;
		return mapping;
	});
}

export async function setSupplierMappingStatus(client: PgClient, site: string, actor: string, resourceId: string,
	mappingId: string, body: { enabled: boolean; version?: string; impact?: string; capabilities?: unknown }, canReadRoutes: boolean) {
	const capabilities = parseCapabilities(body.capabilities);
	if (capabilities && !body.version) throw badRequest('Mapping version required');
	return client.raw.begin(async sql => {
		const [resource] = await sql`SELECT r.id FROM octafuse_gateway.moonlight_resources r
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			WHERE r.id = ${resourceId} AND a.provider_id = ${site} FOR UPDATE OF r`;
		if (!resource) throw notFound('Supplier resource not found');
		const [mapping] = await sql`SELECT id, gateway_model_id, upstream_model_name, upstream_protocol, enabled, capabilities, xmin::text AS version
			FROM octafuse_gateway.moonlight_resource_model_mappings WHERE id = ${mappingId} AND resource_id = ${resourceId}`;
		if (!mapping) throw notFound('Mapping not found');
		if (body.version && mapping.version !== body.version) throw conflict('Reload mapping', 'SUPPLIER_VERSION_CONFLICT');
		const [model] = await sql`SELECT enabled FROM octafuse_gateway.moonlight_gateway_models
			WHERE id = ${mapping.gateway_model_id} FOR UPDATE`;
		if (body.enabled && !model?.enabled) throw badRequest('Enable the gateway model first');
		const groups = canReadRoutes ? (await readReferences(sql, resourceId)).filter(group => group.gateway_model_id === mapping.gateway_model_id) : null;
		if (groups && (!body.enabled || capabilities) && body.impact !== undefined) {
			const [row] = await sql`SELECT count(*)::int AS alternatives FROM octafuse_gateway.moonlight_resource_model_mappings
				WHERE resource_id = ${resourceId} AND gateway_model_id = ${mapping.gateway_model_id} AND id <> ${mappingId} AND enabled`;
			if (body.impact !== impact(groups, row.alternatives)) throw conflict('Route references changed', 'SUPPLIER_VERSION_CONFLICT');
		}
		const changed = mapping.enabled !== body.enabled || capabilities !== null;
		const [updated] = !changed ? [mapping] : await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings
			SET enabled = ${body.enabled}, capabilities = capabilities || COALESCE(${capabilities ? JSON.stringify(capabilities) : null}::text::jsonb, '{}'::jsonb),
				updated_at = NOW() WHERE id = ${mappingId}
			RETURNING id, gateway_model_id, upstream_model_name, upstream_protocol, enabled, capabilities, xmin::text AS version`;
		if (changed) {
			await sql`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs
				(id, actor_id, action, subject_type, subject_id, before_state, after_state)
				VALUES (${crypto.randomUUID()}, ${actor}, ${capabilities ? 'supplier.mapping.capabilities' : body.enabled ? 'supplier.mapping.enable' : 'supplier.mapping.disable'}, 'resource_model_mapping', ${mappingId},
				${JSON.stringify(mapping)}::text::jsonb, ${JSON.stringify({ ...updated, site, resource_id: resourceId })}::text::jsonb)`;
		}
		return { ...updated, group_reference_count: groups?.length ?? null, groups };
	});
}
