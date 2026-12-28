/**
 * Postgres：关键写路径（Drizzle 事务），供 `storage/critical-write-paths` 调度。
 */
import { and, eq, sql } from 'drizzle-orm';
import type { InsertUserAuditLogParams } from '../user-audit-logs-types';
import type { InsertUserBudgetAuditLogParams } from '../user-budget-audit-params';
import type { InsertKeyParams } from '../api-keys-types';
import type { InsertUserParams } from '../users-types';
import type { InsertRequestLogParams } from '../request-logs-types';
import type { GrantWalletCreditParams, GrantWalletCreditResult } from '../wallet-credit';
import {
	buildWalletCreditAuditRow,
	mapStorageUserToRow,
	walletCreditResult,
	WalletCreditUserNotFoundError,
} from '../wallet-credit';
import type { UserBudgetSnapshot } from '../../storage/critical-write-paths';
import {
	userBudgetAuditToInsertRowForBudgetTx,
	userBudgetAuditToInsertRowForCreateKey,
	userBudgetAuditToInsertRowForUsageCharge,
	userBudgetAuditToInsertRowFull,
} from '../user-budget-audit-mapper';
import { toUserAuditLogDrizzleInsert } from '../user-audit-drizzle-insert';
import { splitChargeFromBudgetSnapshot } from '../../services/wallet-balance';
import {
	changedFieldsToJson, computeChangedFields, snapshotToJson, snapshotWithOverrides, userRowToSnapshot,
} from '../user-audit-snapshot';
import { roundGatewayMoney } from '../../lib/money-precision';
import type { PostgresDatabaseClient } from '../../storage/database-client';
import { nowIso, parseMoney } from '../../storage/critical-write-paths-utils';
import {
	apiKeysTable as pgApiKeysTable,
	apiKeyRequestLogsTable as pgRequestLogsTable,
	systemConfigTable as pgSystemConfigTable,
	userAuditLogsTable as pgUserAuditLogsTable,
	usersTable as pgUsersTable,
} from '../../storage/drizzle/schema.pg';

export async function getUserBudgetSnapshotPg(
	client: PostgresDatabaseClient,
	userId: string
): Promise<UserBudgetSnapshot | null> {
	const row = await client.drizzle
		.select({
			budgetSpent: pgUsersTable.budgetSpent,
			budgetMax: pgUsersTable.budgetMax,
			budgetPeriod: pgUsersTable.budgetPeriod,
			budgetResetAt: pgUsersTable.budgetResetAt,
			walletGranted: pgUsersTable.walletGranted,
			walletSpent: pgUsersTable.walletSpent,
		})
		.from(pgUsersTable)
		.where(eq(pgUsersTable.id, userId))
		.limit(1);
	if (!row[0]) return null;
	return {
		budgetSpent: parseMoney(row[0].budgetSpent),
		budgetMax: row[0].budgetMax == null ? null : parseMoney(row[0].budgetMax),
		budgetPeriod: row[0].budgetPeriod,
		budgetResetAt: row[0].budgetResetAt,
		walletGranted: parseMoney(row[0].walletGranted),
		walletSpent: parseMoney(row[0].walletSpent),
	};
}

export async function getSystemConfigValuePg(client: PostgresDatabaseClient, key: string): Promise<string | null> {
	const row = await client.drizzle
		.select({ value: pgSystemConfigTable.value })
		.from(pgSystemConfigTable)
		.where(eq(pgSystemConfigTable.key, key))
		.limit(1);
	return row[0]?.value ?? null;
}

export async function createApiKeyWithAuditPg(
	client: PostgresDatabaseClient,
	params: {
		insert: InsertKeyParams;
		audit: InsertUserBudgetAuditLogParams;
		moonlightGroupId?: string;
	}
): Promise<void> {
	const now = nowIso();
	const auditRow = userBudgetAuditToInsertRowForCreateKey(params.insert.userId, params.audit);
	await client.drizzle.transaction(async (tx) => {
		await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${params.insert.userId}, 734219))`);
		if (params.moonlightGroupId) {
			const authorization = await tx.execute(sql`SELECT 1
				FROM octafuse_gateway.moonlight_user_group_authorizations a
				JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = a.gateway_group_id
				WHERE a.user_id = ${params.insert.userId} AND g.id = ${params.moonlightGroupId}
				FOR KEY SHARE OF a, g`);
			if (!authorization.length) throw new Error('Group authorization changed during key creation');
		}
		const status = params.insert.status ?? 'active';
		await tx.insert(pgApiKeysTable).values({
			id: params.insert.id,
			key: params.insert.key,
			userId: params.insert.userId,
			name: params.insert.name ?? null,
			status,
			metadata: params.insert.metadata ?? null,
			lastUsedAt: null,
			createdAt: now,
			updatedAt: now,
		});
		if (params.moonlightGroupId) {
			await tx.execute(sql`UPDATE octafuse_gateway.api_keys
				SET moonlight_enabled = TRUE, moonlight_group_id = ${params.moonlightGroupId}
				WHERE id = ${params.insert.id} AND user_id = ${params.insert.userId}`);
		}
		await tx.insert(pgUserAuditLogsTable).values(toUserAuditLogDrizzleInsert(auditRow, now));
	});
}

export async function createAdminUserWithGroupsPg(
	client: PostgresDatabaseClient,
	params: { insert: InsertUserParams; groupIds: string[]; actorId: string; auditId: string }
): Promise<void> {
	const now = nowIso();
	await client.drizzle.transaction(async tx => {
		await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${params.insert.id}, 734219))`);
		const groupIdList = sql.join(params.groupIds.map(id => sql`${id}`), sql`, `);
		if (params.groupIds.length) {
			const groups = await tx.execute(sql`SELECT id FROM octafuse_gateway.moonlight_gateway_groups
				WHERE id IN (${groupIdList}) ORDER BY id FOR KEY SHARE`);
			if (groups.length !== params.groupIds.length) throw new Error('MoonLight group authorization changed during user creation');
		}
		const user = params.insert;
		await tx.insert(pgUsersTable).values({
			id: user.id, email: user.email,
			budgetMax: user.budgetMax == null ? null : String(roundGatewayMoney(user.budgetMax)),
			budgetBase: String(roundGatewayMoney(user.budgetBase ?? 0)),
			budgetSpent: String(roundGatewayMoney(user.budgetSpent ?? 0)),
			budgetPeriod: user.budgetPeriod ?? 'none', budgetResetAt: user.budgetResetAt ?? null,
			status: user.status ?? 'active', metadata: user.metadata ?? null,
			chargedCostFactors: user.chargedCostFactors ?? null,
			externalSystem: user.externalSystem ?? null, externalUserId: user.externalUserId ?? null,
			createdAt: now, updatedAt: now,
		});
		if (params.groupIds.length) {
			await tx.execute(sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id, granted_by)
				SELECT ${user.id}, id, ${params.actorId} FROM octafuse_gateway.moonlight_gateway_groups
				WHERE id IN (${groupIdList})`);
		}
		const auditRow = userBudgetAuditToInsertRowFull(user.id, {
			id: params.auditId, apiKeyId: null, eventType: 'user_created', actorType: 'admin', actorId: params.actorId,
			reasonCode: 'user_provision_email', reasonText: 'User provisioned', beforeSpent: 0, deltaSpent: 0, afterSpent: 0,
			beforeBudgetMax: null, afterBudgetMax: user.budgetMax ?? 0, beforeBudgetBase: null, afterBudgetBase: user.budgetBase ?? 0,
			beforeBudgetPeriod: null, afterBudgetPeriod: user.budgetPeriod ?? 'none', beforeBudgetResetAt: null,
			afterBudgetResetAt: user.budgetResetAt ?? null, changePayloadMerge: JSON.stringify({ provision_path: 'user_provision_email' }),
			source: 'admin_users',
		});
		await tx.insert(pgUserAuditLogsTable).values(toUserAuditLogDrizzleInsert(auditRow, now));
	});
}

export async function updateUserBudgetWithAuditTxPg(
	client: PostgresDatabaseClient,
	params: {
		userId: string;
		expectedBudgetResetAt: string | null;
		budgetSpent: number;
		budgetResetAt: string | null;
		budgetMax?: number | null;
		apiKeyId: string | null;
		audit: Omit<InsertUserBudgetAuditLogParams, 'id' | 'apiKeyId' | 'afterSpent' | 'afterBudgetResetAt'>;
	}
): Promise<void> {
	const nextSpent = roundGatewayMoney(params.budgetSpent);
	const now = nowIso();
	const auditRow = userBudgetAuditToInsertRowForBudgetTx(
		params.userId,
		params.apiKeyId,
		nextSpent,
		params.budgetResetAt,
		params.audit
	);
	await client.drizzle.transaction(async (tx) => {
		const updateSet: Record<string, unknown> = {
			budgetSpent: String(nextSpent),
			budgetResetAt: params.budgetResetAt,
			updatedAt: now,
		};
		if (params.budgetMax !== undefined) {
			updateSet.budgetMax = params.budgetMax == null ? null : String(roundGatewayMoney(params.budgetMax));
		}
		const updated = await tx
			.update(pgUsersTable)
			.set(updateSet)
			.where(
				and(
					eq(pgUsersTable.id, params.userId),
					sql`${pgUsersTable.budgetResetAt} IS NOT DISTINCT FROM ${params.expectedBudgetResetAt}`
				)
			)
			.returning({ id: pgUsersTable.id });
		if (updated.length === 0) {
			return;
		}

		await tx.insert(pgUserAuditLogsTable).values(toUserAuditLogDrizzleInsert(auditRow, now));
	});
}

export async function applyUserBudgetTransitionWithAuditPg(
	client: PostgresDatabaseClient,
	params: {
		userId: string;
		budgetMax: number | null;
		budgetBase: number;
		budgetSpent: number;
		budgetPeriod: string;
		budgetResetAt: string | null;
		metadata?: string | null;
		audit: InsertUserAuditLogParams;
	}
): Promise<boolean> {
	const now = nowIso();
	let updated = false;
	await client.drizzle.transaction(async (tx) => {
		const updateSet: Record<string, unknown> = {
			budgetMax: params.budgetMax == null ? null : String(roundGatewayMoney(params.budgetMax)),
			budgetBase: String(roundGatewayMoney(params.budgetBase)),
			budgetSpent: String(roundGatewayMoney(params.budgetSpent)),
			budgetPeriod: params.budgetPeriod,
			budgetResetAt: params.budgetResetAt,
			updatedAt: now,
		};
		if (params.metadata !== undefined) {
			updateSet.metadata = params.metadata;
		}
		const rows = await tx
			.update(pgUsersTable)
			.set(updateSet)
			.where(eq(pgUsersTable.id, params.userId))
			.returning({ id: pgUsersTable.id });
		if (rows.length === 0) {
			return;
		}
		updated = true;
		await tx.insert(pgUserAuditLogsTable).values(toUserAuditLogDrizzleInsert(params.audit, now));
	});
	return updated;
}

export async function insertRequestUsageAndChargeTxPg(
	client: PostgresDatabaseClient,
	params: {
		requestLog: InsertRequestLogParams;
		shouldChargeBudget: boolean;
		userId: string;
		beforeSpent: number;
		chargedCost: number;
		chargedFromWallet?: number;
		audit: Omit<InsertUserBudgetAuditLogParams, 'id' | 'afterSpent' | 'deltaSpent'>;
	}
): Promise<void> {
	const charged = roundGatewayMoney(params.chargedCost);
	const settlement = params.requestLog.moonlightSettlement;
	const now = nowIso();
	await client.drizzle.transaction(async (tx) => {
		// Serialize group deletion with settlement before taking the user lock. A
		// deleted group keeps its request-time snapshot but has no live FK target.
		const liveGroupRows = settlement
			? await tx.execute<{ id: string }>(sql`SELECT id FROM octafuse_gateway.moonlight_gateway_groups
				WHERE id = ${settlement.groupId} FOR KEY SHARE`)
			: [];
		const liveGroupId = liveGroupRows[0]?.id ?? null;
		let fromWallet = roundGatewayMoney(params.chargedFromWallet ?? params.requestLog.chargedWalletCost ?? 0);
		let audit = params.audit;
		if (settlement && params.shouldChargeBudget) {
			// Serialize different requests for one user before deciding which pool pays.
			const [user] = await tx.select().from(pgUsersTable).where(eq(pgUsersTable.id, params.userId)).for('update');
			if (!user) throw new Error('Missing settlement user');
			const before = userRowToSnapshot(mapStorageUserToRow(user));
			const split = splitChargeFromBudgetSnapshot({
				budgetMax: before.budget_max, budgetSpent: before.budget_spent,
			}, charged);
			fromWallet = split.fromWallet;
			const after = snapshotWithOverrides(before, {
				budget_spent: split.afterPeriodSpent,
				wallet_spent: roundGatewayMoney(before.wallet_spent + fromWallet),
			});
			audit = {
				...audit, beforeSpent: before.budget_spent,
				beforeBudgetMax: before.budget_max, afterBudgetMax: after.budget_max,
				beforeBudgetPeriod: user.budgetPeriod, afterBudgetPeriod: user.budgetPeriod,
				beforeBudgetResetAt: before.budget_reset_at, afterBudgetResetAt: after.budget_reset_at,
				beforeUserSnapshot: snapshotToJson(before), afterUserSnapshot: snapshotToJson(after),
				changedFields: changedFieldsToJson(computeChangedFields(before, after)),
			};
		}
		const fromBudget = roundGatewayMoney(charged - fromWallet);
		const afterSpent = roundGatewayMoney((settlement ? audit.beforeSpent : params.beforeSpent) + fromBudget);
		const insert = tx.insert(pgRequestLogsTable).values({
			id: params.requestLog.id,
			userId: params.requestLog.userId,
			apiKeyId: params.requestLog.apiKeyId,
			userEmail: params.requestLog.userEmail ?? null,
			modelId: params.requestLog.modelId ?? null,
			providerId: params.requestLog.providerId ?? null,
			providerModelName: params.requestLog.providerModelName ?? null,
			modelName: params.requestLog.modelName ?? null,
			providerName: params.requestLog.providerName ?? null,
			providerKind: params.requestLog.providerKind ?? null,
			requestBody: params.requestLog.requestBody ?? null,
			upstreamRequestBody: params.requestLog.upstreamRequestBody ?? null,
			requestProtocol: params.requestLog.requestProtocol ?? null,
			requestOperation: params.requestLog.requestOperation ?? null,
			upstreamProtocol: params.requestLog.upstreamProtocol,
			upstreamOperation: params.requestLog.upstreamOperation ?? null,
			modelSurfaceId: params.requestLog.modelSurfaceId ?? null,
			routePoolId: params.requestLog.routePoolId ?? null,
			routeTargetId: params.requestLog.routeTargetId ?? null,
			adapter: params.requestLog.adapter ?? null,
			routeTrace: params.requestLog.routeTrace ?? null,
			inputTokens: params.requestLog.inputTokens,
			outputTokens: params.requestLog.outputTokens,
			cacheReadTokens: params.requestLog.cacheReadTokens,
			cacheWriteTokens: params.requestLog.cacheWriteTokens,
			reasoningTokens: params.requestLog.reasoningTokens,
			totalTokens: params.requestLog.totalTokens,
			meteredCost: String(roundGatewayMoney(params.requestLog.meteredCost)),
			standardCost: String(roundGatewayMoney(params.requestLog.standardCost)),
			chargedCost: String(roundGatewayMoney(params.requestLog.chargedCost)),
			chargedWalletCost: String(fromWallet),
			routeGroup: params.requestLog.routeGroup,
			status: params.requestLog.status,
			latencyMs: params.requestLog.latencyMs ?? null,
			gatewayOverheadMs: params.requestLog.gatewayOverheadMs ?? null,
			upstreamResponseMs: params.requestLog.upstreamResponseMs ?? null,
			finalUpstreamHeadersMs: params.requestLog.finalUpstreamHeadersMs ?? null,
			firstReasoningTokenMs: params.requestLog.firstReasoningTokenMs ?? null,
			firstTokenMs: params.requestLog.firstTokenMs ?? null,
			streamDurationMs: params.requestLog.streamDurationMs ?? null,
			upstreamAttemptCount: params.requestLog.upstreamAttemptCount ?? null,
			upstreamFailoverCount: params.requestLog.upstreamFailoverCount ?? null,
			timingMetadata: params.requestLog.timingMetadata ?? null,
			errorMessage: params.requestLog.errorMessage ?? null,
			rawUsage: params.requestLog.rawUsage ?? null,
			pricingAudit: params.requestLog.pricingAudit ?? null,
			providerKeyId: params.requestLog.providerKeyId ?? null,
			providerKeyLabel: params.requestLog.providerKeyLabel ?? null,
			providerKeyFingerprint: params.requestLog.providerKeyFingerprint ?? null,
			upstreamRequestId: params.requestLog.upstreamRequestId ?? null,
			upstreamMessageId: params.requestLog.upstreamMessageId ?? null,
			billingKind: params.requestLog.billingKind ?? null,
			inputImageCount: params.requestLog.inputImageCount ?? 0,
			outputImageCount: params.requestLog.outputImageCount ?? 0,
			audioDurationSeconds: params.requestLog.audioDurationSeconds ?? null,
			audioCharacters: params.requestLog.audioCharacters ?? null,
			ingressHost: params.requestLog.ingressHost ?? null,
			oauthAccessTokenId: params.requestLog.oauthAccessTokenId ?? null,
			createdAt: now,
		});
		if (settlement) {
			const inserted = await insert.onConflictDoNothing({ target: pgRequestLogsTable.id }).returning({ id: pgRequestLogsTable.id });
			if (!inserted.length) return;
			const snapshot = JSON.stringify({ ...settlement.snapshot, fromBudget, fromWallet });
			await tx.execute(sql`INSERT INTO octafuse_gateway.moonlight_settlements
				(request_id, user_id, api_key_id, gateway_group_id, upstream_cost, user_charge, currency, calculation_snapshot)
				VALUES (${params.requestLog.id}, ${params.userId}, ${params.requestLog.apiKeyId}, ${liveGroupId},
					${settlement.upstreamCost}, ${charged}, ${settlement.currency}, ${snapshot}::jsonb)`);
		} else {
			await insert;
		}
		if (params.requestLog.apiKeyId) {
			await tx
				.update(pgApiKeysTable)
				.set({ lastUsedAt: now })
				.where(eq(pgApiKeysTable.id, params.requestLog.apiKeyId));
		}
		if (!params.shouldChargeBudget) {
			return;
		}
		await tx
			.update(pgUsersTable)
			.set({
				budgetSpent: sql`${pgUsersTable.budgetSpent} + ${String(fromBudget)}`,
				walletSpent: sql`${pgUsersTable.walletSpent} + ${String(fromWallet)}`,
				updatedAt: now,
			})
			.where(eq(pgUsersTable.id, params.userId));

		const auditRow = userBudgetAuditToInsertRowForUsageCharge(params.userId, afterSpent, charged, audit);
		await tx.insert(pgUserAuditLogsTable).values(toUserAuditLogDrizzleInsert(auditRow, now));
	});
}

export async function grantWalletCreditWithAuditTxPg(
	client: PostgresDatabaseClient,
	params: GrantWalletCreditParams
): Promise<GrantWalletCreditResult> {
	const rows = await client.drizzle.select().from(pgUsersTable).where(eq(pgUsersTable.id, params.userId)).limit(1);
	if (!rows[0]) {
		throw new WalletCreditUserNotFoundError(params.userId);
	}
	const auditId = crypto.randomUUID();
	const { audit } = buildWalletCreditAuditRow(mapStorageUserToRow(rows[0]), params, auditId);
	const amount = roundGatewayMoney(params.amount);
	const now = nowIso();
	let applied = false;
	await client.drizzle.transaction(async (tx) => {
		await tx.insert(pgUserAuditLogsTable).values(toUserAuditLogDrizzleInsert(audit, now)).onConflictDoNothing();
		const updated = await tx
			.update(pgUsersTable)
			.set({
				walletGranted: sql`${pgUsersTable.walletGranted} + ${String(amount)}`,
				updatedAt: now,
			})
			.where(
				and(
					eq(pgUsersTable.id, params.userId),
					sql`EXISTS (SELECT 1 FROM ${pgUserAuditLogsTable} WHERE ${pgUserAuditLogsTable.id} = ${auditId})`
				)
			)
			.returning({ id: pgUsersTable.id });
		applied = updated.length > 0;
	});
	const after = await client.drizzle
		.select({
			walletGranted: pgUsersTable.walletGranted,
			walletSpent: pgUsersTable.walletSpent,
		})
		.from(pgUsersTable)
		.where(eq(pgUsersTable.id, params.userId))
		.limit(1);
	return walletCreditResult(
		applied ? 'applied' : 'duplicate',
		parseMoney(after[0]?.walletGranted),
		parseMoney(after[0]?.walletSpent)
	);
}
