/**
 * MoonLight C1 文本协议转换驱动：入口协议与上游协议不同的一次出站尝试。
 *
 * 请求体按方向转换后发往上游原生端点，响应体或 SSE 事件流再还原成入口协议。
 * 非 2xx 直接交给 failover 分类；2xx 才进入转换，客户端只看到入口协议的事件序列。
 */
import { applyRouteExtraHeaders, applyVertexOpenAiModelPrefix, resolveProviderUpstreamSecret, resolveUpstreamEndpoint } from '@octafuse/core';
import type { RouteResult } from '../model-router';
import type { ProxyDispatchResult } from '../failover-dispatch';
import { buildRouteRequestBody } from '../route-default-params';
import { sanitizeRewrappedHeaders } from './response-headers';
import { extractUpstreamRequestId } from './upstream-request-id';
import type { RequestTimingAttempt, RequestTimingCollector } from '../request-timing';
import { peekResponseFirstEvent, type FirstEventTimeoutOptions } from '../stream-first-event-timeout';
import { fetchUntilHeaders, type UpstreamHeadersTimeoutOptions } from './upstream-fetch-timeout';
import type { StreamIdleClockOptions } from './stream-idle-timeout';
import { withStreamDisconnect } from './stream-disconnect';
import { chatResponseToMessages, chatSseToMessagesSse, messagesRequestToChat } from '../messages-chat-conversion';
import {
	chatCompletionToResponsesPayload,
	chatRequestToResponses,
	responsesPayloadToChatCompletion,
	responsesRequestToChat,
	responsesUsageToChatUsage,
} from '../openai-text-protocol-conversion';
import { chatSseToResponsesSse, responsesSseToChatSse } from '../openai-text-sse-conversion';
import { usageFromProvider } from './openai-driver';
import { ConversionUnsupportedError } from '../text-conversion-error';
import { gatewayErrorResponse } from '../gateway-error-response';
import { GatewayErrorCode } from '../gateway-error-codes';

export type OpenAiTextConversionDispatchOptions = FirstEventTimeoutOptions &
	StreamIdleClockOptions &
	UpstreamHeadersTimeoutOptions;

const EMPTY_USAGE = {
	input_tokens: 0,
	output_tokens: 0,
	cache_read_tokens: 0,
	cache_write_tokens: 0,
	reasoning_tokens: 0,
	total_tokens: 0,
	raw_usage: null,
} as const;

type ConversionDirection = 'chat-to-responses' | 'responses-to-chat' | 'messages-to-chat';

export function convertedTextRequest(adapter: string, body: Record<string, unknown>): Record<string, unknown> {
	switch (adapter) {
		case 'openai-chat-to-responses': return chatRequestToResponses(body);
		case 'openai-responses-to-chat': return responsesRequestToChat(body);
		case 'messages-chat-bridge': return messagesRequestToChat(body);
		default: throw new ConversionUnsupportedError('adapter', 'unknown text conversion');
	}
}

function convertJsonPayload(
	direction: ConversionDirection,
	payload: Record<string, unknown>,
	model: string,
	requestId: string | null
): Record<string, unknown> {
	if (direction === 'messages-to-chat') return chatResponseToMessages(payload);
	const ctx = { model, requestId };
	return direction === 'chat-to-responses'
		? responsesPayloadToChatCompletion(payload, ctx)
		: chatCompletionToResponsesPayload(payload, ctx);
}

function usageFromUpstreamPayload(direction: ConversionDirection, payload: Record<string, unknown>) {
	// 计费统一走 Chat 口径：上游是 Responses 时先换算，再交给既有归一化。
	return usageFromProvider(
		direction === 'chat-to-responses' ? responsesUsageToChatUsage(payload.usage) : (payload.usage as Record<string, unknown>) ?? {}
	);
}

async function dispatchOpenAiTextConversion(
	direction: ConversionDirection,
	route: RouteResult,
	body: Record<string, unknown>,
	requestSignal?: AbortSignal,
	timing?: RequestTimingCollector | null,
	attempt?: RequestTimingAttempt,
	options?: OpenAiTextConversionDispatchOptions
): Promise<ProxyDispatchResult> {
	const upstreamOperation = direction === 'chat-to-responses' ? 'responses' : 'chat';
	const url = resolveUpstreamEndpoint('openai', upstreamOperation, route.providerEndpoints, {
		providerId: route.providerId,
	});
	let convertedBody: Record<string, unknown>;
	try {
		convertedBody = convertedTextRequest(route.adapter, body);
	} catch (error) {
		// 语义无法保持的字段显式拒绝：不打上游、不参与故障切换与熔断。
		if (error instanceof ConversionUnsupportedError) {
			return {
				response: gatewayErrorResponse({
					status: 400,
					code: GatewayErrorCode.invalidRequest,
					message: error.message,
				}),
				usagePromise: Promise.resolve(EMPTY_USAGE),
				upstreamRequestId: null,
			};
		}
		throw error;
	}
	const { secret } = await resolveProviderUpstreamSecret(route.providerApiKey);
	const requestBody: Record<string, unknown> = {
		...buildRouteRequestBody(route, convertedBody),
		model: applyVertexOpenAiModelPrefix(url, route.providerModelName),
	};
	const isStreamRequest = requestBody.stream === true;
	if (isStreamRequest && upstreamOperation === 'chat') requestBody.stream_options = { include_usage: true };
	const badUpstreamResponse = (upstreamRequestId: string | null): ProxyDispatchResult => ({
		response: Response.json({ error: { message: 'Invalid response from upstream' } }, { status: 502 }),
		usagePromise: Promise.resolve(EMPTY_USAGE),
		upstreamRequestId,
	});

	return withStreamDisconnect(options, isStreamRequest, requestSignal, async (control) => {
		const response = await fetchUntilHeaders(
			url,
			{
				method: 'POST',
				headers: applyRouteExtraHeaders(
					{
						'Content-Type': 'application/json',
						Authorization: `Bearer ${secret}`,
					},
					route.customParams
				),
				body: JSON.stringify(requestBody),
			},
			isStreamRequest ? options?.headersTimeoutMs : undefined,
			control.beforeFirstEvent
		);
		timing?.markAttemptHeaders(attempt, response.status);
		const upstreamRequestId = extractUpstreamRequestId(response.headers);

		if (!response.ok) {
			return {
				response,
				usagePromise: Promise.resolve(EMPTY_USAGE),
				upstreamRequestId,
			};
		}
		if (!response.body) return badUpstreamResponse(upstreamRequestId);

		const contentType = response.headers.get('Content-Type') ?? '';
		if (contentType.includes('application/json')) {
			let payload: Record<string, unknown>;
			let converted: Record<string, unknown>;
			try {
				payload = (await response.json()) as Record<string, unknown>;
				if (upstreamOperation === 'chat' ? !Array.isArray(payload.choices) || !payload.choices.length : !Array.isArray(payload.output) || payload.status === 'failed') {
					return badUpstreamResponse(upstreamRequestId);
				}
				converted = convertJsonPayload(direction, payload, route.providerModelName, upstreamRequestId);
			} catch {
				return badUpstreamResponse(upstreamRequestId);
			}
			const headers = sanitizeRewrappedHeaders(response.headers);
			headers.set('Content-Type', 'application/json');
			timing?.markStreamComplete();
			return {
				response: new Response(JSON.stringify(converted), { status: 200, headers }),
				usagePromise: Promise.resolve(usageFromUpstreamPayload(direction, payload)),
				upstreamRequestId,
			};
		}
		if (!contentType.includes('text/event-stream')) {
			void response.body.cancel().catch(() => {});
			return badUpstreamResponse(upstreamRequestId);
		}

		const peeked = await peekResponseFirstEvent(
			response,
			options?.firstEventTimeoutMs ?? 0,
			`protocol=openai-${direction} providerId=${route.providerId}`,
			control.beforeFirstEvent,
			upstreamOperation
		);
		if (peeked.timedOut || !peeked.response.body) {
			return {
				response: peeked.response,
				usagePromise: Promise.resolve(EMPTY_USAGE),
				upstreamRequestId,
			};
		}
		const streamContext = { model: route.providerModelName, requestId: upstreamRequestId, control, idleOptions: options, timing };
		const converted = direction === 'messages-to-chat'
			? chatSseToMessagesSse(peeked.response.body, streamContext)
			: direction === 'chat-to-responses'
				? responsesSseToChatSse(peeked.response.body, { ...streamContext, includeUsage: (body.stream_options as { include_usage?: boolean })?.include_usage === true })
				: chatSseToResponsesSse(peeked.response.body, streamContext);
		const headers = sanitizeRewrappedHeaders(peeked.response.headers);
		headers.set('Content-Type', 'text/event-stream');
		headers.delete('content-length');
		return {
			response: new Response(converted.stream, { status: 200, headers }),
			usagePromise: converted.usagePromise,
			upstreamRequestId,
		};
	});
}

export const TEXT_CONVERSION_DISPATCH = {
	'openai-chat-to-responses': dispatchOpenAiTextConversion.bind(null, 'chat-to-responses'),
	'openai-responses-to-chat': dispatchOpenAiTextConversion.bind(null, 'responses-to-chat'),
	'messages-chat-bridge': dispatchOpenAiTextConversion.bind(null, 'messages-to-chat'),
};
