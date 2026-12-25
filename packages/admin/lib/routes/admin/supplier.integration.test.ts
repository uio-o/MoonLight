import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { getTableName } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createPostgresStorageContext, PROVIDER_IMPORT_PENDING_API_KEY } from '@octafuse/core';
import { createAdminApp } from '@/lib/admin-app';
import type { AdminPermission } from '@/lib/admin-principal';

const databaseUrl = process.env.MOONLIGHT_TEST_DATABASE_URL;

test('M1: manage supplier resources through admin and dispatch only mapped, callable credentials', { skip: !databaseUrl }, async t => {
	const storage = await createPostgresStorageContext(databaseUrl!);
	const { client } = storage;
	assert.equal(client.driver, 'postgres');
	const sql = client.raw;
	const admin = createAdminApp();
	// Load the proxy only in the Node integration test. It has its own worker TypeScript environment.
	const { createProxyApp } = await import(new URL('../../../../proxy/src/app.ts', import.meta.url).href);
	const proxy = createProxyApp(async () => storage);
	const site = crypto.randomUUID();
	const legacyProvider = crypto.randomUUID();
	const actor = 'admin_key:' + site;
	const model = 'model-' + site;
	const key = crypto.randomUUID();
	const groups = [crypto.randomUUID(), crypto.randomUUID()];
	const calls: { path?: string; auth?: string; model: string }[] = [];
	const alerts: string[] = [];
	const diagnostics: unknown[][] = [];
	const exchanged = crypto.randomUUID();
	let failure = 0;
	let stream: 'success' | 'error' | undefined;
	const server = createServer(async (req, res) => {
		let body = '';
		for await (const chunk of req) body += chunk;
		if (req.url === '/alert') {
			alerts.push(body);
			res.end(JSON.stringify({ code: 0, errcode: 0 }));
			return;
		}
		if (req.url === '/token') {
			res.end(JSON.stringify({ access_token: exchanged, expires_in: 3600 }));
			return;
		}
		calls.push({ path: req.url, auth: req.headers.authorization, model: JSON.parse(body).model });
		const reflected = req.headers.authorization ?? '';
		if (stream) {
			res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-request-id': reflected });
			res.write('data: {"choices":[{"delta":{"content":"hello world"},"finish_reason":null}]}\n\n');
			const usage = { prompt_tokens: 1, completion_tokens: 2, extra: reflected };
			if (stream === 'success') {
				res.end('data: ' + JSON.stringify({ choices: [], usage }) + '\n\ndata: [DONE]\n\n');
				return;
			}
			const frame = 'data: ' + JSON.stringify({
				error: { message: reflected, type: 'server_error', status: 503 }, usage,
			}) + '\n\n';
			const split = frame.indexOf(reflected) + 14;
			res.write(frame.slice(0, split));
			setTimeout(() => res.end(frame.slice(split)), 20);
			return;
		}
		if (failure) {
			res.writeHead(failure, reflected, { 'Content-Type': 'application/json', 'x-request-id': reflected,
				'x-octafuse-error-code': reflected }).end(JSON.stringify({
				error: { message: reflected }, usage: { prompt_tokens: 1, completion_tokens: 2, extra: reflected },
			}));
			return;
		}
		res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
			id: 'mock', object: 'chat.completion', model: 'upstream', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
			usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
		}));
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const bound = server.address();
	assert.ok(bound && typeof bound === 'object');
	t.after(async () => {
		server.closeAllConnections();
		server.close();
		try {
			await sql`DELETE FROM octafuse_gateway.user_audit_logs WHERE user_id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id IN ${sql(groups)}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id IN (${site}, ${legacyProvider})`;
			await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${actor}`;
		} finally { await sql.end(); }
	});
	// Route alert configuration reads to this test's loopback listener only.
	const origin = 'http://127.0.0.1:' + bound.port;
	const select = client.drizzle.select.bind(client.drizzle);
	t.mock.method(client.drizzle, 'select', (fields?: Record<string, PgColumn>) => {
		if (fields?.value?.table && getTableName(fields.value.table) === 'system_config') {
			return { from: () => ({ where: () => ({ limit: () => [{ value: origin + '/alert' }] }) }) };
		}
		return fields ? select(fields) : select();
	});
	const config = storage.repositories.systemConfig;
	const readConfig = config.getConfig.bind(config);
	t.mock.method(config, 'getConfig', (name: string) => name === 'ALERT_WEBHOOK_POLICY'
		? Promise.resolve(JSON.stringify({ enabled: true, dedup_window_seconds: 0, rules: {
			'upstream.invalid_request': { enabled: true, priority: 'P3' },
		} })) : readConfig(name));
	const path = '/admin/moonlight/sites/' + site;
	function request(method: string, suffix: string, body?: object, permission: AdminPermission = method === 'GET' ? 'providers.read' : 'providers.write') {
		return admin.request(suffix.startsWith('/admin/') ? suffix : path + suffix, {
			method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
		}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: [permission] } });
	}
	async function write(method: string, suffix: string, body?: object) {
		const res = await request(method, suffix, body);
		assert.ok(res.ok, suffix + ' ' + res.status);
		return (await res.json() as { data: { id: string } }).data?.id;
	}
	assert.equal((await admin.request(path, {}, { STORAGE_CONTEXT: storage })).status, 401);
	assert.equal((await request('GET', '', undefined, 'routes.read')).status, 403);
	assert.equal((await request('POST', '/accounts', {}, 'providers.read')).status, 403);
	assert.equal((await request('GET', '/admin/providers/' + site + '/api-key')).status, 403);
	const created = await request('POST', '/admin/providers', { id: site, name: site, kind: '__custom__', resource_only: true,
		endpoints: { openai: { base: 'http://127.0.0.1:' + bound.port + '/site/v1' } } });
	const sitePath = '/admin/providers/' + site;
	const { data: { version } } = await created.json() as { data: { version: string } };
	assert.ok(version);
	const edits = await Promise.all(['left', 'right'].map(note => request('PATCH', sitePath, { note, version })));
	assert.deepEqual(edits.map(r => r.status).sort(), [200, 409]);
	const winner = edits.findIndex(r => r.ok);
	const saved = await edits[winner].json() as { data: { version: string } };
	const actual = await (await request('GET', sitePath)).json() as { data: { version: string; note: string } };
	assert.notEqual(saved.data.version, version);
	assert.equal(actual.data.version, saved.data.version);
	assert.equal(actual.data.note, ['left', 'right'][winner]);
	const account = await write('POST', '/accounts', { name: 'First', account_kind: 'new_api' });
	const other = await write('POST', '/accounts', { name: 'Second', account_kind: 'sub2api' });
	const upstream = await write('POST', '/groups', { name: 'Default', supplier_account_id: account });
	const foreign = await write('POST', '/groups', { name: 'Default', supplier_account_id: other });
	const input = { name: 'First key', resource_kind: 'api_key', supplier_account_id: account,
		upstream_group_id: upstream, api_key: 'mock-first-1111', request_id: crypto.randomUUID() };
	for (const invalid of [{ upstream_group_id: foreign }, { api_key: '' }, { api_key: PROVIDER_IMPORT_PENDING_API_KEY },
		{ resource_kind: 'authorized_account' }, { credential_ref: site }]) {
		assert.equal((await request('POST', '/resources', { ...input, ...invalid })).status, 400);
	}
	const [first, retry] = await Promise.all([write('POST', '/resources', input), write('POST', '/resources', input)]);
	assert.equal(first, retry);
	assert.equal(await write('POST', '/resources', { ...input, status: 'active', name: ' First key ', cost_multiplier: 1 }), first);
	for (const change of [{ name: 'Other' }, { supplier_account_id: other, upstream_group_id: foreign },
		{ api_key: crypto.randomUUID() }, { cost_multiplier: 2 }]) {
		assert.equal((await request('POST', '/resources', { ...input, ...change })).status, 409);
	}
	const second = await write('POST', '/resources', { ...input, request_id: crypto.randomUUID(), api_key: 'mock-second-2222', name: 'Second key' });
	const direct = await write('POST', '/resources', { supplier_account_id: other, resource_kind: 'authorized_account', name: 'Direct', api_key: 'mock-direct-3333' });
	await write('PATCH', '/resources/' + first, { name: 'Renamed' });
	const snapshot = await (await request('GET', '')).json() as { data: { resources: { id: string; name: string; fingerprint: string }[] } };
	assert.doesNotMatch(JSON.stringify(snapshot), /mock-(first|second|direct)/);
	assert.deepEqual(snapshot.data.resources.map(r => [r.name, r.fingerprint]), [['Renamed', '…1111'], ['Second key', '…2222'], ['Direct', '…3333']]);
	assert.equal((await request('PATCH', '/resources/' + first, { version: 'stale', name: 'Lost' })).status, 409);
	await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max) VALUES (${site}, ${site + '@example.test'}, 100)`;
	const price = JSON.stringify({ tiers: [{ upto: null, input_price: 0, output_price: 500_000 }] });
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name, pricing_profile) VALUES (${site}, ${model}, ${price})`;
	for (const group of groups) {
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${group}, ${group})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${site}, ${group})`;
		for (const resource of [first, second, direct]) {
			await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id, priority)
				VALUES (${group}, ${resource}, ${resource === first ? 10 : 1})`;
		}
	}
	await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled, moonlight_group_id)
		VALUES (${key}, ${key}, ${site}, true, ${groups[0]})`;
	async function map(id: string) {
		await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
			(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, capabilities)
			VALUES (${id}, ${id}, ${site}, ${'up-' + id}, 'openai', '{"upstream_operation":"chat"}')`;
	}
	async function check(id?: string, credential?: string, base = '/site') {
		const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
		const list = await proxy.request('/v1/models', { headers });
		assert.deepEqual((await list.json()).data.map((row: { id: string }) => row.id), id ? [model] : []);
		const pending: Promise<unknown>[] = [];
		const response = await proxy.request('/v1/chat/completions', {
			method: 'POST', headers, body: JSON.stringify({ model, stream: Boolean(stream), messages: [{ role: 'user', content: 'hello' }] }),
		}, {}, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} });
		const body: string = await response.text();
		await Promise.all(pending);
		assert.equal(response.status, failure === 304 ? 502 : failure || (id ? 200 : 404));
		assert.deepEqual(calls.splice(0), id ? [{ auth: 'Bearer ' + credential, path: base + '/v1/chat/completions', model: 'up-' + id }] : []);
		const requestId = response.headers.get('x-octafuse-request-id');
		const [log] = await sql`SELECT * FROM octafuse_gateway.api_key_request_logs WHERE id = ${requestId}`;
		assert.equal(Number(log?.charged_cost ?? 0), id && !failure ? 1 : 0);
		if (!id) return;
		assert.equal(log.provider_key_id, id);
		// Protocol names can equal the credential. The mock reflects the full Authorization value.
		const echo = stream === 'success' ? 'Bearer ' + credential : credential!;
		assert.ok(!JSON.stringify(log).includes(echo));
		const [row] = await sql`SELECT calculation_snapshot AS snapshot FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${requestId}`;
		if (failure || stream) {
			const visible = JSON.stringify([body, response.statusText, Array.from(response.headers), log, row, alerts, diagnostics]);
			assert.ok(!visible.includes(echo));
			const attempt = row.snapshot.attempts[0];
			assert.equal(attempt.status, failure || 200);
			if (failure === 304) {
				assert.equal(log.status, 'error');
				assert.equal(attempt.failure, 'upstream.server_error');
				assert.equal(JSON.parse(body).error.code, 'upstream.server_error');
			} else {
				assert.equal(attempt.usage.output_tokens, 2);
			}
		}
		if (stream === 'success') {
			const events = body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
			assert.equal(events[0].choices[0].delta.content, 'hello world');
			assert.equal(events[1].usage.completion_tokens, 2);
			assert.equal(events[1].usage.extra, 'Bearer [redacted]');
			assert.equal(log.status, 'success');
			assert.equal(log.input_tokens, 1);
			assert.equal(log.output_tokens, 2);
		}
		if (stream === 'error') {
			assert.equal(log.status, 'incomplete');
			assert.equal(alerts.length, 0);
			assert.match(body, /hello world/);
			assert.match(body, /server_error/);
			assert.match(row.snapshot.attempts[0].usage.stream_error, /redacted/);
		}
		if (failure) {
			const code = failure === 400 ? 'upstream.invalid_request' : 'upstream.server_error';
			assert.equal(response.headers.get('x-octafuse-error-code'), code);
			assert.ok(alerts.length > 0);
		}
		assert.equal(row.snapshot.resourceId, id);
		assert.doesNotMatch(JSON.stringify(row), /mock-(first|second|direct)/);
	}
	await check();
	await map(first);
	await check(first, input.api_key);
	await sql`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = ${groups[1]} WHERE id = ${key}`;
	await check(first, input.api_key);
	for (const target of ['/resources/' + first, '/groups/' + upstream, '/accounts/' + account, '/admin/providers/' + site]) {
		await write('PATCH', target, { status: 'disabled' });
		await check();
		await write('PATCH', target, { status: 'active' });
	}
	const replacement = crypto.randomUUID();
	const rotation = { api_key: replacement, request_id: crypto.randomUUID() };
	const rotatePath = '/resources/' + first;
	const receipts = await Promise.all([request('PATCH', rotatePath, rotation), request('PATCH', rotatePath, rotation)]);
	assert.ok(receipts.every(r => r.ok));
	assert.deepEqual(await receipts[0].json(), await receipts[1].json());
	assert.equal((await request('PATCH', rotatePath, { ...rotation, api_key: crypto.randomUUID() })).status, 409);
	await check(first, replacement);
	stream = 'success';
	for (const api_key of ['completion_tokens', 'content', 'hello']) {
		await write('PATCH', rotatePath, { api_key });
		await check(first, api_key);
	}
	stream = undefined;
	await map(direct);
	await write('DELETE', '/resources/' + first);
	await check(direct, 'mock-direct-3333');
	await write('DELETE', '/accounts/' + other);
	await check();
	await map(second);
	await check(second, 'mock-second-2222');
	await write('DELETE', '/groups/' + upstream);
	await check();
	// Existing cross-provider references retain their endpoint when a per-resource credential is set.
	const legacy = crypto.randomUUID();
	await write('POST', '/admin/providers', { id: legacyProvider, name: legacyProvider, kind: '__custom__',
		api_key: PROVIDER_IMPORT_PENDING_API_KEY, endpoints: { openai: { base: 'http://127.0.0.1:' + bound.port + '/legacy/v1' } } });
	await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref)
		VALUES (${legacy}, ${account}, ${legacy}, 'Legacy', ${legacyProvider})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id)
		VALUES (${groups[1]}, ${legacy})`;
	await map(legacy);
	await check();
	const inherited = crypto.randomUUID();
	await write('PATCH', '/admin/providers/' + legacyProvider, { api_key: inherited });
	await check(legacy, inherited, '/legacy');
	await write('PATCH', '/resources/' + legacy, { api_key: replacement });
	await check(legacy, replacement, '/legacy');
	for (const method of ['log', 'warn', 'error'] as const) {
		t.mock.method(console, method, (...args: unknown[]) => diagnostics.push(args));
	}
	alerts.length = 0;
	stream = 'error';
	await check(legacy, replacement, '/legacy');
	stream = undefined;
	alerts.length = 0;
	failure = 400;
	await check(legacy, replacement, '/legacy');
	alerts.length = 0;
	failure = 304;
	await check(legacy, replacement, '/legacy');
	const { privateKey } = generateKeyPairSync('rsa', {
		modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
		publicKeyEncoding: { type: 'spki', format: 'pem' },
	});
	await write('PATCH', '/resources/' + legacy, { api_key: JSON.stringify({
		type: 'service_account', private_key: privateKey, client_email: site + '@example.test', token_uri: origin + '/token',
	}) });
	alerts.length = 0;
	failure = 0;
	stream = 'error';
	await check(legacy, exchanged, '/legacy');
	stream = undefined;
	alerts.length = 0;
	failure = 503;
	await check(legacy, exchanged, '/legacy');
	failure = 0;
	await write('DELETE', '/admin/providers/' + legacyProvider);
	await check();
	await write('DELETE', '/admin/providers/' + site);
	assert.equal((await sql`SELECT * FROM octafuse_gateway.moonlight_group_models WHERE gateway_model_id = ${site}`).length, 2);
	const [binding] = await sql`SELECT moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${key}`;
	assert.equal(binding.moonlight_group_id, groups[1]);
	const audit = await sql`SELECT * FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${actor}`;
	assert.equal(audit.filter(row => row.id === input.request_id).length, 1);
	assert.equal(audit.filter(row => row.id === rotation.request_id).length, 1);
	assert.ok(!JSON.stringify(audit).includes(replacement));
	assert.doesNotMatch(JSON.stringify(audit), /mock-(first|second|direct)/);
});
