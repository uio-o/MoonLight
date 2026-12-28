import type { GatewayRepositories } from '@octafuse/core';
import { createKey } from '@octafuse/core/services/key-service';
import { badRequest, conflict } from './errors';

export const DEFAULT_GROUP_CONFIG_KEY = ['MOONLIGHT', 'DEFAULT_GATEWAY_GROUP_ID'].join('_');
export const EXTERNAL_USERS_ENABLED_CONFIG_KEY = ['MOONLIGHT', 'EXTERNAL_USERS_ENABLED'].join('_');

type IssueInput = {
	userId: string;
	actorId: string;
	name?: string | null;
	metadata?: string | null;
	reason?: string;
	groupId?: string | null;
};

/** Applies one policy to every management path that issues a downstream key. */
export async function createAdminMoonlightKey(repos: GatewayRepositories, input: IssueInput) {
	if (repos.client.driver !== 'postgres') throw badRequest('MoonLight key issuance requires PostgreSQL');

	const grants = await repos.client.raw.unsafe(
		'SELECT g.id FROM octafuse_gateway.moonlight_user_group_authorizations a ' +
		'JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = a.gateway_group_id ' +
		'WHERE a.user_id = $1 ORDER BY g.name, g.id',
		[input.userId]
	);
	const configuredDefault = await repos.systemConfig.getConfig(DEFAULT_GROUP_CONFIG_KEY);
	const authorizedIds = grants.map(grant => String(grant.id));
	const preferredDefault = configuredDefault && authorizedIds.includes(configuredDefault) ? configuredDefault : null;
	const selected = input.groupId?.trim() || preferredDefault || (authorizedIds.length === 1 ? authorizedIds[0]! : null);
	if (!selected) {
		throw badRequest(authorizedIds.length ? 'Choose an authorized gateway group' : 'Authorize a gateway group before creating a key');
	}
	if (!grants.some(grant => String(grant.id) === selected)) {
		throw badRequest('MoonLight group is missing or not authorized for this user');
	}

	try {
		return await createKey(repos, {
			user_id: input.userId,
			name: input.name,
			metadata: input.metadata,
			provision_reason: input.reason,
			actor_id: input.actorId,
			moonlight_group_id: selected,
		});
	} catch (error) {
		if (error instanceof Error && error.message.includes('Group authorization changed during key creation')) {
			throw conflict('Group authorization changed while creating the key. Review access and retry.');
		}
		throw error;
	}
}
