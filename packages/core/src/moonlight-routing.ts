export type MoonlightSelectionStrategy = 'priority' | 'weighted' | 'sticky_priority';
export type MoonlightTextProtocol = 'openai-chat' | 'openai-responses' | 'anthropic-messages';
export type MoonlightImageProtocol = 'openai-images' | 'gemini-images';
export type MoonlightRequestProtocol = MoonlightTextProtocol | MoonlightImageProtocol;

export const MOONLIGHT_TEXT_CONVERSIONS: readonly (readonly [MoonlightTextProtocol, MoonlightTextProtocol])[] = [
	['openai-chat', 'openai-responses'],
	['openai-chat', 'anthropic-messages'],
	['openai-responses', 'openai-chat'],
	['openai-responses', 'anthropic-messages'],
	['anthropic-messages', 'openai-chat'],
	['anthropic-messages', 'openai-responses'],
];

export const MOONLIGHT_IMAGE_CONVERSIONS: readonly (readonly [MoonlightImageProtocol, MoonlightImageProtocol])[] = [
	['openai-images', 'gemini-images'],
	['gemini-images', 'openai-images'],
];

export interface MoonlightResourceCandidate {
	resourceId: string;
	priority: number;
	weight: number;
	enabled: boolean;
	healthy: boolean;
	requestProtocols: readonly MoonlightRequestProtocol[];
	conversionProtocols?: readonly MoonlightRequestProtocol[];
	capabilities?: readonly string[];
	sticky?: boolean;
	/** A resource appears once even when it exposes several endpoint mappings. */
}

export interface MoonlightRoutePolicy {
	requestProtocol: MoonlightRequestProtocol;
	preferRequestProtocol: boolean;
	allowProtocolConversion: boolean;
	strategy: MoonlightSelectionStrategy;
	affinityKey: string;
	requiredCapabilities?: readonly string[];
}

/**
 * Orders one row per resource. Protocol priority is applied before affinity, tiers,
 * and the per-tier selection strategy so a converted sticky route cannot mask a
 * recovered direct route. A converter must explicitly advertise this operation.
 */
export function planMoonlightResourceAttempts(
	candidates: readonly MoonlightResourceCandidate[],
	policy: MoonlightRoutePolicy
): MoonlightResourceCandidate[] {
	const unique = new Map<string, MoonlightResourceCandidate>();
	for (const candidate of candidates) {
		const hasCapabilities = (policy.requiredCapabilities ?? []).every((capability) =>
			candidate.capabilities?.includes(capability)
		);
		if (!unique.has(candidate.resourceId) && candidate.enabled && candidate.healthy && candidate.weight > 0 && hasCapabilities) {
			unique.set(candidate.resourceId, candidate);
		}
	}
	const direct: MoonlightResourceCandidate[] = [];
	const convertible: MoonlightResourceCandidate[] = [];
	for (const candidate of unique.values()) {
		if (candidate.requestProtocols.includes(policy.requestProtocol)) {
			direct.push(candidate);
		} else if (policy.allowProtocolConversion && candidate.conversionProtocols?.includes(policy.requestProtocol)) {
			convertible.push(candidate);
		}
	}
	const orderedDirect = orderResourceTiers(direct, policy);
	if (!policy.allowProtocolConversion) return orderedDirect;
	const orderedConvertible = orderResourceTiers(convertible, policy);
	return policy.preferRequestProtocol
		? [...orderedDirect, ...orderedConvertible]
		: orderResourceTiers([...direct, ...convertible], policy);
}

function orderResourceTiers(
	candidates: readonly MoonlightResourceCandidate[],
	policy: MoonlightRoutePolicy
): MoonlightResourceCandidate[] {
	const tiers = new Map<number, MoonlightResourceCandidate[]>();
	for (const candidate of candidates) {
		const tier = tiers.get(candidate.priority) ?? [];
		tier.push(candidate);
		tiers.set(candidate.priority, tier);
	}
	const ordered = [...tiers.entries()]
		.sort(([left], [right]) => right - left)
		.flatMap(([, tier]) => {
			if (policy.strategy !== 'weighted') return tier;
			return weightedOrder(tier, policy.affinityKey);
		});
	// Sticky may cross priority tiers within the current protocol band.
	return policy.strategy === 'sticky_priority'
		? ordered.sort((left, right) => Number(Boolean(right.sticky)) - Number(Boolean(left.sticky)))
		: ordered;
}

function weightedOrder(
	candidates: readonly MoonlightResourceCandidate[],
	affinityKey: string
): MoonlightResourceCandidate[] {
	const remaining = [...candidates];
	const ordered: MoonlightResourceCandidate[] = [];
	let round = 0;
	while (remaining.length > 0) {
		const totalWeight = remaining.reduce((total, candidate) => total + candidate.weight, 0);
		let slot = stableHash(`${affinityKey}:${round}`) % totalWeight;
		const selectedIndex = remaining.findIndex((candidate) => {
			slot -= candidate.weight;
			return slot < 0;
		});
		ordered.push(remaining.splice(selectedIndex, 1)[0]);
		round += 1;
	}
	return ordered;
}

function stableHash(value: string): number {
	let hash = 2166136261;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return hash >>> 0;
}

/** Prevents an SSE request from being replayed after client-visible content or cancellation. */
export class MoonlightStreamReplayGuard {
	private hasVisibleEvent = false;
	private cancelled = false;

	markVisibleEvent(): void {
		this.hasVisibleEvent = true;
	}

	markCancelled(): void {
		this.cancelled = true;
	}

	canFailOver(): boolean {
		return !this.hasVisibleEvent && !this.cancelled;
	}
}

export interface MoonlightGatewayGroupInput {
	name: string;
	description?: string | null;
	enabled?: boolean;
	selection_strategy?: MoonlightSelectionStrategy;
	prefer_request_protocol?: boolean;
	allow_protocol_conversion?: boolean;
}

export function validateMoonlightGatewayGroupInput(
	value: unknown
): { ok: true; value: Required<MoonlightGatewayGroupInput> } | { ok: false; message: string } {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return { ok: false, message: 'Expected a JSON object' };
	}
	const input = value as Record<string, unknown>;
	if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120) {
		return { ok: false, message: 'name must contain 1 to 120 characters' };
	}
	const fields = ['name', 'description', 'enabled', 'selection_strategy', 'prefer_request_protocol', 'allow_protocol_conversion'];
	if (Object.keys(input).some(key => !fields.includes(key))) {
		return { ok: false, message: 'Unknown group field' };
	}
	const strategy = input.selection_strategy === undefined ? 'priority' : input.selection_strategy;
	if (strategy !== 'priority' && strategy !== 'weighted' && strategy !== 'sticky_priority') {
		return { ok: false, message: 'selection_strategy is invalid' };
	}
	for (const key of ['enabled', 'prefer_request_protocol', 'allow_protocol_conversion']) {
		if (input[key] !== undefined && typeof input[key] !== 'boolean') {
			return { ok: false, message: `${key} must be a boolean` };
		}
	}
	if (input.description !== undefined && input.description !== null && typeof input.description !== 'string') {
		return { ok: false, message: 'description must be a string or null' };
	}
	return {
		ok: true,
		value: {
			name: input.name.trim(),
			description: (input.description as string | null | undefined) ?? null,
			enabled: (input.enabled as boolean | undefined) ?? true,
			selection_strategy: strategy,
			prefer_request_protocol: (input.prefer_request_protocol as boolean | undefined) ?? true,
			// PRD 1.2 R4：新建分组两项默认开启，与 prefer_request_protocol 一致。
			allow_protocol_conversion: (input.allow_protocol_conversion as boolean | undefined) ?? true,
		},
	};
}
