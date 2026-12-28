import {
	planMoonlightResourceAttempts,
	type MoonlightRequestProtocol,
	type MoonlightSelectionStrategy,
	type MoonlightResourceCandidate,
} from "@octafuse/core/moonlight-routing";
import type {
	GroupRouteSave,
	ModelRoute,
	RouteTarget,
} from "@/lib/services/admin/moonlight-group-route-contract";

export type { ModelRoute, RouteTarget };
export type Resource = {
	id: string;
	name: string;
	site: string;
	account: string;
	status: string;
};
type Entry = {
	protocol: MoonlightRequestProtocol;
	requestOperation: string;
	adapter: string;
};
export type Endpoint = {
	source: "mapping_endpoints" | "mapping_operation" | "protocol_default";
	protocol: string;
	operation: string;
	usable: boolean;
	entries: Entry[];
	priced: Entry[];
};
export type Mapping = {
	resource_id: string;
	gateway_model_id: string;
	upstream_model_name: string;
	enabled: boolean;
	available: boolean;
	endpoints: Endpoint[];
};
export type Catalog = {
	models: { id: string; name: string; enabled: boolean }[];
	resources: Resource[];
	mappings: Mapping[];
	references: {
		resource_id: string;
		group_id: string;
		group_name: string;
		gateway_model_id: string;
	}[];
};
export type Group = {
	id: string;
	name: string;
	enabled: boolean;
	policy_version: number;
	model_count: number;
};
export type Draft = Omit<GroupRouteSave, "request_id"> & {
	id: string | null;
	selection_strategy: string;
	sticky_idle_ttl_seconds: number;
	billing_mode: string;
	break_even_enabled: boolean;
	billing_multiplier: string;
};
export type Receipt = { id: string; policy_version: number };
export type Pending = { body: GroupRouteSave; receipt?: Receipt };
export function blank(): Draft {
	return {
		id: null,
		name: "",
		description: null,
		enabled: true,
		policy_version: null,
		prefer_request_protocol: true,
		allow_protocol_conversion: true,
		selection_strategy: "priority",
		sticky_idle_ttl_seconds: 3600,
		billing_mode: "model_price",
		break_even_enabled: false,
		billing_multiplier: "1",
		models: [],
	};
}
export function emptyRoute(gateway_model_id: string): ModelRoute {
	return {
		gateway_model_id,
		prefer_request_protocol: null,
		allow_protocol_conversion: null,
		sticky_enabled: null,
		sticky_idle_ttl_seconds: null,
		tier_strategies: {},
		targets: [],
	};
}
export function payload(draft: Draft, request_id: string): GroupRouteSave {
	const {
		name,
		description,
		enabled,
		policy_version,
		prefer_request_protocol,
		allow_protocol_conversion,
		models,
	} = draft;
	return {
		request_id,
		name: name.trim(),
		description,
		enabled,
		policy_version,
		prefer_request_protocol,
		allow_protocol_conversion,
		models,
	};
}
export function matches(saved: Draft, pending: Pending) {
	const { body, receipt } = pending;
	if (
		!receipt ||
		saved.id !== receipt.id ||
		saved.policy_version !== receipt.policy_version
	)
		return false;
	function normalize(input: GroupRouteSave) {
		const models = input.models
			.map((route) => ({
				gateway_model_id: route.gateway_model_id,
				prefer_request_protocol: route.prefer_request_protocol,
				allow_protocol_conversion: route.allow_protocol_conversion,
				sticky_enabled: route.sticky_enabled,
				sticky_idle_ttl_seconds: route.sticky_idle_ttl_seconds,
				tier_strategies: Object.entries(route.tier_strategies).sort(),
				targets: route.targets
					.map((t) => [t.resource_id, t.priority, t.weight, t.enabled])
					.sort((a, b) => Number(b[1]) - Number(a[1])),
			}))
			.sort((a, b) => a.gateway_model_id.localeCompare(b.gateway_model_id));
		return JSON.stringify([
			input.name,
			input.description,
			input.enabled,
			input.prefer_request_protocol,
			input.allow_protocol_conversion,
			models,
		]);
	}
	return normalize(body) === normalize(payload(saved, body.request_id));
}
export function sorted(targets: RouteTarget[]) {
	return [...targets].sort((a, b) => b.priority - a.priority);
}
export function move(targets: RouteTarget[], from: number, to: number) {
	const result = sorted(targets);
	if (from < 0 || to < 0 || from >= result.length || to >= result.length)
		return result;
	const levels = result.map((t) => t.priority);
	const [target] = result.splice(from, 1);
	result.splice(to, 0, target);
	return result.map((item, i) => ({ ...item, priority: levels[i] }));
}
export function addTarget(route: ModelRoute, resource_id: string) {
	const priority =
		sorted(route.targets).at(-1)?.priority ??
		Math.max(10, ...Object.keys(route.tier_strategies).map(Number));
	return {
		...route,
		targets: [
			...route.targets,
			{ resource_id, priority, weight: 1, enabled: true },
		],
		tier_strategies: {
			...route.tier_strategies,
			[priority]: route.tier_strategies[priority] ?? "weight_priority",
		},
	} as ModelRoute;
}
export function inheritedStrategy(group: Draft): MoonlightSelectionStrategy {
	return group.selection_strategy === "weighted" ||
		group.selection_strategy === "sticky_priority"
		? group.selection_strategy
		: "priority";
}
export function preview(
	group: Draft,
	route: ModelRoute,
	maps: Mapping[],
	operation: string
) {
	const conversion =
		route.allow_protocol_conversion ?? group.allow_protocol_conversion;
	const prefer = route.prefer_request_protocol ?? group.prefer_request_protocol;
	const requireCost =
		group.break_even_enabled || group.billing_mode === "upstream_cost";
	const candidates: MoonlightResourceCandidate[] = [];
	const attempts = new Map<
		string,
		{
			resource: string;
			model: string;
			operation: string;
			protocol: string;
			direct: boolean;
			priority: number;
			weight: number;
		}
	>();
	for (const target of sorted(route.targets)) {
		if (!target.enabled || target.weight <= 0) continue;
		const choices = maps
			.filter(
				(m) =>
					m.enabled &&
					m.available &&
					m.resource_id === target.resource_id &&
					m.gateway_model_id === route.gateway_model_id
			)
			.flatMap((m) =>
				m.endpoints
					.filter((e) => e.usable)
					.flatMap((e) =>
						(requireCost ? e.priced : e.entries)
							.filter((entry) => entry.requestOperation === operation)
							.map((entry) => ({
								requestProtocol: entry.protocol,
								resource: target.resource_id,
								priority: target.priority,
								weight: target.weight,
								model: m.upstream_model_name,
								operation: e.operation,
								protocol: e.protocol,
								direct: entry.adapter === "passthrough",
							}))
					)
			);
		const selected =
			choices.find((c) => c.direct) ?? (conversion ? choices[0] : undefined);
		if (!selected) continue;
		attempts.set(target.resource_id, selected);
		candidates.push({
			resourceId: target.resource_id,
			priority: target.priority,
			weight: target.weight,
			enabled: true,
			healthy: true,
			requestProtocols: selected.direct ? [selected.requestProtocol] : [],
			conversionProtocols: selected.direct ? [] : [selected.requestProtocol],
		});
	}
	const requestProtocol =
		candidates[0]?.requestProtocols[0] ??
		candidates[0]?.conversionProtocols?.[0];
	if (!requestProtocol) return [];
	return planMoonlightResourceAttempts(candidates, {
		requestProtocol,
		preferRequestProtocol: prefer,
		allowProtocolConversion: conversion,
		strategy: inheritedStrategy(group),
		tierStrategies: route.tier_strategies,
		affinityKey: "",
		preview: true,
	}).map((candidate) => attempts.get(candidate.resourceId)!);
}
export class RequestError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
		readonly requestId?: string
	) {
		super(message);
	}
	confirmedRejection(requestId: string) {
		if (this.requestId !== requestId) return;
		if (this.status === 409 && this.code === "group_route_version_conflict")
			return "version";
		if (
			[400, 404, 409].includes(this.status) &&
			this.code === "group_route_save_rejected"
		)
			return "rejected";
	}
}
export async function api<T>(
	path: string,
	method = "GET",
	body?: GroupRouteSave
): Promise<T> {
	const response = await fetch("/api/admin/moonlight/" + path, {
		method,
		cache: "no-store",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const result = (await response.json()) as {
		success: boolean;
		message?: string;
		code?: string;
		request_id?: string;
		data: T;
	};
	if (!response.ok || !result.success || !result.data)
		throw new RequestError(
			result.message ?? String(response.status),
			response.status,
			result.code,
			result.request_id
		);
	return result.data;
}
export function detail(id: string) {
	return "groups/" + encodeURIComponent(id) + "/routes";
}
