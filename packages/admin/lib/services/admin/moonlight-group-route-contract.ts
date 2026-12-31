import { MOONLIGHT_TIER_STRATEGIES, validateMoonlightGatewayGroupInput, type MoonlightTierStrategy } from "@octafuse/core/moonlight-routing";
import { mappingOperations } from "@/lib/moonlight-mapping-operations";
import { badRequest } from "./errors";

export type TierStrategy = MoonlightTierStrategy;

export interface RouteTarget {
	resource_id: string;
	priority: number;
	weight: number;
	enabled: boolean;
}

export interface ModelRoute {
	gateway_model_id: string;
	prefer_request_protocol: boolean | null;
	allow_protocol_conversion: boolean | null;
	sticky_enabled: boolean | null;
	sticky_idle_ttl_seconds: number | null;
	tier_strategies: Record<string, TierStrategy>;
	targets: RouteTarget[];
}

export interface GroupRouteSave {
	request_id: string;
	clear_models?: boolean;
	candidate_operations?: { model_id: string; resource_id: string; operation: string }[];
	policy_version: number | null;
	name: string;
	description: string | null;
	enabled: boolean;
	prefer_request_protocol: boolean;
	allow_protocol_conversion: boolean;
	billing_mode?: "model_price" | "upstream_cost";
	billing_multiplier?: string;
	break_even_enabled?: boolean;
	models: ModelRoute[];
}

function object(input: unknown, fields?: string[]) {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw badRequest("Expected an object");
	const value = input as Record<string, unknown>;
	if (fields && Object.keys(value).some((key) => !fields.includes(key)))
		throw badRequest("Unknown route configuration field");
	return value;
}

function integer(input: unknown, min: number, max: number, field: string) {
	if (
		typeof input !== "number" ||
		!Number.isInteger(input) ||
		input < min ||
		input > max
	)
		throw badRequest("Invalid " + field);
	return input;
}

function nullableBoolean(input: unknown, field: string) {
	if (input === null || input === undefined) return null;
	if (typeof input !== "boolean") throw badRequest("Invalid " + field);
	return input;
}

function reference(input: unknown, seen: Set<string>) {
	if (
		typeof input !== "string" ||
		!input ||
		input !== input.trim() ||
		input.length > 256 ||
		input.includes("\0")
	) {
		throw badRequest("Invalid model or resource ID");
	}
	if (seen.has(input))
		throw badRequest("Duplicate model or resource in the same route");
	seen.add(input);
	return input;
}

function parseModelRoute(input: unknown, seen: Set<string>): ModelRoute {
	const model = object(input, [
		"gateway_model_id",
		"prefer_request_protocol",
		"allow_protocol_conversion",
		"sticky_enabled",
		"sticky_idle_ttl_seconds",
		"tier_strategies",
		"targets",
	]);
	if (!Array.isArray(model.targets) || model.targets.length > 1000)
		throw badRequest("Invalid targets");
	const resources = new Set<string>();
	const targets = model.targets
		.map((input): RouteTarget => {
			const target = object(input, [
				"resource_id",
				"priority",
				"weight",
				"enabled",
			]);
			return {
				resource_id: reference(target.resource_id, resources),
				priority: integer(target.priority, 0, 2147483647, "priority"),
				weight: integer(target.weight, 1, 2147483647, "weight"),
				enabled: nullableBoolean(target.enabled, "enabled") ?? true,
			};
		})
		.sort((left, right) => right.priority - left.priority);
	const entries = Object.entries(object(model.tier_strategies ?? {}));
	if (entries.length > 1000) throw badRequest("Too many tiers");
	const tier_strategies: ModelRoute["tier_strategies"] = {};
	for (const [key, strategy] of entries) {
		if (
			!/^(0|[1-9]\d{0,9})$/.test(key) ||
			Number(key) > 2147483647 ||
			!MOONLIGHT_TIER_STRATEGIES.includes(strategy as TierStrategy)
		) {
			throw badRequest("Invalid tier strategy");
		}
		tier_strategies[key] = strategy as TierStrategy;
	}
	return {
		gateway_model_id: reference(model.gateway_model_id, seen),
		prefer_request_protocol: nullableBoolean(
			model.prefer_request_protocol,
			"prefer_request_protocol"
		),
		allow_protocol_conversion: nullableBoolean(
			model.allow_protocol_conversion,
			"allow_protocol_conversion"
		),
		sticky_enabled: nullableBoolean(model.sticky_enabled, "sticky_enabled"),
		sticky_idle_ttl_seconds:
			model.sticky_idle_ttl_seconds == null
				? null
				: integer(model.sticky_idle_ttl_seconds, 1, 86400, "sticky expiry"),
		tier_strategies,
		targets,
	};
}

export function parseGroupRouteSave(
	input: unknown,
	editing: boolean
): GroupRouteSave {
	const { request_id, policy_version, models, candidate_operations, clear_models, ...settings } = object(input, [
		"request_id",
		"clear_models",
		"candidate_operations",
		"policy_version",
		"models",
		"billing_mode",
		"billing_multiplier",
		"break_even_enabled",
		"name",
		"description",
		"enabled",
		"prefer_request_protocol",
		"allow_protocol_conversion",
	]);
	if (
		typeof request_id !== "string" ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
			request_id
		)
	) {
		throw badRequest("Invalid request ID");
	}
	const { billing_mode, billing_multiplier, break_even_enabled, ...routing } = settings;
	if (billing_mode !== undefined && billing_mode !== "model_price" && billing_mode !== "upstream_cost")
		throw badRequest("Invalid billing mode");
	if (billing_multiplier !== undefined && (typeof billing_multiplier !== "string" || !/^\d{1,10}(?:\.\d{1,8})?$/.test(billing_multiplier)))
		throw badRequest("Invalid billing multiplier");
	if (break_even_enabled !== undefined && typeof break_even_enabled !== "boolean")
		throw badRequest("Invalid break-even switch");
	const group = validateMoonlightGatewayGroupInput(routing);
	if (!group.ok) throw badRequest(group.message);
	const {
		name,
		description,
		enabled,
		prefer_request_protocol,
		allow_protocol_conversion,
	} = group.value;
	if (
		name.includes("\0") ||
		(description && (description.length > 4000 || description.includes("\0")))
	)
		throw badRequest("Invalid group details");
	if (!Array.isArray(models) || models.length > 1000)
		throw badRequest("Invalid model routes");
	if (!editing && policy_version != null)
		throw badRequest("Version is only available for existing groups");
	if (clear_models !== undefined && (clear_models !== true || !editing || models.length)) throw badRequest("Invalid clear models confirmation");
	const seen = new Set<string>();
	const routes = models.map((model) => parseModelRoute(model, seen));
	const pairs = new Set(routes.flatMap(route => route.targets.map(target => JSON.stringify([route.gateway_model_id, target.resource_id]))));
	let operations: GroupRouteSave["candidate_operations"];
	if (candidate_operations !== undefined) {
		if (!Array.isArray(candidate_operations) || candidate_operations.length > 5000) throw badRequest("Invalid candidate operations");
		operations = candidate_operations.map(entry => {
			const { model_id, resource_id, operation } = object(entry, ["model_id", "resource_id", "operation"]);
			if (typeof model_id !== "string" || typeof resource_id !== "string" || typeof operation !== "string" ||
				!Object.values(mappingOperations).flat().some(item => item === operation) ||
				!pairs.delete(JSON.stringify([model_id, resource_id]))) throw badRequest("Invalid candidate operation");
			return { model_id, resource_id, operation };
		});
	}
	if (routes.reduce((total, model) => total + model.targets.length, 0) > 5000)
		throw badRequest("Too many resource targets");
	return {
		request_id: request_id.toLowerCase(),
		...(clear_models === true && { clear_models: true }),
		candidate_operations: operations,
		policy_version: editing
			? integer(policy_version, 1, 2147483647, "policy version")
			: null,
		name,
		description,
		enabled,
		prefer_request_protocol,
		allow_protocol_conversion,
		billing_mode,
		billing_multiplier,
		break_even_enabled,
		models: routes,
	};
}
