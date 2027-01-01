import { planMoonlightResourceAttempts } from "@octafuse/core/moonlight-routing";
import test from "node:test";
import { legacySelection } from "./legacy";
import assert from "node:assert/strict";
import {
	blank,
	candidateKey,
	candidateOperationsForDraft,
	checkCandidateOperations,
	emptyRoute,
	filterPersistedCandidates,
	preview,
	repairCandidateOperations,
	resolveLegacyGroups,
	type Catalog,
	type Group,
	type Mapping,
} from "./editor";

test("repairs only incompatible text operations in the selected preview scope", () => {
	const group = blank();
	group.allow_protocol_conversion = false;
	const chat = emptyRoute("chat-model");
	const other = emptyRoute("other-model");
	group.models = [chat, other];
	const candidate = (model_id: string, resource_id: string, operation: string) => ({ model_id, resource_id, operation });
	const candidates = [
		candidate(chat.gateway_model_id, "primary", "responses"),
		candidate(chat.gateway_model_id, "backup", "responses"),
		candidate(chat.gateway_model_id, "mixed", "responses"),
		candidate(chat.gateway_model_id, "image", "images.generations"),
		candidate(chat.gateway_model_id, "mixed-media", "responses"),
		candidate(chat.gateway_model_id, "mixed-text", "responses"),
		candidate(other.gateway_model_id, "primary", "responses"),
	];
	const protocols = {
		chat: "openai-chat",
		responses: "openai-responses",
		messages: "anthropic-messages",
		"images.generations": "openai-images",
	} as const;
	const maps = candidates.map(({ model_id, resource_id }): Mapping => {
		const nativeByResource: Partial<Record<string, (keyof typeof protocols)[]>> = {
			image: ["images.generations"],
			"mixed-media": ["images.generations", "chat"],
			"mixed-text": ["messages", "chat"],
			mixed: ["chat", "responses"],
		};
		const native = nativeByResource[resource_id] ?? ["chat"];
		return {
			gateway_model_id: model_id, resource_id, upstream_model_name: resource_id,
			enabled: true, available: true,
			endpoints: [{
				protocol: "openai", operation: "chat", usable: true, source: "mapping_endpoints",
				entries: [
					...native.map(requestOperation => ({ protocol: protocols[requestOperation], requestOperation, adapter: "passthrough" })),
					{ protocol: "openai-responses", requestOperation: "responses", adapter: "bridge" },
				],
				priced: [],
			}],
		};
	});
	for (const route of group.models) {
		route.targets = candidates.filter(item => item.model_id === route.gateway_model_id).map(({ resource_id }, index) => ({
			resource_id, priority: 10 - index, weight: index + 1, enabled: index === 0,
		}));
	}
	const checks = checkCandidateOperations(group, maps, candidates);
	const repaired = repairCandidateOperations(candidates, checks, "chat", chat.gateway_model_id)!;
	assert.deepEqual(repaired.map(item => item.operation), ["chat", "chat", ...candidates.slice(2).map(item => item.operation)]);
	assert.equal(candidates[0].operation, "responses");
	assert.equal(candidates[1].operation, "responses");
	assert.deepEqual(repairCandidateOperations(candidates, checks, "chat", chat.gateway_model_id, "backup")?.map(item => item.operation),
		["responses", "chat", ...candidates.slice(2).map(item => item.operation)]);
	assert.deepEqual(repairCandidateOperations(repaired, checkCandidateOperations(group, maps, repaired), "responses", chat.gateway_model_id), repaired);
	assert.deepEqual(repairCandidateOperations(candidates, checks, "images.generations", chat.gateway_model_id), candidates);
	assert.deepEqual(checkCandidateOperations({ ...group, break_even_enabled: true }, maps, candidates).get(candidateKey(chat.gateway_model_id, "primary"))?.options, []);
	chat.allow_protocol_conversion = true;
	const override = checkCandidateOperations(group, maps, candidates);
	assert.deepEqual(repairCandidateOperations(candidates, override, "chat", chat.gateway_model_id), candidates);
});

test("legacy route links resolve only exact group, model, and resource references", () => {
	const groups: Group[] = [
		{ id: "g1", name: "One", enabled: true, policy_version: 1, model_count: 1 },
		{ id: "g2", name: "Two", enabled: true, policy_version: 1, model_count: 1 },
	];
	const catalog = {
		models: [],
		resources: [],
		mappings: [],
		references: [
			{ resource_id: "r1", group_id: "g1", group_name: "One", gateway_model_id: "m1" },
			{ resource_id: "r1", group_id: "g1", group_name: "One", gateway_model_id: "m2" },
			{ resource_id: "r2", group_id: "g2", group_name: "Two", gateway_model_id: "m1" },
		],
	} satisfies Catalog;
	assert.deepEqual(
		resolveLegacyGroups(groups, catalog, { groupId: "g2" }).map((group) => group.id),
		["g2"]
	);
	assert.deepEqual(
		resolveLegacyGroups(groups, catalog, { modelIds: ["m1"] }).map((group) => group.id),
		["g1", "g2"]
	);
	assert.deepEqual(
		resolveLegacyGroups(groups, catalog, { modelIds: ["m1", "m2"] }).map((group) => group.id),
		["g1"]
	);
	assert.deepEqual(
		resolveLegacyGroups(groups, catalog, { modelIds: ["m1"], resourceId: "r2" }).map(
			(group) => group.id
		),
		["g2"]
	);
	assert.deepEqual(resolveLegacyGroups(groups, catalog, { groupId: "deleted" }), []);
	assert.deepEqual(resolveLegacyGroups(groups, catalog, { groupId: "g2", modelIds: ["m2"] }), []);
	const siteCatalog = {
		...catalog,
		resources: [
			{ id: "r2", site_id: "p", site: "site", name: "alias", account: "a", status: "active" },
		],
	};
	assert.deepEqual(
		resolveLegacyGroups(groups, siteCatalog, { providerIds: ["p"], modelIds: ["m1"] }),
		[groups[1]]
	);
	assert.deepEqual(
		resolveLegacyGroups(groups, siteCatalog, { providerIds: ["r2"], modelIds: ["m1"] }),
		[]
	);
});

test("legacy bookmarks disambiguate resources and preserve route identity", () => {
	const groups = [{ id: "g", name: "same name", enabled: true, policy_version: 1, model_count: 1 }];
	const ids = ["a", "b"];
	const catalog: Catalog = {
		models: [{ id: "m", name: "M", enabled: true }],
		resources: ids.map((id) => ({
			id,
			site_id: "site",
			name: id,
			account: "acct",
			site: "supplier",
			status: "active",
		})),
		references: ids.map((resource_id) => ({
			group_id: "g",
			group_name: "same name",
			gateway_model_id: "m",
			resource_id,
		})),
		mappings: ids.map((resource_id) => ({
			resource_id,
			gateway_model_id: "m",
			upstream_model_name: resource_id,
			upstream_protocol: "openai",
			enabled: true,
			available: true,
			endpoints: [],
		})),
		routes: [
			{
				id: "old",
				model_id: "m",
				provider_id: "site",
				route_group: "default",
				status: "active",
				upstream_protocol: "openai",
				provider_model_name: "b",
				provider_kind: "openai",
				provider_name: "supplier",
				vendor: "other",
				display_name: "M",
				kind: "chat",
			},
		],
	};
	const resolve = (query: string) => legacySelection(new URLSearchParams(query), groups, catalog);
	assert.equal(resolve("model_id=m").automatic, false);
	assert.equal(resolve("model_id=m&provider_id=site").choices.length, 2);
	assert.equal(resolve("model_id=m&provider_id=a").choices.length, 0);
	assert.equal(
		resolve("source=log&group_id=deleted&model_id=m&route_group=same+name").choices.length,
		0
	);
	assert.equal(resolve("source=log&group_id=g&model_id=m").automatic, true);
	assert.equal(resolve("group_id=g&route_id=deleted&model_id=m").choices.length, 0);
	const route = resolve("route_id=old&model_id=m&provider_id=site&route_group=default");
	assert.equal(route.automatic, true);
	assert.equal(route.choices[0].resourceId, "b");
	assert.equal(resolve("source=log&route_id=old").automatic, false);
	assert.equal(resolve("route_id=old&provider_id=other").choices.length, 0);
	assert.equal(resolve("route_group=default").automatic, false);
	catalog.routes![0].upstream_protocol = "anthropic";
	assert.equal(resolve("route_id=old").choices.length, 0);
});

test("route preview follows the shared protocol bands and four tier strategies", () => {
	const group = blank();
	group.prefer_request_protocol = true;
	group.allow_protocol_conversion = true;
	const route = emptyRoute("model");
	route.tier_strategies = { 10: "weight_priority" };
	route.targets = [
		{ resource_id: "convert-high", priority: 10, weight: 9, enabled: true },
		{ resource_id: "direct-low", priority: 1, weight: 1, enabled: true },
	];
	const endpoint = (protocol: string, operation: string, adapter: string) => ({
		protocol,
		operation,
		usable: true,
		source: "mapping_endpoints" as const,
		entries: [{ protocol: "openai-chat" as const, requestOperation: "chat", adapter }],
		priced: [{ protocol: "openai-chat" as const, requestOperation: "chat", adapter }],
	});
	const maps: Mapping[] = [
		{
			resource_id: "convert-high",
			gateway_model_id: "model",
			upstream_model_name: "converted",
			enabled: true,
			available: true,
			endpoints: [endpoint("anthropic", "messages", "messages-chat-bridge")],
		},
		{
			resource_id: "direct-low",
			gateway_model_id: "model",
			upstream_model_name: "direct",
			enabled: true,
			available: true,
			endpoints: [endpoint("openai", "chat", "passthrough")],
		},
	];
	assert.deepEqual(
		preview(group, route, maps, "chat").map((entry) => [entry.resource, entry.direct]),
		[
			["direct-low", true],
			["convert-high", false],
		]
	);
	route.allow_protocol_conversion = false;
	assert.deepEqual(
		preview(group, route, maps, "chat").map((entry) => entry.resource),
		["direct-low"]
	);
	route.allow_protocol_conversion = true;
	route.prefer_request_protocol = false;
	assert.deepEqual(
		preview(group, route, maps, "chat").map((entry) => entry.resource),
		["convert-high", "direct-low"]
	);
	route.tier_strategies = { 10: "weighted_round_robin" };
	assert.deepEqual(
		preview(group, route, maps, "chat").map((entry) => entry.resource),
		["convert-high", "direct-low"]
	);
});

test("legacy weighted group preview uses shared Core ordering", () => {
	const group = blank();
	group.selection_strategy = "weighted";
	const route = emptyRoute("model");
	route.targets = [
		{ resource_id: "A", priority: 10, weight: 1, enabled: true },
		{ resource_id: "B", priority: 10, weight: 5, enabled: true },
	];
	const mapping = (resource: string): Mapping => ({
		resource_id: resource,
		gateway_model_id: "model",
		upstream_model_name: resource,
		enabled: true,
		available: true,
		endpoints: [
			{
				protocol: "openai",
				operation: "chat",
				source: "protocol_default",
				usable: true,
				entries: [
					{
						protocol: "openai-chat",
						requestOperation: "chat",
						adapter: "passthrough",
					},
				],
				priced: [],
			},
		],
	});
	const actual = preview(group, route, [mapping("A"), mapping("B")], "chat").map(
		(target) => target.resource
	);
	const expected = planMoonlightResourceAttempts(
		route.targets.map((target) => ({
			resourceId: target.resource_id,
			priority: target.priority,
			weight: target.weight,
			enabled: true,
			healthy: true,
			requestProtocols: ["openai-chat" as const],
		})),
		{
			requestProtocol: "openai-chat",
			preferRequestProtocol: true,
			allowProtocolConversion: true,
			strategy: "weighted",
			affinityKey: "",
			preview: true,
		}
	).map((target) => target.resourceId);
	assert.deepEqual(actual, expected);
});

test("group route preview preserves an empty route and filters unpriced targets under break-even", () => {
	const group = blank();
	const route = emptyRoute("model");
	assert.deepEqual(preview(group, route, [], "chat"), []);
	group.break_even_enabled = true;
	const mapping: Mapping = {
		resource_id: "unknown-price",
		gateway_model_id: "model",
		upstream_model_name: "unknown",
		enabled: true,
		available: true,
		endpoints: [
			{
				protocol: "openai",
				operation: "chat",
				source: "protocol_default",
				usable: true,
				entries: [
					{
						protocol: "openai-chat",
						requestOperation: "chat",
						adapter: "passthrough",
					},
				],
				priced: [],
			},
		],
	};
	route.targets = [
		{
			resource_id: mapping.resource_id,
			priority: 10,
			weight: 1,
			enabled: true,
		},
	];
	assert.deepEqual(preview(group, route, [mapping], "chat"), []);
});

test("persisted target remove+re-add is not classified as new candidate", () => {
	const route = emptyRoute("model");
	route.targets = [{ resource_id: "primary", priority: 10, weight: 1, enabled: true }];
	const persistedTargets = new Set([candidateKey("model", "primary")]);
	const removed = candidateOperationsForDraft([], [route], undefined, persistedTargets, "responses");
	assert.deepEqual(removed, []);
	assert.deepEqual(candidateOperationsForDraft([route], [], removed, persistedTargets, "responses"), []);

	// The same resource under a different model is still a new target.
	const otherModel = { ...route, gateway_model_id: "other-model" };
	const newCandidates = candidateOperationsForDraft(
		[route, otherModel],
		[],
		removed,
		persistedTargets,
		"responses"
	);
	assert.deepEqual(newCandidates, [{ model_id: "other-model", resource_id: "primary", operation: "responses" }]);
	const legacyCandidates = [
		{ model_id: "model", resource_id: "primary", operation: "responses" },
		...newCandidates,
	];
	assert.deepEqual(filterPersistedCandidates(legacyCandidates, persistedTargets), newCandidates);
});

test("a new target stays incompatible when the selected preview cannot repair its operation", () => {
	const group = blank();
	const route = emptyRoute("model");
	route.targets = [{ resource_id: "new-res", priority: 10, weight: 1, enabled: true }];
	group.models = [route];

	// Map with only "responses" available for new-res
	const maps: Mapping[] = [{
		resource_id: "new-res",
		gateway_model_id: "model",
		upstream_model_name: "new-res",
		enabled: true,
		available: true,
		endpoints: [{
			protocol: "openai",
			operation: "chat",
			source: "protocol_default",
			usable: true,
			entries: [{
				protocol: "openai-responses",
				requestOperation: "responses",
				adapter: "passthrough",
			}],
			priced: [],
		}],
	}];

	// A mapping change leaves the original Chat operation unavailable.
	const persistedTargets = new Set<string>();
	const candidates = candidateOperationsForDraft(
		group.models,
		[],
		undefined,
		persistedTargets,
		"chat"
	);
	assert.deepEqual(candidates, [{ model_id: "model", resource_id: "new-res", operation: "chat" }]);

	const checks = checkCandidateOperations(group, maps, candidates);
	assert.equal(checks.size, 1);
	const check = checks.get(candidateKey("model", "new-res"))!;
	assert.deepEqual(check.candidate, candidates[0]);
	assert.deepEqual(check.options, ["responses"]);

	assert.equal(check.options.includes(check.candidate.operation), false);
	assert.deepEqual(repairCandidateOperations(candidates, checks, "messages", "model", "new-res"), candidates);
	assert.deepEqual(repairCandidateOperations(candidates, checks, "responses", "model", "new-res"), [
		{ model_id: "model", resource_id: "new-res", operation: "responses" },
	]);
});
