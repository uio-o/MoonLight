/**
 * Gemini 图片模型走原生 generateContent 透传，按 usageMetadata 的 TEXT / IMAGE 分项计费。
 * 入口仍是 `POST /v1beta/models/{model}:{generateContent|streamGenerateContent}`。
 * 没有非 thought 图片、客户端取消、网关超时都不扣费。
 */
import {
	buildImagePrecheckUsage,
	estimateGeminiImageOutputTokens,
	GEMINI_GENERATE_OPERATION,
	GEMINI_IMAGE_PRECHECK_TEXT_OUTPUT_HEADROOM,
	isImageGenerationModel,
	type GatewayRepositories,
	type ModelKindFields,
	type ResolvedModelSurfaceRow,
} from '@octafuse/core';
import {
	countGeminiReferenceImages,
	geminiImageBillingSize,
	requestedGeminiImageCount,
} from '@octafuse/core/gemini-image-native';
import type { Context } from 'hono';
import type { ApiKeyContext } from '../../middleware/auth';
import { canAffordImageCost, estimateImageBudgetPrecheck, recordImageUsage } from '../../services/image-usage-charge';
import { apiKeyHasBalance } from '../../services/tool-usage-charge';
import { resolveRoutesForSurface, type RouteResult } from '../../services/model-router';
import type { ResolvedModelRouting } from '../../services/resolve-model-route-group';
import {
	buildAffinityKey,
	buildTierKeyPrefix,
	resolveRouteStrategyPlan,
} from '../../services/route-strategies';
import { proxyGeminiImagePassthrough, type ProxyResult } from '../../services/proxy';
import { resolveImageTimeoutMs } from '../../services/upstream-timeout-env';
import { buildRouteRequestBody } from '../../services/route-default-params';
import { finalizeRequestLogJson } from '../../services/request-log-shared';
import { formatHttpErrorTextForRequestLog, materializeNonOkResponse } from '../../services/request-log-record-status';
import {
	maybeBlockUserModelCircuit,
	maybeTriggerUserModelCircuitFromUpstream,
	markUserModelSuccess,
} from '../../services/user-model-circuit-route';
import { GATEWAY_ERROR_CODE_HEADER, GatewayErrorCode, NO_AVAILABLE_ROUTE_MESSAGE } from '../../services/gateway-error-codes';
import { geminiImageError } from '../../services/gemini-openai-image-conversion';
import { gatewayErrorJson, withGatewayRequestIdHeader } from '../../services/gateway-error-response';
import { RequestTimingCollector } from '../../services/request-timing';
import { scheduleBackgroundWork } from '../../runtime/schedule-background-work';
import { stickyConfigFromSurface } from '../../services/provider-sticky-routing';
import type { AuthedEnv } from '../../services/proxy-pipeline';
import { geminiBodyRedactedForLog, type GeminiAction } from './gemini';
import { resolveMoonlightRouteSurface, type MoonlightResolution } from '../../services/moonlight-route-surface';
import { randomUUID } from 'node:crypto';
import { createMoonlightDispatchAuthorizationGate, MoonlightDispatchAuthorizationRevokedError } from '../../services/failover-dispatch';

/** 图片模型走原生生图透传；文本模型继续走原来的 Gemini 管线。 */
export function geminiPathUsesImagePassthrough(model: ModelKindFields): boolean {
	return isImageGenerationModel(model);
}

export async function forwardGeminiImageGeneration(
	c: Context<AuthedEnv>,
	preview: ResolvedModelRouting,
	action: GeminiAction,
	rawModelId: string,
	moonlight?: Extract<MoonlightResolution, { kind: 'resolved' }>,
): Promise<Response> {
	const repos = c.get('repositories');
	const apiKey = c.get('apiKey');
	const start = Date.now();
	const timing = new RequestTimingCollector();
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return gatewayErrorJson(c, { status: 400, code: GatewayErrorCode.invalidJson, message: 'Invalid JSON body' });
	}
	if (body == null || typeof body !== 'object' || Array.isArray(body)) {
		return gatewayErrorJson(c, {
			status: 400,
			code: GatewayErrorCode.invalidRequest,
			message: 'JSON body must be an object',
		});
	}
	return forwardGeminiImage(c, repos, apiKey, preview, action, body as Record<string, unknown>, start, timing, rawModelId, moonlight);
}

async function forwardGeminiImage(
	c: Context<AuthedEnv>,
	repos: GatewayRepositories,
	apiKey: ApiKeyContext,
	preview: ResolvedModelRouting,
	action: GeminiAction,
	requestBody: Record<string, unknown>,
	start: number,
	timing: RequestTimingCollector,
	rawModelId: string,
	moonlight?: Extract<MoonlightResolution, { kind: 'resolved' }>,
): Promise<Response> {
	let model = preview.model;
	let baseModelId = preview.baseModelId;
	let effectiveRouteGroup = preview.explicitGroup?.trim() || 'default';
	let routes: RouteResult[];
	let poolStrategy: string | null = null;
	let poolTierStrategies: string | null = null;
	let stickySurface: ResolvedModelSurfaceRow | null = null;
	if (moonlight) {
		const validated = await resolveMoonlightRouteSurface(repos, {
			apiKey,
			rawModelId,
			requestProtocol: 'gemini',
			requestOperation: GEMINI_GENERATE_OPERATION,
			requestKind: 'image',
			body: requestBody,
			geminiStreaming: action === 'streamGenerateContent',
		});
		if (validated.kind !== 'resolved') {
			const denied = validated.kind === 'denied' ? validated : {
				status: 403, code: GatewayErrorCode.scopeDenied, message: 'Model access changed during routing',
			};
			return Response.json(geminiImageError(denied.status, denied.message), {
				status: denied.status, headers: { [GATEWAY_ERROR_CODE_HEADER]: denied.code },
			});
		}
		moonlight = validated;
		model = moonlight.model;
		baseModelId = moonlight.baseModelId;
		effectiveRouteGroup = moonlight.effectiveRouteGroup;
		routes = moonlight.loaded.routes;
		poolStrategy = moonlight.loaded.poolStrategy;
		poolTierStrategies = moonlight.loaded.poolTierStrategies;
		stickySurface = moonlight.loaded.stickySurface;
	} else {
		let resolvedSurface;
		try {
			resolvedSurface = await resolveRoutesForSurface(repos, {
				modelId: baseModelId,
				routeGroup: effectiveRouteGroup,
				requestProtocol: 'gemini',
				requestOperation: GEMINI_GENERATE_OPERATION,
			});
		} catch (err) {
			return gatewayErrorJson(c, {
				status: 502,
				code: GatewayErrorCode.routeResolutionFailed,
				message: err instanceof Error ? err.message : 'Model route resolution failed',
			});
		}
		if (resolvedSurface.routes.length === 0) {
			return gatewayErrorJson(c, { status: 404, code: GatewayErrorCode.noRoute, message: NO_AVAILABLE_ROUTE_MESSAGE });
		}
		routes = resolvedSurface.routes;
		poolStrategy = resolvedSurface.surface?.pool_strategy ?? null;
		poolTierStrategies = resolvedSurface.surface?.pool_tier_strategies ?? null;
		stickySurface = resolvedSurface.surface ?? null;
	}
	const modelNameForLog =
		model.display_name != null && String(model.display_name).trim() !== ''
			? String(model.display_name).trim()
			: baseModelId;
	if (!apiKeyHasBalance(apiKey)) {
		return gatewayErrorJson(c, { status: 403, code: GatewayErrorCode.budgetExceeded, message: 'Budget exceeded' });
	}
	const referenceCount = countGeminiReferenceImages(requestBody);
	const requestedCount = requestedGeminiImageCount(requestBody);
	const size = geminiImageBillingSize(requestBody);
	const imageOperation = referenceCount > 0 ? 'edits' : 'generations';
	const search = c.req.url.includes('?') ? c.req.url.slice(c.req.url.indexOf('?')) : '';
	const precheckUsage = buildImagePrecheckUsage({
		size,
		imageCount: requestedCount,
		isEdit: referenceCount > 0,
		referenceCount,
		outputTokensPerImage: estimateGeminiImageOutputTokens(size),
		textOutputTokens: GEMINI_IMAGE_PRECHECK_TEXT_OUTPUT_HEADROOM,
	});
	const estimate = await estimateImageBudgetPrecheck(
		repos,
		{
			modelPricingProfileJson: model.pricing_profile ?? null,
			catalogModelId: baseModelId,
			userChargedCostFactorsJson: apiKey.chargedCostFactors,
			routeGroup: effectiveRouteGroup,
			quality: 'auto',
			size,
			imageCount: requestedCount,
			isEdit: referenceCount > 0,
			referenceCount,
			operation: imageOperation,
			requestStartedAtMs: start,
		},
		routes.map((route) => route.priceOverrideRaw),
		{ usage: precheckUsage, routes },
	);
	if (
		!canAffordImageCost(
			apiKey.budgetMax,
			apiKey.budgetSpent,
			estimate.chargedCost,
			apiKey.walletGranted,
			apiKey.walletSpent,
		)
	) {
		return gatewayErrorJson(c, { status: 403, code: GatewayErrorCode.budgetExceeded, message: 'Budget exceeded' });
	}
	const requestBodyForLog = finalizeRequestLogJson(geminiBodyRedactedForLog(requestBody, action));
	const circuitBlocked = maybeBlockUserModelCircuit(c, repos, apiKey, {
		baseModelId,
		modelNameForLog,
		requestBodyForLog,
		requestProtocol: 'gemini',
		startMs: start,
		timing,
		clientErrorCircuitEnabled: false,
	});
	if (circuitBlocked) return circuitBlocked;
	const strategyPlan = await resolveRouteStrategyPlan({
		routePolicyRaw: model.route_policy ?? null,
		poolStrategy,
		poolTierStrategies,
		protocol: 'gemini',
		capability: GEMINI_GENERATE_OPERATION,
		routeGroup: effectiveRouteGroup,
		repos,
	});
	timing.markGatewayComplete();
	const streaming = action === 'streamGenerateContent';
	let proxyResult: ProxyResult;
	try {
		proxyResult = await proxyGeminiImagePassthrough(repos, routes, action, requestBody, search, c.req.raw.signal, {
		affinityKey: buildAffinityKey(apiKey.userId, baseModelId, effectiveRouteGroup, 'gemini'),
		tierKeyPrefix: buildTierKeyPrefix(baseModelId, effectiveRouteGroup, 'gemini'),
		strategy: strategyPlan.base,
		tierStrategies: strategyPlan.tierOverrides,
		timing,
		sticky: stickyConfigFromSurface(stickySurface),
		inboundHeaders: c.req.raw.headers,
		upstreamTimeoutMs: resolveImageTimeoutMs(c.env),
		...(moonlight ? { beforeDispatch: createMoonlightDispatchAuthorizationGate(repos.client, {
			keyId: apiKey.keyId, userId: apiKey.userId, groupId: moonlight.groupId, modelId: baseModelId,
		}) } : {}),
		});
	} catch (error) {
		if (!(error instanceof MoonlightDispatchAuthorizationRevokedError) || repos.client.driver !== 'postgres') throw error;
		const requestLogId = randomUUID();
		await repos.client.raw`INSERT INTO octafuse_gateway.api_key_request_logs
			(id, user_id, api_key_id, model_id, model_name, request_protocol, request_operation, status, error_message, charged_cost, created_at)
			VALUES (${requestLogId}, ${apiKey.userId}, ${apiKey.keyId}, ${baseModelId}, ${modelNameForLog}, 'gemini', ${GEMINI_GENERATE_OPERATION}, 'error', 'Model not allowed for this key [gateway.scope_denied]', 0, ${new Date().toISOString()})`;
		const denied = geminiImageError(403, 'Model not allowed for this key');
		return withGatewayRequestIdHeader(Response.json(denied, { status: 403, headers: { [GATEWAY_ERROR_CODE_HEADER]: GatewayErrorCode.scopeDenied } }), requestLogId);
	}
	const { response, errorBodyText, internalErrorCode, classification, isGatewaySelfError } =
		await materializeNonOkResponse(proxyResult.response, { requestProtocol: 'gemini' });
	if (!streaming) await proxyResult.usagePromise.catch(() => undefined);
	if (response.ok && !streaming && (proxyResult.meta?.imageCount ?? 0) > 0) {
		markUserModelSuccess(apiKey.userId, baseModelId);
	}
	const userModelCircuitEvent =
		!response.ok && errorBodyText != null && !isGatewaySelfError
			? maybeTriggerUserModelCircuitFromUpstream(
					apiKey.userId,
					baseModelId,
					proxyResult.response.status,
					proxyResult.response.headers.get('content-type'),
					errorBodyText,
					formatHttpErrorTextForRequestLog(proxyResult.response.status, proxyResult.response.headers.get('content-type'), errorBodyText),
					{ clientErrorCircuitEnabled: false, surfaceCategory: 'images', classification, isGatewaySelfError },
				)
			: null;
	const alertCircuitEvents = userModelCircuitEvent
		? [...proxyResult.circuitEvents, userModelCircuitEvent]
		: proxyResult.circuitEvents;
	const requestLogId = crypto.randomUUID();
	scheduleBackgroundWork(
		c,
		(async () => {
			if (streaming) await proxyResult.usagePromise.catch(() => undefined);
			const imageAbortReason = proxyResult.meta?.imageAbortReason ?? null;
			const imageCount = response.ok && (moonlight || imageAbortReason == null) ? Math.max(0, proxyResult.meta?.imageCount ?? 0) : 0;
			if (streaming && response.ok && imageAbortReason == null && imageCount > 0 && !proxyResult.meta?.streamInterrupted) {
				markUserModelSuccess(apiKey.userId, baseModelId);
			}
			const status = imageCount > 0 ? 'success' : 'error';
			const stickyTraceSnapshot = proxyResult.stickyTrace ? await proxyResult.stickyTrace() : null;
			const upstreamMerged = buildRouteRequestBody(proxyResult.chosenRoute, requestBody) as Record<string, unknown>;
			await recordImageUsage({
				requestLogId,
				streamInterrupted: proxyResult.meta?.streamInterrupted || (streaming && imageAbortReason === 'gateway_timeout'),
				repos,
				apiKeyId: apiKey.keyId,
				userId: apiKey.userId,
				userEmail: apiKey.userEmail,
				ingressHost: apiKey.ingressHost,
				modelId: baseModelId,
				providerId: proxyResult.chosenRoute.providerId,
				providerModelName: proxyResult.chosenRoute.providerModelName,
				modelName: modelNameForLog,
				providerName: proxyResult.chosenRoute.providerName,
				providerKind: proxyResult.chosenRoute.providerKind ?? null,
				requestBody: requestBodyForLog,
				upstreamRequestBody: finalizeRequestLogJson(geminiBodyRedactedForLog(upstreamMerged, action)),
				requestProtocol: 'gemini',
				requestOperation: GEMINI_GENERATE_OPERATION,
				upstreamProtocol: proxyResult.chosenRoute.upstreamProtocol,
				upstreamOperation: proxyResult.chosenRoute.upstreamOperation,
				modelSurfaceId: proxyResult.chosenRoute.modelSurfaceId,
				routePoolId: proxyResult.chosenRoute.routePoolId,
				routeTargetId: proxyResult.chosenRoute.targetId,
				adapter: proxyResult.chosenRoute.adapter,
				stickyTrace: stickyTraceSnapshot,
				routeGroup: effectiveRouteGroup,
				status,
				latencyMs: Date.now() - start,
				errorMessage:
					status === 'error'
						? errorBodyText != null
							? formatHttpErrorTextForRequestLog(
									proxyResult.response.status,
									proxyResult.response.headers.get('content-type'),
									errorBodyText,
								)
							: imageAbortReason != null
								? imageAbortReason
								: response.ok
									? 'Upstream returned no image data'
									: `HTTP ${proxyResult.response.status}`
						: undefined,
				gatewayErrorCode: internalErrorCode,
				billing: {
					moonlight: proxyResult.chosenRoute.moonlight?.pricing,
					modelPricingProfileJson: model.pricing_profile ?? null,
					catalogModelId: baseModelId,
					userChargedCostFactorsJson: apiKey.chargedCostFactors,
					routeGroup: effectiveRouteGroup,
					routePriceOverrideJson: proxyResult.chosenRoute.priceOverrideRaw,
					quality: 'auto',
					size,
					imageCount: requestedCount,
					isEdit: referenceCount > 0,
					referenceCount,
					operation: imageOperation,
					requestStartedAtMs: start,
				},
				effectiveImageCount: imageCount,
				imageUsage: moonlight || status === 'success' ? (proxyResult.meta?.imageUsage ?? null) : null,
				resultConfirmed: status === 'success',
				imageAbortReason,
				clientAbortPrecheck:
					imageAbortReason === 'client_abort' || imageAbortReason === 'gateway_timeout' ? estimate : null,
				providerKeyId: proxyResult.chosenRoute.providerKeyId ?? null,
				providerKeyLabel: proxyResult.chosenRoute.providerKeyLabel ?? null,
				providerKeyFingerprint: proxyResult.chosenRoute.providerKeyFingerprint ?? null,
				upstreamRequestId: proxyResult.upstreamRequestId,
				timing: timing.snapshot(),
				circuitEvents: alertCircuitEvents.length > 0 ? alertCircuitEvents : undefined,
				suppressErrorAlert: proxyResult.suppressErrorAlert || undefined,
			});
		})().catch((error) => {
			console.error(
				`[Gateway Image] record Gemini image passthrough failed baseModelId=${baseModelId} error=${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}),
	);
	if (proxyResult.stickyMutationPromise) scheduleBackgroundWork(c, proxyResult.stickyMutationPromise);
	return moonlight ? withGatewayRequestIdHeader(response, requestLogId) : response;
}
