import { routeSource, verifyRoutePermissions } from '@/lib/services/admin/moonlight-route-source';
import { authorizedGroupModels, GroupRouteSaveRejection, readGroupRoute, readGroupRouteCatalog, saveGroupRoute } from '@/lib/services/admin/moonlight-group-routes';
import { postReceipt, reconciliation, walletHistory, walletOriginals } from '@/lib/services/admin/moonlight-wallet';
import { modelPrice } from '@/lib/services/admin/moonlight-prices';
import { bodyLimit } from 'hono/body-limit';
import { Hono, type Context } from 'hono';
import { mutateSupplier, readSupplier } from '@/lib/services/admin/supplier-service';
import { isAdminServiceError } from '@/lib/services/admin/errors';
import { hasAdminPermission } from '@/lib/admin-principal';
import { previewDiscovery, readDiscovery, syncDiscovery, updateDiscovery, verifyDiscovery } from '@/lib/services/admin/discovery-service';
import { discoverResource } from '@/lib/services/admin/key-discovery';
import { discoveryGroups } from '@/lib/services/admin/discovery-groups';
import { setSupplierMappingStatus, listSupplierMappings, saveSupplierMapping } from '@/lib/services/admin/supplier-mappings';
import { jsonErr } from './error-response';
import { validateMoonlightGatewayGroupInput } from '@octafuse/core';
import type { AdminEnv } from '@/lib/admin-env';
import { requireAdminPrincipal } from '@/lib/middleware/admin-auth';
import { DEFAULT_GROUP_CONFIG_KEY, EXTERNAL_USERS_ENABLED_CONFIG_KEY } from '@/lib/services/admin/moonlight-key-issuance';

export const adminMoonlightRoutes = new Hono<AdminEnv>();
adminMoonlightRoutes.use('*', requireAdminPrincipal);

function supplierError(c: Context, error: unknown) {
	if (isAdminServiceError(error)) return jsonErr(c, error.status, error.message, error.code);
	// Database errors can contain bound credentials. Never forward or log their details.
	const code = (error as { code?: string })?.code;
	if (code === '23505') return jsonErr(c, 409, 'Duplicate account name or direct authorization');
	if (code === '23503') return jsonErr(c, 400, 'Invalid supplier account or upstream group');
	return jsonErr(c, 500, 'Supplier operation failed');
}

for (const collection of ['accounts', 'users']) {
	adminMoonlightRoutes.on(['GET', 'POST'], '/' + collection + '/:owner/wallet', async context => {
		const repos = context.get('repositories');
		if (repos.client.driver !== 'postgres') return jsonErr(context, 501, 'PostgreSQL required');
		const owner = context.req.param('owner')!;
		const supplier = collection === 'accounts';
		try {
			const original = context.req.query('original');
			const data = context.req.method === 'POST'
				? await postReceipt(repos, owner, supplier, context.get('principal').id, await context.req.json().catch(() => null))
				: original === undefined
					? await walletHistory(repos.client, owner, supplier, context.req.query('from'), context.req.query('until'))
					: await walletOriginals(repos.client, owner, supplier, original);
			return context.json({ success: true, data });
		} catch (error) {
			if ((error as { code?: string }).code === '23505') return jsonErr(context, 409, 'Duplicate wallet reference', 'WALLET_REFERENCE_CONFLICT');
			return supplierError(context, error);
		}
	});
}

adminMoonlightRoutes.get('/reconciliation', async context => {
	const { client } = context.get('repositories');
	if (client.driver !== 'postgres') return jsonErr(context, 501, 'PostgreSQL required');
	try {
		const data = await reconciliation(client, context.req.query('from'), context.req.query('until'));
		return context.json({ success: true, data });
	} catch (error) { return supplierError(context, error); }
});

adminMoonlightRoutes.get('/prices/:model', async context => {
	const { client } = context.get('repositories');
	if (client.driver !== 'postgres') return jsonErr(context, 501, 'PostgreSQL required');
	try {
		const [row] = await client.raw`SELECT COALESCE(gm.pricing_profile, catalog.pricing_profile) AS profile, gm.price_source
			FROM octafuse_gateway.moonlight_gateway_models gm LEFT JOIN octafuse_gateway.models catalog USING (id)
			WHERE gm.id = ${context.req.param('model')}`;
		if (!row) return jsonErr(context, 404, 'Gateway model not found');
		return context.json({ success: true, data: row });
	} catch (error) { return supplierError(context, error); }
});

for (const action of ['preview', 'apply'] as const) {
	adminMoonlightRoutes.post('/prices/' + action, async context => {
		try {
			const body = await context.req.json().catch(() => null);
			const data = await modelPrice(context.get('repositories'), context.env, context.get('principal').id, body, action);
			return context.json({ success: true, data });
		} catch (error) { return supplierError(context, error); }
	});
}

const discovery = '/sites/:site/accounts/:account/discovery';
for (const path of ['/discovery-counts', '/sites/:site/discovery-groups']) {
	adminMoonlightRoutes.get(path, async c => {
		const client = c.get('repositories').client;
		if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
		try {
			const data = await discoveryGroups(client, c.req.param('site') ?? null, c.req.query(), hasAdminPermission(c.get('principal'), 'routes.read'));
			return c.json({ success: true, data });
		} catch (error) { return supplierError(c, error); }
	});
}
async function discoveryRequest(c: Context<AdminEnv>) {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
	const principal = c.get('principal');
	const target = { site: c.req.param('site')!, account: c.req.param('account')!, actor: principal.id };
	try {
		if (c.req.method === 'GET') {
			const data = await readDiscovery(client, target, c.req.query(), hasAdminPermission(principal, 'routes.read'));
			return c.json({ success: true, data });
		}
		const body = await c.req.json().catch(() => null);
		if (c.req.method === 'PATCH') {
			return c.json({ success: true, data: await updateDiscovery(client, target, c.req.param('item')!, body) });
		}
		if (body?.verify === true) {
			const data = await verifyDiscovery(client, target, body);
			c.header('Cache-Control', 'no-store');
			return 'failure' in data ? c.json({ success: false, data }, 422) : c.json({ success: true, data });
		}
		if (body?.preview === true) return c.json({ success: true, data: await previewDiscovery(client, target, body) });
		c.header('Cache-Control', 'no-store');
		const data = await syncDiscovery(client, target, body);
		return c.json({ success: !data.failure, data }, data.failure ? 422 : 200);
	} catch (error) {
		return supplierError(c, error);
	}
}
adminMoonlightRoutes.get(discovery, discoveryRequest);
adminMoonlightRoutes.post(discovery, discoveryRequest);
adminMoonlightRoutes.patch(discovery + '/:item', discoveryRequest);

adminMoonlightRoutes.get('/sites/:site', async c => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
	try {
		return c.json({ success: true, data: await readSupplier(client, c.req.param('site')) });
	} catch (error) {
		return supplierError(c, error);
	}
});

adminMoonlightRoutes.post('/sites/:site/resources/:resource/discovery', async c => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
	try {
		const body = await c.req.json().catch(() => null);
		const data = await discoverResource(client, c.req.param('site'), c.req.param('resource'), c.get('principal').id, body);
		return c.json({ success: true, data });
	} catch (error) { return supplierError(c, error); }
});

adminMoonlightRoutes.get('/sites/:site/resources/:resource/mappings', async c => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
	try {
		return c.json({ success: true, data: await listSupplierMappings(client, c.req.param('site'), c.req.param('resource'), hasAdminPermission(c.get('principal'), 'routes.read')) });
	} catch (error) { return supplierError(c, error); }
});
adminMoonlightRoutes.post('/sites/:site/resources/:resource/mappings', async c => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
	try {
		const body = await c.req.json().catch(() => null);
		return c.json({ success: true, data: await saveSupplierMapping(client, c.req.param('site'), c.get('principal').id, c.req.param('resource'), body) }, 201);
	} catch (error) { return supplierError(c, error); }
});
adminMoonlightRoutes.patch('/sites/:site/resources/:resource/mappings/:id', async c => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
	try {
		const body = await c.req.json().catch(() => null);
		if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean' ||
			Object.keys(body).some(key => !['enabled', 'version', 'impact', 'capabilities'].includes(key)) ||
			(body.version !== undefined && typeof body.version !== 'string') ||
			(body.impact !== undefined && typeof body.impact !== 'string')) return jsonErr(c, 400, 'Invalid mapping status');
		return c.json({ success: true, data: await setSupplierMappingStatus(client, c.req.param('site'), c.get('principal').id,
			c.req.param('resource'), c.req.param('id'), body, hasAdminPermission(c.get('principal'), 'routes.read')) });
	} catch (error) { return supplierError(c, error); }
});

for (const collection of ['accounts', 'groups', 'resources'] as const) {
	const path = '/sites/:site/' + collection;
	const write = async (c: Context<AdminEnv>) => {
		const client = c.get('repositories').client;
		if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
		try {
			const body = await c.req.text();
			const data = await mutateSupplier(client, c.req.param('site')!, c.get('principal').id, collection,
				c.req.method, c.req.param('id'), body ? JSON.parse(body) : {});
			return c.json({ success: true, data }, c.req.method === 'POST' ? 201 : 200);
		} catch (error) {
			if (error instanceof SyntaxError) return jsonErr(c, 400, 'Invalid JSON');
			return supplierError(c, error);
		}
	};
	adminMoonlightRoutes.post(path, write);
	adminMoonlightRoutes.patch(path + '/:id', write);
	adminMoonlightRoutes.delete(path + '/:id', write);
}

adminMoonlightRoutes.get('/groups', async (c) => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') {
		return c.json({ success: false, message: 'MoonLight routing data requires PostgreSQL' }, 501);
	}
	const rows = await client.raw`
		SELECT id, name, description, enabled, selection_strategy, model_routing_enabled,
			ARRAY(SELECT gm.gateway_model_id FROM octafuse_gateway.moonlight_group_models gm WHERE gm.gateway_group_id=g.id ORDER BY gm.gateway_model_id) AS model_ids,
			prefer_request_protocol, allow_protocol_conversion, policy_version, billing_mode, billing_multiplier,
			break_even_enabled, sticky_idle_ttl_seconds, created_at, updated_at,
			(SELECT count(*)::int FROM octafuse_gateway.moonlight_group_models gm WHERE gm.gateway_group_id = g.id) AS model_count
		FROM octafuse_gateway.moonlight_gateway_groups g ORDER BY name, id
	`;
	return c.json({ success: true, data: rows, count: rows.length });
});

adminMoonlightRoutes.post('/groups', async (c) => {
	let body: unknown;
	try { body = await c.req.json(); } catch {
		return c.json({ success: false, message: 'Invalid JSON body' }, 400);
	}
	const parsed = validateMoonlightGatewayGroupInput(body);
	if (!parsed.ok) return c.json({ success: false, message: parsed.message }, 400);
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') {
		return c.json({ success: false, message: 'MoonLight routing data requires PostgreSQL' }, 501);
	}
	const group = parsed.value;
	const [data] = await client.raw`
		INSERT INTO octafuse_gateway.moonlight_gateway_groups
			(id, name, description, enabled, selection_strategy, prefer_request_protocol, allow_protocol_conversion)
		VALUES (${crypto.randomUUID()}, ${group.name}, ${group.description}, ${group.enabled}, ${group.selection_strategy},
			${group.prefer_request_protocol}, ${group.allow_protocol_conversion})
		ON CONFLICT (name) DO NOTHING
		RETURNING id, name, description, enabled, selection_strategy, prefer_request_protocol,
			allow_protocol_conversion, policy_version, billing_mode, billing_multiplier,
			break_even_enabled, sticky_idle_ttl_seconds, created_at, updated_at
	`;
	if (!data) return c.json({ success: false, message: 'Group name already exists' }, 409);
	return c.json({ success: true, data }, 201);
});

async function groupRouteRequest(c: Context<AdminEnv>) {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
	const id = c.req.param('groupId');
	try {
		if (c.req.method === 'GET') {
			return c.json({ success: true, data: id ? await readGroupRoute(client, id) : await readGroupRouteCatalog(client, c.req.query('legacy') === '1') });
		}
		const data = await saveGroupRoute(client, c.get('principal'), id ?? null, await c.req.json().catch(() => null));
		return c.json({ success: true, data }, id ? 200 : 201);
	} catch (error) {
		if (error instanceof GroupRouteSaveRejection) {
			return c.json({ success: false, message: error.message, code: error.code, request_id: error.requestId }, error.status);
		}
		if (isAdminServiceError(error)) return jsonErr(c, error.status, error.message);
		const code = (error as { code?: string })?.code;
		if (code === '23505') return jsonErr(c, 409, 'Group name already exists');
		if (code === '23503' || code === '40001' || code === '40P01') return jsonErr(c, 409, 'Route references changed. Check the draft and retry.');
		return jsonErr(c, 500, 'Group route operation failed');
	}
}
const routeBodyLimit = bodyLimit({ maxSize: 4 * 1024 * 1024, onError: c => jsonErr(c, 413, 'Route configuration is too large') });
for (const action of ['preview','confirm']) {
	adminMoonlightRoutes.post('/route-source/' + action, routeBodyLimit, async c => {
		const client = c.get('repositories').client;
		if (client.driver !== 'postgres') return jsonErr(c, 501, 'PostgreSQL required');
		try {
			const data = await routeSource(client,c.get('principal'),await c.req.json().catch(() => null),action === 'confirm');
			return c.json({ success:true, data });
		} catch (error) {
			if (isAdminServiceError(error)) return jsonErr(c,error.status,error.message);
			if ((error as { code?: string }).code === '23505') return jsonErr(c, 409, 'Snapshot conflicts with an existing name or revision. Preview again.');
			if (['23503','40001','40P01'].includes((error as {code:string}).code)) return jsonErr(c,409,'References changed. Preview again.');
			throw error;
		}
	});
}
adminMoonlightRoutes.get('/group-route-catalog', groupRouteRequest);
adminMoonlightRoutes.get('/groups/:groupId/routes', groupRouteRequest);
adminMoonlightRoutes.post('/group-routes', routeBodyLimit, groupRouteRequest);
adminMoonlightRoutes.put('/groups/:groupId/routes', routeBodyLimit, groupRouteRequest);

adminMoonlightRoutes.get('/users/:userId/groups', async (c) => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return c.json({ success: false, message: 'MoonLight data requires PostgreSQL' }, 501);
	const userId = c.req.param('userId');
	const [config] = await client.raw`SELECT value FROM octafuse_gateway.system_config WHERE key = ${DEFAULT_GROUP_CONFIG_KEY}`;
	const rows = await client.raw`SELECT g.id, g.name, g.enabled, TRUE AS authorized
		FROM octafuse_gateway.moonlight_gateway_groups g
		JOIN octafuse_gateway.moonlight_user_group_authorizations a
			ON a.gateway_group_id = g.id AND a.user_id = ${userId}
		ORDER BY g.name, g.id`;
	const defaultGroupId = String(config?.value ?? '');
	return c.json({ success: true, data: rows.map(row => ({ ...row, is_default: row.id === defaultGroupId })) });
});

adminMoonlightRoutes.get('/user-groups', async (c) => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return c.json({ success: false, message: 'MoonLight data requires PostgreSQL' }, 501);
	const [config] = await client.raw`SELECT value FROM octafuse_gateway.system_config WHERE key = ${DEFAULT_GROUP_CONFIG_KEY}`;
	const [externalConfig] = await client.raw`SELECT value FROM octafuse_gateway.system_config WHERE key = ${EXTERNAL_USERS_ENABLED_CONFIG_KEY}`;
	const userId = c.req.query('user_id') || null;
	const groups = await client.raw`SELECT g.id, g.name, g.enabled, (a.user_id IS NOT NULL) AS authorized
		FROM octafuse_gateway.moonlight_gateway_groups g
		LEFT JOIN octafuse_gateway.moonlight_user_group_authorizations a
			ON a.gateway_group_id = g.id AND a.user_id = ${userId}
		ORDER BY g.name, g.id`;
	const defaultGroupId = String(config?.value ?? '');
	return c.json({ success: true, data: {
		groups: groups.map(group => ({ ...group, is_default: group.id === defaultGroupId })),
		external_users_enabled: externalConfig?.value === 'true',
	} });
});

adminMoonlightRoutes.put('/users/:userId/groups/:groupId', async (c) => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return c.json({ success: false, message: 'MoonLight data requires PostgreSQL' }, 501);
	const userId = c.req.param('userId');
	const groupId = c.req.param('groupId');
	const [row] = await client.raw.begin(async tx => {
		await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 734219))`;
		return tx`
		INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id, granted_by)
		SELECT ${userId}, g.id, ${c.get('principal').id}
		FROM octafuse_gateway.moonlight_gateway_groups g
		JOIN octafuse_gateway.users u ON u.id = ${userId}
		WHERE g.id = ${groupId}
		FOR KEY SHARE OF g, u
		ON CONFLICT (user_id, gateway_group_id) DO UPDATE SET granted_by = EXCLUDED.granted_by
		RETURNING user_id, gateway_group_id, granted_by, created_at`;
	});
	if (!row) return c.json({ success: false, message: 'User or gateway group not found' }, 404);
	return c.json({ success: true, data: row }, 201);
});

adminMoonlightRoutes.delete('/users/:userId/groups/:groupId', async (c) => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return c.json({ success: false, message: 'MoonLight data requires PostgreSQL' }, 501);
	const userId = c.req.param('userId');
	const groupId = c.req.param('groupId');
	// A fresh statement after acquiring the grant lock sees any binding that committed while we waited.
	const detached = await client.raw.begin(async (tx) => {
		await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 734219))`;
		const [grant] = await tx`DELETE FROM octafuse_gateway.moonlight_user_group_authorizations
			WHERE user_id = ${userId} AND gateway_group_id = ${groupId} RETURNING user_id`;
		if (!grant) return 0;
		const keys = await tx`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = NULL, updated_at = NOW()
			WHERE user_id = ${userId} AND moonlight_group_id = ${groupId}`;
		return keys.count;
	});
	return c.json({ success: true, data: { user_id: userId, gateway_group_id: groupId, detached_keys: detached } });
});

function parseAccess(value: unknown) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	if (Object.keys(value).some(key => !['group_id', 'mode', 'model_ids'].includes(key))) return null;
	const { group_id: groupId, mode, model_ids: ids } = value as Record<string, unknown>;
	if (typeof groupId !== 'string' || !groupId.trim()) return null;
	if (mode !== undefined && mode !== 'all' && mode !== 'allowlist' && mode !== 'denylist') return null;
	if (mode === 'all' && Array.isArray(ids) && !ids.length) return { groupId, mode, ids: undefined };
	if (ids !== undefined) {
		if (mode !== 'allowlist' && mode !== 'denylist') return null;
		if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim() || id !== id.trim())) return null;
		if (mode === 'allowlist' && !ids.length) return null;
	}
	return { groupId, mode, ids };
}

adminMoonlightRoutes.get('/keys/:keyId/access', async (c) => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return c.json({ success: false, message: 'MoonLight data requires PostgreSQL' }, 501);
	const keyId = c.req.param('keyId');
	const [key] = await client.raw`SELECT k.id, k.user_id, k.moonlight_enabled, k.moonlight_group_id,
		k.moonlight_model_access_mode, k.moonlight_model_ids, g.name AS group_name,
		(SELECT action='routing.migrate' FROM octafuse_gateway.moonlight_admin_audit_logs
		 WHERE subject_type='key' AND subject_id=k.id AND action IN ('routing.migrate','routing.rollback') ORDER BY created_at DESC,id DESC LIMIT 1) AS migrated
		FROM octafuse_gateway.api_keys k
		LEFT JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = k.moonlight_group_id
		WHERE k.id = ${keyId}`;
	if (!key) return c.json({ success: false, message: 'Key not found' }, 404);
	const groups = await authorizedGroupModels(client,key.user_id);
	return c.json({ success: true, data: {
		key: { ...key, moonlight_model_ids: Array.isArray(key.moonlight_model_ids) ? key.moonlight_model_ids : [] },
		groups,
	} });
});

adminMoonlightRoutes.patch('/keys/:keyId/access', async (c) => {
	const client = c.get('repositories').client;
	if (client.driver !== 'postgres') return c.json({ success: false, message: 'MoonLight data requires PostgreSQL' }, 501);
	const access = parseAccess(await c.req.json().catch(() => null));
	if (!access) return c.json({ success: false, message: 'Invalid group or model access settings' }, 400);
	const { groupId, mode, ids } = access;
	const keyId = c.req.param('keyId');
	const row = await client.raw.begin(async (tx) => {
		// Lock group and grant before the key so revoke/delete cannot leave a stale binding.
		const [grant] = await tx`SELECT a.user_id FROM octafuse_gateway.moonlight_gateway_groups g
			JOIN octafuse_gateway.moonlight_user_group_authorizations a ON a.gateway_group_id = g.id
			JOIN octafuse_gateway.api_keys k ON k.user_id = a.user_id
			WHERE g.id = ${groupId} AND k.id = ${keyId} FOR KEY SHARE OF g, a`;
		if (!grant) return null;
		const [key] = await tx`SELECT moonlight_model_ids, moonlight_enabled, moonlight_group_id FROM octafuse_gateway.api_keys
			WHERE id = ${keyId} AND user_id = ${grant.user_id} FOR UPDATE`;
		if (!key) return null;
		if (key.moonlight_group_id !== groupId || !key.moonlight_enabled) {
			try {
				await verifyRoutePermissions(tx, c.get('principal'), ['user_keys.write','routes.write']);
			} catch (error) {
				if (isAdminServiceError(error) && error.status === 403) return 'denied';
				throw error;
			}
		}
		if (!key.moonlight_enabled) return 'legacy';
		if (mode === 'allowlist' && !(ids ?? key.moonlight_model_ids).length) return 'empty';
		const [updated] = await tx`UPDATE octafuse_gateway.api_keys
			SET moonlight_group_id = ${groupId},
				moonlight_model_access_mode = COALESCE(${mode ?? null}, moonlight_model_access_mode),
				moonlight_model_ids = COALESCE(${ids ? JSON.stringify(ids) : null}::text::jsonb, moonlight_model_ids),
				updated_at = NOW()
			WHERE id = ${keyId}
			RETURNING id, user_id, moonlight_group_id, moonlight_model_access_mode, moonlight_model_ids`;
		return updated;
	});
	if (row === 'denied') return jsonErr(c,403,'Changing groups requires routes.write and user_keys.write');
	if (row === 'legacy') return jsonErr(c,409,'Preview and confirm the routing source change first');
	if (row === 'empty') return c.json({ success: false, message: 'Allowlist requires model IDs' }, 400);
	if (!row) return c.json({ success: false, message: 'Key or user group authorization not found' }, 404);
	return c.json({ success: true, data: row });
});
