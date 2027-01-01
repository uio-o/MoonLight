import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createAdminApp } from '@/lib/admin-app';
import { supplierModelsFixture } from './supplier-models-fixture';

const database = process.env.MOONLIGHT_TEST_DATABASE_URL;

test('supplier model catalogs stay scoped to the endpoint and calling key', { skip: !database }, async context => {
	const storage = await createPostgresStorageContext(database!);
	assert.equal(storage.client.driver, 'postgres');
	const sql = storage.client.raw;
	const fixture = await supplierModelsFixture();
	const { base, calls, keys, state } = fixture;
	const app = createAdminApp();
	const site = randomUUID();
	const account = randomUUID();
	const first = randomUUID();
	const second = randomUUID();
	const path = '/admin/moonlight/sites/' + site;
	const endpoints = {
		openai: { base: base + '/openai/v1' },
		anthropic: { base: base + '/anthropic', endpoints: { messages: base + '/compat/messages' } },
		gemini: { base: base + '/gemini/v1beta/models', auth: 'query-key' },
		dashscope: { base: base + '/dashscope' },
	};
	context.after(async () => {
		fixture.close();
		try {
			await sql`DELETE FROM octafuse_gateway.moonlight_supplier_accounts WHERE id = ${account}`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${site}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${site}`;
		} finally { await sql.end(); }
	});
	await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key, endpoints)
		VALUES (${site}, ${site}, ${keys[0]}, ${JSON.stringify(endpoints)})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind) VALUES (${account}, ${site}, 'Local', 'custom')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref, resource_kind)
		VALUES (${first}, ${account}, ${first}, 'Inherited', ${site}, 'legacy'), (${second}, ${account}, ${second}, 'Separate', NULL, 'api_key')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_resource_credentials (resource_id, api_key) VALUES (${second}, ${keys[1]})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${site}, ${site})`;

	async function request(suffix: string, body?: object, status = 200, canWrite = true) {
		const response = await app.request(path + suffix, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
			headers: { 'Content-Type': 'application/json' } }, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: {
				type: 'api_key', id: site, keyId: site, permissions: canWrite ? ['providers.read', 'providers.write'] : ['providers.read'],
			} });
		const json = await response.text();
		assert.ok(keys.every(key => !json.includes(key)));
		assert.equal(response.status, status, suffix);
		return JSON.parse(json).data;
	}
	const resource = async (id: string) => (await request('')).resources.find((item: { id: string }) => item.id === id);
	const discovery = (id: string) => '/resources/' + id + '/discovery';
	const probe = async (id: string, protocol?: string) => {
		const { version, endpoint_version } = await resource(id);
		const input = { version, endpoint_version, protocol, request_id: randomUUID() };
		const receipt = await request(discovery(id), input);
		const callCount = calls.length;
		assert.deepEqual(await request(discovery(id), input), receipt);
		assert.equal(calls.length, callCount);
		return (await resource(id)).key_discovery;
	};
	const initial = await resource(first);
	await request(discovery(first), { version: initial.version, request_id: randomUUID(), protocol: 'anthropic' }, 403, false);
	await request(discovery(first), { version: initial.version, endpoint_version: '0', request_id: randomUUID(), protocol: 'anthropic' }, 409);
	assert.equal(calls.length, 0);
	assert.deepEqual(initial.model_discovery.find((item: { protocol: string }) => item.protocol === 'dashscope'),
		{ protocol: 'dashscope', url: null, overrides: [] });
	assert.deepEqual(initial.model_discovery.find((item: { protocol: string }) => item.protocol === 'anthropic'),
		{ protocol: 'anthropic', url: base + '/anthropic/v1/models', overrides: ['messages'] });

	const olderConsole = await probe(first);
	assert.deepEqual(olderConsole.catalog.models, ['removed-model', 'shared-model']);
	const limited = await probe(second, 'openai');
	assert.deepEqual(limited.catalog.models, ['second-only', 'shared-model']);
	assert.deepEqual((await probe(second, 'anthropic')).catalogs.anthropic, { failure: 'access' });
	assert.deepEqual(calls.splice(0), [
		{ protocol: 'openai', key: 0, next: false }, { protocol: 'openai', key: 1, next: false }, { protocol: 'anthropic', key: 1, next: false },
	]);
	state.transient = 1;
	const anth = (await probe(first, 'anthropic')).catalogs.anthropic;
	assert.deepEqual(anth.models, ['anthropic-first', 'anthropic-second', 'shared-model']);
	assert.deepEqual(calls.splice(0), [false, true, true].map(next => ({ protocol: 'anthropic', key: 0, next })));
	state.repeated = true;
	assert.deepEqual((await probe(first, 'anthropic')).catalogs.anthropic, { ...anth, failure: 'drift' });
	state.repeated = false;
	state.transient = 2;
	assert.deepEqual((await probe(first, 'anthropic')).catalogs.anthropic, { ...anth, failure: 'network' });
	state.denied = true;
	assert.deepEqual((await probe(first, 'anthropic')).catalogs.anthropic, { ...anth, failure: 'access' });
	state.denied = false;
	assert.equal((await probe(first, 'anthropic')).catalogs.anthropic.failure, undefined);

	const gemini = (await probe(first, 'gemini')).catalogs.gemini;
	assert.deepEqual(gemini.models, ['gemini-first', 'gemini-second', 'shared-model']);
	assert.deepEqual(calls.splice(-2), [false, true].map(next => ({ protocol: 'gemini', key: 0, next })));
	state.changed = true;
	const changed = (await probe(first, 'openai')).catalog;
	assert.deepEqual(changed.difference, { added: ['added-model'], removed: ['removed-model'] });
	state.empty = true;
	assert.deepEqual((await probe(first, 'openai')).catalog.difference, { added: [], removed: ['added-model', 'shared-model'] });
	assert.deepEqual((await resource(second)).key_discovery.catalog, limited.catalog);

	const mapping = await request('/resources/' + first + '/mappings', { gateway_model_id: site, upstream_model_name: 'shared-model',
		upstream_protocol: 'anthropic', enabled: true }, 201);
	assert.deepEqual((await request('/resources/' + second + '/mappings')).mappings, []);
	assert.deepEqual((await request('')).groups, []);
	endpoints.gemini.auth = 'bearer';
	await sql`UPDATE octafuse_gateway.providers SET endpoints = ${JSON.stringify(endpoints)} WHERE id = ${site}`;
	state.bearer = true;
	assert.equal((await resource(first)).key_discovery, null);
	assert.deepEqual((await probe(first, 'gemini')).catalogs.gemini.models, gemini.models);
	assert.equal((await request('/resources/' + first + '/mappings')).mappings[0].id, mapping.id);
});
