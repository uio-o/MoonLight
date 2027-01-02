import assert from 'node:assert/strict';
import test from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createAdminApp } from '@/lib/admin-app';
import type { AdminPermission } from '@/lib/admin-principal';
import type { readDiscovery } from '@/lib/services/admin/discovery-service';
import { newApiFixture } from './new-api-fixture';

const db = process.env.MOONLIGHT_TEST_DATABASE_URL;
process.env.MOONLIGHT_DISCOVERY_SECRET = crypto.randomUUID();

test('M2: New API account snapshots through authenticated admin routes', { skip: !db }, async t => {
	const storage = await createPostgresStorageContext(db!);
	assert.equal(storage.client.driver, 'postgres');
	const sql = storage.client.raw;
	const app = createAdminApp();
	const { createProxyApp } = await import(new URL('../../../../proxy/src/app.ts', import.meta.url).href);
	const proxy = createProxyApp(async () => storage);
	const site = crypto.randomUUID();
	const a20User = site + '-m5-a20-user';
	const secondGatewayGroup = site + '-m5-a20-group';
	const actor = 'admin_key:' + site;
	const url = '/admin/moonlight/sites/' + site;
	const { base, tokens, legacyToken, discarded, state, calls, modelCalls, waiting, close } = await newApiFixture();
	t.after(async () => {
		close();
		try {
			await sql`DELETE FROM octafuse_gateway.admin_api_keys WHERE id=${site}`;
			await sql`DELETE FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${a20User}`;
			await sql`DELETE FROM octafuse_gateway.api_keys WHERE id = ${site + '-m5-a20-key'}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${a20User}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_group_model_resources WHERE gateway_group_id IN (${site}, ${site + '-m5-a20-group'})`;
			await sql`DELETE FROM octafuse_gateway.moonlight_group_models WHERE gateway_group_id IN (${site}, ${site + '-m5-a20-group'})`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id IN (${site}, ${secondGatewayGroup})`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${actor}`;
		} finally { await sql.end(); }
	});
	function request(path: string, method = 'GET', body?: object, permissions: AdminPermission[] = ['providers.write']) {
		return app.request(path, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }, {
			STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions },
		});
	}
	async function create(path: string, body: object) {
		const res = await request(path, 'POST', body);
		assert.ok(res.ok, path + ' ' + res.status);
		return (await res.json() as { data: { id: string } }).data.id;
	}
	await create('/admin/providers', { id: site, name: site, kind: '__custom__', resource_only: true,
		endpoints: { openai: { base: base + '/v1' } } });
	const account = await create(url + '/accounts', { name: 'First', account_kind: 'new_api' });
	const other = await create(url + '/accounts', { name: 'Second', account_kind: 'new_api' });
	const path = url + '/accounts/' + account + '/discovery';
	const second = url + '/accounts/' + other + '/discovery';
	async function read(endpoint = path, routes = false) {
		const res = await request(endpoint, 'GET', undefined, routes ? ['providers.read', 'routes.read'] : ['providers.read']);
		assert.equal(res.status, 200);
		const text = await res.text();
		for (const token of [...tokens, legacyToken, discarded]) assert.ok(!text.includes(token));
		return JSON.parse(text).data as Awaited<ReturnType<typeof readDiscovery>> & Record<string, unknown> & { failure: { code: string; scope: string } | null };
	}
	async function sync(status = 200, endpoint = path, fields = {}) {
		const body = { version: (await read(endpoint)).version, request_id: crypto.randomUUID(), ...fields };
		const res = await request(endpoint, 'POST', body);
		assert.equal(res.status, status, state.fault + ' ' + await res.text());
		return read(endpoint);
	}
	const before = await read();
	const verify = { verify: true, request_id: crypto.randomUUID(), version: before.version, base_url: base, management_token: tokens[0] };
	assert.equal((await request(path, 'POST', verify, ['providers.read'])).status, 403);
	assert.equal(calls.length, 0);
	async function checkIdentity(fields: object, expected: object, status = 200) {
		const response = await request(path, 'POST', { ...verify, ...fields });
		assert.equal(response.status, status);
		const text = await response.text();
		for (const secret of [...tokens, legacyToken, discarded]) assert.ok(!text.includes(secret));
		assert.deepEqual(JSON.parse(text).data, expected);
	}
	await checkIdentity({}, { subject: '1', username: 'member-1' });
	assert.deepEqual(calls, ['GET /panel/api/user/self']);
	for (const value of ['sk-' + crypto.randomUUID(), crypto.randomUUID(), 'invalid.invalid.invalid']) {
		assert.equal((await request(path, 'POST', { ...verify, management_token: value })).status, 400);
	}
	assert.equal(calls.length, 1);
	await checkIdentity({ user_id: '2' }, { failure: { code: 'identity', scope: 'self.id' } }, 422);
	state.fault = 'requireId';
	await checkIdentity({}, { failure: { code: 'forbidden', scope: 'self' } }, 422);
	await checkIdentity({ user_id: '1' }, { subject: '1', username: 'member-1' });
	assert.equal((await request(path, 'POST', { ...verify, management_token: legacyToken })).status, 400);
	await checkIdentity({ management_token: legacyToken, user_id: '1' }, { subject: '1', username: 'member-1' });
	state.fault = 'reflect';
	await checkIdentity({}, { subject: '1', username: null });
	state.fault = 'disabled';
	await checkIdentity({}, { failure: { code: 'access', scope: 'self.status' } }, 422);
	assert.deepEqual(await read(), before);
	assert.equal((await sql`SELECT id FROM octafuse_gateway.moonlight_admin_audit_logs WHERE id = ${verify.request_id}`).length, 0);
	state.fault = 'unit';
	const unknown = await sync(422, path, { base_url: base, management_token: tokens[0] });
	assert.equal(unknown.last_discovered_at, null);
	assert.equal(unknown.configured, false);
	assert.equal(unknown.base_url, null);
	assert.deepEqual(unknown.failure, { code: 'invalid', scope: 'status.quota_display_type' });
	assert.equal(unknown.items.length, 0);
	state.fault = '';
	state.display = 'UNSUPPORTED';
	const unsupported = await sync(422, path, { base_url: base, management_token: tokens[0] });
	assert.deepEqual(unsupported.failure, { code: 'unsupported', scope: 'status.quota_display_type' });
	state.display = 'USD';
	state.inventories = 0;
	calls.length = 0;
	const initial = { version: (await read()).version, request_id: crypto.randomUUID(), base_url: base, management_token: tokens[0] };
	assert.equal((await app.request(path, {}, { STORAGE_CONTEXT: storage })).status, 401);
	assert.equal((await request(path, 'GET', undefined, ['routes.read'])).status, 403);
	assert.equal((await request(path, 'POST', initial, ['providers.read'])).status, 403);
	assert.equal((await request(path.replace(site, 'absent'), 'POST', initial)).status, 404);
	assert.equal((await request(path, 'POST', { ...initial, base_url: base + '?bad' })).status, 400);
	assert.equal(calls.length, 0);
	const responses = await Promise.all([request(path, 'POST', initial), request(path, 'POST', initial)]);
	assert.ok(responses.some(res => res.status === 200));
	assert.ok(responses.every(res => [200, 409].includes(res.status)));
	const count = calls.length;
	assert.equal((await request(path, 'POST', initial)).status, 200);
	assert.equal((await request(path, 'POST', { ...initial, management_token: tokens[1] })).status, 409);
	assert.equal(calls.length, count);
	assert.equal(state.inventories, 2);
	assert.equal((await request(url + '/accounts/' + account, 'PATCH', { account_kind: 'custom' })).status, 409);
	assert.equal((await request(path, 'POST', { ...initial, request_id: crypto.randomUUID(), version: (await read()).version, base_url: base + '/other' })).status, 409);
	const first = await read();
	assert.deepEqual(first.items.map(i => i.metadata.ratio), ['auto', 0]);
	assert.deepEqual(first.items.map(i => i.metadata.ratioSource), Array(2).fill('/api/user/self/groups.ratio'));
	assert.equal((await read(path + '?kind=key&page=6')).items.length, 1);
	const keys = (await read(path + '?kind=key')).items;
	const inherited = keys.find(i => i.external_id === '101')!;
	assert.equal(inherited.group_key, 'team / A');
	assert.equal(inherited.metadata.inherited, true);
	assert.equal(keys[0].group_key, 'auto');
	assert.deepEqual(keys[0].metadata.autoGroups, ['team / A']);
	state.fault = 'mixedGroups';
	assert.equal((await sync()).failure, null);
	assert.equal((await read(path + '?kind=key&page=6')).items.length, 1);
	state.fault = 'autoGroupsBad';
	assert.equal((await sync()).failure, null);
	const optionalMetadata = (await read(path + '?kind=key')).items[0].metadata;
	assert.deepEqual(optionalMetadata.autoGroups, []);
	assert.equal(optionalMetadata.autoGroupsState, 'unknown');
	state.fault = 'clamped';
	assert.equal((await sync()).failure, null);
	state.fault = '';
	assert.deepEqual((await read(path + '?kind=model')).items.map(i => i.external_id), ['auto-model', 'active', 'model-1']);
	state.display = 'CNY';
	const b = await sync(200, second, { base_url: base, management_token: tokens[1] });
	assert.equal(b.items[1].metadata.ratio, 1);
	assert.notEqual(first.items[0].id, b.items[0].id);
	assert.equal((await sync(200, second)).items[0].id, b.items[0].id);
	async function unused() {
		const response = await request('/admin/moonlight/discovery-counts', 'GET', undefined, ['providers.read']);
		assert.equal(response.status, 200);
		return (await response.json() as { data: Record<string, number> }).data[site];
	}
	assert.equal(await unused(), 4);
	const balances = await sql`SELECT subject, summary->'balance'->>'unit' AS unit, summary->'balance'->>'value' AS value
		FROM octafuse_gateway.moonlight_discovery_accounts WHERE account_id IN (${account}, ${other}) ORDER BY subject`;
	assert.deepEqual(balances.map(row => [row.subject, row.unit, row.value]), [['1', 'USD', '2'], ['2', 'CNY', '28']]);
	assert.equal((await sql`SELECT id FROM octafuse_gateway.moonlight_resources WHERE supplier_account_id IN (${account}, ${other})`).length, 0);
	const group = await create(url + '/groups', { name: 'Manual', supplier_account_id: account });
	const resource = await create(url + '/resources', { name: 'Alias', supplier_account_id: account, upstream_group_id: group,
		resource_kind: 'api_key', status: 'disabled', cost_multiplier: 0.7, api_key: crypto.randomUUID() });
	const local = async () => sql`SELECT r.name, r.status, r.cost_multiplier, c.api_key FROM octafuse_gateway.moonlight_resources r
		JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id WHERE r.id = ${resource}`;
	const original = await local();
	const currentKey = (await read(path + '?kind=key')).items[0];
	const patch = { request_id: crypto.randomUUID(), version: currentKey.version, resource_id: resource };
	assert.equal((await request(second + '/' + currentKey.id, 'PATCH', patch)).status, 404);
	assert.equal((await request(path + '/' + currentKey.id, 'PATCH', patch, ['providers.read'])).status, 403);
	assert.equal((await request(path + '/' + currentKey.id, 'PATCH', patch)).status, 200);
	const ignored = (await read(path)).items[0];
	assert.equal((await request(path + '/' + ignored.id, 'PATCH', { request_id: crypto.randomUUID(), version: ignored.version, ignored: true })).status, 200);
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${site}, ${site})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${site}, ${site})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
		(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol) VALUES (${site}, ${resource}, ${site}, 'auto-model', 'openai')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (resource_id, gateway_group_id) VALUES (${resource}, ${site})`;
	state.display = 'CUSTOM';
	state.fault = 'retry';
	const good = await sync();
	assert.equal(good.items[0].ignored, true);
	assert.equal(good.items[0].is_new, false);
	assert.equal(await unused(), 3);
	assert.equal(JSON.parse(JSON.stringify(good.summary)).balance.value, 6);
	for (const fault of ['short', 'timeout', 'access', 'business', 'duplicate', 'total', 'page', 'estimate', 'owner', 'unit', 'models',
		'empty', 'ratio', 'redirect', 'drift', 'storage', 'groupsDrift', 'keyBusiness', 'missingStatus']) {
		state.fault = fault;
		state.inventories = 0;
		const failed = await sync(422);
		assert.equal(failed.snapshot_id, good.snapshot_id, fault);
		assert.equal(failed.last_discovered_at, good.last_discovered_at);
		assert.deepEqual(failed.items, good.items);
		assert.deepEqual(failed.summary, good.summary);
		assert.ok(failed.failure);
		if (fault === 'groupsDrift') assert.deepEqual(failed.failure, { scope: 'key.1', code: 'drift' });
		if (fault === 'missingStatus') assert.deepEqual(failed.failure, { scope: 'keys.page.2[0].status', code: 'invalid' });
		if (fault === 'keyBusiness') assert.deepEqual(failed.failure, { scope: 'keys.page.2', code: 'fetchFailed' });
		if (fault === 'redirect') assert.equal(failed.failure.code, 'redirect');
		if (fault === 'models' || fault === 'empty' || fault === 'ratio') assert.equal(failed.failure.code, 'invalid');
		if (fault === 'storage') assert.deepEqual(failed.failure, { scope: 'snapshot', code: 'storage' });
	}
	state.fault = '';
	assert.deepEqual((await sync(422, path, { base_url: base, management_token: tokens[1] })).failure, { scope: 'self.id', code: 'identity' });
	state.display = 'TOKENS';
	assert.equal(await unused(), 2);
	const recovered = await sync();
	assert.equal(recovered.failure, null);
	assert.equal(JSON.parse(JSON.stringify(recovered.summary)).balance.value, 1000000);
	state.retired = true;
	const retired = await sync();
	assert.equal(retired.references.length, 0);
	assert.equal(retired.counts.reduce((sum, c) => sum + c.removed, 0), 4);
	assert.ok(retired.items[0].removed_at);
	assert.equal(retired.items[0].ignored, true);
	const references = (await read(path, true)).references;
	assert.equal(references[0].gateway_group_id, site);
	assert.equal(references[0].gateway_model_id, site);
	assert.equal(references[0].resource_id, resource);
	assert.equal((await request(path + '/' + ignored.id, 'PATCH', { request_id: crypto.randomUUID(), version: retired.items[0].version, ignored: false })).status, 200);
	state.retired = false;
	const restored = await sync();
	assert.equal(restored.items[0].ignored, false);
	assert.equal(restored.items[0].removed_at, null);
	assert.equal(await unused(), 3);
	assert.equal(restored.items[0].id, ignored.id);
	assert.equal(restored.counts.reduce((sum, c) => sum + c.total, 0), 106);
	const release = Promise.withResolvers<void>();
	state.hold = release.promise;
	const late = request(path, 'POST', { version: restored.version, request_id: crypto.randomUUID() });
	await waiting;
	state.hold = null;
	await sql`UPDATE octafuse_gateway.moonlight_discovery_accounts SET attempted_at = NOW() - interval '90 seconds' WHERE account_id = ${account}`;
	const newer = await sync();
	release.resolve();
	assert.equal((await late).status, 409);
	assert.equal((await read()).snapshot_id, newer.snapshot_id);
	assert.deepEqual(await local(), original);
	assert.equal((await read(second)).items[0].removed_at, null);

	// A20: real discovery sync, mapping API, model directory and upstream dispatch share this database.
	const proxyKeyId = site + '-m5-a20-key';
	const proxySecret = 'm5-a20-proxy-secret-' + site;
	await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max)
		VALUES (${a20User}, ${a20User + '@example.test'}, 100)`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name, model_routing_enabled)
		VALUES (${secondGatewayGroup}, ${secondGatewayGroup}, TRUE)`;
	await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET model_routing_enabled = FALSE WHERE id IN (${site}, ${secondGatewayGroup})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id, priority)
		VALUES (${secondGatewayGroup}, ${resource}, 10)`;
	assert.equal((await request('/admin/moonlight/users/' + a20User + '/groups/' + site, 'PUT', {}, ['users.write'])).status, 201);
	await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled, moonlight_group_id)
		VALUES (${proxyKeyId}, ${proxySecret}, ${a20User}, TRUE, ${site})`;
	await sql`UPDATE octafuse_gateway.moonlight_resources SET status = 'active' WHERE id = ${resource}`;
	const pendingUsage: Promise<unknown>[] = [];
	const chatRequest = async () => {
		const response = await proxy.request('/v1/chat/completions', {
		method: 'POST', headers: { Authorization: 'Bearer ' + proxySecret, 'Content-Type': 'application/json' },
		body: JSON.stringify({ model: site, messages: [{ role: 'user', content: 'A20 sync check' }] }),
		}, {}, { waitUntil(promise: Promise<unknown>) { pendingUsage.push(promise); }, passThroughOnException() {}, props: {} });
		await response.text();
		await Promise.all(pendingUsage.splice(0));
		return response;
	};
	async function directory() {
		const res = await proxy.request('/v1/models', { headers: { Authorization: 'Bearer ' + proxySecret } });
		assert.equal(res.status, 200);
		return (await res.json() as { data: { id: string }[] }).data.map(item => item.id);
	}
	const accessPath = '/admin/moonlight/keys/' + proxyKeyId + '/access';
	async function accessModels() {
		const res = await request(accessPath, 'GET', undefined, ['user_keys.read']);
		assert.equal(res.status, 200);
		const { data } = await res.json() as { data: { groups: { id: string; model_ids: string[] }[] } };
		return data.groups.find(group => group.id === site)?.model_ids;
	}
	assert.deepEqual(await directory(), [site]);
	assert.deepEqual(await accessModels(), [site]);
	assert.equal((await chatRequest()).status, 200);
	assert.deepEqual(modelCalls.at(-1), { path: '/panel/v1/chat/completions', model: 'auto-model' });
	const [deduplicated] = await sql`SELECT count(DISTINCT resource_id)::int AS count, count(DISTINCT gateway_group_id)::int AS groups
		FROM octafuse_gateway.moonlight_effective_group_model_resources WHERE gateway_model_id = ${site}`;
	assert.equal(deduplicated.count, 1);
	assert.equal(deduplicated.groups, 2);
	const mappingListPath = url + '/resources/' + resource + '/mappings';
	const mappingList = await request(mappingListPath, 'GET', undefined, ['providers.read', 'routes.read']);
	const mappingRows = (await mappingList.json() as { data: { mappings: { id: string; upstream_model_name: string }[] } }).data.mappings;
	const oldMapping = mappingRows.find(item => item.upstream_model_name === 'auto-model');
	assert.ok(oldMapping);
	state.modelNames = ['renamed-model'];
	await sync();
	const renamedSnapshot = await read(path + '?kind=model', true);
	const renamedModel = renamedSnapshot.items.find(item => item.external_id === 'renamed-model');
	assert.ok(renamedModel && !renamedModel.removed_at);
	assert.ok(renamedSnapshot.items.some(item => item.external_id === 'auto-model' && item.removed_at));
	assert.ok(renamedSnapshot.unmatched_model_ids?.includes(renamedModel.id));
	assert.equal((await read(path + '?kind=model')).unmatched_model_ids, undefined);
	assert.equal(renamedSnapshot.references.some(item => item.item_id === renamedModel.id), false,
		'the renamed discovery model is visibly unmatched until mapping repair');
	const disabledOld = await request(mappingListPath + '/' + oldMapping.id, 'PATCH', { enabled: false });
	assert.equal(disabledOld.status, 200);
	assert.deepEqual(await accessModels(), []);
	assert.deepEqual(await directory(), []);
	const beforeDisabledCall = modelCalls.length;
	assert.equal((await chatRequest()).status, 404);
	assert.equal(modelCalls.length, beforeDisabledCall);
	const replacementMapping = await request(mappingListPath, 'POST', {
		gateway_model_id: site, upstream_model_name: 'renamed-model', upstream_protocol: 'openai', enabled: true,
	});
	assert.equal(replacementMapping.status, 201);
	const replacementMappingId = (await replacementMapping.json() as { data: { id: string } }).data.id;
	const repairedSnapshot = await read(path + '?kind=model', true);
	assert.equal(repairedSnapshot.unmatched_model_ids?.includes(renamedModel.id), false);
	assert.deepEqual(await directory(), [site]);
	assert.deepEqual(await accessModels(), [site]);
	assert.deepEqual(await local().then(rows => rows.map(row => row.name)), ['Alias']);
	assert.equal(repairedSnapshot.references.some(item => item.mapping_id === replacementMappingId), true);
	modelCalls.length = 0;
	assert.equal((await chatRequest()).status, 200);
	assert.deepEqual(modelCalls, [{ path: '/panel/v1/chat/completions', model: 'renamed-model' }]);
	const grantPath = '/admin/moonlight/users/' + a20User + '/groups/' + site;
	const revoke = await request(grantPath, 'DELETE', undefined, ['users.write']);
	assert.equal(revoke.status, 200);
	const [detachedKey] = await sql`SELECT moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${proxyKeyId}`;
	assert.equal(detachedKey.moonlight_group_id, null);
	assert.equal((await request(grantPath, 'PUT', {}, ['users.write'])).status, 201);
	assert.deepEqual(await directory(), []);
	const outboundBeforeDenied = modelCalls.length;
	const deniedAfterRegrant = await chatRequest();
	assert.equal(deniedAfterRegrant.status, 403);
	assert.equal(modelCalls.length, outboundBeforeDenied);
	await sql`INSERT INTO octafuse_gateway.admin_api_keys(id,name,secret_key,key_prefix,permissions_json) VALUES(${site},${site},${crypto.randomUUID()},'test','["routes.write","user_keys.write"]')`;
	const explicitRebind = await request('/admin/moonlight/keys/' + proxyKeyId + '/access', 'PATCH',
		{ group_id: site, mode: 'all' }, ['user_keys.write','routes.write']);
	assert.equal(explicitRebind.status, 200);
	assert.deepEqual(await directory(), [site]);
	assert.equal((await chatRequest()).status, 200);
	assert.deepEqual(modelCalls.at(-1), { path: '/panel/v1/chat/completions', model: 'renamed-model' });
	assert.equal((await sql`SELECT count(*)::int AS count FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${a20User} AND status = 'success'`)[0].count > 0, true);
	assert.deepEqual([...new Set(calls)].sort(), [
		'GET /panel/api/status', 'GET /panel/api/user/self', 'GET /panel/api/user/self/groups',
		'GET /panel/api/user/models?group=auto', 'GET /panel/api/user/models?group=team%20%2F%20A',
		'GET /panel/api/token/?p=1&page_size=100', 'GET /panel/api/token/?p=2&page_size=100', 'GET /panel/api/token/?p=3&page_size=100',
	].sort());
	const logs = await sql`SELECT * FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${actor}`;
	for (const secret of [...tokens, legacyToken, discarded]) assert.ok(!JSON.stringify(logs).includes(secret));
	const legacy = await create(url + '/accounts', { name: 'Legacy', account_kind: 'new_api' });
	const legacyPath = url + '/accounts/' + legacy + '/discovery';
	const bound = await sync(200, legacyPath, { base_url: base, management_token: legacyToken, user_id: '1' });
	assert.equal(bound.subject, '1');
	assert.equal(bound.items.length, 2);
	assert.ok(bound.items.every(item => item.metadata.modelState === 'unsupported'));
	assert.equal((await sync(200, legacyPath)).subject, '1');
	const modern = { base_url: base, management_token: tokens[0] };
	const current = await sync(200, legacyPath, modern);
	const downgrade = { base_url: base, management_token: legacyToken, user_id: '1' };
	for (let attempt = 0; attempt < 2; attempt++) {
		const verified = await request(legacyPath, 'POST', { ...downgrade, verify: true,
			request_id: crypto.randomUUID(), version: (await read(legacyPath)).version });
		assert.equal(verified.status, 200);
		const rejected = await sync(422, legacyPath, downgrade);
		assert.equal(rejected.failure?.code, 'groupModelsUnsupported');
		assert.equal(rejected.snapshot_id, current.snapshot_id);
		assert.equal(rejected.last_discovered_at, current.last_discovered_at);
		assert.deepEqual(rejected.summary, current.summary);
		assert.deepEqual(rejected.items, current.items);
	}
	// Sync without supplying a token must still use the successful modern authorization.
	assert.deepEqual((await sync(200, legacyPath)).summary, current.summary);
	assert.equal((await sync(200, legacyPath, modern)).failure, null);
});
