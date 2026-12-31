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
		['GET', 'users/u/groups', 'users.read'],
		['GET', 'user-groups', 'users.write'],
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
	const defaultGroupConfigKey = ['MOONLIGHT', 'DEFAULT_GATEWAY_GROUP_ID'].join('_');
	const previousDefaultRows = await sql`SELECT value FROM octafuse_gateway.system_config WHERE key = ${defaultGroupConfigKey}`;
	const previousDefaultValue = previousDefaultRows[0]?.value;
	const app = createAdminApp();
	const user = crypto.randomUUID();
	const noGroupUser = crypto.randomUUID();
	const key = crypto.randomUUID();
	const otherKey = crypto.randomUUID();
	const keySecret = crypto.randomUUID();
	const otherKeySecret = crypto.randomUUID();
	const first = user + '-first';
	const second = user + '-second';
	let createdAdminUserId: string | null = null;
	const request = (method: string, path: string, permission: AdminPermission, body?: unknown) =>
		app.request('/admin/moonlight/' + path, {
			method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
		}, {
			STORAGE_CONTEXT: storage,
			ADMIN_IDENTITY: { type: 'api_key', id: 'admin_key:test', keyId: user, permissions: method === 'PATCH' && permission === 'user_keys.write' ? [permission, 'routes.write'] : [permission] },
		});
	const rootRequest = (method: string, path: string, permission: AdminPermission, body?: unknown) =>
		app.request('/admin/' + path, {
			method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
		}, {
			STORAGE_CONTEXT: storage,
			ADMIN_IDENTITY: { type: 'api_key', id: 'admin_key:test', keyId: 'test', permissions: [permission] },
		});
	t.after(async () => {
		try {
			await sql`DELETE FROM octafuse_gateway.admin_api_keys WHERE id=${user}`;
			if (previousDefaultValue === undefined) {
				await sql`DELETE FROM octafuse_gateway.system_config WHERE key = ${defaultGroupConfigKey}`;
			} else {
				await sql`INSERT INTO octafuse_gateway.system_config (key, value) VALUES (${defaultGroupConfigKey}, ${previousDefaultValue})
					ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
			}
			await sql`DELETE FROM octafuse_gateway.user_audit_logs WHERE user_id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.user_audit_logs WHERE user_id = ${noGroupUser}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${noGroupUser}`;
			if (createdAdminUserId) {
				await sql`DELETE FROM octafuse_gateway.user_audit_logs WHERE user_id = ${createdAdminUserId}`;
				await sql`DELETE FROM octafuse_gateway.users WHERE id = ${createdAdminUserId}`;
			}
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE name IN (${first}, ${second})`;
		} finally {
			await sql.end();
		}
	});
	await sql`INSERT INTO octafuse_gateway.users (id, email) VALUES (${user}, ${user + '@example.test'})`;
	await sql`INSERT INTO octafuse_gateway.users (id, email) VALUES (${noGroupUser}, ${noGroupUser + '@example.test'})`;
	await sql`INSERT INTO octafuse_gateway.admin_api_keys(id,name,secret_key,key_prefix,permissions_json) VALUES(${user},${user},${crypto.randomUUID()},'test','["routes.write","user_keys.write"]')`;
	await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled) VALUES
		(${key}, ${keySecret}, ${user}, true), (${otherKey}, ${otherKeySecret}, ${user}, true)`;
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
	const createdUserResponse = await rootRequest('POST', 'users', 'users.write', { email: user + '-created@example.test', moonlight_group_ids: [a, b] });
	assert.equal(createdUserResponse.status, 200);
	const createdUserBody = await createdUserResponse.json() as { data: { id: string } };
	createdAdminUserId = createdUserBody.data.id;
	const createdUserGrants = await sql`SELECT gateway_group_id FROM octafuse_gateway.moonlight_user_group_authorizations WHERE user_id = ${createdAdminUserId} ORDER BY gateway_group_id`;
	assert.deepEqual(createdUserGrants.map(row => row.gateway_group_id), [a, b].sort());
	const [beforeFailedProvisionAudit] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.user_audit_logs
		WHERE actor_id = 'admin_key:test' AND event_type = 'user_created' AND created_at > NOW() - INTERVAL '1 minute'`;
	const raceGroup = await create(user + '-deleted-during-provision');
	let groupDeleteStarted!: () => void;
	let finishGroupDelete!: () => void;
	const groupDeleteReady = new Promise<void>(resolve => { groupDeleteStarted = resolve; });
	const groupDeleteRelease = new Promise<void>(resolve => { finishGroupDelete = resolve; });
	const deletingGroup = sql.begin(async tx => {
		await tx`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${raceGroup}`;
		groupDeleteStarted();
		await groupDeleteRelease;
	});
	await groupDeleteReady;
	const failedProvisionPromise = rootRequest('POST', 'users', 'users.write', { email: user + '-race@example.test', moonlight_group_ids: [raceGroup] });
	await new Promise(resolve => setTimeout(resolve, 25));
	finishGroupDelete();
	await deletingGroup;
	const failedProvision = await failedProvisionPromise;
	assert.equal(failedProvision.status, 409);
	assert.equal((await sql`SELECT id FROM octafuse_gateway.users WHERE email = ${user + '-race@example.test'}`).length, 0);
	const [afterFailedProvisionAudit] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.user_audit_logs
		WHERE actor_id = 'admin_key:test' AND event_type = 'user_created' AND created_at > NOW() - INTERVAL '1 minute'`;
	assert.equal(afterFailedProvisionAudit.count, beforeFailedProvisionAudit.count);
	assert.equal((await request('POST', 'groups', 'routes.write', { name: first })).status, 409);
	const list = await (await request('GET', 'groups', 'routes.read')).json() as { data: { id: string }[] };
	assert.ok(list.data.some((g: { id: string }) => g.id === a));
	const grant = (id: string) => `users/${user}/groups/${id}`;
	const patch = (body: unknown, id = key) => request('PATCH', `keys/${id}/access`, 'user_keys.write', body);
	assert.equal((await patch({ group_id: a })).status, 404);
	assert.equal((await request('PUT', grant(a), 'user_keys.write')).status, 403);
	assert.equal((await request('PUT', grant(a), 'users.write')).status, 201);
	const noGroupIssue = await rootRequest('POST', 'keys', 'user_keys.write', { user_id: noGroupUser });
	assert.equal(noGroupIssue.status, 400);
	const noGroupExplicitIssue = await rootRequest('POST', 'keys', 'user_keys.write', { user_id: noGroupUser, group_id: a });
	assert.equal(noGroupExplicitIssue.status, 400);
	assert.equal((await request('PUT', `users/${noGroupUser}/groups/${a}`, 'users.write')).status, 201);
	const soleDefaultIssued = await rootRequest('POST', 'keys', 'user_keys.write', { user_id: noGroupUser, name: 'sole-authorized-group-key' });
	assert.equal(soleDefaultIssued.status, 200);
	const soleDefaultBody = await soleDefaultIssued.json() as { data: { key_id: string } };
	const [soleDefaultBinding] = await sql`SELECT moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${soleDefaultBody.data.key_id}`;
	assert.equal(soleDefaultBinding.moonlight_group_id, a);
	const soleGroupIssued = await rootRequest('POST', 'users/' + user + '/keys', 'user_keys.write', { group_id: a, name: 'sole-group-key' });
	assert.equal(soleGroupIssued.status, 200);
	const soleGroupBody = await soleGroupIssued.json() as { data: { key_id: string } };
	const [soleGroupBinding] = await sql`SELECT moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${soleGroupBody.data.key_id}`;
	assert.equal(soleGroupBinding.moonlight_group_id, a);
	assert.equal((await request('PUT', grant(b), 'users.write')).status, 201);
	const groupChoices = await (await request('GET', 'users/' + user + '/groups', 'users.read')).json() as { data: Array<{ id: string; authorized: boolean }> };
	assert.deepEqual(groupChoices.data.filter(row => row.authorized).map(row => row.id).sort(), [a, b].sort());
	const noDefaultMulti = await rootRequest('POST', 'users/' + user + '/keys', 'user_keys.write', { name: 'multi-group-requires-choice' });
	assert.equal(noDefaultMulti.status, 400);
	await sql`INSERT INTO octafuse_gateway.system_config (key, value) VALUES (${defaultGroupConfigKey}, ${a})
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
	const defaultIssued = await rootRequest('POST', 'users/' + user + '/keys', 'user_keys.write', { name: 'default-group-key' });
	assert.equal(defaultIssued.status, 200);
	const defaultIssuedBody = await defaultIssued.json() as { data: { key_id: string } };
	const [defaultBinding] = await sql`SELECT moonlight_enabled, moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${defaultIssuedBody.data.key_id}`;
	assert.equal(defaultBinding.moonlight_enabled, true);
	assert.equal(defaultBinding.moonlight_group_id, a);
	const edited = await rootRequest('POST', 'users/' + createdAdminUserId + '/keys', 'user_keys.write', { group_id: a, name: 'ui-edit-roundtrip-key' });
	assert.equal(edited.status, 200);
	const editedGrants = await (await request('GET', 'users/' + createdAdminUserId + '/groups', 'users.read')).json() as { data: Array<{ id: string; authorized: boolean }> };
	assert.deepEqual(editedGrants.data.filter(row => row.authorized).map(row => row.id).sort(), [a, b].sort());
	assert.equal((await request('DELETE', 'users/' + createdAdminUserId + '/groups/' + b, 'users.write')).status, 200);
	const afterEdit = await (await request('GET', 'users/' + createdAdminUserId + '/groups', 'users.read')).json() as { data: Array<{ id: string; authorized: boolean }> };
	assert.deepEqual(afterEdit.data.filter(row => row.authorized).map(row => row.id), [a]);
	const repeatedRevoke = await request('DELETE', 'users/' + createdAdminUserId + '/groups/' + b, 'users.write');
	assert.equal(repeatedRevoke.status, 200);
	assert.deepEqual((await repeatedRevoke.json() as { data: { user_id: string; gateway_group_id: string; detached_keys: number } }).data, {
		user_id: createdAdminUserId, gateway_group_id: b, detached_keys: 0,
	});
	const missingGroupGrant = await request('PUT', 'users/' + createdAdminUserId + '/groups/' + user + '-missing-group', 'users.write');
	assert.equal(missingGroupGrant.status, 404);
	const afterFailedEdit = await (await request('GET', 'users/' + createdAdminUserId + '/groups', 'users.read')).json() as { data: Array<{ id: string; authorized: boolean }> };
	assert.deepEqual(afterFailedEdit.data.filter(row => row.authorized).map(row => row.id), [a]);
	assert.equal((await request('PUT', 'users/' + createdAdminUserId + '/groups/' + b, 'users.write')).status, 201);
	assert.equal((await request('PUT', 'users/' + createdAdminUserId + '/groups/' + b, 'users.write')).status, 201);
	const afterRegrant = await (await request('GET', 'users/' + createdAdminUserId + '/groups', 'users.read')).json() as { data: Array<{ id: string; authorized: boolean }> };
	assert.deepEqual(afterRegrant.data.filter(row => row.authorized).map(row => row.id).sort(), [a, b].sort());
	const explicitIssued = await rootRequest('POST', 'keys', 'user_keys.write', { user_id: user, group_id: b, name: 'explicit-group-key' });
	assert.equal(explicitIssued.status, 200);
	const explicitIssuedBody = await explicitIssued.json() as { data: { key_id: string } };
	const [explicitBinding] = await sql`SELECT moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${explicitIssuedBody.data.key_id}`;
	assert.equal(explicitBinding.moonlight_group_id, b);
	const unauthorizedIssue = await rootRequest('POST', 'keys', 'user_keys.write', { user_id: user, group_id: user, name: 'invalid-group-key' });
	assert.equal(unauthorizedIssue.status, 400);
	const externalIssue = await rootRequest('POST', 'keys', 'user_keys.write', {
		external_system: 'disabled-source', external_user_id: user, email: user + '@source.test', group_id: a,
	});
	assert.equal(externalIssue.status, 400);
	const [externalUser] = await sql`SELECT id FROM octafuse_gateway.users WHERE external_system = 'disabled-source' AND external_user_id = ${user}`;
	assert.equal(externalUser, undefined);
	await sql`DELETE FROM octafuse_gateway.system_config WHERE key = ${defaultGroupConfigKey}`;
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
	assert.equal(revoked.data.detached_keys, 2);
	assert.equal((await request('PUT', grant(b), 'users.write')).status, 201);
	async function binding(id: string) {
		const [row] = await sql`SELECT moonlight_enabled, moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${id}`;
		assert.equal(row.moonlight_enabled, true);
		return row.moonlight_group_id;
	}
	assert.equal(await binding(key), null);
	assert.equal(await binding(otherKey), a);
	const [retainedKey] = await sql`SELECT id, key, user_id FROM octafuse_gateway.api_keys WHERE id = ${key}`;
	assert.deepEqual({ id: retainedKey.id, key: retainedKey.key, user_id: retainedKey.user_id }, { id: key, key: keySecret, user_id: user });
	const [beforeIssue] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.api_keys WHERE user_id = ${user}`;
	const [beforeAudit] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.user_audit_logs WHERE user_id = ${user} AND event_type = 'key_created'`;
	const [racedIssue, racedRevoke] = await Promise.all([
		rootRequest('POST', 'users/' + user + '/keys', 'user_keys.write', { group_id: a, name: 'raced-issue-key' }),
		request('DELETE', grant(a), 'users.write'),
	]);
	assert.equal(racedRevoke.status, 200);
	assert.ok([200, 400, 409].includes(racedIssue.status));
	await request('PUT', grant(a), 'users.write');
	const [afterIssue] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.api_keys WHERE user_id = ${user}`;
	const [afterAudit] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.user_audit_logs WHERE user_id = ${user} AND event_type = 'key_created'`;
	assert.equal(afterIssue.count, beforeIssue.count + (racedIssue.status === 200 ? 1 : 0));
	assert.equal(afterAudit.count, beforeAudit.count + (racedIssue.status === 200 ? 1 : 0));
	if (racedIssue.status === 200) {
		const racedBody = await racedIssue.json() as { data: { key_id: string } };
		assert.equal(await binding(racedBody.data.key_id), null);
	}
	let announceRevoke!: () => void;
	let releaseRevoke!: () => void;
	const revokeStarted = new Promise<void>(resolve => { announceRevoke = resolve; });
	const finishRevoke = new Promise<void>(resolve => { releaseRevoke = resolve; });
	const revokeHoldingGrantLock = sql.begin(async tx => {
		await tx`DELETE FROM octafuse_gateway.moonlight_user_group_authorizations WHERE user_id = ${user} AND gateway_group_id = ${a}`;
		announceRevoke();
		await finishRevoke;
	});
	await revokeStarted;
	const [beforeBarrierIssue] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.api_keys WHERE user_id = ${user}`;
	const [beforeBarrierAudit] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.user_audit_logs WHERE user_id = ${user} AND event_type = 'key_created'`;
	let barrierIssueSettled = false;
	const barrierIssuePromise = Promise.resolve(rootRequest('POST', 'users/' + user + '/keys', 'user_keys.write', { group_id: a, name: 'revoke-held-key' }))
		.then(response => { barrierIssueSettled = true; return response; });
	await new Promise(resolve => setTimeout(resolve, 25));
	assert.equal(barrierIssueSettled, false);
	releaseRevoke();
	await revokeHoldingGrantLock;
	const barrierIssue = await barrierIssuePromise;
	assert.ok([400, 409].includes(barrierIssue.status));
	const [afterBarrierIssue] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.api_keys WHERE user_id = ${user}`;
	const [afterBarrierAudit] = await sql`SELECT count(*)::int AS count FROM octafuse_gateway.user_audit_logs WHERE user_id = ${user} AND event_type = 'key_created'`;
	assert.equal(afterBarrierIssue.count, beforeBarrierIssue.count);
	assert.equal(afterBarrierAudit.count, beforeBarrierAudit.count);
	await request('PUT', grant(a), 'users.write');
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
	const [retainedAfterDelete] = await sql`SELECT id, key, user_id, moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${key}`;
	assert.deepEqual({ id: retainedAfterDelete.id, key: retainedAfterDelete.key, user_id: retainedAfterDelete.user_id, group: retainedAfterDelete.moonlight_group_id }, { id: key, key: keySecret, user_id: user, group: null });
});
