/**
 * MoonLight C1 文本协议转换驱动：入口协议与上游协议不同的一次出站尝试。
 *
 * 请求体按方向转换后发往上游原生端点，响应体或 SSE 事件流再还原成入口协议。
 * 非 2xx 直接交给 failover 分类；2xx 才进入转换，客户端只看到入口协议的事件序列。
 * 六个方向中，Responses ↔ Messages 通过 Chat 中间表达组合，避免重复实现。
 */
import { applyRouteExtraHeaders, applyVertexOpenAiModelPrefix, resolveProviderUpstreamSecret, resolveUpstreamEndpoint } from '@octafuse/core';
import type { RouteResult } from '../model-router';
import type { ProxyDispatchResult } from '../failover-dispatch';
import { buildRouteRequestBody } from '../route-default-params';
import { sanitizeRewrappedHeaders } from './response-headers';
import { protectMoonlightStream } from './moonlight-stream';
import { extractUpstreamRequestId } from './upstream-request-id';
import type { RequestTimingAttempt, RequestTimingCollector } from '../request-timing';
import { peekResponseFirstEvent, type FirstEventTimeoutOptions, type TextSseProtocol } from '../stream-first-event-timeout';
import { fetchUntilHeaders, type UpstreamHeadersTimeoutOptions } from './upstream-fetch-timeout';
import type { StreamIdleClockOptions } from './stream-idle-timeout';
import { withStreamDisconnect } from './stream-disconnect';
import { usageFromAnthropic } from './anthropic-driver';
import {
	chatRequestToMessages,
	messagesResponseToChat,
	messagesSseToChatSse,
} from '../anthropic-text-conversion';
import { chatResponseToMessages, chatSseToMessagesSse, messagesRequestToChat } from '../messages-chat-conversion';
import {
	chatCompletionToResponsesPayload,
	chatRequestToResponses,
	responsesPayloadToChatCompletion,
	responsesRequestToChat,
	responsesUsageToChatUsage,
} from '../openai-text-protocol-conversion';
import {
	chatSseToResponsesSse,
	responsesSseToChatSse,
	type TextSseConversion,
} from '../openai-text-sse-conversion';
import { usageFromProvider } from './openai-driver';
import { ConversionUnsupportedError } from '../text-conversion-error';
import { gatewayErrorResponse } from '../gateway-error-response';
import { GatewayErrorCode } from '../gateway-error-codes';
import type { UsageFromStream } from '../proxy';

export type OpenAiTextConversionDispatchOptions = FirstEventTimeoutOptions &
	StreamIdleClockOptions &
	UpstreamHeadersTimeoutOptions;

const EMPTY_USAGE: UsageFromStream = {
	input_tokens: 0,
	output_tokens: 0,
	cache_read_tokens: 0,
	cache_write_tokens: 0,
	reasoning_tokens: 0,
	total_tokens: 0,
	raw_usage: null,
};

type ConversionDirection =
	| 'chat-to-responses'
	| 'responses-to-chat'
	| 'messages-to-chat'
	| 'chat-to-messages'
	| 'responses-to-messages'
	| 'messages-to-responses';

type UpstreamProtocol = 'openai' | 'anthropic';

const DIRECTION_UPSTREAM: Record<ConversionDirection, { protocol: UpstreamProtocol; operation: 'chat' | 'responses' | 'messages' }> = {
	'chat-to-responses': { protocol: 'openai', operation: 'responses' },
	'responses-to-chat': { protocol: 'openai', operation: 'chat' },
	'messages-to-chat': { protocol: 'openai', operation: 'chat' },
	'chat-to-messages': { protocol: 'anthropic', operation: 'messages' },
	'responses-to-messages': { protocol: 'anthropic', operation: 'messages' },
	'messages-to-responses': { protocol: 'openai', operation: 'responses' },
};

/** 把入口请求体转成目标上游协议请求体；用于选路前的能力校验与出站。 */
export function convertedTextRequest(adapter: string, body: Record<string, unknown>): Record<string, unknown> {
	switch (adapter) {
		case 'openai-chat-to-responses': return chatRequestToResponses(body);
		case 'openai-responses-to-chat': return responsesRequestToChat(body);
		case 'messages-chat-bridge': return messagesRequestToChat(body);
		case 'openai-chat-to-messages': return chatRequestToMessages(body);
		case 'openai-responses-to-messages': return chatRequestToMessages(responsesRequestToChat(body));
		case 'messages-to-responses': return chatRequestToResponses(messagesRequestToChat(body));
		default: throw new ConversionUnsupportedError('adapter', 'unknown text conversion');
	}
}

function convertJsonPayload(
	direction: ConversionDirection,
	payload: Record<string, unknown>,
	model: string,
	requestId: string | null
): Record<string, unknown> {
	const ctx = { model, requestId };
	switch (direction) {
		case 'messages-to-chat': return chatResponseToMessages(payload);
		case 'chat-to-responses': return responsesPayloadToChatCompletion(payload, ctx);
		case 'responses-to-chat': return chatCompletionToResponsesPayload(payload, ctx);
		case 'chat-to-messages': return messagesResponseToChat(payload, ctx);
		case 'responses-to-messages': return chatCompletionToResponsesPayload(messagesResponseToChat(payload, ctx), ctx);
		case 'messages-to-responses': return chatResponseToMessages(responsesPayloadToChatCompletion(payload, ctx));
	}
}

function usageFromUpstreamPayload(
	direction: ConversionDirection,
	payload: Record<string, unknown>
): UsageFromStream {
	const { protocol } = DIRECTION_UPSTREAM[direction];
	if (protocol === 'anthropic') {
		return usageFromAnthropic((payload.usage ?? {}) as Parameters<typeof usageFromAnthropic>[0]);
	}
	// 计费统一走 Chat 口径：上游是 Responses 时先换算，再交给既有归一化。
	return usageFromProvider(
		DIRECTION_UPSTREAM[direction].operation === 'responses'
			? responsesUsageToChatUsage(payload.usage)
			: (payload.usage as Record<string, unknown>) ?? {}
	);
}

function isValidUpstreamPayload(direction: ConversionDirection, payload: Record<string, unknown>): boolean {
	const { protocol, operation } = DIRECTION_UPSTREAM[direction];
	if (protocol === 'anthropic') {
		return (payload.type === undefined || payload.type === 'message') && Array.isArray(payload.content);
	}
	if (operation === 'responses') {
		return Array.isArray(payload.output) && payload.status !== 'failed';
	}
	return Array.isArray(payload.choices) && payload.choices.length > 0;
}

/** 串联两个 SSE 转换器：第二个消费第一个的输出流，只向客户端暴露第二个协议。 */
function chainSse(
	first: TextSseConversion,
	second: (stream: ReadableStream<Uint8Array>) => TextSseConversion
): TextSseConversion {
	const converted = second(first.stream);
	// The bridge may lose partial usage on failure. Meter the original upstream and retain client-side status.
	const usagePromise = Promise.all([first.usagePromise, converted.usagePromise]).then(([upstream, client]) => ({
		...upstream,
		cancelled: upstream.cancelled || client.cancelled,
		stream_error: upstream.stream_error ?? client.stream_error,
	}));
	return { stream: converted.stream, usagePromise };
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
	const upstream = DIRECTION_UPSTREAM[direction];
	const url = resolveUpstreamEndpoint(upstream.protocol, upstream.operation, route.providerEndpoints, {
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
		model: upstream.protocol === 'anthropic'
			? route.providerModelName
			: applyVertexOpenAiModelPrefix(url, route.providerModelName),
	};
	const isStreamRequest = requestBody.stream === true;
	if (isStreamRequest && upstream.protocol === 'openai' && upstream.operation === 'chat') {
		requestBody.stream_options = { include_usage: true };
	}
	const badUpstreamResponse = (upstreamRequestId: string | null): ProxyDispatchResult => ({
		response: Response.json({ error: { message: 'Invalid response from upstream' } }, { status: 502 }),
		usagePromise: Promise.resolve(EMPTY_USAGE),
		upstreamRequestId,
	});

	return withStreamDisconnect(options, isStreamRequest, requestSignal, async (control) => {
		let response = await fetchUntilHeaders(
			url,
			{
				method: 'POST',
				headers: applyRouteExtraHeaders(
					upstream.protocol === 'anthropic'
						? {
								'Content-Type': 'application/json',
								'x-api-key': secret,
								'anthropic-version': '2023-06-01',
							}
						: {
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
		response = protectMoonlightStream(response, route, secret);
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
				if (!isValidUpstreamPayload(direction, payload)) return badUpstreamResponse(upstreamRequestId);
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
			upstream.operation as TextSseProtocol,
			route.moonlight?.target,
		);
		if (peeked.timedOut || !peeked.response.body) {
			return {
				response: peeked.response,
				usagePromise: Promise.resolve(EMPTY_USAGE),
				upstreamRequestId,
			};
		}
		const streamContext = { model: route.providerModelName, requestId: upstreamRequestId, control, idleOptions: options, timing };
		const chatClientIncludeUsage = (body.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;
		let converted: TextSseConversion;
		switch (direction) {
			case 'messages-to-chat':
				converted = chatSseToMessagesSse(peeked.response.body, streamContext);
				break;
			case 'chat-to-responses':
				converted = responsesSseToChatSse(peeked.response.body, { ...streamContext, includeUsage: chatClientIncludeUsage });
				break;
			case 'responses-to-chat':
				converted = chatSseToResponsesSse(peeked.response.body, streamContext);
				break;
			case 'chat-to-messages':
				converted = messagesSseToChatSse(peeked.response.body, { ...streamContext, includeUsage: chatClientIncludeUsage });
				break;
			case 'responses-to-messages':
				converted = chainSse(
					messagesSseToChatSse(peeked.response.body, { ...streamContext, includeUsage: true }),
					(stream) => chatSseToResponsesSse(stream, streamContext)
				);
				break;
			case 'messages-to-responses':
				converted = chainSse(
					responsesSseToChatSse(peeked.response.body, { ...streamContext, includeUsage: true }),
					(stream) => chatSseToMessagesSse(stream, streamContext)
				);
				break;
		}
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
	'openai-chat-to-messages': dispatchOpenAiTextConversion.bind(null, 'chat-to-messages'),
	'openai-responses-to-messages': dispatchOpenAiTextConversion.bind(null, 'responses-to-messages'),
	'messages-to-responses': dispatchOpenAiTextConversion.bind(null, 'messages-to-responses'),
} satisfies Record<typeof import('@octafuse/core').MOONLIGHT_TEXT_ADAPTERS[number], unknown>;

export type TextConversionDispatch = typeof TEXT_CONVERSION_DISPATCH[keyof typeof TEXT_CONVERSION_DISPATCH];

export function textConversionDispatchFor(adapter: string): TextConversionDispatch | undefined {
	if (!Object.hasOwn(TEXT_CONVERSION_DISPATCH, adapter)) return undefined;
	return TEXT_CONVERSION_DISPATCH[adapter as keyof typeof TEXT_CONVERSION_DISPATCH];
}
