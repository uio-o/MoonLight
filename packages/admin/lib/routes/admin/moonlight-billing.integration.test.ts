import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test, { type TestContext } from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createAdminApp } from '@/lib/admin-app';
import { walletConversion, walletReceiptPreview } from '@/lib/moonlight-wallet-quote';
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
	await setRate(sql, '7.20');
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
		const requestId = await dispatch();
		const [settled] = await sql`SELECT l.charged_cost, l.charged_wallet_cost, s.user_charge, s.upstream_cost,
			s.calculation_snapshot, sl.funding_cost, sl.resource_id, u.budget_spent, u.wallet_spent
			FROM octafuse_gateway.api_key_request_logs l
			JOIN octafuse_gateway.moonlight_settlements s ON s.request_id = l.id
			JOIN octafuse_gateway.moonlight_supplier_ledger sl ON sl.request_id = l.id AND sl.attempt = 1
			JOIN octafuse_gateway.users u ON u.id = s.user_id WHERE l.id = ${requestId}`;
		assert.equal(Number(settled.user_charge), 14);
		assert.equal(Number(settled.upstream_cost), 14);
		assert.equal(Number(settled.charged_cost), 14);
		assert.equal(Number(settled.charged_wallet_cost), 0);
		assert.equal(Number(settled.budget_spent), resource.endsWith('-a') ? 14 : 28);
		assert.equal(Number(settled.wallet_spent), 0);
		assert.equal(settled.calculation_snapshot.fromBudget, 14);
		assert.equal(settled.calculation_snapshot.fromWallet, 0);
		assert.equal(settled.resource_id, resource);
		assert.equal(settled.funding_cost.CNY, 70);
	}
	await sql`INSERT INTO octafuse_gateway.moonlight_discovery_accounts (account_id, summary, attempt_id, running)
		VALUES (${id}, '{"balance":{"value":70,"unit":"USD"}}', ${id}, false)`;
	const state = await request(account, 'providers.read');
	assert.equal(Number(state.wallets[0].balance), 72);
	assert.equal(Number(state.wallets[0].difference), -2);
	assert.deepEqual(state.entries.slice(0, 2).map((row: { resource_id: string }) => row.resource_id), [id + '-b', id + '-a']);
	assert.equal(state.entries[0].funding_cost.CNY + state.entries[1].funding_cost.CNY, 140);
	const secondPurchase = await request(account, 'providers.write', { ...purchase, external_ref: randomUUID(), amount: 80, credits: 8 });
	const concurrent = await Promise.allSettled([dispatch(), dispatch()]);
	for (const result of concurrent) if (result.status === 'rejected') throw result.reason;
	const later = await request(account, 'providers.read');
	assert.equal(later.entries[0].funding_cost.CNY, 77);
	assert.equal(later.wallets[0].basis.CNY, 286);
	await request(account, 'providers.write', { kind: 'refund', related_id: secondPurchase.id, currency: 'CNY', amount: 11, credits: 2, external_ref: randomUUID() });
	const adjustment = await request(account, 'providers.write', { kind: 'adjust', credits: -2, currency: 'CNY', note: 'count', external_ref: randomUUID() });
	await request(account, 'providers.write', { kind: 'void', related_id: adjustment.id, currency: 'CNY', note: 'incorrect adjustment', external_ref: randomUUID() });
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
	await request('reconciliation', 'analytics.providers.read', undefined, 403);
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
		await request(user, 'users.write', { kind: 'void', related_id: receipt.id, currency: 'USD', note: 'reverse test receipt', external_ref: randomUUID() });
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

async function setRate(sql: Awaited<ReturnType<typeof fixture>>['sql'], value: string) {
	await sql`INSERT INTO octafuse_gateway.system_config(key, value) VALUES ('USD_TO_CNY_RATE', ${value})
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = clock_timestamp()`;
}

test('P02b/P06: receipt preview, historical exchange rates, linked reversals and legacy replay', { skip: !databaseUrl }, async context => {
	const { id, sql, request } = await fixture(context);
	const account = 'accounts/' + id + '/wallet';
	const user = 'users/' + id + '/wallet';
	await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key) VALUES (${id}, ${id}, 'mock')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind, last_discovery_status)
		VALUES (${id}, ${id}, ${id}, 'custom', 'failed')`;
	await sql`INSERT INTO octafuse_gateway.users (id, email) VALUES (${id}, ${id + '@example.test'})`;
	const read = () => request(account, 'providers.read');
	const post = (body: object, status = 200) => request(account, 'providers.write', body, status);
	const newRef = () => ({ external_ref: randomUUID() });
	const topup = { ...newRef(), kind: 'topup', amount: 500, credits: 100, bonus: 10, currency: 'CNY', order_ref: 'RECEIPT-1' };
	assert.equal((await read()).account.last_discovery_status, 'failed');
	await sql`DELETE FROM octafuse_gateway.system_config WHERE key = 'USD_TO_CNY_RATE'`;
	await post(topup, 400);
	for (const rate of ['0', '-1', '100', 'invalid', '0.0000001']) {
		await setRate(sql, rate);
		await post(topup, 400);
	}
	await setRate(sql, '7.20');
	const quote = (await read()).quote;
	assert.equal(quote.rate, 7.2);
	const preview = walletReceiptPreview(quote.unit, topup.currency, topup.credits, topup.bonus, 'manual',
		walletConversion(topup.amount, topup.currency, quote, topup.credits, topup.bonus));
	await request(account, 'models.read', undefined, 403);
	await request(account + '?original=', 'models.read', undefined, 403);
	await post({ ...topup, currency: 'EUR' }, 400);
	const opening = await post({ ...newRef(), kind: 'opening', credits: 5, amount: 0, currency: 'USD' });
	assert.equal((await read()).wallets[0].unknown_basis, false);
	assert.deepEqual((await read()).cash, []);
	await post({ ...newRef(), kind: 'void', related_id: opening.id, currency: 'USD', note: 'replace opening' });
	const unknown = await post({ ...newRef(), kind: 'opening', credits: 5, currency: 'USD' });
	assert.equal((await read()).wallets[0].unknown_basis, true);
	await post({ ...newRef(), kind: 'void', related_id: unknown.id, currency: 'USD', note: 'replace opening' });
	const paidOpening = await post({ ...newRef(), kind: 'opening', credits: 5, amount: 10, currency: 'CNY' });
	assert.equal((await read()).wallets[0].basis.CNY, 10);
	assert.deepEqual((await read()).cash, []);
	await post({ ...newRef(), kind: 'void', related_id: paidOpening.id, currency: 'CNY', note: 'replace opening' });
	await post({ ...topup, quote: preview, credits_mode: 'converted' }, 409);
	await post({ ...topup, quote: preview, conversion: { convertedAmount: 1 } }, 409);
	await post({ ...topup, quote: { ...preview, conversion: { ...preview.conversion, convertedAmount: 1 } } }, 409);
	await post({ ...topup, quote: preview, credits: 101 }, 409);
	await post({ ...topup, quote: preview, currency: 'USD' }, 409);
	await post({ ...topup, quote: preview, amount: 501 }, 409);
	const first = await post({ ...topup, quote: preview });
	let report = await read();
	assert.equal(report.entries[0].conversion.convertedAmount, 69.444444);
	assert.equal(report.entries[0].conversion.unitPrice, 4.545455);
	assert.equal(report.entries[0].conversion.convertedUnitPrice, 0.631313);
	assert.equal(report.entries[0].conversion.rateUpdatedAt, quote.rateUpdatedAt);
	assert.equal(Number(report.wallets[0].balance), 110);
	await setRate(sql, '7.50');
	assert.deepEqual(await post({ ...topup, quote: preview }), { id: first.id, duplicate: true });
	await post({ ...topup, credits: 101 }, 409);
	await post({ ...topup, ...newRef(), quote: preview }, 409);
	await post({ ...topup, ...newRef() }, 409);
	const second = await post({ ...topup, ...newRef(), order_ref: 'RECEIPT-2' });
	report = await read();
	assert.equal(report.entries[0].conversion.convertedAmount, 66.666667);
	assert.equal(report.entries[1].conversion.convertedAmount, 69.444444);
	const original = (await request(account + '?until=2000-01-01&original=RECEIPT-2', 'providers.read') as unknown as Array<Record<string, unknown>>)[0];
	assert.equal(original.id, second.id);
	const refund = { kind: 'refund', related_id: second.id, currency: 'CNY', amount: 300, credits: 60 };
	const [a, b] = await Promise.allSettled([post({ ...refund, ...newRef() }), post({ ...refund, ...newRef() })]);
	const success = [a, b].filter(result => result.status === 'fulfilled');
	assert.equal(success.length, 1);
	const [failedRefund] = [a, b].filter(result => result.status === 'rejected');
	assert.equal(failedRefund.reason.actual, 409);
	await post({ ...refund, ...newRef(), amount: 200, credits: 41 }, 409);
	await post({ ...refund, ...newRef(), amount: 200, credits: 40, bonus: 11 }, 409);
	const lastRefund = await post({ ...refund, ...newRef(), amount: 200, credits: 40, bonus: 10 });
	report = await read();
	assert.equal(Number(report.entries[0].bonus), -10);
	assert.equal(report.entries[0].conversion.bonus, -10);
	assert.equal(roundToSix(report.entries[0].conversion.convertedAmount + report.entries[1].conversion.convertedAmount), -66.666667);
	await post({ ...refund, ...newRef(), currency: 'USD' }, 409);
	await post({ ...newRef(), kind: 'void', related_id: lastRefund.id, currency: 'CNY', note: 'wrong receipt' });
	await post({ ...newRef(), kind: 'void', related_id: success[0].value.id, currency: 'CNY', note: 'wrong receipt' });
	await post({ ...newRef(), kind: 'void', related_id: second.id, currency: 'CNY', note: 'wrong receipt' });
	assert.equal(Number((await read()).wallets[0].balance), 110);
	await post({ ...refund, ...newRef() }, 409);
	const dates = { valid_from: '2027-01-01T00:00:00Z', valid_until: '2027-02-01T00:00:00Z' };
	const pkg = { kind: 'package', currency: 'USD', amount: 10, credits: 10, ...newRef() };
	await post(pkg, 400);
	await post({ ...pkg, ...dates, valid_until: dates.valid_from }, 400);
	await post({ ...pkg, ...dates });
	await post({ ...pkg, ...newRef(), kind: 'topup', ...dates });
	report = await read();
	assert.equal(report.entries[0].valid_from, null);
	assert.equal(new Date(report.entries[1].valid_from).toISOString(), new Date('2027-01-01T00:00:00Z').toISOString());
	assert.equal(report.entries[1].conversion.direction, 'identity');
	await sql`UPDATE octafuse_gateway.system_config SET value = 'CNY' WHERE key = 'BILLING_CURRENCY'`;
	await setRate(sql, '7.2');
	const expense = { ...newRef(), kind: 'expense', currency: 'USD', amount: 10, note: 'tax' };
	await post(expense);
	report = await read();
	assert.equal(report.entries[0].conversion.convertedAmount, 72);
	assert.equal(report.entries[0].conversion.direction, 'USD_CNY');
	assert.equal(report.entries[0].conversion.unitPrice, null);
	assert.deepEqual(await post(topup), { id: first.id, duplicate: true });
	await sql`UPDATE octafuse_gateway.system_config SET value = 'USD' WHERE key = 'BILLING_CURRENCY'`;
	const legacy = { external_ref: id + '-legacy', kind: 'cash_received', currency: 'EUR', amount: 25 };
	const legacyReceipt = { kind: legacy.kind, ref: legacy.external_ref, note: null, amount: 25,
		credits: 0, bonus: 0, currency: 'EUR', unit: 'USD', related: null, until: null };
	await sql`INSERT INTO octafuse_gateway.moonlight_cash_ledger(id, user_id, entry_kind, currency, amount, unit, receipt, external_ref)
		VALUES (${id}, ${id}, 'cash_received', 'EUR', 25, 'USD', ${JSON.stringify(legacyReceipt)}::text::jsonb, ${legacy.external_ref})`;
	assert.deepEqual(await request(user, 'users.write', legacy), { id, duplicate: true });
	const cash = await request(user, 'users.read');
	assert.equal(cash.entries[0].conversion, null);
	assert.equal(cash.entries[0].currency, 'EUR');
	await request(user, 'users.write', { ...legacy, amount: 24 }, 409);
});

function roundToSix(amount: number) {
	return Math.round(amount * 1e6) / 1e6;
}


test('M8.6 refund ledger keeps unknown snapshots, separates bonus, and serializes cross-currency receipts', { skip: !databaseUrl }, async context => {
	const { id, sql, request } = await fixture(context);
	const account = 'accounts/' + id + '/wallet';
	const user = 'users/' + id + '/wallet';
	const supplier = (body: object, status = 200) => request(account, 'providers.write', body, status);
	const cash = (body: object, status = 200) => request(user, 'users.write', body, status);
	const ref = () => ({ external_ref: randomUUID() });
	await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key) VALUES (${id}, ${id}, 'mock')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind) VALUES (${id}, ${id}, ${id}, 'custom')`;
	await sql`INSERT INTO octafuse_gateway.users (id, email) VALUES (${id}, ${id + '@example.test'})`;
	await setRate(sql, '7.20');
	const payment = { ...ref(), kind: 'topup', currency: 'CNY', amount: 500, credits: 100, bonus: 10 };
	const purchase = await supplier(payment);
	await cash({ ...payment, kind: 'cash_received' }, 409);
	await request('accounts/other/wallet', 'providers.write', payment, 409);
	await request('accounts/other/wallet', 'providers.write', { ...ref(), kind: 'refund', related_id: purchase.id,
		currency: 'CNY', amount: 1 }, 404);
	await assert.rejects(sql`INSERT INTO octafuse_gateway.moonlight_cash_ledger(id,user_id,entry_kind,amount,currency,external_ref)
		VALUES (gen_random_uuid()::text,${id},'cash_received',1,'USD',${payment.external_ref})`, { code: '23505' });
	const refund = { kind: 'refund', currency: 'CNY', related_id: purchase.id };
	const bonusOnly = await supplier({ ...refund, ...ref(), bonus: 10 });
	let history = await request(account, 'providers.read');
	assert.equal(Number(history.wallets[0].balance), 100);
	assert.equal(history.entries[0].funding_cost.CNY, 45.454545);
	assert.equal(Number(history.entries[0].bonus), -10);
	assert.equal(Number(history.entries[0].quantity), 0);
	const original = (await request(account + '?original=' + purchase.id, 'providers.read'))[0];
	assert.equal(Number(original.remaining_bonus), 0);
	assert.equal(Number(original.remaining_credits), 100);
	await supplier({ ...refund, ...ref(), bonus: 1 }, 409);
	await supplier({ ...ref(), kind: 'void', related_id: bonusOnly.id, currency: 'CNY', note: 'restore bonus' });
	history = await request(account, 'providers.read');
	assert.equal(Number(history.wallets[0].balance), 110);
	assert.equal(history.wallets[0].basis.CNY, 500);
	assert.equal(Number(history.entries[0].bonus), 10);
	const [unsnapped] = await sql`INSERT INTO octafuse_gateway.moonlight_supplier_ledger
		(account_id,unit,kind,currency,paid,quantity,related_id,external_ref,actor_id)
		VALUES (${id},'USD','refund','CNY',-300,-30,${purchase.id},${randomUUID()},${id}) RETURNING id::text`;
	await supplier({ ...refund, ...ref(), amount: 201 }, 409);
	const last = await supplier({ ...refund, ...ref(), amount: 200, credits: 5 });
	assert.equal((await request(account, 'providers.read')).entries[0].conversion, null);
	for (const target of [last, unsnapped]) {
		await supplier({ ...ref(), kind: 'void', related_id: target.id, currency: 'CNY', note: 'restore receipt' });
		assert.equal((await request(account, 'providers.read')).entries[0].conversion, null);
	}
	const userPayment = await cash({ ...ref(), kind: 'cash_received', currency: 'CNY', amount: 72, credits: 15, bonus: 2 });
	const userRefund = { kind: 'refund', currency: 'CNY', related_id: userPayment.id, amount: 40, credits: 8, bonus: 1 };
	const racers = await Promise.allSettled([cash({ ...userRefund, ...ref() }), cash({ ...userRefund, ...ref() })]);
	const [succeeded] = racers.filter(result => result.status === 'fulfilled');
	const [rejected] = racers.filter(result => result.status === 'rejected');
	assert.equal(racers.filter(result => result.status === 'fulfilled').length, 1);
	assert.equal(rejected.reason.actual, 409);
	let wallet = await request(user, 'users.read');
	assert.equal(wallet.user.balance_unit, 'USD');
	assert.equal(Number(wallet.user.balance), 8);
	assert.equal(wallet.entries.find((row: { id: string }) => row.id === userPayment.id).conversion.convertedAmount, 10);
	assert.equal(wallet.entries[0].conversion.credits, -8);
	assert.equal(wallet.entries[0].conversion.bonus, -1);
	const voiding = { kind: 'void', currency: 'CNY', related_id: succeeded.value.id, note: 'restore user credits' };
	const raceVoid = await Promise.allSettled([cash({ ...voiding, ...ref() }), cash({ ...voiding, ...ref() })]);
	assert.equal(raceVoid.filter(result => result.status === 'fulfilled').length, 1);
	assert.equal(raceVoid.find(result => result.status === 'rejected')?.reason.actual, 409);
	assert.equal(Number((await request(user, 'users.read')).user.balance), 17);
	const oldRefundId = randomUUID();
	await sql`INSERT INTO octafuse_gateway.moonlight_cash_ledger(id,user_id,entry_kind,amount,credits,bonus,currency,unit,related_id)
		VALUES(${oldRefundId},${id},'refund',40,2,1,'CNY','USD',${userPayment.id})`;
	await sql`UPDATE octafuse_gateway.users SET wallet_granted = wallet_granted - 3 WHERE id = ${id}`;
	await cash({ ...userRefund, ...ref(), amount: 33, credits: 0, bonus: 0 }, 409);
	const remaining = await cash({ ...userRefund, ...ref(), amount: 32, credits: 0, bonus: 0 });
	wallet = await request(user, 'users.read');
	assert.equal(wallet.entries.find((row: { id: string }) => row.id === remaining.id).conversion, null);
	assert.equal(Number(wallet.user.balance), 14);
	await sql`UPDATE octafuse_gateway.system_config SET value = 'CNY' WHERE key = 'BILLING_CURRENCY'`;
	await cash({ ...voiding, ...ref(), related_id: oldRefundId }, 409);
	await cash({ ...voiding, ...ref(), related_id: remaining.id });
	assert.equal(Number((await request(user, 'users.read')).user.balance), 14);
	await sql`UPDATE octafuse_gateway.system_config SET value = 'EUR' WHERE key = 'BILLING_CURRENCY'`;
	const adjustment = { ...ref(), kind: 'adjust', credits: 5, currency: 'USD', note: 'invalid current unit' };
	await supplier(adjustment, 400);
	await cash({ ...ref(), kind: 'cash_received', currency: 'USD', amount: 1 }, 400);
	assert.equal((await request(account, 'providers.read')).quote.unit, null);
	assert.equal((await request(user, 'users.read')).entries.find((row: { id: string }) => row.id === userPayment.id).conversion.unit, 'USD');
	await sql`UPDATE octafuse_gateway.system_config SET value = 'USD' WHERE key = 'BILLING_CURRENCY'`;
	assert.ok((await supplier(adjustment)).id);
	const report = await request('reconciliation', '*');
	assert.equal(report.entries.find((row: { id: string }) => row.id === purchase.id).ledger_source, 'supplier_ledger');
	assert.equal(report.entries.find((row: { id: string }) => row.id === remaining.id).snapshot_status, 'notRecorded');
	assert.equal(report.entries.find((row: { id: string }) => row.id === userPayment.id).ledger_source, 'user_ledger');
});
