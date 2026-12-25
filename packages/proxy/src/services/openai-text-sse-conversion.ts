/**
 * Chat Completions ⇄ Responses 的 SSE 事件流转换（PRD 1.2 C1）。
 *
 * 两侧都按入口协议产出事件序列：客户端永远只看到自己协议的事件，
 * 上游事件在网关内被改写。用量在终态事件里捕获并交给网关计费，
 * 因此转换后的流不改变 usage 口径。
 */
import type { UsageFromStream } from './proxy';
import {
	chatUsageToResponsesUsage,
	responsesUsageToChatUsage,
} from './openai-text-protocol-conversion';
import { usageFromProvider } from './egress/openai-driver';
import type { StreamDisconnect } from './egress/stream-disconnect';
import { createStreamIdleClock, readWithIdleTimeout, STREAM_IDLE_TIMEOUT_MESSAGE, type StreamIdleClockOptions } from './egress/stream-idle-timeout';
import type { RequestTimingCollector } from './request-timing';

type Json = Record<string, unknown>;

export interface SseFrame {
	event: string | null;
	data: string;
}

export interface TextSseConversion {
	stream: ReadableStream<Uint8Array>;
	/** 终态事件里的用量；上游没有给出时按零值结算。 */
	usagePromise: Promise<UsageFromStream>;
}

export interface TextSseContext {
	model?: string | null;
	requestId?: string | null;
	includeUsage?: boolean;
	control?: StreamDisconnect;
	idleOptions?: StreamIdleClockOptions;
	timing?: RequestTimingCollector | null;
}

const EMPTY_USAGE: UsageFromStream = {
	input_tokens: 0,
	output_tokens: 0,
	cache_read_tokens: 0,
	cache_write_tokens: 0,
	reasoning_tokens: 0,
	total_tokens: 0,
	raw_usage: null,
};

function isRecord(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, fallback = ''): string {
	return typeof value === 'string' ? value : fallback;
}

/** 按 SSE 规范切帧：空行分隔，`event:` 与 `data:` 各占一行，多行 data 用换行拼接。 */
export async function* readSseFrames(
	source: ReadableStream<Uint8Array>, ctx: TextSseContext = {}, onDisconnect = () => {}
): AsyncGenerator<SseFrame> {
	const reader = source.getReader();
	ctx.control?.attach(reader, onDisconnect);
	const clock = createStreamIdleClock(ctx.idleOptions);
	const decoder = new TextDecoder();
	let buffer = '';
	const take = (raw: string): SseFrame | null => {
		let event: string | null = null;
		const dataLines: string[] = [];
		for (const line of raw.split(/\r?\n/)) {
			if (line.startsWith('event:')) event = line.slice(6).trim();
			else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
		}
		if (dataLines.length === 0) return null;
		return { event, data: dataLines.join('\n') };
	};
	try {
		for (;;) {
			const next = await readWithIdleTimeout(reader, clock.timeoutMs());
			if (next.idleTimedOut) throw new Error(STREAM_IDLE_TIMEOUT_MESSAGE);
			const { done, value } = next;
			if (done) break;
			clock.noteChunk(value);
			buffer += decoder.decode(value, { stream: true });
			for (;;) {
				const match = /\r?\n\r?\n/.exec(buffer);
				if (!match) break;
				const frame = take(buffer.slice(0, match.index));
				buffer = buffer.slice(match.index + match[0].length);
				if (frame) yield frame;
			}
		}
		buffer += decoder.decode();
		const match = /\r?\n\r?\n/.exec(buffer);
		const frame = take(match ? buffer.slice(0, match.index) : buffer);
		if (frame) yield frame;
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
		ctx.timing?.markStreamComplete();
	}
}

function encode(value: string): Uint8Array {
	return new TextEncoder().encode(value);
}

function dataFrame(payload: unknown): string {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

function eventFrame(type: string, payload: Json): string {
	return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

/* ------------------------------------------------------------------ *
 * Responses 上游 → Chat 客户端
 * ------------------------------------------------------------------ */

function chatChunk(id: string, created: number, model: string, delta: Json, finishReason: string | null): Json {
	const choice: Json = { index: 0, delta, finish_reason: finishReason };
	return { id, object: 'chat.completion.chunk', created, model, choices: [choice] };
}

function responsesTerminalReason(payload: Json): string {
	if (Array.isArray(payload.output)) {
		for (const item of payload.output) {
			if (isRecord(item) && item.type === 'function_call') return 'tool_calls';
		}
	}
	const status = text(payload.status);
	if (status === 'failed') return 'content_filter';
	if (status === 'incomplete') {
		const details = isRecord(payload.incomplete_details) ? payload.incomplete_details : {};
		const reason = text(details.reason);
		return reason === 'content_filter' ? 'content_filter' : 'length';
	}
	return 'stop';
}

/** 上游 Responses SSE → 客户端 Chat Completions SSE。 */
export function responsesSseToChatSse(
	source: ReadableStream<Uint8Array>,
	ctx: TextSseContext = {}
): TextSseConversion {
	let settleUsage: (usage: UsageFromStream) => void = () => {};
	const usagePromise = new Promise<UsageFromStream>((resolve) => {
		settleUsage = resolve;
	});
	let usageSettled = false;
	const settle = (usage: UsageFromStream) => {
		if (usageSettled) return;
		usageSettled = true;
		settleUsage(usage);
	};

	/** 客户端断开后置位；`send` 只写入下游，读取仍继续到终态以取得用量。 */
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			let id = ctx.requestId ?? `chatcmpl_${crypto.randomUUID()}`;
			let created = Math.floor(Date.now() / 1000);
			let model = text(ctx.model);
			let openedMessage = false;
			let finished = false;
			let usage: UsageFromStream | null = null;
			let nextToolIndex = 0;
			const toolIndexByCall = new Map<string, number>();
			// 客户端断开后停止向下游写入，但继续读到终态以取得用量（drain 语义，绝不重放）。
			const send = (payload: string) => {
				if (cancelled) return;
				controller.enqueue(encode(payload));
			};
			const chunk = (delta: Json, finishReason: string | null) => {
				send(dataFrame(chatChunk(id, created, model, delta, finishReason)));
			};
			const close = () => {
				if (finished) return;
				finished = true;
				settle({ ...(usage ?? EMPTY_USAGE), ...(cancelled ? { cancelled: true } : {}) });
				try {
					controller.close();
				} catch {
					/* 已被客户端取消 */
				}
			};
			try {
				for await (const frame of readSseFrames(source, ctx, () => { cancelled = true; })) {
					const payload = frame.data.trim();
					if (payload === '') continue;
					if (payload === '[DONE]') break;
					let event: Json;
					try {
						event = JSON.parse(payload) as Json;
					} catch {
						continue;
					}
					const type = text(event.type, frame.event ?? '');
					const upstreamUsage = isRecord(event.response) ? event.response.usage : event.usage;
					if (isRecord(upstreamUsage)) usage = usageFromProvider(responsesUsageToChatUsage(upstreamUsage));
					if (type === 'response.created' || type === 'response.in_progress') {
						const response = isRecord(event.response) ? event.response : {};
						if (typeof response.id === 'string') id = response.id;
						if (typeof response.created_at === 'number') created = response.created_at;
						if (typeof response.model === 'string') model = response.model;
						continue;
					}
					if (type === 'response.output_item.added') {
						const item = isRecord(event.item) ? event.item : {};
						if (item.type === 'message' && !openedMessage) {
							openedMessage = true;
							chunk({ role: 'assistant', content: '' }, null);
						} else if (item.type === 'function_call') {
							const callId = text(item.call_id, text(item.id, `call_${toolIndexByCall.size}`));
							const index = nextToolIndex++;
							toolIndexByCall.set(callId, index);
							if (typeof item.id === 'string') toolIndexByCall.set(item.id, index);
							ctx.timing?.markFirstToken();
							chunk(
								{
									tool_calls: [
										{ index, id: callId, type: 'function', function: { name: text(item.name), arguments: '' } },
									],
								},
								null
							);
						}
						continue;
					}
					if (type === 'response.output_text.delta') {
						ctx.timing?.markFirstToken();
						if (!openedMessage) {
							openedMessage = true;
							chunk({ role: 'assistant', content: '' }, null);
						}
						chunk({ content: text(event.delta) }, null);
						continue;
					}
					if (type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary_text.delta') {
						ctx.timing?.markFirstReasoningToken();
						chunk({ reasoning_content: text(event.delta) }, null);
						continue;
					}
					if (type === 'response.function_call_arguments.delta') {
						const callId = text(event.item_id, text(event.call_id, ''));
						const index = toolIndexByCall.get(callId);
						if (index === undefined) throw new Error('Unknown upstream tool item');
						chunk({ tool_calls: [{ index, function: { arguments: text(event.delta) } }] }, null);
						continue;
					}
					if (type === 'response.completed' || type === 'response.incomplete') {
						const response = isRecord(event.response) ? event.response : {};
						if (typeof response.id === 'string') id = response.id;
						if (typeof response.model === 'string') model = response.model;
						const chatUsage = responsesUsageToChatUsage(response.usage);
						const finishReason = responsesTerminalReason(response);
						chunk({}, finishReason);
						if (ctx.includeUsage !== false && response.usage != null) {
							send(dataFrame({ ...chatChunk(id, created, model, {}, null), choices: [], usage: chatUsage }));
						}
						send('data: [DONE]\n\n');
						close();
						return;
					}
					if (type === 'response.failed' || type === 'error') {
						const error = isRecord(event.error) ? event.error : isRecord(event.response) ? event.response : {};
						const message = text(error.message, text(event.message, 'Upstream error'));
						usage = { ...(usage ?? EMPTY_USAGE), stream_error: message };
						send(dataFrame({ error: { message, type: 'server_error', code: null } }));
						send('data: [DONE]\n\n');
						close();
						return;
					}
				}
				throw new Error('Upstream stream ended without a terminal event');
			} catch (error) {
				if (!finished) {
					usage = { ...(usage ?? EMPTY_USAGE), stream_error: error instanceof Error ? error.message : 'Upstream stream failed' };
					try {
						send(dataFrame({ error: { message: 'Upstream stream failed', type: 'server_error', code: null } }));
						send('data: [DONE]\n\n');
					} catch {
						/* 流已关闭 */
					}
					close();
				}
			}
		},
		cancel() {
			// A downstream converter may discard buffered terminal frames after an upstream error.
			if (usageSettled) return;
			cancelled = true;
			ctx.control?.disconnect();
		},
	});

	return { stream, usagePromise };
}

/* ------------------------------------------------------------------ *
 * Chat 上游 → Responses 客户端
 * ------------------------------------------------------------------ */

function responsesEvent(type: string, payload: Json): string {
	return eventFrame(type, payload);
}

/** 上游 Chat Completions SSE → 客户端 Responses SSE。 */
export function chatSseToResponsesSse(
	source: ReadableStream<Uint8Array>,
	ctx: TextSseContext = {}
): TextSseConversion {
	let settleUsage: (usage: UsageFromStream) => void = () => {};
	const usagePromise = new Promise<UsageFromStream>((resolve) => {
		settleUsage = resolve;
	});
	let usageSettled = false;
	const settle = (usage: UsageFromStream) => {
		if (usageSettled) return;
		usageSettled = true;
		settleUsage(usage);
	};

	/** 客户端断开后置位；`send` 只写入下游，读取仍继续到终态以取得用量。 */
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			let id = `resp_${crypto.randomUUID()}`;
			let created = Math.floor(Date.now() / 1000);
			let model = text(ctx.model);
			let sequence = 0;
			let started = false;
			let finished = false;
			let openedMessage = false;
			let messageText = '';
			let usage: UsageFromStream | null = null;
			let finishReason: string | null = null;
			let outputIndex = 0;
			let messageIndex = -1;
			const toolItems = new Map<number, { itemId: string; outputIndex: number; callId: string; name: string; arguments: string }>();
			// 客户端断开后停止向下游写入，但继续读到终态以取得用量（drain 语义，绝不重放）。
			const send = (payload: string) => {
				if (cancelled) return;
				controller.enqueue(encode(payload));
			};
			const nextSequence = () => {
				sequence += 1;
				return sequence;
			};
			const responseSkeleton = (status: string, output: Json[]): Json => ({
				id,
				object: 'response',
				created_at: created,
				status,
				model,
				output,
				...(usage ? { usage: chatUsageToResponsesUsage(usage.raw_usage ? JSON.parse(usage.raw_usage) : {}) } : {}),
			});
			const close = () => {
				if (finished) return;
				finished = true;
				settle({ ...(usage ?? EMPTY_USAGE), ...(cancelled ? { cancelled: true } : {}) });
				try {
					controller.close();
				} catch {
					/* 已被客户端取消 */
				}
			};
			const ensureStarted = () => {
				if (started) return;
				started = true;
				send(responsesEvent('response.created', { sequence_number: nextSequence(), response: responseSkeleton('in_progress', []) }));
				send(responsesEvent('response.in_progress', { sequence_number: nextSequence(), response: responseSkeleton('in_progress', []) }));
			};
			const buildOutput = (): Json[] => {
				const output: Json[] = [];
				if (openedMessage) {
					output[messageIndex] = {
						type: 'message',
						id: `${id}_msg_0`,
						role: 'assistant',
						status: 'completed',
						content: [{ type: 'output_text', text: messageText, annotations: [] }],
					};
				}
				for (const [, item] of [...toolItems.entries()].sort((a, b) => a[0] - b[0])) {
					output[item.outputIndex] = {
						type: 'function_call',
						id: item.itemId,
						call_id: item.callId,
						name: item.name,
						arguments: item.arguments,
						status: 'completed',
					};
				}
				return output;
			};
			const complete = () => {
				ensureStarted();
				if (openedMessage) {
					const part = { type: 'output_text', text: messageText, annotations: [] };
					const location = { item_id: `${id}_msg_0`, output_index: messageIndex, content_index: 0 };
					send(responsesEvent('response.output_text.done', { sequence_number: nextSequence(), ...location, text: messageText }));
					send(responsesEvent('response.content_part.done', { sequence_number: nextSequence(), ...location, part }));
					send(
						responsesEvent('response.output_item.done', {
							sequence_number: nextSequence(),
							output_index: messageIndex,
							item: {
								type: 'message',
								id: `${id}_msg_0`,
								role: 'assistant',
								status: 'completed',
								content: [{ type: 'output_text', text: messageText, annotations: [] }],
							},
						})
					);
				}
				for (const item of toolItems.values()) {
					send(responsesEvent('response.function_call_arguments.done', {
						sequence_number: nextSequence(), item_id: item.itemId, output_index: item.outputIndex, arguments: item.arguments,
					}));
					send(
						responsesEvent('response.output_item.done', {
							sequence_number: nextSequence(),
							output_index: item.outputIndex,
							item: {
								type: 'function_call',
								id: item.itemId,
								call_id: item.callId,
								name: item.name,
								arguments: item.arguments,
								status: 'completed',
							},
						})
					);
				}
				const status = finishReason === 'length' || finishReason === 'content_filter' ? 'incomplete' : 'completed';
				const response = responseSkeleton(status, buildOutput());
				if (status === 'incomplete') {
					response.incomplete_details = {
						reason: finishReason === 'length' ? 'max_output_tokens' : 'content_filter',
					};
				}
				send(responsesEvent(status === 'incomplete' ? 'response.incomplete' : 'response.completed', { sequence_number: nextSequence(), response }));
				close();
			};

			try {
				for await (const frame of readSseFrames(source, ctx, () => { cancelled = true; })) {
					const payload = frame.data.trim();
					if (payload === '') continue;
					if (payload === '[DONE]') break;
					let event: Json;
					try {
						event = JSON.parse(payload) as Json;
					} catch {
						continue;
					}
					if (isRecord(event.error)) {
						if (isRecord(event.usage)) usage = usageFromProvider(event.usage);
						usage = { ...(usage ?? EMPTY_USAGE), stream_error: text(event.error.message, 'Upstream error') };
						ensureStarted();
						send(
							responsesEvent('error', {
								sequence_number: nextSequence(),
								code: text((event.error as Json).code, 'server_error'),
								message: text((event.error as Json).message, 'Upstream error'),
							})
						);
						close();
						return;
					}
					if (event.object === 'chat.completion.chunk') {
						if (!started) {
							if (typeof event.id === 'string') id = event.id;
							if (typeof event.created === 'number') created = event.created;
							if (typeof event.model === 'string') model = event.model;
						}
						const choices = Array.isArray(event.choices) ? event.choices : [];
						const choice = isRecord(choices[0]) ? choices[0] : {};
						const delta = isRecord(choice.delta) ? choice.delta : {};
						ensureStarted();
						const content = delta.content;
						if (typeof content === 'string' && content.length > 0) {
							ctx.timing?.markFirstToken();
							if (!openedMessage) {
								openedMessage = true;
								messageIndex = outputIndex++;
								send(
									responsesEvent('response.output_item.added', {
										sequence_number: nextSequence(),
										output_index: messageIndex,
										item: { type: 'message', id: `${id}_msg_0`, role: 'assistant', status: 'in_progress', content: [] },
									})
								);
								send(
									responsesEvent('response.content_part.added', {
										sequence_number: nextSequence(),
										item_id: `${id}_msg_0`,
										output_index: messageIndex,
										content_index: 0,
										part: { type: 'output_text', text: '', annotations: [] },
									})
								);
							}
							messageText += content;
							send(
								responsesEvent('response.output_text.delta', {
									sequence_number: nextSequence(),
									item_id: `${id}_msg_0`,
									output_index: messageIndex,
									content_index: 0,
									delta: content,
								})
							);
						}
						const reasoning = delta.reasoning_content;
						if (typeof reasoning === 'string' && reasoning.length > 0) {
							ctx.timing?.markFirstReasoningToken();
							send(
								responsesEvent('response.reasoning_summary_text.delta', {
									sequence_number: nextSequence(),
									summary_index: 0,
									delta: reasoning,
								})
							);
						}
						const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
						for (const raw of toolCalls) {
							if (!isRecord(raw)) continue;
							ctx.timing?.markFirstToken();
							const index = typeof raw.index === 'number' ? raw.index : 0;
							let item = toolItems.get(index);
							if (!item) {
								const fn = isRecord(raw.function) ? raw.function : {};
								item = {
									itemId: `${id}_fc_${index}`,
									outputIndex: outputIndex++,
									callId: text(raw.id, `call_${index}`),
									name: text(fn.name),
									arguments: '',
								};
								toolItems.set(index, item);
								send(
									responsesEvent('response.output_item.added', {
										sequence_number: nextSequence(),
										output_index: item.outputIndex,
										item: {
											type: 'function_call',
											id: item.itemId,
											call_id: item.callId,
											name: item.name,
											arguments: '',
											status: 'in_progress',
										},
									})
								);
							}
							const fn = isRecord(raw.function) ? raw.function : {};
							if (typeof fn.name === 'string' && fn.name && !item.name) item.name = fn.name;
							if (typeof raw.id === 'string' && raw.id) item.callId = raw.id;
							const args = fn.arguments;
							if (typeof args === 'string' && args.length > 0) {
								item.arguments += args;
								send(
									responsesEvent('response.function_call_arguments.delta', {
										sequence_number: nextSequence(),
										item_id: item.itemId,
										output_index: item.outputIndex,
										delta: args,
									})
								);
							}
						}
						const reason = choice.finish_reason;
						if (typeof reason === 'string' && reason.length > 0) finishReason = reason;
						const chunkUsage = event.usage ?? choice.usage;
						if (isRecord(chunkUsage)) {
							usage = usageFromProvider(chunkUsage);
						}
						continue;
					}
				}
				if (!finishReason) throw new Error('Upstream stream ended without a terminal event');
				if (!finished) complete();
			} catch (error) {
				if (!finished) {
					usage = { ...(usage ?? EMPTY_USAGE), stream_error: error instanceof Error ? error.message : 'Upstream stream failed' };
					try {
						ensureStarted();
						send(
							responsesEvent('error', { sequence_number: nextSequence(), code: 'server_error', message: 'Upstream stream failed' })
						);
					} catch {
						/* 流已关闭 */
					}
					close();
				}
			}
		},
		cancel() {
			// A downstream converter may discard buffered terminal frames after an upstream error.
			if (usageSettled) return;
			cancelled = true;
			ctx.control?.disconnect();
		},
	});

	return { stream, usagePromise };
}
