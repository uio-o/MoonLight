import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { getTableName } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import postgres from 'postgres';
import { createPostgresStorageContext, PROVIDER_IMPORT_PENDING_API_KEY } from '@octafuse/core';
import { migratePostgresThroughForTest } from '../../../../core/src/migrate/postgres-test-runner.js';
import { migratePostgres } from '../../../../core/src/migrate/postgres.js';
import { createAdminApp } from '@/lib/admin-app';
import { deleteProviderService, getProviderService, listProvidersService } from '@/lib/services/admin/providers-service';
import { getModelService, listModelsService } from '@/lib/services/admin/models-service';
import type { GatewayProvider } from '@/lib/types';
import type { AdminPermission } from '@/lib/admin-principal';

const databaseUrl = process.env.MOONLIGHT_TEST_DATABASE_URL;

test('provider list and detail count only usable local resource credentials', { skip: !databaseUrl }, async t => {
	const storage = await createPostgresStorageContext(databaseUrl!);
	assert.equal(storage.client.driver, 'postgres');
	const sql = storage.client.raw;
	const site = randomUUID();
	const resource = randomUUID();
	const env = { CATALOG_BASE_URL: 'http://127.0.0.1:18487' };
	t.after(async () => {
		try { await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`; }
		finally { await sql.end(); }
	});
	await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key, status)
		VALUES (${site}, ${site}, ${PROVIDER_IMPORT_PENDING_API_KEY}, 'disabled')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind)
		VALUES (${site}, ${site}, 'Local', 'custom')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, resource_kind)
		VALUES (${resource}, ${site}, ${resource}, 'Test resource', 'api_key')`;
	async function check(expected: boolean) {
		const list = await listProvidersService(storage.repositories, env);
		const detail = await getProviderService(storage.repositories, site, env);
		assert.equal(list.find(provider => provider.id === site)?.has_resource_key, expected);
		assert.equal(detail.has_resource_key, expected);
		assert.equal(detail.has_pending_key, true);
	}
	async function setKey(value: string) {
		await sql`INSERT INTO octafuse_gateway.moonlight_resource_credentials (resource_id, api_key) VALUES (${resource}, ${value})
			ON CONFLICT (resource_id) DO UPDATE SET api_key = excluded.api_key`;
	}
	await check(false);
	await setKey(' \t\n ');
	await check(false);
	await setKey(' ' + PROVIDER_IMPORT_PENDING_API_KEY + ' ');
	await check(false);
	await setKey(randomUUID());
	await check(true);
	await sql`UPDATE octafuse_gateway.moonlight_resources SET status = 'disabled' WHERE id = ${resource}`;
	await check(false);
	await sql`UPDATE octafuse_gateway.moonlight_resources SET status = 'active' WHERE id = ${resource}`;
	await sql`UPDATE octafuse_gateway.moonlight_supplier_accounts SET status = 'disabled' WHERE id = ${site}`;
	await check(false);
});

test('provider usage counts groups separately from legacy routes and follows the current routing mode', { skip: !databaseUrl }, async t => {
	const storage = await createPostgresStorageContext(databaseUrl!);
	assert.equal(storage.client.driver, 'postgres');
	const sql = storage.client.raw;
	const site = randomUUID();
	const other = randomUUID();
	const env = { CATALOG_BASE_URL: 'http://127.0.0.1:18487' };
	t.after(async () => {
		try {
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_resources WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id IN (${site}, ${other})`;
		} finally { await sql.end(); }
	});
	await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key) VALUES (${site}, ${site}, ${site})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind)
		VALUES (${site}, ${site}, 'Account', 'custom')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref)
		VALUES (${site}, ${site}, ${site}, 'Resource', ${site})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${site}, ${site}), (${other}, ${other})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${site}, ${site})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id) VALUES (${site}, ${site})`;
	const detail = () => getProviderService(storage.repositories, site, env, true);
	assert.equal((await detail()).usage?.references?.[0].model_id, null);
	await sql`UPDATE octafuse_gateway.moonlight_gateway_group_resources SET enabled = false WHERE gateway_group_id = ${site}`;
	await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
		(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol) VALUES
		(${site}, ${site}, ${site}, 'm', 'openai'), (${other}, ${site}, ${other}, 'n', 'openai')`;
	const list = await listProvidersService(storage.repositories, env, true);
	const provider = list.find(row => row.id === site)!;
	assert.equal(provider.routes_count, 0);
	assert.equal(provider.usage?.resource_count, 1);
	assert.equal(provider.usage?.endpoint_ref_count, 1);
	assert.equal(provider.usage?.inherited_key_count, 1);
	assert.equal(provider.has_resource_key, true);
	assert.equal(provider.usage?.group_count, 1);
	assert.equal(provider.usage?.references, undefined);
	assert.equal((await listProvidersService(storage.repositories, env, false)).find(row => row.id === site)?.usage?.group_count, null);
	const dynamic = (await detail()).usage?.references;
	assert.equal(dynamic?.length, 2);
	assert.ok(dynamic.every(row => row.group_enabled && !row.target_enabled));
	await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET model_routing_enabled = true WHERE id = ${site}`;
	assert.equal((await detail()).usage?.group_count, 0);
	await sql`INSERT INTO octafuse_gateway.moonlight_group_model_resources
		(gateway_group_id, gateway_model_id, resource_id, priority, position, weight) VALUES (${site}, ${other}, ${site}, 1, 0, 1)`;
	await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET enabled = false WHERE id = ${site}`;
	await sql`UPDATE octafuse_gateway.moonlight_group_model_resources SET enabled = false WHERE gateway_group_id = ${site}`;
	const explicit = await detail();
	assert.equal(explicit.usage?.group_count, 1);
	assert.deepEqual(explicit.usage?.references?.map(row => [row.model_id, row.group_enabled, row.target_enabled]), [[other, false, false]]);
	const restricted = await getProviderService(storage.repositories, site, env, false);
	assert.ok(!JSON.stringify(restricted).includes(other));
	assert.equal(restricted.usage?.references?.[0].target_enabled, null);
	await sql`UPDATE octafuse_gateway.moonlight_resources SET credential_ref = NULL WHERE id = ${site}`;
	const implicit = (await detail()).usage;
	assert.equal(implicit?.resource_count, 1);
	assert.equal(implicit?.group_count, 1);
	assert.equal(implicit?.references?.[0].endpoint, true);
	assert.equal(implicit?.endpoint_ref_count, 0);
	assert.equal(implicit?.inherited_key_count, 0);
	assert.equal(implicit?.references?.[0].explicit_endpoint, false);
	assert.equal(implicit?.references?.[0].inherited, false);
});

test('M7: provider deletion returns 409 and retains supplier wallet and usage history', { skip: !databaseUrl }, async t => {
	const storage = await createPostgresStorageContext(databaseUrl!);
	const { client } = storage;
	assert.equal(client.driver, 'postgres');
	const sql = client.raw;
	const admin = createAdminApp();
	const site = randomUUID();
	const account = randomUUID();
	const resource = randomUUID();
	const actor = 'admin_key:' + site;
	const walletPath = '/admin/moonlight/accounts/' + account + '/wallet';
	t.after(async () => {
		try {
			await sql`DELETE FROM octafuse_gateway.moonlight_discovery_accounts WHERE account_id = ${account}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_supplier_ledger WHERE account_id = ${account}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_supplier_wallets WHERE account_id = ${account}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${actor}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_supplier_accounts WHERE id = ${account}`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
		} finally {
			await sql.end();
		}
	});

	const createProvider = await admin.request('/admin/providers', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ id: site, name: site, kind: '__custom__', api_key: PROVIDER_IMPORT_PENDING_API_KEY }),
	}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['providers.write'] } });
	assert.equal(createProvider.status, 200);
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind)
		VALUES (${account}, ${site}, ${site}, 'custom')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_discovery_accounts (account_id, attempt_id, running)
		VALUES (${account}, ${account}, false)`;
	const wallet = await admin.request(walletPath, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ kind: 'topup', external_ref: account, currency: 'USD', amount: 500, credits: 100 }),
	}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['providers.write'] } });
	assert.equal(wallet.status, 200);
	const topups = await sql`SELECT unit FROM octafuse_gateway.moonlight_supplier_ledger
		WHERE account_id = ${account} AND external_ref = ${account} AND kind = 'topup'`;
	assert.equal(topups.length, 1);
	const unit = topups[0].unit;
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_ledger
		(account_id, unit, kind, request_id, attempt, resource_id, quantity)
		VALUES (${account}, ${unit}, 'usage', ${randomUUID()}, 1, ${resource}, -1)`;

	const response = await admin.request('/admin/providers/' + site, {
		method: 'DELETE',
	}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['providers.write'] } });
	assert.equal(response.status, 409);
	assert.equal(((await response.clone().json()) as { code: string }).code, 'PROVIDER_WALLET_HISTORY_RETAINED');
	const detail = await getProviderService(storage.repositories, site, { CATALOG_BASE_URL: 'http://127.0.0.1:18487' }, false);
	assert.equal(detail.usage?.has_wallet, true);
	const [provider] = await sql`SELECT id FROM octafuse_gateway.providers WHERE id = ${site}`;
	const [discovery] = await sql`SELECT account_id FROM octafuse_gateway.moonlight_discovery_accounts WHERE account_id = ${account}`;
	const wallets = await sql`SELECT unit, balance::float AS balance FROM octafuse_gateway.moonlight_supplier_wallets
		WHERE account_id = ${account}`;
	const ledger = await sql`SELECT kind, quantity::float AS quantity, balance_after::float AS balance
		FROM octafuse_gateway.moonlight_supplier_ledger
		WHERE account_id = ${account} AND unit = ${unit} ORDER BY id`;
	assert.equal(provider?.id, site);
	assert.equal(discovery?.account_id, account);
	assert.deepEqual([...wallets], [{ unit, balance: 99 }]);
	assert.deepEqual([...ledger], [
		{ kind: 'topup', quantity: 100, balance: 100 },
		{ kind: 'usage', quantity: -1, balance: 99 },
	]);
});

test('M8.2: provider deletion maps known foreign keys even when wrapped by the driver', async () => {
	for (const [constraint, code] of [
		['moonlight_resources_credential_ref_fkey', 'PROVIDER_ENDPOINT_RESOURCE_IN_USE'],
		['model_routes_provider_id_fkey', 'PROVIDER_ROUTE_IN_USE'],
		['moonlight_supplier_wallets_account_id_fkey', 'PROVIDER_WALLET_HISTORY_RETAINED'],
	]) {
		const repos = {
			routes: { listModelRoutesWithJoins: async () => [] },
			providers: { deleteProviderById: async () => { throw new Error('delete', { cause: { code: '23503', constraint } }); } },
		} as unknown as Parameters<typeof deleteProviderService>[0];
		await assert.rejects(deleteProviderService(repos, 'fixture'), { status: 409, code });
	}
});

test('M7: unrelated provider deletion errors propagate unchanged', async () => {
	for (const failure of [
		Object.assign(new Error(), { code: '23503', constraint_name: 'other_fkey' }),
		new Error('delete', { cause: { code: '23503', constraint_name: 'other_fkey' } }),
		Object.assign(new Error(), { code: '23505', constraint_name: 'moonlight_supplier_wallets_account_id_fkey' }),
	]) {
		const repos = {
			client: { driver: 'd1' },
			routes: { listModelRoutesWithJoins: async () => [] },
			providers: { deleteProviderById: async () => { throw failure; } },
		} as unknown as Parameters<typeof deleteProviderService>[0];
		await assert.rejects(deleteProviderService(repos, 'fixture'), error => error === failure);
	}
});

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
	const managedModelId = 'managed-' + site;
	const concurrentModelId = 'concurrent-' + site;
	const catalogCollisionId = 'catalog-race-' + site;
	const catalogReservedId = catalogCollisionId + ' [catalog 1]';
	const catalogLegacyId = 'catalog-legacy-' + site;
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
			await sql`DELETE FROM octafuse_gateway.moonlight_resource_model_mappings WHERE gateway_model_id IN (${managedModelId}, ${concurrentModelId})`;
			await sql`DELETE FROM octafuse_gateway.moonlight_group_models WHERE gateway_model_id IN (${managedModelId}, ${concurrentModelId})`;
			await sql`DELETE FROM octafuse_gateway.models WHERE id = ${managedModelId}`;
			await sql`DELETE FROM octafuse_gateway.models WHERE id = ${concurrentModelId}`;
			await sql.unsafe('DELETE FROM octafuse_gateway.models WHERE id IN ($1, $2)', [catalogCollisionId, catalogReservedId]);
			await sql.unsafe('DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = $1', [catalogLegacyId]);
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
	function request(method: string, suffix: string, body?: object, permission: AdminPermission = method === 'GET' ? 'providers.read' : 'providers.write', extra: AdminPermission[] = ['routes.read']) {
		return admin.request(suffix.startsWith('/admin/') ? suffix : path + suffix, {
			method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
		}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: [permission, ...extra] } });
	}
	async function expectConflict(response: Response, code: string) {
		assert.equal(response.status, 409);
		assert.equal((await response.json() as { code: string }).code, code);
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
	assert.equal((await request('POST', '/resources', { ...input, request_id: randomUUID(), name: 'Duplicate key', api_key: '  ' + input.api_key + '  ' })).status, 409);
	for (const change of [{ name: 'Other' }, { supplier_account_id: other, upstream_group_id: foreign },
		{ api_key: crypto.randomUUID() }, { cost_multiplier: 2 }]) {
		assert.equal((await request('POST', '/resources', { ...input, ...change })).status, 409);
	}
	const second = await write('POST', '/resources', { ...input, request_id: crypto.randomUUID(), api_key: 'mock-second-2222', name: 'Second key' });
	assert.equal((await request('PATCH', '/resources/' + second, { api_key: '  ' + input.api_key + '  ' })).status, 409);
	const sharedPatchCredential = randomUUID();
	const patchRace = await Promise.all([
		request('PATCH', '/resources/' + first, {
			request_id: randomUUID(),
			api_key: sharedPatchCredential,
		}),
		request('PATCH', '/resources/' + second, {
			request_id: randomUUID(),
			api_key: sharedPatchCredential,
		}),
	]);
	assert.deepEqual(patchRace.map((response) => response.status).sort(), [200, 409]);
	const changedIndex = patchRace.findIndex((response) => response.status === 200);
	await write('PATCH', '/resources/' + (changedIndex === 0 ? first : second), {
		request_id: randomUUID(),
		api_key: changedIndex === 0 ? input.api_key : 'mock-second-2222',
	});
	const concurrentCredential = randomUUID();
	const concurrentCreates = await Promise.all(
		['Concurrent A', 'Concurrent B'].map((name) =>
			request('POST', '/resources', {
				...input,
				request_id: randomUUID(),
				name,
				api_key: concurrentCredential,
			})
		)
	);
	assert.deepEqual(concurrentCreates.map((response) => response.status).sort(), [201, 409]);
	const concurrentCreated = (await concurrentCreates.find((response) => response.ok)!.json()) as { data: { id: string } };
	await write('DELETE', '/resources/' + concurrentCreated.data.id);
	const acrossAccounts = await write('POST', '/resources', { ...input, request_id: randomUUID(), supplier_account_id: other, upstream_group_id: foreign });
	await write('DELETE', '/resources/' + acrossAccounts);
	const direct = await write('POST', '/resources', { supplier_account_id: other, resource_kind: 'authorized_account', name: 'Direct', api_key: 'mock-direct-3333' });
	await sql`INSERT INTO octafuse_gateway.models (id, display_name, vendor, created_at) VALUES (${site}, ${model}, 'other', NOW()) ON CONFLICT (id) DO NOTHING`;
	const unregisteredModel = site + '-catalog-only';
	await sql`INSERT INTO octafuse_gateway.models (id, display_name, vendor, created_at) VALUES (${unregisteredModel}, ${unregisteredModel}, 'other', NOW()) ON CONFLICT (id) DO NOTHING`;
	await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${unregisteredModel}`;
	const unavailableModels = await request('GET', '/resources/' + first + '/mappings');
	const unavailableData = await unavailableModels.json() as { data: { models: { id: string }[] } };
	assert.equal(unavailableData.data.models.some(item => item.id === unregisteredModel), false);
	assert.equal((await request('POST', '/resources/' + first + '/mappings', { gateway_model_id: unregisteredModel, upstream_model_name: 'should-not-route', upstream_protocol: 'openai', enabled: true })).status, 404);
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name, pricing_profile) VALUES (${site}, ${model}, NULL)
		ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, pricing_profile = EXCLUDED.pricing_profile`;
	const mappingResponse = await request('POST', '/resources/' + first + '/mappings', {
		gateway_model_id: site, upstream_model_name: 'mapped-chat-v2', upstream_protocol: 'openai', enabled: true,
	});
	assert.equal(mappingResponse.status, 201);
	const mapping = await mappingResponse.json() as { data: { id: string; enabled: boolean } };
	assert.equal(mapping.data.enabled, true);
	const mappingSnapshot = await request('GET', '/resources/' + first + '/mappings');
	const mappingData = await mappingSnapshot.json() as { data: { models: { id: string }[]; mappings: { gateway_model_id: string; upstream_model_name: string; groups: { id: string }[] }[] } };
	assert.equal(mappingData.data.models.some(item => item.id === site), true);
	assert.equal(mappingData.data.mappings[0]?.upstream_model_name, 'mapped-chat-v2');
	assert.deepEqual(mappingData.data.mappings[0]?.groups, []);
	await write('PATCH', '/resources/' + first, { name: 'Renamed' });
	const snapshot = await (await request('GET', '')).json() as { data: { resources: { id: string; name: string; fingerprint: string }[] } };
	assert.doesNotMatch(JSON.stringify(snapshot), /mock-(first|second|direct)/);
	assert.deepEqual(snapshot.data.resources.map(r => [r.name, r.fingerprint]), [['Renamed', '…1111'], ['Second key', '…2222'], ['Direct', '…3333']]);
	await expectConflict(await request('PATCH', '/resources/' + first, { version: 'stale', name: 'Lost' }), 'SUPPLIER_VERSION_CONFLICT');
	await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max) VALUES (${site}, ${site + '@example.test'}, 100)`;
	const price = JSON.stringify({ tiers: [{ upto: null, input_price: 0, output_price: 500_000 }] });
		await sql`UPDATE octafuse_gateway.moonlight_gateway_models SET pricing_profile = ${price} WHERE id = ${site}`;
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
	const modelCreation = await admin.request('/admin/models', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			id: managedModelId, display_name: 'Managed test model', vendor: 'other',
			pricing_profile: JSON.stringify({ tiers: [{ upto: null, input_price: 1, output_price: 1 }] }),
		}),
	}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: {
		type: 'api_key', id: actor, keyId: site, permissions: ['models.write'],
	} });
	assert.equal(modelCreation.status, 200);
	const [registeredModel] = await sql`SELECT id, name, enabled FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${managedModelId}`;
	assert.deepEqual(registeredModel && { id: registeredModel.id, name: registeredModel.name, enabled: registeredModel.enabled },
		{ id: managedModelId, name: managedModelId, enabled: true });
	const managedCandidates = await (await request('GET', '/resources/' + first + '/mappings')).json() as { data: { models: { id: string }[] } };
	assert.equal(managedCandidates.data.models.some(item => item.id === managedModelId), true);
	const managedMapping = await request('POST', '/resources/' + first + '/mappings', {
		gateway_model_id: managedModelId, upstream_model_name: 'managed-upstream-model', upstream_protocol: 'openai', enabled: true,
	});
	assert.equal(managedMapping.status, 201);
	const managedDetails = await admin.request('/admin/models/' + managedModelId, {}, {
		STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['models.read'] },
	});
	const managedDetail = await managedDetails.json() as { data: { id: string; supplier_count: number; resource_count: number } };
	assert.deepEqual([managedDetail.data.id, managedDetail.data.supplier_count, managedDetail.data.resource_count], [managedModelId, 1, 1]);
	assert.equal((await sql`SELECT 1 FROM octafuse_gateway.moonlight_group_models
		WHERE gateway_group_id = ${groups[0]} AND gateway_model_id = ${managedModelId}`).length, 1);
	const managedPublicModels = await proxy.request('/v1/models', { headers: { Authorization: 'Bearer ' + key } });
	const managedPublicIds = (await managedPublicModels.json() as { data: { id: string }[] }).data.map(row => row.id);
	assert.ok(managedPublicIds.includes(managedModelId));
	const managedCalls: Promise<unknown>[] = [];
	const managedOutbound = await proxy.request('/v1/chat/completions', {
		method: 'POST',
		headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
		body: JSON.stringify({ model: managedModelId, messages: [{ role: 'user', content: 'created through models API' }] }),
	}, {}, { waitUntil: (promise: Promise<unknown>) => managedCalls.push(promise), passThroughOnException() {}, props: {} });
	assert.equal(managedOutbound.status, 200);
	await managedOutbound.text();
	await Promise.all(managedCalls);
	assert.deepEqual(calls.splice(0), [{ auth: 'Bearer ' + input.api_key, path: '/site/v1/chat/completions', model: 'managed-upstream-model' }]);
	const concurrentModelCreation = await admin.request('/admin/models', {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ id: concurrentModelId, display_name: 'Concurrent delete model', vendor: 'other',
			pricing_profile: JSON.stringify({ tiers: [{ upto: null, input_price: 1, output_price: 1 }] }) }),
	}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['models.write'] } });
	assert.equal(concurrentModelCreation.status, 200);
	let markLocked!: () => void;
	let releaseLock!: () => void;
	const locked = new Promise<void>(resolve => { markLocked = resolve; });
	const released = new Promise<void>(resolve => { releaseLock = resolve; });
	const modelLock = sql.begin(async tx => {
		await tx`SELECT id FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${concurrentModelId} FOR UPDATE`;
		markLocked();
		await released;
	});
	await locked;
	const concurrentMapping = request('POST', '/resources/' + first + '/mappings', {
		gateway_model_id: concurrentModelId, upstream_model_name: 'concurrent-upstream', upstream_protocol: 'openai', enabled: true,
	});
	const concurrentDelete = admin.request('/admin/models/' + concurrentModelId, { method: 'DELETE' }, {
		STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['models.write'] },
	});
	await new Promise(resolve => setTimeout(resolve, 30));
	releaseLock();
	await modelLock;
	const [mappingRaceResponse, deleteRaceResponse] = await Promise.all([concurrentMapping, concurrentDelete]);
	assert.ok(
		(mappingRaceResponse.status === 201 && deleteRaceResponse.status === 409)
			|| (mappingRaceResponse.status === 404 && deleteRaceResponse.status === 200),
		`Unexpected mapping/delete race statuses ${mappingRaceResponse.status}/${deleteRaceResponse.status}`
	);
	const concurrentState = await sql`SELECT EXISTS (SELECT 1 FROM octafuse_gateway.models WHERE id = ${concurrentModelId}) AS catalog_model,
		EXISTS (SELECT 1 FROM octafuse_gateway.moonlight_resource_model_mappings WHERE gateway_model_id = ${concurrentModelId}) AS mapping`;
	assert.deepEqual([concurrentState[0].catalog_model, concurrentState[0].mapping],
		mappingRaceResponse.status === 201 ? [true, true] : [false, false]);
	// A successful race mapping is callable in the legacy groups. Remove the fixture before checking their model lists.
	await sql.begin(async tx => {
		await tx`DELETE FROM octafuse_gateway.moonlight_resource_model_mappings WHERE gateway_model_id = ${concurrentModelId}`;
		await tx`DELETE FROM octafuse_gateway.moonlight_group_models WHERE gateway_model_id = ${concurrentModelId}`;
		await tx`DELETE FROM octafuse_gateway.models WHERE id = ${concurrentModelId}`;
	});
	await sql.unsafe('INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES ($1, $2)', [catalogLegacyId, catalogCollisionId]);
	let releaseCatalogLock!: () => void;
	let announceCatalogLock!: () => void;
	const catalogLockReady = new Promise<void>(resolve => { announceCatalogLock = resolve; });
	const catalogLockReleased = new Promise<void>(resolve => { releaseCatalogLock = resolve; });
	const catalogLock = sql.begin(async tx => {
		await tx.unsafe('SELECT pg_advisory_xact_lock(80480048)');
		announceCatalogLock();
		await catalogLockReleased;
	});
	await catalogLockReady;
	const catalogCreates = [catalogCollisionId, catalogReservedId].map(id => admin.request('/admin/models', {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ id, display_name: id, vendor: 'other',
			pricing_profile: JSON.stringify({ tiers: [{ upto: null, input_price: 1, output_price: 1 }] }) }),
	}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['models.write'] } }));
	let createsSettledBeforeUnlock = false;
	const createResponses = Promise.all(catalogCreates).then(responses => {
		createsSettledBeforeUnlock = true;
		return responses;
	});
	try {
		await new Promise(resolve => setTimeout(resolve, 30));
		assert.equal(createsSettledBeforeUnlock, false, 'catalogue name allocation waits for its transaction lock');
	} finally {
		releaseCatalogLock();
	}
	await catalogLock;
	const createdResponses = await createResponses;
	assert.deepEqual(createdResponses.map(response => response.status), [200, 200]);
	const concurrentCatalogNames = await sql.unsafe('SELECT id, name FROM octafuse_gateway.moonlight_gateway_models WHERE id IN ($1, $2, $3)',
		[catalogLegacyId, catalogCollisionId, catalogReservedId]) as { id: string; name: string }[];
	assert.equal(concurrentCatalogNames.length, 3);
	assert.equal(concurrentCatalogNames.find(row => row.id === catalogLegacyId)?.name, catalogCollisionId);
	assert.equal(new Set(concurrentCatalogNames.map(row => row.name)).size, 3);
	const disabledManagedMapping = await request('PATCH', '/resources/' + first + '/mappings/' + (await managedMapping.json() as { data: { id: string } }).data.id, { enabled: false });
	assert.equal(disabledManagedMapping.status, 200);
	const deleteManagedModel = await admin.request('/admin/models/' + managedModelId, { method: 'DELETE' }, {
		STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['models.write'] },
	});
	assert.equal(deleteManagedModel.status, 409);
	async function map(id: string) {
		await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
			(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, capabilities)
			VALUES (${id}, ${id}, ${site}, ${'up-' + id}, 'openai', '{"upstream_operation":"chat"}')`;
	}
	async function check(id?: string, credential?: string, base = '/site', upstreamModel = id ? 'up-' + id : '') {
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
		assert.deepEqual(calls.splice(0), id ? [{ auth: 'Bearer ' + credential, path: base + '/v1/chat/completions', model: upstreamModel }] : []);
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
	const referencedMappingSnapshot = await request('GET', '/resources/' + first + '/mappings');
	const referencedMappingData = await referencedMappingSnapshot.json() as { data: { mappings: { groups: { id: string }[] }[] } };
	assert.equal(referencedMappingData.data.mappings[0]?.groups.length, 2);
	const restricted = await (await request('GET', '/resources/' + first + '/mappings', undefined, 'providers.read', [])).json() as typeof referencedMappingData;
	assert.equal(restricted.data.mappings[0]?.groups, null);
	const mappingPath = '/resources/' + first + '/mappings';
	const capabilityInput = { gateway_model_id: site, upstream_model_name: 'm84-capabilities', upstream_protocol: 'openai', enabled: true, confirm_new: true };
	assert.equal((await request('POST', mappingPath, { ...capabilityInput,
		capabilities: { endpoints: [{ protocol: 'anthropic', operation: 'responses' }] } })).status, 400);
	const capabilities = { endpoints: [{ protocol: 'openai', operation: 'chat' }, { protocol: 'openai', operation: 'responses' }] };
	const duplicate = await Promise.all([request('POST', mappingPath, { ...capabilityInput, capabilities }), request('POST', mappingPath, { ...capabilityInput, capabilities })]);
	assert.deepEqual(duplicate.map(response => response.status).sort(), [201, 409]);
	const capabilityResource = await (await request('GET', mappingPath)).json() as { data: { mappings: { id: string; version: string; impact: string; upstream_model_name: string; endpoints: { protocol: string; operation: string; usable: boolean }[] }[] } };
	const capabilityMapping = capabilityResource.data.mappings.find(mapping => mapping.upstream_model_name === capabilityInput.upstream_model_name)!;
	assert.deepEqual(capabilityMapping.endpoints.map(endpoint => endpoint.operation), ['chat', 'responses']);
	const statusPath = mappingPath + '/' + capabilityMapping.id;
	await expectConflict(await request('PATCH', statusPath, { enabled: false, version: capabilityMapping.version, impact: 'stale' }), 'SUPPLIER_VERSION_CONFLICT');
	const disabled = await request('PATCH', statusPath, { enabled: false, version: capabilityMapping.version, impact: capabilityMapping.impact });
	assert.equal(disabled.status, 200);
	const disabledVersion = (await disabled.json() as { data: { version: string } }).data.version;
	await expectConflict(await request('PATCH', statusPath, { enabled: true, version: capabilityMapping.version }), 'SUPPLIER_VERSION_CONFLICT');
	const enabled = await request('PATCH', statusPath, { enabled: true, version: disabledVersion });
	assert.equal(enabled.status, 200);
	const enabledMapping = (await enabled.json() as { data: { id: string; version: string } }).data;
	assert.equal(enabledMapping.id, capabilityMapping.id);
	const revised = { endpoints: [{ protocol: 'openai', operation: 'responses' }] };
	await expectConflict(await request('PATCH', statusPath, {
		enabled: true, version: disabledVersion, impact: capabilityMapping.impact, capabilities: revised,
	}), 'SUPPLIER_VERSION_CONFLICT');
	await expectConflict(await request('PATCH', statusPath, {
		enabled: true, version: enabledMapping.version, impact: 'stale', capabilities: revised,
	}), 'SUPPLIER_VERSION_CONFLICT');
	const unchanged = await (await request('GET', mappingPath)).json() as typeof capabilityResource;
	const unchangedMapping = unchanged.data.mappings.find(mapping => mapping.id === capabilityMapping.id)!;
	assert.deepEqual(unchangedMapping.endpoints.map(endpoint => endpoint.operation), ['chat', 'responses']);
	assert.equal(unchangedMapping.version, enabledMapping.version);
	const updated = await request('PATCH', statusPath, {
		enabled: true, version: enabledMapping.version, impact: unchangedMapping.impact, capabilities: revised,
	});
	assert.equal(updated.status, 200);
	const savedCapabilities = (await updated.json() as { data: { id: string; version: string; capabilities: unknown } }).data;
	assert.equal(savedCapabilities.id, capabilityMapping.id);
	assert.notEqual(savedCapabilities.version, enabledMapping.version);
	assert.deepEqual(savedCapabilities.capabilities, revised);
	const refreshed = await (await request('GET', mappingPath)).json() as typeof capabilityResource;
	assert.deepEqual(refreshed.data.mappings.find(mapping => mapping.id === capabilityMapping.id)?.endpoints
		.map(({ protocol, operation }) => ({ protocol, operation })), revised.endpoints);
	await sql`DELETE FROM octafuse_gateway.moonlight_resource_model_mappings WHERE id = ${capabilityMapping.id}`;
	const withoutCredential = crypto.randomUUID();
	await sql`INSERT INTO octafuse_gateway.moonlight_resources(id,supplier_account_id,external_id,name)
		VALUES(${withoutCredential},${account},${withoutCredential},'Missing credential')`;
	const missingPath = '/resources/' + withoutCredential + '/mappings';
	await write('POST', missingPath, { gateway_model_id: site, upstream_model_name: 'm84-missing-credential', upstream_protocol: 'openai', enabled: true });
	const missing = await (await request('GET', missingPath)).json() as typeof capabilityResource;
	const catalogResponse = await request('GET', '/admin/moonlight/group-route-catalog', undefined, 'routes.read');
	assert.equal(catalogResponse.status, 200);
	const routing = await catalogResponse.json() as { data: { mappings: { resource_id: string; available: boolean; endpoints: { usable: boolean }[] }[] } };
	const unroutable = routing.data.mappings.find(mapping => mapping.resource_id === withoutCredential)!;
	assert.equal(unroutable.available, false);
	assert.equal(unroutable.endpoints[0].usable, false);
	assert.equal(missing.data.mappings[0].endpoints[0].usable, false);
	await sql`DELETE FROM octafuse_gateway.moonlight_resources WHERE id = ${withoutCredential}`;
	const sharedModelMapping = await request('POST', '/resources/' + second + '/mappings', {
		gateway_model_id: site, upstream_model_name: 'mapped-chat-secondary-key', upstream_protocol: 'openai', enabled: true,
	});
	assert.equal(sharedModelMapping.status, 201);
	await sql`DELETE FROM octafuse_gateway.moonlight_gateway_group_resources
		WHERE gateway_group_id = ${groups[0]} AND resource_id = ${second}`;
	await sql`UPDATE octafuse_gateway.moonlight_gateway_group_resources SET enabled = false
		WHERE gateway_group_id = ${groups[1]} AND resource_id = ${second}`;
	const secondResourceMappings = await (await request('GET', '/resources/' + second + '/mappings')).json() as { data: { mappings: { id: string; groups: { id: string }[]; group_reference_count: number }[] } };
	assert.deepEqual(secondResourceMappings.data.mappings[0]?.groups, []);
	assert.equal(secondResourceMappings.data.mappings[0]?.group_reference_count, 0);
	const secondMappingDisabled = await request('PATCH', '/resources/' + second + '/mappings/' + (await sharedModelMapping.json() as { data: { id: string } }).data.id, { enabled: false });
	assert.equal(secondMappingDisabled.status, 200);
	const secondDisabledData = await secondMappingDisabled.json() as { data: { groups: { id: string }[]; group_reference_count: number } };
	assert.deepEqual(secondDisabledData.data.groups, []);
	assert.equal(secondDisabledData.data.group_reference_count, 0);
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id, priority, enabled)
		VALUES (${groups[0]}, ${second}, 1, true) ON CONFLICT (gateway_group_id, resource_id) DO UPDATE SET enabled = true`;
	await sql`UPDATE octafuse_gateway.moonlight_gateway_group_resources SET enabled = true
		WHERE gateway_group_id = ${groups[1]} AND resource_id = ${second}`;
	const catalog = await listModelsService(storage.repositories);
	const associatedModel = catalog.find(item => item.id === site);
	assert.equal(associatedModel?.supplier_count, 1);
	assert.equal(associatedModel?.resource_count, 1);
	assert.equal((associatedModel?.supplier_resources as { resource: string }[])[0]?.resource, 'Renamed');
	const detail = await getModelService(storage.repositories, site);
	assert.equal(detail.supplier_count, 1);
	assert.equal(detail.resource_count, 1);
	assert.equal((detail.supplier_resources as { resource: string }[])[0]?.resource, 'Renamed');
	const disabledGatewayModel = site + '-disabled';
	await sql`INSERT INTO octafuse_gateway.models (id, display_name, vendor, created_at) VALUES (${disabledGatewayModel}, ${disabledGatewayModel}, 'other', NOW())`;
	await sql`UPDATE octafuse_gateway.moonlight_gateway_models SET enabled = false WHERE id = ${disabledGatewayModel}`;
	await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
		(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol)
		VALUES (${crypto.randomUUID()}, ${first}, ${disabledGatewayModel}, 'disabled-runtime-model', 'openai')`;
	const disabledCatalogModel = (await listModelsService(storage.repositories)).find(item => item.id === disabledGatewayModel);
	assert.equal(disabledCatalogModel?.supplier_count, undefined);
	assert.equal((await getModelService(storage.repositories, disabledGatewayModel)).supplier_count, undefined);
	const secondGatewayModel = site + '-secondary';
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${secondGatewayModel}, ${secondGatewayModel})`;
	const secondMapping = await request('POST', '/resources/' + first + '/mappings', { gateway_model_id: secondGatewayModel, upstream_model_name: 'mapped-secondary', upstream_protocol: 'openai', enabled: false });
	assert.equal(secondMapping.status, 201);
	await sql`DELETE FROM octafuse_gateway.moonlight_group_models WHERE gateway_model_id = ${secondGatewayModel} AND gateway_group_id = ${groups[0]}`;
	const multipleMappings = await (await request('GET', '/resources/' + first + '/mappings')).json() as { data: { mappings: { gateway_model_id: string; groups: { id: string }[]; group_reference_count: number }[] } };
	const primaryReferences = multipleMappings.data.mappings.find(item => item.gateway_model_id === site);
	const secondaryReferences = multipleMappings.data.mappings.find(item => item.gateway_model_id === secondGatewayModel);
	assert.deepEqual(primaryReferences?.groups.map(group => group.id).sort(), [...groups].sort());
	assert.deepEqual(secondaryReferences?.groups.map(group => group.id), [groups[1]]);
	assert.equal(secondaryReferences?.group_reference_count, 1);
	await check(first, input.api_key, '/site', 'mapped-chat-v2');
	const disabledMapping = await request('PATCH', '/resources/' + first + '/mappings/' + mapping.data.id, { enabled: false });
	assert.equal(disabledMapping.status, 200);
	const disabledData = await disabledMapping.json() as { data: { groups: { id: string }[]; group_reference_count: number } };
	assert.deepEqual(disabledData.data.groups.map(group => group.id).sort(), [...groups].sort());
	assert.equal(disabledData.data.group_reference_count, 2);
	await check();
	await write('POST', '/resources/' + first + '/mappings', { gateway_model_id: site, upstream_model_name: 'mapped-chat-v2', upstream_protocol: 'openai', enabled: true });
	await check(first, input.api_key, '/site', 'mapped-chat-v2');
	await sql`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = ${groups[1]} WHERE id = ${key}`;
	await check(first, input.api_key, '/site', 'mapped-chat-v2');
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
	await check(first, replacement, '/site', 'mapped-chat-v2');
	stream = 'success';
	for (const api_key of ['completion_tokens', 'content', 'hello']) {
		await write('PATCH', rotatePath, { api_key });
		await check(first, api_key, '/site', 'mapped-chat-v2');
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
	// Commit a reference after the endpoint precheck, immediately before the real DELETE.
	const providers = storage.repositories.providers;
	const remove = providers.deleteProviderById.bind(providers);
	const racedDelete = t.mock.method(providers, 'deleteProviderById', async (id: string) => {
		assert.equal(id, legacyProvider);
		await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref)
			VALUES (${legacy}, ${account}, ${legacy}, 'Legacy', ${legacyProvider})`;
		return remove(id);
	});
	await expectConflict(await request('DELETE', '/admin/providers/' + legacyProvider), 'PROVIDER_ENDPOINT_RESOURCE_IN_USE');
	assert.equal(racedDelete.mock.callCount(), 1);
	racedDelete.mock.restore();
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id)
		VALUES (${groups[1]}, ${legacy})`;
	await map(legacy);
	await check();
	async function checkLegacySummary(fingerprint?: string) {
		const summary = (await listModelsService(storage.repositories)).find(item => item.id === site);
		assert.ok(summary);
		assert.equal(summary.resource_count ?? 0, fingerprint ? 1 : 0);
		const resources = (summary.supplier_resources ?? []) as { resource: string; fingerprint: string }[];
		assert.deepEqual(resources.map(item => [item.resource, item.fingerprint]), fingerprint ? [['Legacy', fingerprint]] : []);
		assert.ok(!JSON.stringify(summary).includes('private_key'));
		assert.ok(!JSON.stringify(summary).includes('credential'));
	}
	await checkLegacySummary();
	const endpointPath = '/admin/providers/' + legacyProvider;
	const providerDetail = async (canReadRoutes: boolean) => {
		const response = await request('GET', endpointPath, undefined, 'providers.read', canReadRoutes ? ['routes.read'] : []);
		assert.equal(response.status, 200);
		return (await response.json() as { data: GatewayProvider }).data;
	};
	const hidden = await providerDetail(false);
	assert.equal(hidden.usage?.endpoint_ref_count, 1);
	assert.equal(hidden.usage?.group_count, null);
	assert.ok(!JSON.stringify(hidden).includes(groups[1]));
	const dynamic = await providerDetail(true);
	assert.equal(dynamic.usage?.references?.[0].group_id, groups[1]);
	assert.equal(dynamic.usage?.references?.[0].resource_id, legacy);
	assert.equal(dynamic.routes_count, 0);
	assert.equal(dynamic.usage?.inherited_key_count, 1);
	assert.equal(dynamic.usage?.references?.[0].inherited, true);
	await write('PATCH', endpointPath, { api_key: null });
	await checkLegacySummary();
	await check();
	const shortKey = randomUUID().slice(0, 4);
	await write('PATCH', endpointPath, { api_key: shortKey, status: 'disabled' });
	await checkLegacySummary();
	await check();
	await write('PATCH', endpointPath, { status: 'active' });
	await checkLegacySummary('***');
	const listed = await proxy.request('/v1/models', { headers: { Authorization: 'Bearer ' + key } });
	assert.deepEqual((await listed.json()).data.map((row: { id: string }) => row.id), [model]);
	const inherited = crypto.randomUUID();
	await write('PATCH', '/admin/providers/' + legacyProvider, { api_key: inherited });
	await check(legacy, inherited, '/legacy');
	const assignedGroup = await write('POST', '/groups', {
		name: 'Assigned legacy group',
		supplier_account_id: account,
	});
	const assignment = { supplier_account_id: account, resource_kind: 'api_key', upstream_group_id: assignedGroup };
	const legacyPath = '/resources/' + legacy;
	for (const api_key of ['', '   ', null, PROVIDER_IMPORT_PENDING_API_KEY]) {
		assert.equal((await request('PATCH', legacyPath, { ...assignment, api_key })).status, 400);
	}
	await expectConflict(await request('PATCH', legacyPath, { ...assignment, version: 'stale' }), 'SUPPLIER_VERSION_CONFLICT');
	const secondLegacy = randomUUID();
	await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref)
		VALUES (${secondLegacy}, ${account}, ${secondLegacy}, 'Second legacy', ${legacyProvider})`;
	const legacyPaths = [legacyPath, '/resources/' + secondLegacy];
	const race = await Promise.all(legacyPaths.map(path => request('PATCH', path, assignment)));
	assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
	const loser = race.findIndex(response => response.status === 409);
	await expectConflict(race[loser], 'SUPPLIER_DUPLICATE_CREDENTIAL');
	await expectConflict(await request('PATCH', legacyPaths[1 - loser], assignment), 'SUPPLIER_LEGACY_ASSIGNMENT_CONFLICT');
	const separateGroup = await write('POST', '/groups', { name: 'Second legacy group', supplier_account_id: account });
	await write('PATCH', legacyPaths[loser], { ...assignment, upstream_group_id: separateGroup });
	const expectedGroup = loser === 0 ? separateGroup : assignedGroup;
	await write('DELETE', '/resources/' + secondLegacy);
	// Override an unavailable inherited credential during assignment without changing the endpoint.
	const unassigned = randomUUID();
	await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref)
		VALUES (${unassigned}, ${account}, ${unassigned}, 'Unassigned', ${legacyProvider})`;
	await write('PATCH', endpointPath, { api_key: null });
	const unassignedPath = '/resources/' + unassigned;
	assert.equal((await request('PATCH', unassignedPath, assignment)).status, 400);
	const override = randomUUID();
	assert.equal(await write('PATCH', unassignedPath, { ...assignment, api_key: override }), unassigned);
	const [overridden] = await sql`SELECT r.credential_ref, c.api_key = ${override} AS replaced
		FROM octafuse_gateway.moonlight_resources r JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
		WHERE r.id = ${unassigned}`;
	assert.deepEqual([overridden.credential_ref, overridden.replaced], [legacyProvider, true]);
	await write('DELETE', unassignedPath);
	await write('PATCH', endpointPath, { api_key: inherited });
	await check(legacy, inherited, '/legacy');
	const assigned = (await (await request('GET', '')).json()) as {
		data: {
			resources: {
				id: string;
				resource_kind: string;
				upstream_group_id: string | null;
				fingerprint: string | null;
				inherited: boolean;
			}[];
		};
	};
	const assignedResource = assigned.data.resources.find((row) => row.id === legacy);
	assert.deepEqual(assignedResource && [assignedResource.id, assignedResource.resource_kind, assignedResource.upstream_group_id], [
		legacy,
		'api_key',
		expectedGroup,
	]);
	assert.ok(assignedResource?.fingerprint);
	assert.equal(assignedResource?.inherited, false);
	const [assignedStorage] = await sql`SELECT credential_ref FROM octafuse_gateway.moonlight_resources WHERE id = ${legacy}`;
	assert.equal(assignedStorage?.credential_ref, legacyProvider);
	assert.ok(!JSON.stringify(assigned).includes(inherited));
	const [groupReference] =
		await sql`SELECT count(*)::int AS count FROM octafuse_gateway.moonlight_gateway_group_resources WHERE gateway_group_id = ${groups[1]} AND resource_id = ${legacy}`;
	assert.equal(groupReference.count, 1);
	assert.equal((await sql`SELECT id FROM octafuse_gateway.moonlight_resource_model_mappings WHERE resource_id = ${legacy}`).length, 1);
	const modelSummary = (await listModelsService(storage.repositories)).find((item) => item.id === site);
	const summaryResources = modelSummary?.supplier_resources as {
		resource: string;
		fingerprint: string;
	}[];
	assert.ok(summaryResources.some((item) => item.resource === 'Legacy' && item.fingerprint === '…' + inherited.slice(-4)));
	assert.ok(!JSON.stringify(modelSummary).includes(inherited));
	const rotated = await providerDetail(true);
	assert.equal(rotated.usage?.endpoint_ref_count, 1);
	assert.equal(rotated.usage?.inherited_key_count, 0);
	assert.equal(rotated.usage?.references?.[0].explicit_endpoint, true);
	assert.equal(rotated.usage?.references?.[0].inherited, false);
	const owner = (await (await request('GET', sitePath)).json() as { data: GatewayProvider }).data;
	assert.equal(owner.usage?.references?.find(row => row.resource_id === legacy)?.endpoint, false);
	assert.equal(owner.usage?.endpoint_ref_count, 0);
	assert.equal(owner.usage?.inherited_key_count, 0);
	const deleteEndpointProvider = await request('DELETE', '/admin/providers/' + legacyProvider);
	assert.equal(deleteEndpointProvider.status, 409);
	const deleteError = (await deleteEndpointProvider.json()) as {
		message: string;
		code: string;
	};
	assert.equal(deleteError.code, 'PROVIDER_ENDPOINT_RESOURCE_IN_USE');
	assert.match(deleteError.message, /Delete the referencing resource first/);
	await assert.rejects(sql`DELETE FROM octafuse_gateway.providers WHERE id = ${legacyProvider}`, (error) => (error as { code?: string }).code === '23503');
	assert.equal((await sql`SELECT id FROM octafuse_gateway.providers WHERE id = ${legacyProvider}`).length, 1);
	assert.equal((await sql`SELECT id FROM octafuse_gateway.moonlight_resources WHERE id = ${legacy}`).length, 1);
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
	await checkLegacySummary('sa:…test');
	alerts.length = 0;
	failure = 0;
	stream = 'error';
	await check(legacy, exchanged, '/legacy');
	stream = undefined;
	alerts.length = 0;
	failure = 503;
	await check(legacy, exchanged, '/legacy');
	failure = 0;
	await write('DELETE', '/resources/' + legacy);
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

test('0048 preserves a custom MoonLight name when a catalogue ID collides with it', { skip: !databaseUrl }, async t => {
	const storage = await createPostgresStorageContext(databaseUrl!);
	const { client } = storage;
	assert.equal(client.driver, 'postgres');
	const sql = client.raw;
	const suffix = crypto.randomUUID();
	const collisionId = 'catalog-collision-' + suffix;
	const reservedNameId = collisionId + ' [catalog 1]';
	const legacyId = 'legacy-custom-' + suffix;
	t.after(async () => {
		try {
			await sql`DELETE FROM octafuse_gateway.models WHERE id = ${collisionId}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${legacyId}`;
		} finally { await sql.end(); }
	});
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${legacyId}, ${collisionId})`;
	await sql`ALTER TABLE octafuse_gateway.models DISABLE TRIGGER moonlight_register_catalog_model`;
	await sql`INSERT INTO octafuse_gateway.models (id, display_name, vendor, created_at) VALUES
		(${collisionId}, 'Collision model', 'other', NOW()), (${reservedNameId}, 'Reserved display name model', 'other', NOW())`;
	await sql`ALTER TABLE octafuse_gateway.models ENABLE TRIGGER moonlight_register_catalog_model`;
	const migration = await readFile(new URL('../../../../core/migrations-postgres/0048_moonlight_model_catalog_sync.sql', import.meta.url), 'utf8');
	await sql.unsafe(migration);
	const rows = await sql`SELECT id, name FROM octafuse_gateway.moonlight_gateway_models WHERE id IN (${legacyId}, ${collisionId}, ${reservedNameId}) ORDER BY id`;
	assert.equal(rows.length, 3);
	assert.equal(rows.find(row => row.id === legacyId)?.name, collisionId);
	assert.equal(rows.find(row => row.id === collisionId)?.name, collisionId + ' [catalog 2]');
	assert.equal(rows.find(row => row.id === reservedNameId)?.name, reservedNameId);
	const nextId = collisionId + '-created';
	await sql`INSERT INTO octafuse_gateway.models (id, display_name, vendor, created_at) VALUES (${nextId}, 'New collision family model', 'other', NOW())`;
	const [registered] = await sql`SELECT id FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${nextId}`;
	assert.equal(registered?.id, nextId);
	await sql`DELETE FROM octafuse_gateway.models WHERE id = ${nextId}`;
	assert.equal((await sql`SELECT id FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${nextId}`).length, 0);
});

test('formal migration applies 0048 to a temporary database at the 0047 upgrade boundary', { skip: !databaseUrl }, async t => {
	const admin = postgres(databaseUrl!, { max: 1 });
	const databaseName = 'moonlight_m3_upgrade_' + randomUUID().replaceAll('-', '');
	const temporaryUrl = new URL(databaseUrl!);
	temporaryUrl.pathname = '/' + databaseName;
	let sql: ReturnType<typeof postgres> | null = null;
	t.after(async () => {
		try {
			if (sql) await sql.end();
			await admin.unsafe('DROP DATABASE IF EXISTS "' + databaseName + '" WITH (FORCE)');
		} finally {
			await admin.end();
		}
	});
	await admin.unsafe('CREATE DATABASE "' + databaseName + '"');
	await migratePostgresThroughForTest(temporaryUrl.toString(), '0047_moonlight_discovery.sql');
	sql = postgres(temporaryUrl.toString(), { max: 1 });
	const collisionId = 'catalog-collision-' + databaseName;
	const reservedNameId = collisionId + ' [catalog 1]';
	const legacyId = 'legacy-custom-' + databaseName;
	await sql.unsafe('INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES ($1, $2)', [legacyId, collisionId]);
	await sql.unsafe('INSERT INTO octafuse_gateway.models (id, display_name, vendor, created_at) VALUES ($1, $2, $3, NOW()), ($4, $5, $3, NOW())',
		[collisionId, 'Collision model', 'other', reservedNameId, 'Reserved display name model']);
	await sql.end();
	sql = null;
	const originalDatabaseUrl = process.env.DATABASE_URL;
	process.env.DATABASE_URL = temporaryUrl.toString();
	try {
		await migratePostgres();
	} finally {
		if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
		else process.env.DATABASE_URL = originalDatabaseUrl;
	}
	sql = postgres(temporaryUrl.toString(), { max: 1 });
	const migrationCount = await sql.unsafe('SELECT count(*)::int AS count FROM octafuse_gateway.schema_migrations') as { count: number }[];
	const migrations = await readdir(new URL('../../../../core/migrations-postgres/', import.meta.url));
	assert.equal(migrationCount[0].count, migrations.filter(file => /^\d+_.*\.sql$/.test(file)).length);
	const rows = await sql.unsafe('SELECT id, name FROM octafuse_gateway.moonlight_gateway_models WHERE id IN ($1, $2, $3)',
		[legacyId, collisionId, reservedNameId]) as { id: string; name: string }[];
	assert.equal(rows.length, 3);
	assert.equal(rows.find(row => row.id === legacyId)?.name, collisionId);
	assert.equal(rows.find(row => row.id === collisionId)?.name, collisionId + ' [catalog 2]');
	assert.equal(rows.find(row => row.id === reservedNameId)?.name, reservedNameId);
	const createdId = collisionId + '-created';
	await sql.unsafe('INSERT INTO octafuse_gateway.models (id, display_name, vendor, created_at) VALUES ($1, $2, $3, NOW())',
		[createdId, 'Created after migration', 'other']);
	const created = await sql.unsafe('SELECT id FROM octafuse_gateway.moonlight_gateway_models WHERE id = $1', [createdId]) as { id: string }[];
	assert.equal(created[0]?.id, createdId);
	await sql.unsafe('DELETE FROM octafuse_gateway.models WHERE id = $1', [createdId]);
	const removed = await sql.unsafe('SELECT id FROM octafuse_gateway.moonlight_gateway_models WHERE id = $1', [createdId]) as { id: string }[];
	assert.equal(removed.length, 0);
});
