/**
 * Anthropic Messages ⇄ OpenAI Chat Completions 文本转换（PRD 1.2 C1 剩余方向的基础）。
 *
 * Chat → Messages、Messages → Chat 的请求/响应/SSE 原语在这里独立实现；
 * Responses ↔ Messages 通过 Chat 中间表达组合，避免重复维护三套转换逻辑。
 * 无法等价表达的字段一律显式拒绝（ConversionUnsupportedError），不静默丢弃。
 */
import { usageFromAnthropic } from './egress/anthropic-driver';
import { readSseFrames, type TextSseContext, type TextSseConversion } from './openai-text-sse-conversion';
import { ConversionUnsupportedError } from './text-conversion-error';
import type { UsageFromStream } from './proxy';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, field: string): Json {
	if (!isRecord(value)) throw new ConversionUnsupportedError(field, 'expected an object');
	return value;
}

function asString(value: unknown, field: string): string {
	if (typeof value !== 'string') throw new ConversionUnsupportedError(field, 'expected a string');
	return value;
}

function checkFields(value: Json, allowed: readonly string[], path: string): void {
	for (const field of Object.keys(value)) {
		if (!allowed.includes(field)) {
			throw new ConversionUnsupportedError(`${path}${field}`, 'not supported by Messages conversion');
		}
	}
}

const CHAT_TO_MESSAGES_FIELDS = [
	'model',
	'messages',
	'stream',
	'max_tokens',
	'max_completion_tokens',
	'temperature',
	'top_p',
	'stop',
	'tools',
	'tool_choice',
	'parallel_tool_calls',
	'metadata',
	'stream_options',
	'n',
	'user',
] as const;

function chatTextPart(part: unknown): string {
	const block = asRecord(part, 'messages.content');
	if (block.type !== 'text') throw new ConversionUnsupportedError('messages.content', 'expected a text part');
	return asString(block.text, 'messages.content.text');
}

function chatImagePart(part: Json): Json {
	const raw = part.image_url;
	const url = typeof raw === 'string' ? raw : isRecord(raw) ? asString(raw.url, 'image_url.url') : null;
	if (!url) throw new ConversionUnsupportedError('image_url', 'expected a URL');
	const detail = isRecord(raw) ? raw.detail : undefined;
	if (detail !== undefined && detail !== 'auto') {
		throw new ConversionUnsupportedError('image_url.detail', 'Anthropic image blocks do not support detail levels');
	}
	const dataUrl = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(url);
	if (dataUrl) {
		return {
			type: 'image',
			source: { type: 'base64', media_type: dataUrl[1]!.trim().toLowerCase(), data: dataUrl[2]!.trim() },
		};
	}
	if (/^https?:\/\//i.test(url)) return { type: 'image', source: { type: 'url', url } };
	throw new ConversionUnsupportedError('image_url.url', 'expected an http(s) URL or a base64 data URL');
}

function chatContentToMessageBlocks(content: unknown, role: string): Json[] {
	if (content === null || content === undefined) return [];
	if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }];
	if (!Array.isArray(content)) throw new ConversionUnsupportedError('messages.content', 'expected text or content parts');
	const blocks: Json[] = [];
	for (const raw of content) {
		const part = asRecord(raw, 'messages.content');
		const type = part.type;
		if (type === 'text') blocks.push({ type: 'text', text: asString(part.text, 'messages.content.text') });
		else if (type === 'image_url') {
			if (role !== 'user') throw new ConversionUnsupportedError('messages.content', 'images require a user message');
			blocks.push(chatImagePart(part));
		} else {
			throw new ConversionUnsupportedError('messages.content', `unsupported Chat content part: ${String(type)}`);
		}
	}
	return blocks;
}

function chatToolCallsToMessageBlocks(toolCalls: unknown): Json[] {
	if (!Array.isArray(toolCalls)) throw new ConversionUnsupportedError('messages.tool_calls', 'expected a list');
	return toolCalls.map((raw) => {
		const call = asRecord(raw, 'tool_calls');
		const fn = asRecord(call.function, 'tool_calls.function');
		let input: unknown;
		try {
			input = JSON.parse(asString(fn.arguments, 'tool_calls.arguments'));
		} catch {
			throw new ConversionUnsupportedError('tool_calls.arguments', 'expected valid JSON arguments');
		}
		return {
			type: 'tool_use',
			id: asString(call.id, 'tool_calls.id'),
			name: asString(fn.name, 'tool_calls.name'),
			input: asRecord(input, 'tool_calls.arguments'),
		};
	});
}

function chatToolsToMessagesTools(value: unknown): Json[] {
	if (!Array.isArray(value)) throw new ConversionUnsupportedError('tools', 'expected a list');
	return value.map((raw) => {
		const tool = asRecord(raw, 'tools');
		checkFields(tool, ['type', 'function'], 'tools.');
		if (tool.type !== 'function') throw new ConversionUnsupportedError('tools.type', 'only function tools are supported');
		const fn = asRecord(tool.function, 'tools.function');
		checkFields(fn, ['name', 'description', 'parameters', 'strict'], 'tools.function.');
		if (fn.strict !== undefined) {
			throw new ConversionUnsupportedError('tools.function.strict', 'Anthropic tools do not support strict mode');
		}
		const out: Json = {
			name: asString(fn.name, 'tools.function.name'),
			input_schema: asRecord(fn.parameters ?? { type: 'object', properties: {} }, 'tools.function.parameters'),
		};
		if (fn.description !== undefined) out.description = fn.description;
		return out;
	});
}

function chatToolChoiceToMessages(value: unknown, disableParallel: boolean | undefined): Json {
	const out: Json = {};
	if (typeof value === 'string') {
		if (value === 'auto' || value === 'none' || value === 'required') out.type = value === 'required' ? 'any' : value;
		else throw new ConversionUnsupportedError('tool_choice', 'unsupported Chat tool_choice');
	} else if (isRecord(value)) {
		checkFields(value, ['type', 'function', 'name'], 'tool_choice.');
		if (value.type !== 'function') throw new ConversionUnsupportedError('tool_choice.type', 'unsupported Chat tool_choice');
		const name = isRecord(value.function) ? asString(value.function.name, 'tool_choice.function.name') : asString(value.name, 'tool_choice.name');
		out.type = 'tool';
		out.name = name;
	} else {
		throw new ConversionUnsupportedError('tool_choice', 'unsupported Chat tool_choice');
	}
	if (disableParallel === true) out.disable_parallel_tool_use = true;
	return out;
}

function chatMetadataToMessages(value: unknown, user: unknown): Json | undefined {
	if (value !== undefined) {
		const metadata = asRecord(value, 'metadata');
		checkFields(metadata, ['user_id'], 'metadata.');
	}
	const out: Json = {};
	if (value !== undefined && isRecord(value) && typeof value.user_id === 'string') out.user_id = value.user_id;
	if (user !== undefined) {
		if (typeof user !== 'string') throw new ConversionUnsupportedError('user', 'expected a string');
		if (out.user_id !== undefined && out.user_id !== user) {
			throw new ConversionUnsupportedError('user', 'conflicts with metadata.user_id');
		}
		out.user_id = user;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Chat Completions 请求体 → Anthropic Messages 请求体。 */
export function chatRequestToMessages(body: Json): Json {
	checkFields(body, CHAT_TO_MESSAGES_FIELDS, '');
	if (!Array.isArray(body.messages)) throw new ConversionUnsupportedError('messages', 'expected a list');
	if (body.n !== undefined && body.n !== 1) throw new ConversionUnsupportedError('n', 'Messages conversion supports only one choice');
	if (body.stream_options !== undefined) {
		const options = asRecord(body.stream_options, 'stream_options');
		checkFields(options, ['include_usage'], 'stream_options.');
	}
	const maxTokens = body.max_tokens ?? body.max_completion_tokens;
	if (maxTokens !== undefined && (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens <= 0)) {
		throw new ConversionUnsupportedError('max_tokens', 'expected a positive integer');
	}
	const messages: Json[] = [];
	const systemParts: string[] = [];
	for (const raw of body.messages) {
		const message = asRecord(raw, 'messages');
		checkFields(message, ['role', 'content', 'tool_calls', 'tool_call_id', 'name'], 'messages.');
		const role = message.role;
		if (role === 'system' || role === 'developer') {
			if (message.tool_calls !== undefined || message.tool_call_id !== undefined) {
				throw new ConversionUnsupportedError('messages', 'system messages cannot carry tool data');
			}
			systemParts.push(chatContentToMessageBlocks(message.content, 'system').map((block) => String(block.text)).join(''));
			continue;
		}
		if (role === 'tool') {
			const toolCallId = asString(message.tool_call_id, 'messages.tool_call_id');
			const result: Json = {
				type: 'tool_result',
				tool_use_id: toolCallId,
				content: typeof message.content === 'string'
					? message.content
					: chatContentToMessageBlocks(message.content, 'user').map((block) => String(block.text ?? '')).join(''),
			};
			const previous = messages.at(-1);
			if (previous && previous.role === 'user' && Array.isArray(previous.content)
				&& previous.content.every((block) => isRecord(block) && block.type === 'tool_result')) {
				previous.content.push(result);
			} else {
				messages.push({ role: 'user', content: [result] });
			}
			continue;
		}
		if (role !== 'user' && role !== 'assistant') {
			throw new ConversionUnsupportedError('messages.role', `unsupported role: ${String(role)}`);
		}
		if (message.name !== undefined) throw new ConversionUnsupportedError('messages.name', 'named messages are not supported');
		const content = role === 'assistant' && message.content === null && Array.isArray(message.tool_calls)
			? []
			: chatContentToMessageBlocks(message.content, role);
		if (role === 'assistant' && message.tool_calls !== undefined) {
			content.push(...chatToolCallsToMessageBlocks(message.tool_calls));
		}
		if (message.tool_call_id !== undefined) throw new ConversionUnsupportedError('messages.tool_call_id', 'only tool messages may carry tool_call_id');
		if (content.length === 0) {
			// 空 assistant 消息没有可表达的内容，跳过（不伪造文本）。
			if (role === 'assistant') continue;
			throw new ConversionUnsupportedError('messages.content', 'empty user message is not supported');
		}
		messages.push({ role, content });
	}
	const out: Json = {
		model: body.model,
		max_tokens: maxTokens ?? 4096,
		messages,
		stream: body.stream === true,
	};
	if (systemParts.length > 0) out.system = systemParts.join('\n\n');
	for (const field of ['temperature', 'top_p']) if (body[field] !== undefined) out[field] = body[field];
	if (body.stop !== undefined) {
		if (typeof body.stop === 'string') out.stop_sequences = [body.stop];
		else if (Array.isArray(body.stop) && body.stop.every((item) => typeof item === 'string')) out.stop_sequences = body.stop;
		else throw new ConversionUnsupportedError('stop', 'expected a string or a list of strings');
	}
	if (body.tools !== undefined) out.tools = chatToolsToMessagesTools(body.tools);
	if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') {
		throw new ConversionUnsupportedError('parallel_tool_calls', 'expected a boolean');
	}
	if (body.tool_choice !== undefined) {
		out.tool_choice = chatToolChoiceToMessages(body.tool_choice, body.parallel_tool_calls === false);
	} else if (body.parallel_tool_calls === false) {
		out.tool_choice = { type: 'auto', disable_parallel_tool_use: true };
	}
	const metadata = chatMetadataToMessages(body.metadata, body.user);
	if (metadata) out.metadata = metadata;
	return out;
}

/* ------------------------------------------------------------------ *
 * 响应与用量（Messages → Chat）
 * ------------------------------------------------------------------ */

interface AnthropicUsage {
	input_tokens?: number;
	output_tokens?: number;
	cache_read_input_tokens?: number;
	cache_creation_input_tokens?: number;
}

function anthropicUsageToChat(usage: AnthropicUsage | null | undefined): Json {
	if (!usage) return {};
	const netInput = Number(usage.input_tokens ?? 0) || 0;
	const cacheRead = Number(usage.cache_read_input_tokens ?? 0) || 0;
	const cacheWrite = Number(usage.cache_creation_input_tokens ?? 0) || 0;
	const input = netInput + cacheRead + cacheWrite;
	const output = Number(usage.output_tokens ?? 0) || 0;
	const out: Json = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
	if (cacheRead > 0) out.prompt_tokens_details = { cached_tokens: cacheRead };
	return out;
}

function chatStopReasonFromMessages(reason: unknown): string {
	switch (reason) {
		case 'max_tokens': return 'length';
		case 'tool_use': return 'tool_calls';
		case 'refusal': return 'content_filter';
		default: return 'stop';
	}
}

export interface AnthropicTextConversionContext {
	model?: string | null;
	requestId?: string | null;
}

/** Anthropic Messages 非流式响应 → Chat Completions 响应。 */
export function messagesResponseToChat(payload: Json, ctx: AnthropicTextConversionContext = {}): Json {
	if (payload.type !== undefined && payload.type !== 'message') {
		throw new ConversionUnsupportedError('type', 'expected an Anthropic message');
	}
	const blocks = Array.isArray(payload.content) ? payload.content : [];
	let text = '';
	const toolCalls: Json[] = [];
	for (const raw of blocks) {
		if (!isRecord(raw)) continue;
		if (raw.type === 'text') text += typeof raw.text === 'string' ? raw.text : '';
		else if (raw.type === 'tool_use') {
			toolCalls.push({
				id: raw.id,
				type: 'function',
				function: { name: raw.name, arguments: JSON.stringify(raw.input ?? {}) },
			});
		} else if (raw.type === 'thinking' || raw.type === 'redacted_thinking') {
			// 推理内容在 Chat 非流式响应中无标准字段；适配器 lossyFeatures 已声明。
			continue;
		} else {
			throw new ConversionUnsupportedError('content', `unsupported Anthropic content block: ${String(raw.type)}`);
		}
	}
	const message: Json = { role: 'assistant', content: toolCalls.length > 0 ? text || null : text };
	if (toolCalls.length > 0) message.tool_calls = toolCalls;
	const created = Math.floor(Date.now() / 1000);
	return {
		id: typeof payload.id === 'string' ? payload.id : ctx.requestId ?? `chatcmpl_${crypto.randomUUID()}`,
		object: 'chat.completion',
		created,
		model: typeof payload.model === 'string' ? payload.model : ctx.model ?? '',
		choices: [{
			index: 0,
			message,
			finish_reason: chatStopReasonFromMessages(payload.stop_reason),
			logprobs: null,
		}],
		usage: anthropicUsageToChat(isRecord(payload.usage) ? payload.usage as AnthropicUsage : null),
	};
}

/* ------------------------------------------------------------------ *
 * SSE：Anthropic Messages 上游 → Chat 客户端
 * ------------------------------------------------------------------ */

function chatChunk(id: string, created: number, model: string, delta: Json, finishReason: string | null): Json {
	return {
		id,
		object: 'chat.completion.chunk',
		created,
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

/** 上游 Anthropic Messages SSE → 客户端 Chat Completions SSE。 */
export function messagesSseToChatSse(
	source: ReadableStream<Uint8Array>,
	ctx: TextSseContext = {}
): TextSseConversion {
	let settleUsage: (usage: UsageFromStream) => void = () => {};
	const usagePromise = new Promise<UsageFromStream>((resolve) => { settleUsage = resolve; });
	let settled = false;
	const settle = (usage: UsageFromStream) => {
		if (settled) return;
		settled = true;
		settleUsage(usage);
	};
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const encoder = new TextEncoder();
			const send = (payload: string) => {
				if (cancelled) return;
				controller.enqueue(encoder.encode(payload));
			};
			const dataFrame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
			let id = ctx.requestId ?? `chatcmpl_${crypto.randomUUID()}`;
			const created = Math.floor(Date.now() / 1000);
			let model = ctx.model ?? '';
			let started = false;
			let finished = false;
			let finishReason: string | null = null;
			let nextToolIndex = 0;
			const toolIndexByBlock = new Map<number, number>();
			const anthropicUsage: AnthropicUsage = {};
			let streamError: string | null = null;
			const close = () => {
				if (finished) return;
				finished = true;
				const usage = streamError
					? { ...usageFromAnthropic(anthropicUsage), stream_error: streamError }
					: usageFromAnthropic(anthropicUsage);
				settle({ ...usage, ...(cancelled ? { cancelled: true } : {}) });
				try { controller.close(); } catch { /* 客户端已取消 */ }
			};
			const chunk = (delta: Json, reason: string | null = null) => {
				send(dataFrame(chatChunk(id, created, model, delta, reason)));
			};
			const ensureStarted = () => {
				if (started) return;
				started = true;
				chunk({ role: 'assistant', content: '' }, null);
			};
			try {
				for await (const frame of readSseFrames(source, ctx, () => { cancelled = true; })) {
					const raw = frame.data.trim();
					if (raw === '') continue;
					if (raw === '[DONE]') break;
					let event: Json;
					try { event = JSON.parse(raw) as Json; } catch { continue; }
					const type = typeof event.type === 'string' ? event.type : frame.event ?? '';
					if (type === 'message_start') {
						const message = isRecord(event.message) ? event.message : {};
						if (typeof message.id === 'string') id = message.id;
						if (typeof message.model === 'string') model = message.model;
						if (isRecord(message.usage)) Object.assign(anthropicUsage, message.usage);
						ensureStarted();
						continue;
					}
					if (type === 'content_block_start') {
						const block = isRecord(event.content_block) ? event.content_block : {};
						const blockIndex = typeof event.index === 'number' ? event.index : 0;
						if (block.type === 'tool_use') {
							const toolIndex = nextToolIndex++;
							toolIndexByBlock.set(blockIndex, toolIndex);
							ctx.timing?.markFirstToken();
							chunk({
								tool_calls: [{
									index: toolIndex,
									id: typeof block.id === 'string' ? block.id : undefined,
									type: 'function',
									function: { name: typeof block.name === 'string' ? block.name : '', arguments: '' },
								}],
							});
						}
						continue;
					}
					if (type === 'content_block_delta') {
						const delta = isRecord(event.delta) ? event.delta : {};
						const blockIndex = typeof event.index === 'number' ? event.index : 0;
						if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
							ctx.timing?.markFirstToken();
							ensureStarted();
							chunk({ content: delta.text });
						} else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
							const toolIndex = toolIndexByBlock.get(blockIndex);
							if (toolIndex === undefined) throw new Error('Unknown upstream tool block');
							ctx.timing?.markFirstToken();
							chunk({ tool_calls: [{ index: toolIndex, function: { arguments: delta.partial_json } }] });
						} else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
							ctx.timing?.markFirstReasoningToken();
							ensureStarted();
							chunk({ reasoning_content: delta.thinking });
						}
						continue;
					}
					if (type === 'message_delta') {
						const delta = isRecord(event.delta) ? event.delta : {};
						if (typeof delta.stop_reason === 'string') finishReason = chatStopReasonFromMessages(delta.stop_reason);
						if (isRecord(event.usage)) {
							for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
								const value = event.usage[key];
								if (typeof value === 'number') anthropicUsage[key] = value;
							}
						}
						continue;
					}
					if (type === 'message_stop') {
						if (!started) throw new Error('Upstream stream ended without a message');
						chunk({}, finishReason ?? 'stop');
						if (ctx.includeUsage === true) {
							send(dataFrame({
								id, object: 'chat.completion.chunk', created, model, choices: [],
								usage: anthropicUsageToChat(anthropicUsage),
							}));
						}
						send('data: [DONE]\n\n');
						close();
						return;
					}
					if (type === 'error') {
						const error = isRecord(event.error) ? event.error : {};
						streamError = typeof error.message === 'string' ? error.message : 'Upstream error';
						ensureStarted();
						send(dataFrame({ error: { message: streamError, type: 'server_error', code: null } }));
						send('data: [DONE]\n\n');
						close();
						return;
					}
				}
				if (!finished) throw new Error('Upstream stream ended without a terminal event');
			} catch (error) {
				if (!finished) {
					streamError = error instanceof Error ? error.message : 'Upstream stream failed';
					try {
						ensureStarted();
						send(dataFrame({ error: { message: 'Upstream stream failed', type: 'server_error', code: null } }));
						send('data: [DONE]\n\n');
					} catch { /* 流已关闭 */ }
					close();
				}
			}
		},
		cancel() {
			// A downstream converter may discard buffered terminal frames after an upstream error.
			if (settled) return;
			cancelled = true;
			ctx.control?.disconnect();
		},
	});
	return { stream, usagePromise };
}
