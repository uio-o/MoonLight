import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { GatewayRepositories, ProviderRow } from '@octafuse/core';
import {
	moonlightTextProtocolOf,
	resolveMoonlightRouteSurface,
} from './moonlight-route-surface';
import type { ApiKeyContext } from '../middleware/auth';
import type { RouteResult } from './model-router';

type Row = Record<string, unknown>;

function makeApiKey(overrides: Partial<ApiKeyContext> = {}): ApiKeyContext {
	return {
		keyId: 'key-1',
		userId: 'user-1',
		userEmail: null,
		budgetMax: null,
		budgetSpent: 0,
		walletGranted: 0,
		walletSpent: 0,
		budgetPeriod: 'month',
		budgetResetAt: null,
		metadata: null,
		chargedCostFactors: null,
		rateLimit: null,
		userRateLimit: null,
		ingressHost: null,
		...overrides,
	};
}

const PROVIDERS: Record<string, ProviderRow> = {
	p1: provider('p1'),
	p2: provider('p2'),
	p3: provider('p3'),
};

function provider(id: string): ProviderRow {
	return {
		id,
		name: id,
		kind: 'openai',
		endpoints: JSON.stringify({ openai: { base: `https://${id}.example/v1` } }),
		api_key: `sk-${id}`,
		status: 'active',
		note: null,
		created_at: '2026-01-01T00:00:00.000Z',
		custom_params: null,
	};
}

function accessRow(overrides: Row = {}): Row {
	return {
		moonlight_enabled: true,
		moonlight_group_id: 'grp-1',
		moonlight_model_access_mode: 'all',
		moonlight_model_ids: [],
		group_name: 'gold',
		group_enabled: true,
		selection_strategy: 'priority',
		prefer_request_protocol: true,
		allow_protocol_conversion: true,
		user_active: true,
		authorized: true,
		...overrides,
	};
}

const MODEL_ROW: Row = { id: 'gm-1', name: 'gpt-x', enabled: true };

/** 资源 R1/R3 原生支持 chat，R2 只有 responses（需要转换）。 */
function routeRows(): Row[] {
	return [
		row({ resource: 'R1', priority: 10, operation: 'chat', provider: 'p1' }),
		row({ resource: 'R2', priority: 5, operation: 'responses', provider: 'p2' }),
		row({ resource: 'R3', priority: 1, operation: 'chat', provider: 'p3' }),
	];
}

function row(input: { resource: string; priority: number; operation: string; provider: string }): Row {
	return {
		priority: input.priority,
		weight: 1,
		group_resource_enabled: true,
		resource_status: 'active',
		resource_id: input.resource,
		resource_name: input.resource,
		provider_id: input.provider,
		provider_name: PROVIDERS[input.provider].name,
		provider_kind: PROVIDERS[input.provider].kind,
		provider_available: true,
		api_key: PROVIDERS[input.provider].api_key,
		endpoints: PROVIDERS[input.provider].endpoints,
		resource_capabilities: null,
		mapping_id: `map-${input.resource}`,
		upstream_model_name: `up-${input.resource}`,
		upstream_protocol: 'openai',
		mapping_capabilities: JSON.stringify({ upstream_operation: input.operation }),
	};
}

function makeRepos(input: {
	driver?: 'postgres' | 'd1';
	access?: Row[];
	models?: Row[];
	routes?: Row[];
} = {}): { repos: GatewayRepositories; queries: string[] } {
	const queries: string[] = [];
	const raw = ((strings: TemplateStringsArray, ...values: unknown[]) => {
		const sql = strings.join(' ? ');
		queries.push(sql);
		if (sql.includes('moonlight_enabled')) return Promise.resolve(input.access ?? [accessRow()]);
		if (sql.includes('moonlight_effective_group_model_resources')) {
			return Promise.resolve(input.routes ?? routeRows());
		}
		if (sql.includes('moonlight_gateway_models')) return Promise.resolve(input.models ?? [MODEL_ROW]);
		throw new Error(`unexpected moonlight query: ${sql}`);
	});
	Object.assign(raw, { begin: async (options: string, read: (sql: typeof raw) => unknown) => {
		assert.equal(options, "isolation level repeatable read read only");
		return read(raw);
	} });

	const repos = {
		systemConfig: { getConfig: async () => null },
		client: { driver: input.driver ?? 'postgres', raw },
	};
	return { repos: repos as unknown as GatewayRepositories, queries };
}

function resolve(
	repos: GatewayRepositories,
	input: { rawModelId?: string; protocol?: string; operation?: string; apiKey?: ApiKeyContext } = {}
) {
	return resolveMoonlightRouteSurface(repos, {
		apiKey: input.apiKey ?? makeApiKey(),
		rawModelId: input.rawModelId ?? 'gpt-x',
		requestProtocol: (input.protocol ?? 'openai') as 'openai',
		requestOperation: input.operation ?? 'chat',
	});
}

function routeIds(routes: RouteResult[]): string[] {
	return routes.map((route) => route.providerId);
}

describe('moonlight route surface — 接管边界', () => {
	it('stays out of the way when the key is not moonlight-enabled', async () => {
		const { repos } = makeRepos({ access: [accessRow({ moonlight_enabled: false })] });
		assert.deepEqual(await resolve(repos), { kind: 'not_moonlight' });
	});

	it('stays out of the way on non-Postgres drivers without querying', async () => {
		const { repos, queries } = makeRepos({ driver: 'd1' });
		assert.deepEqual(await resolve(repos), { kind: 'not_moonlight' });
		assert.equal(queries.length, 0);
	});

	it('denies a disabled group with 403 scope_denied', async () => {
		const { repos } = makeRepos({ access: [accessRow({ group_enabled: false })] });
		assert.deepEqual(await resolve(repos), {
			kind: 'denied',
			status: 403,
			code: 'gateway.scope_denied',
			message: 'Model not allowed for this key',
		});
	});

	it('denies an unauthorized user with 403 scope_denied', async () => {
		const { repos } = makeRepos({ access: [accessRow({ authorized: false })] });
		const result = await resolve(repos);
		assert.equal(result.kind, 'denied');
		assert.equal(result.kind === 'denied' && result.status, 403);
	});

	it('denies an unknown gateway model with 404 model_not_found', async () => {
		const { repos } = makeRepos({ models: [] });
		const result = await resolve(repos, { rawModelId: 'nope' });
		assert.deepEqual(result, {
			kind: 'denied',
			status: 404,
			code: 'gateway.model_not_found',
			message: 'Model not found',
		});
	});

	it('enforces the allowlist boundary', async () => {
		const { repos } = makeRepos({
			access: [accessRow({ moonlight_model_access_mode: 'allowlist', moonlight_model_ids: ['gm-2'] })],
		});
		const result = await resolve(repos);
		assert.equal(result.kind, 'denied');
		assert.equal(result.kind === 'denied' && result.status, 403);
	});

	it('lets an allowlisted model through', async () => {
		const { repos } = makeRepos({
			access: [accessRow({ moonlight_model_access_mode: 'allowlist', moonlight_model_ids: ['gm-1'] })],
		});
		assert.equal((await resolve(repos)).kind, 'resolved');
	});

	it('enforces the denylist boundary', async () => {
		const { repos } = makeRepos({
			access: [accessRow({ moonlight_model_access_mode: 'denylist', moonlight_model_ids: ['gm-1'] })],
		});
		const result = await resolve(repos);
		assert.equal(result.kind, 'denied');
	});

	it('maps OpenAI Images ingress to the image protocol instead of rejecting it as text-only', async () => {
		const { repos } = makeRepos();
		const result = await resolve(repos, { operation: 'images.generations' });
		assert.equal(result.kind, 'resolved');
		if (result.kind !== 'resolved') return;
		assert.equal(result.trace.requestProtocol, 'openai-images');
		assert.equal(result.model.output_modalities, '["image"]');
	});
});

describe('moonlight route surface — R4 协议开关', () => {
	it('orders direct routes ahead of convertible ones when the request protocol is preferred', async () => {
		const { repos } = makeRepos();
		const result = await resolve(repos);
		assert.equal(result.kind, 'resolved');
		if (result.kind !== 'resolved') return;

		// R1(10) 与 R3(1) 原生 chat，R2(5) 只有 responses：直连整体在前，层内按 priority 降序。
		assert.deepEqual(routeIds(result.loaded.routes), ['p1', 'p3', 'p2']);
		assert.deepEqual(
			result.loaded.routes.map((route) => route.routePriority),
			[3, 2, 1]
		);
		assert.deepEqual(
			result.trace.attempts.map((attempt) => attempt.conversion),
			[false, false, true]
		);
		assert.equal(result.loaded.routes[2]?.adapter, 'openai-chat-to-responses');
	});

	it('interleaves by priority when the request protocol is not preferred', async () => {
		const { repos } = makeRepos({
			access: [accessRow({ prefer_request_protocol: false })],
		});
		const result = await resolve(repos);
		assert.equal(result.kind, 'resolved');
		if (result.kind !== 'resolved') return;
		assert.deepEqual(routeIds(result.loaded.routes), ['p1', 'p2', 'p3']);
	});

	it('drops convertible candidates when protocol conversion is off', async () => {
		const { repos } = makeRepos({
			access: [accessRow({ allow_protocol_conversion: false })],
		});
		const result = await resolve(repos);
		assert.equal(result.kind, 'resolved');
		if (result.kind !== 'resolved') return;
		assert.deepEqual(routeIds(result.loaded.routes), ['p1', 'p3']);
		assert.ok(result.loaded.routes.every((route) => route.adapter === 'passthrough'));
		assert.deepEqual(
			result.trace.skipped.map((skip) => skip.resourceId),
			['R2']
		);
	});

	it('maps the group selection strategy onto the OctaFuse pool strategy', async () => {
		const { repos } = makeRepos({ access: [accessRow({ selection_strategy: 'weighted' })] });
		const result = await resolve(repos);
		assert.equal(result.kind, 'resolved');
		if (result.kind !== 'resolved') return;
		assert.equal(result.loaded.poolStrategy, 'weighted_round_robin');
		assert.equal(result.loaded.stickySurface, null);
	});

	it('records the selection trace for request-log verification', async () => {
		const { repos } = makeRepos();
		const result = await resolve(repos);
		assert.equal(result.kind, 'resolved');
		if (result.kind !== 'resolved') return;
		assert.equal(result.trace.groupName, 'gold');
		assert.equal(result.trace.requestProtocol, 'openai-chat');
		assert.equal(result.trace.preferRequestProtocol, true);
		assert.equal(result.trace.allowProtocolConversion, true);
		assert.equal(result.trace.attempts.length, 3);
	});
});

describe('moonlight helpers', () => {
	it('recognizes the three text ingress protocols', () => {
		assert.equal(moonlightTextProtocolOf('openai', 'chat'), 'openai-chat');
		assert.equal(moonlightTextProtocolOf('openai', 'responses'), 'openai-responses');
		assert.equal(moonlightTextProtocolOf('anthropic', 'messages'), 'anthropic-messages');
		assert.equal(moonlightTextProtocolOf('openai', 'images.generations'), null);
	});

});
