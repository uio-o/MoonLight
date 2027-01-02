import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createAdminApp } from '@/lib/admin-app';
import { discoverResource } from '@/lib/services/admin/key-discovery';
import { mutateSupplier, readSupplier } from '@/lib/services/admin/supplier-service';
import { syncDiscovery, updateDiscovery } from '@/lib/services/admin/discovery-service';
import { discoveryGroups } from '@/lib/services/admin/discovery-groups';
import { newApiFixture } from './new-api-fixture';
import { sub2ApiFixture } from './sub2api-fixture';

const db = process.env.MOONLIGHT_TEST_DATABASE_URL;
process.env.MOONLIGHT_DISCOVERY_SECRET = crypto.randomUUID();
for (const kind of ['new_api', 'sub2api']) {
	test('M8.3 key and personal access: ' + kind, { skip: !db }, async context => {
		const storage = await createPostgresStorageContext(db!);
		assert.equal(storage.client.driver, 'postgres');
		const sql = storage.client.raw;
		const fixture = await (kind === 'new_api' ? newApiFixture() : sub2ApiFixture());
		const { base, state, calls, tokens } = fixture;
		const app = createAdminApp();
		const site = randomUUID();
		const actor = 'admin_key:' + site;
		const url = '/admin/moonlight/sites/' + site;
		const secrets = [...tokens, fixture.discarded];
		context.after(async () => {
			fixture.close();
			try {
				await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
				await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${site}`;
				await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${actor}`;
			} finally { await sql.end(); }
		});
		async function request(path: string, body?: object, status = 200) {
			const response = await app.request(path, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
				headers: { 'Content-Type': 'application/json' } }, { STORAGE_CONTEXT: storage,
				ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['providers.read', 'providers.write'] } });
			const text = await response.text();
			for (const secret of secrets) assert.ok(!text.includes(secret));
			assert.equal(response.status, status, path + ' ' + text.slice(0, 120));
			return JSON.parse(text).data;
		}
		await request('/admin/providers', { id: site, name: site, kind: '__custom__', resource_only: true,
			endpoints: { openai: { base: base + '/v1' } } });
		const account = await request(url + '/accounts', { name: kind, account_kind: kind }, 201);
		const path = url + '/accounts/' + account.id + '/discovery';
		const models = [{ name: 'manual', protocol: 'openai' }];
		const group = await request(url + '/groups', { supplier_account_id: account.id, name: 'manual', manual_ratio: '0', manual_models: models }, 201);
		const key = await request(url + '/resources', { supplier_account_id: account.id, upstream_group_id: group.id,
			name: 'alias', resource_kind: 'api_key', api_key: tokens[0] }, 201);
		const fields = { supplier_account_id: account.id, name: 'direct', resource_kind: 'authorized_account' };
		await request(url + '/resources', fields, 400);
		await request(url + '/resources', { ...fields, api_key: ' ' }, 400);
		const direct = await request(url + '/resources', { ...fields, api_key: tokens[1] }, 201);
		const resource = async (id: string) => (await request(url)).resources.find((item: { id: string }) => item.id === id);
		const independent = await resource(direct.id);
		assert.equal(independent.resource_kind, 'authorized_account');
		assert.ok(independent.fingerprint);
		const probe = url + '/resources/' + key.id + '/discovery';
		const attempt = { request_id: randomUUID(), version: key.version };
		const [receipt, duplicate] = await Promise.all([request(probe, attempt), request(probe, attempt)]);
		assert.deepEqual(duplicate, receipt);
		assert.deepEqual(await request(probe, attempt), receipt);
		assert.deepEqual([...calls].sort(), ['GET /panel/v1/models', kind === 'new_api' ? 'GET /panel/api/usage/token/' : 'GET /panel/v1/usage'].sort());
		const local = await request(url);
		const localKey = local.resources.find((item: { id: string }) => item.id === key.id);
		assert.deepEqual(local.groups[0].manual_models, models);
		assert.equal(Number(local.groups[0].manual_ratio), 0);
		assert.equal(localKey.key_discovery.allowance.remaining, 0);
		assert.equal(localKey.key_discovery.allowance.unit, kind === 'new_api' ? 'quota' : 'USD');
		assert.deepEqual(localKey.key_discovery.catalog.models, ['visible']);
		async function usage(fault: string) {
			state.fault = fault;
			await request(probe, { request_id: randomUUID(), version: (await resource(key.id)).version });
			return (await resource(key.id)).key_discovery.allowance;
		}
		if (kind === 'sub2api') {
			const unknown = await usage('unrestricted');
			assert.deepEqual(unknown, { at: unknown.at, source: '/v1/usage · mode', sourceKind: 'unknown' });
			const wallet = await usage('wallet');
			assert.deepEqual(wallet, { at: wallet.at, source: '/v1/usage · balance', sourceKind: 'balance', remaining: 15, unit: 'USD',
				subject: { type: 'key', value: localKey.fingerprint, ownerVerified: false } });
			const plan = await usage('plan');
			assert.deepEqual(plan, { at: plan.at, source: '/v1/usage · subscription · remaining', sourceKind: 'plan', remaining: 0,
				unit: 'USD', name: 'Basic', expires: '2027-02-01T00:00:00Z' });
		} else assert.equal((await usage('unlimited')).unlimited, true);
		const allowance = await usage('');
		assert.ok(allowance.at && allowance.source && allowance.sourceKind === 'key');
		assert.equal((await request(path)).summary, null);
		assert.equal((await request(url + '/discovery-groups')).unused, 1);
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models(id, name) VALUES (${site}, ${site})`;
		const mappings = url + '/resources/' + key.id + '/mappings';
		await request(mappings, { gateway_model_id: site, upstream_model_name: 'manual', upstream_protocol: 'openai', enabled: true }, 201);
		await request(url + '/resources/' + direct.id + '/mappings', { gateway_model_id: site, upstream_model_name: 'manual', upstream_protocol: 'openai', enabled: true }, 201);
		assert.deepEqual(await usage('unsupported'), { ...allowance, failure: 'unsupported' });
		const previous = (await resource(key.id)).key_discovery;
		assert.equal(previous.catalog.failure, 'unsupported');
		assert.deepEqual(previous.catalog.models, ['visible']);
		if (kind === 'new_api') assert.equal(previous.allowance.remaining, 0);
		state.fault = kind === 'new_api' ? 'requireId' : '';
		const authorization = 'rotation' in fixture ? { refresh_token: fixture.rotation.refresh } : { user_id: '1', compat_user_id: '1' };
		if ('rotation' in fixture) secrets.push(fixture.rotation.refresh);
		await request(path, { request_id: randomUUID(), version: account.version, base_url: base, management_token: tokens[0], ...authorization });
		if (kind === 'new_api') {
			const current = await request(path);
			await request(path, { request_id: randomUUID(), version: current.version });
			assert.equal((await request(path)).subject, current.subject);
		}
		if ('rotation' in fixture) {
			state.fault = 'expired';
			const current = await request(path);
			assert.equal(current.summary.plans[0].periods[0].remaining, 0);
			const sync = { request_id: randomUUID(), version: current.version };
			const responses = await Promise.all([1, 2].map(() => app.request(path, {
				method: 'POST', body: JSON.stringify(sync), headers: { 'Content-Type': 'application/json' },
			}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: actor, keyId: site, permissions: ['providers.write'] } })));
			assert.ok(responses.some(response => response.status === 200));
			assert.ok(responses.every(response => [200, 409].includes(response.status)));
			await request(path, sync);
			assert.equal(fixture.rotation.count, 1);
			secrets.push(tokens[0], fixture.rotation.refresh);
		}
		const [stored] = await sql`SELECT management_token FROM octafuse_gateway.moonlight_discovery_accounts WHERE account_id = ${account.id}`;
		assert.ok(stored.management_token.startsWith('moonlight:v1:'));
		for (const secret of secrets) assert.ok(!stored.management_token.includes(secret));
		const good = await request(path);
		assert.equal(good.subject, '1');
		const faults = { unsupported: 'unsupported', access: 'access', timeout: 'timeout',
			...(kind === 'sub2api' ? { summaryMissing: 'invalid', summaryFailure: 'network', summaryPartial: 'invalid',
				missingLimit: 'invalid', missingPlan: 'invalid', missingExpiry: 'invalid' } : {}) };
		for (const [fault, code] of Object.entries(faults)) {
			state.fault = fault;
			const body = { request_id: randomUUID(), version: (await request(path)).version };
			const result = await request(path, body, 422);
			assert.equal(result.failure.code, code);
			const after = await request(path);
			assert.equal(after.snapshot_id, good.snapshot_id);
			assert.equal(after.last_discovered_at, good.last_discovered_at);
			assert.deepEqual(after.items, good.items);
			assert.deepEqual(after.summary, good.summary);
			assert.equal((await resource(key.id)).name, 'alias');
			assert.equal((await request(mappings)).mappings[0].upstream_model_name, 'manual');
		}
		state.fault = '';
		await sql`UPDATE octafuse_gateway.moonlight_discovery_accounts SET management_token = ${tokens[0]} WHERE account_id = ${account.id}`;
		await request(path, { request_id: randomUUID(), version: (await request(path)).version });
		const [upgraded] = await sql`SELECT management_token FROM octafuse_gateway.moonlight_discovery_accounts WHERE account_id = ${account.id}`;
		assert.ok(upgraded.management_token.startsWith('moonlight:v1:'));
		process.env.MOONLIGHT_DISCOVERY_SECRET = randomUUID();
		const expired = await request(path, { request_id: randomUUID(), version: (await request(path)).version }, 422);
		assert.equal(expired.failure.code, 'access');
		await request(path, { request_id: randomUUID(), version: (await request(path)).version, base_url: base, management_token: tokens[0] });
		const logs = await sql`SELECT * FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${actor}`;
		for (const secret of secrets) assert.ok(!JSON.stringify(logs).includes(secret));
	});
}

test('standalone keys share one account and take the synchronized group only on explicit binding', { skip: !db }, async context => {
	const { client } = await createPostgresStorageContext(db!);
	assert.equal(client.driver, 'postgres');
	const sql = client.raw;
	const fixture = await sub2ApiFixture();
	const site = randomUUID();
	context.after(async () => {
		fixture.close();
		try {
			await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${site}`;
		} finally { await sql.end(); }
	});
	await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key) VALUES (${site}, ${site}, '')`;
	const fields = { first_account: 'Local', resource_kind: 'api_key', name: 'A', api_key: randomUUID(), request_id: randomUUID() };
	const create = (body: object) => mutateSupplier(client, site, site, 'resources', 'POST', undefined, body);
	const [first, retry] = await Promise.all([create(fields), create(fields)]);
	assert.equal(first.id, retry.id);
	await assert.rejects(create({ ...fields, request_id: randomUUID() }), { status: 409 });
	const initial = await readSupplier(client, site);
	assert.equal(initial.accounts.length, 1);
	assert.equal(initial.groups.length, 0);
	const account = initial.accounts[0].id;
	const next = { supplier_account_id: account, resource_kind: 'api_key', name: 'B', api_key: fields.api_key };
	await assert.rejects(create(next), { status: 409, code: 'SUPPLIER_DUPLICATE_CREDENTIAL' });
	const second = await create({ ...next, api_key: randomUUID() });
	const owner = await mutateSupplier(client, site, site, 'accounts', 'PATCH', account, { account_kind: 'sub2api' });
	const target = { site, account, actor: site };
	await syncDiscovery(client, target, { request_id: randomUUID(), version: owner.version, base_url: fixture.base, management_token: fixture.tokens[0] });
	const keys = await sql`SELECT id, xmin::text AS version FROM octafuse_gateway.moonlight_discovery_items
		WHERE account_id = ${account} AND kind = 'key' AND group_key = '1' ORDER BY external_id`;
	for (const [i, resource] of [first, second].entries()) {
		await updateDiscovery(client, target, keys[i].id, { request_id: randomUUID(), version: keys[i].version, resource_id: (resource as { id: string }).id });
	}
	const linked = await readSupplier(client, site);
	assert.equal(linked.groups.length, 1);
	assert.equal(linked.groups[0].name, 'Team 01');
	assert.equal(linked.groups[0].upstream_ratio, '0');
	assert.equal(linked.groups[0].manual_ratio, null);
	assert.deepEqual(linked.resources.map(r => (r as unknown as { id: string }).id).sort(), [(first as { id: string }).id, (second as { id: string }).id].sort());
	assert.ok(linked.resources.every(r => (r as unknown as { upstream_group_id: string }).upstream_group_id === linked.groups[0].id));
});

test('M8.3 concurrent group creation and key binding share one remote group', { skip: !db }, async context => {
	const storage = await createPostgresStorageContext(db!);
	assert.equal(storage.client.driver, 'postgres');
	const client = storage.client;
	const sql = client.raw;
	const fixture = await sub2ApiFixture();
	const site = randomUUID();
	context.after(async () => {
		fixture.close();
		try {
			await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${site}`;
		} finally { await sql.end(); }
	});
	await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key) VALUES (${site}, ${site}, ${randomUUID()})`;
	const account = await mutateSupplier(client, site, site, 'accounts', 'POST', undefined, { name: 'Demo', account_kind: 'sub2api' });
	const target = { site, account: account.id, actor: site };
	await syncDiscovery(client, target, { request_id: randomUUID(), version: account.version,
		base_url: fixture.base, management_token: fixture.tokens[0] });
	const fields = { supplier_account_id: account.id };
	const local = await mutateSupplier(client, site, site, 'groups', 'POST', undefined, { ...fields, name: 'Alias' });
	const resource = await mutateSupplier(client, site, site, 'resources', 'POST', undefined, { ...fields,
		resource_kind: 'api_key', upstream_group_id: local.id, api_key: randomUUID(), name: 'Key alias' });
	const [remote, key] = await sql`SELECT id, xmin::text AS version FROM octafuse_gateway.moonlight_discovery_items
		WHERE account_id = ${account.id} AND external_id = '1' AND kind IN ('group','key') ORDER BY kind::text`;
	const bind = () => updateDiscovery(client, target, key.id, { request_id: randomUUID(), version: key.version, resource_id: resource.id });
	const create = () => mutateSupplier(client, site, site, 'groups', 'POST', undefined,
		{ ...fields, name: 'Concurrent', discovery_group_id: remote.id });
	// Hold the remote group until binding queues on it, then race the competing create.
	const locked = Promise.withResolvers<number>();
	const release = Promise.withResolvers<void>();
	const blocker = sql.begin(async tx => {
		const [row] = await tx`SELECT pg_backend_pid() AS pid FROM octafuse_gateway.moonlight_discovery_items
			WHERE id = ${remote.id} FOR UPDATE`;
		locked.resolve(row.pid);
		await release.promise;
	});
	const pid = await locked.promise;
	let finished = false;
	const binding = bind().finally(() => { finished = true; });
	let queued = false;
	try {
		for (let i = 0; !finished && i < 100; i++) {
			const waiting = await sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`;
			if (waiting.length) { queued = true; break; }
			await new Promise(resolve => setTimeout(resolve, 10));
		}
	} finally { release.resolve(); }
	const outcomes = await Promise.allSettled([binding, create()]);
	await blocker;
	assert.ok(queued, 'key binding must lock the remote group');
	const failures = outcomes.filter(entry => entry.status === 'rejected');
	assert.equal(failures.length, 1);
	assert.equal(failures[0].reason.status, 409);
	const list = await discoveryGroups(client, site, { view: 'all', q: 'Team 01' }, true);
	assert.equal(list.total, 1);
	assert.equal(list.unused, 1);
	const supplier = await readSupplier(client, site);
	assert.equal(supplier.groups.filter(group => group.discovery_group_id === remote.id).length, 1);
	assert.ok(supplier.groups.some(group => group.id === local.id && group.name === 'Alias'));
	assert.partialDeepStrictEqual(supplier.resources[0], { name: 'Key alias', upstream_group_id: local.id });
	assert.ok(Array.isArray(list.items));
	if (outcomes[0].status === 'fulfilled') {
		assert.equal(list.items[0].resource_id, resource.id);
		assert.equal(list.items[0].references[0].resource, 'Key alias');
	}

	const [second] = await sql`SELECT id FROM octafuse_gateway.moonlight_discovery_items
		WHERE account_id = ${account.id} AND kind = 'group' AND external_id = '2'`;
	const link = { ...fields, name: 'Second group alias', discovery_group_id: second.id };
	const explicit = await mutateSupplier(client, site, site, 'groups', 'POST', undefined, link);
	await assert.rejects(mutateSupplier(client, site, site, 'groups', 'POST', undefined, link), { status: 409 });
	await syncDiscovery(client, target, { request_id: randomUUID(),
		version: (await readSupplier(client, site)).accounts[0].version });
	assert.partialDeepStrictEqual((await readSupplier(client, site)).groups.find(group => group.id === explicit.id),
		{ discovery_group_id: second.id, name: link.name });
	await mutateSupplier(client, site, site, 'groups', 'DELETE', explicit.id, { version: explicit.version });
	const [unlinked] = await sql`SELECT account_id, local_group_id FROM octafuse_gateway.moonlight_discovery_items WHERE id = ${second.id}`;
	assert.equal(unlinked.account_id, account.id);
	assert.equal(unlinked.local_group_id, null);
});

for (const scenario of ['key', 'endpoint', 'in-flight', 'in-flight endpoint version', 'same source']) {
	test('M8.3 inherited discovery: ' + scenario, { skip: !db, timeout: 30000 }, async context => {
		const applicationName = 'supplier-probe-' + scenario;
		const storage = await createPostgresStorageContext(db!, { connection: { application_name: applicationName } });
		assert.equal(storage.client.driver, 'postgres');
		const client = storage.client;
		const sql = client.raw;
		const fixture = await newApiFixture();
		const site = randomUUID();
		const provider = randomUUID();
		const resource = randomUUID();
		const endpoints = (base: string) => JSON.stringify({ openai: { base: base + '/v1' } });
		context.after(async () => {
			fixture.close();
			try {
				await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
				await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${provider}`;
				await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${site}`;
			} finally { await sql.end(); }
		});
		await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key, endpoints)
			VALUES (${site}, ${site}, ${randomUUID()}, NULL),
			(${provider}, ${provider}, ${fixture.tokens[0]}, ${endpoints(fixture.base)})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind)
			VALUES (${site}, ${site}, 'test', 'new_api')`;
		await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref)
			VALUES (${resource}, ${site}, ${resource}, 'legacy', ${provider})`;
		const read = async () => (await readSupplier(client, site)).resources[0];
		const probe = (version: string) => discoverResource(client, site, resource, site, { version, request_id: randomUUID() });
		const original = { version: (await read()).version, request_id: randomUUID() };
		const replay = () => discoverResource(client, site, resource, site, original);
		const receipt = await replay();
		assert.deepEqual(await replay(), receipt);
		const before = await read();
		assert.equal(before.key_discovery.allowance.remaining, 0);
		assert.deepEqual(before.key_discovery.catalog.models, ['visible']);
		const changeKey = () => sql`UPDATE octafuse_gateway.providers SET api_key = ${fixture.tokens[1]} WHERE id = ${provider}`;
		if (scenario.startsWith('in-flight')) {
			const hold = Promise.withResolvers<void>();
			fixture.state.hold = hold.promise;
			const [endpoint] = await sql`SELECT xmin::text AS version FROM octafuse_gateway.providers WHERE id = ${provider}`;
			const running = discoverResource(client, site, resource, site, {
				version: before.version, endpoint_version: endpoint.version, request_id: randomUUID(),
			});
			try {
				await fixture.waiting;
				const [activity] = await sql`SELECT count(*)::int AS open_transactions FROM pg_stat_activity
					WHERE application_name = ${applicationName} AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`;
				assert.equal(activity.open_transactions, 0);
				if (scenario === 'in-flight') await changeKey();
				else await sql`UPDATE octafuse_gateway.providers SET note = 'edited during probe' WHERE id = ${provider}`;
			} finally { hold.resolve(); }
			await assert.rejects(running, /Reload resource/);
			const after = await read();
			assert.equal(after.version, before.version);
			assert.deepEqual(after.key_discovery, scenario === 'in-flight' ? null : before.key_discovery);
			return;
		}
		if (scenario === 'key') await changeKey();
		if (scenario === 'endpoint') {
			await sql`UPDATE octafuse_gateway.providers SET endpoints = ${endpoints(fixture.base + '/other')} WHERE id = ${provider}`;
		}
		if (scenario !== 'same source') {
			assert.ok((await read()).key_discovery === null);
			await assert.rejects(replay(), { status: 409 });
			assert.equal(fixture.calls.length, 2);
		}
		fixture.state.fault = 'keyTimeout';
		await probe(before.version);
		const snapshot = (await read()).key_discovery;
		assert.equal(snapshot.catalog.failure, 'timeout');
		assert.equal(snapshot.allowance.failure, 'timeout');
		assert.ok(!('sourceId' in snapshot));
		if (scenario === 'same source') {
			assert.deepEqual(snapshot.catalog, { ...before.key_discovery.catalog, failure: 'timeout' });
			assert.deepEqual(snapshot.allowance, { ...before.key_discovery.allowance, failure: 'timeout' });
		} else {
			assert.deepEqual(snapshot.catalog, { failure: 'timeout' });
			assert.deepEqual(snapshot.allowance, { failure: 'timeout' });
			fixture.state.fault = '';
			await probe((await read()).version);
			const fresh = (await read()).key_discovery;
			assert.equal(fresh.allowance.remaining, scenario === 'key' ? 9 : 17);
			assert.deepEqual(fresh.catalog.models, [scenario === 'key' ? 'visible' : 'other']);
			await assert.rejects(replay(), { status: 409 });
		}
	});
}

for (const scenario of ['other subject', 'inventory timeout', 'profile timeout', 'temporary401', 'temporary503', 'offline', 'revoked', 'refresh denied',
	'explicit profile timeout', 'explicit inventory timeout', 'explicit 503']) {
	test('M8.3 Sub2API refresh: ' + scenario, { skip: !db }, async context => {
		const storage = await createPostgresStorageContext(db!);
		assert.equal(storage.client.driver, 'postgres');
		const client = storage.client;
		const sql = client.raw;
		const fixture = await sub2ApiFixture();
		const explicit = scenario.startsWith('explicit');
		const candidate = scenario === 'explicit inventory timeout' ? await sub2ApiFixture() : fixture;
		if (candidate !== fixture) context.after(() => candidate.close());
		const { base, tokens, state, rotation } = candidate;
		const site = randomUUID();
		const target = { site, account: site, actor: site };
		context.after(async () => {
			fixture.close();
			try {
				await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
				await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${site}`;
			} finally { await sql.end(); }
		});
		await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key) VALUES (${site}, ${site}, ${randomUUID()})`;
		const [account] = await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind)
			VALUES (${site}, ${site}, 'test', 'sub2api') RETURNING xmin::text AS version`;
		const sync = (body: object) => syncDiscovery(client, target, body);
		const read = async () => (await sql`SELECT subject, snapshot_id, management_base, management_token, pending_rotation, summary
			FROM octafuse_gateway.moonlight_discovery_accounts WHERE account_id = ${site}`)[0];
		const initial = await sync({ request_id: randomUUID(), version: account.version, base_url: fixture.base,
			management_token: fixture.tokens[0], refresh_token: explicit ? undefined : rotation.refresh });
		const before = await read();
		state.fault = scenario === 'refresh denied' ? 'access' : 'expired';
		if (['temporary401', 'temporary503', 'offline', 'revoked'].includes(scenario)) rotation.after = scenario;
		if (scenario === 'other subject') rotation.subject = 2;
		if (scenario.endsWith('inventory timeout')) rotation.after = 'inventoryTimeout';
		if (scenario.endsWith('profile timeout')) rotation.after = 'timeout';
		if (scenario === 'explicit 503') rotation.after = 'temporary503';
		const attempt = { request_id: randomUUID(), version: initial.version,
			...(explicit ? { base_url: base, replace_base: true, management_token: tokens[0], refresh_token: rotation.refresh } : {}) };
		const failed = await sync(attempt);
		const after = await read();
		assert.equal(after.subject, '1');
		assert.equal(after.management_base, fixture.base);
		assert.equal(after.snapshot_id, before.snapshot_id);
		assert.deepEqual(after.summary, before.summary);
		assert.ok(after.management_token === before.management_token, 'active credential changed before validation');
		const reauthorize = ['other subject', 'revoked', 'refresh denied'].includes(scenario);
		if (reauthorize) {
			assert.ok(after.pending_rotation === null);
		} else {
			assert.ok(after.pending_rotation?.startsWith('moonlight:v1:'));
			assert.ok(!after.pending_rotation.includes(base));
			assert.ok(!after.pending_rotation.includes(tokens[0]) && !after.pending_rotation.includes(rotation.refresh));
		}
		const expected = scenario.endsWith('timeout') ? 'timeout' : ['offline', 'temporary503', 'explicit 503'].includes(scenario) ? 'network' : 'access';
		assert.equal(failed.failure.code, expected);
		assert.deepEqual(await sync(attempt), failed);
		assert.equal(rotation.count, 1);
		assert.ok((await read()).pending_rotation === after.pending_rotation);
		// Concurrent resumes of an expired staged override must only rotate once at the candidate site.
		const expiredOverride = candidate !== fixture;
		state.fault = expiredOverride ? 'expired' : '';
		rotation.after = '';
		const retry = { request_id: randomUUID(), version: failed.version,
			...(reauthorize ? { base_url: base, management_token: tokens[0], refresh_token: rotation.refresh } : {}) };
		const attempts = await Promise.allSettled([sync(retry), sync(retry)]);
		for (const result of attempts) {
			if (result.status === 'rejected') assert.equal(result.reason.status, 409);
			else assert.equal(result.value.failure, null);
		}
		assert.ok(attempts.some(result => result.status === 'fulfilled'));
		assert.equal((await sync(retry)).failure, null);
		assert.equal(rotation.count, expiredOverride ? 2 : 1);
		const final = await read();
		assert.equal(final.subject, '1');
		assert.ok(final.pending_rotation === null);
		assert.equal(final.management_base, base);
		if (explicit) {
			const resumed = await sync(retry);
			assert.equal((await sync({ version: resumed.version, request_id: randomUUID() })).failure, null);
			assert.equal(rotation.count, expiredOverride ? 2 : 1);
		}
		else if (!reauthorize) assert.ok(final.management_token === after.pending_rotation);
		else assert.ok(final.management_token !== before.management_token);
	});
}
