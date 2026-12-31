/** A16. Run on a dedicated loopback PostgreSQL instance with CREATEDB and pg_dump/pg_restore on PATH. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { host, listen, options, target, withServices } from './moonlight-services.js';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { runPostgresMigrations } from '../../packages/core/src/migrate/postgres-runner.js';

const cutoff = '0049_moonlight_group_route_editor.sql';

// Synthetic M5 history. No network requests or credentials from an existing instance.
async function seed(sql: postgres.Sql, upstream: string) {
	await sql.begin(async (tx) => {
		await tx`INSERT INTO users (id,email,budget_max,wallet_granted,wallet_spent)
			VALUES ('buyer','buyer@example.test',0,25,0.8), ('another-buyer','another@example.test',0,0,0)`;
		await tx`INSERT INTO moonlight_gateway_groups (id,name,model_routing_enabled,billing_multiplier)
			VALUES ('g','Recovery',true,0.8)`;
		await tx`INSERT INTO moonlight_user_group_authorizations (user_id,gateway_group_id) VALUES ('buyer','g')`;
		await tx`INSERT INTO api_keys (id,key,user_id,moonlight_enabled,moonlight_group_id,moonlight_model_access_mode,moonlight_model_ids)
			VALUES ('client',${randomUUID()},'buyer',true,'g','allowlist','["m"]')`;
		const endpoints = JSON.stringify({ openai: { base: upstream + '/v1' } });
		await tx`INSERT INTO providers (id,name,endpoints) VALUES ('site','Fixture',${endpoints})`;
		await tx`INSERT INTO moonlight_supplier_accounts (id,provider_id,name,account_kind) VALUES ('acct','site','Account','custom')`;
		await tx`INSERT INTO moonlight_upstream_groups (id,supplier_account_id,external_id,name) VALUES ('up','acct','up','Upstream')`;
		await tx`INSERT INTO moonlight_resources (id,supplier_account_id,upstream_group_id,external_id,name,resource_kind)
			VALUES ('r','acct','up','r','Resource','api_key')`;
		await tx`INSERT INTO moonlight_resource_credentials (resource_id,api_key) VALUES ('r',${randomUUID()})`;
		await tx`INSERT INTO moonlight_gateway_models (id,name,pricing_profile)
			VALUES ('m','m7-text','{"tiers":[{"upto":null,"input_price":0,"output_price":200000}]}')`;
		await tx`INSERT INTO moonlight_resource_model_mappings
			(id,resource_id,gateway_model_id,upstream_model_name,upstream_protocol,capabilities,upstream_pricing_profile)
			VALUES ('map','r','m','local-chat','openai','{"upstream_operation":"chat"}',
			'{"tiers":[{"upto":null,"input_price":0,"output_price":60000}]}')`;
		await tx`INSERT INTO moonlight_group_models (gateway_group_id,gateway_model_id) VALUES ('g','m')`;
		await tx`INSERT INTO moonlight_group_model_resources (gateway_group_id,gateway_model_id,resource_id,priority,position,weight)
			VALUES ('g','m','r',10,0,2)`;
		await tx`INSERT INTO api_key_request_logs (id,user_id,api_key_id,model_id,provider_id,provider_model_name,
			standard_cost,metered_cost,charged_cost,charged_wallet_cost,output_tokens)
			VALUES ('history','buyer','client','m','site','local-chat',1,0.30,0.80,0.80,5)`;
		await tx`INSERT INTO moonlight_settlements (request_id,user_id,api_key_id,gateway_group_id,upstream_cost,user_charge,currency,calculation_snapshot)
			VALUES ('history','buyer','client','g',0.30,0.80,'USD','{"status":"success","attempts":[{"resourceId":"r","cost":0.30}]}')`;
		await tx`INSERT INTO moonlight_cash_ledger (id,user_id,request_id,entry_kind,amount,currency,external_ref)
			VALUES ('cash','buyer','history','cash_received',25,'USD','old-receipt'),
			       ('legacy-collision','buyer',NULL,'cash_received',1,'USD','old-shared-reference')`;
	});
}

async function bookUsage(sql: postgres.Sql, id: string) {
	await sql.begin(async (tx) => {
		await tx`INSERT INTO api_key_request_logs (id,user_id,api_key_id,model_id,provider_id,provider_model_name,charged_cost,charged_wallet_cost)
			VALUES (${id},'buyer','client','m','site','local-chat',0.8,0.8)`;
		await tx`UPDATE users SET wallet_spent = wallet_spent + 0.8 WHERE id = 'buyer'`;
		await tx`INSERT INTO moonlight_settlements (request_id,user_id,api_key_id,gateway_group_id,upstream_cost,user_charge,currency,calculation_snapshot)
			VALUES (${id},'buyer','client','g',0.3,0.8,'USD',
			'{"status":"success","attempts":[{"supplierAccountId":"acct","resourceId":"r","cost":0.3}]}')`;
	});
}

// Compare canonical rows as text, preserving duplicates and PostgreSQL numeric/time precision.
// Project only the original columns across the additive migrations.
async function snapshot(sql: postgres.Sql, legacy = false) {
	const rows = await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'octafuse_gateway' ORDER BY tablename`;
	const tables = new Map<string, string[]>();
	for (const { tablename } of rows) {
		if (legacy && ['moonlight_supplier_wallets', 'moonlight_supplier_ledger', 'moonlight_wallet_references'].includes(tablename)) continue;
		const ignore: string[] = [];
		if (legacy && tablename === 'moonlight_gateway_models') ignore.push('price_source');
		if (legacy && tablename === 'moonlight_upstream_groups') ignore.push('manual_ratio', 'manual_models', 'ignored');
		if (legacy && tablename === 'moonlight_resources') ignore.push('key_discovery');
		if (legacy && tablename === 'moonlight_discovery_items') ignore.push('local_group_id');
		if (legacy && tablename === 'moonlight_discovery_accounts') ignore.push('management_base', 'pending_rotation', 'renewable');
		if (legacy && tablename === 'moonlight_cash_ledger')
			ignore.push('receipt', 'unit', 'credits', 'bonus', 'related_id', 'is_void', 'order_ref', 'conversion');
		const filter = legacy && tablename === 'schema_migrations' ? sql`WHERE version <= ${cutoff}` : sql``;
		const values = await sql`SELECT (to_jsonb(t) - ${sql.array(ignore)}::text[])::text AS value FROM ${sql(
			tablename
		)} t ${filter}`;
		tables.set(tablename, values.map((row) => row.value).sort());
	}
	if (!legacy) {
		const sequences = await sql`SELECT sequencename FROM pg_sequences WHERE schemaname = 'octafuse_gateway'`;
		for (const { sequencename } of sequences) {
			const [state] = await sql`SELECT last_value, is_called FROM ${sql(sequencename)}`;
			tables.set(sequencename, [JSON.stringify(state)]);
		}
	}
	return tables;
}

function compare(expected: Map<string, string[]>, actual: Map<string, string[]>, stage: string) {
	assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort());
	for (const [table, rows] of expected) {
		const next = actual.get(table)!;
		assert.ok(
			next.length === rows.length && rows.every((row, index) => row === next[index]),
			stage + ': ' + table
		);
	}
	console.log(stage, expected.size, 'relations matched');
}

async function reconcile(sql: postgres.Sql, calls: number) {
	const [row] = await sql`SELECT count(*)::int AS bills, sum(s.user_charge)::float AS charged
		FROM moonlight_settlements s JOIN api_key_request_logs l ON l.id=s.request_id AND l.charged_cost=s.user_charge
		JOIN api_keys k ON k.id=s.api_key_id AND k.user_id=s.user_id AND k.moonlight_group_id=s.gateway_group_id
		JOIN moonlight_user_group_authorizations a ON a.user_id=k.user_id AND a.gateway_group_id=k.moonlight_group_id
		JOIN moonlight_effective_group_model_resources e ON e.gateway_group_id=a.gateway_group_id AND e.gateway_model_id=l.model_id
		JOIN moonlight_resource_model_mappings m ON m.resource_id=e.resource_id AND m.gateway_model_id=e.gateway_model_id
		JOIN moonlight_resource_credentials c ON c.resource_id=m.resource_id
		WHERE m.upstream_model_name=l.provider_model_name AND k.moonlight_model_ids ? m.gateway_model_id`;
	assert.equal(row.bills, calls + 1);
	assert.equal(row.charged, ((calls + 1) * 8) / 10);
	const [receipt] = await sql`SELECT count(*)::int AS receipts FROM moonlight_cash_ledger c
		JOIN moonlight_settlements s ON s.request_id=c.request_id AND s.user_id=c.user_id
		WHERE c.external_ref='old-receipt' AND c.amount=25 AND c.currency='USD'
		AND c.credits=0 AND c.bonus=0 AND NOT c.is_void AND c.unit IS NULL AND c.receipt IS NULL AND c.conversion IS NULL`;
	assert.equal(receipt.receipts, 1);
	const [wallet] = await sql`SELECT balance::float, (basis->>'CNY')::float AS basis,
		(SELECT wallet_granted-wallet_spent FROM users WHERE id='buyer')::float AS remaining,
		(SELECT count(*) FROM moonlight_supplier_ledger WHERE kind='usage')::int AS usages
		FROM moonlight_supplier_wallets WHERE account_id='acct' AND unit='USD'`;
	assert.equal(wallet.balance, 100 - calls * 0.3);
	assert.equal(wallet.basis, 500 - calls * 1.5);
	assert.equal(wallet.remaining, 25 - row.charged);
	assert.equal(wallet.usages, calls);
	console.log('reconciled', row, wallet);
}

const calls: string[] = [];
let expectedCredential: string;
const upstream = createServer(async (request, response) => {
	let body = '';
	for await (const chunk of request) body += chunk;
	if (request.url !== '/v1/chat/completions' || request.headers.authorization !== 'Bearer ' + expectedCredential) {
		response.writeHead(403).end();
		return;
	}
	const { model } = JSON.parse(body);
	calls.push(model);
	response.setHeader('Content-Type', 'application/json');
	response.end(JSON.stringify({
		id: 'recovery', object: 'chat.completion', model,
		choices: [{ index: 0, message: { role: 'assistant', content: 'restored' }, finish_reason: 'stop' }],
		usage: { prompt_tokens: 1, completion_tokens: 5, total_tokens: 6 },
	}));
});

async function verifyLegacyReceiptReplay(admin: string, cookie: string, sql: postgres.Sql) {
	const receipt = { kind: 'cash_received', amount: 25, currency: 'USD', external_ref: 'old-receipt' };
	const post = (path: string, body: Record<string, unknown>) => fetch(admin + '/api/admin/moonlight/' + path + '/wallet', {
		method: 'POST', headers: { cookie, origin: admin, 'content-type': 'application/json' },
		body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
	});
	const beforeReplay = await snapshot(sql);
	for (const payload of [receipt, { ...receipt, credits: 0, bonus: 0, unit: null }]) {
		const replay = await post('users/buyer', payload);
		const result = await replay.json();
		assert.equal(replay.status, 200, JSON.stringify(result));
		assert.deepEqual(result.data, { id: 'cash', duplicate: true });
	}
	const conflicts = [
		post('users/buyer', { ...receipt, amount: 24 }),
		post('users/buyer', { ...receipt, currency: 'CNY' }),
		post('users/buyer', { ...receipt, kind: 'refund' }),
		post('users/buyer', { ...receipt, credits: 1 }),
		post('users/buyer', { ...receipt, bonus: 1 }),
		post('users/buyer', { ...receipt, unit: 'USD' }),
		post('users/buyer', { ...receipt, related_id: 'legacy-collision' }),
		post('users/buyer', { ...receipt, valid_until: '2027-01-01T00:00:00Z' }),
		post('users/another-buyer', receipt),
		post('accounts/acct', receipt),
		post('users/buyer', { ...receipt, amount: 1, external_ref: 'old-shared-reference' }),
	];
	for (const response of await Promise.all(conflicts)) {
		assert.equal(response.status, 409);
		assert.equal((await response.json()).code, 'WALLET_REFERENCE_CONFLICT');
	}
	const afterReplay = await snapshot(sql);
	for (const table of ['moonlight_cash_ledger', 'moonlight_supplier_ledger', 'moonlight_wallet_references', 'users', 'user_audit_logs']) {
		assert.deepEqual(afterReplay.get(table), beforeReplay.get(table), 'Replay changed ' + table);
	}
	console.log('Admin restored 0049 receipt replay: original ID twice, ' + conflicts.length + ' conflicts, rows unchanged');
}

async function verifyServices(url: string, sql: postgres.Sql) {
	const [client] = await sql`SELECT key FROM api_keys WHERE id='client'`;
	const [credential] = await sql`SELECT api_key FROM moonlight_resource_credentials WHERE resource_id='r'`;
	expectedCredential = credential.api_key;
	await withServices(url, async ({admin, proxy, cookie}) => {
		const routes = await fetch(admin + '/api/admin/moonlight/groups/g/routes', {
			headers: { cookie }, signal: AbortSignal.timeout(10000),
		});
		assert.equal(routes.status, 200, 'Admin route read');
		const { data } = await routes.json();
		assert.equal(data.models[0].gateway_model_id, 'm');
		assert.equal(data.models[0].targets[0].resource_id, 'r');
		console.log('Admin login and restored group route read: 200');
		await verifyLegacyReceiptReplay(admin, cookie, sql);
		const response = await fetch(proxy + '/v1/chat/completions', {
			method: 'POST', signal: AbortSignal.timeout(15000),
			headers: { 'content-type': 'application/json', authorization: 'Bearer ' + client.key },
			body: JSON.stringify({ model: 'm7-text', messages: [{ role: 'user', content: 'hello' }] }),
		});
		assert.equal(response.status, 200, 'Proxy restored key');
		assert.equal((await response.json()).choices[0].message.content, 'restored');
		assert.deepEqual(calls, ['local-chat']);
		const id = response.headers.get('x-octafuse-request-id');
		assert.ok(id);
		// The proxy can return the HTTP body before background accounting commits.
		for (let attempt = 0; attempt < 100; attempt++) {
			const [settled] = await sql`SELECT 1 FROM moonlight_settlements WHERE request_id = ${id}`;
			if (settled) break;
			await delay(50);
		}
		const usage = await sql`SELECT l.status FROM api_key_request_logs l
			JOIN moonlight_settlements s ON s.request_id=l.id
			JOIN moonlight_supplier_ledger w ON w.request_id=l.id
			WHERE l.id=${id} AND l.api_key_id='client' AND l.upstream_attempt_count=1
			AND s.user_charge=0.8 AND s.upstream_cost=0.3 AND w.account_id='acct'
			AND w.resource_id='r' AND w.kind='usage' AND w.quantity=-0.3`;
		assert.deepEqual([...usage], [{ status: 'success' }]);
		console.log('Proxy restored key: 200, one authenticated upstream call, log, settlement and usage matched');
	});
}

const root = postgres(target.href, options);
const prefix = 'm7_' + randomUUID().replaceAll('-', '');
const scratch = await mkdtemp(join(tmpdir(), 'moonlight-recovery-'));
const archive = join(scratch, 'sample.dump');
const created: string[] = [];
const clients: postgres.Sql[] = [];
async function create(name: string) {
	await root`CREATE DATABASE ${root(name)} TEMPLATE template0`;
	created.push(name);
	const url = new URL('/' + name, target).href;
	const sql = postgres(url, options);
	clients.push(sql);
	return { name, url, sql };
}

try {
	const source = await create(prefix);
	const restored = await create(prefix + '_restored');
	await runPostgresMigrations(source.url, cutoff);
	await seed(source.sql, 'http://' + host + ':' + await listen(upstream));
	const before = await snapshot(source.sql, true);
	assert.equal(before.get('schema_migrations')?.length, 49);
	await runPostgresMigrations(source.url, '0053_moonlight_account_access.sql');
	compare(before, await snapshot(source.sql, true), 'upgrade to 0053');
	await source.sql`INSERT INTO moonlight_supplier_wallets (account_id,unit) VALUES ('acct','USD')`;
	await source.sql`INSERT INTO moonlight_supplier_ledger (account_id,unit,kind,external_ref,quantity,paid,currency,actor_id)
		VALUES ('acct','USD','topup','purchase',100,500,'CNY','fixture')`;
	await source.sql`INSERT INTO moonlight_supplier_wallets (account_id,unit) VALUES ('acct','CNY')`;
	await source.sql`INSERT INTO moonlight_supplier_ledger (account_id,unit,kind,external_ref,quantity,paid,currency,actor_id)
		VALUES ('acct','CNY','opening','old-shared-reference',100,0,'CNY','fixture')`;
	await source.sql`INSERT INTO moonlight_supplier_ledger (account_id,unit,kind,external_ref,quantity,paid,currency,actor_id)
		VALUES ('acct','CNY','refund','legacy-refund',-5,-2,'CNY','fixture'),
		       ('acct','CNY','topup','legacy-costed-topup',10,10,'CNY','fixture')`;
	await runPostgresMigrations(source.url);
	compare(before, await snapshot(source.sql, true), 'upgrade to 0054');
	const [purchase] = await source.sql`SELECT quantity::float, paid::float, basis_after, conversion, related_id, valid_from, unknown_basis_after
		FROM moonlight_supplier_ledger WHERE external_ref = 'purchase'`;
	assert.deepEqual({ ...purchase }, { quantity: 100, paid: 500, basis_after: { CNY: 500 },
		conversion: null, related_id: null, valid_from: null, unknown_basis_after: false });
	const [legacy] = await source.sql`SELECT w.unknown_basis, l.unknown_basis_after, l.related_id, l.conversion
		FROM moonlight_supplier_wallets w JOIN moonlight_supplier_ledger l USING (account_id, unit)
		WHERE l.external_ref = 'legacy-refund'`;
	assert.deepEqual({ ...legacy }, { unknown_basis: true, unknown_basis_after: true, related_id: null, conversion: null });
	await source.sql`INSERT INTO moonlight_supplier_ledger (account_id,unit,kind,external_ref,quantity,paid,currency,actor_id)
		VALUES ('acct','CNY','topup','post-upgrade-topup',10,10,'CNY','fixture')`;
	assert.equal((await source.sql`SELECT unknown_basis FROM moonlight_supplier_wallets WHERE account_id='acct' AND unit='CNY'`)[0].unknown_basis, true);
	assert.equal((await source.sql`SELECT count(*)::int AS count FROM moonlight_wallet_references WHERE external_ref='old-shared-reference'`)[0].count, 1);
	await bookUsage(source.sql, 'current');
	await reconcile(source.sql, 1);
	const after = await snapshot(source.sql);
	assert.ok(after.has('moonlight_supplier_ledger'));
	assert.equal(after.get('schema_migrations')?.length, 54);
	await runPostgresMigrations(source.url);
	compare(after, await snapshot(source.sql), 'retry');

	const env = {
		PATH: process.env.PATH,
		LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
		PGHOST: target.hostname,
		PGPORT: target.port || '5432',
		PGUSER: decodeURIComponent(target.username),
		PGPASSWORD: decodeURIComponent(target.password),
	};
	execFileSync('pg_dump', ['--no-password', '-Fc', '-f', archive, source.name], { env });
	execFileSync(
		'pg_restore',
		['--no-password', '--single-transaction', '--exit-on-error', '-d', restored.name, archive],
		{ env }
	);
	compare(after, await snapshot(restored.sql), 'restore');
	await runPostgresMigrations(restored.url);
	compare(after, await snapshot(restored.sql), 'restored retry');
	await reconcile(restored.sql, 1);
	await verifyServices(restored.url, restored.sql);
	await reconcile(restored.sql, 2);
	compare(after, await snapshot(source.sql), 'source isolation');
} finally {
	upstream.close();
	await Promise.all(clients.map((sql) => sql.end()));
	try {
		for (const name of created) await root`DROP DATABASE ${root(name)}`;
	} finally {
		await root.end();
		await rm(scratch, { recursive: true, force: true });
	}
}
