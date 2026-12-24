/**
 * OpenAI Chat Completions ⇄ OpenAI Responses 双向文本协议转换（PRD 1.2 C1 的前两个方向）。
 *
 * 转换只发生在「出站请求」和「上游响应」两侧：客户端永远拿到它入口协议对应的
 * 响应体与 SSE 事件序列。同协议路径不经过本模块。
 *
 * 覆盖：系统指令、多轮消息、文本与图片内容、工具定义、工具调用与工具结果、
 * 采样参数、结构化输出、流式开关、用量口径。不可表达的项由适配器
 * `lossyFeatures` 声明，不在这里静默伪造。
 */

export type OpenAiTextConversionDirection = 'chat-to-responses' | 'responses-to-chat';

export interface OpenAiTextConversionContext {
	/** 上游未回传时用于补全的模型名。 */
	model?: string | null;
	/** 上游未回传时用于补全的请求 id。 */
	requestId?: string | null;
}

import { ConversionUnsupportedError } from './text-conversion-error';

type Json = Record<string, unknown>;

/** Chat 侧映射到 Responses 其他字段的键，转换后不原样保留。 */
const CHAT_TO_RESPONSES_MAPPED = new Set([
	'messages',
	'functions',
	'max_tokens',
	'max_completion_tokens',
	'response_format',
	'tools',
	'tool_choice',
]);

/** Responses 侧映射到 Chat 其他字段的键，转换后不原样保留。 */
const RESPONSES_TO_CHAT_MAPPED = new Set([
	'input',
	'instructions',
	'max_output_tokens',
	'text',
	'tools',
	'tool_choice',
]);

/** Responses 语义在 Chat 中无法表达，必须显式拒绝而不是静默丢弃。 */
const RESPONSES_TO_CHAT_UNSUPPORTED = new Set([
	'previous_response_id',
	'truncation',
	'reasoning',
	'include',
	'background',
	'conversation',
	'max_tool_calls',
	'prompt_cache_key',
	'safety_identifier',
]);

const SHARED_REQUEST_FIELDS = ['model', 'stream', 'temperature', 'top_p', 'parallel_tool_calls', 'metadata', 'service_tier'];

function rejectUnmappedFields(body: Json, mapped: ReadonlySet<string>, extra: string[]): void {
	for (const field of Object.keys(body)) {
		if (!mapped.has(field) && !SHARED_REQUEST_FIELDS.includes(field) && !extra.includes(field)) {
			throw new ConversionUnsupportedError(field, 'no compatible field on the target endpoint');
		}
	}
}

function isRecord(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

function generatedId(prefix: string, seed: unknown): string {
	const text = asString(seed);
	if (text && text.trim() !== '') return text;
	return `${prefix}_${Math.random().toString(36).slice(2, 12)}`;
}

/* ------------------------------------------------------------------ *
 * 请求转换
 * ------------------------------------------------------------------ */

/** Chat 的 content part → Responses message content part。 */
function chatPartToResponsePart(part: unknown, role: string): Json | null {
	if (!isRecord(part)) return null;
	const type = asString(part.type);
	if (type === 'text' || type === 'output_text' || type === 'input_text') {
		return { type: role === 'assistant' ? 'output_text' : 'input_text', text: asString(part.text) ?? '' };
	}
	if (type === 'image_url') {
		const url = isRecord(part.image_url) ? asString(part.image_url.url) : asString(part.image_url);
		if (!url) return null;
		return { type: 'input_image', image_url: url, detail: isRecord(part.image_url) ? part.image_url.detail ?? 'auto' : 'auto' };
	}
	throw new ConversionUnsupportedError('messages.content', 'unsupported Chat content part');
}

function chatContentToResponseParts(content: unknown, role: string): Json[] {
	if (typeof content === 'string') {
		return [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: content }];
	}
	if (!Array.isArray(content)) return [];
	const parts: Json[] = [];
	for (const part of content) {
		const mapped = chatPartToResponsePart(part, role);
		if (mapped) parts.push(mapped);
	}
	return parts;
}

function chatToolCallToFunctionCall(toolCall: unknown): Json | null {
	if (!isRecord(toolCall)) return null;
	const fn = isRecord(toolCall.function) ? toolCall.function : {};
	const id = asString(toolCall.id);
	if (!id) return null;
	return {
		type: 'function_call',
		call_id: id,
		name: asString(fn.name) ?? '',
		arguments: asString(fn.arguments) ?? '{}',
	};
}

/** Chat `messages[]` → Responses `input[]`。 */
function chatMessagesToResponseInput(messages: readonly unknown[]): Json[] {
	const items: Json[] = [];
	for (const raw of messages) {
		if (!isRecord(raw)) continue;
		const role = asString(raw.role) ?? 'user';
		if ('name' in raw || !['assistant', 'user', 'system', 'developer', 'tool'].includes(role)) {
			throw new ConversionUnsupportedError('messages', 'unsupported role or named message');
		}
		if (role === 'tool') {
			const callId = asString(raw.tool_call_id);
			if (!callId) continue;
			items.push({
				type: 'function_call_output',
				call_id: callId,
				output: typeof raw.content === 'string' ? raw.content : chatContentToResponseParts(raw.content, 'user'),
			});
			continue;
		}
		const parts = chatContentToResponseParts(raw.content, role);
		if (parts.length > 0 || !Array.isArray(raw.tool_calls)) {
			items.push({ type: 'message', role, content: parts });
		}
		if (Array.isArray(raw.tool_calls)) {
			for (const toolCall of raw.tool_calls) {
				const item = chatToolCallToFunctionCall(toolCall);
				if (item) items.push(item);
			}
		}
	}
	return items;
}

function chatToolsToResponseTools(body: Json): Json[] | undefined {
	const tools = Array.isArray(body.tools) ? body.tools : null;
	const legacy = Array.isArray(body.functions) ? body.functions : null;
	if (!tools && !legacy) return undefined;
	const source = tools ?? legacy ?? [];
	const mapped: Json[] = [];
	for (const tool of source) {
		if (!isRecord(tool)) continue;
		if (tools && tool.type !== 'function') throw new ConversionUnsupportedError('tools', 'only function tools are supported');
		const fn = isRecord(tool.function) ? tool.function : tool;
		const name = asString(fn.name);
		if (!name) continue;
		const entry: Json = { type: 'function', name };
		if (fn.description !== undefined) entry.description = fn.description;
		if (fn.parameters !== undefined) entry.parameters = fn.parameters;
		if (fn.strict !== undefined) entry.strict = fn.strict;
		mapped.push(entry);
	}
	return mapped;
}

function chatToolChoiceToResponseToolChoice(value: unknown): unknown {
	if (typeof value === 'string') return value;
	if (isRecord(value)) {
		if (value.type === 'function') {
			const name = isRecord(value.function) ? asString(value.function.name) : asString(value.name);
			return name ? { type: 'function', name } : undefined;
		}
		return value;
	}
	return undefined;
}

function chatResponseFormatToResponsesText(value: unknown): Json | undefined {
	if (!isRecord(value)) return undefined;
	const type = asString(value.type);
	if (type === 'json_object') return { format: { type: 'json_object' } };
	if (type === 'json_schema') {
		const schema = isRecord(value.json_schema) ? value.json_schema : value;
		const name = asString(schema.name) ?? 'response';
		const format: Json = { type: 'json_schema', name };
		if (schema.schema !== undefined) format.schema = schema.schema;
		if (schema.strict !== undefined) format.strict = schema.strict;
		return { format };
	}
	return undefined;
}

function responsesTextToChatResponseFormat(value: unknown): Json | undefined {
	if (!isRecord(value)) return undefined;
	const format = isRecord(value.format) ? value.format : value;
	const type = asString(format.type);
	if (type === 'json_object') return { type: 'json_object' };
	if (type === 'json_schema') {
		const out: Json = { type: 'json_schema', name: asString(format.name) ?? 'response', schema: format.schema };
		if (format.strict !== undefined) out.strict = format.strict;
		return out;
	}
	return undefined;
}

/** Chat 侧无法被 Responses 表达的字段必须显式拒绝，而不是静默丢弃。 */
function rejectChatFieldsForResponses(body: Json): void {
	for (const field of ['stop', 'presence_penalty', 'frequency_penalty', 'seed', 'logprobs', 'top_logprobs', 'web_search_options']) {
		if (body[field] !== undefined) throw new ConversionUnsupportedError(field, 'not supported by Chat to Responses conversion');
	}
	if (body.logit_bias !== undefined) {
		throw new ConversionUnsupportedError('logit_bias', 'Responses does not support token bias');
	}
	if (body.modalities !== undefined) {
		throw new ConversionUnsupportedError('modalities', 'Responses does not accept Chat modalities');
	}
	if (body.audio !== undefined) {
		throw new ConversionUnsupportedError('audio', 'audio output is not supported by this conversion');
	}
	if (body.prediction !== undefined) {
		throw new ConversionUnsupportedError('prediction', 'predicted outputs are not supported by Responses');
	}
	if (body.function_call !== undefined) {
		throw new ConversionUnsupportedError('function_call', 'legacy function_call is not supported; use tools');
	}
	if (body.n !== undefined && body.n !== 1) {
		throw new ConversionUnsupportedError('n', 'Responses conversion supports only one choice');
	}
	if (body.stream_options !== undefined) {
		const options = isRecord(body.stream_options) ? body.stream_options : null;
		if (!options || Object.keys(options).some((key) => key !== 'include_usage')) {
			throw new ConversionUnsupportedError('stream_options', 'only include_usage is supported');
		}
	}
}

/** Chat Completions 请求体 → Responses 请求体。 */
export function chatRequestToResponses(body: Json): Json {
	rejectChatFieldsForResponses(body);
	rejectUnmappedFields(body, CHAT_TO_RESPONSES_MAPPED, ['n', 'stream_options']);
	if (!Array.isArray(body.messages)) throw new ConversionUnsupportedError('messages', 'expected a list');
	const out: Json = {};
	for (const [key, value] of Object.entries(body)) {
		// 映射过的键由下方显式改写；`n` 与 `stream_options` 语义已在上面校验。
		if (CHAT_TO_RESPONSES_MAPPED.has(key) || key === 'n' || key === 'stream_options') continue;
		out[key] = value;
	}
	out.input = chatMessagesToResponseInput(Array.isArray(body.messages) ? body.messages : []);
	if (typeof body.max_tokens === 'number') out.max_output_tokens = body.max_tokens;
	if (typeof body.max_completion_tokens === 'number') out.max_output_tokens = body.max_completion_tokens;
	const tools = chatToolsToResponseTools(body);
	if (tools) out.tools = tools;
	const toolChoice = chatToolChoiceToResponseToolChoice(body.tool_choice);
	if (toolChoice !== undefined) out.tool_choice = toolChoice;
	const text = chatResponseFormatToResponsesText(body.response_format);
	if (text) out.text = text;
	out.stream = body.stream === true;
	return out;
}

/** Responses `input[]` → Chat `messages[]`。 */
function responseInputToChatMessages(input: unknown, instructions: unknown): Json[] {
	const messages: Json[] = [];
	const instructionsText = asString(instructions);
	if (instructionsText) messages.push({ role: 'system', content: instructionsText });
	if (typeof input === 'string') {
		messages.push({ role: 'user', content: input });
		return messages;
	}
	if (!Array.isArray(input)) return messages;
	let pendingToolCalls: Json[] = [];
	const flushToolCalls = () => {
		if (pendingToolCalls.length === 0) return;
		messages.push({ role: 'assistant', content: null, tool_calls: pendingToolCalls });
		pendingToolCalls = [];
	};
	for (const raw of input) {
		if (!isRecord(raw)) continue;
		const type = asString(raw.type) ?? (raw.role ? 'message' : '');
		if (type === 'function_call') {
			const callId = asString(raw.call_id) ?? asString(raw.id);
			if (!callId) continue;
			pendingToolCalls.push({
				id: callId,
				type: 'function',
				function: {
					name: asString(raw.name) ?? '',
					arguments: asString(raw.arguments) ?? '{}',
				},
			});
			continue;
		}
		if (type === 'function_call_output') {
			flushToolCalls();
			const callId = asString(raw.call_id);
			if (!callId) continue;
			const output = raw.output;
			messages.push({
				role: 'tool',
				tool_call_id: callId,
				content: typeof output === 'string' ? output : responseContentToChatContent(output, 'tool'),
			});
			continue;
		}
		if (type === 'message') {
			flushToolCalls();
			const role = asString(raw.role) ?? 'user';
			messages.push({ role, content: responseContentToChatContent(raw.content, role) });
			continue;
		}
		throw new ConversionUnsupportedError('input', `unsupported Responses input item: ${type}`);
	}
	flushToolCalls();
	return messages;
}

function responseContentToChatContent(content: unknown, role: string): unknown {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	const parts: Json[] = [];
	let onlyText = true;
	for (const part of content) {
		if (!isRecord(part)) continue;
		const type = asString(part.type);
		if (type === 'output_text' || type === 'input_text' || type === 'text') {
			parts.push({ type: 'text', text: asString(part.text) ?? '' });
			continue;
		}
		if (type === 'input_image') {
			if (role !== 'user') throw new ConversionUnsupportedError('input.content', 'images require a user message');
			onlyText = false;
			const url = isRecord(part.image_url) ? asString(part.image_url.url) : asString(part.image_url);
			if (!url) throw new ConversionUnsupportedError('input.content', 'image file references are not supported');
			parts.push({ type: 'image_url', image_url: { url, ...(part.detail ? { detail: part.detail } : {}) } });
			continue;
		}
		throw new ConversionUnsupportedError('input.content', 'unsupported Responses content part');
	}
	if (onlyText) return parts.map((part) => part.text).join('');
	return parts;
}

function responseToolsToChatTools(value: unknown): Json[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const mapped: Json[] = [];
	for (const tool of value) {
		if (!isRecord(tool)) continue;
		if (tool.type !== 'function') throw new ConversionUnsupportedError('tools', 'only function tools are supported');
		const name = asString(tool.name);
		if (!name) continue;
		const fn: Json = { name };
		if (tool.description !== undefined) fn.description = tool.description;
		if (tool.parameters !== undefined) fn.parameters = tool.parameters;
		if (tool.strict !== undefined) fn.strict = tool.strict;
		mapped.push({ type: 'function', function: fn });
	}
	return mapped.length > 0 ? mapped : undefined;
}

function responseToolChoiceToChatToolChoice(value: unknown): unknown {
	if (typeof value === 'string') return value;
	if (isRecord(value)) {
		if (value.type === 'function') {
			const name = asString(value.name);
			return name ? { type: 'function', function: { name } } : undefined;
		}
		return value;
	}
	return undefined;
}

/** Responses 语义在 Chat 中无法表达时显式拒绝，禁止静默丢弃。 */
function rejectResponsesFieldsForChat(body: Json): void {
	if (isRecord(body.text) && Object.keys(body.text).some((key) => key !== 'format')) {
		throw new ConversionUnsupportedError('text', 'Chat Completions cannot preserve text options');
	}
	if (body.store !== undefined && body.store !== false) {
		throw new ConversionUnsupportedError('store', 'Chat Completions cannot store a Responses object');
	}
	for (const field of RESPONSES_TO_CHAT_UNSUPPORTED) {
		if (body[field] !== undefined) {
			throw new ConversionUnsupportedError(field, 'Chat Completions cannot preserve this Responses semantic');
		}
	}
	if (body.n !== undefined && body.n !== 1) {
		throw new ConversionUnsupportedError('n', 'Chat conversion supports only one choice');
	}
}

/** Responses 请求体 → Chat Completions 请求体。 */
export function responsesRequestToChat(body: Json): Json {
	rejectResponsesFieldsForChat(body);
	rejectUnmappedFields(body, RESPONSES_TO_CHAT_MAPPED, ['n', 'store']);
	if (typeof body.input !== 'string' && !Array.isArray(body.input)) {
		throw new ConversionUnsupportedError('input', 'expected text or an item list');
	}
	const out: Json = {};
	for (const [key, value] of Object.entries(body)) {
		if (RESPONSES_TO_CHAT_MAPPED.has(key) || key === 'n') continue;
		out[key] = value;
	}
	out.messages = responseInputToChatMessages(body.input, body.instructions);
	if (typeof body.max_output_tokens === 'number') out.max_tokens = body.max_output_tokens;
	const tools = responseToolsToChatTools(body.tools);
	if (tools) out.tools = tools;
	const toolChoice = responseToolChoiceToChatToolChoice(body.tool_choice);
	if (toolChoice !== undefined) out.tool_choice = toolChoice;
	const responseFormat = responsesTextToChatResponseFormat(body.text);
	if (responseFormat) out.response_format = responseFormat;
	out.stream = body.stream === true;
	return out;
}

/* ------------------------------------------------------------------ *
 * 用量口径
 * ------------------------------------------------------------------ */

interface ChatUsage {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
	prompt_tokens_details?: { cached_tokens?: number };
	completion_tokens_details?: { reasoning_tokens?: number };
}

interface ResponsesUsage {
	input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
	input_tokens_details?: { cached_tokens?: number };
	output_tokens_details?: { reasoning_tokens?: number };
}

/** Responses `usage` → Chat `usage`（网关计费读 prompt/completion 口径）。 */
export function responsesUsageToChatUsage(usage: unknown): ChatUsage {
	if (!isRecord(usage)) return {};
	const input = Number(usage.input_tokens ?? 0) || 0;
	const output = Number(usage.output_tokens ?? 0) || 0;
	const details = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
	const outDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : undefined;
	const result: ChatUsage = {
		prompt_tokens: input,
		completion_tokens: output,
		total_tokens: Number(usage.total_tokens ?? input + output) || input + output,
	};
	const cached = Number(details?.cached_tokens ?? 0);
	const reasoning = Number(outDetails?.reasoning_tokens ?? 0);
	if (cached > 0) result.prompt_tokens_details = { cached_tokens: cached };
	if (reasoning > 0) result.completion_tokens_details = { reasoning_tokens: reasoning };
	return result;
}

/** Chat `usage` → Responses `usage`。 */
export function chatUsageToResponsesUsage(usage: unknown): ResponsesUsage {
	if (!isRecord(usage)) return {};
	const prompt = Number(usage.prompt_tokens ?? 0) || 0;
	const completion = Number(usage.completion_tokens ?? 0) || 0;
	const details = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
	const outDetails = isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : undefined;
	const result: ResponsesUsage = {
		input_tokens: prompt,
		output_tokens: completion,
		total_tokens: Number(usage.total_tokens ?? prompt + completion) || prompt + completion,
	};
	const cached = Number(details?.cached_tokens ?? 0);
	const reasoning = Number(outDetails?.reasoning_tokens ?? 0);
	if (cached > 0) result.input_tokens_details = { cached_tokens: cached };
	if (reasoning > 0) result.output_tokens_details = { reasoning_tokens: reasoning };
	return result;
}

/* ------------------------------------------------------------------ *
 * 非流式响应转换
 * ------------------------------------------------------------------ */

function finishReasonFromResponses(payload: Json): string {
	const status = asString(payload.status);
	if (status === 'incomplete') {
		const details = isRecord(payload.incomplete_details) ? payload.incomplete_details : {};
		const reason = asString(details.reason);
		if (reason === 'max_output_tokens') return 'length';
		if (reason === 'content_filter') return 'content_filter';
		return 'length';
	}
	return 'stop';
}

function responseOutputToChatMessage(output: unknown): { message: Json; toolCalls: Json[] } {
	const toolCalls: Json[] = [];
	let text = '';
	if (Array.isArray(output)) {
		for (const item of output) {
			if (!isRecord(item)) continue;
			if (item.type === 'message' && Array.isArray(item.content)) {
				for (const part of item.content) {
					if (!isRecord(part)) continue;
					const type = asString(part.type);
					if (type === 'output_text' || type === 'text' || type === 'input_text') {
						text += asString(part.text) ?? '';
					}
				}
				continue;
			}
			if (item.type === 'function_call') {
				toolCalls.push({
					id: asString(item.call_id) ?? asString(item.id) ?? generatedId('call', null),
					type: 'function',
					function: {
						name: asString(item.name) ?? '',
						arguments: asString(item.arguments) ?? '{}',
					},
				});
			}
		}
	}
	const message: Json = { role: 'assistant', content: toolCalls.length > 0 ? text || null : text };
	if (toolCalls.length > 0) message.tool_calls = toolCalls;
	return { message, toolCalls };
}

/** Responses 非流式响应体 → Chat Completions 响应体。 */
export function responsesPayloadToChatCompletion(payload: Json, ctx: OpenAiTextConversionContext = {}): Json {
	const { message, toolCalls } = responseOutputToChatMessage(payload.output);
	return {
		id: generatedId('chatcmpl', payload.id ?? ctx.requestId),
		object: 'chat.completion',
		created: Number(payload.created_at ?? Math.floor(Date.now() / 1000)) || Math.floor(Date.now() / 1000),
		model: asString(payload.model) ?? ctx.model ?? '',
		choices: [
			{
				index: 0,
				message,
				finish_reason: toolCalls.length > 0 ? 'tool_calls' : finishReasonFromResponses(payload),
				logprobs: null,
			},
		],
		usage: responsesUsageToChatUsage(payload.usage),
	};
}

/** Chat Completions 非流式响应体 → Responses 响应体。 */
export function chatCompletionToResponsesPayload(payload: Json, ctx: OpenAiTextConversionContext = {}): Json {
	const choices = Array.isArray(payload.choices) ? payload.choices : [];
	const first = isRecord(choices[0]) ? choices[0] : {};
	const message = isRecord(first.message) ? first.message : {};
	const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
	const text = typeof message.content === 'string' ? message.content : '';
	const output: Json[] = [];
	if (toolCalls.length === 0 || text.length > 0) {
		output.push({
			type: 'message',
			id: generatedId('msg', null),
			role: asString(message.role) ?? 'assistant',
			status: 'completed',
			content: [{ type: 'output_text', text, annotations: [] }],
		});
	}
	for (const raw of toolCalls) {
		if (!isRecord(raw)) continue;
		const fn = isRecord(raw.function) ? raw.function : {};
		output.push({
			type: 'function_call',
			id: generatedId('fc', raw.id),
			call_id: asString(raw.id) ?? generatedId('call', null),
			name: asString(fn.name) ?? '',
			arguments: asString(fn.arguments) ?? '{}',
			status: 'completed',
		});
	}
	const finishReason = asString(first.finish_reason) ?? 'stop';
	const status = finishReason === 'length' || finishReason === 'content_filter' ? 'incomplete' : 'completed';
	const payloadOut: Json = {
		id: generatedId('resp', payload.id ?? ctx.requestId),
		object: 'response',
		created_at: Number(payload.created ?? Math.floor(Date.now() / 1000)) || Math.floor(Date.now() / 1000),
		status,
		model: asString(payload.model) ?? ctx.model ?? '',
		output,
		usage: chatUsageToResponsesUsage(payload.usage),
	};
	if (status === 'incomplete') {
		payloadOut.incomplete_details = { reason: finishReason === 'length' ? 'max_output_tokens' : 'content_filter' };
	}
	return payloadOut;
}
