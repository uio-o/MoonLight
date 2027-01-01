import { isPendingProviderImportApiKey, sha256Hex, stableStringify, type GatewayRepositories } from '@octafuse/core';
import { parseProviderEndpoints, type ProviderEndpointsMap } from '@octafuse/core/provider-endpoints';
import { normalizeManagementUrl } from '@/lib/discovery-input';
import { isMappingProtocol, type MappingProtocol } from '@/lib/moonlight-mapping-operations';
import { discoveryClient, DiscoveryError, label, numeric, record, type FailureCode } from './discovery-client';
import { badRequest, conflict, notFound } from './errors';

type PgClient = Extract<GatewayRepositories['client'], { driver: 'postgres' }>;
type Transaction = Parameters<Parameters<PgClient['raw']['begin']>[1]>[0];
type Query = PgClient['raw'] | Transaction;

// A local key overrides the legacy provider's key, but still uses its endpoint.
export function keySourceId(sql: Query) {
	return sql`encode(sha256(convert_to(jsonb_build_array(
		'key-discovery-v2', r.id, a.id, a.account_kind, p.id, p.endpoints,
		COALESCE(c.api_key, CASE WHEN r.credential_ref IS NOT NULL THEN p.api_key END)
	)::text, 'UTF8')), 'hex')`;
}

const maxModels = 5000;
const maxPages = 50;

type Catalog = { models: string[]; at: string; difference?: { added: string[]; removed: string[] } };
type ReadResult<T> = Partial<T> & { failure?: FailureCode };
type Snapshot = {
	sourceId: string;
	catalog?: ReadResult<Catalog>;
	catalogs?: Partial<Record<'anthropic' | 'gemini', ReadResult<Catalog>>>;
	allowance?: ReadResult<Awaited<ReturnType<typeof readAllowance>>>;
};

function catalogUrl(endpoints: ProviderEndpointsMap, protocol: MappingProtocol) {
	const base = normalizeManagementUrl(endpoints[protocol]?.base);
	if (!base) return null;
	const { pathname, hostname } = new URL(base);
	if (/[{}]|%7[BD]/i.test(pathname)) return null;
	if (protocol === 'openai') return base + '/models';
	if (protocol === 'anthropic') return base + '/v1/models';
	// Vertex publisher and per-action paths use different contracts from the Developer API list.
	return !hostname.endsWith('aiplatform.googleapis.com') && /\/v\d+(?:alpha\d*|beta\d*)?\/models$/.test(pathname) ? base : null;
}

export function resourceDiscoveryEndpoints(raw: ProviderEndpointsMap | string | null) {
	const endpoints = parseProviderEndpoints({ endpoints: raw });
	return Object.entries(endpoints).map(([protocol, config]) => ({
		protocol, url: isMappingProtocol(protocol) ? catalogUrl(endpoints, protocol) : null,
		overrides: Object.keys(config.endpoints ?? {}),
	}));
}

async function readModels(url: string, key: string, protocol: MappingProtocol, geminiAuth?: 'query-key' | 'bearer') {
	const geminiKey = protocol === 'gemini' && geminiAuth !== 'bearer';
	const read = discoveryClient(url, protocol === 'anthropic' || geminiKey ? '' : key, undefined,
		protocol === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : undefined);
	const query = new URLSearchParams();
	if (geminiKey) query.set('key', key);
	if (protocol === 'anthropic') query.set('limit', '100');
	if (protocol === 'gemini') query.set('pageSize', '100');
	const models = new Set<string>();
	const seenCursors = new Set<string>();
	let count = 0;
	for (let page = 0; page < maxPages; page++) {
		const response = await read(query.size ? '?' + query.toString() : '', 'models');
		if (response.error || response.success === false) throw new DiscoveryError('models');
		const entries = protocol === 'gemini' && response.models === undefined &&
			Object.keys(response).every(key => key === 'nextPageToken') ? [] : protocol === 'gemini' ? response.models : response.data;
		if (!Array.isArray(entries)) throw new DiscoveryError('models');
		if (protocol === 'anthropic' && page > 0 && !entries.length) throw new DiscoveryError('models', 'drift');
		count += entries.length;
		if (count > maxModels) throw new DiscoveryError('models', 'limit');
		let last: string | undefined;
		for (const raw of entries) {
			const entry = record(raw, 'models');
			const id = label(protocol === 'gemini' ? entry.name : entry.id, 'models');
			if (protocol === 'gemini' && !id.startsWith('models/')) throw new DiscoveryError('models');
			const name = (protocol === 'gemini' ? id.slice(7) : id).trim();
			if (!name || name.includes(key) || name.length > 256) throw new DiscoveryError('models');
			models.add(name);
			last = id;
		}
		let cursor: unknown;
		if (protocol === 'gemini') {
			// Protobuf JSON can omit the list and an empty next-page token.
			cursor = response.nextPageToken === '' ? undefined : response.nextPageToken;
		} else if (protocol === 'anthropic') {
			if (typeof response.has_more !== 'boolean') throw new DiscoveryError('models');
			if (response.has_more) {
				if (!last || response.last_id !== last) throw new DiscoveryError('models', 'drift');
				cursor = last;
			}
		} else if (response.has_more || response.nextPageToken) {
			// OpenAI's Models API returns a single list. Compatible cursor extensions have no common contract.
			throw new DiscoveryError('models', 'unsupported');
		}
		if (cursor === undefined) return [...models].sort();
		const next = label(cursor, 'models');
		if (next.includes(key) || seenCursors.has(next)) throw new DiscoveryError('models', 'drift');
		seenCursors.add(next);
		query.set(protocol === 'gemini' ? 'pageToken' : 'after_id', next);
	}
	throw new DiscoveryError('models', 'limit');
}

function modelSnapshot(models: string[], previous?: ReadResult<Catalog>): Catalog {
	const at = new Date().toISOString();
	if (!previous?.models) return { models, at };
	const before = new Set(previous.models);
	const after = new Set(models);
	return { models, at, difference: {
		added: models.filter(name => !before.has(name)), removed: previous.models.filter(name => !after.has(name)),
	} };
}

async function retainOnFailure<T extends object>(read: () => Promise<T>, previous?: ReadResult<T>): Promise<ReadResult<T>> {
	try { return await read(); }
	catch (error) {
		return Object.assign({}, previous, { failure: error instanceof DiscoveryError ? error.code : 'invalid' as const });
	}
}

async function readAllowance(base: string, key: string, kind: string) {
	if (kind === 'sub2api') {
		const result = await discoveryClient(base, key)('/usage', 'usage');
		const at = new Date().toISOString();
		if (result.isValid === false) throw new DiscoveryError('usage', 'access');
		if (result.mode === 'unrestricted') {
			// An unrestricted response describes the funding source, not a numeric Key quota.
			if (result.unit === 'USD' && result.subscription != null) {
				const plan = record(result.subscription, 'subscription');
				const expires = plan.expires_at == null ? null : label(plan.expires_at, 'expires_at');
				if (expires && !Number.isFinite(Date.parse(expires))) throw new DiscoveryError('expires_at');
				const name = label(result.planName, 'planName');
				if (name.includes(key) || expires?.includes(key)) throw new DiscoveryError('subscription');
				return { sourceKind: 'plan', name, expires, unit: 'USD', at, source: '/v1/usage · subscription · remaining',
					remaining: result.remaining == null ? null : numeric(result.remaining, 'remaining') };
			}
			if (result.unit === 'USD' && result.balance != null) {
				return { sourceKind: 'balance', remaining: numeric(result.balance, 'balance'), unit: 'USD', source: '/v1/usage · balance', at };
			}
			return { sourceKind: 'unknown', source: '/v1/usage · mode', at };
		}
		if (result.mode !== 'quota_limited') throw new DiscoveryError('usage', 'unsupported');
		if (result.quota == null && result.rate_limits) return { sourceKind: 'unknown', source: '/v1/usage · mode', at };
		const quota = record(result.quota, 'quota');
		if (quota.unit !== 'USD') throw new DiscoveryError('quota');
		return { remaining: numeric(quota.remaining, 'quota'), unit: 'USD', sourceKind: 'key', source: '/v1/usage · quota.remaining', at };
	}
	if (kind !== 'new_api' || !base.endsWith('/v1')) throw new DiscoveryError('usage', 'unsupported');
	const result = await discoveryClient(base.slice(0, -3), key)('/api/usage/token/', 'usage');
	if (result.code !== true && result.success !== true) throw new DiscoveryError('usage');
	const quota = record(result.data, 'usage');
	const at = new Date().toISOString();
	if (quota.unlimited_quota === true) return { unlimited: true, sourceKind: 'key', source: '/api/usage/token/ · unlimited_quota', at };
	if (quota.unlimited_quota !== false) throw new DiscoveryError('usage');
	return { remaining: numeric(quota.total_available, 'usage'), unit: 'quota', sourceKind: 'key', source: '/api/usage/token/ · total_available', at };
}

type ProbeReceipt = { id: string; version: string };
const activeProbes = new WeakMap<PgClient['raw'], Map<string, Promise<ProbeReceipt>>>();

function readSource(sql: Query, site: string, resource: string) {
	return sql`SELECT r.xmin::text AS version, r.key_discovery, a.account_kind, p.endpoints,
		p.id AS provider, p.xmin::text AS endpoint_version, a.id AS account, ${keySourceId(sql)} AS source_id,
		COALESCE(c.api_key, CASE WHEN r.credential_ref IS NOT NULL THEN p.api_key END) AS credential,
		r.status, a.status AS account_status, p.status AS endpoint_status
		FROM octafuse_gateway.moonlight_resources r
		JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
		JOIN octafuse_gateway.providers p ON p.id = COALESCE(r.credential_ref, a.provider_id)
		LEFT JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
		WHERE a.provider_id = ${site} AND r.id = ${resource}`;
}

async function readReceipt(sql: Query, id: string, hash: string): Promise<ProbeReceipt | undefined> {
	const [saved] = await sql`SELECT after_state FROM octafuse_gateway.moonlight_admin_audit_logs WHERE id = ${id}`;
	if (!saved) return;
	if (saved.after_state.request_hash !== hash) throw conflict('Request ID already used');
	return saved.after_state.result;
}

export async function discoverResource(client: PgClient, site: string, resource: string, actor: string, data: unknown) {
	const body = data as { request_id?: string; version?: string; protocol?: unknown; endpoint_version?: unknown };
	const id = body?.request_id;
	if (!id || typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id) || typeof body.version !== 'string') throw badRequest('Invalid request');
	const protocol = body.protocol === undefined ? 'openai' : body.protocol;
	if (!isMappingProtocol(protocol)) throw badRequest('Unsupported model discovery protocol');
	if (body.endpoint_version !== undefined && typeof body.endpoint_version !== 'string') throw badRequest('Invalid endpoint version');
	const action = 'discovery.resource';
	const identity = { site, resource, actor, action, body };
	const probeId = stableStringify(identity);
	const sql = client.raw;
	let pending = activeProbes.get(sql);
	if (!pending) activeProbes.set(sql, pending = new Map());
	const existing = pending.get(probeId);
	if (existing) return existing;
	const probe = runProbe(id, protocol);
	pending.set(probeId, probe);
	try { return await probe; }
	finally { pending.delete(probeId); }

	async function runProbe(requestId: string, protocol: MappingProtocol): Promise<ProbeReceipt> {
		const [row] = await readSource(sql, site, resource);
		if (!row) throw notFound('Unknown resource');
		const hash = await sha256Hex(stableStringify({ ...identity, source_id: row.source_id }));
		const receipt = await readReceipt(sql, requestId, hash);
		if (receipt) return receipt;
		if (row.version !== body.version || (body.endpoint_version !== undefined && body.endpoint_version !== row.endpoint_version)) {
			throw conflict('Reload resource', 'SUPPLIER_VERSION_CONFLICT');
		}
		const key = row.credential?.trim();
		if (!key || isPendingProviderImportApiKey(key) || [row.status, row.account_status, row.endpoint_status].includes('disabled')) {
			throw badRequest('Active key required');
		}
		// Both upstream requests run after the source query returns its connection.
		const endpoints = parseProviderEndpoints({ endpoints: row.endpoints });
		const url = catalogUrl(endpoints, protocol);
		const snapshot: Snapshot = row.key_discovery?.sourceId === row.source_id ? { ...row.key_discovery } : { sourceId: row.source_id };
		const previous = protocol === 'openai' ? snapshot.catalog : snapshot.catalogs?.[protocol];
		const catalog = () => retainOnFailure(async () => {
			if (!url || (protocol === 'gemini' && key.startsWith('{'))) throw new DiscoveryError('models', 'unsupported');
			return modelSnapshot(await readModels(url, key, protocol, endpoints.gemini?.auth), previous);
		}, previous);
		// Keep the pre-existing OpenAI catalog and allowance fields readable by older consoles.
		if (protocol === 'openai') {
			const readAllowanceWithCatalog = body.protocol === undefined && (row.account_kind === 'new_api' || row.account_kind === 'sub2api');
			if (readAllowanceWithCatalog) [snapshot.catalog, snapshot.allowance] = await Promise.all([catalog(), retainOnFailure(() => {
				if (!url) throw new DiscoveryError('allowance', 'unsupported');
				return readAllowance(url.slice(0, -'/models'.length), key, row.account_kind);
			}, snapshot.allowance)]);
			else snapshot.catalog = await catalog();
		} else {
			snapshot.catalogs = { ...snapshot.catalogs, [protocol]: await catalog() };
		}

		return sql.begin(async tx => {
			// Serialize receipt publication across workers for the same request ID.
			await tx`SELECT pg_advisory_xact_lock(hashtextextended(${requestId}, 53))`;
			// Lock in supplier write order, then read the current source.
			await tx`SELECT id FROM octafuse_gateway.providers WHERE id = ${row.provider} FOR SHARE`;
			await tx`SELECT id FROM octafuse_gateway.moonlight_supplier_accounts WHERE id = ${row.account} FOR SHARE`;
			await tx`SELECT id FROM octafuse_gateway.moonlight_resources WHERE id = ${resource} FOR UPDATE`;
			await tx`SELECT resource_id FROM octafuse_gateway.moonlight_resource_credentials WHERE resource_id = ${resource} FOR SHARE`;
			const [current] = await readSource(tx, site, resource);
			if (!current || current.source_id !== row.source_id) {
				throw conflict('Reload resource', 'SUPPLIER_VERSION_CONFLICT');
			}
			const replay = await readReceipt(tx, requestId, hash);
			if (replay) return replay;
			if (current.version !== body.version ||
				(body.endpoint_version !== undefined && current.endpoint_version !== body.endpoint_version) ||
				current.account_status !== row.account_status || current.endpoint_status !== row.endpoint_status) {
				throw conflict('Reload resource', 'SUPPLIER_VERSION_CONFLICT');
			}
			const [result] = await tx<ProbeReceipt[]>`UPDATE octafuse_gateway.moonlight_resources
				SET key_discovery = ${JSON.stringify(snapshot)}::text::jsonb WHERE id = ${resource} RETURNING id, xmin::text AS version`;
			const [audit] = await tx`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs (id, actor_id, action, subject_type, subject_id, after_state)
				VALUES (${requestId}, ${actor}, ${action}, 'resources', ${resource}, ${JSON.stringify({ request_hash: hash, result })}::text::jsonb)
				ON CONFLICT (id) DO NOTHING RETURNING id`;
			if (!audit) throw conflict('Request ID already used');
			return result;
		});
	}
}
