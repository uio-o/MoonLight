import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRepositories } from '@octafuse/core';
import { createAdminKey } from './keys-service';
import { createAdminMoonlightKey } from './moonlight-key-issuance';
import { createAdminUser } from './users-service';

test('MoonLight key issuance fails closed outside PostgreSQL storage', async () => {
	const repos = { client: { driver: 'd1' } } as unknown as GatewayRepositories;
	await assert.rejects(
		createAdminMoonlightKey(repos, { userId: 'user', actorId: 'admin' }),
		(error: unknown) => error instanceof Error && error.message === 'MoonLight key issuance requires PostgreSQL'
	);
});

test('external-identity issuance rejects before reading or creating a user', async () => {
	const repos = { systemConfig: { getConfig: async () => null } } as unknown as GatewayRepositories;
	await assert.rejects(
		createAdminKey(repos, {
			external_system: 'disabled-source',
			external_user_id: 'subject',
			email: 'subject@example.test',
		}, 'admin'),
		(error: unknown) => error instanceof Error && error.message === 'External identity key issuance is disabled'
	);
});

test('external user creation is disabled when no explicit configuration enables it', async () => {
	let createCalls = 0;
	const repos = {
		systemConfig: { getConfig: async () => null },
		users: { getByExternalPair: async () => { createCalls += 1; return null; } },
	} as unknown as GatewayRepositories;
	await assert.rejects(
		createAdminUser(repos, {
			email: 'subject@example.test',
			external_system: 'disabled-source',
			external_user_id: 'subject',
		}, 'admin'),
		(error: unknown) => error instanceof Error && error.message === 'External user support is disabled'
	);
	assert.equal(createCalls, 0);
});
