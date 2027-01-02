import { isLegacyNewApiToken, isNewApiPat, isUpstreamUserId } from '@/lib/discovery-input';
import { sha256Hex, stableStringify, type GatewayRepositories } from '@octafuse/core';
import { discoveryClient, DiscoveryError, managementUrl, record, type DiscoverySnapshot } from './discovery-client';
import { openCredentials, sealCredentials } from './discovery-credentials';
import { discoverNewApi, verifyNewApi } from './new-api-discovery';
import { discoverSub2Api, isSub2Token, loginSub2Api, refreshSub2Api } from './sub2api-discovery';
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
	const [row] = await sql`SELECT a.account_kind, a.status, a.xmin::text AS version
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
	const groups = new Map(snapshot.items.filter(i => i.kind === 'group').map(i => [i.external_id, {
		scopes: new Set(i.metadata.modelScopes), unsupported: i.metadata.modelState === 'unsupported',
	}]));
	// Keep explicit empty partitions too. Older snapshots only recorded scopes on model rows.
	const previous = await sql`SELECT group_key, jsonb_array_elements_text(metadata->'modelScopes') AS scope
		FROM octafuse_gateway.moonlight_discovery_items WHERE account_id = ${account} AND kind = 'group' AND removed_at IS NULL
		UNION SELECT group_key, scope FROM octafuse_gateway.moonlight_discovery_items
		WHERE account_id = ${account} AND kind = 'model' AND removed_at IS NULL`;
	for (const prior of previous) {
		const group = groups.get(prior.group_key);
		if (group && !group.scopes.has(prior.scope)) {
			const unsupported = snapshot.summary.adapter === 'new_api@0.x' && group.unsupported;
			throw new DiscoveryError('groups.' + prior.group_key + '.models', unsupported ? 'groupModelsUnsupported' : 'invalid');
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

export async function previewDiscovery(client: PgClient, target: Target, data: unknown) {
	const base = managementUrl((data as { base_url?: unknown })?.base_url);
	const [account] = await client.raw`SELECT account_kind FROM octafuse_gateway.moonlight_supplier_accounts
		WHERE id = ${target.account} AND provider_id = ${target.site} AND status = 'active'`;
	if (!account || !['new_api', 'sub2api'].includes(account.account_kind)) throw notFound('Account unavailable');
	const sub2 = account.account_kind === 'sub2api';
	const path = sub2 ? '/api/v1/settings/public' : '/api/status';
	try {
		const result = await discoveryClient(base)(path, 'version');
		const version = record(result.data, 'version').version;
		if (typeof version === 'string' && /^v?\d+\.\d+\.\d+[\w.+-]{0,48}$/.test(version)) return { version };
	} catch (error) {
		if (!(error instanceof DiscoveryError)) throw error;
	}
	return { version: null };
}

function optionalUserId(value: unknown) {
	if (value === undefined) return null;
	if (!isUpstreamUserId(value)) throw badRequest('Invalid user ID');
	return value;
}

function validateNewApiToken(token: unknown, userId: string | null): asserts token is string {
	if (isNewApiPat(token)) return;
	if (!isLegacyNewApiToken(token)) throw badRequest('Invalid personal access token');
	if (!userId) throw badRequest('Upstream user ID required');
}

export async function verifyDiscovery(client: PgClient, target: Target, data: unknown) {
	const { body } = parse(data, ['verify', 'base_url', 'management_token', 'user_id', 'version', 'replace_base']);
	const base = managementUrl(body.base_url);
	const userId = optionalUserId(body.user_id);
	validateNewApiToken(body.management_token, userId);
	const [account] = await client.raw`SELECT a.xmin::text AS version, d.subject, COALESCE(d.management_base, s.base_url) AS base_url
		FROM octafuse_gateway.moonlight_supplier_accounts a
		LEFT JOIN octafuse_gateway.moonlight_discovery_accounts d ON d.account_id = a.id
		LEFT JOIN octafuse_gateway.moonlight_discovery_sites s ON s.provider_id = a.provider_id
		WHERE a.id = ${target.account} AND a.provider_id = ${target.site} AND a.status = 'active' AND a.account_kind = 'new_api'`;
	if (!account) throw notFound('Account unavailable');
	if (account.version !== body.version || (account.base_url && account.base_url !== base && body.replace_base !== true)) {
		throw conflict('Reload the account', 'SUPPLIER_VERSION_CONFLICT');
	}
	try {
		if (userId && account.subject && userId !== account.subject) throw new DiscoveryError('self.id', 'identity');
		return await verifyNewApi(base, body.management_token, account.subject ?? userId, userId ?? undefined);
	} catch (error) {
		if (!(error instanceof DiscoveryError)) throw error;
		return { failure: { code: error.code, scope: error.scope } };
	}
}

type Plan = { id: string; expires: string | null; periods: { period: string; remaining: number | null }[] };

function checkSubscriptions(previous: Plan[] | null | undefined, next: unknown) {
	if (!previous?.length) return;
	if (!Array.isArray(next)) throw new DiscoveryError('subscriptions', 'unsupported');
	// Summary has no explicit deletion marker. Omissions cannot retire known facts.
	const plans = new Map<string, Plan>(next.map(plan => [plan.id, plan]));
	for (const prior of previous) {
		const plan = plans.get(prior.id);
		if (!plan || (prior.expires && !plan.expires)) throw new DiscoveryError('subscriptions');
		for (const period of prior.periods) {
			const current = plan.periods.find(entry => entry.period === period.period);
			if (!current || (period.remaining != null && current.remaining == null)) throw new DiscoveryError('subscriptions');
		}
	}
}

function parseLogin(body: Record<string, unknown>) {
	const { email, password, challenge, totp_code } = body;
	if (email === undefined && password === undefined && challenge === undefined && totp_code === undefined) return null;
	if (body.management_token !== undefined || body.refresh_token !== undefined) throw badRequest('Mixed authorization modes');
	if (challenge !== undefined || totp_code !== undefined) {
		if (email !== undefined || password !== undefined || typeof challenge !== 'string' || challenge.length > 16384 ||
			!challenge.startsWith('moonlight:v1:') || typeof totp_code !== 'string' || !/^\d{6}$/.test(totp_code)) throw badRequest('Invalid challenge');
		return { challenge, totp_code };
	}
	if (typeof email !== 'string' || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email) ||
		typeof password !== 'string' || !password || password.length > 4096) throw badRequest('Invalid login');
	return { email, password };
}

export async function syncDiscovery(client: PgClient, target: Target, data: unknown) {
	const { site, account } = target;
	const { body, id } = parse(data, ['base_url', 'management_token', 'version', 'user_id', 'compat_user_id', 'refresh_token', 'replace_base',
		'email', 'password', 'challenge', 'totp_code']);
	const login = parseLogin(body);
	const address = body.base_url === undefined ? null : managementUrl(body.base_url);
	const secret = body.management_token;
	const refresh = body.refresh_token;
	const userId = optionalUserId(body.user_id);
	const compatibilityUserId = optionalUserId(body.compat_user_id);
	if (refresh !== undefined && !isSub2Token(refresh)) throw badRequest('Invalid refresh token');
	if (secret !== undefined && !isSub2Token(secret)) throw badRequest('Invalid management token');
	if (typeof body.version !== 'string') throw badRequest('Missing account version');
	const replacing = Boolean(login || secret || refresh);
	const exchange = secret ? undefined : refresh;
	// Never persist a password, OTP or challenge, even as a request digest.
	const receiptBody = login ? { base: address, version: body.version, mode: login.challenge ? '2fa' : 'login', replace: body.replace_base } : body;
	const hash = await sha256Hex(stableStringify({ target, body: receiptBody, action: 'discovery.sync' }));
	const claim = await client.raw.begin(async sql => {
		const row = await lock(sql, target);
		const replay = await receipt(sql, id, hash);
		if (login && replay !== undefined) throw conflict('Start a new login');
		if (replay) return { replay };
		if (row.version !== body.version) throw conflict('Reload the account', 'SUPPLIER_VERSION_CONFLICT');
		if (!['new_api', 'sub2api'].includes(row.account_kind)) throw badRequest('Unsupported account type');
		const [saved] = await sql`SELECT subject, management_token, pending_rotation, management_base, running, attempt_id,
			attempted_at > clock_timestamp() - interval '75 seconds' AS fresh
			FROM octafuse_gateway.moonlight_discovery_accounts WHERE account_id = ${account}`;
		if (saved?.running && saved.fresh) throw conflict('Sync in progress');
		const [pinned] = await sql`SELECT base_url FROM octafuse_gateway.moonlight_discovery_sites WHERE provider_id = ${site}`;
		if (row.status === 'disabled' || ((login || refresh) && row.account_kind !== 'sub2api') || (userId && row.account_kind !== 'new_api')) {
			throw badRequest('Unsupported account configuration');
		}
		if (userId && saved?.subject && userId !== saved.subject) throw conflict('Account identity changed');
		if (compatibilityUserId && row.account_kind !== 'new_api') throw badRequest('Unsupported account configuration');
		if (compatibilityUserId && (saved?.subject ?? userId) && compatibilityUserId !== (saved?.subject ?? userId)) throw conflict('Account identity changed');
		if (row.account_kind === 'new_api' && secret) validateNewApiToken(secret, compatibilityUserId ?? userId);
		if (replacing && !address) throw badRequest('Confirm management URL');
		const previous = saved?.management_base ?? pinned?.base_url;
		if (previous && address && address !== previous && !(replacing && body.replace_base === true)) throw conflict('Management URL changed');
		const base = managementUrl(address ?? previous);
		const pending = !replacing && Boolean(saved?.pending_rotation);
		const token: string = replacing ? secret ?? '' : saved?.pending_rotation ?? saved?.management_token;
		if (!token && !login && !exchange) throw badRequest('Management token required');
		if (replay === undefined) await audit(sql, target, id, hash, 'discovery.sync', null);
		else if (saved?.attempt_id !== id) throw conflict('Sync superseded');
		const [lease] = await sql`INSERT INTO octafuse_gateway.moonlight_discovery_accounts (account_id, attempt_id) VALUES (${account}, ${id})
			ON CONFLICT (account_id) DO UPDATE SET running = TRUE, attempt_id = EXCLUDED.attempt_id, attempted_at = clock_timestamp()
			RETURNING xmin::text AS generation`;
		return { base, activeBase: previous ?? base, token, pending, generation: lease.generation, subject: saved?.subject ?? userId ?? compatibilityUserId, kind: row.account_kind,
			refresh: (refresh ?? null) as string | null };
	});
	if ('replay' in claim) return claim.replay;

	const sensitive = [claim.token, claim.refresh];
	const resuming = claim.pending;
	let expectedSubject = claim.subject;
	let resumingOverride = false;
	if (login?.password) sensitive.push(login.password);
	if (login?.totp_code) sensitive.push(login.totp_code);
	let sealed = replacing ? undefined : claim.token;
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
				if (pinned.base_url !== claim.base && !body.replace_base && !claim.subject && !resumingOverride) throw new DiscoveryError('site', 'drift');
				if (snapshot.summary.channels === false && current.summary?.channels === true) {
					throw new DiscoveryError('channels', 'unsupported');
				}
				checkSubscriptions(current.summary?.plans, snapshot.summary.plans);
				removed = await publish(sql, account, id, snapshot);
				await sql`UPDATE octafuse_gateway.moonlight_discovery_accounts SET subject = ${snapshot.subject},
					management_base = ${claim.base!}, management_token = ${sealed!}, pending_rotation = NULL, renewable = ${Boolean(claim.refresh)},
					summary = ${JSON.stringify(snapshot.summary)}::text::jsonb, snapshot_id = ${id}
					WHERE account_id = ${account}`;
			} else if (claim.pending && failure && (
				['identity', 'revoked', 'inactive', 'refreshExpired'].includes(failure.code) ||
				(failure.code === 'access' && (!claim.refresh || failure.scope === 'refresh' || resuming))
			)) {
				await sql`UPDATE octafuse_gateway.moonlight_discovery_accounts SET pending_rotation = NULL WHERE account_id = ${account}`;
			}
			const reauthorize = failure?.code === 'revoked' || (claim.pending && !replacing && failure?.code === 'identity');
			const awaitingSecondFactor = !snapshot && !failure;
			const problem = failure && { code: reauthorize ? 'access' : failure.code,
				scope: sensitive.some(value => value && failure.scope.includes(value)) ? 'inventory' : failure.scope };
			await sql`UPDATE octafuse_gateway.moonlight_discovery_accounts SET running = FALSE,
				failure = CASE WHEN ${awaitingSecondFactor} THEN failure ELSE ${problem && JSON.stringify(problem)}::text::jsonb END WHERE account_id = ${account}`;
			const [updated] = awaitingSecondFactor ? [row] : await sql`UPDATE octafuse_gateway.moonlight_supplier_accounts SET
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
		let legacyUserId = compatibilityUserId ?? (isLegacyNewApiToken(secret) ? userId : null) ?? undefined;
		if (login) {
			const binding = JSON.stringify(['sub2api-2fa', site, account, target.actor, claim.base, body.version]);
			let result;
			if (login.challenge !== undefined) {
				const challenge = await openCredentials(account, binding, login.challenge).catch(() => null);
				if (!challenge?.expiresAt || challenge.expiresAt <= Date.now()) throw new DiscoveryError('login2fa', 'invalidCode');
				sensitive.push(challenge.token);
				result = await loginSub2Api(claim.base, { temp_token: challenge.token, totp_code: login.totp_code });
			} else {
				result = await loginSub2Api(claim.base, { email: login.email, password: login.password });
			}
			if (result.challenge !== undefined) {
				const challenge = await sealCredentials(account, binding, result.challenge, null, { expiresAt: Date.now() + 300000 });
				const completed = await finish(null, null);
				return { ...completed, challenge };
			}
			if ([result.token, result.refresh].some(value => value && sensitive.includes(value))) throw new DiscoveryError('login');
			if (claim.subject && result.subject !== claim.subject) throw new DiscoveryError('login', 'identity');
			expectedSubject = result.subject;
			claim.token = result.token;
			claim.refresh = result.refresh ?? null;
			sensitive.push(claim.token, claim.refresh);
		} else if (!replacing) {
			const credentials = await openCredentials(account, claim.base, claim.token);
			if (claim.pending && credentials.candidateBase) {
				claim.base = managementUrl(credentials.candidateBase);
				resumingOverride = true;
			}
			if (claim.pending && credentials.candidateSubject) {
				if (expectedSubject && expectedSubject !== credentials.candidateSubject) throw new DiscoveryError('profile.id', 'identity');
				expectedSubject = credentials.candidateSubject;
			}
			claim.token = credentials.token;
			claim.refresh = credentials.refresh;
			legacyUserId ??= credentials.compatibilityUserId;
			sensitive.push(claim.token, claim.refresh);
		}
		// Keep a successful Sub2API exchange recoverable until the complete inventory can be published.
		const stage = async () => {
			sealed = await sealCredentials(account, claim.activeBase, claim.token, claim.refresh, {
				candidateBase: claim.base === claim.activeBase ? undefined : claim.base,
				candidateSubject: expectedSubject ?? undefined,
			});
			const [lease] = await client.raw`UPDATE octafuse_gateway.moonlight_discovery_accounts SET
				pending_rotation = ${sealed}, management_base = COALESCE(management_base, ${claim.activeBase}), attempted_at = clock_timestamp()
				WHERE account_id = ${account} AND subject IS NOT DISTINCT FROM ${claim.subject} AND attempt_id = ${id}
				AND running AND xmin::text = ${claim.generation}
				RETURNING xmin::text AS generation`;
			if (!lease) throw conflict('Sync superseded');
			claim.generation = lease.generation;
			claim.pending = true;
		};
		const rotate = async (refreshToken: string) => {
			const rotated = await refreshSub2Api(claim.base, refreshToken);
			sensitive.push(rotated.token, rotated.refresh);
			claim.token = rotated.token;
			claim.refresh = rotated.refresh;
			await stage();
		};
		if (login) await stage();
		if (exchange) await rotate(exchange);
		let snapshot: DiscoverySnapshot;
		try {
			snapshot = claim.kind === 'new_api' ? await discoverNewApi(claim.base, claim.token, expectedSubject, legacyUserId)
				: await discoverSub2Api(claim.base, claim.token, expectedSubject);
		} catch (error) {
			if (!(error instanceof DiscoveryError) || error.code !== 'access' || !claim.refresh || claim.kind !== 'sub2api') throw error;
			// A saved candidate can expire before the user resumes, even before the first snapshot.
			// Never repeat a login or a refresh exchange in the same attempt.
			if (login || exchange || (!resuming && !claim.subject)) throw error;
			await rotate(claim.refresh);
			snapshot = await discoverSub2Api(claim.base, claim.token, expectedSubject);
		}
		if (!sealed || sealed === claim.token || claim.base !== claim.activeBase) {
			sealed = await sealCredentials(account, claim.base, claim.token, claim.refresh, { compatibilityUserId: legacyUserId });
		}
		const serialized = JSON.stringify(snapshot);
		if (sensitive.some(value => value && serialized.includes(value.length < 8 ? JSON.stringify(value) : JSON.stringify(value).slice(1, -1)))) throw new DiscoveryError('inventory');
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
			COALESCE(d.management_base, s.base_url) AS base_url, d.management_base, s.base_url AS site_base, d.renewable,
			d.management_token IS NOT NULL AS configured, d.pending_rotation IS NOT NULL AS rotation_pending, d.attempt_id, d.attempted_at,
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

type RemoteGroup = { id: string; local_group_id: string | null; external_id: string; name: string };

// Only an explicit metadata link may assign an ungrouped key. Never match on aliases.
async function groupDiscoveredKey(sql: Transaction, account: string, resource: string, remote: RemoteGroup) {
	const [key] = await sql`SELECT r.upstream_group_id, c.api_key FROM octafuse_gateway.moonlight_resources r
		JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
		WHERE r.id = ${resource} AND r.supplier_account_id = ${account} AND r.resource_kind = 'api_key' FOR UPDATE OF r`;
	if (!key || key.upstream_group_id) return;
	let group = remote.local_group_id;
	if (!group) {
		const [bound] = await sql`SELECT r.upstream_group_id FROM octafuse_gateway.moonlight_discovery_items k
			JOIN octafuse_gateway.moonlight_resources r ON r.id = k.resource_id
			WHERE k.account_id = ${account} AND k.linked_group_key = ${remote.external_id} LIMIT 1`;
		group = bound?.upstream_group_id;
	}
	if (!group) {
		group = crypto.randomUUID();
		await sql`INSERT INTO octafuse_gateway.moonlight_upstream_groups (id, supplier_account_id, external_id, name)
			VALUES (${group}, ${account}, ${group}, ${remote.name.slice(0, 160)})`;
		await sql`UPDATE octafuse_gateway.moonlight_discovery_items SET local_group_id = ${group} WHERE id = ${remote.id}`;
	}
	const [duplicate] = await sql`SELECT 1 FROM octafuse_gateway.moonlight_resources r
		JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
		WHERE r.upstream_group_id = ${group} AND r.resource_kind = 'api_key' AND btrim(c.api_key) = btrim(${key.api_key}) LIMIT 1`;
	if (duplicate) throw conflict('Key already in group', 'SUPPLIER_DUPLICATE_CREDENTIAL');
	await sql`UPDATE octafuse_gateway.moonlight_resources SET upstream_group_id = ${group} WHERE id = ${resource}`;
}

export async function updateDiscovery(client: PgClient, target: Target, item: string, data: unknown) {
	const { account } = target;
	const { body, id } = parse(data, ['ignored', 'resource_id', 'version']);
	const hash = await sha256Hex(stableStringify({ target, item, body, action: 'discovery.update' }));
	return client.raw.begin(async sql => {
		if (body.resource_id) await sql`SELECT id FROM octafuse_gateway.providers WHERE id = ${target.site} FOR UPDATE`;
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
				// Use the same lock order as group creation. Recheck associations in a fresh statement after waiting.
				const [remote] = await sql<RemoteGroup[]>`SELECT id, local_group_id, external_id, coalesce(metadata->>'name', external_id) AS name FROM octafuse_gateway.moonlight_discovery_items
					WHERE account_id = ${account} AND kind = 'group' AND external_id = ${row.group_key}
					AND removed_at IS NULL FOR UPDATE`;
				if (!remote || row.removed_at) throw badRequest('Invalid resource or group');
				await groupDiscoveredKey(sql, account, resource, remote);
				const [local] = await sql`SELECT r.upstream_group_id FROM octafuse_gateway.moonlight_resources r
					JOIN octafuse_gateway.moonlight_upstream_groups local ON local.id = r.upstream_group_id
					WHERE r.id = ${resource} AND r.supplier_account_id = ${account} AND r.resource_kind = 'api_key'
						AND NOT EXISTS (SELECT 1 FROM octafuse_gateway.moonlight_discovery_items linked
							WHERE linked.local_group_id = local.id AND linked.id <> ${remote.id})
					FOR KEY SHARE OF r`;
				if (!local) throw badRequest('Invalid resource or group');
				if (remote.local_group_id && remote.local_group_id !== local.upstream_group_id) throw conflict('Group already linked');
				const [other] = await sql`SELECT k.id FROM octafuse_gateway.moonlight_discovery_items k
					JOIN octafuse_gateway.moonlight_resources r ON r.id = k.resource_id
					WHERE k.account_id = ${account} AND k.id <> ${item} AND
						((k.linked_group_key = ${row.group_key}) <> (r.upstream_group_id = ${local.upstream_group_id})) LIMIT 1`;
				if (other) throw conflict('Inconsistent group association');
				// Move the ignore flag to the single row that will represent both groups.
				await sql`WITH moved AS (
					UPDATE octafuse_gateway.moonlight_upstream_groups SET ignored = FALSE
					WHERE id = ${local.upstream_group_id} AND ignored RETURNING id
				) UPDATE octafuse_gateway.moonlight_discovery_items SET ignored = TRUE
					WHERE id = ${remote.id} AND EXISTS (SELECT 1 FROM moved)`;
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
