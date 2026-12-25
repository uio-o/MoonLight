/**
 * 图片计费：token 分项（text / image in / image out）或 per_image 按张 × 路由 factor。
 * 无有效目录价则不计费（legacy 仅 image 块须显式 `image_billing_mode: per_image`）。
 * 日志不落 prompt 原文 / 参考图 / Base64。
 */
import type { GatewayRepositories, UpstreamProtocol } from '@octafuse/core';
import {
	EMPTY_IMAGE_TOKEN_USAGE,
	buildImagePrecheckUsage,
	changedFieldsToJson,
	computeChangedFields,
	computeImagePerImageMeteredCost,
	computeImageTokenMeteredCost,
	getBusinessTimezone,
	getUserBudgetSnapshot,
	insertRequestUsageAndChargeTx,
	parsePricingProfile,
	resolveRouteEffectiveFactors,
	toProviderFactorAudit,
	PRICING_AUDIT_JSON_SCHEMA_VERSION,
	profileHasImagePerImagePricing,
	profileHasImageTokenPricing,
	resolveChargedBillingPrices,
	resolveDailyScheduleFactor,
	resolveImageBillingMode,
	resolveImageCatalogUnitPrice,
	resolveStandardBillingPrices,
	resolveSupplierBillingPrices,
	roundGatewayMoney,
	scaleBillingPrices,
	toScheduleAudit,
	applyUserChargedCostToBreakdown,
	getUserChargedCostFactorMode,
	snapshotToJson,
	snapshotWithOverrides,
	splitChargeFromBudgetSnapshot,
	userRowToSnapshot,
	type ImageTokenUsage,
	type ParsedPricingProfile,
	type PriceResolutionAuditSide,
	type UserChargedCostFactorMode,
} from '@octafuse/core';
import { priceAttempt, pricingUnit, settleMoonlight, type MoonlightPricing } from './moonlight-settlement';
import type { RouteResult } from './model-router';
import { canAffordToolCost } from './tool-usage-charge';
import type { GatewayCircuitAlertEvent } from './circuit-alert-types';
import type { GatewayErrorCodeValue } from './gateway-error-codes';
import { fireGatewayErrorWebhooks } from './alert-webhook';
import type { RequestTimingSnapshot } from './request-timing';

export type ImageBillingParams = {
	moonlight?: MoonlightPricing;
	modelPricingProfileJson?: string | null;
	routePriceOverrideJson?: string | null;
	quality?: string | null;
	size?: string | null;
	imageCount: number;
	/** generations vs edits（token 预检是否加 image input 余量） */
	isEdit?: boolean;
	/** edits / generations 参考图张数 */
	referenceCount?: number;
	/** 请求进入 Gateway 的时间；分时时段倍率在该时刻锁定 */
	requestStartedAtMs?: number;
	operation?: 'generations' | 'edits';
	/** 目录 `models.id`，用于查找用户 Charged 折扣 */
	catalogModelId?: string;
	/** `users.charged_cost_factors` JSON */
	userChargedCostFactorsJson?: string | null;
	/** 本次请求的 route group；缺省按 `default` 查找用户倍率 */
	routeGroup?: string | null;
	/** 全局合成模式；入口函数会从 system_config 填入 */
	userChargedCostFactorMode?: UserChargedCostFactorMode;
};

export type ImageCostBreakdown = {
	unitPrice: number;
	imageCount: number;
	meteredCost: number;
	standardCost: number;
	chargedCost: number;
	meteredFactor: number;
	chargedFactor: number;
	pricingAuditJson: string;
	/** token 路径写入日志的列；per_image 全 0 */
	logTokens: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		totalTokens: number;
	};
	logImageCounts?: { inputImageCount: number; outputImageCount: number };
	billingKind: 'image_tokens' | 'image_per_image';
};

function withUserImageChargedFactor(
	breakdown: ImageCostBreakdown,
	params: ImageBillingParams
): ImageCostBreakdown {
	return applyUserChargedCostToBreakdown(
		breakdown,
		params.userChargedCostFactorsJson,
		params.catalogModelId ?? '',
		{ mode: params.userChargedCostFactorMode, routeGroup: params.routeGroup }
	);
}

async function resolveImageBillingParams(
	repos: GatewayRepositories,
	params: ImageBillingParams
): Promise<ImageBillingParams> {
	if (params.moonlight) return { ...params, userChargedCostFactorMode: params.moonlight.discountMode };
	if (params.userChargedCostFactorMode) {
		return params;
	}
	return {
		...params,
		userChargedCostFactorMode: await getUserChargedCostFactorMode(repos),
	};
}

export type UncertainResultUsageSource =
	| 'client_abort_precheck'
	| 'gateway_timeout_precheck'
	| 'client_abort_no_charge'
	| 'gateway_timeout_no_charge'
	| 'uncertain_requested';

export type ImageAbortReason = 'client_abort' | 'gateway_timeout';

export type ShouldChargeUncertainImageResultParams = {
	status: 'success' | 'error';
	mode: ReturnType<typeof resolveImageBillingMode>;
	profile: ParsedPricingProfile | null;
	imageAbortReason?: ImageAbortReason | null;
	clientAbortPrecheck?: { chargedCost: number } | null;
};

/**
 * 未确认结果（客户端取消 / Gateway 超时）是否向用户扣费。
 * token / per_image 一律不扣（与上游 4xx/5xx 对齐）；`uncertain_result_policy` 不再作为 abort 扣费开关。
 */
export function shouldChargeUncertainImageResult(
	_params: ShouldChargeUncertainImageResultParams
): boolean {
	return false;
}

function pricingAtUtcFromParams(requestStartedAtMs?: number): Date {
	const requestedPricingAtUtc =
		typeof requestStartedAtMs === 'number' && Number.isFinite(requestStartedAtMs)
			? new Date(requestStartedAtMs)
			: new Date();
	return Number.isNaN(requestedPricingAtUtc.getTime()) ? new Date() : requestedPricingAtUtc;
}

async function resolveRouteFactors(
	repos: GatewayRepositories,
	routePriceOverrideJson: string | null | undefined,
	requestStartedAtMs?: number,
	modelPricingProfileJson?: string | null,
	timezone?: string
): Promise<{
	meteredFactor: number;
	chargedFactor: number;
	catalogFactor: number;
	catalogSchedule: ReturnType<typeof toScheduleAudit>;
	meteredAuditExtras: Pick<
		PriceResolutionAuditSide,
		'base_factor' | 'schedule' | 'effective_factor' | 'provider_factor'
	>;
	chargedAuditExtras: Pick<
		PriceResolutionAuditSide,
		'base_factor' | 'schedule' | 'effective_factor' | 'provider_factor'
	>;
}> {
	const pricingAtUtc = pricingAtUtcFromParams(requestStartedAtMs);
	const businessTimezone = timezone ?? await getBusinessTimezone(repos);
	const routeFactors = resolveRouteEffectiveFactors({
		priceOverrideJson: routePriceOverrideJson ?? null,
		nowUtc: pricingAtUtc,
		timezone: businessTimezone,
	});
	const catalogProfile = parsePricingProfile(modelPricingProfileJson ?? null);
	const catalogSch = resolveDailyScheduleFactor(
		catalogProfile?.schedule ?? [],
		pricingAtUtc,
		businessTimezone
	);
	const providerAudit = toProviderFactorAudit(routeFactors.provider);
	const schSide = (
		side: typeof routeFactors.charged,
		effective: number
	): Pick<PriceResolutionAuditSide, 'base_factor' | 'schedule' | 'effective_factor' | 'provider_factor'> => ({
		base_factor: side.base,
		schedule: toScheduleAudit(side.schedule),
		effective_factor: effective,
		provider_factor: providerAudit,
	});
	return {
		meteredFactor: routeFactors.meteredTotal,
		chargedFactor: routeFactors.chargedTotal,
		catalogFactor: catalogSch.factor,
		catalogSchedule: toScheduleAudit(catalogSch),
		meteredAuditExtras: schSide(routeFactors.metered, routeFactors.meteredTotal),
		chargedAuditExtras: schSide(routeFactors.charged, routeFactors.chargedTotal),
	};
}

function zeroImageCostBreakdown(
	params: ImageBillingParams,
	factors: Awaited<ReturnType<typeof resolveRouteFactors>>,
	billingKind: ImageCostBreakdown['billingKind'],
	audit: Record<string, unknown>
): ImageCostBreakdown {
	return withUserImageChargedFactor(
		{
			unitPrice: 0,
			imageCount: Math.max(0, Math.floor(params.imageCount)),
			meteredCost: 0,
			standardCost: 0,
			chargedCost: 0,
			meteredFactor: factors.meteredFactor,
			chargedFactor: factors.chargedFactor,
			pricingAuditJson: JSON.stringify({
				v: PRICING_AUDIT_JSON_SCHEMA_VERSION,
				kind: billingKind,
				...audit,
			}),
			logTokens: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
			},
			logImageCounts: { inputImageCount: 0, outputImageCount: 0 },
			billingKind,
		},
		params
	);
}

function estimateImageTokenCosts(
	params: ImageBillingParams,
	usage: ImageTokenUsage,
	factors: Awaited<ReturnType<typeof resolveRouteFactors>>,
	auditExtra?: Record<string, unknown>
): ImageCostBreakdown {
	// Image 目录价通常为单档 flat；仍复用 LLM 的 input-tokens 选档 API（basis 取 text+image_input）。
	const basis = usage.text_tokens + usage.image_input_tokens;
	const supplier = resolveSupplierBillingPrices({
		basisInputTokens: basis,
		modelPricingProfileJson: params.modelPricingProfileJson,
		catalogScheduleFactor: factors.catalogFactor,
		catalogSchedule: factors.catalogSchedule,
	});
	const standard = resolveStandardBillingPrices({
		basisInputTokens: basis,
		modelPricingProfileJson: params.modelPricingProfileJson,
		catalogScheduleFactor: factors.catalogFactor,
		catalogSchedule: factors.catalogSchedule,
	});
	const charged = resolveChargedBillingPrices({
		basisInputTokens: basis,
		modelPricingProfileJson: params.modelPricingProfileJson,
		catalogScheduleFactor: factors.catalogFactor,
		catalogSchedule: factors.catalogSchedule,
	});

	const supplierPrices = scaleBillingPrices(supplier.prices, factors.meteredFactor);
	const chargedPrices = scaleBillingPrices(charged.prices, factors.chargedFactor);

	const meteredCost = roundGatewayMoney(computeImageTokenMeteredCost(usage, supplierPrices));
	const standardCost = roundGatewayMoney(computeImageTokenMeteredCost(usage, standard.prices));
	const chargedCost = roundGatewayMoney(computeImageTokenMeteredCost(usage, chargedPrices));

	const pricingAuditJson = JSON.stringify({
		v: PRICING_AUDIT_JSON_SCHEMA_VERSION,
		kind: 'image_tokens',
		quality: params.quality ?? null,
		size: params.size ?? null,
		...(auditExtra ?? {}),
		tokens: {
			text: usage.text_tokens,
			cached_text: usage.cached_text_tokens,
			image_input: usage.image_input_tokens,
			cached_image_input: usage.cached_image_input_tokens,
			text_output: usage.text_output_tokens,
			image_output: usage.image_output_tokens,
			total: usage.total_tokens,
		},
		snapshot: {
			supplier: {
				...supplier.audit,
				source: 'model_x_factor',
				...factors.meteredAuditExtras,
				prices: supplierPrices,
			},
			standard: {
				...standard.audit,
				source: 'model',
				prices: standard.prices,
			},
			user_charge: {
				...charged.audit,
				source: 'model_x_factor',
				...factors.chargedAuditExtras,
				prices: chargedPrices,
			},
		},
	});

	return withUserImageChargedFactor(
		{
		unitPrice: 0,
		imageCount: Math.max(0, Math.floor(params.imageCount)),
		meteredCost,
		standardCost,
		chargedCost,
		meteredFactor: factors.meteredFactor,
		chargedFactor: factors.chargedFactor,
		pricingAuditJson,
		logTokens: {
			inputTokens: usage.text_tokens,
			outputTokens: usage.image_output_tokens + usage.text_output_tokens,
			cacheReadTokens: usage.cached_text_tokens,
			cacheWriteTokens: 0,
			totalTokens: usage.total_tokens,
		},
		logImageCounts: { inputImageCount: 0, outputImageCount: 0 },
		billingKind: 'image_tokens',
		},
		params
	);
}

function estimateImagePerImageCosts(
	params: ImageBillingParams,
	profile: ParsedPricingProfile,
	factors: Awaited<ReturnType<typeof resolveRouteFactors>>,
	options?: { outputCount?: number; referenceCount?: number; auditExtra?: Record<string, unknown> }
): ImageCostBreakdown {
	const imageCfg = profile.image!;
	const outputCount = Math.max(0, Math.floor(options?.outputCount ?? params.imageCount));
	const referenceCount = Math.max(
		0,
		Math.floor(options?.referenceCount ?? params.referenceCount ?? 0)
	);
	const outputUnitPrice = resolveImageCatalogUnitPrice(
		imageCfg,
		params.quality,
		params.size,
		'output'
	);
	const inputUnitPrice = resolveImageCatalogUnitPrice(
		imageCfg,
		params.quality,
		params.size,
		'input'
	);
	const baseCost = computeImagePerImageMeteredCost({
		outputCount,
		referenceCount,
		outputUnitPrice,
		inputUnitPrice,
	});
	const catalogBase = baseCost * factors.catalogFactor;
	const meteredCost = roundGatewayMoney(catalogBase * factors.meteredFactor);
	const standardCost = roundGatewayMoney(catalogBase);
	const chargedCost = roundGatewayMoney(catalogBase * factors.chargedFactor);

	const pricingAuditJson = JSON.stringify({
		v: PRICING_AUDIT_JSON_SCHEMA_VERSION,
		kind: 'image_per_image',
		quality: params.quality ?? null,
		size: params.size ?? null,
		output_unit_price: outputUnitPrice,
		input_unit_price: inputUnitPrice,
		input_image_count: referenceCount,
		output_image_count: outputCount,
		...(params.operation ? { operation: params.operation } : {}),
		metered_factor: factors.meteredFactor,
		charged_factor: factors.chargedFactor,
		provider_factor: factors.chargedAuditExtras.provider_factor,
		catalog_schedule: factors.catalogSchedule,
		...(options?.auditExtra ?? {}),
	});

	return withUserImageChargedFactor(
		{
			unitPrice: outputUnitPrice,
			imageCount: outputCount,
			meteredCost,
			standardCost,
			chargedCost,
			meteredFactor: factors.meteredFactor,
			chargedFactor: factors.chargedFactor,
			pricingAuditJson,
			logTokens: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
			},
			logImageCounts: { inputImageCount: referenceCount, outputImageCount: outputCount },
			billingKind: 'image_per_image',
		},
		params
	);
}

/**
 * 估算用户应付（含路由倍率）；用于预检额度。
 * token：保守预检 usage；per_image：按请求张数 × 目录单价。
 */
export async function estimateImageCosts(
	repos: GatewayRepositories,
	params: ImageBillingParams,
	options?: { usage?: ImageTokenUsage | null; auditExtra?: Record<string, unknown> }
): Promise<ImageCostBreakdown> {
	const billing = await resolveImageBillingParams(repos, params);
	const profile = parsePricingProfile(billing.modelPricingProfileJson ?? null);
	const factors = await resolveRouteFactors(
		repos,
		billing.routePriceOverrideJson,
		billing.requestStartedAtMs,
		billing.modelPricingProfileJson,
		billing.moonlight?.timezone
	);
	const mode = resolveImageBillingMode(profile);

	if (mode === 'per_image' && profile && profileHasImagePerImagePricing(profile)) {
		return estimateImagePerImageCosts(billing, profile, factors, {
			outputCount: billing.imageCount,
			referenceCount: billing.referenceCount,
			auditExtra: options?.auditExtra,
		});
	}

	if (profile && (billing.moonlight
		? pricingUnit(billing.modelPricingProfileJson ?? null, true, billing.isEdit) === 'million_image_tokens'
		: mode === 'token' && profileHasImageTokenPricing(profile))) {
		const usage =
			options?.usage ??
			buildImagePrecheckUsage({
				quality: billing.quality,
				size: billing.size,
				isEdit: billing.isEdit,
				imageCount: billing.imageCount,
				referenceCount: billing.referenceCount,
			});
		return estimateImageTokenCosts(billing, usage, factors, options?.auditExtra);
	}

	return zeroImageCostBreakdown(billing, factors, 'image_tokens', {
		error: 'missing_image_pricing',
	});
}

/**
 * 预算预检：对全部候选路由分别估算，取 **最高 charged_cost**。
 * 避免首路由失败后由更高 charged_factor 的 failover 路由成功导致预算越界。
 */
export async function estimateImageBudgetPrecheck(
	repos: GatewayRepositories,
	params: Omit<ImageBillingParams, 'routePriceOverrideJson'>,
	routePriceOverrideJsons: Array<string | null | undefined>,
	options?: { usage?: ImageTokenUsage | null; routes?: RouteResult[] }
): Promise<ImageCostBreakdown> {
	const overrides =
		routePriceOverrideJsons.length > 0 ? routePriceOverrideJsons : [null];
	let best: ImageCostBreakdown | null = null;
	for (const [index, override] of overrides.entries()) {
		const candidate = options?.routes?.[index]?.moonlight;
		const costs = await estimateImageCosts(
			repos,
			{
				...params,
				routePriceOverrideJson: override ?? null,
				moonlight: candidate?.pricing,
			},
			options?.usage ? { usage: options.usage } : undefined
		);
		if (candidate && (candidate.pricing.breakEven || candidate.pricing.billingMode === 'upstream_cost')) {
			const attempt = {
				...candidate.target, imageCount: params.imageCount,
				imageUsage: options?.usage ?? buildImagePrecheckUsage(params),
			};
			const estimate = priceAttempt(attempt, pricingAtUtcFromParams(params.requestStartedAtMs), candidate.pricing.timezone, {
				count: params.imageCount, referenceCount: params.referenceCount ?? 0, quality: params.quality, size: params.size,
			});
			costs.chargedCost = candidate.pricing.billingMode === 'upstream_cost'
				? estimate.cost ?? 0 : Math.max(costs.chargedCost, estimate.cost ?? 0);
		}
		if (!best || costs.chargedCost > best.chargedCost) {
			best = costs;
		}
	}
	return best!;
}

export function canAffordImageCost(
	budgetMax: number | null,
	budgetSpent: number,
	chargedCost: number,
	walletGranted = 0,
	walletSpent = 0
): boolean {
	return canAffordToolCost(budgetMax, budgetSpent, chargedCost, walletGranted, walletSpent);
}

/** 将 breakdown 标为未确认结果扣费审计（client abort / gateway timeout / 按请求张数）。 */
export function withUncertainResultAudit(
	costs: ImageCostBreakdown,
	usageSource: UncertainResultUsageSource
): ImageCostBreakdown {
	let audit: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(costs.pricingAuditJson) as unknown;
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			audit = parsed as Record<string, unknown>;
		}
	} catch {
		/* keep empty */
	}
	return {
		...costs,
		pricingAuditJson: JSON.stringify({
			...audit,
			usage_source: usageSource,
		}),
	};
}

/** 将预算预检 breakdown 标为客户端取消扣费审计。 */
export function withClientAbortPrecheckAudit(costs: ImageCostBreakdown): ImageCostBreakdown {
	return withUncertainResultAudit(costs, 'client_abort_precheck');
}

function resolveUncertainUsageSource(
	imageAbortReason?: ImageAbortReason | null,
	options?: { charged?: boolean }
): UncertainResultUsageSource {
	const charged = options?.charged ?? true;
	if (imageAbortReason === 'client_abort') {
		return charged ? 'client_abort_precheck' : 'client_abort_no_charge';
	}
	if (imageAbortReason === 'gateway_timeout') {
		return charged ? 'gateway_timeout_precheck' : 'gateway_timeout_no_charge';
	}
	return 'uncertain_requested';
}

export type RecordImageUsageParams = {
	requestLogId?: string;
	streamInterrupted?: boolean;
	repos: GatewayRepositories;
	apiKeyId: string;
	userId: string;
	userEmail: string | null;
	modelId: string;
	providerId: string;
	providerModelName?: string | null;
	modelName?: string | null;
	providerName?: string | null;
	providerKind?: string | null;
	requestBody?: string | null;
	upstreamRequestBody?: string | null;
	requestProtocol: UpstreamProtocol;
	requestOperation?: string | null;
	upstreamProtocol: UpstreamProtocol;
	upstreamOperation?: string | null;
	modelSurfaceId?: string | null;
	routePoolId?: string | null;
	routeTargetId?: string | null;
	adapter?: string | null;
	/** Provider sticky routing observation (merged into route_trace.sticky). */
	stickyTrace?: {
		lookup: string;
		attempted_target: string | null;
		result: string;
	} | null;
	routeGroup: string;
	status: 'success' | 'error';
	latencyMs: number;
	errorMessage?: string | null;
	gatewayErrorCode?: GatewayErrorCodeValue | null;
	billing: ImageBillingParams;
	/** 成功时实际有效图片数（per_image 扣费权威；token 仅日志摘要） */
	effectiveImageCount?: number;
	/** 上游解析的 token usage；token 路径扣费权威 */
	imageUsage?: ImageTokenUsage | null;
	/**
	 * 客户端取消 / Gateway 超时：传入入口预算预检 breakdown，仅作审计对照，不再作为扣费权威。
	 */
	clientAbortPrecheck?: ImageCostBreakdown | null;
	imageAbortReason?: ImageAbortReason | null;
	resultConfirmed?: boolean;
	upstreamSupplierCostUsdTicks?: number | null;
	providerKeyId?: string | null;
	providerKeyLabel?: string | null;
	providerKeyFingerprint?: string | null;
	upstreamRequestId?: string | null;
	timing?: RequestTimingSnapshot | null;
	circuitEvents?: GatewayCircuitAlertEvent[];
	suppressErrorAlert?: boolean;
	/** Request Host (observe only) */
	ingressHost?: string | null;
};

/**
 * 写入用量日志并在成功且 charged>0 时扣费。取消 / 超时 / 明确错误一律不扣。
 */
export async function recordImageUsage(params: RecordImageUsageParams): Promise<{
	requestLogId: string;
	chargedCost: number;
}> {
	const billing = await resolveImageBillingParams(params.repos, params.billing);
	const profile = parsePricingProfile(billing.modelPricingProfileJson ?? null);
	const mode = resolveImageBillingMode(profile);
	const imageAbortReason = params.imageAbortReason ?? null;
	const isUncertainCharge =
		params.status === 'error' &&
		(imageAbortReason === 'client_abort' ||
			imageAbortReason === 'gateway_timeout' ||
			params.clientAbortPrecheck != null);

	const chargeUncertain = shouldChargeUncertainImageResult({
		status: params.status,
		mode,
		profile,
		imageAbortReason,
		clientAbortPrecheck: params.clientAbortPrecheck,
	});

	const outputImageCountForLog =
		params.status === 'success'
			? Math.max(0, Math.floor(params.effectiveImageCount ?? billing.imageCount))
			: chargeUncertain
				? Math.max(0, Math.floor(billing.imageCount))
				: 0;

	let costs: ImageCostBreakdown;
	if (isUncertainCharge) {
		const factors = await resolveRouteFactors(
			params.repos,
			billing.routePriceOverrideJson,
			billing.requestStartedAtMs,
			billing.modelPricingProfileJson,
			billing.moonlight?.timezone
		);
		const billingKind =
			mode === 'per_image' && profile && profileHasImagePerImagePricing(profile)
				? 'image_per_image'
				: 'image_tokens';
		costs = zeroImageCostBreakdown(billing, factors, billingKind, {
			error: 'request_failed',
			result_confirmed: false,
			usage_source: resolveUncertainUsageSource(imageAbortReason, { charged: false }),
		});
	} else if (params.status === 'error') {
		const factors = await resolveRouteFactors(
			params.repos,
			billing.routePriceOverrideJson,
			billing.requestStartedAtMs,
			billing.modelPricingProfileJson,
			billing.moonlight?.timezone
		);
		costs = zeroImageCostBreakdown(billing, factors, 'image_tokens', {
			error: 'request_failed',
		});
	} else if (mode === 'per_image' && profile && profileHasImagePerImagePricing(profile)) {
		const factors = await resolveRouteFactors(
			params.repos,
			billing.routePriceOverrideJson,
			billing.requestStartedAtMs,
			billing.modelPricingProfileJson,
			billing.moonlight?.timezone
		);
		const auditExtra: Record<string, unknown> = { result_confirmed: params.resultConfirmed ?? true };
		if (params.upstreamSupplierCostUsdTicks != null) {
			auditExtra.supplier_cost_usd_ticks = params.upstreamSupplierCostUsdTicks;
		}
		costs = estimateImagePerImageCosts(billing, profile, factors, {
			outputCount: outputImageCountForLog,
			referenceCount: billing.referenceCount,
			auditExtra,
		});
	} else if (profile && (billing.moonlight
		? pricingUnit(billing.modelPricingProfileJson ?? null, true, billing.isEdit) === 'million_image_tokens'
		: mode === 'token' && profileHasImageTokenPricing(profile))) {
		if (params.imageUsage) {
			costs = await estimateImageCosts(
				params.repos,
				{ ...billing, imageCount: outputImageCountForLog },
				{ usage: params.imageUsage }
			);
		} else if (billing.moonlight) {
			// The conservative precheck is not evidence of delivered tokens.
			costs = await estimateImageCosts(params.repos, billing, {
				usage: EMPTY_IMAGE_TOKEN_USAGE, auditExtra: { error: 'missing_upstream_usage' },
			});
		} else {
			const fallbackUsage = buildImagePrecheckUsage({
				quality: billing.quality,
				size: billing.size,
				isEdit: billing.isEdit,
				imageCount: outputImageCountForLog,
				referenceCount: billing.referenceCount,
			});
			costs = await estimateImageCosts(
				params.repos,
				{ ...billing, imageCount: outputImageCountForLog },
				{
					usage: fallbackUsage,
					auditExtra: { usage_source: 'precheck_fallback', error: 'missing_upstream_usage' },
				}
			);
		}
	} else {
		costs = await estimateImageCosts(params.repos, {
			...billing,
			imageCount: outputImageCountForLog,
		});
	}

	const errorWithoutCharge = params.status === 'error' && !chargeUncertain;
	const status = billing.moonlight && imageAbortReason === 'client_abort' ? 'cancelled'
		: params.streamInterrupted && billing.moonlight ? 'incomplete' : params.status;
	const result = billing.moonlight && settleMoonlight(billing.moonlight, {
		status, startedAt: billing.requestStartedAtMs ?? Date.now(), standard: costs.standardCost,
		discounted: costs.chargedCost, pricingAudit: costs.pricingAuditJson,
		image: {
			count: outputImageCountForLog, referenceCount: billing.referenceCount ?? 0,
			size: billing.size, quality: billing.quality, usage: params.imageUsage,
		},
	});
	const chargedCost = result?.chargedCost ?? (errorWithoutCharge ? 0 : costs.chargedCost);
	const meteredCost = result?.meteredCost ?? (errorWithoutCharge ? 0 : costs.meteredCost);
	const standardCost = errorWithoutCharge ? 0 : costs.standardCost;
	const shouldChargeBudget = chargedCost > 0;
	const id = params.requestLogId ?? crypto.randomUUID();
	const userSnapshot = shouldChargeBudget && !result
		? await getUserBudgetSnapshot(params.repos, params.userId)
		: null;
	const beforeSpent = userSnapshot?.budgetSpent ?? 0;
	const split = splitChargeFromBudgetSnapshot(userSnapshot, chargedCost);
	const userRow = shouldChargeBudget && !result ? await params.repos.users.getById(params.userId) : null;
	const afterSpentVal = split.afterPeriodSpent;
	let usageSnaps: { before: string; after: string; changed: string | null } | null = null;
	if (userRow) {
		const beforeS = userRowToSnapshot(userRow);
		const afterS = snapshotWithOverrides(beforeS, {
			budget_spent: afterSpentVal,
			wallet_spent: roundGatewayMoney(Number(userRow.wallet_spent ?? 0) + split.fromWallet),
		});
		usageSnaps = {
			before: snapshotToJson(beforeS),
			after: snapshotToJson(afterS),
			changed: changedFieldsToJson(computeChangedFields(beforeS, afterS)),
		};
	}

	const logInputImages = billing.moonlight ? billing.referenceCount ?? 0 : costs.logImageCounts?.inputImageCount ?? 0;
	const logOutputImages = billing.moonlight ? outputImageCountForLog : costs.logImageCounts?.outputImageCount ?? outputImageCountForLog;

	const rawUsage =
		params.imageUsage?.raw_usage ??
		(params.status === 'success'
			? JSON.stringify({
					image_count: logOutputImages,
					billing_kind: costs.billingKind,
					input_image_count: logInputImages,
					output_image_count: logOutputImages,
				})
			: isUncertainCharge
				? JSON.stringify({
						image_count: logOutputImages,
						billing_kind: costs.billingKind,
						input_image_count: logInputImages,
						output_image_count: logOutputImages,
						usage_source: resolveUncertainUsageSource(imageAbortReason, {
							charged: chargeUncertain,
						}),
					})
				: null);

	console.log(
		`[Gateway Usage] recordImageUsage model_id=${params.modelId} status=${params.status} kind=${costs.billingKind} images=${logOutputImages} input_images=${logInputImages} metered=${meteredCost} standard=${standardCost} charged=${chargedCost}${
			chargeUncertain ? ` uncertain_charge=1 reason=${imageAbortReason ?? 'precheck'}` : ''
		}`
	);

	await insertRequestUsageAndChargeTx(params.repos, {
		userId: params.userId,
		requestLog: {
			id,
			userId: params.userId,
			apiKeyId: params.apiKeyId,
			userEmail: params.userEmail,
			modelId: params.modelId,
			providerId: params.providerId,
			providerModelName: params.providerModelName ?? null,
			modelName: params.modelName ?? null,
			providerName: params.providerName ?? null,
			providerKind: params.providerKind ?? null,
			requestBody: params.requestBody ?? null,
			upstreamRequestBody: params.upstreamRequestBody ?? null,
			requestProtocol: params.requestProtocol,
			requestOperation: params.requestOperation ?? null,
			upstreamProtocol: params.upstreamProtocol,
			upstreamOperation: params.upstreamOperation ?? null,
			modelSurfaceId: params.modelSurfaceId ?? null,
			routePoolId: params.routePoolId ?? null,
			routeTargetId: params.routeTargetId ?? null,
			adapter: params.adapter ?? null,
			routeTrace: JSON.stringify({
				...(billing.moonlight ? { moonlight: billing.moonlight.trace } : {}),
				surface: params.modelSurfaceId ?? null,
				pool: params.routePoolId ?? null,
				target: params.routeTargetId ?? null,
				...(params.stickyTrace ? { sticky: params.stickyTrace } : {}),
			}),
			inputTokens: costs.logTokens.inputTokens,
			outputTokens: costs.logTokens.outputTokens,
			cacheReadTokens: costs.logTokens.cacheReadTokens,
			cacheWriteTokens: costs.logTokens.cacheWriteTokens,
			reasoningTokens: 0,
			totalTokens: costs.logTokens.totalTokens,
			moonlightSettlement: result?.settlement,
			meteredCost,
			standardCost,
			chargedCost,
			chargedWalletCost: split.fromWallet,
			routeGroup: params.routeGroup,
			status,
			latencyMs: params.latencyMs,
			gatewayOverheadMs: params.timing?.gatewayOverheadMs ?? null,
			upstreamResponseMs: params.timing?.upstreamResponseMs ?? null,
			finalUpstreamHeadersMs: params.timing?.finalUpstreamHeadersMs ?? null,
			firstReasoningTokenMs: params.timing?.firstReasoningTokenMs ?? null,
			firstTokenMs: params.timing?.firstTokenMs ?? null,
			streamDurationMs: params.timing?.streamDurationMs ?? null,
			upstreamAttemptCount: billing.moonlight?.attempts.length ?? params.timing?.upstreamAttemptCount ?? null,
			upstreamFailoverCount: params.timing?.upstreamFailoverCount ?? null,
			timingMetadata: params.timing?.timingMetadata ?? null,
			errorMessage: params.errorMessage ?? null,
			rawUsage,
			pricingAudit: result?.pricingAudit ?? costs.pricingAuditJson,
			billingKind: costs.billingKind,
			inputImageCount: logInputImages,
			outputImageCount: logOutputImages,
			providerKeyId: params.providerKeyId ?? null,
			providerKeyLabel: params.providerKeyLabel ?? null,
			providerKeyFingerprint: params.providerKeyFingerprint ?? null,
			upstreamRequestId: params.upstreamRequestId ?? null,
			upstreamMessageId: null,
			ingressHost: params.ingressHost ?? null,
		},
		shouldChargeBudget,
		beforeSpent,
		chargedCost,
		chargedFromWallet: split.fromWallet,
		audit: {
			apiKeyId: params.apiKeyId,
			eventType: 'usage_charge',
			actorType: 'system',
			reasonCode: 'image_usage_charged_cost',
			reasonText: `Image charge: ${params.modelId}`,
			beforeSpent,
			beforeBudgetMax: userSnapshot?.budgetMax ?? null,
			afterBudgetMax: userSnapshot?.budgetMax ?? null,
			beforeBudgetPeriod: userSnapshot?.budgetPeriod ?? null,
			afterBudgetPeriod: userSnapshot?.budgetPeriod ?? null,
			beforeBudgetResetAt: userSnapshot?.budgetResetAt ?? null,
			afterBudgetResetAt: userSnapshot?.budgetResetAt ?? null,
			requestLogId: id,
			beforeUserSnapshot: usageSnaps?.before ?? null,
			afterUserSnapshot: usageSnaps?.after ?? null,
			changedFields: usageSnaps?.changed ?? null,
			correlationId: id,
			source: 'gateway_usage',
		},
	});

	if (params.status === 'error' && !params.suppressErrorAlert) {
		await fireGatewayErrorWebhooks(params.repos, {
			requestLogId: id,
			occurredAt: new Date().toISOString(),
			apiKeyId: params.apiKeyId,
			userEmail: params.userEmail,
			modelId: params.modelId,
			modelName: params.modelName ?? null,
			providerId: params.providerId,
			providerName: params.providerName ?? null,
			providerModelName: params.providerModelName ?? null,
			routeGroup: params.routeGroup,
			requestProtocol: params.requestProtocol,
			upstreamProtocol: params.upstreamProtocol,
			errorMessage: params.errorMessage ?? null,
			gatewayErrorCode: params.gatewayErrorCode ?? null,
			latencyMs: params.latencyMs,
			providerKeyId: params.providerKeyId ?? null,
			providerKeyLabel: params.providerKeyLabel ?? null,
			providerKeyFingerprint: params.providerKeyFingerprint ?? null,
			upstreamRequestId: params.upstreamRequestId ?? null,
			circuitEvents: params.circuitEvents,
		}).catch((err: unknown) => {
			console.warn(
				'[Gateway Alert] webhook dispatch failed',
				err instanceof Error ? err.stack ?? err.message : err
			);
		});
	}

	return { requestLogId: id, chargedCost };
}
