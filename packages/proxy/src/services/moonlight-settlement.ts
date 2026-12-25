import {
	computeImageTokenMeteredCost,
	parsePricingProfile,
	profileHasImagePerImagePricing,
	resolveDailyScheduleFactor,
	resolveImageCatalogUnitPrice,
	resolveStandardBillingPrices,
	roundGatewayMoney,
	type ImageTokenUsage,
	type UserChargedCostFactorMode,
} from '@octafuse/core';
import { computeMeteredCost } from './metered-cost';
import type { UsageFromStream } from './proxy';
import type { MoonlightRouteTrace } from './moonlight-route-surface';

export type MoonlightAttempt = {
	resourceId: string;
	resourceName: string;
	supplierAccountId: string;
	keyFingerprint?: string | null;
	mappingId: string;
	providerId: string;
	upstreamModel: string;
	protocol: string;
	operation: string;
	adapter: string;
	profile: string | null;
	costMultiplier: number;
	status?: number;
	failure?: string;
	requestId?: string | null;
	initialUsage?: unknown;
	usage?: UsageFromStream;
	imageUsage?: ImageTokenUsage | null;
	imageCount?: number;
	size?: string | null;
};

/** One request-local journal shared by its candidate routes. No provider credentials. */
export type MoonlightPricing = {
	trace: MoonlightRouteTrace;
	affinity: string;
	billingMode: 'model_price' | 'upstream_cost';
	groupMultiplier: number;
	breakEven: boolean;
	modelProfile: string | null;
	timezone: string;
	discountMode: UserChargedCostFactorMode;
	attempts: MoonlightAttempt[];
};

export function pricingUnit(json: string | null, image: boolean, edit = false) {
	const profile = parsePricingProfile(json);
	if (!profile) return null;
	if (image && profileHasImagePerImagePricing(profile)) return 'image';
	if (!profile.tiers.length || profile.tiers.some(t => t.input_price < 0 || t.output_price < 0 ||
		(t.cache_read_price ?? 0) < 0 || (t.cache_write_price ?? 0) < 0)) return null;
	if (!image) return 'million_tokens';
	if (profile.image_billing_mode === 'per_image' || profile.tiers.some(t =>
		t.image_output_price == null || (edit && t.image_input_price == null))) return null;
	return 'million_image_tokens';
}

type ImageDetails = {
	count: number;
	referenceCount: number;
	quality?: string | null;
	size?: string | null;
	usage?: ImageTokenUsage | null;
};

export function priceAttempt(attempt: MoonlightAttempt, at: Date, timezone: string, image?: ImageDetails) {
	const unit = pricingUnit(attempt.profile, Boolean(image), Boolean(image?.referenceCount));
	const profile = parsePricingProfile(attempt.profile);
	if (!profile || !unit) return { unit, cost: null, reason: 'unknown_price' };
	const schedule = resolveDailyScheduleFactor(profile.schedule, at, timezone);
	if (unit === 'image' && image && profile.image) {
		const size = attempt.size ?? image.size;
		const output = resolveImageCatalogUnitPrice(profile.image, image.quality, size);
		const input = resolveImageCatalogUnitPrice(profile.image, image.quality, size, 'input');
		const count = attempt.imageCount ?? 0;
		const base = output * count + input * (count ? image.referenceCount : 0);
		return { unit, schedule, size, input, output, cost: roundGatewayMoney(base * schedule.factor * attempt.costMultiplier) };
	}
	const tokens = attempt.imageUsage;
	if (unit === 'million_image_tokens' && !tokens) return { unit, cost: null, reason: 'missing_usage' };
	const basis = tokens ? tokens.text_tokens + tokens.image_input_tokens : attempt.usage?.input_tokens;
	if (basis == null) return { unit, cost: null, reason: 'missing_usage' };
	const { prices } = resolveStandardBillingPrices({
		basisInputTokens: basis, modelPricingProfileJson: attempt.profile, catalogScheduleFactor: schedule.factor,
	});
	let base: number;
	if (tokens) {
		base = computeImageTokenMeteredCost(tokens, prices);
	} else if (attempt.usage) {
		base = computeMeteredCost(attempt.usage, prices.input_price, prices.output_price, prices.cache_read_price, prices.cache_write_price);
	} else {
		return { unit, cost: null, reason: 'missing_usage' };
	}
	if (!Number.isFinite(base) || base < 0) return { unit, cost: null, reason: 'invalid_usage' };
	return { unit, schedule, prices, cost: roundGatewayMoney(base * attempt.costMultiplier) };
}

/** Only the selected output enters model pricing. Every measured attempt enters supplier cost. */
export function settleMoonlight(pricing: MoonlightPricing, input: {
	status: string;
	startedAt: number;
	standard: number;
	discounted: number;
	pricingAudit: string;
	usage?: UsageFromStream;
	image?: ImageDetails;
}) {
	const { trace, attempts, billingMode, breakEven, groupMultiplier, modelProfile, timezone } = pricing;
	const at = new Date(input.startedAt);
	const actual = attempts.map((entry, index) => {
		const attempt = { ...entry, sequence: index + 1 };
		if (index === attempts.length - 1 && !entry.failure) {
			if (input.usage && (input.usage.raw_usage || input.usage.input_tokens || input.usage.output_tokens)) {
				attempt.usage = input.usage;
			}
			if (input.image) {
				attempt.imageUsage = input.image.usage;
				attempt.imageCount = input.image.count;
			}
			if (input.status !== 'success') attempt.failure = input.status;
		}
		return { ...attempt, ...priceAttempt(attempt, at, timezone, input.image) };
	});
	const knownCost = roundGatewayMoney(actual.reduce((sum, attempt) => sum + (attempt.cost ?? 0), 0));
	const upstreamCost = actual.some(a => a.cost == null && (
		!a.failure || a.failure === 'incomplete' || a.usage || a.imageUsage || a.imageCount
	))
		? null : knownCost;
	const delivered = input.status !== 'error' && (input.image ? input.image.count > 0 :
		input.status === 'success' || Boolean(input.usage?.input_tokens || input.usage?.output_tokens));
	const unit = pricingUnit(modelProfile, Boolean(input.image), Boolean(input.image?.referenceCount));
	const discounted = unit && Number.isFinite(input.discounted) ? Math.max(0, input.discounted) : 0;
	const due = billingMode === 'upstream_cost' ? knownCost : discounted;
	const userCharge = delivered ? roundGatewayMoney(breakEven ? Math.max(due, knownCost) : due) : 0;
	// The legacy supplier side uses the local model price. Replace it with the actual outbound bases.
	const audit = JSON.parse(input.pricingAudit);
	const supplier = {
		source: 'moonlight', upstreamCost, knownCost,
		attempts: actual.map(({ resourceId, upstreamModel, costMultiplier, unit, cost }) => ({
			resourceId, upstreamModel, costMultiplier, unit, cost,
		})),
	};
	if (audit.snapshot) audit.snapshot.supplier = supplier;
	else {
		delete audit.metered_factor;
		audit.supplier = supplier;
	}
	audit.moonlight = { billingMode, groupMultiplier, breakEven, discounted, userCharge };
	const snapshot = {
		startedAt: at.toISOString(), timezone, status: input.status, affinity: pricing.affinity,
		groupId: trace.groupId, groupName: trace.groupName, modelId: trace.gatewayModelId,
		modelName: trace.gatewayModelName, resourceId: actual.at(-1)?.resourceId ?? null,
		billingMode, groupMultiplier, breakEven, breakEvenApplied: userCharge > due,
		modelProfile, unit, currency: 'USD',
		standard: input.standard, discounted, pricing: audit,
		upstreamCost, knownCost, costSource: 'estimated', userCharge, cashIncome: 0,
		margin: upstreamCost == null ? null : roundGatewayMoney(userCharge - upstreamCost),
		image: input.image, attempts: actual, skipped: trace.skipped,
	};
	return {
		chargedCost: userCharge, meteredCost: knownCost, pricingAudit: JSON.stringify(audit),
		settlement: { groupId: trace.groupId, upstreamCost, currency: 'USD' as const, snapshot },
	};
}
