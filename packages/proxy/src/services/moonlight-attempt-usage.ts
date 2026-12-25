import { parseGeminiImageUsage, parseOpenAiImageUsage } from '@octafuse/core';
import { usageFromAnthropic } from './egress/anthropic-driver';
import { usageFromProvider } from './egress/openai-driver';
import { usageFromResponses } from './egress/openai-responses-driver';
import type { ProxyDispatchMeta } from './failover-dispatch';
import type { MoonlightAttempt } from './moonlight-settlement';

// Failed usage can contain arbitrary upstream metadata, including a reflected token.
function billingCounts<T extends { raw_usage: string | null }>(usage: T): T {
	const counts = { ...usage, raw_usage: null };
	for (const [key, value] of Object.entries(counts)) {
		if (key !== 'raw_usage' && !Number.isFinite(value)) Object.assign(counts, { [key]: 0 });
	}
	return counts;
}

/** Reuse the bounded error prefix. Never drain an error stream to price a retry. */
export function captureFailedUsage(attempt: MoonlightAttempt, prefix: string, meta?: ProxyDispatchMeta) {
	if (meta?.imageUsage) attempt.imageUsage = billingCounts(meta.imageUsage);
	if (meta?.imageCount) attempt.imageCount = meta.imageCount;
	const initial = attempt.initialUsage;
	delete attempt.initialUsage;
	let body;
	try {
		body = JSON.parse(prefix);
	} catch {
		// Network failures and truncated error bodies may only have the SSE prelude.
		if (!initial) return;
	}
	if (attempt.protocol === 'gemini') {
		const parsed = parseGeminiImageUsage(body?.usageMetadata ?? body?.usage_metadata ?? initial);
		if (parsed) attempt.imageUsage ??= billingCounts(parsed);
		return;
	}
	if (attempt.operation.startsWith('images.')) {
		const parsed = parseOpenAiImageUsage(body);
		if (parsed) attempt.imageUsage ??= billingCounts(parsed);
		return;
	}
	const usage = body?.usage ?? body?.response?.usage ?? body?.error?.usage ?? initial;
	if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return;
	if (attempt.protocol === 'anthropic') attempt.usage = billingCounts(usageFromAnthropic(usage));
	else if (attempt.operation === 'responses') attempt.usage = billingCounts(usageFromResponses(usage));
	else attempt.usage = billingCounts(usageFromProvider(usage));
}
