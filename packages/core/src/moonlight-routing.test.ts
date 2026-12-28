import test from 'node:test';
import assert from 'node:assert/strict';
import {
	MOONLIGHT_IMAGE_CONVERSIONS,
	MOONLIGHT_TEXT_CONVERSIONS,
	MoonlightStreamReplayGuard,
	planMoonlightResourceAttempts,
	validateMoonlightGatewayGroupInput,
	type MoonlightResourceCandidate,
} from './moonlight-routing';

test('MoonLight group validation applies PRD R4 protocol defaults (both switches on)', () => {
	const result = validateMoonlightGatewayGroupInput({ name: '  Default  ' });
	assert.equal(result.ok, true);
	if (result.ok) {
		assert.equal(result.value.name, 'Default');
		assert.equal(result.value.prefer_request_protocol, true);
		assert.equal(result.value.allow_protocol_conversion, true);
	}
});

test('MoonLight group validation keeps explicit switch values instead of the defaults', () => {
	const result = validateMoonlightGatewayGroupInput({
		name: 'Explicit',
		prefer_request_protocol: false,
		allow_protocol_conversion: false,
	});
	assert.equal(result.ok, true);
	if (result.ok) {
		assert.equal(result.value.prefer_request_protocol, false);
		assert.equal(result.value.allow_protocol_conversion, false);
	}
});

test('MoonLight group validation rejects unsupported strategies and malformed switches', () => {
	assert.equal(validateMoonlightGatewayGroupInput({ name: 'x', selection_strategy: 'random' }).ok, false);
	assert.equal(validateMoonlightGatewayGroupInput({ name: 'x', allow_protocol_conversion: 'yes' }).ok, false);
});

const candidate = (resourceId: string, priority: number, overrides: Partial<MoonlightResourceCandidate> = {}): MoonlightResourceCandidate => ({
	resourceId,
	priority,
	weight: 1,
	enabled: true,
	healthy: true,
	requestProtocols: [],
	...overrides,
});

test('MoonLight direct protocol priority wins over sticky converted routes and preserves tier failover', () => {
	const plan = planMoonlightResourceAttempts([
		candidate('converted-sticky', 100, { conversionProtocols: ['anthropic-messages'], sticky: true }),
		candidate('direct-backup', 60, { requestProtocols: ['anthropic-messages'] }),
		candidate('converted-last', 10, { conversionProtocols: ['anthropic-messages'] }),
	], {
		requestProtocol: 'anthropic-messages',
		preferRequestProtocol: true,
		allowProtocolConversion: true,
		strategy: 'sticky_priority',
		affinityKey: 'user:model',
	});
	assert.deepEqual(plan.map((item) => item.resourceId), ['direct-backup', 'converted-sticky', 'converted-last']);
});

test('MoonLight protocol switches constrain candidates and one resource is scheduled once', () => {
	const resources = [
		candidate('dual', 10, { requestProtocols: ['openai-responses'], conversionProtocols: ['openai-responses'] }),
		candidate('conversion', 30, { conversionProtocols: ['openai-responses'] }),
		candidate('disabled', 50, { requestProtocols: ['openai-responses'], enabled: false }),
	];
	const directOnly = planMoonlightResourceAttempts(resources, {
		requestProtocol: 'openai-responses', preferRequestProtocol: true, allowProtocolConversion: false,
		strategy: 'priority', affinityKey: 'key',
	});
	assert.deepEqual(directOnly.map((item) => item.resourceId), ['dual']);
	const all = planMoonlightResourceAttempts(resources, {
		requestProtocol: 'openai-responses', preferRequestProtocol: false, allowProtocolConversion: true,
		strategy: 'priority', affinityKey: 'key',
	});
	assert.deepEqual(all.map((item) => item.resourceId), ['conversion', 'dual']);
});

test('MoonLight weighted ordering is stable for the same affinity and honors tiers', () => {
	const resources = [
		candidate('low', 1, { requestProtocols: ['openai-chat'] }),
		candidate('a', 9, { requestProtocols: ['openai-chat'], weight: 3 }),
		candidate('b', 9, { requestProtocols: ['openai-chat'], weight: 1 }),
	];
	const policy = { requestProtocol: 'openai-chat' as const, preferRequestProtocol: true, allowProtocolConversion: false, strategy: 'weighted' as const, affinityKey: 'stable' };
	const first = planMoonlightResourceAttempts(resources, policy).map((item) => item.resourceId);
	assert.deepEqual(planMoonlightResourceAttempts(resources, policy).map((item) => item.resourceId), first);
	assert.equal(first[2], 'low');
});

test('MoonLight declares all six text conversion directions and both image directions', () => {
	assert.equal(MOONLIGHT_TEXT_CONVERSIONS.length, 6);
	assert.equal(MOONLIGHT_IMAGE_CONVERSIONS.length, 2);
});

test('MoonLight stream replay guard allows pre-event retry only', () => {
	const guard = new MoonlightStreamReplayGuard();
	assert.equal(guard.canFailOver(), true);
	guard.markVisibleEvent();
	assert.equal(guard.canFailOver(), false);
	const cancelled = new MoonlightStreamReplayGuard();
	cancelled.markCancelled();
	assert.equal(cancelled.canFailOver(), false);
});

const tierPolicy = {
	requestProtocol: 'openai-chat', preferRequestProtocol: true,
	allowProtocolConversion: true, strategy: 'priority', affinityKey: 'group/model/user',
} as const;
const tierCandidates = ['a', 'b', 'c'].map((resourceId, i) => candidate(resourceId, 10, {
	requestProtocols: ['openai-chat'], weight: i === 0 ? 3 : 1,
}));

test('MoonLight explicit weighted RR consumes one slot per band/tier and never repeats a resource', () => {
	let slot = 0;
	const picks = Array.from({ length: 5 }, () => {
		const plan = planMoonlightResourceAttempts(tierCandidates, {
			...tierPolicy, tierStrategies: { 10: 'weighted_round_robin' },
			nextRoundRobinSlot(band, tier, total) {
				assert.deepEqual([band, tier, total], ['direct', 10, 5]);
				return slot++;
			},
		});
		assert.equal(new Set(plan.map(c => c.resourceId)).size, 3);
		return plan[0].resourceId;
	});
	assert.deepEqual(picks, ['a', 'a', 'a', 'b', 'c']);
});

test('MoonLight random distribution, stable hash and weight-priority ties', () => {
	let seed = 42;
	const random = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32);
	let hits = 0;
	for (let i = 0; i < 4000; i++) {
		if (planMoonlightResourceAttempts(tierCandidates, {
			...tierPolicy, tierStrategies: { 10: 'weighted_random' }, random,
		})[0].resourceId === 'a') hits++;
	}
	assert.ok(hits > 2280 && hits < 2520, String(hits));
	const hash = { ...tierPolicy, tierStrategies: { 10: 'hash_affinity' } } as const;
	assert.deepEqual(planMoonlightResourceAttempts(tierCandidates, hash),
		planMoonlightResourceAttempts([...tierCandidates].reverse(), hash));
	assert.deepEqual(planMoonlightResourceAttempts([tierCandidates[2], tierCandidates[1], tierCandidates[0]], {
		...tierPolicy, tierStrategies: { 10: 'weight_priority' },
	}).map(c => c.resourceId), ['a', 'c', 'b']);
});
