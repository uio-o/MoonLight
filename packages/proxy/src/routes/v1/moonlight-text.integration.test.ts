import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createProxyApp } from '../../app';
import { readSseFrames } from '../../services/openai-text-sse-conversion';

const databaseUrl = process.env.MOONLIGHT_TEST_DATABASE_URL;
const paths = { chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages' };
type Operation = keyof typeof paths;
type Call = { path: string; body: Record<string, unknown>; credential: string | undefined };
type Reply = (res: ServerResponse, call: Call) => void;

const chatUsage = { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18, prompt_tokens_details: { cached_tokens: 3 } };
const responsesUsage = { input_tokens: 13, output_tokens: 5, total_tokens: 18, input_tokens_details: { cached_tokens: 3 } };
const args = '{"city":"Paris"}';
const parameters = { type: 'object', properties: { city: { type: 'string' } } };
const chatTool = { id: 'call_weather', type: 'function', function: { name: 'weather', arguments: args } };
const responseTool = { type: 'function_call', id: 'fc_weather', call_id: 'call_weather', name: 'weather', arguments: args };
const messageTool = { type: 'tool_use', id: 'call_weather', name: 'weather', input: { city: 'Paris' } };
const chatCompletion = {
	id: 'chat_1', object: 'chat.completion', created: 123, model: 'upstream',
	choices: [{ index: 0, message: { role: 'assistant', content: 'Weather', tool_calls: [chatTool] }, finish_reason: 'tool_calls' }], usage: chatUsage,
};
const responseCompletion = {
	id: 'resp_1', object: 'response', created_at: 123, model: 'upstream', status: 'completed',
	output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Weather' }] }, responseTool], usage: responsesUsage,
};
const nativeMessage = {
	id: 'msg_1', type: 'message', role: 'assistant', model: 'upstream', content: [{ type: 'text', text: 'Weather' }],
	stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 13, output_tokens: 5 },
};

function json(res: ServerResponse, body: unknown, status = 200): void {
	res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function data(payload: unknown): string { return `data: ${JSON.stringify(payload)}\n\n`; }
function event(type: string, fields: Record<string, unknown> = {}): string { return `event: ${type}\n${data({ type, ...fields })}`; }
function sse(res: ServerResponse, frames: string[]): void {
	res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(frames.join(''));
}

function chatChunk(delta: object, finish_reason: string | null = null): string {
	return data({ id: 'chat_1', object: 'chat.completion.chunk', created: 123, model: 'upstream', choices: [{ index: 0, delta, finish_reason }] });
}

const chatFrames = [chatChunk({ role: 'assistant' }), chatChunk({ content: 'Weather' }),
	chatChunk({ tool_calls: [{ index: 0, ...chatTool, function: { name: 'weather', arguments: args.slice(0, 7) } }] }),
	chatChunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(7) } }] }), chatChunk({}, 'tool_calls'),
	data({ id: 'chat_1', object: 'chat.completion.chunk', choices: [], usage: chatUsage }), 'data: [DONE]\n\n'];
const responsesFrames = [event('response.created', { response: { id: 'resp_1' } }),
	event('response.output_text.delta', { delta: 'Weather' }), event('response.output_item.added', { item: { ...responseTool, arguments: '' } }),
	event('response.function_call_arguments.delta', { item_id: 'fc_weather', delta: args.slice(0, 7) }),
	event('response.function_call_arguments.delta', { item_id: 'fc_weather', delta: args.slice(7) }),
	event('response.completed', { response: responseCompletion })].map((frame, index) => frame.replace(/}\n\n$/, `,"sequence_number":${index}}\n\n`));
const messagesFrames = [event('message_start', { message: { ...nativeMessage, content: [], stop_reason: null } }),
	event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Weather' } }),
	event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }), event('message_stop')];
const messagesToolUsage = { input_tokens: 10, cache_read_input_tokens: 3, output_tokens: 5 };
const messagesToolCompletion = {
	id: 'msg_1', type: 'message', role: 'assistant', model: 'upstream',
	content: [{ type: 'text', text: 'Weather' }, messageTool],
	stop_reason: 'tool_use', stop_sequence: null, usage: messagesToolUsage,
};
const messagesToolFrames = [
	event('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'upstream', content: [], stop_reason: null, usage: { ...messagesToolUsage, output_tokens: 0 } } }),
	event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
	event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Weather' } }),
	event('content_block_stop', { index: 0 }),
	event('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'call_weather', name: 'weather', input: {} } }),
	event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: args.slice(0, 7) } }),
	event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: args.slice(7) } }),
	event('content_block_stop', { index: 1 }),
	event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }),
	event('message_stop'),
];

const requests = {
	chat: { messages: [{ role: 'user', content: 'Paris?' }], tools: [{ type: 'function', function: { name: 'weather', parameters } }] },
	responses: { input: 'Paris?', tools: [{ type: 'function', name: 'weather', parameters }] },
	messages: { max_tokens: 100, messages: [{ role: 'user', content: 'Paris?' }], tools: [{ name: 'weather', input_schema: parameters }] },
};

const timeArgs = '{"zone":"CET"}';
const timeParameters = { type: 'object', properties: { zone: { type: 'string' } } };
const chatTimeTool = { id: 'call_time', type: 'function', function: { name: 'time', arguments: timeArgs } };
const responseTimeTool = { type: 'function_call', id: 'fc_time', call_id: 'call_time', name: 'time', arguments: timeArgs };
const messageTimeTool = { type: 'tool_use', id: 'call_time', name: 'time', input: { zone: 'CET' } };
const parallelRequests = {
	chat: {
		messages: [{ role: 'user', content: 'Paris and time?' }],
		tools: [
			{ type: 'function', function: { name: 'weather', parameters } },
			{ type: 'function', function: { name: 'time', parameters: timeParameters } },
		],
	},
	responses: {
		input: 'Paris and time?',
		tools: [
			{ type: 'function', name: 'weather', parameters },
			{ type: 'function', name: 'time', parameters: timeParameters },
		],
	},
	messages: {
		max_tokens: 100,
		messages: [{ role: 'user', content: 'Paris and time?' }],
		tools: [
			{ name: 'weather', input_schema: parameters },
			{ name: 'time', input_schema: timeParameters },
		],
	},
};
const chatParallelCompletion = {
	id: 'chat_2', object: 'chat.completion', created: 123, model: 'upstream',
	choices: [{ index: 0, message: { role: 'assistant', content: 'Checking', tool_calls: [chatTool, chatTimeTool] }, finish_reason: 'tool_calls' }],
	usage: chatUsage,
};
const responsesParallelCompletion = {
	id: 'resp_2', object: 'response', created_at: 123, model: 'upstream', status: 'completed',
	output: [
		{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking' }] },
		responseTool,
		responseTimeTool,
	],
	usage: responsesUsage,
};
const messagesParallelCompletion = {
	id: 'msg_2', type: 'message', role: 'assistant', model: 'upstream',
	content: [{ type: 'text', text: 'Checking' }, messageTool, messageTimeTool],
	stop_reason: 'tool_use', stop_sequence: null, usage: messagesToolUsage,
};
const chatParallelFrames = [
	chatChunk({ role: 'assistant' }),
	chatChunk({ content: 'Checking' }),
	chatChunk({ tool_calls: [{ index: 0, id: 'call_weather', type: 'function', function: { name: 'weather', arguments: args.slice(0, 7) } }] }),
	chatChunk({ tool_calls: [{ index: 1, id: 'call_time', type: 'function', function: { name: 'time', arguments: timeArgs.slice(0, 5) } }] }),
	chatChunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(7) } }] }),
	chatChunk({ tool_calls: [{ index: 1, function: { arguments: timeArgs.slice(5) } }] }),
	chatChunk({}, 'tool_calls'),
	data({ id: 'chat_2', object: 'chat.completion.chunk', choices: [], usage: chatUsage }),
	'data: [DONE]\n\n',
];
const responsesParallelFrames = [
	event('response.created', { response: { id: 'resp_2' } }),
	event('response.output_text.delta', { delta: 'Checking' }),
	event('response.output_item.added', { item: { ...responseTool, arguments: '' } }),
	event('response.output_item.added', { item: { ...responseTimeTool, arguments: '' } }),
	event('response.function_call_arguments.delta', { item_id: 'fc_weather', delta: args.slice(0, 7) }),
	event('response.function_call_arguments.delta', { item_id: 'fc_time', delta: timeArgs.slice(0, 5) }),
	event('response.function_call_arguments.delta', { item_id: 'fc_weather', delta: args.slice(7) }),
	event('response.function_call_arguments.delta', { item_id: 'fc_time', delta: timeArgs.slice(5) }),
	event('response.completed', { response: responsesParallelCompletion }),
].map((frame, index) => frame.replace(/}\n\n$/, `,"sequence_number":${index}}\n\n`));
const messagesParallelFrames = [
	event('message_start', { message: { id: 'msg_2', type: 'message', role: 'assistant', model: 'upstream', content: [], stop_reason: null, usage: { ...messagesToolUsage, output_tokens: 0 } } }),
	event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
	event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Checking' } }),
	event('content_block_stop', { index: 0 }),
	event('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'call_weather', name: 'weather', input: {} } }),
	event('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'call_time', name: 'time', input: {} } }),
	event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: args.slice(0, 7) } }),
	event('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: timeArgs.slice(0, 5) } }),
	event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: args.slice(7) } }),
	event('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: timeArgs.slice(5) } }),
	event('content_block_stop', { index: 1 }),
	event('content_block_stop', { index: 2 }),
	event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }),
	event('message_stop'),
];

async function payloads(response: Response) {
	assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
	const values = [];
	for await (const frame of readSseFrames(response.body!)) if (frame.data !== '[DONE]') values.push(JSON.parse(frame.data));
	return values;
}

test('MoonLight real proxy app with isolated PostgreSQL and HTTP upstreams', { skip: !databaseUrl }, async (t) => {
	const storage = await createPostgresStorageContext(databaseUrl!);
	const { client } = storage;
	assert.equal(client.driver, 'postgres');
	const sql = client.raw;
	const calls: Call[] = [];
	const replies = new Map<string, Reply>();
	const server = createServer(async (req, res) => {
		try {
			let body = '';
			for await (const chunk of req) body += chunk;
			const call = { path: req.url!, body: JSON.parse(body), credential: req.headers.authorization ?? req.headers['x-api-key'] as string | undefined };
			calls.push(call);
			const reply = replies.get(call.path);
			if (!reply) return json(res, { error: 'Unexpected upstream path' }, 500);
			reply(res, call);
		} catch {
			res.destroy();
		}
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const bound = server.address();
	assert.ok(bound && typeof bound === 'object');
	const base = `http://127.0.0.1:${bound.port}`;
	const app = createProxyApp(async () => storage);
	const prefix = `test-${crypto.randomUUID()}`;
	const user = `${prefix}-user`;
	const model = `${prefix}:model`;
	const modelId = `${prefix}-model-id`;
	const group = `${prefix}-group`;
	const keyId = `${prefix}-key`;
	const headers = { Authorization: `Bearer ${keyId}`, 'Content-Type': 'application/json' };
	let nextResource = 0;
	let lastLogId: string | null;
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		try {
			await sql`DELETE FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${group}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${modelId}`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id LIKE ${`${prefix}-%`}`;
		} finally {
			await sql.end();
		}
	});
	await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max) VALUES (${user}, ${`${prefix}@example.test`}, 100)`;
	const [policy] = await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${group}, ${group}) RETURNING prefer_request_protocol, allow_protocol_conversion`;
	assert.deepEqual({ ...policy }, { prefer_request_protocol: true, allow_protocol_conversion: true });
	const falseGroup = `${prefix}-false-group`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name, allow_protocol_conversion) VALUES (${falseGroup}, ${falseGroup}, false)`;
	const [explicitFalse] = await sql`SELECT prefer_request_protocol, allow_protocol_conversion FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${falseGroup}`;
	assert.deepEqual({ ...explicitFalse }, { prefer_request_protocol: true, allow_protocol_conversion: false });
	await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${falseGroup}`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${modelId}, ${model})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group})`;
	await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled, moonlight_group_id) VALUES (${keyId}, ${keyId}, ${user}, true, ${group})`;

	async function resource(operations: Operation[], priority: number) {
		const id = `${prefix}-${++nextResource}`;
		const endpoints = JSON.stringify({ openai: { base: `${base}/${nextResource}/v1` }, anthropic: { base: `${base}/${nextResource}` } });
		await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key, endpoints) VALUES (${id}, ${id}, 'mock-key', ${endpoints})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind, base_url) VALUES (${id}, ${id}, ${id}, 'custom', ${base})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref) VALUES (${id}, ${id}, ${id}, ${id}, ${id})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id, priority) VALUES (${group}, ${id}, ${priority})`;
		const resourcePath = `/${nextResource}`;
		for (const operation of operations) {
			const protocol = operation === 'messages' ? 'anthropic' : 'openai';
			const capabilities = JSON.stringify({ upstream_operation: operation });
			const upstreamModel = `${id}-${operation}`;
			await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings (id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, capabilities) VALUES (${upstreamModel}, ${id}, ${modelId}, ${upstreamModel}, ${protocol}, ${capabilities}::text::jsonb)`;
		}
		return { path: (operation: Operation) => `${resourcePath}${paths[operation]}`, model: (operation: Operation) => `${id}-${operation}` };
	}
	async function reset(prefer = true, allow = true) {
		await sql`DELETE FROM octafuse_gateway.moonlight_gateway_group_resources WHERE gateway_group_id = ${group}`;
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET prefer_request_protocol = ${prefer}, allow_protocol_conversion = ${allow} WHERE id = ${group}`;
		calls.length = 0;
		replies.clear();
	}
	async function send(operation: Operation, fields: object = {}) {
		const pending: Promise<unknown>[] = [];
		const response = await app.request(paths[operation], {
			method: 'POST', headers, body: JSON.stringify({ model, ...requests[operation], ...fields }),
		}, { STREAM_FIRST_CHUNK_TIMEOUT_MS: '150', STREAM_IDLE_TIMEOUT_MS: '300' }, {
			waitUntil: (promise: Promise<unknown>) => pending.push(promise), passThroughOnException() {}, props: {},
		});
		lastLogId = response.headers.get('x-octafuse-request-id');
		return { response, accounted: () => Promise.all(pending) };
	}
	async function loggedUsage() {
		const rows = await sql`SELECT input_tokens, output_tokens, cache_read_tokens, status FROM octafuse_gateway.api_key_request_logs WHERE id = ${lastLogId}`;
		assert.equal(rows.length, 1);
		return { ...rows[0] };
	}
	const native = {
		chat: { completion: chatCompletion, frames: chatFrames, extra: { logprobs: true } },
		responses: { completion: responseCompletion, frames: responsesFrames, extra: { store: true } },
		messages: { completion: nativeMessage, frames: messagesFrames, extra: { thinking: { type: 'enabled', budget_tokens: 64 } } },
	};
	for (const operation of Object.keys(paths) as Operation[]) {
		await t.test(`${operation}: direct JSON and SSE preserve native data on the same multi-endpoint resource`, async () => {
			await reset(false, true);
			const both = await resource(['responses', 'messages', 'chat'], 10);
			const { completion, frames, extra } = native[operation];
			replies.set(both.path(operation), (res, call) => call.body.stream ? sse(res, frames) : json(res, completion));
			const ordinary = await send(operation, extra);
			assert.equal(ordinary.response.status, 200);
			assert.deepEqual(await ordinary.response.json(), completion);
			await ordinary.accounted();
			const streamed = await send(operation, { ...extra, stream: true });
			assert.equal(streamed.response.status, 200);
			assert.equal(await streamed.response.text(), frames.join(''));
			await streamed.accounted();
			assert.deepEqual(calls.map((call) => call.path), [both.path(operation), both.path(operation)]);
			assert.equal(calls[0].credential, operation === 'messages' ? 'mock-key' : 'Bearer mock-key');
			assert.deepEqual(calls[0].body, { model: both.model(operation), ...requests[operation], ...extra });
		});
	}

	for (const [ingress, upstream] of [
		['chat', 'responses'], ['responses', 'chat'], ['messages', 'chat'],
		['chat', 'messages'], ['responses', 'messages'], ['messages', 'responses'],
	] as const) {
		await t.test(`${ingress} → ${upstream}: JSON, SSE, tools and persisted usage`, async () => {
			await reset();
			const target = await resource([upstream], 1);
			const upstreamNative = upstream === 'messages'
				? { completion: messagesToolCompletion, frames: messagesToolFrames }
				: native[upstream];
			replies.set(target.path(upstream), (res, call) => call.body.stream ? sse(res, upstreamNative.frames) : json(res, upstreamNative.completion));
			const ordinary = await send(ingress);
			assert.equal(ordinary.response.status, 200);
			const answer = await ordinary.response.json();
			if (ingress === 'chat') assert.deepEqual(answer.choices[0].message.tool_calls, [chatTool]);
			if (ingress === 'responses') assert.equal(answer.output.find((item: { type: string }) => item.type === 'function_call').call_id, 'call_weather');
			if (ingress === 'messages') assert.deepEqual(answer.content, [{ type: 'text', text: 'Weather' }, messageTool]);
			await ordinary.accounted();
			assert.deepEqual(await loggedUsage(), { input_tokens: 13, output_tokens: 5, cache_read_tokens: 3, status: 'success' });
			const streamed = await send(ingress, { stream: true, ...(ingress === 'chat' ? { stream_options: { include_usage: true } } : {}) });
			assert.equal(streamed.response.status, 200);
			const events = await payloads(streamed.response);
			if (ingress === 'chat') {
				assert.equal(events.at(-1).usage.prompt_tokens, 13);
				assert.equal(events.flatMap((entry) => entry.choices[0]?.delta.tool_calls ?? []).map((call) => call.function.arguments).join(''), args);
			} else if (ingress === 'responses') {
				assert.equal(events.at(-1).type, 'response.completed');
				assert.equal(events.at(-1).response.usage.input_tokens, 13);
				assert.equal(events.filter((entry) => entry.type === 'response.function_call_arguments.delta').map((entry) => entry.delta).join(''), args);
			} else {
				assert.equal(events[0].type, 'message_start');
				assert.equal(events.at(-1).type, 'message_stop');
				assert.equal(events.at(-2).usage.output_tokens, 5);
				assert.equal(events.filter((entry) => entry.delta?.type === 'input_json_delta').map((entry) => entry.delta.partial_json).join(''), args);
			}
			await streamed.accounted();
			assert.deepEqual(await loggedUsage(), { input_tokens: 13, output_tokens: 5, cache_read_tokens: 3, status: 'success' });
			assert.deepEqual(calls.map((call) => call.path), [target.path(upstream), target.path(upstream)]);
			assert.equal(calls[0].body.model, target.model(upstream));
			assert.equal('messages' in calls[0].body, upstream === 'chat' || upstream === 'messages');
			assert.equal('input' in calls[0].body, upstream === 'responses');
			assert.equal(calls[0].credential, upstream === 'messages' ? 'mock-key' : 'Bearer mock-key');
			if (upstream === 'chat') assert.deepEqual(calls[1].body.stream_options, { include_usage: true });
		});
	}

	await t.test('A27: all six conversions preserve parallel tool calls, split SSE arguments and next-round tool results', async () => {
		const parallelUpstream = {
			chat: { completion: chatParallelCompletion, frames: chatParallelFrames },
			responses: { completion: responsesParallelCompletion, frames: responsesParallelFrames },
			messages: { completion: messagesParallelCompletion, frames: messagesParallelFrames },
		};
		const nextRound = {
			chat: { ...chatCompletion, choices: [{ message: { role: 'assistant', content: 'It is sunny at CET.' }, finish_reason: 'stop' }] },
			responses: { ...responseCompletion, output: [{ type: 'message', content: [{ type: 'output_text', text: 'It is sunny at CET.' }] }] },
			messages: { ...nativeMessage, content: [{ type: 'text', text: 'It is sunny at CET.' }] },
		};
		const expectedTools = [['call_weather', 'weather', { city: 'Paris' }], ['call_time', 'time', { zone: 'CET' }]] as const;
		for (const [ingress, upstream] of [
			['chat', 'responses'], ['responses', 'chat'], ['messages', 'chat'],
			['chat', 'messages'], ['responses', 'messages'], ['messages', 'responses'],
		] as const) {
			await reset();
			const target = await resource([upstream], 1);
			const fixture = parallelUpstream[upstream];
			replies.set(target.path(upstream), (res) => json(res, fixture.completion));
			const ordinary = await send(ingress, parallelRequests[ingress]);
			assert.equal(ordinary.response.status, 200);
			const answer = await ordinary.response.json();
			if (ingress === 'chat') {
				assert.deepEqual(
					answer.choices[0].message.tool_calls.map((call: { id: string; function: { name: string; arguments: string } }) =>
						[call.id, call.function.name, JSON.parse(call.function.arguments)]),
					expectedTools
				);
			} else if (ingress === 'responses') {
				assert.deepEqual(
					answer.output.filter((item: { type: string }) => item.type === 'function_call')
						.map((item: { call_id: string; name: string; arguments: string }) => [item.call_id, item.name, JSON.parse(item.arguments)]),
					expectedTools
				);
			} else {
				assert.deepEqual(
					answer.content.filter((block: { type: string }) => block.type === 'tool_use')
						.map((block: { id: string; name: string; input: unknown }) => [block.id, block.name, block.input]),
					expectedTools
				);
			}
			await ordinary.accounted();

			replies.set(target.path(upstream), (res) => sse(res, fixture.frames));
			const streamed = await send(ingress, {
				...parallelRequests[ingress],
				stream: true,
				...(ingress === 'chat' ? { stream_options: { include_usage: true } } : {}),
			});
			assert.equal(streamed.response.status, 200);
			const events = await payloads(streamed.response);
			if (ingress === 'chat') {
				const byIndex = new Map<number, { id: string; name: string; arguments: string }>();
				for (const event of events) {
					for (const call of event.choices?.[0]?.delta?.tool_calls ?? []) {
						const entry = byIndex.get(call.index) ?? { id: '', name: '', arguments: '' };
						if (call.id) entry.id = call.id;
						if (call.function?.name) entry.name = call.function.name;
						if (call.function?.arguments) entry.arguments += call.function.arguments;
						byIndex.set(call.index, entry);
					}
				}
				assert.deepEqual(
					[...byIndex.values()].map((entry) => [entry.id, entry.name, JSON.parse(entry.arguments)]),
					expectedTools
				);
				assert.equal(events.at(-1).usage.prompt_tokens, 13);
			} else if (ingress === 'responses') {
				const argsByItem = new Map<string, string>();
				for (const event of events) {
					if (event.type === 'response.function_call_arguments.delta') {
						argsByItem.set(event.item_id, (argsByItem.get(event.item_id) ?? '') + event.delta);
					}
				}
				assert.deepEqual([...argsByItem.values()].map((raw) => JSON.parse(raw)), [{ city: 'Paris' }, { zone: 'CET' }]);
				const completed = events.at(-1);
				assert.equal(completed.type, 'response.completed');
				assert.deepEqual(
					completed.response.output.filter((item: { type: string }) => item.type === 'function_call')
						.map((item: { call_id: string; name: string; arguments: string }) => [item.call_id, item.name, JSON.parse(item.arguments)]),
					expectedTools
				);
			} else {
				const blocks = new Map<number, { id: string; name: string; arguments: string }>();
				for (const event of events) {
					if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
						blocks.set(event.index, { id: event.content_block.id, name: event.content_block.name, arguments: '' });
					}
					if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta') {
						const block = blocks.get(event.index);
						assert.ok(block);
						block.arguments += event.delta.partial_json;
					}
				}
				assert.deepEqual(
					[...blocks.values()].map((block) => [block.id, block.name, JSON.parse(block.arguments)]),
					expectedTools
				);
				assert.equal(events.at(-1).type, 'message_stop');
				assert.equal(events.at(-2).delta.stop_reason, 'tool_use');
			}
			await streamed.accounted();

			const nextFields = ingress === 'chat'
				? {
						...parallelRequests.chat,
						messages: [
							...parallelRequests.chat.messages,
							{ role: 'assistant', content: 'Checking', tool_calls: [chatTool, chatTimeTool] },
							{ role: 'tool', tool_call_id: 'call_weather', content: 'sunny' },
							{ role: 'tool', tool_call_id: 'call_time', content: 'CET' },
						],
					}
				: ingress === 'responses'
					? {
							...parallelRequests.responses,
							input: [
								{ role: 'user', content: 'Paris and time?' },
								responseTool,
								responseTimeTool,
								{ type: 'function_call_output', call_id: 'call_weather', output: 'sunny' },
								{ type: 'function_call_output', call_id: 'call_time', output: 'CET' },
							],
						}
					: {
							...parallelRequests.messages,
							messages: [
								...parallelRequests.messages.messages,
								{ role: 'assistant', content: [{ type: 'text', text: 'Checking' }, messageTool, messageTimeTool] },
								{
									role: 'user',
									content: [
										{ type: 'tool_result', tool_use_id: 'call_weather', content: 'sunny' },
										{ type: 'tool_result', tool_use_id: 'call_time', content: 'CET' },
									],
								},
							],
						};
			replies.set(target.path(upstream), (res) => json(res, nextRound[upstream]));
			const second = await send(ingress, nextFields);
			assert.equal(second.response.status, 200);
			assert.match(await second.response.text(), /It is sunny at CET\./);
			await second.accounted();
			assert.equal(calls.length, 3);
			assert.deepEqual(calls.map((call) => call.path), [target.path(upstream), target.path(upstream), target.path(upstream)]);
			const wire = calls[2]!.body;
			if (upstream === 'chat') {
				const history = wire.messages as Array<Record<string, unknown>>;
				const assistant = history.find((message) => Array.isArray(message.tool_calls))!;
				assert.deepEqual((assistant.tool_calls as Array<{ id: string }>).map((call) => call.id), ['call_weather', 'call_time']);
				assert.deepEqual(
					history.filter((message) => message.role === 'tool').map((message) => [message.tool_call_id, message.content]),
					[['call_weather', 'sunny'], ['call_time', 'CET']]
				);
			} else if (upstream === 'responses') {
				const input = wire.input as Array<Record<string, unknown>>;
				assert.deepEqual(
					input.filter((item) => item.type === 'function_call').map((item) => item.call_id),
					['call_weather', 'call_time']
				);
				assert.deepEqual(
					input.filter((item) => item.type === 'function_call_output').map((item) => [item.call_id, item.output]),
					[['call_weather', 'sunny'], ['call_time', 'CET']]
				);
			} else {
				const history = wire.messages as Array<Record<string, unknown>>;
				const assistant = history.at(-2)!;
				const user = history.at(-1)!;
				assert.deepEqual(
					(assistant.content as Array<{ type: string; id?: string }>).filter((block) => block.type === 'tool_use').map((block) => block.id),
					['call_weather', 'call_time']
				);
				assert.deepEqual(
					(user.content as Array<{ tool_use_id: string; content: string }>).map((block) => [block.tool_use_id, block.content]),
					[['call_weather', 'sunny'], ['call_time', 'CET']]
				);
			}
		}
	});

	await t.test('protocol preference, conversion toggle and retryable HTTP failure', async () => {
		for (const [prefer, allow, situation] of [[true, true, 'direct'], [false, true, 'conversion'], [true, false, 'blocked'], [false, false, 'blocked'], [true, true, 'failover']] as const) {
			await reset(prefer, allow);
			const converter = await resource(['responses'], 100);
			replies.set(converter.path('responses'), (res) => json(res, responseCompletion));
			const direct = situation === 'blocked' ? null : await resource(['chat'], 1);
			if (direct) replies.set(direct.path('chat'), (res) => situation === 'failover' ? json(res, { error: { message: 'Temporarily unavailable' } }, 503) : json(res, chatCompletion));
			const result = await send('chat');
			assert.equal(result.response.status, situation === 'blocked' ? 404 : 200);
			await result.response.json();
			await result.accounted();
			const expected = situation === 'blocked' ? [] : situation === 'conversion' ? [converter.path('responses')]
				: situation === 'failover' ? [direct!.path('chat'), converter.path('responses')] : [direct!.path('chat')];
			assert.deepEqual(calls.map((call) => call.path), expected);
		}
	});

	await t.test('tool results retain their call IDs on the second request in all three conversions', async () => {
		for (const [ingress, upstream, fields] of [
			['chat', 'responses', { messages: [...requests.chat.messages, { role: 'assistant', content: null, tool_calls: [chatTool] }, { role: 'tool', tool_call_id: 'call_weather', content: 'sunny' }] }],
			['responses', 'chat', { input: [{ role: 'user', content: 'Paris?' }, responseTool, { type: 'function_call_output', call_id: 'call_weather', output: 'sunny' }] }],
			['messages', 'chat', { messages: [...requests.messages.messages, { role: 'assistant', content: [messageTool] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_weather', content: 'sunny' }] }] }],
			['chat', 'messages', { messages: [...requests.chat.messages, { role: 'assistant', content: null, tool_calls: [chatTool] }, { role: 'tool', tool_call_id: 'call_weather', content: 'sunny' }] }],
			['responses', 'messages', { input: [{ role: 'user', content: 'Paris?' }, responseTool, { type: 'function_call_output', call_id: 'call_weather', output: 'sunny' }] }],
			['messages', 'responses', { messages: [...requests.messages.messages, { role: 'assistant', content: [messageTool] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_weather', content: 'sunny' }] }] }],
		] as const) {
			await reset();
			const target = await resource([upstream], 1);
			replies.set(target.path(upstream), (res) => json(res, upstream === 'chat'
				? { ...chatCompletion, choices: [{ message: { role: 'assistant', content: 'It is sunny.' }, finish_reason: 'stop' }] }
				: upstream === 'messages'
					? { ...nativeMessage, content: [{ type: 'text', text: 'It is sunny.' }] }
					: { ...responseCompletion, output: [{ type: 'message', content: [{ type: 'output_text', text: 'It is sunny.' }] }] }));
			const result = await send(ingress, fields);
			assert.equal(result.response.status, 200);
			assert.match(await result.response.text(), /It is sunny/);
			await result.accounted();
			assert.equal(calls.length, 1);
			const wireHistory = (calls[0].body.input ?? calls[0].body.messages) as Array<Record<string, unknown>>;
			assert.deepEqual(wireHistory.at(-1), upstream === 'chat'
				? { role: 'tool', tool_call_id: 'call_weather', content: 'sunny' }
				: upstream === 'messages'
					? { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_weather', content: 'sunny' }] }
					: { type: 'function_call_output', call_id: 'call_weather', output: 'sunny' });
		}
	});

	await t.test('stateful and unconvertible requests are rejected before any upstream call', async () => {
		await reset();
		const target = await resource(['messages'], 1);
		replies.set(target.path('messages'), (res) => json(res, messagesToolCompletion));
		const stateful = await send('responses', { previous_response_id: 'resp_previous' });
		assert.equal(stateful.response.status, 400);
		assert.match(await stateful.response.text(), /previous_response_id/);
		const structured = await send('chat', { response_format: { type: 'json_object' } });
		assert.equal(structured.response.status, 400);
		assert.match(await structured.response.text(), /response_format/);
		assert.equal(calls.length, 0);
		await stateful.accounted();
		await structured.accounted();
	});

	await t.test('unconvertible Messages fields use a capable direct route or fail without calling upstream', async () => {
		await reset(false, true);
	await resource(['chat'], 100);
		const direct = await resource(['messages'], 1);
		replies.set(direct.path('messages'), (res) => json(res, nativeMessage));
		const special = { thinking: { type: 'enabled', budget_tokens: 64 } };
		const result = await send('messages', special);
		assert.equal(result.response.status, 200);
		await result.response.json();
		await result.accounted();
		assert.deepEqual(calls.map((call) => call.path), [direct.path('messages')]);
		await reset();
		await resource(['chat'], 1);
		const rejected = await send('messages', special);
		assert.equal(rejected.response.status, 400);
		const error = await rejected.response.json();
		assert.equal(error.type, 'error');
		assert.match(error.error.message, /thinking/);
		assert.equal(calls.length, 0);
	});

	await t.test('ignores initial SSE events before failover and never replays after business content', async () => {
		for (const afterBusinessEvent of [false, true]) {
			await reset();
			const first = await resource(['responses'], 10);
			const backup = await resource(['responses'], 1);
			replies.set(first.path('responses'), (res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream' });
				res.write(`: heartbeat\n\n${responsesFrames[0]}`);
				if (afterBusinessEvent) res.end(responsesFrames[1]);
			});
			replies.set(backup.path('responses'), (res) => sse(res, responsesFrames));
			const result = await send('chat', { stream: true });
			assert.equal(result.response.status, 200);
			const events = await payloads(result.response);
			await result.accounted();
			assert.equal(events.filter((entry) => entry.choices?.[0]?.delta.content === 'Weather').length, 1);
			assert.deepEqual(calls.map((call) => call.path), afterBusinessEvent ? [first.path('responses')] : [first.path('responses'), backup.path('responses')]);
			assert.equal(Boolean(events.at(-1).error), afterBusinessEvent);
			assert.equal((await loggedUsage()).status, afterBusinessEvent ? 'incomplete' : 'success');
		}
	});
});
