import { planMoonlightResourceAttempts } from "@octafuse/core/moonlight-routing";
import test from "node:test";
import assert from "node:assert/strict";
import { blank, emptyRoute, preview, type Mapping } from "./editor";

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
		entries: [
			{ protocol: "openai-chat" as const, requestOperation: "chat", adapter },
		],
		priced: [
			{ protocol: "openai-chat" as const, requestOperation: "chat", adapter },
		],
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
		preview(group, route, maps, "chat").map((entry) => [
			entry.resource,
			entry.direct,
		]),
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
	const actual = preview(
		group,
		route,
		[mapping("A"), mapping("B")],
		"chat"
	).map((target) => target.resource);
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
