import { fingerprintProviderApiKey, isPendingProviderImportApiKey, sha256Hex, stableStringify, type GatewayRepositories } from '@octafuse/core';
import { badRequest, conflict, notFound } from './errors';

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
		const groups = await sql`SELECT g.id, g.name, g.status, g.supplier_account_id, g.xmin::text AS version
			FROM octafuse_gateway.moonlight_upstream_groups g
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = g.supplier_account_id
			WHERE a.provider_id = ${site} ORDER BY g.discovered_at, g.id`;
		const rows = await sql`SELECT r.id, r.name, r.status, r.supplier_account_id, r.upstream_group_id,
			r.resource_kind, r.cost_multiplier, r.xmin::text AS version,
			COALESCE(c.api_key, p.api_key) AS secret, p.id IS NOT NULL AS inherited,
			(SELECT count(*)::int FROM octafuse_gateway.moonlight_resource_model_mappings m
			 WHERE m.resource_id = r.id AND m.enabled) AS mapping_count
			FROM octafuse_gateway.moonlight_resources r
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			LEFT JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
			LEFT JOIN octafuse_gateway.providers p ON p.id = r.credential_ref AND c.resource_id IS NULL
			WHERE a.provider_id = ${site} ORDER BY r.discovered_at, r.id`;
		const resources = rows.map(({ secret, ...row }) => ({
			...row,
			fingerprint: secret?.trim() && !isPendingProviderImportApiKey(secret.trim()) ? fingerprintProviderApiKey(secret) : null,
		}));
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
		if (collection === 'accounts') allowed.push('account_kind');
		if (collection === 'resources') {
			allowed.push('api_key', 'cost_multiplier');
			if (creating) allowed.push('upstream_group_id', 'resource_kind');
		}
	}
	if (Object.keys(body).some(key => !allowed.includes(key))) throw badRequest('Unknown field');
	const requestId = field(body.request_id ?? crypto.randomUUID());
	if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)) throw badRequest('Invalid request ID');
	const version = body.version === undefined ? null : field(body.version);
	const name = creating || body.name !== undefined ? field(body.name) : null;
	const status = body.status === undefined ? null : field(body.status);
	if (status && !['active', 'disabled'].includes(status)) throw badRequest('Invalid status');
	const account = creating && collection !== 'accounts' ? field(body.supplier_account_id) : null;
	const kind = body.account_kind === undefined ? null : field(body.account_kind);
	if (kind && !['new_api', 'sub2api', 'custom'].includes(kind)) throw badRequest('Invalid account type');
	const resource = creating && collection === 'resources' ? field(body.resource_kind) : null;
	if (resource && !['api_key', 'authorized_account'].includes(resource)) throw badRequest('Invalid resource type');
	const group = resource === 'api_key' ? field(body.upstream_group_id) : null;
	if (!group && body.upstream_group_id != null) throw badRequest('Direct accounts cannot use a group');
	const secret = resource || body.api_key !== undefined ? field(body.api_key, 65536) : null;
	if (isPendingProviderImportApiKey(secret)) throw badRequest('A callable credential is required');
	const cost = body.cost_multiplier;
	if (cost !== undefined && (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0 || cost >= 1e10)) {
		throw badRequest('Invalid cost multiplier');
	}
	if (method === 'PATCH' && !name && !status && !kind && !secret && cost === undefined) throw badRequest('Empty update');
	return {
		requestId, version, name, account, resource, group, secret,
		status: status ?? (creating ? 'active' : null),
		kind: kind ?? (creating && collection === 'accounts' ? 'custom' : null),
		cost: cost ?? (resource ? 1 : undefined),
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
			[before] = await sql`SELECT name, status, xmin::text AS version FROM ${table} WHERE id = ${id} AND ${owner} FOR UPDATE`;
			if (!before) throw notFound('Supplier item not found');
			if (input.version && before.version !== input.version) throw conflict('Item changed. Reload and retry.');
		}
		if (itemId && collection === 'accounts' && input.kind) {
			const [bound] = await sql`SELECT a.id FROM octafuse_gateway.moonlight_supplier_accounts a
				JOIN octafuse_gateway.moonlight_discovery_accounts d ON d.account_id = a.id
				WHERE a.id = ${id} AND a.account_kind <> ${input.kind} AND (d.subject IS NOT NULL OR d.running)`;
			if (bound) throw conflict('Discovery is bound to this account type');
		}
		if (input.account) {
			const [parent] = await sql`SELECT id FROM octafuse_gateway.moonlight_supplier_accounts
				WHERE provider_id = ${site} AND id = ${input.account}`;
			if (!parent) throw notFound('Supplier account not found');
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
			// Legacy resources keep their referenced provider as the endpoint even after rotating their own key.
			if (collection === 'accounts') patch.updated_at = new Date().toISOString();
			await sql`UPDATE ${table} SET ${sql(patch)} WHERE id = ${id}`;
		}
		if (input.secret) {
			await sql`INSERT INTO octafuse_gateway.moonlight_resource_credentials (resource_id, api_key) VALUES (${id}, ${input.secret})
				ON CONFLICT (resource_id) DO UPDATE SET api_key = EXCLUDED.api_key`;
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
