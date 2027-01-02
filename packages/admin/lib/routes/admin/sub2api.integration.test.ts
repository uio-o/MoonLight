import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createAdminApp } from '@/lib/admin-app';
import type { AdminPermission } from '@/lib/admin-principal';
import { sub2ApiFixture } from './sub2api-fixture';

const db = process.env.MOONLIGHT_TEST_DATABASE_URL;
process.env.MOONLIGHT_DISCOVERY_SECRET = crypto.randomUUID();
type Row = { id: string; version: string; resource_id?: string; status: string; warnings: string[]; references: { active: boolean; gateway_id: string | null }[] };
type Groups = { total: number; unused: number; items: Row[] };
type Snapshot = {
	version: string; snapshot_id: string; last_discovered_at: string; failure: { scope: string } | null;
	summary: { balance: { value: number; unit: string; frozen: number } };
	counts: { kind: string; total: number; removed: number }[];
	items: { id: string; version: string; external_id: string; group_key: string | null; removed_at: string | null; metadata: Record<string, unknown> }[];
};

test('M2: Sub2API snapshots and distinct group usage through admin routes', { skip: !db }, async t => {
	const storage = await createPostgresStorageContext(db!);
	assert.equal(storage.client.driver, 'postgres');
	const sql = storage.client.raw;
	const app = createAdminApp();
	const site = randomUUID();
	const actor = 'admin_key:' + site;
	const url = '/admin/moonlight/sites/' + site;
	const { base, tokens, login, rotation, discarded, state, calls, close } = await sub2ApiFixture();
	// The inference endpoint is separate from the read-only panel fixture.
	const edits: string[] = [];
	const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
	const inference = createServer((req, res) => {
		edits.push(req.method + ' ' + req.url + ' ' + req.headers['content-type']?.split(';')[0]);
		req.resume();
		res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
			data: [{ b64_json: pixel }], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3,
				input_tokens_details: { text_tokens: 1, image_tokens: 1 }, output_tokens_details: { image_tokens: 1 } },
		}));
	});
	inference.listen(0, '127.0.0.1');
	await once(inference, 'listening');
	const address = inference.address();
	assert.ok(address && typeof address === 'object');
	t.after(async () => {
		inference.closeAllConnections();
		inference.close();
		close();
		try {
			await sql`DELETE FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id IN (${site}, ${site + '-b'})`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${actor}`;
		} finally { await sql.end(); }
	});
	async function request(path: string, method = 'GET', body?: object, status = 200, permissions: AdminPermission[] = ['providers.write']) {
		const response = await app.request(path, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }, {
			STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions },
		});
		const text = await response.text();
		for (const secret of [discarded, ...tokens, login.password, login.temp, rotation.refresh]) assert.ok(!text.includes(secret));
		assert.equal(response.status, status, state.fault + ' ' + path + ' ' + text.slice(0, 180));
		return JSON.parse(text).data;
	}
	const read = (path: string): Promise<Snapshot> => request(path, 'GET', undefined, 200, ['providers.read']);
	const groups = (query = '', routes = false): Promise<Groups> => request(url + '/discovery-groups?' + query, 'GET', undefined, 200,
		routes ? ['providers.read', 'routes.read'] : ['providers.read']);
	async function sync(path: string, status = 200, fields = {}) {
		await request(path, 'POST', { request_id: randomUUID(), version: (await read(path)).version, ...fields }, status);
		return read(path);
	}
	await request('/admin/providers', 'POST', { id: site, name: site, kind: '__custom__', resource_only: true,
		endpoints: { openai: { base: 'http://127.0.0.1:' + address.port + '/v1' }, gemini: { base: base + '/v1beta' } } });
	async function add(path: string, body: object) {
		return (await request(url + '/' + path, 'POST', body, 201)).id as string;
	}
	const account = await add('accounts', { name: 'First', account_kind: 'sub2api' });
	const other = await add('accounts', { name: 'Second', account_kind: 'sub2api' });
	const path = url + '/accounts/' + account + '/discovery';
	const second = url + '/accounts/' + other + '/discovery';
	const access = { base_url: base, management_token: tokens[0] };
	state.fault = 'disabled';
	assert.equal((await sync(path, 200, access)).items[0].metadata.modelState, 'unsupported');
	state.fault = '';
	const attempt = { request_id: randomUUID(), version: (await read(path)).version };
	const concurrent = await Promise.all([1, 2].map(() => app.request(path, {
		method: 'POST', body: JSON.stringify(attempt), headers: { 'Content-Type': 'application/json' },
	}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['providers.write'] } })));
	assert.ok(concurrent.some(response => response.status === 200));
	assert.ok(concurrent.every(response => [200, 409].includes(response.status)));
	const requests = calls.length;
	await request(path, 'POST', attempt);
	assert.equal(calls.length, requests);
	const first = await read(path);
	const b = await sync(second, 200, { base_url: base, management_token: tokens[1] });
	assert.deepEqual([first.summary.balance.value, b.summary.balance.value, b.summary.balance.unit, b.summary.balance.frozen], [12.5, 25, 'USD', 2]);
	assert.deepEqual([first.items[0].metadata.ratio, b.items[0].metadata.ratio, first.items[0].metadata.image, first.items[0].metadata.peak], [0, 1, 3, 2]);
	assert.equal(first.items[0].metadata.ratioSource, '/api/v1/groups/rates');
	assert.equal(first.items[1].metadata.ratio, 1.5);
	assert.notEqual(first.items[0].id, b.items[0].id);
	assert.equal((await sync(second)).items[0].id, b.items[0].id);
	assert.deepEqual(Object.fromEntries(first.counts.map(row => [row.kind, row.total])), { model: 26, key: 101, group: 12 });
	assert.equal((await read(path + '?kind=key&page=6')).items[0].group_key, null);
	assert.deepEqual((await read(second + '?kind=model')).items.slice(0, 4).map(row => row.external_id), ['old', 'old', 'text-2', 'text-2']);
	await request(url + '/discovery-groups', 'GET', undefined, 403, ['routes.read']);
	assert.equal((await groups()).unused, 24);
	assert.equal((await groups('page=2')).items.length, 4);
	assert.equal((await groups('q=team%2001')).total, 2);
	const query = 'view=all&q=Team%2001&account=' + account;
	const target = async (routes = false) => (await groups(query, routes)).items[0];
	async function patch(item: { id: string; version: string }, fields: object) {
		await request(path + '/' + item.id, 'PATCH', { request_id: randomUUID(), version: item.version, ...fields });
	}
	assert.equal((await target()).status, 'missing');
	await patch(await target(), { ignored: true });
	assert.equal((await groups('view=all&status=ignored')).total, 1);
	assert.equal((await groups()).unused, 23);
	await patch(await target(), { ignored: false });
	assert.equal((await groups()).unused, 24);
	const group = await add('groups', { name: 'Local', supplier_account_id: account });
	const manual = async () => groups('view=all&q=local&account=' + account);
	assert.equal((await manual()).items[0].status, 'missing');
	assert.equal((await manual()).unused, 1);
	assert.equal((await groups('q=local&account=' + other)).unused, 0);
	assert.equal((await groups('q=local&status=unmapped')).unused, 0);
	const extra = await add('groups', { name: 'Temporary', supplier_account_id: account });
	const temporary = () => groups('view=all&q=temporary&account=' + account);
	for (const [fields, status] of [[{ ignored: true }, 'ignored'], [{ ignored: false, status: 'disabled' }, 'disabled']] as const) {
		await request(url + '/groups/' + extra, 'PATCH', { ...fields, version: (await temporary()).items[0].version, request_id: randomUUID() });
		assert.equal((await temporary()).items[0].status, status);
		assert.equal((await temporary()).unused, 0);
	}
	await request(url + '/groups/' + extra, 'DELETE', { version: (await temporary()).items[0].version, request_id: randomUUID() });
	assert.equal((await temporary()).total, 0);
	const keys = (await read(path + '?kind=key')).items;
	assert.deepEqual(keys.slice(0, 2).map(k => [k.group_key, k.metadata.remaining]), [['1', null], ['1', 98]]);
	const resources: string[] = [];
	for (const key of keys.slice(0, 2)) {
		const resource = await add('resources', { name: 'Local-' + key.external_id, supplier_account_id: account,
			upstream_group_id: group, resource_kind: 'api_key', api_key: randomUUID() });
		resources.push(resource);
		assert.equal((await manual()).items[0].status, 'unmapped');
		if (resources.length === 1) {
			await request(url + '/groups/' + group, 'PATCH', { ignored: true, version: (await manual()).items[0].version, request_id: randomUUID() });
		}
		await patch(key, { resource_id: resource });
		if (resources.length === 1) {
			assert.equal((await manual()).items[0].status, 'ignored');
			assert.equal((await manual()).unused, 0);
			await patch(await target(), { ignored: false });
		}
	}
	assert.equal((await manual()).total, 1);
	assert.equal((await manual()).items[0].id, (await target()).id);
	assert.equal((await groups('q=local&status=unmapped')).unused, 1);
	await patch(await target(), { ignored: true });
	assert.equal((await manual()).unused, 0);
	await patch(await target(), { ignored: false });
	assert.equal((await target()).status, 'unmapped');
	assert.ok(resources.includes((await target()).resource_id!));
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${site}, ${site})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings (id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol)
		VALUES (${site}, ${resources[1]}, ${site}, 'old', 'openai')`;
	assert.equal((await target()).status, 'unrouted');
	assert.equal((await target()).resource_id, resources[1]);
	for (const gateway of [site, site + '-b']) {
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${gateway}, ${gateway})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (resource_id, gateway_group_id) VALUES (${resources[1]}, ${gateway})`;
	}
	assert.equal((await target()).status, 'used');
	assert.equal((await target()).references.length, 0);
	assert.equal((await target(true)).references.filter(ref => ref.active).length, 2);
	assert.equal((await groups()).unused, 23);
	const { listMoonlightModels } = await import(new URL('../../../../proxy/src/services/moonlight-route-surface.ts', import.meta.url).href);
	await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max) VALUES (${site}, ${site + '@example.test'}, 100)`;
	await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${site}, ${site})`;
	const { createProxyApp } = await import(new URL('../../../../proxy/src/app.ts', import.meta.url).href);
	const proxy = createProxyApp(async () => storage);
	const clientKey = randomUUID();
	async function geminiEdit(withReference: boolean, expected: number) {
		const parts = [{ text: 'edit' }, ...(withReference ? [{ inlineData: { mimeType: 'image/png', data: pixel } }] : [])];
		const pending: Promise<unknown>[] = [];
		const response = await proxy.request('/v1beta/models/' + site + ':generateContent', {
			method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': clientKey },
			body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['IMAGE'] } }),
		}, {}, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} });
		const body = await response.json();
		await Promise.all(pending);
		assert.equal(response.status, expected);
		assert.deepEqual(edits.splice(0), expected === 200 ? ['POST /v1/images/edits multipart/form-data'] : []);
		if (expected === 200) assert.equal(body.candidates[0].content.parts[0].inlineData.data, pixel);
	}
	await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled, moonlight_group_id)
		VALUES (${site}, ${clientKey}, ${site}, true, ${site})`;
	const listed = () => listMoonlightModels(storage.repositories, site, 'all');
	const tier = { upto: null, input_price: 0, output_price: 0 };
	await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET billing_mode = 'upstream_cost', allow_protocol_conversion = true
		WHERE id IN (${site}, ${site + '-b'})`;
	// Gemini models.generate has image conversions only. Text prices cannot make it eligible.
	await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET upstream_protocol = 'gemini',
		upstream_pricing_profile = ${JSON.stringify({ tiers: [tier] })} WHERE id = ${site}`;
	assert.equal((await target()).status, 'unrouted');
	assert.deepEqual(await listed(), []);
	// Both native and converted image edits require input pricing.
	const price = JSON.stringify({ image_billing_mode: 'token', tiers: [{ ...tier, image_output_price: 10000 }] });
	await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET upstream_protocol = 'openai',
		capabilities = '{"upstream_operation":"images.edits"}', upstream_pricing_profile = ${price} WHERE id = ${site}`;
	assert.deepEqual(await listed(), []);
	assert.equal((await target()).status, 'unrouted');
	assert.equal((await groups()).unused, 24);
	await geminiEdit(false, 400);
	await geminiEdit(true, 400);
	const [denied] = await sql`SELECT error_message FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${site}`;
	assert.equal(denied.error_message, 'unknown_upstream_price');
	const pricedEdit = JSON.stringify({ image_billing_mode: 'token', tiers: [{ ...tier, image_output_price: 10000, image_input_price: 5000 }] });
	await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET upstream_pricing_profile = ${pricedEdit} WHERE id = ${site}`;
	for (const enabled of [[], [site], [site, site + '-b']]) {
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET allow_protocol_conversion = id = ANY(${enabled}::text[])
			WHERE id IN (${site}, ${site + '-b'})`;
		const item = await target(true);
		const models = await listed();
		assert.equal(models.length, 1);
		assert.deepEqual(models[0].inbound, [
			...(enabled.length ? [{ protocol: 'gemini', operation: 'models.generate' }] : []),
			{ protocol: 'openai', operation: 'images.edits' },
		]);
		await geminiEdit(true, enabled.length ? 200 : 400);
		assert.equal(item.status, 'used');
		assert.deepEqual(item.references.filter(ref => ref.active).map(ref => ref.gateway_id), [site, site + '-b']);
		assert.equal((await groups()).unused, 23);
	}
	await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET capabilities = '{}', upstream_pricing_profile = NULL WHERE id = ${site}`;
	await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET billing_mode = 'model_price' WHERE id IN (${site}, ${site + '-b'})`;
	await sql`UPDATE octafuse_gateway.moonlight_upstream_groups SET status = 'disabled' WHERE id = ${group}`;
	assert.equal((await target()).status, 'disabled');
	await sql`UPDATE octafuse_gateway.moonlight_upstream_groups SET status = 'active' WHERE id = ${group}`;
	state.balance = 0;
	const good = await sync(path);
	assert.deepEqual((await target()).warnings, ['lowBalance']);
	assert.equal((await target()).status, 'used');
	for (const fault of ['short', 'timeout', 'access', 'business', 'duplicate', 'pages', 'owner', 'quota', 'rates', 'drift',
		'partial', 'platform', 'disabled', 'closedEmpty', 'noCatalog', 'groupDrift', 'storage']) {
		state.fault = fault;
		state.inventories = 0;
		const failed = await sync(path, 422);
		assert.equal(failed.snapshot_id, good.snapshot_id, fault);
		assert.equal(failed.last_discovered_at, good.last_discovered_at);
		assert.deepEqual(failed.items, good.items);
		assert.deepEqual(failed.summary, good.summary);
		assert.deepEqual(failed.counts, good.counts);
		assert.ok(failed.failure?.scope);
		if (['disabled', 'closedEmpty'].includes(fault)) assert.equal(failed.failure.scope, 'channels');
		if (['partial', 'platform', 'noCatalog'].includes(fault)) assert.match(failed.failure.scope, /^groups\.\d+\.models$/);
		assert.equal((await groups('view=all&status=unknown')).total, 12);
		assert.equal((await groups()).unused, 12);
	}
	state.fault = 'emptyModels';
	const empty = await sync(path);
	assert.equal(empty.counts.find(row => row.kind === 'model')?.removed, 22);
	for (const item of empty.items) {
		assert.equal(item.metadata.modelState, 'visible');
		assert.equal(item.metadata.modelCount, item.external_id === '1' ? 4 : 0);
	}
	state.fault = 'missingOrdinary';
	const missingAfterEmpty = await sync(path, 422);
	assert.equal(missingAfterEmpty.snapshot_id, empty.snapshot_id);
	assert.deepEqual(missingAfterEmpty.items, empty.items);
	state.fault = 'retry';
	const restored = await sync(path);
	assert.equal(restored.failure, null);
	assert.equal(restored.counts.find(row => row.kind === 'model')?.removed, 0);
	// The composite group is the only one with an anthropic partition.
	state.retired = true;
	const removed = await sync(path);
	assert.deepEqual(Object.fromEntries(removed.counts.map(row => [row.kind, row.removed])), { group: 1, model: 15, key: 2 });
	const retired = await target(true);
	assert.equal(retired.status, 'removed');
	assert.deepEqual(retired.warnings, ['lowBalance']);
	assert.equal(retired.references.length, 3);
	assert.equal((await groups()).unused, 23);
	state.retired = false;
	assert.equal((await sync(path)).items[0].id, first.items[0].id);
	assert.equal((await target()).status, 'used');

	// Reduce the account to its last group, then compare disabled and enabled empty catalogs.
	await sql`UPDATE octafuse_gateway.moonlight_resources SET status = 'disabled', cost_multiplier = 1.25 WHERE id = ${resources[0]}`;
	await patch(await target(), { ignored: true });
	const localConfig = () => sql`SELECT r.id, r.name, r.status, r.cost_multiplier, ug.name AS group_name,
		c.xmin::text AS credential_version, k.linked_group_key, m.id AS mapping_id, gr.gateway_group_id, gr.enabled
		FROM octafuse_gateway.moonlight_resources r
		JOIN octafuse_gateway.moonlight_upstream_groups ug ON ug.id = r.upstream_group_id
		JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
		JOIN octafuse_gateway.moonlight_discovery_items k ON k.resource_id = r.id AND k.kind = 'key'
		LEFT JOIN octafuse_gateway.moonlight_resource_model_mappings m ON m.resource_id = r.id
		LEFT JOIN octafuse_gateway.moonlight_gateway_group_resources gr ON gr.resource_id = r.id
		WHERE r.supplier_account_id = ${account} ORDER BY r.id, gr.gateway_group_id`;
	const config = await localConfig();
	assert.equal(config.length, 3);
	state.onlyFirst = true;
	const last = await sync(path);
	assert.deepEqual(Object.fromEntries(last.counts.map(row => [row.kind, row.removed])), { group: 11, model: 22, key: 99 });
	state.fault = 'closedEmpty';
	const blocked = await sync(path, 422);
	assert.equal(blocked.failure?.scope, 'channels');
	assert.equal(blocked.snapshot_id, last.snapshot_id);
	assert.equal(blocked.last_discovered_at, last.last_discovered_at);
	assert.deepEqual(blocked.items, last.items);
	assert.deepEqual(blocked.counts, last.counts);
	assert.equal((await target(true)).references.length, 3);
	state.fault = 'noGroups';
	const none = await sync(path);
	assert.equal(none.failure, null);
	assert.deepEqual(Object.fromEntries(none.counts.map(row => [row.kind, row.removed])), { group: 12, model: 26, key: 101 });
	const removedLast = await target(true);
	assert.equal(removedLast.status, 'removed');
	assert.deepEqual(removedLast.references, retired.references);
	assert.equal((await groups()).unused, 12);
	assert.deepEqual(await localConfig(), config);
	state.onlyFirst = false;
	state.fault = '';
	const restoredAll = await sync(path);
	assert.ok(restoredAll.counts.every(row => row.removed === 0));
	assert.deepEqual(restoredAll.items.map(item => item.id), first.items.map(item => item.id));
	assert.equal((await target()).status, 'ignored');
	await patch(await target(), { ignored: false });
	assert.equal((await target()).status, 'used');
	assert.deepEqual(await localConfig(), config);
	assert.equal((await read(second)).items[0].removed_at, null);
	assert.deepEqual([...new Set(calls)].sort(), ['user/profile', 'settings/public', 'groups/available', 'groups/rates', 'channels/available',
		'subscriptions/summary', 'keys?page=1&page_size=100', 'keys?page=2&page_size=100'].map(route => 'GET /panel/api/v1/' + route).sort());
	const newAccount = await add('accounts', { name: 'Login', account_kind: 'sub2api' });
	const loginPath = url + '/accounts/' + newAccount + '/discovery';
	const credentials = { email: login.email, password: login.password, base_url: base };
	const authorize = async (fields: object, status = 200) => request(loginPath, 'POST', {
		request_id: randomUUID(), version: (await read(loginPath)).version, base_url: base, ...fields,
	}, status);
	const beforeLogin = calls.length;
	await authorize({ ...credentials, refresh_token: rotation.refresh }, 400);
	await authorize({ ...credentials, version: 'old' }, 409);
	await request(loginPath, 'POST', credentials, 403, ['providers.read']);
	assert.equal(calls.length, beforeLogin);
	state.fault = '';
	assert.equal((await authorize({ ...credentials, password: randomUUID() }, 422)).failure.code, 'loginFailed');
	for (const [fault, code] of Object.entries({ captcha: 'captcha', inactive: 'inactive', forbidden: 'subForbidden', throttled: 'throttled', unsupported: 'unsupported', mismatch: 'identity' })) {
		state.fault = fault;
		assert.equal((await authorize(credentials, 422)).failure.code, code);
		assert.equal((await read(loginPath)).snapshot_id, null);
	}
	state.fault = '2fa';
	const temp = login.temp;
	const firstFactor = await authorize(credentials);
	assert.ok(firstFactor.challenge.startsWith('moonlight:v1:'));
	assert.equal((await read(loginPath)).snapshot_id, null);
	const badChallenge = { challenge: firstFactor.challenge + 'x', totp_code: login.code };
	assert.equal((await authorize(badChallenge, 422)).failure.code, 'invalidCode');
	const wrongCode = login.code === '000000' ? '000001' : '000000';
	const rejected = await authorize({ challenge: (await authorize(credentials)).challenge, totp_code: wrongCode }, 422);
	assert.equal(rejected.failure.code, 'invalidCode');
	const challenge = (await authorize(credentials)).challenge;
	assert.equal((await authorize({ challenge, totp_code: login.code })).failure, null);
	const stored = async () => (await sql`SELECT management_token, subject, snapshot_id, pending_rotation FROM octafuse_gateway.moonlight_discovery_accounts WHERE account_id = ${newAccount}`)[0];
	const bound = await stored();
	assert.equal(bound.subject, '1');
	assert.ok(bound.management_token.startsWith('moonlight:v1:'));
	state.fault = '';
	rotation.subject = 2;
	assert.equal((await authorize(credentials, 422)).failure.code, 'identity');
	state.fault = 'refreshExpired';
	assert.equal((await authorize({ refresh_token: rotation.refresh }, 422)).failure.code, 'refreshExpired');
	state.fault = 'expired';
	assert.equal((await authorize({ refresh_token: rotation.refresh }, 422)).failure.code, 'identity');
	assert.deepEqual(await stored(), bound);
	rotation.subject = 1;
	state.fault = 'short';
	assert.equal((await authorize({ ...credentials, base_url: base + '/api/v1/' }, 422)).failure.scope, 'keys.page.2');
	const partialLogin = await request(loginPath);
	assert.equal(partialLogin.snapshot_id, bound.snapshot_id);
	assert.equal(partialLogin.rotation_pending, true);
	const loginCalls = calls.filter(call => call.endsWith('/auth/login')).length;
	const beforeResume = rotation.count;
	state.fault = 'expired';
	await sync(loginPath);
	assert.equal(rotation.count, beforeResume + 1);
	assert.equal((await request(loginPath)).rotation_pending, false);
	assert.equal(calls.filter(call => call.endsWith('/auth/login')).length, loginCalls);
	const successful = await request(loginPath);
	for (const [fault, rejection, expected] of [
		['short', 'refreshExpired', 'refreshExpired'], ['short', 'access', 'access'], ['singleShort', 'expired', 'access'],
	]) {
		state.fault = fault;
		await authorize(credentials, 422);
		assert.equal((await request(loginPath)).rotation_pending, true);
		const count = rotation.count;
		state.fault = rejection;
		await sync(loginPath, 422);
		const refused = await request(loginPath);
		assert.equal(refused.failure.code, expected);
		assert.equal(refused.snapshot_id, successful.snapshot_id);
		assert.equal(refused.rotation_pending, false);
		assert.equal(rotation.count, count + (fault === 'singleShort' ? 0 : 1));
	}
	state.fault = 'single';
	assert.equal((await authorize(credentials)).failure, null);
	assert.equal((await request(loginPath)).renewable, false);
	state.fault = 'expired';
	rotation.after = 'temporary503';
	const freshId = await add('accounts', { name: 'Refresh', account_kind: 'sub2api' });
	const freshPath = url + '/accounts/' + freshId + '/discovery';
	const initial = { request_id: randomUUID(), version: (await read(freshPath)).version, base_url: base, refresh_token: rotation.refresh };
	const rotations = rotation.count;
	const failed = await request(freshPath, 'POST', initial, 422);
	assert.equal(failed.failure.code, 'network');
	assert.deepEqual(await request(freshPath, 'POST', initial, 422), failed);
	const staged = await request(freshPath);
	assert.equal(staged.configured, false);
	assert.equal(staged.subject, null);
	assert.equal(staged.rotation_pending, true);
	state.fault = 'expired';
	rotation.after = '';
	await sync(freshPath);
	assert.equal((await request(freshPath)).subject, '1');
	assert.equal(rotation.count, rotations + 2);
	const unbound = await add('accounts', { name: 'Unbound login', account_kind: 'sub2api' });
	const unboundPath = url + '/accounts/' + unbound + '/discovery';
	state.fault = 'short';
	await sync(unboundPath, 422, credentials);
	assert.equal((await request(unboundPath)).rotation_pending, true);
	rotation.subject = 2;
	state.fault = 'expired';
	await sync(unboundPath, 422);
	const mismatched = await request(unboundPath);
	assert.equal(mismatched.subject, null);
	assert.equal(mismatched.snapshot_id, null);
	assert.equal(mismatched.rotation_pending, false);
	assert.equal(mismatched.failure.code, 'access');
	const logs = await sql`SELECT * FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${actor}`;
	for (const secret of [...tokens, discarded, login.password, temp, challenge, rotation.refresh, initial.refresh_token]) assert.ok(!JSON.stringify(logs).includes(secret));
});
