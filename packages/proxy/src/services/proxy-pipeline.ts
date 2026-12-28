/**
 * Ingress 公共流水线：鉴权上下文之后的模型解析、预算、选路、策略、熔断、failover 与异步记账。
 * 各端点只提供协议相关的 parse / dispatch，以及 accounting.describeOutcome（解读口径 + 脱敏）。
 * 记账路径：dispatch → outcome → buildAccountingEvent → sink.flush（默认直接 recordUsage）。
 */
import type { Context } from 'hono';
import { hasPositiveTotalBalance, type GatewayRepositories, type ModelRow, type ResolvedModelSurfaceRow, type UpstreamProtocol } from '@octafuse/core';
import type { Env } from '../app';
import type { ApiKeyContext } from '../middleware/auth';
import { scheduleBackgroundWork } from '../runtime/schedule-background-work';
import {
	allocateRequestLogId,
	buildAccountingEvent,
	createDirectFlushAccountingSink,
	defaultHasUsage,
	type ProxyEndpointAccounting,
} from './accounting';
import { GatewayErrorCode, NO_AVAILABLE_ROUTE_MESSAGE } from './gateway-error-codes';
import { gatewayErrorJson, withGatewayRequestIdHeader } from './gateway-error-response';
import { resolveModelRouting } from './resolve-model-route-group';
import { resolveRoutesForSurface, type RouteResult } from './model-router';
import {
	buildAffinityKey,
	buildTierKeyPrefix,
	resolveRouteStrategyPlan,
} from './route-strategies';
import { stickyConfigFromSurface } from './provider-sticky-routing';
import {
	formatHttpErrorTextForRequestLog,
	materializeNonOkResponse,
} from './request-log-record-status';
import {
	maybeBlockUserModelCircuit,
	maybeTriggerUserModelCircuitFromUpstream,
	markUserModelSuccess,
} from './user-model-circuit-route';
import { EMPTY_USAGE, type ProxyResult } from './proxy';
import { resolveMoonlightRouteSurface } from './moonlight-route-surface';
import { sanitizeRewrappedHeaders } from './egress/response-headers';
import { createMoonlightDispatchAuthorizationGate, MoonlightDispatchAuthorizationRevokedError, type FailoverDispatchOptions } from './failover-dispatch';
import { getClientAbortPolicy } from '@octafuse/core/lib/client-abort-policy';
import { RequestTimingCollector } from './request-timing';
import { requestParameterSourcesForLog } from './request-log-shared';
import {
	DEFAULT_USAGE_SAFETY_TIMEOUT_MS,
	resolveStreamTimeouts,
} from './stream-timeout-env';

/** `usagePromise` 未 resolve 的绝对上限（代码默认）。部署可用 `USAGE_SAFETY_TIMEOUT_MS` 覆盖。 */
export const USAGE_SAFETY_TIMEOUT_MS = DEFAULT_USAGE_SAFETY_TIMEOUT_MS;

export type AuthedEnv = Env & { Variables: { apiKey: ApiKeyContext } };

export type PipelineParseResult<TBody> = {
	body: TBody;
	rawModelId: string;
};

export type PipelineDispatchContext<TBody> = {
	repos: GatewayRepositories;
	routes: RouteResult[];
	body: TBody;
	requestSignal: AbortSignal;
	options: FailoverDispatchOptions;
	context: Context<AuthedEnv>;
};

export interface ProxyEndpointSpec<TBody> {
	requestProtocol: Extract<UpstreamProtocol, 'openai' | 'anthropic' | 'gemini'>;
	requestOperation: string;
	strategyCapability: string;
	logTag: string;
	parseRequest: (c: Context<AuthedEnv>) => Promise<PipelineParseResult<TBody> | Response>;
	dispatch: (ctx: PipelineDispatchContext<TBody>) => Promise<ProxyResult>;
	accounting: ProxyEndpointAccounting<TBody>;
	afterRoutesResolved?: (
		c: Context<AuthedEnv>,
		input: { routes: RouteResult[]; body: TBody; rawModelId: string }
	) => Response | null;
	logForward?: boolean;
	logRouteResolutionError?: boolean;
	logEmptyRoutes?: boolean;
	logRecordUsageError?: boolean;
}

export type LoadedProxyRoutes = {
	routes: RouteResult[];
	poolStrategy: string | null;
	poolTierStrategies: string | null;
	stickySurface: ResolvedModelSurfaceRow | null;
};

export type ResolvedProxySurface = {
	model: ModelRow;
	baseModelId: string;
	effectiveRouteGroup: string;
	routes: RouteResult[];
	poolStrategy: string | null;
	poolTierStrategies: string | null;
	stickySurface: ResolvedModelSurfaceRow | null;
};

/** 仅解析 Surface 路由池；调用方已完成模型解析。 */
export async function loadProxyRouteSurface(
	repos: GatewayRepositories,
	input: {
		modelId: string;
		routeGroup: string;
		requestProtocol: UpstreamProtocol;
		requestOperation: string;
	}
): Promise<{ ok: true; loaded: LoadedProxyRoutes } | { ok: false; message: string; cause: unknown }> {
	try {
		const resolvedSurface = await resolveRoutesForSurface(repos, {
			modelId: input.modelId,
			routeGroup: input.routeGroup,
			requestProtocol: input.requestProtocol,
			requestOperation: input.requestOperation,
		});
		return {
			ok: true,
			loaded: {
				routes: resolvedSurface.routes,
				poolStrategy: resolvedSurface.surface?.pool_strategy ?? null,
				poolTierStrategies: resolvedSurface.surface?.pool_tier_strategies ?? null,
				stickySurface: resolvedSurface.surface,
			},
		};
	} catch (err) {
		return {
			ok: false,
			message: err instanceof Error ? err.message : 'Model route resolution failed',
			cause: err,
		};
	}
}

/** 模型解析 + Surface 选路；images / audio 与 LLM 流水线共用。 */
export async function resolveProxySurface(
	repos: GatewayRepositories,
	input: {
		rawModelId: string;
		requestProtocol: UpstreamProtocol;
		requestOperation: string;
	}
): Promise<
	| { ok: true; surface: ResolvedProxySurface }
	| { ok: false; status: 404 | 502; message: string; cause?: unknown; baseModelId?: string }
> {
	const resolved = await resolveModelRouting(repos, input.rawModelId);
	if (!resolved) {
		return { ok: false, status: 404, message: 'Model not found' };
	}
	const { model, baseModelId, explicitGroup } = resolved;
	const effectiveRouteGroup = explicitGroup?.trim() || 'default';
	const loaded = await loadProxyRouteSurface(repos, {
		modelId: baseModelId,
		routeGroup: effectiveRouteGroup,
		requestProtocol: input.requestProtocol,
		requestOperation: input.requestOperation,
	});
	if (!loaded.ok) {
		return {
			ok: false,
			status: 502,
			message: loaded.message,
			cause: loaded.cause,
			baseModelId,
		};
	}
	return {
		ok: true,
		surface: {
			model,
			baseModelId,
			effectiveRouteGroup,
			...loaded.loaded,
		},
	};
}

export async function buildProxyFailoverOptions(input: {
	repos: GatewayRepositories;
	apiKey: ApiKeyContext;
	model: Pick<ModelRow, 'route_policy'>;
	baseModelId: string;
	effectiveRouteGroup: string;
	protocol: UpstreamProtocol;
	capability: string;
	poolStrategy: string | null;
	poolTierStrategies: string | null;
	stickySurface: ResolvedModelSurfaceRow | null;
	routes: RouteResult[];
	timing: RequestTimingCollector;
	/** 默认启用；audio.speech 历史路径未挂 sticky，保持原行为。 */
	includeSticky?: boolean;
	inboundHeaders?: Headers;
}): Promise<FailoverDispatchOptions> {
	const strategyPlan = await resolveRouteStrategyPlan({
		routePolicyRaw: input.model.route_policy ?? null,
		poolStrategy: input.poolStrategy,
		poolTierStrategies: input.poolTierStrategies,
		protocol: input.protocol,
		capability: input.capability,
		routeGroup: input.effectiveRouteGroup,
		repos: input.repos,
	});
	return {
		affinityKey: buildAffinityKey(
			input.apiKey.userId,
			input.baseModelId,
			input.effectiveRouteGroup,
			input.protocol
		),
		tierKeyPrefix: buildTierKeyPrefix(input.baseModelId, input.effectiveRouteGroup, input.protocol),
		strategy: strategyPlan.base,
		tierStrategies: strategyPlan.tierOverrides,
		timing: input.timing,
		inboundHeaders: input.inboundHeaders,
		...(input.includeSticky === false
			? {}
			: {
					routePoolId: input.stickySurface?.route_pool_id ?? input.routes[0]?.routePoolId ?? null,
					sticky: stickyConfigFromSurface(input.stickySurface),
				}),
	};
}

export { defaultHasUsage };

export function modelDisplayName(model: Pick<ModelRow, 'display_name'>, baseModelId: string): string {
	return model.display_name != null && String(model.display_name).trim() !== ''
		? String(model.display_name).trim()
		: baseModelId;
}

export async function runProxyPipeline<TBody>(
	c: Context<AuthedEnv>,
	spec: ProxyEndpointSpec<TBody>
): Promise<Response> {
	const repos = c.get('repositories');
	const apiKey = c.get('apiKey');
	const start = Date.now();
	const timing = new RequestTimingCollector();

	const parsed = await spec.parseRequest(c);
	if (parsed instanceof Response) return parsed;

	const { body, rawModelId } = parsed;

	// MoonLight 分组路由优先于 OctaFuse 模型目录：只有 Postgres 且 Key 开启 MoonLight 才接管。
	const moonlight = await resolveMoonlightRouteSurface(repos, {
		apiKey,
		rawModelId,
		requestProtocol: spec.requestProtocol,
		requestOperation: spec.requestOperation,
		body,
	});
	if (moonlight.kind === 'denied') {
		const error = gatewayErrorJson(c, {
			status: moonlight.status,
			code: moonlight.code,
			message: moonlight.message,
		});
		const client = repos.client;
		if (client.driver === 'postgres') {
			const requestLogId = allocateRequestLogId();
			await client.raw`INSERT INTO octafuse_gateway.api_key_request_logs
				(id, user_id, api_key_id, model_id, model_name, request_protocol, request_operation, status, error_message, created_at)
				VALUES (${requestLogId}, ${apiKey.userId}, ${apiKey.keyId}, ${rawModelId}, ${rawModelId}, ${spec.requestProtocol}, ${spec.requestOperation}, 'error', ${moonlight.message + ' [' + moonlight.code + ']'}, ${new Date().toISOString()})`;
			const response = await formatMoonlightTextError(error, spec.requestProtocol);
			return withGatewayRequestIdHeader(response, requestLogId);
		}
		return formatMoonlightTextError(error, spec.requestProtocol);
	}
	const moonlightResolved = moonlight.kind === 'resolved' ? moonlight : null;

	const resolved = moonlightResolved
		? {
				model: moonlightResolved.model,
				baseModelId: moonlightResolved.baseModelId,
				explicitGroup: moonlightResolved.effectiveRouteGroup,
			}
		: await resolveModelRouting(repos, rawModelId);
	if (!resolved) {
		return gatewayErrorJson(c, {
			status: 404,
			code: GatewayErrorCode.modelNotFound,
			message: 'Model not found',
		});
	}
	const { model, baseModelId, explicitGroup } = resolved;
	const effectiveRouteGroup = explicitGroup?.trim() || 'default';

	if (!hasPositiveTotalBalance(apiKey.budgetMax, apiKey.budgetSpent, apiKey.walletGranted, apiKey.walletSpent)) {
		const error = gatewayErrorJson(c, {
			status: 403,
			code: GatewayErrorCode.budgetExceeded,
			message: 'Budget exceeded',
		});
		return moonlightResolved ? formatMoonlightTextError(error, spec.requestProtocol) : error;
	}

	const loaded: Awaited<ReturnType<typeof loadProxyRouteSurface>> = moonlightResolved
		? { ok: true, loaded: moonlightResolved.loaded }
		: await loadProxyRouteSurface(repos, {
				modelId: baseModelId,
				routeGroup: effectiveRouteGroup,
				requestProtocol: spec.requestProtocol,
				requestOperation: spec.requestOperation,
			});
	if (!loaded.ok) {
		if (spec.logRouteResolutionError) {
			console.error(`[Gateway ${spec.logTag}] model route resolution failed`, {
				baseModelId,
				err: loaded.cause,
			});
		}
		return gatewayErrorJson(c, {
			status: 502,
			code: GatewayErrorCode.routeResolutionFailed,
			message: loaded.message,
		});
	}

	const { routes, poolStrategy, poolTierStrategies, stickySurface } = loaded.loaded;
	if (routes.length === 0) {
		if (spec.logEmptyRoutes) {
			if (spec.logTag === 'Responses') {
				console.warn('[Gateway Responses] no openai.responses route for model', {
					baseModelId,
					effectiveRouteGroup,
				});
			} else {
				console.warn(`[Gateway ${spec.logTag}] no openai route for model`, {
					baseModelId,
					effectiveRouteGroup,
				});
			}
		}
		const error = gatewayErrorJson(c, {
			status: 404,
			code: GatewayErrorCode.noRoute,
			message: NO_AVAILABLE_ROUTE_MESSAGE,
		});
		return moonlightResolved ? formatMoonlightTextError(error, spec.requestProtocol) : error;
	}

	const blockedAfterRoutes = spec.afterRoutesResolved?.(c, { routes, body, rawModelId });
	if (blockedAfterRoutes) return blockedAfterRoutes;

	if (spec.logForward) {
		console.log(
			`[Gateway ${spec.logTag}] forwarding baseModelId=${baseModelId} clientModel=${rawModelId} providerIds=${routes.map((r) => r.providerId).join(',')} keyId=${apiKey.keyId}`
		);
		if (moonlightResolved) {
			// MoonLight 选路轨迹：直连/转换顺序与被排除资源，供验收样本核对。
			console.log(`[Gateway ${spec.logTag}] moonlight route trace`, moonlightResolved.trace);
		}
	}

	const nameForLog = modelDisplayName(model, baseModelId);
	const requestBodyForLog = spec.accounting.requestBodyForLog(body);
	const circuitBlocked = maybeBlockUserModelCircuit(c, repos, apiKey, {
		baseModelId,
		modelNameForLog: nameForLog,
		requestBodyForLog,
		requestProtocol: spec.requestProtocol,
		startMs: start,
		timing,
		surfaceCategory: 'text',
	});
	if (circuitBlocked) {
		if (moonlightResolved && spec.requestProtocol === 'anthropic') {
			const { error } = await circuitBlocked.json<{ error: Record<string, unknown> }>();
			return Response.json({ type: 'error', error }, {
				status: circuitBlocked.status, headers: sanitizeRewrappedHeaders(circuitBlocked.headers),
			});
		}
		return circuitBlocked;
	}

	const requestLogId = allocateRequestLogId();
	const streamTimeouts = resolveStreamTimeouts(c.env);
	const failoverOptions: FailoverDispatchOptions = {
		...(await buildProxyFailoverOptions({
			repos,
			apiKey,
			model,
			baseModelId,
			effectiveRouteGroup,
			protocol: spec.requestProtocol,
			capability: spec.strategyCapability,
			poolStrategy,
			poolTierStrategies,
			stickySurface,
			routes,
			timing,
			inboundHeaders: c.req.raw.headers,
			includeSticky: !moonlightResolved,
		})),
		firstChunkTimeoutMs: streamTimeouts.firstChunkTimeoutMs,
		idleTimeoutMs: streamTimeouts.idleTimeoutMs,
		headersTimeoutMs: streamTimeouts.headersTimeoutMs,
		clientAbortPolicy: await getClientAbortPolicy(repos),
		...(moonlightResolved ? { beforeDispatch: createMoonlightDispatchAuthorizationGate(repos.client, {
			keyId: apiKey.keyId, userId: apiKey.userId, groupId: moonlightResolved.groupId, modelId: baseModelId,
		}) } : {}),
	};
	timing.markGatewayComplete();
	let proxyResult: ProxyResult;
	try {
		proxyResult = await spec.dispatch({ repos, routes, body, requestSignal: c.req.raw.signal, options: failoverOptions, context: c });
	} catch (error) {
		if (!(error instanceof MoonlightDispatchAuthorizationRevokedError) || repos.client.driver !== 'postgres') throw error;
		await repos.client.raw`INSERT INTO octafuse_gateway.api_key_request_logs
			(id, user_id, api_key_id, model_id, model_name, request_protocol, request_operation, status, error_message, created_at)
			VALUES (${requestLogId}, ${apiKey.userId}, ${apiKey.keyId}, ${rawModelId}, ${rawModelId}, ${spec.requestProtocol}, ${spec.requestOperation}, 'error', 'Model not allowed for this key [gateway.scope_denied]', ${new Date().toISOString()})`;
		const denied = gatewayErrorJson(c, { status: 403, code: GatewayErrorCode.scopeDenied, message: 'Model not allowed for this key' });
		return withGatewayRequestIdHeader(await formatMoonlightTextError(denied, spec.requestProtocol), requestLogId);
	}
	if (proxyResult.stickyMutationPromise) {
		scheduleBackgroundWork(c, proxyResult.stickyMutationPromise);
	}
	const {
		response,
		errorBodyText,
		internalErrorCode,
		classification,
		isGatewaySelfError,
	} = await materializeNonOkResponse(proxyResult.response, {
		requestSignal: c.req.raw.signal,
		requestProtocol: spec.requestProtocol,
	});

	let userModelCircuitEvent = null;
	if (response.ok) {
		markUserModelSuccess(apiKey.userId, baseModelId);
	} else if (errorBodyText != null && !isGatewaySelfError) {
		userModelCircuitEvent = maybeTriggerUserModelCircuitFromUpstream(
			apiKey.userId,
			baseModelId,
			proxyResult.response.status,
			proxyResult.response.headers.get('content-type'),
			errorBodyText,
			formatHttpErrorTextForRequestLog(
				proxyResult.response.status,
				proxyResult.response.headers.get('content-type'),
				errorBodyText
			),
			{
				surfaceCategory: 'text',
				classification,
				isGatewaySelfError,
			}
		);
	}

	const alertCircuitEvents = userModelCircuitEvent
		? [...proxyResult.circuitEvents, userModelCircuitEvent]
		: proxyResult.circuitEvents;
	// 用量先到时必须清掉兜底定时器，否则每个请求都会在进程里残留一个 usageSafetyTimeoutMs（默认 10 分钟）的 Timeout。
	let usageSafetyTimer: ReturnType<typeof setTimeout> | undefined;
	const usageOrSafety = Promise.race([
		proxyResult.usagePromise.then((usage) => ({
			usage: internalErrorCode === GatewayErrorCode.clientCancelled && c.req.raw.signal.aborted
				? { ...usage, cancelled: true }
				: usage,
			timedOut: false as const,
		})),
		new Promise<{ usage: typeof EMPTY_USAGE; timedOut: true }>((resolve) => {
			usageSafetyTimer = setTimeout(
				() => resolve({ usage: EMPTY_USAGE, timedOut: true }),
				streamTimeouts.usageSafetyTimeoutMs
			);
		}),
	]).finally(() => {
		if (usageSafetyTimer !== undefined) clearTimeout(usageSafetyTimer);
	});
	const accountingSink = createDirectFlushAccountingSink(repos);

	scheduleBackgroundWork(
		c,
		usageOrSafety
			.then(async ({ usage: usageCollected, timedOut }) => {
				const latencyMs = Date.now() - start;
				if (timedOut) timing.markStreamComplete();
				const described = spec.accounting.describeOutcome({
					body,
					usage: usageCollected,
					timedOut,
					headerRequestId: proxyResult.upstreamRequestId,
					httpStatus: response.status,
				});
				const stickyTrace = proxyResult.stickyTrace ? await proxyResult.stickyTrace() : null;
				const timingSnapshot = timing.snapshot();
				const chosen = proxyResult.chosenRoute;
				// The Messages redactor cannot safely log Chat-specific fields and vice versa.
				// Keep the incoming summary and the actual route metadata for converted attempts.
				const upstreamRequestBody = moonlightResolved && chosen.adapter !== 'passthrough'
					? null
					: spec.accounting.upstreamWireBodyForLog(chosen, body);
				const sourceBody = spec.accounting.requestBodyForSources?.(body);
				const event = buildAccountingEvent({
					requestLogId,
					apiKey,
					described,
					usage: usageCollected,
					responseOk: response.ok,
					errorBodyText,
					responseStatus: response.status,
					responseContentType: response.headers.get('content-type'),
					gatewayErrorCode: internalErrorCode,
					baseModelId,
					modelName: nameForLog,
					modelPricingProfile: model.pricing_profile ?? null,
					requestProtocol: spec.requestProtocol,
					requestOperation: spec.requestOperation,
					requestBodyForLog,
					upstreamRequestBody,
					requestParameterSources: sourceBody && timingSnapshot.finalUpstreamHeadersMs != null
						? requestParameterSourcesForLog(proxyResult.chosenRoute, sourceBody, upstreamRequestBody, c.req.raw.headers)
						: undefined,
					chosenRoute: proxyResult.chosenRoute,
					stickyTrace,
					requestStartedAtMs: start,
					latencyMs,
					timing: timingSnapshot,
					circuitEvents: alertCircuitEvents,
					suppressErrorAlert: proxyResult.suppressErrorAlert,
				});
				await accountingSink.flush(event);
			})
			.catch((err) => {
				if (spec.logRecordUsageError) {
					console.error(
						`[Gateway ${spec.logTag}] recordUsage failed baseModelId=${baseModelId} keyId=${apiKey.keyId} error=${err instanceof Error ? err.message : String(err)}`
					);
				}
			})
	);

	const clientResponse = moonlightResolved && !response.ok
		? await formatMoonlightTextError(response, spec.requestProtocol)
		: response;
	return withGatewayRequestIdHeader(clientResponse, requestLogId);
}

async function formatMoonlightTextError(response: Response, protocol: string): Promise<Response> {
	const payload = await response.json<{ type?: string; error?: string | { message?: string } }>().catch(() => null);
	if (protocol === 'anthropic' && payload?.type === 'error' && typeof payload.error === 'object' && typeof payload.error?.message === 'string') {
		return Response.json(payload, { status: response.status, headers: sanitizeRewrappedHeaders(response.headers) });
	}
	const message = typeof payload?.error === 'string' ? payload.error : payload?.error?.message;
	const code = response.headers.get('x-octafuse-error-code');
	let type = protocol === 'anthropic' ? 'api_error' : 'server_error';
	if (response.status < 500) type = 'invalid_request_error';
	if (response.status === 429) type = 'rate_limit_error';
	if (protocol === 'anthropic' && response.status === 403) type = 'permission_error';
	if (protocol === 'anthropic' && response.status === 404) type = 'not_found_error';
	const error = { type, message: typeof message === 'string' ? message : 'Upstream request failed' };
	const headers = sanitizeRewrappedHeaders(response.headers);
	headers.set('Content-Type', 'application/json');
	return Response.json(protocol === 'anthropic' ? { type: 'error', error } : { error: { ...error, code } }, {
		status: response.status, headers,
	});
}

export async function parseJsonModelBody(
	c: Context<AuthedEnv>
): Promise<PipelineParseResult<Record<string, unknown>> | Response> {
	let body: { model?: string; [k: string]: unknown };
	try {
		body = await c.req.json();
	} catch {
		return gatewayErrorJson(c, {
			status: 400,
			code: GatewayErrorCode.invalidJson,
			message: 'Invalid JSON body',
		});
	}
	const rawModelId = typeof body.model === 'string' ? body.model.trim() : '';
	if (!rawModelId) {
		return gatewayErrorJson(c, {
			status: 400,
			code: GatewayErrorCode.missingModel,
			message: 'Missing model',
		});
	}
	return { body, rawModelId };
}
