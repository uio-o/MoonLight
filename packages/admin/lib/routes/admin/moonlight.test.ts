import assert from 'node:assert/strict';
import test from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createAdminApp } from '@/lib/admin-app';
import { getAdminAuthorizationDecision } from '@/lib/admin-permissions';
import type { AdminPermission } from '@/lib/admin-principal';

const databaseUrl = process.env.MOONLIGHT_TEST_DATABASE_URL;

test('MoonLight registers only the supported paths and methods', () => {
	for (const [method, path, permission] of [
		['GET', 'groups', 'routes.read'], ['POST', 'groups', 'routes.write'],
		['PUT', 'users/u/groups/g', 'users.write'], ['DELETE', 'users/u/groups/g', 'users.write'],
		['PATCH', 'keys/k/access', 'user_keys.write'],
	]) {
		assert.deepEqual(getAdminAuthorizationDecision(method, '/admin/moonlight/' + path), { kind: 'permission', permission });
	}
	assert.deepEqual(getAdminAuthorizationDecision('POST', '/admin/moonlight/keys/k/access'), { kind: 'deny' });
});

test('MoonLight admin entry: group defaults, grant, PATCH, revoke, regrant and passive detach', { skip: !databaseUrl }, async t => {
	const storage = await createPostgresStorageContext(databaseUrl!);
	const { client } = storage;
	assert.equal(client.driver, 'postgres');
	const sql = client.raw;
	const app = createAdminApp();
	const user = crypto.randomUUID();
	const key = crypto.randomUUID();
	const otherKey = crypto.randomUUID();
	const first = user + '-first';
	const second = user + '-second';
	const request = (method: string, path: string, permission: AdminPermission, body?: unknown) =>
		app.request('/admin/moonlight/' + path, {
			method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
		}, {
			STORAGE_CONTEXT: storage,
			ADMIN_IDENTITY: { type: 'api_key', id: 'admin_key:test', keyId: 'test', permissions: [permission] },
		});
	t.after(async () => {
		try {
			await sql`DELETE FROM octafuse_gateway.user_audit_logs WHERE user_id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE name IN (${first}, ${second})`;
		} finally {
			await sql.end();
		}
	});
	await sql`INSERT INTO octafuse_gateway.users (id, email) VALUES (${user}, ${user + '@example.test'})`;
	await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id) VALUES
		(${key}, ${crypto.randomUUID()}, ${user}), (${otherKey}, ${crypto.randomUUID()}, ${user})`;
	assert.equal((await request('POST', 'groups', 'routes.read', { name: first })).status, 403);
	assert.equal((await request('GET', 'groups', 'users.write')).status, 403);
	for (const body of [null, [], { name: first, enabled: 1 }, { name: first, selection_strategy: null }, { name: first, routes: [] }]) {
		assert.equal((await request('POST', 'groups', 'routes.write', body)).status, 400);
	}
	async function create(name: string) {
		const result = await request('POST', 'groups', 'routes.write', { name });
		assert.equal(result.status, 201);
		const { data } = await result.json() as { data: Record<string, unknown> };
		assert.equal(data.allow_protocol_conversion, true);
		assert.equal(data.prefer_request_protocol, true);
		assert.equal(data.break_even_enabled, false);
		assert.equal(data.billing_mode, 'model_price');
		assert.equal(Number(data.billing_multiplier), 1);
		assert.equal(data.sticky_idle_ttl_seconds, 3600);
		return data.id as string;
	}
	const a = await create(first);
	const b = await create(second);
	assert.equal((await request('POST', 'groups', 'routes.write', { name: first })).status, 409);
	const list = await (await request('GET', 'groups', 'routes.read')).json() as { data: { id: string }[] };
	assert.ok(list.data.some((g: { id: string }) => g.id === a));
	const grant = (id: string) => `users/${user}/groups/${id}`;
	const patch = (body: unknown, id = key) => request('PATCH', `keys/${id}/access`, 'user_keys.write', body);
	assert.equal((await patch({ group_id: a })).status, 404);
	assert.equal((await request('PUT', grant(a), 'user_keys.write')).status, 403);
	assert.equal((await request('PUT', grant(a), 'users.write')).status, 201);
	assert.equal((await request('PUT', grant(b), 'users.write')).status, 201);
	assert.equal((await request('PATCH', `keys/${key}/access`, 'users.write', { group_id: a })).status, 403);
	for (const body of [null, [], {}, { group_id: null }, { group_id: ' ' }, { group_id: a, mode: null },
		{ group_id: a, mode: 'allowlist' }, { group_id: a, mode: 'allowlist', model_ids: [] },
		{ group_id: a, mode: 'denylist', model_ids: [' '] }, { group_id: a, model_id: 'unknown' }]) {
		assert.equal((await patch(body)).status, 400);
	}
	assert.equal((await patch({ group_id: a, mode: 'allowlist', model_ids: ['vendor:model'] })).status, 200);
	type AccessResponse = { data: { moonlight_model_access_mode: string; moonlight_model_ids: string[] } };
	const moved = await (await patch({ group_id: b })).json() as AccessResponse;
	assert.equal(moved.data.moonlight_model_access_mode, 'allowlist');
	assert.deepEqual(moved.data.moonlight_model_ids, ['vendor:model']);
	assert.equal((await patch({ group_id: b, mode: 'all' })).status, 200);
	const restored = await (await patch({ group_id: b, mode: 'allowlist' })).json() as AccessResponse;
	assert.deepEqual(restored.data.moonlight_model_ids, ['vendor:model']);
	assert.equal((await patch({ group_id: a, mode: 'denylist', model_ids: [] }, otherKey)).status, 200);
	assert.equal((await request('DELETE', grant(b), 'user_keys.write')).status, 403);
	const revoked = await (await request('DELETE', grant(b), 'users.write')).json() as { data: { detached_keys: number } };
	assert.equal(revoked.data.detached_keys, 1);
	assert.equal((await request('PUT', grant(b), 'users.write')).status, 201);
	async function binding(id: string) {
		const [row] = await sql`SELECT moonlight_enabled, moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${id}`;
		assert.equal(row.moonlight_enabled, true);
		return row.moonlight_group_id;
	}
	assert.equal(await binding(key), null);
	assert.equal(await binding(otherKey), a);
	// Either lock order is valid. Re-granting after both operations must never resurrect access.
	const [raced, revoke] = await Promise.all([patch({ group_id: b }), request('DELETE', grant(b), 'users.write')]);
	assert.ok([200, 404].includes(raced.status));
	assert.equal(revoke.status, 200);
	assert.equal((await request('PUT', grant(b), 'users.write')).status, 201);
	assert.equal(await binding(key), null);
	assert.equal((await patch({ group_id: b })).status, 200);
	assert.equal(await binding(key), b);
	await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${b}`;
	const replacement = await create(second);
	assert.equal((await request('PUT', grant(replacement), 'users.write')).status, 201);
	assert.equal(await binding(key), null);
});
