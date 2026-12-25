import { parseGeminiImageUsage, parseOpenAiImageUsage } from '@octafuse/core';
import { usageFromAnthropic } from './egress/anthropic-driver';
import { usageFromProvider } from './egress/openai-driver';
import { usageFromResponses } from './egress/openai-responses-driver';
import type { ProxyDispatchMeta } from './failover-dispatch';
import type { MoonlightAttempt } from './moonlight-settlement';

/** Reuse the bounded error prefix. Never drain an error stream to price a retry. */
export function captureFailedUsage(attempt: MoonlightAttempt, prefix: string, meta?: ProxyDispatchMeta) {
	if (meta?.imageUsage) attempt.imageUsage = meta.imageUsage;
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
		attempt.imageUsage ??= parseGeminiImageUsage(body?.usageMetadata ?? body?.usage_metadata ?? initial);
		return;
	}
	if (attempt.operation.startsWith('images.')) {
		attempt.imageUsage ??= parseOpenAiImageUsage(body);
		return;
	}
	const usage = body?.usage ?? body?.response?.usage ?? body?.error?.usage ?? initial;
	if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return;
	if (attempt.protocol === 'anthropic') attempt.usage = usageFromAnthropic(usage);
	else if (attempt.operation === 'responses') attempt.usage = usageFromResponses(usage);
	else attempt.usage = usageFromProvider(usage);
}
