import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test, { type TestContext } from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createAdminApp } from '@/lib/admin-app';
import type { AdminPermission } from '@/lib/admin-principal';

const databaseUrl = process.env.MOONLIGHT_TEST_DATABASE_URL;

async function fixture(context: TestContext) {
	const storage = await createPostgresStorageContext(databaseUrl!);
	const { client } = storage;
	assert.equal(client.driver, 'postgres');
	const sql = client.raw;
	const admin = createAdminApp();
	const id = randomUUID();
	context.after(async () => {
		try {
			await sql`DELETE FROM octafuse_gateway.moonlight_supplier_ledger WHERE account_id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_supplier_wallets WHERE account_id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.user_audit_logs WHERE user_id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_resources WHERE supplier_account_id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_supplier_accounts WHERE id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.models WHERE id = ${id}`;
		} finally { await sql.end(); }
	});
	async function request(path: string, permission: AdminPermission, body?: object, status = 200) {
		const response = await admin.request('/admin/moonlight/' + path, {
			method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
		}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id, keyId: id, permissions: [permission] } });
		const result = await response.json() as { data: Record<string, any> };
		assert.equal(response.status, status, JSON.stringify(result));
		return result.data;
	}
	return { id, sql, request, storage };
}

test('A21: preview and explicitly adopt a source without overwriting a manual price or upstream basis', { skip: !databaseUrl }, async context => {
	const { id, sql, request } = await fixture(context);
	const price = (amount: number) => ({ tiers: [{ upto: null, input_price: amount, output_price: amount }] });
	await sql`INSERT INTO octafuse_gateway.models (id, display_name, vendor, created_at, pricing_profile)
		VALUES (${id}, ${id}, 'other', NOW(), ${JSON.stringify(price(1))})`;
	const reference = { model_id: id, source: 'octafuse', source_model_id: 'reference' };
	const manual = { model_id: id, source: 'manual', pricing_profile: price(1.2) };
	context.mock.method(globalThis, 'fetch', async (url: URL) => {
		if (url.hostname === 'models.dev') return Response.json({ vendor: { models: {
			reference: { id: 'reference', cost: { input: 1, output: 2, cache_read: 0.5, cache_write: 1.1 } },
			invalid: { id: 'invalid', cost: { input: 1 } },
		} } });
		assert.equal(url.hostname, 'octafuse.dev');
		return Response.json([{ id: 'reference', vendor: 'openai', pricing: { usd: price(2) } }]);
	});
	const preview = (body: object, status = 200) => request('prices/preview', 'models.read', body, status);
	const apply = (body: object, revision: string, status = 200) =>
		request('prices/apply', 'models.write', { selected: true, ...body, revision }, status);
	const initial = await preview(reference);
	assert.equal(initial.fields[0].default_apply, false);
	assert.equal(initial.fields[0].rows.length, 2);
	await request('prices/apply', 'models.read', manual, 403);
	assert.equal((await apply({ ...reference, selected: false }, initial.revision)).updated, false);
	const edit = await preview(manual);
	assert.equal((await apply(manual, edit.revision)).updated, true);
	await apply(reference, initial.revision, 409);
	const protectedPrice = await preview(reference);
	assert.equal(protectedPrice.manual, true);
	await apply(reference, protectedPrice.revision, 409);
	const [row] = await sql`SELECT gm.pricing_profile, catalog.pricing_profile AS upstream
		FROM octafuse_gateway.moonlight_gateway_models gm JOIN octafuse_gateway.models catalog USING (id) WHERE id = ${id}`;
	assert.deepEqual(JSON.parse(row.pricing_profile), price(1.2));
	assert.deepEqual(JSON.parse(row.upstream), price(1));
	const dev = { ...reference, source: 'models.dev', provider: 'vendor', replace_manual: true };
	await preview({ ...dev, source_model_id: 'invalid' }, 400);
	const saved = await apply(dev, (await preview(dev)).revision);
	const local = await request('prices/' + id, 'models.read');
	assert.equal(local.profile, saved.pricing_profile);
	assert.deepEqual(local.price_source, saved.price_source);
	assert.equal(saved.price_source.unit, 'million_tokens');
	assert.equal(saved.price_source.source_model_id, 'reference');
	assert.equal(JSON.parse(saved.pricing_profile).tiers[0].cache_write_price, 1.1);
	assert.equal((await sql`SELECT id FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${id}`).length, 2);
});

test('A21–A24: self-issued key, shared procurement cost, receipts and reversals reconcile by currency', { skip: !databaseUrl }, async context => {
	const server = createServer((_request, response) => {
		response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
			id: 'mock', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
			usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
		}));
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	context.after(() => { server.closeAllConnections(); server.close(); });
	const { id, sql, storage, request } = await fixture(context);
	const account = 'accounts/' + id + '/wallet';
	const user = 'users/' + id + '/wallet';
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	const endpoints = JSON.stringify({ openai: { base: 'http://127.0.0.1:' + address.port + '/v1' } });
	await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key, endpoints) VALUES (${id}, ${id}, 'mock', ${endpoints})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind) VALUES (${id}, ${id}, ${id}, 'custom')`;
	await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max) VALUES (${id}, ${id + '@example.test'}, 100)`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${id}, ${id})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations VALUES (${id}, ${id})`;
	const issued = await createAdminApp().request('http://localhost/admin/keys', {
		method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' },
		body: JSON.stringify({ user_id: id, group_id: id, reason: 'self use' }),
	}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'console', id: 'console:self', username: 'self' } });
	assert.equal(issued.status, 200);
	const { data: key } = await issued.json() as { data: { key: string; user_id: string } };
	assert.equal(key.user_id, id);
	const [audit] = await sql`SELECT actor_id FROM octafuse_gateway.user_audit_logs WHERE user_id = ${id} AND event_type = 'key_created'`;
	assert.equal(audit.actor_id, 'console:self');
	const price = JSON.stringify({ tiers: [{ upto: null, input_price: 0, output_price: 7000000 }] });
	await sql`INSERT INTO octafuse_gateway.models (id, display_name, vendor, created_at, pricing_profile) VALUES (${id}, ${id}, 'other', NOW(), ${price})`;
	const purchase = { external_ref: id, kind: 'topup', currency: 'CNY', amount: 500, credits: 100 };
	await request(account, 'providers.read', purchase, 403);
	const purchases = await Promise.all([1, 2].map(() => request(account, 'providers.write', purchase)));
	assert.equal(purchases.filter(row => !row.duplicate).length, 1);
	await request(account, 'providers.write', { ...purchase, credits: 200 }, 409);
	const { createProxyApp } = await import(new URL('../../../../proxy/src/app.ts', import.meta.url).href);
	const proxy = createProxyApp(async () => storage);
	async function dispatch() {
		const pending: Promise<unknown>[] = [];
		const response = await proxy.request('/v1/chat/completions', {
			method: 'POST', headers: { Authorization: 'Bearer ' + key.key, 'content-type': 'application/json' },
			body: JSON.stringify({ model: id, messages: [{ role: 'user', content: 'test' }] }),
		}, {}, { waitUntil: (promise: Promise<unknown>) => pending.push(promise), passThroughOnException() {}, props: {} });
		assert.equal(response.status, 200, await response.text());
		await Promise.all(pending);
		return response.headers.get('x-octafuse-request-id');
	}
	for (const resource of [id + '-a', id + '-b']) {
		await sql`UPDATE octafuse_gateway.moonlight_resources SET status = 'disabled' WHERE supplier_account_id = ${id}`;
		await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref)
			VALUES (${resource}, ${id}, ${resource}, ${resource}, ${id})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
			(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, capabilities)
			VALUES (${resource}, ${resource}, ${id}, ${id}, 'openai', '{"upstream_operation":"chat"}')`;
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id) VALUES (${id}, ${resource})`;
		await dispatch();
	}
	await sql`INSERT INTO octafuse_gateway.moonlight_discovery_accounts (account_id, summary, attempt_id, running)
		VALUES (${id}, '{"balance":{"value":70,"unit":"USD"}}', ${id}, false)`;
	const state = await request(account, 'providers.read');
	assert.equal(Number(state.wallets[0].balance), 72);
	assert.equal(Number(state.wallets[0].difference), -2);
	assert.deepEqual(state.entries.slice(0, 2).map((row: { resource_id: string }) => row.resource_id), [id + '-b', id + '-a']);
	assert.equal(state.entries[0].funding_cost.CNY + state.entries[1].funding_cost.CNY, 140);
	await request(account, 'providers.write', { ...purchase, external_ref: randomUUID(), amount: 80, credits: 8 });
	const concurrent = await Promise.allSettled([dispatch(), dispatch()]);
	for (const result of concurrent) if (result.status === 'rejected') throw result.reason;
	const later = await request(account, 'providers.read');
	assert.equal(later.entries[0].funding_cost.CNY, 77);
	assert.equal(later.wallets[0].basis.CNY, 286);
	await request(account, 'providers.write', { kind: 'refund', currency: 'CNY', amount: 11, credits: 2, external_ref: randomUUID() });
	const adjustment = await request(account, 'providers.write', { kind: 'adjust', credits: -2, currency: 'CNY', note: 'count', external_ref: randomUUID() });
	await request(account, 'providers.write', { kind: 'void', related_id: adjustment.id, currency: 'CNY', external_ref: randomUUID() });
	assert.equal(Number((await request(account, 'providers.read')).wallets[0].balance), 50);
	const payment = { kind: 'cash_received', amount: 10, currency: 'USD', credits: 20, bonus: 5, external_ref: randomUUID() };
	const results = await Promise.all([1, 2, 3].map(() => request(user, 'users.write', payment)));
	assert.equal(results.filter(row => row.duplicate).length, 2);
	assert.equal(Number((await request(user, 'users.read')).user.balance), 25);
	const refund = { kind: 'refund', amount: 3, currency: 'USD', credits: 6, related_id: results[0].id, external_ref: randomUUID() };
	await sql`UPDATE octafuse_gateway.users SET wallet_spent = 21 WHERE id = ${id}`;
	await request(user, 'users.write', refund, 409);
	assert.equal((await request(user, 'users.read')).entries.length, 1);
	await sql`UPDATE octafuse_gateway.users SET wallet_spent = 0 WHERE id = ${id}`;
	const refunded = await request(user, 'users.write', refund);
	await request(user, 'users.write', { ...refund, amount: 8, external_ref: randomUUID() }, 409);
	await request(user, 'users.write', { ...payment, amount: 11 }, 409);
	const history = await request(user, 'users.read');
	assert.equal(Number(history.user.balance), 19);
	assert.equal(Number(history.cash[0].received_net), 7);
	assert.equal(Number(history.funding[0].consumed), 294);
	assert.equal(Number(history.usage[0].cost), 56);
	assert.equal((await request(user + '?until=2000-01-01', 'users.read')).entries.length, 0);
	await request(user + '?from=invalid', 'users.read', undefined, 400);
	await request('reconciliation', 'analytics.users.read', undefined, 403);
	const report = await request('reconciliation', '*');
	assert.ok(report.wallets.some((row: { account_id: string }) => row.account_id === id));
	assert.equal(report.entries.filter((row: { owner: string }) => row.owner === id).length, 7);
	const byCurrency = (currency: string) => report.cash.find((row: { currency: string }) => row.currency === currency);
	assert.equal(Number(byCurrency('CNY').net_expense), 569);
	assert.equal(Number(byCurrency('CNY').consumed), 294);
	assert.equal(Number(byCurrency('USD').net_expense), -7);
	assert.equal(Number(report.credits[0].granted), 14);
	assert.equal(Number(report.credits[0].bonus), 5);
	for (const receipt of [refunded, results[0]]) {
		await request(user, 'users.write', { kind: 'void', related_id: receipt.id, currency: 'USD', external_ref: randomUUID() });
	}
	assert.equal(Number((await request(user, 'users.read')).user.balance), 0);
	const manual = { model_id: id, source: 'manual', pricing_profile: { tiers: [{ upto: null, input_price: 0, output_price: 600000 }] } };
	const preview = await request('prices/preview', 'models.read', manual);
	await request('prices/apply', 'models.write', { ...manual, revision: preview.revision, selected: true });
	for (const floor of [false, true]) {
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET break_even_enabled = ${floor}, billing_multiplier = 0.8 WHERE id = ${id}`;
		const requestId = await dispatch();
		const [row] = await sql`SELECT user_id, user_charge, upstream_cost, cash_income, calculation_snapshot
			FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${requestId}`;
		assert.equal(row.user_id, id);
		assert.equal(Number(row.upstream_cost), 14);
		assert.equal(Number(row.user_charge), floor ? 14 : 0.96);
		assert.equal(Number(row.cash_income), 0);
		assert.equal(row.calculation_snapshot.breakEvenApplied, floor);
	}
});
