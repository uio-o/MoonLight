import { usageFromProvider } from './egress/openai-driver';
import { readSseFrames, type TextSseContext, type TextSseConversion } from './openai-text-sse-conversion';
import { ConversionUnsupportedError } from './text-conversion-error';
import type { UsageFromStream } from './proxy';

type Json = Record<string, unknown>;

function record(value: unknown, field: string): Json {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConversionUnsupportedError(field, 'expected an object');
	return value as Json;
}

function string(value: unknown, field: string): string {
	if (typeof value !== 'string') throw new ConversionUnsupportedError(field, 'expected a string');
	return value;
}

function checkFields(value: Json, fields: string[], path: string): void {
	for (const field of Object.keys(value)) {
		if (!fields.includes(field)) throw new ConversionUnsupportedError(`${path}${field}`, 'not supported by Messages to Chat conversion');
	}
}

function textBlocks(value: unknown, path: string): string {
	if (typeof value === 'string') return value;
	if (!Array.isArray(value)) throw new ConversionUnsupportedError(path, 'expected text');
	return value.map((raw) => {
		const block = record(raw, path);
		checkFields(block, ['type', 'text'], `${path}.`);
		if (block.type !== 'text') throw new ConversionUnsupportedError(path, 'expected a text block');
		return string(block.text, `${path}.text`);
	}).join('');
}

export function messagesRequestToChat(body: Json): Json {
	checkFields(body, ['model', 'messages', 'system', 'stream', 'max_tokens', 'temperature', 'top_p', 'tools', 'tool_choice'], '');
	if (!Array.isArray(body.messages)) throw new ConversionUnsupportedError('messages', 'expected a list');
	if (typeof body.max_tokens !== 'number' || !Number.isInteger(body.max_tokens) || body.max_tokens <= 0) {
		throw new ConversionUnsupportedError('max_tokens', 'expected a positive integer');
	}
	const messages: Json[] = [];
	if (body.system !== undefined) messages.push({ role: 'system', content: textBlocks(body.system, 'system') });
	for (const raw of body.messages) {
		const message = record(raw, 'messages');
		checkFields(message, ['role', 'content'], 'messages.');
		const { role, content } = message;
		if (role !== 'assistant' && role !== 'user') throw new ConversionUnsupportedError('messages.role', 'expected user or assistant');
		if (!Array.isArray(content)) {
			messages.push({ role, content: string(content, 'messages.content') });
			continue;
		}
		const calls: Json[] = [];
		const texts: string[] = [];
		for (const value of content) {
			const block = record(value, 'messages.content');
			if (block.type === 'tool_use' && role === 'assistant') {
				checkFields(block, ['type', 'id', 'name', 'input'], 'tool_use.');
				calls.push({ id: string(block.id, 'tool_use.id'), type: 'function', function: {
					name: string(block.name, 'tool_use.name'), arguments: JSON.stringify(record(block.input, 'tool_use.input')),
				} });
			} else if (block.type === 'tool_result' && role === 'user' && texts.length === 0) {
				checkFields(block, ['type', 'tool_use_id', 'content'], 'tool_result.');
				messages.push({ role: 'tool', tool_call_id: string(block.tool_use_id, 'tool_result.tool_use_id'), content: textBlocks(block.content ?? '', 'tool_result.content') });
			} else if (block.type === 'text' && calls.length === 0) {
				texts.push(textBlocks([block], 'messages.content'));
			} else {
				throw new ConversionUnsupportedError('messages.content', 'block type or ordering is not supported');
			}
		}
		if (texts.length || calls.length) messages.push({ role, content: texts.join('') || null, ...(calls.length ? { tool_calls: calls } : {}) });
	}
	const result: Json = { model: body.model, messages, max_tokens: body.max_tokens, stream: body.stream === true };
	for (const field of ['temperature', 'top_p']) if (body[field] !== undefined) result[field] = body[field];
	if (body.tools !== undefined) {
		if (!Array.isArray(body.tools)) throw new ConversionUnsupportedError('tools', 'expected a list');
		result.tools = body.tools.map((value) => {
			const tool = record(value, 'tools');
			checkFields(tool, ['name', 'description', 'input_schema'], 'tools.');
			return { type: 'function', function: { name: string(tool.name, 'tools.name'), description: tool.description, parameters: record(tool.input_schema, 'tools.input_schema') } };
		});
	}
	if (body.tool_choice !== undefined) {
		const choice = record(body.tool_choice, 'tool_choice');
		checkFields(choice, ['type', 'name', 'disable_parallel_tool_use'], 'tool_choice.');
		switch (choice.type) {
			case 'auto': case 'none': result.tool_choice = choice.type; break;
			case 'any': result.tool_choice = 'required'; break;
			case 'tool': result.tool_choice = { type: 'function', function: { name: string(choice.name, 'tool_choice.name') } }; break;
			default: throw new ConversionUnsupportedError('tool_choice.type', 'unsupported choice');
		}
		if (choice.disable_parallel_tool_use === true) result.parallel_tool_calls = false;
	}
	return result;
}

function stopReason(reason: unknown, hasTools: boolean): string {
	if (reason === 'length') return 'max_tokens';
	if (reason === 'content_filter') return 'refusal';
	if (hasTools || reason === 'tool_calls') return 'tool_use';
	return 'end_turn';
}

function messagesUsage(usage: UsageFromStream) {
	return {
		input_tokens: Math.max(0, usage.input_tokens - usage.cache_read_tokens),
		output_tokens: usage.output_tokens,
		cache_read_input_tokens: usage.cache_read_tokens,
		cache_creation_input_tokens: usage.cache_write_tokens,
	};
}

function messageEnvelope(id: unknown, model: unknown, usage: UsageFromStream): Json {
	return { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: messagesUsage(usage) };
}

export function chatResponseToMessages(payload: Json): Json {
	const choice = record(Array.isArray(payload.choices) ? payload.choices[0] : null, 'choices');
	const message = record(choice.message, 'choices.message');
	const usage = usageFromProvider((payload.usage ?? {}) as Json);
	const content: Json[] = [];
	if (typeof message.content === 'string' && message.content) content.push({ type: 'text', text: message.content });
	const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
	for (const raw of calls) {
		const call = record(raw, 'tool_calls');
		const fn = record(call.function, 'tool_calls.function');
		const input = record(JSON.parse(string(fn.arguments, 'tool_calls.arguments')), 'tool_calls.arguments');
		content.push({ type: 'tool_use', id: call.id, name: fn.name, input });
	}
	return { ...messageEnvelope(payload.id, payload.model, usage), content, stop_reason: stopReason(choice.finish_reason, calls.length > 0) };
}

export function chatSseToMessagesSse(source: ReadableStream<Uint8Array>, ctx: TextSseContext): TextSseConversion {
	let settle: (usage: UsageFromStream) => void;
	const usagePromise = new Promise<UsageFromStream>((resolve) => { settle = resolve; });
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const encoder = new TextEncoder();
			const send = (type: string, data: Json = {}) => {
				if (!cancelled) controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			};
			let usage = usageFromProvider({});
			let started = false;
			let nextIndex = 0;
			let textIndex: number | undefined;
			let reason: unknown;
			const tools = new Map<number, number>();
			try {
				for await (const frame of readSseFrames(source, ctx, () => { cancelled = true; })) {
					if (frame.data === '[DONE]') break;
					const event = JSON.parse(frame.data);
					if (event.usage) usage = usageFromProvider(event.usage);
					if (event.error) throw new Error('Upstream stream failed');
					const choice = event.choices?.[0];
					if (!choice) continue;
					if (!started) {
						started = true;
						send('message_start', { message: messageEnvelope(event.id ?? ctx.requestId ?? `msg_${crypto.randomUUID()}`, event.model ?? ctx.model, usage) });
					}
					if (choice.finish_reason) reason = choice.finish_reason;
					const delta = choice.delta ?? {};
					if (delta.content) {
						ctx.timing?.markFirstToken();
						if (textIndex === undefined) {
							textIndex = nextIndex++;
							send('content_block_start', { index: textIndex, content_block: { type: 'text', text: '' } });
						}
						send('content_block_delta', { index: textIndex, delta: { type: 'text_delta', text: delta.content } });
					}
					for (const call of delta.tool_calls ?? []) {
						ctx.timing?.markFirstToken();
						let index = tools.get(call.index);
						if (index === undefined) {
							index = nextIndex++;
							tools.set(call.index, index);
							send('content_block_start', { index, content_block: { type: 'tool_use', id: call.id, name: call.function?.name, input: {} } });
						}
						if (call.function?.arguments) send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: call.function.arguments } });
					}
				}
				if (!started || !reason) throw new Error('Upstream stream ended without a terminal event');
				for (let index = 0; index < nextIndex; index += 1) send('content_block_stop', { index });
				send('message_delta', { delta: { stop_reason: stopReason(reason, tools.size > 0), stop_sequence: null }, usage: messagesUsage(usage) });
				send('message_stop');
			} catch (error) {
				const message = error instanceof Error ? error.message : 'Upstream stream failed';
				usage.stream_error = message;
				send('error', { error: { type: 'api_error', message: 'Upstream stream failed' } });
			} finally {
				settle(cancelled ? { ...usage, cancelled: true } : usage);
				try { controller.close(); } catch { /* The reader already cancelled. */ }
			}
		},
		cancel() { cancelled = true; ctx.control?.disconnect(); },
	});
	return { stream, usagePromise };
}
