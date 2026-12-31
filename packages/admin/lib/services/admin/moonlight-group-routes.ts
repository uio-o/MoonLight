import {
	moonlightAvailableIngresses,
	moonlightEndpoints,
	usableMoonlightEndpoints,
	PROVIDER_IMPORT_PENDING_API_KEY,
	type GatewayRepositories,
} from "@octafuse/core";
import type { TransactionSql } from "postgres";
import { AdminServiceError, conflict, notFound } from "./errors";
import {
	parseGroupRouteSave,
	type GroupRouteSave,
} from "./moonlight-group-route-contract";

type PgClient = Extract<GatewayRepositories["client"], { driver: "postgres" }>;

function mappingRows(sql: TransactionSql, resourceIds?: string[], modelIds?: string[]) {
	const scope = resourceIds && modelIds ? sql`WHERE m.enabled AND m.resource_id IN ${sql(resourceIds)} AND m.gateway_model_id IN ${sql(modelIds)}` : sql``;
	return sql`SELECT m.resource_id, m.gateway_model_id, m.upstream_model_name, m.upstream_protocol, m.enabled,
			m.capabilities AS mapping_capabilities, p.id AS provider_id, p.endpoints,
			COALESCE(m.upstream_pricing_profile, catalog.pricing_profile) AS price,
			CASE WHEN r.status <> 'active' THEN 'resourceInactive'
				WHEN site.status <> 'active' OR p.status <> 'active' THEN 'supplierInactive'
				WHEN a.status <> 'active' THEN 'accountInactive'
				WHEN r.upstream_group_id IS NOT NULL AND ug.status IS DISTINCT FROM 'active' THEN 'upstreamGroupInactive'
				WHEN COALESCE(btrim(CASE WHEN rc.resource_id IS NULL THEN p.api_key ELSE rc.api_key END), '') IN ('', ${PROVIDER_IMPORT_PENDING_API_KEY}) THEN 'credentialMissing'
			END AS unavailable_reason,
			(r.status = 'active' AND site.status = 'active' AND p.status = 'active' AND a.status = 'active'
			AND (r.upstream_group_id IS NULL OR ug.status = 'active')
			AND btrim(CASE WHEN rc.resource_id IS NULL THEN p.api_key ELSE rc.api_key END) NOT IN ('', ${PROVIDER_IMPORT_PENDING_API_KEY})) AS available
			FROM octafuse_gateway.moonlight_resource_model_mappings m
			JOIN octafuse_gateway.moonlight_resources r ON r.id = m.resource_id
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			JOIN octafuse_gateway.providers site ON site.id = a.provider_id
			LEFT JOIN octafuse_gateway.moonlight_upstream_groups ug ON ug.id = r.upstream_group_id
			LEFT JOIN octafuse_gateway.moonlight_resource_credentials rc ON rc.resource_id = r.id
			LEFT JOIN octafuse_gateway.providers p ON p.id = COALESCE(r.credential_ref, CASE WHEN rc.resource_id IS NOT NULL THEN a.provider_id END)
			LEFT JOIN octafuse_gateway.models catalog ON catalog.id = m.upstream_model_name
			${scope}
			ORDER BY m.created_at, m.id`;
}

export async function readGroupRouteCatalog(client: PgClient) {
	return client.raw.begin(
		"isolation level repeatable read read only",
		async (sql) => {
			const models =
				await sql`SELECT id, name, enabled FROM octafuse_gateway.moonlight_gateway_models ORDER BY name, id`;
			const resources =
				await sql`SELECT r.id, r.name, p.id AS site_id, p.name AS site, a.name AS account, ug.name AS upstream_group, r.status, r.resource_kind
			FROM octafuse_gateway.moonlight_resources r
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			JOIN octafuse_gateway.providers p ON p.id = a.provider_id
			LEFT JOIN octafuse_gateway.moonlight_upstream_groups ug ON ug.id = r.upstream_group_id
			WHERE EXISTS (SELECT 1 FROM octafuse_gateway.moonlight_resource_model_mappings m WHERE m.resource_id = r.id)
				OR EXISTS (SELECT 1 FROM octafuse_gateway.moonlight_effective_group_model_resources gr WHERE gr.resource_id = r.id)
			ORDER BY p.name, a.name, r.name, r.id`;
			const rows = await mappingRows(sql);
			const mappings = rows.map((row) => {
				const {
					resource_id,
					gateway_model_id,
					upstream_model_name,
					upstream_protocol,
					enabled,
					available,
				} = row;
				const endpoints = moonlightEndpoints({
					upstream_model_name,
					upstream_protocol,
					mapping_capabilities: row.mapping_capabilities,
				});
				return {
					resource_id,
					gateway_model_id,
					upstream_model_name,
					upstream_protocol,
					enabled,
					available: available === true,
					unavailable_reason: row.unavailable_reason,
					endpoints: endpoints.map((endpoint) => ({
						source: endpoint.source,
						protocol: endpoint.protocol,
						operation: endpoint.operation,
						usable:
							!!row.provider_id &&
							!!usableMoonlightEndpoints(
								{ endpoints: row.endpoints },
								row.provider_id,
								endpoint
							),
						entries: moonlightAvailableIngresses(
							endpoint,
							true,
							false,
							row.price
						),
						priced: moonlightAvailableIngresses(
							endpoint,
							true,
							true,
							row.price
						),
					})),
				};
			});
			const references =
				await sql`SELECT DISTINCT gr.resource_id, g.id AS group_id, g.name AS group_name, gr.gateway_model_id
			FROM octafuse_gateway.moonlight_effective_group_model_resources gr
			JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = gr.gateway_group_id
			ORDER BY g.name, g.id, gr.gateway_model_id, gr.resource_id`;
			return { models, resources, mappings, references };
		}
	);
}

function eligibleForSave(model: GroupRouteSave["models"][number], groupAllowsConversion: boolean, requireCost: boolean,
	operation: string, rows: Awaited<ReturnType<typeof mappingRows>>[number][]) {
	const allowConversion = model.allow_protocol_conversion ?? groupAllowsConversion;
	return rows.some(row => row.gateway_model_id === model.gateway_model_id && row.available === true &&
		row.provider_id && moonlightEndpoints({ upstream_model_name: row.upstream_model_name, upstream_protocol: row.upstream_protocol,
			mapping_capabilities: row.mapping_capabilities }).some(endpoint =>
			usableMoonlightEndpoints({ endpoints: row.endpoints }, row.provider_id, endpoint) &&
			moonlightAvailableIngresses(endpoint, allowConversion, requireCost, row.price).some(entry => entry.requestOperation === operation)));
}

async function snapshot(sql: TransactionSql, id: string) {
	const [group] =
		await sql`SELECT id, name, description, enabled, model_routing_enabled, policy_version,
		selection_strategy, prefer_request_protocol, allow_protocol_conversion, sticky_idle_ttl_seconds,
		billing_mode, billing_multiplier, break_even_enabled
		FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${id}`;
	if (!group) throw notFound("Gateway group not found");
	const models =
		await sql`SELECT gm.gateway_model_id, gm.prefer_request_protocol, gm.allow_protocol_conversion,
		gm.sticky_enabled, gm.sticky_idle_ttl_seconds, gm.tier_strategies
		FROM octafuse_gateway.moonlight_group_models gm
		JOIN octafuse_gateway.moonlight_gateway_models m ON m.id = gm.gateway_model_id
		WHERE gm.gateway_group_id = ${id} ORDER BY m.name, m.id`;
	const resources =
		await sql`SELECT gateway_model_id, resource_id, priority, position, weight, enabled
		FROM octafuse_gateway.moonlight_effective_group_model_resources WHERE gateway_group_id = ${id}
		ORDER BY priority DESC, position, resource_id`;
	const byModel = Map.groupBy(resources, (edge) => edge.gateway_model_id);
	return {
		...group,
		models: models.map((model) => ({
			...model,
			gateway_model_id: model.gateway_model_id as string,
			targets: (byModel.get(model.gateway_model_id) ?? []).map((edge) => ({
				resource_id: edge.resource_id,
				priority: edge.priority,
				weight: edge.weight,
				enabled: edge.enabled,
			})),
		})),
	};
}

export function readGroupRoute(client: PgClient, id: string) {
	return client.raw.begin("isolation level repeatable read read only", (sql) =>
		snapshot(sql, id)
	);
}

async function replaceRoutes(
	sql: TransactionSql,
	groupId: string,
	models: GroupRouteSave["models"]
) {
	await sql`DELETE FROM octafuse_gateway.moonlight_group_models WHERE gateway_group_id = ${groupId}`;
	await sql`INSERT INTO octafuse_gateway.moonlight_group_models (gateway_group_id, gateway_model_id,
		prefer_request_protocol, allow_protocol_conversion, sticky_enabled, sticky_idle_ttl_seconds, tier_strategies)
		SELECT ${groupId}, gateway_model_id, prefer_request_protocol, allow_protocol_conversion,
		sticky_enabled, sticky_idle_ttl_seconds, tier_strategies
		FROM jsonb_to_recordset(${JSON.stringify(
			models
		)}::text::jsonb) AS m(gateway_model_id text, prefer_request_protocol boolean,
			allow_protocol_conversion boolean, sticky_enabled boolean, sticky_idle_ttl_seconds int, tier_strategies jsonb)`;
	const edges = models.flatMap((model) =>
		model.targets.map((target, position) => ({
			...target,
			position,
			gateway_model_id: model.gateway_model_id,
		}))
	);
	await sql`INSERT INTO octafuse_gateway.moonlight_group_model_resources
		(gateway_group_id, gateway_model_id, resource_id, priority, position, weight, enabled)
		SELECT ${groupId}, gateway_model_id, resource_id, priority, position, weight, enabled
		FROM jsonb_to_recordset(${JSON.stringify(
			edges
		)}::text::jsonb) AS r(gateway_model_id text, resource_id text,
			priority int, position int, weight int, enabled boolean)`;
	// The retired projection is no longer a source of references or implicit models.
	await sql`DELETE FROM octafuse_gateway.moonlight_gateway_group_resources WHERE gateway_group_id = ${groupId}`;
}

// Only emit this after checking the receipt under the request lock.
export class GroupRouteSaveRejection extends AdminServiceError {
	constructor(
		public override status: 400 | 404 | 409,
		message: string,
		readonly requestId: string,
		readonly code:
			| "group_route_save_rejected"
			| "group_route_version_conflict" = "group_route_save_rejected"
	) {
		super(status, message);
	}
}

export async function saveGroupRoute(
	client: PgClient,
	actor: string,
	id: string | null,
	input: unknown
) {
	const { request_id: requestId, candidate_operations: operations, ...body } = parseGroupRouteSave(
		input,
		id !== null
	);
	const payload = JSON.stringify({ id, ...body, ...(operations && { candidate_operations: operations }) });
	return client.raw.begin(async (sql) => {
		await sql`SELECT pg_advisory_xact_lock(hashtextextended(${requestId}, 0))`;
		const [receipt] = await sql`SELECT group_id, policy_version,
			(actor_id = ${actor} AND request_body = ${payload}::text::jsonb) AS matches
			FROM octafuse_gateway.moonlight_group_route_receipts WHERE request_id = ${requestId}::uuid`;
		if (receipt) {
			if (!receipt.matches) throw conflict("Request ID already used");
			return {
				id: receipt.group_id as string,
				policy_version: receipt.policy_version as number,
			};
		}

		// Use the same resource → model lock order as supplier mapping writes.
		const resourceIds = [
			...new Set(
				body.models.flatMap((model) =>
					model.targets.map((target) => target.resource_id)
				)
			),
		];
		const modelIds = body.models.map((model) => model.gateway_model_id);
		if (resourceIds.length) {
			const locked =
				await sql`SELECT id FROM octafuse_gateway.moonlight_resources
				WHERE id IN ${sql(resourceIds)} ORDER BY id FOR SHARE`;
			if (locked.length !== resourceIds.length)
				throw new GroupRouteSaveRejection(
					409,
					"A selected resource was removed. Remove it from the draft and retry.",
					requestId
				);
		}
		const models = modelIds.length
			? await sql`SELECT id, enabled FROM octafuse_gateway.moonlight_gateway_models
			WHERE id IN ${sql(modelIds)} ORDER BY id FOR SHARE`
			: [];
		const groupId = id ?? crypto.randomUUID();
		let before = null;
		let billingMode = body.billing_mode;
		let breakEven = body.break_even_enabled;
		if (id !== null) {
			const [row] = await sql<{
				policy_version: number;
				billing_mode: NonNullable<GroupRouteSave["billing_mode"]>;
				break_even_enabled: boolean;
			}[]>`SELECT policy_version, billing_mode, break_even_enabled
				FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${id} FOR UPDATE`;
			if (!row)
				throw new GroupRouteSaveRejection(
					404,
					"Gateway group not found",
					requestId
				);
			if (row.policy_version !== body.policy_version)
				throw new GroupRouteSaveRejection(
					409,
					"Group configuration changed. Reload and compare your draft.",
					requestId,
					"group_route_version_conflict"
				);
			// Omitted fields on PUT preserve the settings from the locked group row.
			billingMode ??= row.billing_mode;
			breakEven ??= row.break_even_enabled;
			before = await snapshot(sql, id);
		}
		const previous = new Map(
			before?.models.map((model) => [
				model.gateway_model_id,
				new Set(model.targets.map((edge) => edge.resource_id)),
			])
		);
		if (
			models.length !== modelIds.length ||
			models.some((model) => !model.enabled && !previous.has(model.id))
		) {
			throw new GroupRouteSaveRejection(
				400,
				"Only existing, enabled gateway models may be added",
				requestId
			);
		}
		const candidatesForSave = operations?.length && resourceIds.length ? await mappingRows(sql, resourceIds, modelIds) : [];
		const mapped = resourceIds.length
			? await sql`SELECT resource_id, gateway_model_id
			FROM octafuse_gateway.moonlight_resource_model_mappings WHERE enabled
			AND resource_id IN ${sql(resourceIds)} AND gateway_model_id IN ${sql(
					modelIds
			  )} FOR SHARE`
			: [];
		const mappedByModel = Map.groupBy(
			mapped,
			(mapping) => mapping.gateway_model_id
		);
		const byResource = Map.groupBy(candidatesForSave, mapping => mapping.resource_id);
		const operationsByPair = new Map(operations?.map(entry => [JSON.stringify([entry.model_id, entry.resource_id]), entry.operation]));
		const requireCost = breakEven === true || billingMode === "upstream_cost";
		for (const model of body.models) {
			const candidates = new Set(
				mappedByModel
					.get(model.gateway_model_id)
					?.map((mapping) => mapping.resource_id)
			);
			if (
				model.targets.some(target => {
					if (previous.get(model.gateway_model_id)?.has(target.resource_id)) return false;
					const operation = operationsByPair.get(JSON.stringify([model.gateway_model_id, target.resource_id]));
					return !candidates.has(target.resource_id) || (operation && !eligibleForSave(
						model, body.allow_protocol_conversion, requireCost, operation, byResource.get(target.resource_id) ?? []
					));
				})
			) {
				throw new GroupRouteSaveRejection(
					400,
					operations?.length ? "A new resource must still be available for the selected model and request operation" : "A new resource must have an enabled mapping for the selected model",
					requestId
				);
			}
		}

		const {
			name,
			description,
			enabled,
			prefer_request_protocol,
			allow_protocol_conversion,
		} = body;
		const [saved] = await (id === null
			? sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups
				(id, name, description, enabled, prefer_request_protocol, allow_protocol_conversion, model_routing_enabled,
				 billing_mode, billing_multiplier, break_even_enabled)
				VALUES (${groupId}, ${name}, ${description}, ${enabled}, ${prefer_request_protocol}, ${allow_protocol_conversion}, TRUE,
				 ${body.billing_mode ?? "model_price"}, ${body.billing_multiplier ?? "1"}, ${body.break_even_enabled ?? false})
				RETURNING policy_version`
			: sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET name = ${name}, description = ${description}, enabled = ${enabled},
				prefer_request_protocol = ${prefer_request_protocol}, allow_protocol_conversion = ${allow_protocol_conversion},
				billing_mode = COALESCE(${body.billing_mode ?? null}, billing_mode),
				billing_multiplier = COALESCE(${body.billing_multiplier ?? null}, billing_multiplier),
				break_even_enabled = COALESCE(${body.break_even_enabled ?? null}, break_even_enabled),
				model_routing_enabled = TRUE, policy_version = policy_version + 1, updated_at = NOW()
				WHERE id = ${groupId} RETURNING policy_version`
		).catch((error: unknown) => {
			const pg = error as { code?: string; constraint_name?: string };
			if (
				pg?.code === "23505" &&
				pg.constraint_name === "moonlight_gateway_groups_name_key"
			)
				throw new GroupRouteSaveRejection(
					409,
					"Group name already exists",
					requestId
				);
			throw error;
		});
		await replaceRoutes(sql, groupId, body.models);
		const after = await snapshot(sql, groupId);
		await sql`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs
			(id, actor_id, action, subject_type, subject_id, before_state, after_state)
			VALUES (${crypto.randomUUID()}, ${actor}, 'gateway.group.routes.save', 'gateway_group', ${groupId},
				${before ? JSON.stringify(before) : null}::text::jsonb, ${JSON.stringify(
			after
		)}::text::jsonb)`;
		await sql`INSERT INTO octafuse_gateway.moonlight_group_route_receipts (request_id, actor_id, group_id, policy_version, request_body)
			VALUES (${requestId}::uuid, ${actor}, ${groupId}, ${saved.policy_version}, ${payload}::text::jsonb)`;
		return { id: groupId, policy_version: saved.policy_version as number };
	});
}
