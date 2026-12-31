import { moonlightEndpoints, type GatewayRepositories } from "@octafuse/core";
import type { TransactionSql } from "postgres";
import {
	effectiveRolePermissions,
	hasAdminPermission,
	parseAdminPermissions,
	ROUTE_SOURCE_PERMISSIONS,
	SYSTEM_ADMINISTRATOR_ID,
	type AdminPermission,
	type AdminPrincipal,
} from "@/lib/admin-principal";
import { AdminServiceError, badRequest, conflict, notFound } from "./errors";

type Client = Extract<GatewayRepositories["client"], { driver: "postgres" }>;
const denied = () => new AdminServiceError(403, "Additional routing permissions required");

// Re-read live roles and named keys under lock. A request may have waited behind a revoke.
export async function verifyRoutePermissions(
	sql: TransactionSql,
	principal: AdminPrincipal,
	required: readonly AdminPermission[]
) {
	if (!required.every((code) => hasAdminPermission(principal, code))) throw denied();
	if (principal.type === "console") return;
	let permissions: AdminPermission[];
	if (principal.type === "api_key") {
		const [row] = await sql`SELECT permissions_json FROM octafuse_gateway.admin_api_keys
			WHERE id = ${principal.keyId} AND status = 'active' FOR SHARE`;
		if (!row) throw denied();
		permissions = parseAdminPermissions(row.permissions_json);
	} else {
		const [role] = await sql`SELECT r.id,r.is_builtin FROM octafuse_gateway.admin_roles r
			JOIN octafuse_gateway.admin_users u ON u.role_id=r.id
			WHERE u.id=${principal.userId} AND u.status='active' AND r.id=${principal.roleId}
			AND u.version=${principal.userVersion} AND r.version=${principal.roleVersion} FOR SHARE OF u,r`;
		if (!role) throw denied();
		if (role.is_builtin && role.id === SYSTEM_ADMINISTRATOR_ID) return;
		const rows =
			await sql`SELECT perm_code FROM octafuse_gateway.admin_role_permissions WHERE role_id=${role.id} FOR SHARE`;
		permissions = effectiveRolePermissions(rows.map((row) => row.perm_code));
	}
	if (!required.every((code) => hasAdminPermission({ ...principal, permissions }, code)))
		throw denied();
}

// Source switches are infrequent. Cover inserts as well as existing rows, including
// mappings which have no current target. Ordinary proxy reads can continue.
async function lockSources(sql: TransactionSql, key: boolean) {
	await sql`LOCK TABLE octafuse_gateway.moonlight_gateway_groups IN SHARE ROW EXCLUSIVE MODE`;
	await sql`LOCK TABLE octafuse_gateway.moonlight_resources, octafuse_gateway.moonlight_resource_credentials,
		octafuse_gateway.moonlight_supplier_accounts, octafuse_gateway.moonlight_upstream_groups,
		octafuse_gateway.providers, octafuse_gateway.models, octafuse_gateway.moonlight_gateway_models,
		octafuse_gateway.moonlight_resource_model_mappings, octafuse_gateway.moonlight_gateway_group_resources,
		octafuse_gateway.moonlight_user_group_authorizations IN SHARE MODE`;
	await sql`LOCK TABLE octafuse_gateway.moonlight_group_models, octafuse_gateway.moonlight_group_model_resources
		IN SHARE ROW EXCLUSIVE MODE`;
	if (key)
		await sql`LOCK TABLE octafuse_gateway.model_routes, octafuse_gateway.route_pools,
		octafuse_gateway.model_surfaces, octafuse_gateway.system_config IN SHARE MODE`;
}

async function legacyPolicies(sql: TransactionSql) {
	// The original tables stay authoritative on rollback. Fingerprint opaque parameters
	// and endpoint changes without copying headers, URLs or credentials into the audit.
	const routes =
		await sql`SELECT r.id,r.model_id,r.provider_id,r.provider_model_name,r.upstream_protocol,
		r.route_group,r.priority,r.weight,r.status,r.price_override,r.route_pool_id,r.adapter,r.upstream_operation,
		r.custom_params IS NOT NULL AS has_parameters,r.xmin::text AS revision,p.status AS provider_status,p.xmin::text AS provider_revision
		FROM octafuse_gateway.model_routes r JOIN octafuse_gateway.providers p ON p.id=r.provider_id ORDER BY r.id`;
	const pools = await sql`SELECT * FROM octafuse_gateway.route_pools ORDER BY id`;
	const surfaces = await sql`SELECT * FROM octafuse_gateway.model_surfaces ORDER BY id`;
	const models =
		await sql`SELECT id,route_policy,pricing_profile FROM octafuse_gateway.models ORDER BY id`;
	const strategy =
		await sql`SELECT value FROM octafuse_gateway.system_config WHERE key='ROUTE_STRATEGY'`;
	return { routes, pools, surfaces, models, strategy };
}

export async function sourceState(sql: TransactionSql, groupId: string, keyId: string | null) {
	const [group] =
		await sql`SELECT * FROM octafuse_gateway.moonlight_gateway_groups WHERE id=${groupId} FOR UPDATE`;
	if (!group) throw notFound("Group not found");
	const raw =
		await sql`SELECT * FROM octafuse_gateway.moonlight_gateway_group_resources WHERE gateway_group_id=${groupId} ORDER BY resource_id`;
	const models =
		await sql`SELECT gm.*,m.enabled,m.name,COALESCE(m.pricing_profile,c.pricing_profile) AS price
		FROM octafuse_gateway.moonlight_group_models gm JOIN octafuse_gateway.moonlight_gateway_models m ON m.id=gm.gateway_model_id
		LEFT JOIN octafuse_gateway.models c ON c.id=m.id WHERE gateway_group_id=${groupId} ORDER BY gateway_model_id`;
	const explicit = await sql`SELECT * FROM octafuse_gateway.moonlight_group_model_resources
		WHERE gateway_group_id=${groupId} ORDER BY gateway_model_id,resource_id`;
	const targets = await sql`SELECT * FROM octafuse_gateway.moonlight_effective_group_model_resources
		WHERE gateway_group_id=${groupId} ORDER BY gateway_model_id,resource_id`;
	const resources =
		await sql`SELECT r.id,r.name,r.status,r.cost_multiplier,r.supplier_account_id,r.upstream_group_id,
		a.status AS account_status,ug.status AS upstream_status,site.id AS site_id,site.status AS site_status,
		p.id AS provider_id,p.status AS provider_status,p.xmin::text AS provider_revision,rc.xmin::text AS credential_revision
		FROM octafuse_gateway.moonlight_resources r JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id=r.supplier_account_id
		JOIN octafuse_gateway.providers site ON site.id=a.provider_id
		LEFT JOIN octafuse_gateway.moonlight_upstream_groups ug ON ug.id=r.upstream_group_id
		LEFT JOIN octafuse_gateway.moonlight_resource_credentials rc ON rc.resource_id=r.id
		LEFT JOIN octafuse_gateway.providers p ON p.id=COALESCE(r.credential_ref,a.provider_id)
		WHERE r.id=ANY(${[...raw, ...explicit].map((edge) => edge.resource_id)}::text[]) ORDER BY r.id`;
	const mappingRows =
		await sql`SELECT m.id,m.resource_id,m.gateway_model_id,m.upstream_model_name,m.upstream_protocol,
		m.enabled,m.capabilities AS mapping_capabilities,COALESCE(m.upstream_pricing_profile,c.pricing_profile) AS price,m.xmin::text AS revision
		FROM octafuse_gateway.moonlight_resource_model_mappings m LEFT JOIN octafuse_gateway.models c ON c.id=m.upstream_model_name
		WHERE m.resource_id=ANY(${resources.map((r) => r.id)}::text[]) ORDER BY m.id`;
	// Persist only the endpoint contract. Discovery metadata can contain arbitrary upstream fields.
	const mappings = mappingRows.map(({ mapping_capabilities, ...mapping }) => ({
		...mapping,
		endpoints: moonlightEndpoints({
			mapping_capabilities,
			upstream_model_name: mapping.upstream_model_name,
			upstream_protocol: mapping.upstream_protocol,
		}).map(({ protocol, operation, adapter, source }) => ({
			protocol,
			operation,
			adapter,
			source,
		})),
	}));
	const keys =
		await sql`SELECT k.id,k.user_id,k.status,k.created_at,k.moonlight_enabled,k.moonlight_group_id,
		k.moonlight_model_access_mode,k.moonlight_model_ids,u.status AS user_status,u.charged_cost_factors,
		(SELECT count(*)::int FROM octafuse_gateway.user_audit_logs l WHERE l.api_key_id=k.id AND l.event_type='moonlight_key_group_changed') AS binding_version
		FROM octafuse_gateway.api_keys k JOIN octafuse_gateway.users u ON u.id=k.user_id
		WHERE ${
			keyId ? sql`k.id=${keyId}` : sql`k.moonlight_group_id=${groupId}`
		} ORDER BY k.id FOR UPDATE OF k FOR SHARE OF u`;
	if (keyId && !keys.length) throw notFound("Key not found");
	const grants = await sql`SELECT user_id,gateway_group_id,created_at,xmin::text AS revision
		FROM octafuse_gateway.moonlight_user_group_authorizations WHERE gateway_group_id=${groupId}
		AND (${keyId}::text IS NULL OR user_id=${keys[0]?.user_id ?? null}) ORDER BY user_id`;
	if (keys.some((key) => !grants.some((grant) => grant.user_id === key.user_id))) throw denied();
	return {
		group,
		raw,
		models,
		explicit,
		targets,
		resources,
		mappings,
		keys,
		grants,
		legacy: keyId ? await legacyPolicies(sql) : null,
	};
}

async function digest(sql: TransactionSql, value: unknown) {
	const [row] = await sql`SELECT encode(sha256(convert_to((${JSON.stringify(
		value
	)}::text::jsonb)::text,'UTF8')),'hex') AS digest`;
	return row.digest as string;
}

type SourceState = Awaited<ReturnType<typeof sourceState>>;
type Change = "migrate" | "rollback" | "save" | "restore";
type Revision = {
	id: string;
	version: number;
	digest: string;
	undo_id: string | null;
	undo_action: "save" | "migrate" | null;
};

// parent_id records chronological history. undo_id points to the most recent
// change still in effect, so a restore never toggles between the same two edits.
export async function latestRevision(
	sql: TransactionSql,
	subject: "key" | "gateway_group",
	id: string
) {
	const [revision] = await sql<Revision[]>`SELECT id,
  (after_state #>> '{result,version}')::integer AS version, after_state->>'digest' AS digest,
  COALESCE(after_state->>'undo_id', CASE WHEN action='routing.migrate' THEN id END) AS undo_id,
  COALESCE(after_state->>'undo_action', CASE WHEN action='routing.migrate' THEN 'migrate' END) AS undo_action
 FROM octafuse_gateway.moonlight_admin_audit_logs
 WHERE subject_type=${subject} AND subject_id=${id}
 AND action IN ('routing.migrate','routing.rollback','routing.save','routing.restore')
 ORDER BY (after_state #>> '{result,version}')::integer DESC, created_at DESC,id DESC LIMIT 1`;
	return revision as Revision | undefined;
}

type UndoTarget = {
	id: string;
	before_state: SourceState;
	after_state: {
		state: SourceState;
		previous_undo_id?: string;
		previous_undo_action?: "save" | "migrate";
	};
};

export async function recordRevision(
	sql: TransactionSql,
	previous: Revision | undefined,
	before: SourceState,
	request: {
		actor: string;
		groupId: string;
		keyId: string | null;
		action: Change;
		requestId: string;
	},
	confirmation?: string,
	undo?: UndoTarget
) {
	const { actor, groupId, keyId, action, requestId } = request;
	const state = await sourceState(sql, groupId, keyId);
	if (undo && !keyId) await assertRestoredState(sql, state, undo.before_state);
	const id = keyId ?? groupId;
	const result = {
		version: (previous?.version ?? 0) + 1,
		id,
		action,
		policy_version: state.group.policy_version,
	};
	const after = {
		parent_id: previous?.id ?? null,
		previous_undo_id: previous?.undo_id ?? null,
		previous_undo_action: previous?.undo_action ?? null,
		undo_id: undo ? undo.after_state.previous_undo_id ?? null : requestId,
		undo_action: undo ? undo.after_state.previous_undo_action ?? null : action,
		restored_from: undo?.id ?? null,
		state,
		request,
		confirmation,
		result,
		digest: await digest(sql, state),
	};
	await sql`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs
  (id,actor_id,action,subject_type,subject_id,before_state,after_state,created_at)
  VALUES (${requestId},${actor},${"routing." + action},${keyId ? "key" : "gateway_group"},${id},
  ${JSON.stringify(before)}::text::jsonb,${JSON.stringify(after)}::text::jsonb,clock_timestamp())`;
	return result;
}

// A restored configuration is a new policy version, with the exact saved
// topology and external dependencies. Any mismatch aborts the transaction.
async function assertRestoredState(
	sql: TransactionSql,
	actual: SourceState,
	expected: SourceState
) {
	const normalized = {
		...expected,
		group: {
			...expected.group,
			policy_version: actual.group.policy_version,
			updated_at: actual.group.updated_at,
		},
	};
	if ((await digest(sql, actual)) !== (await digest(sql, normalized)))
		throw conflict("Snapshot dependencies changed. Review the current configuration.");
}

async function restoreEdit(sql: TransactionSql, snapshot: SourceState) {
	const { group, models, explicit } = snapshot;
	// Recreate the saved group/model rows including empty models and exact tie positions.
	await sql`DELETE FROM octafuse_gateway.moonlight_group_models WHERE gateway_group_id=${group.id}`;
	await sql`INSERT INTO octafuse_gateway.moonlight_group_models
 SELECT * FROM jsonb_populate_recordset(NULL::octafuse_gateway.moonlight_group_models, ${JSON.stringify(
		models
 )}::text::jsonb)`;
	await sql`INSERT INTO octafuse_gateway.moonlight_group_model_resources
 SELECT * FROM jsonb_populate_recordset(NULL::octafuse_gateway.moonlight_group_model_resources, ${JSON.stringify(
		explicit
 )}::text::jsonb)`;
	await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET name=${group.name},description=${group.description},enabled=${group.enabled},
  selection_strategy=${group.selection_strategy},sticky_idle_ttl_seconds=${group.sticky_idle_ttl_seconds},
  prefer_request_protocol=${group.prefer_request_protocol},allow_protocol_conversion=${group.allow_protocol_conversion},
  billing_mode=${group.billing_mode},billing_multiplier=${group.billing_multiplier},break_even_enabled=${group.break_even_enabled},
  policy_version=policy_version+1,updated_at=clock_timestamp() WHERE id=${group.id}`;
}

export async function routeSource(
	client: Client,
	principal: AdminPrincipal,
	input: unknown,
	commit: boolean
) {
	if (!input || typeof input !== "object") throw badRequest("Invalid source change");
	const {
		group_id: groupId,
		key_id: keyId = null,
		action,
		request_id: requestId,
		confirmation,
		confirmed,
	} = input as Record<string, unknown>;
	if (
		typeof groupId !== "string" ||
		!groupId ||
		(keyId !== null && (typeof keyId !== "string" || !keyId)) ||
		(action !== "migrate" && action !== "rollback" && !(action === "restore" && keyId === null)) ||
		typeof requestId !== "string" ||
		!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestId) ||
		(commit && (confirmed !== true || typeof confirmation !== "string"))
	)
		throw badRequest("Invalid source change or missing confirmation");
	const subject = keyId ? "key" : "gateway_group";
	const id = keyId ?? groupId;
	const request = { groupId, keyId, action: action as Change, requestId, actor: principal.id };
	const rollback = action === "rollback";
	return client.raw.begin(async (sql) => {
		await sql`SELECT pg_advisory_xact_lock(hashtextextended(${requestId}, 0))`;
		await verifyRoutePermissions(sql, principal, ROUTE_SOURCE_PERMISSIONS);
		const [savedRoute] =
			await sql`SELECT request_id FROM octafuse_gateway.moonlight_group_route_receipts WHERE request_id=${requestId}::uuid`;
		if (savedRoute) throw conflict("Request ID already used");
		const [receipt] =
			await sql`SELECT after_state FROM octafuse_gateway.moonlight_admin_audit_logs WHERE id=${requestId}`;
		if (receipt) {
			if (
				!commit ||
				receipt.after_state.confirmation !== confirmation ||
				(await digest(sql, receipt.after_state.request)) !== (await digest(sql, request))
			)
				throw conflict("Request ID already used");
			return receipt.after_state.result;
		}
		await lockSources(sql, !!keyId);
		const before = await sourceState(sql, groupId, keyId);
		const previous = await latestRevision(sql, subject, id);
		const active = keyId ? before.keys[0].moonlight_enabled : before.group.model_routing_enabled;
		if (
			active !== (action !== "migrate") ||
			(keyId && before.keys[0].moonlight_group_id !== (rollback ? groupId : null))
		)
			throw conflict("Routing source changed");
		let undo: UndoTarget | undefined;
		if (action !== "migrate") {
			const expectedAction = rollback ? "migrate" : "save";
			if (
				!previous ||
				previous.undo_action !== expectedAction ||
				!previous.undo_id ||
				previous.digest !== (await digest(sql, before))
			)
				throw conflict("Snapshot or route version changed. Review the latest revision.");
			[undo] = await sql<
				UndoTarget[]
			>`SELECT id,before_state,after_state FROM octafuse_gateway.moonlight_admin_audit_logs
   WHERE id=${previous.undo_id} AND subject_type=${subject} AND subject_id=${id} AND action=${
				"routing." + expectedAction
			}`;
			if (!undo || undo.before_state.group.id !== groupId)
				throw conflict("Missing routing snapshot");
			if (!keyId) await assertRestoredState(sql, before, undo.after_state.state);
		} else if (!keyId && before.explicit.length)
			throw conflict("Resolve existing per-model references before migration");
		const version = (previous?.version ?? 0) + 1;
		const target = undo?.before_state;
		const token = await digest(sql, {
			request,
			before,
			version,
			parent: previous?.id,
			undo: undo?.id,
			target,
		});
		if (!commit) return { confirmation: token, version, before, target };
		if (token !== confirmation) throw conflict("Source or references changed. Preview again.");
		if (keyId) {
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_enabled=${!rollback},moonlight_group_id=${
				rollback ? null : groupId
			},updated_at=now() WHERE id=${keyId}`;
		} else if (action === "restore" && target) {
			await restoreEdit(sql, target);
		} else {
			if (rollback && undo) {
				// Only remove the exact rows frozen by this migration. The raw dynamic links and
				// per-model overrides are retained, then compared to the original snapshot.
				await sql`DELETE FROM octafuse_gateway.moonlight_group_model_resources edge
    USING jsonb_populate_recordset(NULL::octafuse_gateway.moonlight_group_model_resources,
     ${JSON.stringify(undo.after_state.state.explicit)}::text::jsonb) frozen
    WHERE edge.gateway_group_id=${groupId} AND edge=frozen`;
			} else {
				await sql`INSERT INTO octafuse_gateway.moonlight_group_model_resources
     (gateway_group_id,gateway_model_id,resource_id,priority,position,weight,enabled)
     SELECT gateway_group_id,gateway_model_id,resource_id,priority,position,weight,enabled
     FROM octafuse_gateway.moonlight_effective_group_model_resources WHERE gateway_group_id=${groupId}`;
			}
			await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET model_routing_enabled=${!rollback},
    policy_version=policy_version+1,updated_at=clock_timestamp() WHERE id=${groupId}`;
		}
		return recordRevision(sql, previous, before, request, confirmation, undo);
	});
}
