import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
			await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${id}`;
			await sql`DELETE FROM octafuse_gateway.models WHERE id = ${id}`;
		} finally { await sql.end(); }
	});
	async function request(path: string, permission: AdminPermission, body?: object, status = 200) {
		const response = await admin.request('/admin/moonlight/' + path, {
			method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
		}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id, keyId: id, permissions: [permission] } });
		const result = await response.json();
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
	assert.equal(saved.price_source.unit, 'million_tokens');
	assert.equal(saved.price_source.source_model_id, 'reference');
	assert.equal(JSON.parse(saved.pricing_profile).tiers[0].cache_write_price, 1.1);
	assert.equal((await sql`SELECT id FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id = ${id}`).length, 2);
});
