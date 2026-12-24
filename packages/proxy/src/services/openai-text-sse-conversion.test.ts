import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chatSseToResponsesSse, responsesSseToChatSse } from './openai-text-sse-conversion';

function sseSource(text: string): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let out = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		out += decoder.decode(value, { stream: true });
	}
	out += decoder.decode();
	return out;
}

function dataPayloads(sse: string): Array<Record<string, unknown>> {
	return sse
		.split(/\r?\n\r?\n/)
		.map((frame) => {
			const line = frame.split(/\r?\n/).find((row) => row.startsWith('data:'));
			return line ? line.slice(5).trim() : null;
		})
		.filter((value): value is string => value != null && value !== '[DONE]')
		.map((value) => JSON.parse(value) as Record<string, unknown>);
}

describe('responses SSE → chat SSE', () => {
	it('replays the upstream as chat.completion.chunk frames and settles usage', async () => {
		const upstream = [
			'event: response.created',
			'data: {"type":"response.created","response":{"id":"resp_9","model":"gpt-x","created_at":1700000000}}',
			'',
			'event: response.output_item.added',
			'data: {"type":"response.output_item.added","item":{"type":"message"}}',
			'',
			'event: response.output_text.delta',
			'data: {"type":"response.output_text.delta","delta":"Hel"}',
			'',
			'event: response.output_text.delta',
			'data: {"type":"response.output_text.delta","delta":"lo"}',
			'',
			'event: response.completed',
			'data: {"type":"response.completed","response":{"id":"resp_9","model":"gpt-x","status":"completed","usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}}',
			'',
			'data: [DONE]',
			'',
		].join('\n');

		const converted = responsesSseToChatSse(sseSource(upstream), { model: 'gpt-x' });
		const text = await readAll(converted.stream);
		const usage = await converted.usagePromise;

		assert.ok(text.endsWith('data: [DONE]\n\n'), 'chat clients need the DONE sentinel');
		const frames = dataPayloads(text);
		const chunks = frames.filter((frame) => frame.object === 'chat.completion.chunk');
		assert.ok(chunks.length >= 3, `expected chat chunks, got ${chunks.length}`);

		const first = chunks[0]?.choices?.[0] as Record<string, unknown>;
		assert.equal(first?.delta && (first.delta as Record<string, unknown>).role, 'assistant');

		const deltas = chunks
			.map((chunk) => (chunk.choices?.[0] as Record<string, unknown>)?.delta as Record<string, unknown>)
			.map((delta) => delta?.content)
			.filter((value): value is string => typeof value === 'string');
		assert.deepEqual(deltas, ['', 'Hel', 'lo']);

		const last = chunks.at(-2)?.choices?.[0] as Record<string, unknown>;
		assert.equal(last?.finish_reason, 'stop');
		assert.deepEqual(chunks.at(-1)?.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });

		assert.equal(usage.input_tokens, 3);
		assert.equal(usage.output_tokens, 2);
		assert.equal(usage.total_tokens, 5);
	});

	it('maps a function call onto tool_calls deltas', async () => {
		const upstream = [
			'event: response.output_item.added',
			'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"resp_1_fc_0","call_id":"call_1","name":"lookup"}}',
			'',
			'event: response.function_call_arguments.delta',
			'data: {"type":"response.function_call_arguments.delta","item_id":"resp_1_fc_0","delta":"{\\"q\\""}',
			'',
			'event: response.function_call_arguments.delta',
			'data: {"type":"response.function_call_arguments.delta","item_id":"resp_1_fc_0","delta":":\\"a\\"}"}',
			'',
			'event: response.completed',
			'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","call_id":"call_1","name":"lookup","arguments":"{}"}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}',
			'',
			'data: [DONE]',
			'',
		].join('\n');

		const converted = responsesSseToChatSse(sseSource(upstream));
		const text = await readAll(converted.stream);
		await converted.usagePromise;

		const frames = dataPayloads(text);
		const toolCalls = frames.flatMap((frame) => {
			const choice = frame.choices?.[0] as Record<string, unknown> | undefined;
			const delta = choice?.delta as Record<string, unknown> | undefined;
			return Array.isArray(delta?.tool_calls) ? (delta.tool_calls as Array<Record<string, unknown>>) : [];
		});
		assert.equal(toolCalls[0]?.id, 'call_1');
		assert.equal(toolCalls[0]?.function && (toolCalls[0].function as Record<string, unknown>).name, 'lookup');
		const args = toolCalls
			.map((call) => ((call.function as Record<string, unknown> | undefined)?.arguments as string) ?? '')
			.join('');
		assert.equal(args, '{"q":"a"}');
	});
});

describe('chat SSE → responses SSE', () => {
	it('emits a Responses event sequence and settles usage', async () => {
		const upstream = [
			'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"gpt-x","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}',
			'',
			'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"gpt-x","choices":[{"index":0,"delta":{"content":"Hi"}}]}',
			'',
			'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"gpt-x","choices":[{"index":0,"delta":{"content":" there"}}]}',
			'',
			'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"gpt-x","choices":[{"index":0,"delta":{},"finish_reason":"stop","usage":{"prompt_tokens":6,"completion_tokens":2,"total_tokens":8}}]}',
			'',
			'data: [DONE]',
			'',
		].join('\n');

		const converted = chatSseToResponsesSse(sseSource(upstream), { model: 'gpt-x' });
		const text = await readAll(converted.stream);
		const usage = await converted.usagePromise;

		const events = text
			.split(/\r?\n\r?\n/)
			.map((frame) => {
				const line = frame.split(/\r?\n/).find((row) => row.startsWith('event:'));
				return line ? line.slice(6).trim() : null;
			})
			.filter((value): value is string => value != null);

		assert.equal(events[0], 'response.created');
		assert.equal(events[1], 'response.in_progress');
		assert.ok(events.includes('response.output_item.added'));
		assert.ok(events.includes('response.output_text.delta'));
		assert.equal(events[events.length - 1], 'response.completed');
		assert.ok(!text.includes('data: [DONE]'), 'Responses clients do not use the chat sentinel');

		const payloads = dataPayloads(text);
		const deltas = payloads
			.filter((payload) => payload.type === 'response.output_text.delta')
			.map((payload) => payload.delta);
		assert.deepEqual(deltas, ['Hi', ' there']);

		const completed = payloads.find((payload) => payload.type === 'response.completed') as Record<string, unknown>;
		const response = completed?.response as Record<string, unknown>;
		assert.equal(response?.status, 'completed');
		assert.deepEqual(response?.usage, { input_tokens: 6, output_tokens: 2, total_tokens: 8 });

		const output = response?.output as Array<Record<string, unknown>>;
		assert.equal(output?.[0]?.type, 'message');
		const content = output?.[0]?.content as Array<Record<string, unknown>>;
		assert.equal(content?.[0]?.text, 'Hi there');

		assert.equal(usage.input_tokens, 6);
		assert.equal(usage.output_tokens, 2);
	});
});
