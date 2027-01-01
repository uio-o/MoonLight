import { fingerprintProviderApiKey, isPendingProviderImportApiKey, sha256Hex, stableStringify, type GatewayRepositories } from '@octafuse/core';
import { badRequest, conflict, notFound } from './errors';
import { keySourceId, resourceDiscoveryEndpoints } from './key-discovery';

type PgClient = Extract<GatewayRepositories['client'], { driver: 'postgres' }>;
type Collection = 'accounts' | 'groups' | 'resources';
const tables = {
	accounts: 'moonlight_supplier_accounts',
	groups: 'moonlight_upstream_groups',
	resources: 'moonlight_resources',
};

export async function readSupplier(client: PgClient, site: string) {
	return client.raw.begin('isolation level repeatable read read only', async sql => {
		const [provider] = await sql`SELECT id, status FROM octafuse_gateway.providers WHERE id = ${site}`;
		if (!provider) throw notFound('Supplier not found');
		const accounts = await sql`SELECT id, name, status, account_kind, last_discovered_at, last_discovery_status,
			xmin::text AS version FROM octafuse_gateway.moonlight_supplier_accounts
			WHERE provider_id = ${site} ORDER BY created_at, id`;
		const groups = await sql`SELECT g.id, g.name, g.status, g.supplier_account_id, g.manual_ratio, g.manual_models, remote.id AS discovery_group_id,
			g.ignored, remote.metadata->>'ratio' AS upstream_ratio, remote.removed_at,
			(SELECT jsonb_agg(DISTINCT jsonb_build_object('name', model.external_id, 'protocol', model.metadata->>'platform'))
			 FROM octafuse_gateway.moonlight_discovery_items model
			 WHERE model.account_id = a.id AND model.kind = 'model' AND model.removed_at IS NULL
			 AND model.group_key = remote.external_id) AS discovered_models, g.xmin::text AS version
			FROM octafuse_gateway.moonlight_upstream_groups g
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = g.supplier_account_id
			LEFT JOIN octafuse_gateway.moonlight_discovery_items group_link ON group_link.local_group_id = g.id AND group_link.account_id = a.id
			LEFT JOIN octafuse_gateway.moonlight_discovery_items remote ON remote.id = COALESCE(group_link.id, (
				SELECT linked.id FROM octafuse_gateway.moonlight_resources child
				JOIN octafuse_gateway.moonlight_discovery_items binding ON binding.resource_id = child.id
				JOIN octafuse_gateway.moonlight_discovery_items linked ON linked.account_id = a.id AND linked.kind = 'group'
					AND linked.external_id = binding.linked_group_key WHERE child.upstream_group_id = g.id LIMIT 1))
			WHERE a.provider_id = ${site} ORDER BY g.discovered_at, g.id`;
		const rows = await sql`SELECT r.id, r.name, r.status, r.supplier_account_id, r.upstream_group_id,
			p.id AS endpoint_provider_id, p.name AS endpoint_name, p.status AS endpoint_status,
			p.xmin::text AS endpoint_version, p.endpoints AS discovery_endpoints,
			r.resource_kind, r.cost_multiplier, r.xmin::text AS version,
			CASE WHEN r.key_discovery->>'sourceId' = ${keySourceId(sql)} THEN r.key_discovery - 'sourceId' END AS key_discovery,
			COALESCE(c.api_key, CASE WHEN r.credential_ref IS NOT NULL THEN p.api_key END) AS secret,
			c.resource_id IS NULL AND r.credential_ref IS NOT NULL AND p.id IS NOT NULL AS inherited,
			(SELECT count(*)::int FROM octafuse_gateway.moonlight_resource_model_mappings m
			 WHERE m.resource_id = r.id AND m.enabled) AS mapping_count
			FROM octafuse_gateway.moonlight_resources r
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			LEFT JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
			LEFT JOIN octafuse_gateway.providers p ON p.id = COALESCE(r.credential_ref, a.provider_id)
			WHERE a.provider_id = ${site} ORDER BY r.discovered_at, r.id`;
		const resources = rows.map(({ secret, version, key_discovery, discovery_endpoints, ...row }) => {
			const fingerprint = secret?.trim() && !isPendingProviderImportApiKey(secret.trim()) ? fingerprintProviderApiKey(secret) : null;
			if (key_discovery?.allowance?.sourceKind === 'balance') {
				key_discovery.allowance.subject = { type: 'key', value: fingerprint, ownerVerified: false };
			}
			return { ...row, version, key_discovery, fingerprint, model_discovery: resourceDiscoveryEndpoints(discovery_endpoints) };
		});
		return { provider, accounts, groups, resources };
	});
}

function field(value: unknown, max = 160) {
	if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
		throw badRequest('Invalid or missing field');
	}
	return value.trim();
}

function parseMutation(collection: Collection, method: string, data: unknown) {
	if (!data || typeof data !== 'object' || Array.isArray(data)) throw badRequest('Invalid input');
	const body = data as Record<string, unknown>;
	const creating = method === 'POST';
	const allowed = ['request_id', 'version'];
	if (method !== 'DELETE') {
		allowed.push('name', 'status');
		if (creating && collection !== 'accounts') allowed.push('supplier_account_id');
		if (creating && collection === 'resources') allowed.push('first_account');
		if (!creating && collection === 'resources') allowed.push('supplier_account_id');
		if (collection === 'groups') allowed.push('manual_ratio', 'manual_models', 'ignored', ...(creating ? ['discovery_group_id'] : []));
		if (collection === 'accounts') allowed.push('account_kind');
		if (collection === 'resources') allowed.push('api_key', 'cost_multiplier', 'upstream_group_id', 'resource_kind');
	}
	if (Object.keys(body).some(key => !allowed.includes(key))) throw badRequest('Unknown field');
	const requestId = field(body.request_id ?? crypto.randomUUID());
	if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)) throw badRequest('Invalid request ID');
	const version = body.version === undefined ? null : field(body.version);
	const name = creating || body.name !== undefined ? field(body.name) : null;
	const status = body.status === undefined ? null : field(body.status);
	if (status && !['active', 'disabled'].includes(status)) throw badRequest('Invalid status');
	const firstAccount = body.first_account === undefined ? null : field(body.first_account);
	if (firstAccount && (body.supplier_account_id !== undefined || body.resource_kind !== 'api_key' || body.upstream_group_id != null)) {
		throw badRequest('Only a standalone key can create its first account');
	}
	const account = !firstAccount && collection !== 'accounts' && (creating || body.supplier_account_id !== undefined) ? field(body.supplier_account_id) : null;
	const kind = body.account_kind === undefined ? null : field(body.account_kind);
	if (kind && !['new_api', 'sub2api', 'custom'].includes(kind)) throw badRequest('Invalid account type');
	const resource = collection === 'resources' && (creating || body.resource_kind !== undefined) ? field(body.resource_kind) : null;
	if (resource && !['api_key', 'authorized_account'].includes(resource)) throw badRequest('Invalid resource type');
	if (method === 'PATCH' && collection === 'resources' && (body.supplier_account_id !== undefined || body.upstream_group_id !== undefined) && !resource) {
		throw badRequest('Legacy resource assignment requires a resource type');
	}
	const group = resource === 'api_key' && body.upstream_group_id != null ? field(body.upstream_group_id) : null;
	if (!group && body.upstream_group_id != null) throw badRequest('Direct accounts cannot use a group');
	const secret = (creating && collection === 'resources') || body.api_key !== undefined ? field(body.api_key, 65536) : null;
	if (isPendingProviderImportApiKey(secret)) throw badRequest('A callable credential is required');
	const groupFields: Record<string, string | boolean | null> = {};
	if (body.manual_ratio !== undefined) {
		const value = body.manual_ratio;
		if (value !== null && typeof value !== 'number' && typeof value !== 'string') throw badRequest('Invalid ratio');
		if (value !== null && !/^\d{1,10}(?:\.\d{1,8})?$/.test(String(value))) throw badRequest('Invalid ratio');
		groupFields.manual_ratio = value === null ? null : String(value);
	}
	if (body.manual_models !== undefined) {
		if (!Array.isArray(body.manual_models) || body.manual_models.length > 512) throw badRequest('Invalid model list');
		const models = body.manual_models.map(entry => {
			const name = field(entry?.name, 256);
			const protocol = field(entry?.protocol);
			if (!['openai', 'anthropic', 'gemini'].includes(protocol)) throw badRequest('Invalid protocol');
			return { name, protocol };
		});
		groupFields.manual_models = JSON.stringify(models);
	}
	if (body.ignored !== undefined) {
		if (typeof body.ignored !== 'boolean') throw badRequest('Invalid ignore state');
		groupFields.ignored = body.ignored;
	}
	const discoveryGroupId = body.discovery_group_id === undefined ? null : field(body.discovery_group_id);
	const cost = body.cost_multiplier;
	if (cost !== undefined && (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0 || cost >= 1e10)) {
		throw badRequest('Invalid cost multiplier');
	}
	if (method === 'PATCH' && !name && !status && !kind && !resource && !secret && cost === undefined && !Object.keys(groupFields).length) throw badRequest('Empty update');
	return {
		...(firstAccount && { firstAccount }),
		...(Object.keys(groupFields).length && { groupFields }),
		...(discoveryGroupId && { discoveryGroupId }),
		requestId, version, name, account, resource, group, secret,
		status: status ?? (creating ? 'active' : null),
		kind: kind ?? (creating && collection === 'accounts' ? 'custom' : null),
		cost: cost ?? (creating && resource ? 1 : undefined),
	};
}

export async function mutateSupplier(client: PgClient, site: string, actor: string,
	collection: Collection, method: string, itemId: string | undefined, data: unknown) {
	const input = parseMutation(collection, method, data);
	const id = itemId ?? crypto.randomUUID();
	const action = 'supplier.' + collection + '.' + method;
	// Hash normalized defaults and the original target, never a generated row ID or current state.
	const requestHash = await sha256Hex(stableStringify({ actor, site, action, itemId, input }));
	return client.raw.begin(async sql => {
		const [provider] = await sql`SELECT id FROM octafuse_gateway.providers WHERE id = ${site} FOR UPDATE`;
		if (!provider) throw notFound('Supplier not found');
		// Serialize retries with the original write. Only persist non-secret metadata in the receipt.
		const [receipt] = await sql`SELECT subject_id, action, actor_id, after_state FROM octafuse_gateway.moonlight_admin_audit_logs
			WHERE id = ${input.requestId}`;
		if (receipt) {
			if (receipt.after_state?.request_hash !== requestHash) throw conflict('Request ID already used');
			return { id: receipt.subject_id, version: receipt.after_state.version };
		}
		const table = sql('octafuse_gateway.' + tables[collection]);
		let before = null;
		if (itemId) {
			const owner = collection === 'accounts' ? sql`provider_id = ${site}` : sql`supplier_account_id IN
				(SELECT id FROM octafuse_gateway.moonlight_supplier_accounts WHERE provider_id = ${site})`;
			if (collection === 'resources') {
				[before] =
					await sql`SELECT name, status, resource_kind, upstream_group_id, supplier_account_id, xmin::text AS version FROM ${table} WHERE id = ${id} AND ${owner} FOR UPDATE`;
			} else {
				[before] = await sql`SELECT name, status, xmin::text AS version FROM ${table} WHERE id = ${id} AND ${owner} FOR UPDATE`;
			}
			if (!before) throw notFound('Supplier item not found');
			if (input.version && before.version !== input.version) throw conflict('Item changed. Reload and retry.', 'SUPPLIER_VERSION_CONFLICT');
		}
		if (itemId && collection === 'accounts' && input.kind) {
			const [bound] = await sql`SELECT a.id FROM octafuse_gateway.moonlight_supplier_accounts a
				JOIN octafuse_gateway.moonlight_discovery_accounts d ON d.account_id = a.id
				WHERE a.id = ${id} AND a.account_kind <> ${input.kind} AND (d.subject IS NOT NULL OR d.pending_rotation IS NOT NULL OR d.running)`;
			if (bound) throw conflict('Discovery is bound to this account type');
		}
		if (input.firstAccount) {
			const [existing] = await sql`SELECT 1 FROM octafuse_gateway.moonlight_supplier_accounts WHERE provider_id = ${site} LIMIT 1`;
			if (existing) throw conflict('Reload accounts', 'SUPPLIER_VERSION_CONFLICT');
			input.account = crypto.randomUUID();
			await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind)
				VALUES (${input.account}, ${site}, ${input.firstAccount}, 'custom')`;
		} else if (input.account) {
			const [parent] = await sql`SELECT id FROM octafuse_gateway.moonlight_supplier_accounts
				WHERE provider_id = ${site} AND id = ${input.account} ${input.discoveryGroupId ? sql`FOR UPDATE` : sql``}`;
			if (!parent) throw notFound('Supplier account not found');
		}
		if (input.discoveryGroupId) {
			const [remote] = await sql`SELECT local_group_id FROM octafuse_gateway.moonlight_discovery_items
				WHERE id = ${input.discoveryGroupId} AND account_id = ${input.account} AND kind = 'group' AND removed_at IS NULL FOR UPDATE`;
			if (!remote) throw badRequest('Unknown discovery group');
			if (remote.local_group_id) throw conflict('Group already linked');
			const [linked] = await sql`SELECT 1 FROM octafuse_gateway.moonlight_discovery_items remote
				JOIN octafuse_gateway.moonlight_discovery_items binding ON binding.account_id = remote.account_id AND binding.linked_group_key = remote.external_id
				WHERE remote.id = ${input.discoveryGroupId} AND binding.resource_id IS NOT NULL LIMIT 1`;
			if (linked) throw conflict('Group already linked');
		}
		let resourceCredential = input.secret;
		const assigning = method === 'PATCH' && collection === 'resources' && Boolean(input.resource);
		const assigningLegacy = assigning && before!.resource_kind === 'legacy';
		const groupingKey = assigning && !assigningLegacy;
		if (groupingKey && (before!.resource_kind !== 'api_key' || before!.upstream_group_id || !input.group || input.account || !input.version)) {
			throw conflict('Resource is already assigned', 'SUPPLIER_LEGACY_ASSIGNMENT_CONFLICT');
		}
		const creatingResource = method === 'POST' && collection === 'resources';
		const replacingKey = method === 'PATCH' && collection === 'resources' && before!.resource_kind !== 'legacy' && input.secret !== null;
		if (assigning || creatingResource || replacingKey) {
			let credential = resourceCredential;
			if (assigning) {
				if (input.group) {
					const [group] = await sql`SELECT id FROM octafuse_gateway.moonlight_upstream_groups
						WHERE id = ${input.group} AND supplier_account_id = ${input.account ?? before!.supplier_account_id}`;
					if (!group) throw notFound('Upstream group not found for this account');
				}
				const [legacy] = await sql`SELECT COALESCE(c.api_key, p.api_key) AS api_key
					FROM octafuse_gateway.moonlight_resources r
					LEFT JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
					LEFT JOIN octafuse_gateway.providers p ON p.id = r.credential_ref
					WHERE r.id = ${id}`;
				credential ??= legacy?.api_key?.trim() ?? null;
				if (assigningLegacy) resourceCredential = credential;
			}
			credential = credential?.trim() ?? null;
			if (!credential || isPendingProviderImportApiKey(credential)) {
				throw badRequest(assigningLegacy ? 'Legacy credential is unavailable. Enter a replacement key.' : 'A callable credential is required');
			}
			const targetAccount = input.account ?? before!.supplier_account_id;
			const targetGroup = input.resource ? input.group : before?.upstream_group_id ?? null;
			const [duplicate] = await sql`SELECT r.id FROM octafuse_gateway.moonlight_resources r
				LEFT JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
				LEFT JOIN octafuse_gateway.providers p ON p.id = r.credential_ref AND c.resource_id IS NULL
				WHERE r.id <> ${id} AND r.resource_kind <> 'legacy'
					AND r.supplier_account_id = ${targetAccount}
					AND r.upstream_group_id IS NOT DISTINCT FROM ${targetGroup}
					AND btrim(COALESCE(c.api_key, p.api_key, '')) = ${credential} LIMIT 1`;
			if (duplicate) throw conflict('This credential is already assigned to another resource in this account and group', 'SUPPLIER_DUPLICATE_CREDENTIAL');
		}
		if (method === 'DELETE') {
			await sql`DELETE FROM ${table} WHERE id = ${id}`;
		} else if (method === 'POST') {
			const status = input.status;
			if (collection === 'accounts') {
				await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind, status)
					VALUES (${id}, ${site}, ${input.name}, ${input.kind}, ${status})`;
			} else if (collection === 'groups') {
				await sql`INSERT INTO octafuse_gateway.moonlight_upstream_groups (id, supplier_account_id, external_id, name, status)
					VALUES (${id}, ${input.account}, ${id}, ${input.name}, ${status})`;
			} else {
				await sql`INSERT INTO octafuse_gateway.moonlight_resources
					(id, supplier_account_id, upstream_group_id, external_id, name, resource_kind, status, cost_multiplier)
					VALUES (${id}, ${input.account}, ${input.group}, ${id}, ${input.name}, ${input.resource}, ${status}, ${input.cost!})`;
			}
		} else {
			const patch: Record<string, string | number | null> = { name: input.name ?? before!.name, status: input.status ?? before!.status };
			if (input.kind) patch.account_kind = input.kind;
			if (input.cost !== undefined) patch.cost_multiplier = input.cost;
			if (collection === 'resources' && input.resource) {
				patch.resource_kind = input.resource;
				patch.supplier_account_id = input.account ?? before!.supplier_account_id;
				patch.upstream_group_id = input.group;
			}
			// Legacy resources keep their referenced provider as the endpoint even after rotating their own key.
			if (collection === 'accounts') patch.updated_at = new Date().toISOString();
			await sql`UPDATE ${table} SET ${sql(patch)} WHERE id = ${id}`;
		}
		if (resourceCredential) {
			await sql`INSERT INTO octafuse_gateway.moonlight_resource_credentials (resource_id, api_key) VALUES (${id}, ${resourceCredential})
				ON CONFLICT (resource_id) DO UPDATE SET api_key = EXCLUDED.api_key`;
		}
		if (input.groupFields) {
			await sql`UPDATE octafuse_gateway.moonlight_upstream_groups SET ${sql(input.groupFields)} WHERE id = ${id}`;
		}
		if (input.discoveryGroupId) {
			await sql`UPDATE octafuse_gateway.moonlight_discovery_items SET local_group_id = ${id} WHERE id = ${input.discoveryGroupId}`;
		}
		if (resourceCredential || assigningLegacy) {
			await sql`UPDATE octafuse_gateway.moonlight_resources SET key_discovery = NULL WHERE id = ${id}`;
		}
		const [after] = await sql`SELECT name, status, xmin::text AS version FROM ${table} WHERE id = ${id}`;
		const state = { ...after, site, request_hash: requestHash, credential_changed: Boolean(input.secret) };
		await sql`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs
			(id, actor_id, action, subject_type, subject_id, before_state, after_state)
			VALUES (${input.requestId}, ${actor}, ${action}, ${collection}, ${id},
				${JSON.stringify(before)}::text::jsonb, ${JSON.stringify(state)}::text::jsonb)`;
		return { id, version: after?.version };
	});
}
