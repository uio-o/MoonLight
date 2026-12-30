import { sha256Hex, stableStringify, type GatewayRepositories } from '@octafuse/core';
import { DiscoveryError, managementUrl, type DiscoverySnapshot } from './discovery-client';
import { discoverNewApi } from './new-api-discovery';
import { discoverSub2Api } from './sub2api-discovery';
import { badRequest, conflict, notFound } from './errors';

type PgClient = Extract<GatewayRepositories['client'], { driver: 'postgres' }>;
type Transaction = Parameters<Parameters<PgClient['raw']['begin']>[1]>[0];
type Target = { site: string; account: string; actor: string };

function parse(data: unknown, fields: string[]) {
	if (!data || typeof data !== 'object' || Array.isArray(data)) throw badRequest('Invalid input');
	const body = data as Record<string, unknown>;
	const id = body.request_id;
	if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw badRequest('Invalid request ID');
	if (Object.keys(body).some(key => key !== 'request_id' && !fields.includes(key))) throw badRequest('Unknown field');
	return { body, id };
}

async function lock(sql: Transaction, { site, account }: Target) {
	const [row] = await sql`SELECT a.account_kind, a.xmin::text AS version
		FROM octafuse_gateway.moonlight_supplier_accounts a
		WHERE a.provider_id = ${site} AND a.id = ${account} FOR UPDATE`;
	if (!row) throw notFound('Account not found');
	return row;
}

async function receipt(sql: Transaction, id: string, hash: string) {
	const [row] = await sql`SELECT after_state FROM octafuse_gateway.moonlight_admin_audit_logs WHERE id = ${id}`;
	if (!row) return;
	if (row.after_state?.request_hash !== hash) throw conflict('Request ID already used');
	return row.after_state.result;
}

async function audit(sql: Transaction, { actor, account }: Target, id: string, hash: string, action: string, result: object | null) {
	const state = JSON.stringify({ request_hash: hash, result });
	await sql`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs
		(id, actor_id, subject_type, subject_id, action, after_state)
		VALUES (${id}, ${actor}, 'accounts', ${account}, ${action}, ${state}::text::jsonb)`;
}

async function publish(sql: Transaction, account: string, id: string, snapshot: DiscoverySnapshot) {
	// Sub2API filters channels by account access. Only groups still visible after both reads need their old model partitions.
	const groups = new Map(snapshot.items.filter(i => i.kind === 'group').map(i => [i.external_id, new Set(i.metadata.modelScopes)]));
	// Keep explicit empty partitions too. Older snapshots only recorded scopes on model rows.
	const previous = await sql`SELECT group_key, jsonb_array_elements_text(metadata->'modelScopes') AS scope
		FROM octafuse_gateway.moonlight_discovery_items WHERE account_id = ${account} AND kind = 'group' AND removed_at IS NULL
		UNION SELECT group_key, scope FROM octafuse_gateway.moonlight_discovery_items
		WHERE account_id = ${account} AND kind = 'model' AND removed_at IS NULL`;
	for (const prior of previous) {
		const scopes = groups.get(prior.group_key);
		if (scopes && !scopes.has(prior.scope)) {
			throw new DiscoveryError('groups.' + prior.group_key + '.models');
		}
	}
	const items = JSON.stringify(snapshot.items);
	await sql`INSERT INTO octafuse_gateway.moonlight_discovery_items
		(account_id, kind, external_id, scope, group_key, metadata, first_snapshot, last_snapshot)
		SELECT ${account}, kind, external_id, scope, group_key, metadata, ${id}, ${id}
		FROM jsonb_to_recordset(${items}::text::jsonb) AS x(kind text, external_id text, scope text, group_key text, metadata jsonb)
		ON CONFLICT (account_id, kind, scope, external_id) DO UPDATE SET
			group_key = EXCLUDED.group_key, metadata = EXCLUDED.metadata, last_snapshot = EXCLUDED.last_snapshot, removed_at = NULL`;
	const removed = await sql`UPDATE octafuse_gateway.moonlight_discovery_items SET removed_at = NOW()
		WHERE account_id = ${account} AND last_snapshot <> ${id} AND removed_at IS NULL`;
	return removed.count;
}

export async function syncDiscovery(client: PgClient, target: Target, data: unknown) {
	const { site, account } = target;
	const { body, id } = parse(data, ['base_url', 'management_token', 'version']);
	const address = body.base_url === undefined ? null : managementUrl(body.base_url);
	const secret = body.management_token;
	if (secret !== undefined && (typeof secret !== 'string' || !/^[!-~]{8,8192}$/.test(secret))) throw badRequest('Invalid management token');
	if (typeof body.version !== 'string') throw badRequest('Missing account version');
	const hash = await sha256Hex(stableStringify({ target, body, action: 'discovery.sync' }));
	const claim = await client.raw.begin(async sql => {
		const row = await lock(sql, target);
		const replay = await receipt(sql, id, hash);
		if (replay) return { replay };
		if (row.version !== body.version) throw conflict('Reload the account', 'SUPPLIER_VERSION_CONFLICT');
		if (!['new_api', 'sub2api'].includes(row.account_kind)) throw badRequest('Unsupported account type');
		const [saved] = await sql`SELECT subject, management_token, running, attempt_id,
			attempted_at > clock_timestamp() - interval '75 seconds' AS fresh
			FROM octafuse_gateway.moonlight_discovery_accounts WHERE account_id = ${account}`;
		if (saved?.running && saved.fresh) throw conflict('Sync in progress');
		const [pinned] = await sql`SELECT base_url FROM octafuse_gateway.moonlight_discovery_sites WHERE provider_id = ${site}`;
		if (secret && !address) throw badRequest('Confirm management URL');
		if (address && pinned && address !== pinned.base_url) throw conflict('Management URL changed');
		const base = managementUrl(pinned?.base_url ?? address);
		const token: string = secret ?? saved?.management_token;
		if (!token) throw badRequest('Management token required');
		if (replay === undefined) await audit(sql, target, id, hash, 'discovery.sync', null);
		else if (saved?.attempt_id !== id) throw conflict('Sync superseded');
		const [lease] = await sql`INSERT INTO octafuse_gateway.moonlight_discovery_accounts (account_id, attempt_id) VALUES (${account}, ${id})
			ON CONFLICT (account_id) DO UPDATE SET running = TRUE, attempt_id = EXCLUDED.attempt_id, attempted_at = clock_timestamp()
			RETURNING xmin::text AS generation`;
		return { base, token, generation: lease.generation, subject: saved?.subject ?? null, kind: row.account_kind };
	});
	if ('replay' in claim) return claim.replay;

	async function finish(snapshot: DiscoverySnapshot | null, failure: DiscoveryError | null) {
		return client.raw.begin(async sql => {
			const row = await lock(sql, target);
			const [current] = await sql`SELECT attempt_id, running, summary, xmin::text AS generation FROM octafuse_gateway.moonlight_discovery_accounts
				WHERE account_id = ${account} FOR UPDATE`;
			if (current?.attempt_id !== id || current.generation !== claim.generation || !current.running) throw conflict('Sync superseded');
			let removed = 0;
			if (snapshot) {
				if (row.version !== body.version) throw new DiscoveryError('account', 'drift');
				await sql`INSERT INTO octafuse_gateway.moonlight_discovery_sites (provider_id, base_url)
					VALUES (${site}, ${claim.base!}) ON CONFLICT DO NOTHING`;
				const [pinned] = await sql`SELECT base_url FROM octafuse_gateway.moonlight_discovery_sites WHERE provider_id = ${site}`;
				if (pinned.base_url !== claim.base) throw new DiscoveryError('site', 'drift');
				if (snapshot.summary.channels === false && current.summary?.channels === true) {
					throw new DiscoveryError('channels', 'unsupported');
				}
				removed = await publish(sql, account, id, snapshot);
				await sql`UPDATE octafuse_gateway.moonlight_discovery_accounts SET subject = ${snapshot.subject},
					management_token = ${claim.token!}, summary = ${JSON.stringify(snapshot.summary)}::text::jsonb, snapshot_id = ${id}
					WHERE account_id = ${account}`;
			}
			const problem = failure && { code: failure.code, scope: failure.scope.includes(claim.token!) ? 'inventory' : failure.scope };
			await sql`UPDATE octafuse_gateway.moonlight_discovery_accounts SET running = FALSE,
				failure = ${problem && JSON.stringify(problem)}::text::jsonb WHERE account_id = ${account}`;
			const [updated] = await sql`UPDATE octafuse_gateway.moonlight_supplier_accounts SET
				last_discovery_status = ${snapshot ? 'success' : 'failed'},
				last_discovered_at = CASE WHEN ${Boolean(snapshot)} THEN NOW() ELSE last_discovered_at END
				WHERE id = ${account} RETURNING xmin::text AS version`;
			const result = { id, version: updated.version, failure: problem, removed };
			await sql`UPDATE octafuse_gateway.moonlight_admin_audit_logs SET after_state =
				jsonb_set(after_state, '{result}', ${JSON.stringify(result)}::text::jsonb) WHERE id = ${id}`;
			return result;
		});
	}
	try {
		const discover = claim.kind === 'sub2api' ? discoverSub2Api : discoverNewApi;
		const snapshot = await discover(claim.base, claim.token, claim.subject);
		return await finish(snapshot, null);
	} catch (error) {
		// Even a failed SQL statement rolls back the whole snapshot before recording the attempt.
		return finish(null, error instanceof DiscoveryError ? error : new DiscoveryError('snapshot', 'storage'));
	}
}

export async function readDiscovery(client: PgClient, target: Target, query: Record<string, string>, routes: boolean) {
	const { site, account } = target;
	const page = Number(query.page ?? 1);
	const kind = query.kind ?? 'group';
	if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || !['group', 'key', 'model'].includes(kind)) {
		throw badRequest('Invalid discovery query');
	}
	return client.raw.begin('isolation level repeatable read read only', async sql => {
		const [state] = await sql`SELECT a.xmin::text AS version, a.last_discovered_at, a.last_discovery_status,
			s.base_url, d.management_token IS NOT NULL AS configured, d.attempt_id, d.attempted_at,
			d.running AND d.attempted_at > clock_timestamp() - interval '75 seconds' AS running,
			d.subject, d.summary, d.snapshot_id,
			CASE WHEN d.running AND d.attempted_at <= clock_timestamp() - interval '75 seconds'
				THEN jsonb_build_object('scope', 'account', 'code', 'timeout') ELSE d.failure END AS failure
			FROM octafuse_gateway.moonlight_supplier_accounts a
			LEFT JOIN octafuse_gateway.moonlight_discovery_accounts d ON d.account_id = a.id
			LEFT JOIN octafuse_gateway.moonlight_discovery_sites s ON s.provider_id = a.provider_id
			WHERE a.id = ${account} AND a.provider_id = ${site}`;
		if (!state) throw notFound('Account not found');
		const counts = await sql`SELECT kind, count(*)::int AS total, count(*) FILTER (WHERE removed_at IS NOT NULL)::int AS removed
			FROM octafuse_gateway.moonlight_discovery_items WHERE account_id = ${account} GROUP BY kind ORDER BY kind`;
		const items = await sql`SELECT id, xmin::text AS version, external_id, group_key, metadata, removed_at, ignored,
			resource_id, linked_group_key, first_snapshot = ${state.snapshot_id} AS is_new FROM octafuse_gateway.moonlight_discovery_items
			WHERE account_id = ${account} AND kind = ${kind} ORDER BY removed_at DESC NULLS LAST, group_key, external_id, id
			LIMIT 20 OFFSET ${(page - 1) * 20}`;
		const references = routes && items.length ? await sql`SELECT DISTINCT i.id AS item_id, r.id AS resource_id, r.name,
			m.id AS mapping_id, m.enabled AS mapping_enabled, m.gateway_model_id, m.upstream_model_name, gr.gateway_group_id
			FROM octafuse_gateway.moonlight_discovery_items i
			JOIN octafuse_gateway.moonlight_discovery_items k ON k.account_id = i.account_id AND k.kind = 'key'
				AND (i.id = k.id OR (i.kind <> 'key' AND k.linked_group_key = i.group_key))
			JOIN octafuse_gateway.moonlight_resources r ON r.id = k.resource_id AND r.supplier_account_id = k.account_id
			LEFT JOIN octafuse_gateway.moonlight_resource_model_mappings m ON m.resource_id = r.id
			LEFT JOIN octafuse_gateway.moonlight_effective_group_model_resources gr ON gr.resource_id = r.id AND gr.gateway_model_id = m.gateway_model_id
			WHERE i.id IN ${sql(items.map(item => item.id))} AND (i.kind <> 'model' OR m.upstream_model_name = i.external_id)` : [];
		const mapped = new Set(references.filter(ref => ref.mapping_enabled).map(ref => ref.item_id));
		const unmatched_model_ids = routes && kind === 'model'
			? items.filter(item => !item.removed_at && !mapped.has(item.id)).map(item => item.id)
			: undefined;
		return { ...state, counts, items, references, unmatched_model_ids, page, page_size: 20 };
	});
}

export async function updateDiscovery(client: PgClient, target: Target, item: string, data: unknown) {
	const { account } = target;
	const { body, id } = parse(data, ['ignored', 'resource_id', 'version']);
	const hash = await sha256Hex(stableStringify({ target, item, body, action: 'discovery.update' }));
	return client.raw.begin(async sql => {
		await lock(sql, target);
		const replay = await receipt(sql, id, hash);
		if (replay) return replay;
		const [row] = await sql`SELECT kind, group_key, removed_at, xmin::text AS version
			FROM octafuse_gateway.moonlight_discovery_items WHERE account_id = ${account} AND id = ${item} FOR UPDATE`;
		if (!row) throw notFound('Discovery item not found');
		if (body.version !== row.version) throw conflict('Reload discovery', 'SUPPLIER_VERSION_CONFLICT');
		if (row.kind === 'group' && typeof body.ignored === 'boolean' && body.resource_id === undefined) {
			await sql`UPDATE octafuse_gateway.moonlight_discovery_items SET ignored = ${body.ignored} WHERE id = ${item}`;
		} else if (row.kind === 'key' && body.ignored === undefined && (body.resource_id === null || typeof body.resource_id === 'string')) {
			const resource = body.resource_id;
			if (resource !== null) {
				const [local] = await sql`SELECT r.upstream_group_id FROM octafuse_gateway.moonlight_resources r
					JOIN octafuse_gateway.moonlight_discovery_items g ON g.account_id = r.supplier_account_id
						AND g.kind = 'group' AND g.external_id = ${row.group_key} AND g.removed_at IS NULL
					WHERE r.id = ${resource} AND r.supplier_account_id = ${account} AND r.resource_kind = 'api_key' FOR KEY SHARE OF r`;
				if (!local || row.removed_at) throw badRequest('Invalid resource or group');
				const [other] = await sql`SELECT k.id FROM octafuse_gateway.moonlight_discovery_items k
					JOIN octafuse_gateway.moonlight_resources r ON r.id = k.resource_id
					WHERE k.account_id = ${account} AND k.id <> ${item} AND
						((k.linked_group_key = ${row.group_key}) <> (r.upstream_group_id = ${local.upstream_group_id})) LIMIT 1`;
				if (other) throw conflict('Inconsistent group association');
			}
			await sql`UPDATE octafuse_gateway.moonlight_discovery_items SET resource_id = ${resource},
				linked_group_key = ${resource === null ? null : row.group_key} WHERE id = ${item}`;
		} else throw badRequest('Invalid discovery operation');
		const [result] = await sql`SELECT id, xmin::text AS version, ignored, resource_id
			FROM octafuse_gateway.moonlight_discovery_items WHERE id = ${item}`;
		await audit(sql, target, id, hash, 'discovery.update', result);
		return result;
	});
}
