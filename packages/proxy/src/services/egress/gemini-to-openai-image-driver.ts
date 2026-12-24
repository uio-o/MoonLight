/**
 * Gemini 图片入口 → OpenAI Images generations 转换驱动（PRD 1.2 C2 反向文生图）。
 * 只支持非流式文生图；参考图编辑与不兼容尺寸在出站前拒绝。
 */
import {
	applyRouteExtraHeaders,
	parseGeminiImageUsage,
	resolveProviderUpstreamSecret,
	resolveUpstreamEndpoint,
} from '@octafuse/core';
import type { RouteResult } from '../model-router';
import { EMPTY_USAGE } from '../proxy';
import type { ProxyDispatchMeta, ProxyDispatchResult } from '../failover-dispatch';
import type { RequestTimingAttempt, RequestTimingCollector } from '../request-timing';
import { extractUpstreamRequestId } from './upstream-request-id';
import { resolveImageTimeoutMs } from '../upstream-timeout-env';
import { withTimeoutSignal, type GeminiImagePassthroughOptions } from './gemini-image-passthrough';
import { ConversionUnsupportedError } from '../text-conversion-error';
import {
	geminiImageRequestToOpenAi,
	geminiImageRequestToOpenAiEdit,
	openAiImageResponseToGemini,
	openAiImageUsageMetadata,
} from '../gemini-openai-image-conversion';

export type GeminiToOpenAiImageOptions = GeminiImagePassthroughOptions;

function fail(status: number, message: string, meta: ProxyDispatchMeta, abort?: 'client_abort' | 'gateway_timeout'): ProxyDispatchResult {
	const payload = { error: { message } };
	meta.parsedBody = payload;
	meta.imageCount = 0;
	meta.imageUsage = null;
	if (abort) meta.imageAbortReason = abort;
	return {
		response: new Response(JSON.stringify(payload), {
			status,
			headers: { 'Content-Type': 'application/json' },
		}),
		usagePromise: Promise.resolve(EMPTY_USAGE),
		upstreamRequestId: null,
		meta,
	};
}

function asObject(value: unknown): Record<string, unknown> | null {
	return value != null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function upstreamErrorMessage(payload: unknown, status: number): string {
	const message = asObject(asObject(payload)?.error)?.message;
	if (typeof message === 'string' && message.trim() !== '') return message.trim();
	return `HTTP ${status}`;
}

export async function dispatchGeminiToOpenAiImage(
	route: RouteResult,
	action: 'generateContent' | 'streamGenerateContent',
	body: Record<string, unknown>,
	requestSignal?: AbortSignal,
	timing?: RequestTimingCollector | null,
	attempt?: RequestTimingAttempt,
	options: GeminiToOpenAiImageOptions = {},
): Promise<ProxyDispatchResult> {
	const meta: ProxyDispatchMeta = { imageUsage: null, parsedBody: null, imageBillingSize: null, imageCount: null };
	if (action === 'streamGenerateContent') {
		return fail(400, 'Streaming image conversion to OpenAI Images is not supported', meta);
	}
	let converted: Record<string, unknown>;
	try {
		converted = geminiImageRequestToOpenAi(body);
	} catch (error) {
		if (error instanceof ConversionUnsupportedError) return fail(400, error.message, meta);
		throw error;
	}
	const url = resolveUpstreamEndpoint('openai', 'images.generations', route.providerEndpoints, {
		providerId: route.providerId,
	});
	const { secret } = await resolveProviderUpstreamSecret(route.providerApiKey);
	const requestBody = { ...converted, model: route.providerModelName };
	const timeoutMs = options.timeoutMs ?? resolveImageTimeoutMs();
	const timeout = withTimeoutSignal(requestSignal, timeoutMs);
	let response: Response;
	let text: string;
	try {
		response = await (options.fetchImpl ?? fetch)(url, {
			method: 'POST',
			headers: applyRouteExtraHeaders(
				{ 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
				route.customParams
			),
			body: JSON.stringify(requestBody),
			signal: timeout.signal,
		});
		timing?.markAttemptHeaders(attempt, response.status);
		text = await response.text();
	} catch (error) {
		const abort = timeout.getAbortReason();
		if (abort === 'gateway_timeout') return fail(504, `Image generation timed out after ${timeoutMs}ms`, meta, 'gateway_timeout');
		if (abort === 'client_abort' || requestSignal?.aborted === true) {
			return fail(499, 'Image generation was cancelled by the client', meta, 'client_abort');
		}
		throw error;
	} finally {
		timeout.clear();
		timing?.markStreamComplete();
	}
	const upstreamRequestId = extractUpstreamRequestId(response.headers);
	let parsed: Record<string, unknown> | null = null;
	try {
		const raw: unknown = text ? JSON.parse(text) : null;
		parsed = asObject(raw);
	} catch {
		parsed = null;
	}
	if (!response.ok) {
		const failed = fail(response.status, upstreamErrorMessage(parsed, response.status), meta);
		return { ...failed, upstreamRequestId };
	}
	if (!parsed) {
		const failed = fail(502, 'Invalid response from upstream', meta);
		return { ...failed, upstreamRequestId };
	}
	let clientBody: Record<string, unknown>;
	try {
		clientBody = openAiImageResponseToGemini(parsed, route.providerModelName);
	} catch (error) {
		if (error instanceof ConversionUnsupportedError) {
			const failed = fail(502, error.message, meta);
			return { ...failed, upstreamRequestId };
		}
		throw error;
	}
	const usageMetadata = openAiImageUsageMetadata(parsed);
	meta.parsedBody = clientBody;
	meta.imageCount = Array.isArray(parsed.data) ? parsed.data.length : 0;
	meta.imageUsage = usageMetadata ? parseGeminiImageUsage(usageMetadata) : null;
	return {
		response: new Response(JSON.stringify(clientBody), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		}),
		usagePromise: Promise.resolve(EMPTY_USAGE),
		upstreamRequestId,
		meta,
	};
}

/** Gemini generateContent 参考图编辑 → OpenAI Images edits（multipart）。 */
export async function dispatchGeminiToOpenAiImageEdit(
	route: RouteResult,
	action: 'generateContent' | 'streamGenerateContent',
	body: Record<string, unknown>,
	requestSignal?: AbortSignal,
	timing?: RequestTimingCollector | null,
	attempt?: RequestTimingAttempt,
	options: GeminiToOpenAiImageOptions = {},
): Promise<ProxyDispatchResult> {
	const meta: ProxyDispatchMeta = { imageUsage: null, parsedBody: null, imageBillingSize: null, imageCount: null };
	if (action === 'streamGenerateContent') {
		return fail(400, 'Streaming image conversion to OpenAI Images is not supported', meta);
	}
	let spec: ReturnType<typeof geminiImageRequestToOpenAiEdit>;
	try {
		spec = geminiImageRequestToOpenAiEdit(body);
	} catch (error) {
		if (error instanceof ConversionUnsupportedError) return fail(400, error.message, meta);
		throw error;
	}
	const url = resolveUpstreamEndpoint('openai', 'images.edits', route.providerEndpoints, {
		providerId: route.providerId,
	});
	const { secret } = await resolveProviderUpstreamSecret(route.providerApiKey);
	const form = new FormData();
	form.set('model', route.providerModelName);
	form.set('prompt', spec.prompt);
	form.set('n', '1');
	form.set('response_format', 'b64_json');
	if (spec.size) form.set('size', spec.size);
	form.append(
		'image',
		new Blob([Buffer.from(spec.image.data, 'base64')], { type: spec.image.mimeType }),
		'reference.png'
	);
	const timeoutMs = options.timeoutMs ?? resolveImageTimeoutMs();
	const timeout = withTimeoutSignal(requestSignal, timeoutMs);
	let response: Response;
	let text: string;
	try {
		response = await (options.fetchImpl ?? fetch)(url, {
			method: 'POST',
			headers: applyRouteExtraHeaders({ Authorization: `Bearer ${secret}` }, route.customParams),
			body: form,
			signal: timeout.signal,
		});
		timing?.markAttemptHeaders(attempt, response.status);
		text = await response.text();
	} catch (error) {
		const abort = timeout.getAbortReason();
		if (abort === 'gateway_timeout') return fail(504, `Image edit timed out after ${timeoutMs}ms`, meta, 'gateway_timeout');
		if (abort === 'client_abort' || requestSignal?.aborted === true) {
			return fail(499, 'Image edit was cancelled by the client', meta, 'client_abort');
		}
		throw error;
	} finally {
		timeout.clear();
		timing?.markStreamComplete();
	}
	const upstreamRequestId = extractUpstreamRequestId(response.headers);
	let parsed: Record<string, unknown> | null = null;
	try {
		const raw: unknown = text ? JSON.parse(text) : null;
		parsed = asObject(raw);
	} catch {
		parsed = null;
	}
	if (!response.ok) {
		const failed = fail(response.status, upstreamErrorMessage(parsed, response.status), meta);
		return { ...failed, upstreamRequestId };
	}
	if (!parsed) {
		const failed = fail(502, 'Invalid response from upstream', meta);
		return { ...failed, upstreamRequestId };
	}
	let clientBody: Record<string, unknown>;
	try {
		clientBody = openAiImageResponseToGemini(parsed, route.providerModelName);
	} catch (error) {
		if (error instanceof ConversionUnsupportedError) {
			const failed = fail(502, error.message, meta);
			return { ...failed, upstreamRequestId };
		}
		throw error;
	}
	const usageMetadata = openAiImageUsageMetadata(parsed);
	meta.parsedBody = clientBody;
	meta.imageCount = Array.isArray(parsed.data) ? parsed.data.length : 0;
	meta.imageUsage = usageMetadata ? parseGeminiImageUsage(usageMetadata) : null;
	return {
		response: new Response(JSON.stringify(clientBody), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		}),
		usagePromise: Promise.resolve(EMPTY_USAGE),
		upstreamRequestId,
		meta,
	};
}
