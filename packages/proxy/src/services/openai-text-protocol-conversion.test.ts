import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	chatCompletionToResponsesPayload,
	chatRequestToResponses,
	chatUsageToResponsesUsage,
	responsesPayloadToChatCompletion,
	responsesRequestToChat,
	responsesUsageToChatUsage,
} from './openai-text-protocol-conversion';

describe('openai text protocol conversion — request bodies', () => {
	it('maps chat messages, tools and sampling params onto a Responses request', () => {
		const out = chatRequestToResponses({
			model: 'gpt-x',
			messages: [
				{ role: 'system', content: 'be terse' },
				{ role: 'user', content: 'hi' },
				{
					role: 'assistant',
					content: null,
					tool_calls: [
						{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } },
					],
				},
				{ role: 'tool', tool_call_id: 'call_1', content: '42' },
			],
			tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
			tool_choice: 'auto',
			temperature: 0.2,
			max_tokens: 512,
			stream: true,
		});

		assert.equal(out.model, 'gpt-x');
		assert.equal(out.temperature, 0.2);
		assert.equal(out.max_output_tokens, 512);
		assert.equal(out.stream, true);
		assert.ok(!('messages' in out), 'chat-only field must not leak');
		assert.ok(!('max_tokens' in out));

		const input = out.input as Array<Record<string, unknown>>;
		assert.equal(input[0]?.type, 'message');
		assert.equal(input[0]?.role, 'system');
		assert.deepEqual(input[1]?.content, [{ type: 'input_text', text: 'hi' }]);
		assert.equal(input[2]?.type, 'function_call');
		assert.equal(input[2]?.call_id, 'call_1');
		assert.deepEqual(input[3], { type: 'function_call_output', call_id: 'call_1', output: '42' });

		assert.deepEqual(out.tools, [
			{ type: 'function', name: 'lookup', parameters: { type: 'object' } },
		]);
		assert.equal(out.tool_choice, 'auto');
	});

	it('keeps image parts as input_image and carries response_format through', () => {
		const out = chatRequestToResponses({
			model: 'm',
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'text', text: 'what is this' },
						{ type: 'image_url', image_url: { url: 'https://img/x.png' } },
					],
				},
			],
			response_format: {
				type: 'json_schema',
				json_schema: { name: 'answer', schema: { type: 'object' }, strict: true },
			},
		});
		const input = out.input as Array<Record<string, unknown>>;
		assert.deepEqual(input[0]?.content, [
			{ type: 'input_text', text: 'what is this' },
			{ type: 'input_image', image_url: 'https://img/x.png', detail: 'auto' },
		]);
		assert.deepEqual(out.text, {
			format: { type: 'json_schema', name: 'answer', schema: { type: 'object' }, strict: true },
		});
	});

	it('maps Responses input, instructions and output tokens onto a chat request', () => {
		const out = responsesRequestToChat({
			model: 'gpt-x',
			instructions: 'be terse',
			input: [
				{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
				{ type: 'function_call', call_id: 'call_9', name: 'lookup', arguments: '{"q":"b"}' },
				{ type: 'function_call_output', call_id: 'call_9', output: '7' },
			],
			tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
			max_output_tokens: 256,
			temperature: 0.5,
			stream: true,
			store: false,
		});

		assert.ok(!('input' in out));
		assert.ok(!('instructions' in out));
		assert.ok(!('max_output_tokens' in out));
		assert.equal(out.store, false);
		assert.equal(out.max_tokens, 256);
		assert.equal(out.temperature, 0.5);
		assert.equal(out.stream, true);

		const messages = out.messages as Array<Record<string, unknown>>;
		assert.deepEqual(messages[0], { role: 'system', content: 'be terse' });
		assert.deepEqual(messages[1], { role: 'user', content: 'hi' });
		assert.deepEqual(messages[2], {
			role: 'assistant',
			content: null,
			tool_calls: [
				{ id: 'call_9', type: 'function', function: { name: 'lookup', arguments: '{"q":"b"}' } },
			],
		});
		assert.deepEqual(messages[3], { role: 'tool', tool_call_id: 'call_9', content: '7' });
		assert.deepEqual(out.tools, [
			{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } },
		]);
	});

	it('accepts a plain string input and keeps it as one user message', () => {
		const out = responsesRequestToChat({ model: 'm', input: 'hello there' });
		assert.deepEqual(out.messages, [{ role: 'user', content: 'hello there' }]);
	});
});

describe('openai text protocol conversion — response bodies', () => {
	it('turns a chat completion into a Responses payload with usage and finish state', () => {
		const out = chatCompletionToResponsesPayload(
			{
				id: 'chatcmpl-1',
				model: 'gpt-x',
				created: 1700000000,
				choices: [
					{
						index: 0,
						message: {
							role: 'assistant',
							content: 'hi',
							tool_calls: [
								{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } },
							],
						},
						finish_reason: 'tool_calls',
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			},
			{ model: 'gpt-x', requestId: 'req_1' }
		);

		assert.equal(out.object, 'response');
		assert.equal(out.status, 'completed');
		assert.equal(out.created_at, 1700000000);
		assert.deepEqual(out.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15 });
		const output = out.output as Array<Record<string, unknown>>;
		assert.equal(output[0]?.type, 'message');
		assert.equal(output[1]?.type, 'function_call');
		assert.equal(output[1]?.call_id, 'call_1');
	});

	it('marks a length-truncated chat completion as incomplete', () => {
		const out = chatCompletionToResponsesPayload({
			choices: [{ index: 0, message: { role: 'assistant', content: 'x' }, finish_reason: 'length' }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
		assert.equal(out.status, 'incomplete');
		assert.deepEqual(out.incomplete_details, { reason: 'max_output_tokens' });
	});

	it('turns a Responses payload into a chat completion', () => {
		const out = responsesPayloadToChatCompletion(
			{
				id: 'resp_1',
				model: 'gpt-x',
				created_at: 1700000001,
				status: 'completed',
				output: [
					{
						type: 'message',
						role: 'assistant',
						status: 'completed',
						content: [{ type: 'output_text', text: 'answer' }],
					},
				],
				usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
			},
			{ model: 'gpt-x' }
		);

		assert.equal(out.object, 'chat.completion');
		assert.equal(out.id, 'resp_1');
		assert.equal(out.created, 1700000001);
		const choices = out.choices as Array<Record<string, unknown>>;
		assert.deepEqual(choices[0]?.message, { role: 'assistant', content: 'answer' });
		assert.equal(choices[0]?.finish_reason, 'stop');
		assert.deepEqual(out.usage, { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 });
	});

	it('reports function calls with finish_reason tool_calls', () => {
		const out = responsesPayloadToChatCompletion({
			status: 'completed',
			output: [
				{ type: 'function_call', call_id: 'call_7', name: 'lookup', arguments: '{"a":1}' },
			],
			usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
		});
		const choices = out.choices as Array<Record<string, unknown>>;
		assert.equal(choices[0]?.finish_reason, 'tool_calls');
		const message = choices[0]?.message as Record<string, unknown>;
		assert.equal(message.content, null);
		assert.deepEqual(message.tool_calls, [
			{ id: 'call_7', type: 'function', function: { name: 'lookup', arguments: '{"a":1}' } },
		]);
	});
});

describe('openai text protocol conversion — usage口径', () => {
	it('maps Responses usage onto the chat口径 the gateway bills with', () => {
		assert.deepEqual(
			responsesUsageToChatUsage({
				input_tokens: 100,
				output_tokens: 40,
				total_tokens: 140,
				input_tokens_details: { cached_tokens: 25 },
				output_tokens_details: { reasoning_tokens: 9 },
			}),
			{
				prompt_tokens: 100,
				completion_tokens: 40,
				total_tokens: 140,
				prompt_tokens_details: { cached_tokens: 25 },
				completion_tokens_details: { reasoning_tokens: 9 },
			}
		);
	});

	it('maps chat usage back onto the Responses shape', () => {
		assert.deepEqual(
			chatUsageToResponsesUsage({
				prompt_tokens: 100,
				completion_tokens: 40,
				total_tokens: 140,
				prompt_tokens_details: { cached_tokens: 25 },
				completion_tokens_details: { reasoning_tokens: 9 },
			}),
			{
				input_tokens: 100,
				output_tokens: 40,
				total_tokens: 140,
				input_tokens_details: { cached_tokens: 25 },
				output_tokens_details: { reasoning_tokens: 9 },
			}
		);
	});

	it('round-trips a zero usage without inventing tokens', () => {
		assert.deepEqual(responsesUsageToChatUsage({}), {
			prompt_tokens: 0,
			completion_tokens: 0,
			total_tokens: 0,
		});
	});
});
