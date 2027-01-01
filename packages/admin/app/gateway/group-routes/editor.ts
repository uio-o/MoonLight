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
	site_id?: string;
	provider_id?: string | null;
	account_id?: string;
	upstream_group_id?: string | null;
	resource_kind?: string;
	upstream_group?: string | null;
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
	upstream_protocol?: string;
	enabled: boolean;
	available: boolean;
	unavailable_reason?:
		| "resourceInactive"
		| "supplierInactive"
		| "accountInactive"
		| "upstreamGroupInactive"
		| "credentialMissing"
		| null;
	endpoints: Endpoint[];
};
export type LegacyRoute = {
	id: string;
	model_id: string;
	provider_id: string;
	route_group: string;
	status: string;
	upstream_protocol: string;
	provider_model_name: string;
	provider_kind: string;
	provider_name: string;
	vendor: string;
	display_name: string;
	kind: string;
};
export type Catalog = {
	routes?: LegacyRoute[];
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
	model_ids?: string[];
	billing_mode?: string;
	billing_multiplier?: string;
	break_even_enabled?: boolean;
};
export function resolveLegacyGroups(
	groups: Group[],
	catalog: Catalog,
	options: {
		groupId?: string | null;
		modelIds?: string[];
		resourceId?: string | null;
		providerIds?: string[];
	}
) {
	const { groupId, modelIds = [], resourceId, providerIds = [] } = options;
	const scoped = !!resourceId || providerIds.length > 0;
	if (!groupId && !modelIds.length && !scoped) return [];
	const resources = new Map(catalog.resources.map((resource) => [resource.id, resource]));
	return groups.filter((group) => {
		if (groupId && group.id !== groupId) return false;
		const refs = catalog.references.filter((ref) => {
			if (ref.group_id !== group.id || (resourceId && resourceId !== ref.resource_id)) return false;
			const resource = resources.get(ref.resource_id);
			return (
				!providerIds.length ||
				providerIds.some((id) => resource?.site_id === id || resource?.provider_id === id)
			);
		});
		if (!modelIds.length) return !scoped || !!refs.length;
		return modelIds.every(
			(id) =>
				(!scoped && group.model_ids?.includes(id)) ||
				refs.some((ref) => ref.gateway_model_id === id)
		);
	});
}
export type Draft = Omit<GroupRouteSave, "request_id"> & {
	id: string | null;
	model_routing_enabled?: boolean;
	migrated?: boolean;
	restore_edit?: boolean;
	legacy_resources?: RouteTarget[];
	selection_strategy: string;
	sticky_idle_ttl_seconds: number;
	billing_mode: "model_price" | "upstream_cost";
	break_even_enabled: boolean;
	billing_multiplier: string;
};
export type Receipt = { id: string; policy_version: number };
export type Pending = { body: GroupRouteSave; receipt?: Receipt };
export type CandidateOperation = NonNullable<GroupRouteSave["candidate_operations"]>[number];
export type CandidateCheck = { candidate: CandidateOperation; options: string[] };
export const candidateKey = (model: string, resource: string) => JSON.stringify([model, resource]);
export function candidateOperationsForDraft(
	models: ModelRoute[],
	previousModels: ModelRoute[],
	rememberedCandidates: CandidateOperation[] | undefined,
	persistedTargets: ReadonlySet<string>,
	operation: string
) {
	const previous = new Map(
		previousModels.map((route) => [route.gateway_model_id, new Set(route.targets.map((target) => target.resource_id))])
	);
	const remembered = new Map(
		rememberedCandidates?.map((entry) => [candidateKey(entry.model_id, entry.resource_id), entry.operation])
	);
	return models.flatMap((route) =>
		route.targets.flatMap((target) => {
			const model = route.gateway_model_id;
			const resource = target.resource_id;
			const key = candidateKey(model, resource);
			if (persistedTargets.has(key)) return [];
			const addedFor = remembered.get(key) ?? (previous.get(model)?.has(resource) ? undefined : operation);
			return addedFor ? [{ model_id: model, resource_id: resource, operation: addedFor }] : [];
		})
	);
}
export function filterPersistedCandidates(
	candidates: CandidateOperation[] | undefined,
	persistedTargets: ReadonlySet<string>
) {
	return candidates?.filter((entry) => !persistedTargets.has(candidateKey(entry.model_id, entry.resource_id)));
}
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
		billing_mode,
		billing_multiplier,
		break_even_enabled,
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
		billing_mode,
		billing_multiplier,
		break_even_enabled,
		models,
	};
}
export function matches(saved: Draft, pending: Pending) {
	const { body, receipt } = pending;
	if (!receipt || saved.id !== receipt.id || saved.policy_version !== receipt.policy_version)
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
			body.billing_mode === undefined ? null : input.billing_mode,
			body.billing_multiplier === undefined
				? null
				: input.billing_multiplier
						?.replace(/^0+(?=\d)/, "")
						.replace(/(\.\d*?)0+$/, "$1")
						.replace(/\.$/, ""),
			body.break_even_enabled === undefined ? null : input.break_even_enabled,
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
	if (from < 0 || to < 0 || from >= result.length || to >= result.length) return result;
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
		targets: [...route.targets, { resource_id, priority, weight: 1, enabled: true }],
		tier_strategies: route.targets.length
			? route.tier_strategies
			: {
					...route.tier_strategies,
					[priority]: route.tier_strategies[priority] ?? "weight_priority",
			  },
	} as ModelRoute;
}
export function inheritedStrategy(group: Draft): MoonlightSelectionStrategy {
	return group.selection_strategy === "weighted" || group.selection_strategy === "sticky_priority"
		? group.selection_strategy
		: "priority";
}
export function availableTargets(
	group: Draft,
	route: ModelRoute,
	catalog: Catalog,
	operation: string
) {
	if (!catalog.models.some((model) => model.id === route.gateway_model_id && model.enabled))
		return [];
	const existing = new Set(route.targets.map((target) => target.resource_id));
	const targets = [
		...new Set(
			catalog.mappings
				.filter(
					(mapping) =>
						mapping.gateway_model_id === route.gateway_model_id &&
						mapping.enabled &&
						mapping.available &&
						!existing.has(mapping.resource_id)
				)
				.map((mapping) => mapping.resource_id)
		),
	].map((resource_id) => ({ resource_id, priority: 10, weight: 1, enabled: true }));
	return preview(group, { ...route, targets }, catalog.mappings, operation);
}

export function preview(group: Draft, route: ModelRoute, maps: Mapping[], operation: string) {
	const conversion = route.allow_protocol_conversion ?? group.allow_protocol_conversion;
	const prefer = route.prefer_request_protocol ?? group.prefer_request_protocol;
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
		const choices = eligibleIngresses(group, route, target.resource_id, maps).filter(
			({ entry }) => entry.requestOperation === operation
		);
		const selected = choices.find(({ entry }) => entry.adapter === "passthrough") ?? choices[0];
		if (!selected) continue;
		const { entry, endpoint, mapping } = selected;
		const direct = entry.adapter === "passthrough";
		attempts.set(target.resource_id, {
			resource: target.resource_id,
			model: mapping.upstream_model_name,
			operation: endpoint.operation,
			protocol: endpoint.protocol,
			direct,
			priority: target.priority,
			weight: target.weight,
		});
		candidates.push({
			resourceId: target.resource_id,
			priority: target.priority,
			weight: target.weight,
			enabled: true,
			healthy: true,
			requestProtocols: direct ? [entry.protocol] : [],
			conversionProtocols: direct ? [] : [entry.protocol],
		});
	}
	const requestProtocol =
		candidates[0]?.requestProtocols[0] ?? candidates[0]?.conversionProtocols?.[0];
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

function eligibleIngresses(group: Draft, route: ModelRoute, resource: string, maps: Mapping[]) {
	const conversion = route.allow_protocol_conversion ?? group.allow_protocol_conversion;
	const requireCost = group.break_even_enabled || group.billing_mode === "upstream_cost";
	return maps
		.filter(
			(mapping) =>
				mapping.enabled &&
				mapping.available &&
				mapping.resource_id === resource &&
				mapping.gateway_model_id === route.gateway_model_id
		)
		.flatMap((mapping) =>
			mapping.endpoints
				.filter((endpoint) => endpoint.usable)
				.flatMap((endpoint) =>
					(requireCost ? endpoint.priced : endpoint.entries)
						.filter((entry) => conversion || entry.adapter === "passthrough")
						.map((entry) => ({ mapping, endpoint, entry }))
				)
		);
}

export function checkCandidateOperations(
	group: Draft,
	maps: Mapping[],
	candidates: CandidateOperation[] = []
) {
	const checks = new Map<string, CandidateCheck>();
	if (!candidates.length) return checks;
	const routes = new Map(group.models.map((route) => [route.gateway_model_id, route]));
	const byPair = Map.groupBy(maps, (mapping) => candidateKey(mapping.gateway_model_id, mapping.resource_id));
	for (const candidate of candidates) {
		const { model_id, resource_id } = candidate;
		const route = routes.get(model_id);
		if (!route) continue;
		const key = candidateKey(model_id, resource_id);
		// Save validates new targets even when the target itself is disabled.
		const options = eligibleIngresses(group, route, resource_id, byPair.get(key) ?? []);
		checks.set(key, {
			candidate,
			options: [...new Set(options.map(({ entry }) => entry.requestOperation))],
		});
	}
	return checks;
}

const textOperations = new Set(["chat", "responses", "messages"]);

export function repairCandidateOperations(
	candidates: CandidateOperation[] | undefined,
	checks: ReadonlyMap<string, CandidateCheck>,
	operation: string,
	model?: string,
	resource?: string
) {
	if (!model || !textOperations.has(operation)) return candidates;
	return candidates?.map((candidate) => {
		if (
			candidate.model_id !== model ||
			(resource && resource !== candidate.resource_id) ||
			!textOperations.has(candidate.operation)
		) return candidate;
		const options = checks.get(candidateKey(model, candidate.resource_id))?.options;
		// When several operations are eligible, let the operator choose on the target row.
		return options?.length === 1 && options[0] === operation && candidate.operation !== operation
			? { ...candidate, operation }
			: candidate;
	});
}
export { api, RequestError } from "@/lib/moonlight-api";
export function detail(id: string) {
	return "groups/" + encodeURIComponent(id) + "/routes";
}
