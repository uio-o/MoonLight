import assert from 'node:assert/strict';
import { createAdaptorServer } from '@hono/node-server';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { getClientAbortPolicy } from '@octafuse/core/lib/client-abort-policy';
import { resetUserModelCircuitStateForTests } from '../../services/user-model-circuit-breaker';
import { recordUsage } from '../../services/usage-tracker';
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

test('A11/A12/A13 MoonLight real proxy app with isolated PostgreSQL and HTTP upstreams', { skip: !databaseUrl }, async (t) => {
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
			await sql`DELETE FROM octafuse_gateway.user_audit_logs WHERE user_id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id LIKE ${`${prefix}-%`}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_resources WHERE supplier_account_id LIKE ${`${prefix}-%`}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_supplier_accounts WHERE id LIKE ${`${prefix}-%`}`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id LIKE ${`${prefix}-%`}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id LIKE ${prefix + '%model-id'}`;
		} finally {
			await sql.end();
		}
	});
	await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max) VALUES (${user}, ${`${prefix}@example.test`}, 500)`;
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

	const profile = (amount: number) => JSON.stringify({ tiers: [{ upto: null, input_price: 0, output_price: amount * 200_000 }] });
	await sql`UPDATE octafuse_gateway.moonlight_gateway_models SET pricing_profile = ${profile(1)} WHERE id = ${modelId}`;
	await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET billing_multiplier = 0.8 WHERE id = ${group}`;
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
		await price(id, 0.30);
		return { id, path: (operation: Operation) => `${resourcePath}${paths[operation]}`, model: (operation: Operation) => `${id}-${operation}` };
	}
	async function price(id: string, multiplier: number, upstream: string | null = profile(1)) {
		await sql`UPDATE octafuse_gateway.moonlight_resources SET cost_multiplier = ${multiplier} WHERE id = ${id}`;
		await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET upstream_pricing_profile = ${upstream} WHERE resource_id = ${id}`;
	}
	async function reset(prefer = true, allow = true, billingMode: 'model_price' | 'upstream_cost' = 'model_price') {
		await sql`DELETE FROM octafuse_gateway.moonlight_gateway_group_resources WHERE gateway_group_id = ${group}`;
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET enabled = true, model_routing_enabled = false, selection_strategy = 'weighted', prefer_request_protocol = ${prefer}, allow_protocol_conversion = ${allow}, break_even_enabled = false, billing_mode = ${billingMode} WHERE id = ${group}`;
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group}) ON CONFLICT DO NOTHING`;
		await sql`UPDATE octafuse_gateway.api_keys SET status = 'active', moonlight_enabled = true, moonlight_group_id = ${group}, moonlight_model_access_mode = 'all', moonlight_model_ids = '[]'::jsonb WHERE id = ${keyId}`;
		await sql`UPDATE octafuse_gateway.users SET charged_cost_factors = NULL WHERE id = ${user}`;
		calls.length = 0;
		replies.clear();
	}
	async function send(operation: Operation, fields: object = {}, signal?: AbortSignal, credential = keyId) {
		const pending: Promise<unknown>[] = [];
		const response = await app.request(paths[operation], {
			method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + credential }, signal, body: JSON.stringify({ model, ...requests[operation], ...fields }),
		}, { STREAM_FIRST_CHUNK_TIMEOUT_MS: '150', STREAM_IDLE_TIMEOUT_MS: '300' }, {
			waitUntil: (promise: Promise<unknown>) => pending.push(promise), passThroughOnException() {}, props: {},
		});
		lastLogId = response.headers.get('x-octafuse-request-id');
		return { response, accounted: () => Promise.all(pending) };
	}
	async function settlement(requestId = lastLogId) {
		const rows = await sql`SELECT l.status, l.metered_cost, l.standard_cost, l.charged_cost, l.charged_wallet_cost,
			l.upstream_attempt_count, l.route_trace, s.* FROM octafuse_gateway.api_key_request_logs l
			JOIN octafuse_gateway.moonlight_settlements s ON s.request_id = l.id WHERE l.id = ${requestId}`;
		assert.equal(rows.length, 1);
		const row = rows[0];
		assert.equal(row.user_charge, row.charged_cost);
		assert.equal(Number(row.cash_income), 0);
		assert.equal(row.currency, 'USD');
		assert.equal(row.calculation_snapshot.attempts.length, row.upstream_attempt_count);
		assert.equal(row.calculation_snapshot.fromWallet, Number(row.charged_wallet_cost));
		assert.equal(row.calculation_snapshot.knownCost, Number(row.metered_cost));
		return row;
	}
	async function loggedUsage() {
		const row = await settlement();
		if (row.status === 'success') {
			assert.equal(Number(row.user_charge), 0.8);
			assert.equal(Number(row.upstream_cost), 0.3);
		}
		const rows = await sql`SELECT input_tokens, output_tokens, cache_read_tokens, status FROM octafuse_gateway.api_key_request_logs WHERE id = ${lastLogId}`;
		assert.equal(rows.length, 1);
		return { ...rows[0] };
	}
	async function listed(query = '', credential = keyId) {
		const result = await app.request('/v1/models' + query, { headers: { Authorization: 'Bearer ' + credential } });
		assert.equal(result.status, 200);
		const { data } = await result.json();
		return data.map((entry: { id: string }) => entry.id);
	}

	await t.test('A12/A19: standalone name, group filtering, empty route and key restrictions match dispatch', async () => {
		await reset();
		const before = await balance();
		try {
		const target = await resource(['chat', 'responses'], 10);
		assert.deepEqual(await listed(), [model]);
		assert.deepEqual(await listed('?route_groups=' + group), [model]);
		assert.deepEqual(await listed('?route_groups=other'), []);
		assert.deepEqual(await listed('?kind=image'), []);
		const legacy = prefix + '-legacy';
		await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id) VALUES (${legacy}, ${legacy}, ${user})`;
		assert.ok(!(await listed('', legacy)).includes(model));
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'allowlist' WHERE id = ${keyId}`;
		assert.deepEqual(await listed(), []);
		for (const alias of [model, modelId, model + ':other']) {
			const denied = await send('messages', { model: alias });
			assert.equal(denied.response.status, alias.endsWith(':other') ? 404 : 403);
			await denied.accounted();
		}
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_ids = ${JSON.stringify([modelId])}::text::jsonb WHERE id = ${keyId}`;
		assert.deepEqual(await listed(), [model]);
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'denylist' WHERE id = ${keyId}`;
		assert.deepEqual(await listed(), []);
		assert.equal((await send('responses')).response.status, 403);
		const audio = await app.request('/v1/audio/speech', { method: 'POST', headers, body: JSON.stringify({ model }) });
		assert.equal(audio.status, 403);
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_ids = '[]' WHERE id = ${keyId}`;
		assert.deepEqual(await listed(), [model]);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET enabled = false WHERE id = ${group}`;
		assert.deepEqual(await listed(), []);
		assert.equal((await send('chat')).response.status, 403);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET enabled = true, break_even_enabled = true WHERE id = ${group}`;
		assert.deepEqual(await listed(), [model]);
		await price(target.id, 1, null);
		assert.deepEqual(await listed(), []);
		await price(target.id, 0.3);
		await sql`UPDATE octafuse_gateway.moonlight_supplier_accounts SET status = 'disabled' WHERE id = ${target.id}`;
		assert.deepEqual(await listed(), []);
		await sql`DELETE FROM octafuse_gateway.moonlight_resources WHERE id = ${target.id}`;
		assert.deepEqual(await listed(), []);
		assert.equal((await send('chat')).response.status, 404);
		assert.equal(calls.length, 0);
		assert.deepEqual(await balance(), before);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET break_even_enabled = false WHERE id = ${group}`;
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'all' WHERE id = ${keyId}`;
		const replacement = await resource(['chat'], 10);
		assert.deepEqual(await listed(), [model]);
		replies.set(replacement.path('chat'), res => json(res, chatCompletion));
		const allowed = await send('chat');
		assert.equal(allowed.response.status, 200);
		await allowed.accounted();
		assert.deepEqual(calls.map(call => call.path), [replacement.path('chat')]);

			const otherModelId = prefix + '-other-model-id';
			const otherModel = prefix + ':other-model';
			await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${otherModelId}, ${otherModel})`;
			await sql`INSERT INTO octafuse_gateway.moonlight_group_models (gateway_group_id, gateway_model_id) VALUES (${group}, ${otherModelId})`;
			await sql`INSERT INTO octafuse_gateway.moonlight_group_model_resources (gateway_group_id, gateway_model_id, resource_id, priority, position, weight)
				VALUES (${group}, ${otherModelId}, ${replacement.id}, 10, 0, 1)`;
			const otherMappingId = replacement.id + '-other-chat';
			await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
				(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, capabilities)
				VALUES (${otherMappingId}, ${replacement.id}, ${otherModelId}, ${otherMappingId}, 'openai', '{"upstream_operation":"chat"}'::jsonb)`;
			assert.ok((await listed()).includes(otherModel));
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'all', moonlight_model_ids = '[]'::jsonb WHERE id = ${keyId}`;
			assert.deepEqual((await listed()).sort(), [model, otherModel].sort());
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'allowlist', moonlight_model_ids = ${JSON.stringify([modelId])}::jsonb WHERE id = ${keyId}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_resource_model_mappings WHERE resource_id = ${replacement.id} AND gateway_model_id = ${modelId}`;
			// Keep another routable group model while the sole allowlist target loses its group route entirely.
			await sql`DELETE FROM octafuse_gateway.moonlight_group_model_resources WHERE gateway_group_id = ${group} AND gateway_model_id = ${modelId}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_group_models WHERE gateway_group_id = ${group} AND gateway_model_id = ${modelId}`;
			assert.deepEqual(await listed(), []);
			assert.deepEqual(await listed('?route_groups=' + group), []);
			assert.deepEqual(await listed('', keyId), []);
			const beforeDenied = await balance();
			calls.length = 0;
			for (const operation of Object.keys(paths) as Operation[]) {
				for (const alias of [model, modelId, model + ':suffix', otherModel, otherModelId, otherModel + ':suffix']) {
					const denied = await send(operation, { model: alias });
					const expectedStatus = alias === otherModel || alias === otherModelId ? 403 : 404;
					assert.equal(denied.response.status, expectedStatus);
					await denied.response.text();
					await denied.accounted();
					const requestId = denied.response.headers.get('x-octafuse-request-id');
					if (expectedStatus === 403) assert.ok(requestId, 'expected a request log for policy rejection: ' + alias);
					if (requestId) {
						const [log] = await sql`SELECT status, charged_cost, error_message FROM octafuse_gateway.api_key_request_logs WHERE id = ${requestId}`;
						assert.ok(log);
						assert.equal(Number(log.charged_cost), 0);
						if (expectedStatus === 403) assert.match(log.error_message, /gateway.scope_denied/);
						else assert.match(log.error_message, /model/i);
						const settlements = await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${requestId}`;
						assert.equal(settlements.length, 0);
					}
				}
			}
			assert.equal(calls.length, 0);
			assert.deepEqual(await balance(), beforeDenied);
			await sql`DELETE FROM octafuse_gateway.moonlight_group_model_resources WHERE gateway_group_id = ${group} AND gateway_model_id = ${otherModelId}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_group_models WHERE gateway_group_id = ${group} AND gateway_model_id = ${otherModelId}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_resource_model_mappings WHERE id = ${otherMappingId}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${otherModelId}`;
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'all', moonlight_model_ids = '[]'::jsonb WHERE id = ${keyId}`;
		} finally {
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'all', moonlight_model_ids = '[]'::jsonb WHERE id = ${keyId}`;
			await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET enabled = true, break_even_enabled = false WHERE id = ${group}`;
			await reset();
		}
	});

	await t.test('A11: adding D changes lists and real candidates only within each key policy', async () => {
		await reset();
		const target = await resource(['chat'], 10);
		const models = [
			{ id: modelId, name: model },
			{ id: prefix + '-model-b-id', name: prefix + ':model-b' },
			{ id: prefix + '-model-c-id', name: prefix + ':model-c' },
			{ id: prefix + '-model-d-id', name: prefix + ':model-d' },
		];
		const keys = {
			all: { id: prefix + '-policy-all', mode: 'all', ids: [] as string[] },
			deny: { id: prefix + '-policy-deny', mode: 'denylist', ids: [models[1]!.id] },
			allow: { id: prefix + '-policy-allow', mode: 'allowlist', ids: [models[0]!.id] },
		};
		const mapModel = async (entry: { id: string; name: string }) => {
			if (entry.id !== modelId) {
				await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${entry.id}, ${entry.name})`;
			}
			await sql`INSERT INTO octafuse_gateway.moonlight_group_models (gateway_group_id, gateway_model_id)
				VALUES (${group}, ${entry.id}) ON CONFLICT (gateway_group_id, gateway_model_id) DO NOTHING`;
			await sql`INSERT INTO octafuse_gateway.moonlight_group_model_resources
				(gateway_group_id, gateway_model_id, resource_id, priority, position, weight)
				VALUES (${group}, ${entry.id}, ${target.id}, 10, 0, 1)`;
			if (entry.id === modelId) return;
			const mappingId = target.id + '-' + entry.id;
			await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings
				(id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, capabilities)
				VALUES (${mappingId}, ${target.id}, ${entry.id}, ${mappingId}, 'openai', '{"upstream_operation":"chat"}'::jsonb)`;
		};
		try {
			await mapModel(models[0]!);
			await mapModel(models[1]!);
			await mapModel(models[2]!);
			for (const policy of Object.values(keys)) {
				await sql`INSERT INTO octafuse_gateway.api_keys
					(id, key, user_id, moonlight_enabled, moonlight_group_id, moonlight_model_access_mode, moonlight_model_ids)
					VALUES (${policy.id}, ${policy.id}, ${user}, true, ${group}, ${policy.mode}, ${JSON.stringify(policy.ids)}::jsonb)`;
			}
			const names = models.slice(0, 3).map(entry => entry.name).sort();
			assert.deepEqual((await listed('', keys.all.id)).sort(), names);
			assert.deepEqual((await listed('', keys.deny.id)).sort(), [models[0]!.name, models[2]!.name].sort());
			assert.deepEqual((await listed('', keys.allow.id)).sort(), [models[0]!.name]);

			replies.set(target.path('chat'), res => json(res, chatCompletion));
			const routeName = (entry: { id: string }) => entry.id === modelId ? target.model('chat') : target.id + '-' + entry.id;
			async function call(credential: string, name: string, allowed: boolean) {
				const beforeCalls = calls.length;
				const beforeBalance = await balance();
				const result = await send('chat', { model: name }, undefined, credential);
				assert.equal(result.response.status, allowed ? 200 : 403);
				await result.response.text();
				await result.accounted();
				assert.equal(calls.length - beforeCalls, allowed ? 1 : 0);
				const requestId = result.response.headers.get('x-octafuse-request-id');
				assert.ok(requestId);
				if (!allowed) {
					assert.deepEqual(await balance(), beforeBalance);
					const [log] = await sql`SELECT charged_cost, error_message FROM octafuse_gateway.api_key_request_logs WHERE id = ${requestId}`;
					assert.ok(log);
					assert.equal(Number(log.charged_cost), 0);
					assert.match(log.error_message, /gateway.scope_denied/);
					const settlements = await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${requestId}`;
					assert.equal(settlements.length, 0);
				} else {
					const entry = models.find(item => item.name === name);
					assert.ok(entry);
					assert.equal(calls.at(-1)?.body.model, routeName(entry));
				}
			}
			async function assertPolicy(credential: string, entries: Array<{ id: string; name: string }>, allowed: Set<string>) {
				for (const entry of entries) await call(credential, entry.name, allowed.has(entry.name));
			}
			await assertPolicy(keys.all.id, models.slice(0, 3), new Set(models.slice(0, 3).map(entry => entry.name)));
			await assertPolicy(keys.deny.id, models.slice(0, 3), new Set([models[0]!.name, models[2]!.name]));
			await assertPolicy(keys.allow.id, models.slice(0, 3), new Set([models[0]!.name]));
			await mapModel(models[3]!);
			const afterD = [...names, models[3]!.name].sort();
			assert.deepEqual((await listed('', keys.all.id)).sort(), afterD);
			assert.deepEqual((await listed('', keys.deny.id)).sort(), [models[0]!.name, models[2]!.name, models[3]!.name].sort());
			assert.deepEqual((await listed('', keys.allow.id)).sort(), [models[0]!.name]);
			await assertPolicy(keys.all.id, models, new Set(models.map(entry => entry.name)));
			await assertPolicy(keys.deny.id, models, new Set([models[0]!.name, models[2]!.name, models[3]!.name]));
			await assertPolicy(keys.allow.id, models, new Set([models[0]!.name]));
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_ids = ${JSON.stringify([models[1]!.id])}::jsonb WHERE id = ${keys.allow.id}`;
			assert.deepEqual((await listed('', keys.all.id)).sort(), afterD);
			assert.deepEqual((await listed('', keys.deny.id)).sort(), [models[0]!.name, models[2]!.name, models[3]!.name].sort());
			assert.deepEqual((await listed('', keys.allow.id)).sort(), [models[1]!.name]);
			await call(keys.allow.id, models[1]!.name, true);
			await call(keys.allow.id, models[0]!.name, false);
			await assertPolicy(keys.all.id, models, new Set(models.map(entry => entry.name)));
			await assertPolicy(keys.deny.id, models, new Set([models[0]!.name, models[2]!.name, models[3]!.name]));
		} finally {
			await sql`DELETE FROM octafuse_gateway.api_keys WHERE id IN (${keys.all.id}, ${keys.deny.id}, ${keys.allow.id})`;
			for (const entry of models) {
				await sql`DELETE FROM octafuse_gateway.moonlight_group_model_resources WHERE gateway_group_id = ${group} AND gateway_model_id = ${entry.id}`;
				await sql`DELETE FROM octafuse_gateway.moonlight_group_models WHERE gateway_group_id = ${group} AND gateway_model_id = ${entry.id}`;
				if (entry.id !== modelId) {
					await sql`DELETE FROM octafuse_gateway.moonlight_resource_model_mappings WHERE gateway_model_id = ${entry.id}`;
					await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${entry.id}`;
				}
			}
		}
	});

	await t.test('A20: one resource remains reusable across groups as mappings are renamed, invalidated and restored', async () => {
		await reset();
		const target = await resource(['chat'], 10);
		const secondGroup = prefix + '-shared-resource-group';
		const secondKey = prefix + '-shared-resource-key';
		const mappingId = target.id + '-chat';
		try {
			await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name, model_routing_enabled) VALUES (${secondGroup}, ${secondGroup}, true)`;
			await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${secondGroup})`;
			await sql`INSERT INTO octafuse_gateway.moonlight_group_models (gateway_group_id, gateway_model_id) VALUES (${secondGroup}, ${modelId})`;
			await sql`INSERT INTO octafuse_gateway.moonlight_group_model_resources (gateway_group_id, gateway_model_id, resource_id, priority, position, weight) VALUES (${secondGroup}, ${modelId}, ${target.id}, 10, 0, 1)`;
			await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled, moonlight_group_id) VALUES (${secondKey}, ${secondKey}, ${user}, true, ${secondGroup})`;
			assert.deepEqual(await listed(), [model]);
			assert.deepEqual(await listed('', secondKey), [model]);
			const [shared] = await sql`SELECT count(DISTINCT resource_id)::int AS count FROM octafuse_gateway.moonlight_effective_group_model_resources WHERE gateway_group_id = ${secondGroup} AND gateway_model_id = ${modelId}`;
			assert.equal(shared.count, 1);
			replies.set(target.path('chat'), res => json(res, chatCompletion));
			await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET upstream_model_name = 'renamed-upstream-model' WHERE id = ${mappingId}`;
			const renamed = await send('chat', {}, undefined, secondKey);
			assert.equal(renamed.response.status, 200);
			await renamed.response.text();
			await renamed.accounted();
			assert.equal(calls.at(-1)?.body.model, 'renamed-upstream-model');
			await sql`DELETE FROM octafuse_gateway.moonlight_resource_model_mappings WHERE id = ${mappingId}`;
			assert.deepEqual(await listed('', secondKey), []);
			const beforeDenied = await balance();
			calls.length = 0;
			const unavailable = await send('chat', {}, undefined, secondKey);
			assert.equal(unavailable.response.status, 404);
			await unavailable.response.text();
			await unavailable.accounted();
			assert.equal(calls.length, 0);
			assert.deepEqual(await balance(), beforeDenied);
			const deniedSettlements = await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${lastLogId}`;
			assert.equal(deniedSettlements.length, 0);
			await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings (id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, capabilities) VALUES (${mappingId}, ${target.id}, ${modelId}, 'restored-upstream-model', 'openai', '{"upstream_operation":"chat"}'::jsonb)`;
			assert.deepEqual(await listed('', secondKey), [model]);
			const restored = await send('chat', {}, undefined, secondKey);
			assert.equal(restored.response.status, 200);
			await restored.response.text();
			await restored.accounted();
			assert.equal(calls.at(-1)?.body.model, 'restored-upstream-model');
		} finally {
			await sql`DELETE FROM octafuse_gateway.api_keys WHERE id = ${secondKey}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${secondGroup}`;
			await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET upstream_model_name = ${target.model('chat')} WHERE id = ${mappingId}`;
		}
	});

	await t.test('A13: sticky history cannot bypass model restriction or revoked group access', async t => {
		await reset();
		t.after(async () => {
			await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group}) ON CONFLICT DO NOTHING`;
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'all', moonlight_model_ids = '[]'::jsonb WHERE id = ${keyId}`;
			await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET selection_strategy = 'weighted' WHERE id = ${group}`;
		});
		const target = await resource(['chat'], 10);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET selection_strategy = 'sticky_priority' WHERE id = ${group}`;
		replies.set(target.path('chat'), res => json(res, chatCompletion));
		const initial = await send('chat');
		assert.equal(initial.response.status, 200);
		await initial.response.text();
		await initial.accounted();
		assert.equal(calls.length, 1);
		const beforeRestricted = await balance();
		calls.length = 0;
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'allowlist', moonlight_model_ids = ${JSON.stringify([prefix + '-not-a-model'])}::jsonb WHERE id = ${keyId}`;
		const restricted = await send('chat');
		assert.equal(restricted.response.status, 403);
		assert.match(JSON.stringify(await restricted.response.json()), /Model not allowed for this key/);
		await restricted.accounted();
		const [restrictedLog] = await sql`SELECT charged_cost, error_message FROM octafuse_gateway.api_key_request_logs WHERE id = ${lastLogId}`;
		assert.equal(Number(restrictedLog.charged_cost), 0);
		assert.match(restrictedLog.error_message, /gateway.scope_denied/);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${lastLogId}`).length, 0);
		assert.equal(calls.length, 0);
		assert.deepEqual(await balance(), beforeRestricted);
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'all', moonlight_model_ids = '[]'::jsonb WHERE id = ${keyId}`;
		const restored = await send('chat');
		assert.equal(restored.response.status, 200);
		await restored.response.text();
		await restored.accounted();
		const beforeRevoke = await balance();
		calls.length = 0;
		await sql`DELETE FROM octafuse_gateway.moonlight_user_group_authorizations WHERE user_id = ${user} AND gateway_group_id = ${group}`;
		const revoked = await send('chat');
		assert.equal(revoked.response.status, 403);
		assert.match(JSON.stringify(await revoked.response.json()), /Model not allowed for this key/);
		await revoked.accounted();
		const [revokedLog] = await sql`SELECT charged_cost, error_message FROM octafuse_gateway.api_key_request_logs WHERE id = ${lastLogId}`;
		assert.equal(Number(revokedLog.charged_cost), 0);
		assert.match(revokedLog.error_message, /gateway.scope_denied/);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${lastLogId}`).length, 0);
		assert.equal(calls.length, 0);
		assert.deepEqual(await balance(), beforeRevoke);
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group})`;
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET selection_strategy = 'weighted' WHERE id = ${group}`;
	});

	await t.test('A13: revoke commit blocks a request that has not reached upstream dispatch', async () => {
		await reset();
		const target = await resource(['chat'], 10);
		replies.set(target.path('chat'), res => json(res, chatCompletion));
		let revokeReady!: () => void;
		let finishRevoke!: () => void;
		const revokeLocked = new Promise<void>(resolve => { revokeReady = resolve; });
		const holdRevoke = new Promise<void>(resolve => { finishRevoke = resolve; });
		const revoking = sql.begin(async tx => {
			await tx`SELECT pg_advisory_xact_lock(hashtextextended(${user}, 734219))`;
			await tx`DELETE FROM octafuse_gateway.moonlight_user_group_authorizations WHERE user_id = ${user} AND gateway_group_id = ${group}`;
			revokeReady();
			await holdRevoke;
			await tx`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = NULL WHERE id = ${keyId}`;
		});
		await revokeLocked;
		calls.length = 0;
		const inFlight = send('chat');
		let earlyResult = false;
		void inFlight.then(() => { earlyResult = true; }, () => { earlyResult = true; });
		let finalGateWaiting = false;
		for (let attempt = 0; attempt < 200 && !finalGateWaiting; attempt++) {
			const [waiting] = await sql`SELECT count(*)::int AS count FROM pg_stat_activity
				WHERE wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock%'`;
			finalGateWaiting = waiting.count > 0;
			if (!finalGateWaiting) await new Promise(resolve => setTimeout(resolve, 10));
		}
		assert.equal(finalGateWaiting, true, 'proxy request reached the final authorization lock');
		assert.equal(earlyResult, false, 'final authorization gate waits for the uncommitted revoke');
		finishRevoke();
		await revoking;
		const denied = await inFlight;
		assert.equal(denied.response.status, 403);
		await denied.response.text();
		await denied.accounted();
		assert.equal(calls.length, 0);
		const [deniedLog] = await sql`SELECT status, charged_cost, error_message FROM octafuse_gateway.api_key_request_logs WHERE id = ${lastLogId}`;
		assert.equal(deniedLog.status, 'error');
		assert.equal(Number(deniedLog.charged_cost), 0);
		assert.match(deniedLog.error_message, /gateway.scope_denied/);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${lastLogId}`).length, 0);
		assert.deepEqual(await listed(), []);
		assert.equal((await send('chat')).response.status, 403);
		assert.equal(calls.length, 0);
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group})`;
		const [detached] = await sql`SELECT moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${keyId}`;
		assert.equal(detached.moonlight_group_id, null);
	});

	await t.test('A13: authorization lock remains held until the first upstream response', async () => {
		await reset();
		const target = await resource(['chat'], 10);
		const upstreamAccepted = Promise.withResolvers<ServerResponse>();
		replies.set(target.path('chat'), res => upstreamAccepted.resolve(res));
		const inFlight = send('chat');
		const upstreamResponse = await upstreamAccepted.promise;
		let releaseRevoke!: () => void;
		const revokeRelease = new Promise<void>(resolve => { releaseRevoke = resolve; });
		const revoking = sql.begin(async tx => {
			await tx`SELECT pg_advisory_xact_lock(hashtextextended(${user}, 734219))`;
			await tx`DELETE FROM octafuse_gateway.moonlight_user_group_authorizations WHERE user_id = ${user} AND gateway_group_id = ${group}`;
			await revokeRelease;
			await tx`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = NULL WHERE id = ${keyId}`;
		});
		let waiting = false;
		for (let attempt = 0; attempt < 200 && !waiting; attempt++) {
			const [row] = await sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%pg_advisory_xact_lock%'`;
			waiting = row.count > 0;
			if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
		}
		assert.equal(waiting, true, 'revoke waits for the dispatch authorization transaction');
		let completed = false;
		void inFlight.then(() => { completed = true; }, () => { completed = true; });
		await new Promise(resolve => setTimeout(resolve, 20));
		assert.equal(completed, false, 'dispatch remains pending while upstream response headers are held');
		json(upstreamResponse, chatCompletion);
		const result = await inFlight;
		assert.equal(result.response.status, 200);
		await result.response.text();
		await result.accounted();
		releaseRevoke();
		await revoking;
		assert.equal(calls.length, 1);
		const denied = await send('chat');
		assert.equal(denied.response.status, 403);
		await denied.response.text();
		await denied.accounted();
		assert.equal(calls.length, 1);
		const requestId = denied.response.headers.get('x-octafuse-request-id');
		assert.ok(requestId);
		const [log] = await sql`SELECT charged_cost, error_message FROM octafuse_gateway.api_key_request_logs WHERE id = ${requestId}`;
		assert.equal(Number(log.charged_cost), 0);
		assert.match(log.error_message, /gateway.scope_denied/);
	});

	await t.test('A13: disabling a gateway group before final dispatch prevents egress', async () => {
		await reset();
		await resource(['chat'], 10);
		let commitDisable!: () => void;
		const holdDisable = new Promise<void>(resolve => { commitDisable = resolve; });
		const disabled = sql.begin(async tx => {
			await tx`UPDATE octafuse_gateway.moonlight_gateway_groups SET enabled = false WHERE id = ${group}`;
			await holdDisable;
		});
		calls.length = 0;
		const pending = send('chat');
		let waiting = false;
		for (let attempt = 0; attempt < 200 && !waiting; attempt++) {
			const [row] = await sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%moonlight_gateway_groups%'`;
			waiting = row.count > 0;
			if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
		}
		assert.equal(waiting, true, 'the final dispatch check waits on the uncommitted group disable');
		let completed = false;
		void pending.then(() => { completed = true; }, () => { completed = true; });
		await new Promise(resolve => setTimeout(resolve, 30));
		assert.equal(completed, false, 'final dispatch check waits for group disable to commit');
		commitDisable();
		await disabled;
		const denied = await pending;
		assert.equal(denied.response.status, 403);
		await denied.response.text();
		await denied.accounted();
		assert.equal(calls.length, 0);
		const requestId = denied.response.headers.get('x-octafuse-request-id');
		assert.ok(requestId);
		const [log] = await sql`SELECT charged_cost, error_message FROM octafuse_gateway.api_key_request_logs WHERE id = ${requestId}`;
		assert.equal(Number(log.charged_cost), 0);
		assert.match(log.error_message, /gateway.scope_denied/);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${requestId}`).length, 0);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET enabled = true WHERE id = ${group}`;
	});

	await t.test('A07/A08: explicit tiers dispatch by resource ID and isolate sticky state by group', async () => {
		await reset();
		const first = await resource(['chat', 'responses'], 10);
		const second = await resource(['chat'], 10);
		const third = await resource(['chat'], 10);
		const alternate = prefix + '-isolation-group';
		const alternateKey = prefix + '-isolation-key';
		// Use one site/account and provider endpoint for the first two credentials.
		await sql`UPDATE octafuse_gateway.moonlight_resources SET supplier_account_id = ${first.id}, credential_ref = ${first.id}
			WHERE id = ${second.id}`;
		for (const [target, credential] of [[first, 'fixture-first'], [second, 'fixture-second']] as const)
			await sql`INSERT INTO octafuse_gateway.moonlight_resource_credentials(resource_id, api_key) VALUES (${target.id}, ${credential})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name, model_routing_enabled) VALUES (${alternate}, ${alternate}, true)`;
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${alternate})`;
		await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled, moonlight_group_id) VALUES (${alternateKey}, ${alternateKey}, ${user}, true, ${alternate})`;
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET model_routing_enabled = true WHERE id = ${group}`;
		try {
			for (const id of [group, alternate]) {
				await sql`INSERT INTO octafuse_gateway.moonlight_group_models (gateway_group_id, gateway_model_id, sticky_enabled, tier_strategies)
					VALUES (${id}, ${modelId}, false, '{"10":"weighted_round_robin"}') ON CONFLICT (gateway_group_id, gateway_model_id)
					DO UPDATE SET sticky_enabled = false, tier_strategies = EXCLUDED.tier_strategies`;
				for (const [position, target] of [first, second, third].entries())
					await sql`INSERT INTO octafuse_gateway.moonlight_group_model_resources (gateway_group_id, gateway_model_id, resource_id, priority, position, weight)
						VALUES (${id}, ${modelId}, ${target.id}, 10, ${position}, 1)`;
			}
			replies.set(first.path('chat'), res => json(res, chatCompletion));
			replies.set(third.path('chat'), res => json(res, chatCompletion));
			async function hit(credential = keyId, expectedAttempts = 1) {
				const before = calls.length;
				const result = await send('chat', {}, undefined, credential);
				assert.equal(result.response.status, 200);
				await result.response.text();
				await result.accounted();
				assert.equal(calls.length - before, expectedAttempts);
				const row = await settlement();
				assert.equal(row.upstream_attempt_count, expectedAttempts);
				return row;
			}
			for (let i = 0; i < 6; i++) await hit();
			assert.deepEqual(calls.map(c => c.credential), ['Bearer fixture-first', 'Bearer fixture-second', 'Bearer mock-key',
				'Bearer fixture-first', 'Bearer fixture-second', 'Bearer mock-key']);
			await sql`UPDATE octafuse_gateway.moonlight_group_models SET tier_strategies = '{"10":"hash_affinity"}' WHERE gateway_group_id = ${group}`;
			const hashed = (await hit()).calculation_snapshot.resourceId;
			for (let i = 0; i < 4; i++) assert.equal((await hit()).calculation_snapshot.resourceId, hashed);
			await sql`UPDATE octafuse_gateway.moonlight_group_models SET sticky_enabled = true, tier_strategies = '{"10":"weight_priority"}' WHERE gateway_group_id IN (${group}, ${alternate})`;
			await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET policy_version = policy_version + 1 WHERE id IN (${group}, ${alternate})`;
			await sql`UPDATE octafuse_gateway.moonlight_group_model_resources SET weight = 3 WHERE gateway_group_id = ${group} AND resource_id = ${second.id}`;
			const weighted = await hit();
			assert.equal(weighted.calculation_snapshot.resourceId, second.id);
			await sql`UPDATE octafuse_gateway.moonlight_group_model_resources SET priority = 1 WHERE gateway_group_id = ${group} AND resource_id = ${second.id}`;
			const sticky = await hit();
			assert.equal(sticky.calculation_snapshot.resourceId, second.id);
			assert.equal(JSON.parse(sticky.route_trace).moonlight.attempts[0].stickyMatch, true);
			calls.length = 0;
			const balanceBeforeRevoke = await balance();
			await sql`DELETE FROM octafuse_gateway.moonlight_user_group_authorizations WHERE user_id = ${user} AND gateway_group_id = ${group}`;
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = NULL WHERE user_id = ${user} AND moonlight_group_id = ${group}`;
			const revokedStickyRequest = await send('chat');
			assert.equal(revokedStickyRequest.response.status, 403);
			await revokedStickyRequest.response.text();
			await revokedStickyRequest.accounted();
			assert.equal(calls.length, 0);
			assert.deepEqual(await balance(), balanceBeforeRevoke);
			const [revokedLog] = await sql`SELECT status, charged_cost, error_message FROM octafuse_gateway.api_key_request_logs WHERE id = ${lastLogId}`;
			assert.equal(revokedLog.status, 'error');
			assert.equal(Number(revokedLog.charged_cost), 0);
			assert.match(revokedLog.error_message, /not allowed/i);
			assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${lastLogId}`).length, 0);
			await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group})`;
			const [detached] = await sql`SELECT moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${keyId}`;
			assert.equal(detached.moonlight_group_id, null);
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = ${group}, moonlight_enabled = TRUE WHERE id = ${keyId}`;
			const isolated = await hit(alternateKey);
			assert.equal(isolated.calculation_snapshot.resourceId, first.id);
			assert.equal(JSON.parse(isolated.route_trace).moonlight.stickyResourceId, null);

			// A09: leave the third key healthy and reachable exclusively via the other group.
			await sql`DELETE FROM octafuse_gateway.moonlight_group_model_resources WHERE gateway_group_id = ${group} AND resource_id = ${third.id}`;
			replies.set(first.path('chat'), (res, call) => call.credential === 'Bearer fixture-second'
				? json(res, { error: { message: 'invalid fixture' } }, 401) : json(res, chatCompletion));
			calls.length = 0;
			const fallback = await hit(keyId, 2);
			assert.deepEqual(calls.map(c => c.credential), ['Bearer fixture-second', 'Bearer fixture-first']);
			assert.equal(fallback.calculation_snapshot.resourceId, first.id);
			assert.equal(Number(fallback.user_charge), 0.8);
			replies.set(first.path('chat'), res => json(res, { error: { message: 'invalid fixture' } }, 401));
			calls.length = 0;
			const exhausted = await send('chat');
			assert.equal(exhausted.response.status, 503);
			await exhausted.response.text();
			await exhausted.accounted();
			assert.deepEqual(calls.map(c => c.credential), ['Bearer fixture-first']);
			const failed = await settlement();
			assert.equal(Number(failed.user_charge), 0);
			assert.equal(failed.upstream_attempt_count, 1);
			assert.ok(failed.calculation_snapshot.skipped.some((skip: { resourceId: string; reason: string }) =>
				skip.resourceId === second.id && skip.reason === 'circuit_open'));
			assert.equal((await hit(alternateKey)).calculation_snapshot.resourceId, third.id);
		} finally {
			await sql`DELETE FROM octafuse_gateway.moonlight_group_model_resources WHERE gateway_group_id = ${group}`;
			await sql`UPDATE octafuse_gateway.moonlight_group_models SET sticky_enabled = NULL, tier_strategies = '{}' WHERE gateway_group_id = ${group}`;
			await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET model_routing_enabled = false, policy_version = policy_version + 1 WHERE id = ${group}`;
			await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group}) ON CONFLICT DO NOTHING`;
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_enabled = TRUE, moonlight_group_id = ${group}, moonlight_model_access_mode = 'all', moonlight_model_ids = '[]'::jsonb WHERE id = ${keyId}`;
		}
	});

	const native = {
		chat: { completion: chatCompletion, frames: chatFrames, extra: { logprobs: true } },
		responses: { completion: responseCompletion, frames: responsesFrames, extra: { store: true } },
		messages: { completion: nativeMessage, frames: messagesFrames, extra: { thinking: { type: 'enabled', budget_tokens: 64 } } },
	};
	for (const operation of Object.keys(paths) as Operation[]) {
		await t.test(`${operation}: direct JSON and SSE preserve native data on the same multi-endpoint resource`, async () => {
			for (const [prefer, allow] of [[false, true], [true, true], [false, false], [true, false]]) {
				await reset(prefer, allow);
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
			}
		});
	}

	await t.test('A29/A30: Responses preference, model overrides, sticky recovery and inheritance', async () => {
		await reset();
		const a = await resource(['chat'], 30);
		const b = await resource(['responses'], 20);
		const c = await resource(['messages'], 10);
		replies.set(a.path('chat'), res => json(res, chatCompletion));
		replies.set(b.path('responses'), res => json(res, responseCompletion));
		replies.set(c.path('messages'), res => json(res, messagesToolCompletion));
		async function checkTargets(expected: string[], paths: string[]) {
			calls.length = 0;
			const result = await send('responses');
			assert.equal(result.response.status, 200);
			await result.response.text();
			await result.accounted();
			assert.deepEqual(calls.map(call => call.path), paths);
			const row = await settlement();
			assert.equal(row.upstream_attempt_count, paths.length);
			const trace = JSON.parse(row.route_trace).moonlight;
			assert.deepEqual(trace.attempts.map((item: { resourceId: string }) => item.resourceId), expected);
			return trace;
		}
		for (const prefer of [true, false]) {
			for (const allow of [true, false]) {
				await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET prefer_request_protocol = ${prefer}, allow_protocol_conversion = ${allow} WHERE id = ${group}`;
				const order = !allow ? [b.id] : prefer ? [b.id, a.id, c.id] : [a.id, b.id, c.id];
				await checkTargets(order, [allow && !prefer ? a.path('chat') : b.path('responses')]);
			}
		}
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET prefer_request_protocol = true, allow_protocol_conversion = true, policy_version = policy_version + 1 WHERE id = ${group}`;
		await sql`UPDATE octafuse_gateway.moonlight_group_models SET sticky_enabled = true WHERE gateway_group_id = ${group} AND gateway_model_id = ${modelId}`;
		try {
			replies.set(b.path('responses'), res => json(res, { error: { message: 'unavailable' } }, 503));
			await checkTargets([b.id, a.id, c.id], [b.path('responses'), a.path('chat')]);
			replies.set(b.path('responses'), res => json(res, responseCompletion));
			await sql`UPDATE octafuse_gateway.moonlight_group_models SET prefer_request_protocol = false WHERE gateway_group_id = ${group} AND gateway_model_id = ${modelId}`;
			const override = await checkTargets([a.id, b.id, c.id], [a.path('chat')]);
			assert.equal(override.stickyResourceId, a.id);
			assert.equal(override.policySource.preferRequestProtocol, 'model');
			await sql`UPDATE octafuse_gateway.moonlight_group_models SET prefer_request_protocol = NULL WHERE gateway_group_id = ${group} AND gateway_model_id = ${modelId}`;
			const inherited = await checkTargets([b.id, a.id, c.id], [b.path('responses')]);
			assert.equal(inherited.stickyResourceId, a.id);
			assert.equal(inherited.policySource.preferRequestProtocol, 'group');
		} finally {
			await sql`UPDATE octafuse_gateway.moonlight_group_models SET sticky_enabled = NULL, prefer_request_protocol = NULL WHERE gateway_group_id = ${group}`;
		}
	});

	await t.test('A26: Messages selects one endpoint per resource and logs actual failover', async () => {
		for (const operations of [['chat'], ['responses'], ['chat', 'responses']] as Operation[][]) {
			await reset();
			const target = await resource(operations, 10);
			for (const op of operations) replies.set(target.path(op), res => json(res, native[op].completion));
			const direct = operations.length === 2 ? await resource(['messages'], 1) : null;
			if (direct) replies.set(direct.path('messages'), res => json(res, { error: { message: 'unavailable' } }, 503));
			const result = await send('messages');
			assert.equal(result.response.status, 200);
			assert.equal((await result.response.json()).type, 'message');
			await result.accounted();
			assert.deepEqual(calls.map(call => call.path), [...(direct ? [direct.path('messages')] : []), target.path(operations[0])]);
			assert.equal((await settlement()).upstream_attempt_count, calls.length);
		}
	});

	for (const [ingress, upstream] of [
		['chat', 'chat'], ['responses', 'responses'], ['messages', 'messages'],
		['chat', 'responses'], ['responses', 'chat'], ['messages', 'chat'],
		['chat', 'messages'], ['responses', 'messages'], ['messages', 'responses'],
	] as const) {
		await t.test(`A15: ${ingress} → ${upstream}: JSON, SSE, tools and persisted usage`, async () => {
			await reset();
			const target = await resource([upstream], 1);
			const upstreamNative = upstream === 'messages'
				? { completion: messagesToolCompletion, frames: messagesToolFrames }
				: native[upstream];
			replies.set(target.path(upstream), (res, call) => call.body.stream ? sse(res, upstreamNative.frames) : json(res, upstreamNative.completion));
			const ordinary = await send(ingress);
			assert.equal(ordinary.response.status, 200);
			const answer = await ordinary.response.json();
			const usage = answer.usage;
			if (ingress === 'messages') {
				assert.deepEqual([usage.input_tokens, usage.cache_read_input_tokens, usage.output_tokens], [10, 3, 5]);
			} else {
				assert.deepEqual([usage.prompt_tokens ?? usage.input_tokens, usage.completion_tokens ?? usage.output_tokens,
					(usage.prompt_tokens_details ?? usage.input_tokens_details).cached_tokens], [13, 5, 3]);
			}
			if (ingress === 'chat') assert.deepEqual(answer.choices[0].message.tool_calls, [chatTool]);
			if (ingress === 'responses') assert.equal(answer.output.find((item: { type: string }) => item.type === 'function_call').call_id, 'call_weather');
			if (ingress === 'messages') assert.deepEqual(answer.content, [{ type: 'text', text: 'Weather' }, messageTool]);
			await ordinary.accounted();
			assert.deepEqual(await loggedUsage(), { input_tokens: 13, output_tokens: 5, cache_read_tokens: 3, status: 'success' });
			const streamed = await send(ingress, { stream: true, ...(ingress === 'chat' ? { stream_options: { include_usage: true } } : {}) });
			assert.equal(streamed.response.status, 200);
			const events = await payloads(streamed.response);
			if (ingress === 'chat') {
				assert.equal(events[0].choices[0].delta.role, 'assistant');
				assert.equal(events.at(-1).usage.prompt_tokens, 13);
				assert.equal(events.at(-1).usage.completion_tokens, 5);
				assert.equal(events.at(-1).usage.prompt_tokens_details.cached_tokens, 3);
				assert.equal(events.flatMap((entry) => entry.choices[0]?.delta.tool_calls ?? []).map((call) => call.function.arguments).join(''), args);
			} else if (ingress === 'responses') {
				assert.equal(events[0].type, 'response.created');
				assert.equal(events.at(-1).type, 'response.completed');
				assert.equal(events.at(-1).response.usage.input_tokens, 13);
				assert.equal(events.at(-1).response.usage.output_tokens, 5);
				assert.equal(events.at(-1).response.usage.input_tokens_details.cached_tokens, 3);
				assert.equal(events.filter((entry) => entry.type === 'response.function_call_arguments.delta').map((entry) => entry.delta).join(''), args);
			} else {
				assert.equal(events[0].type, 'message_start');
				assert.equal(events.at(-2).usage.input_tokens ?? events[0].message.usage.input_tokens, 10);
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
			const retry = await resource([upstream], 10);
			replies.set(retry.path(upstream), res => json(res, { error: 'busy' }, 503));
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
			check(await settlement(), 0.3, 0.8, 2);
			if (ingress === 'chat') assert.equal(answer.choices[0].finish_reason, 'tool_calls');
			if (ingress === 'messages') assert.equal(answer.stop_reason, 'tool_use');
			if (ingress === 'responses') assert.equal(answer.status, 'completed');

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
			check(await settlement(), 0.3, 0.8, 2);
			assert.deepEqual(await loggedUsage(), { input_tokens: 13, output_tokens: 5, cache_read_tokens: 3, status: 'success' });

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
			check(await settlement(), 0.3, 0.8, 2);
			assert.deepEqual(calls.map((call) => call.path), Array(3).fill([retry.path(upstream), target.path(upstream)]).flat());
			const wire = calls[5]!.body;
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

	await t.test('A28: HTTP client continues immediately after JSON and SSE completion', async (context) => {
		await reset();
		const target = await resource(['responses'], 1);
		const ids = [prefix + '-http', prefix + '-http-stream'];
		replies.set(target.path('responses'), (res, call) => call.body.stream
			? sse(res, responsesFrames.map(frame => frame.replaceAll('resp_1', ids[1])))
			: json(res, { ...responseCompletion, id: ids[0] }));
		const gateway = createAdaptorServer({ fetch: app.fetch });
		gateway.listen(0, '127.0.0.1');
		await once(gateway, 'listening');
		context.after(() => { gateway.close(); });
		const address = gateway.address();
		assert.ok(address && typeof address === 'object');
		const request = (fields: object) => fetch('http://127.0.0.1:' + address.port + paths.responses, {
			method: 'POST', headers, body: JSON.stringify({ model, ...requests.responses, store: true, ...fields }),
		});
		const first = await (await request({})).json();
		assert.equal(first.id, ids[0]);
		const continued = await request({ previous_response_id: first.id, stream: true });
		assert.equal(continued.status, 200);
		const second = (await payloads(continued)).at(-1).response;
		assert.equal(second.id, ids[1]);
		const last = await request({ previous_response_id: second.id });
		assert.equal(last.status, 200);
		await last.json();
		const missing = await request({ previous_response_id: prefix + '-unknown' });
		assert.equal(missing.status, 400);
		assert.match((await missing.json()).error.message, /previous_response_id/);
		assert.deepEqual(calls.map(call => call.body.previous_response_id), [undefined, ...ids]);
	});

	// Change only this process's cached policy, leaving parallel database suites isolated.
	let policyTime = Date.now();
	async function setPolicy(before_first_event: 'drain' | 'cancel', drain_timeout_ms = 1000) {
		const systemConfig = { getConfig: async () => JSON.stringify({ before_first_event, drain_timeout_ms }) };
		policyTime += 60_000;
		const current = await getClientAbortPolicy({ systemConfig } as Parameters<typeof getClientAbortPolicy>[0], policyTime);
		assert.equal(current.before_first_event, before_first_event);
	}

	for (const ingress of ['chat', 'responses', 'messages'] as const) {
		for (const policy of ['drain', 'cancel'] as const) {
			await t.test('A28: ' + ingress + ' cancellation with ' + policy, async context => {
				await setPolicy(policy);
				context.after(() => setPolicy('drain', 90_000));
				for (const stage of ['headers', 'heartbeat', 'start', 'content']) {
					await reset();
					const first = await resource([ingress], 10);
					await resource([ingress], 1);
					const controller = new AbortController();
					const frames = native[ingress].frames;
					let finish: () => void;
					replies.set(first.path(ingress), res => {
						if (stage === 'headers') {
							controller.abort();
							json(res, { error: 'busy' }, 503);
							return;
						}
						res.writeHead(200, { 'content-type': 'text/event-stream' });
						// MoonLight holds protocol initialization until the first business event.
						if (stage === 'heartbeat' || stage === 'start') {
							res.write(stage === 'start' ? frames[0] : ': ping\n\n');
							setTimeout(() => {
								controller.abort();
								res.end(frames.slice(stage === 'start' ? 1 : 0).join(''));
							}, 15);
							return;
						}
						const count = 2;
						res.write(frames.slice(0, count).join(''));
						finish = () => res.end(frames.slice(count).join(''));
					});
					const before = await balance();
					const result = await send(ingress, { stream: true }, controller.signal);
					if (stage === 'content') {
						const reader = result.response.body!.getReader();
						assert.equal((await reader.read()).done, false);
						controller.abort();
						finish!();
						await reader.cancel().catch(() => {});
					} else {
						await result.response.text().catch(() => {});
					}
					await result.accounted();
					const row = await settlement();
					assert.equal(row.status, 'cancelled', stage);
					assert.deepEqual(calls.map(call => call.path), [first.path(ingress)]);
					if (stage === 'headers' || (stage !== 'content' && policy === 'cancel')) {
						assert.deepEqual(await balance(), before);
					} else check(row, 0.3, 0.8);
				}
			});
		}

		await t.test('A28: ' + ingress + ' errors follow the client protocol', async context => {
			context.after(resetUserModelCircuitStateForTests);
			await reset();
			const upstream = ingress === 'messages' ? 'chat' : 'messages';
			const before = await balance();
			async function expectError(status: number, fields: object) {
				const result = await send(ingress, fields);
				const body = await result.response.json();
				await result.accounted();
				assert.equal(result.response.status, status, JSON.stringify(body));
				assert.equal(body.type, ingress === 'messages' ? 'error' : undefined, JSON.stringify(body));
				assert.ok(body.error.type && body.error.message, JSON.stringify(body));
				assert.doesNotMatch(JSON.stringify(body), /mock-key/);
				return body.error;
			}
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'allowlist' WHERE id = ${keyId}`;
			await expectError(403, {});
			await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'all' WHERE id = ${keyId}`;
			await expectError(404, {});
			const target = await resource([upstream], 1);
			const unsupported = {
				chat: { response_format: { type: 'json_object' } },
				responses: { store: true },
				messages: { thinking: { type: 'enabled', budget_tokens: 64 } },
			};
			await expectError(400, unsupported[ingress]);
			assert.equal(calls.length, 0);
			replies.set(target.path(upstream), res => json(res, { error: { message: 'bad mock-key' } }, 400));
			await expectError(400, {});
			await expectError(400, { stream: true });
			assert.deepEqual(calls.map(call => call.path), [target.path(upstream), target.path(upstream)]);
			await reset();
			const direct = await resource([ingress], 1);
			replies.set(direct.path(ingress), res => json(res, { error: 'bad mock-key' }, 503));
			await expectError(503, {});
			await expectError(503, { stream: true });
			assert.deepEqual(calls.map(call => call.path), [direct.path(ingress), direct.path(ingress)]);
			resetUserModelCircuitStateForTests();
			replies.set(direct.path(ingress), res => json(res, { error: 'invalid' }, 400));
			for (let i = 0; i < 3; i++) await expectError(400, {});
			const blocked = await expectError(400, {});
			assert.equal(blocked.code, 'circuit.client_error');
			assert.ok(blocked.retry_after_seconds > 0);
			assert.equal(calls.length, 5);
			assert.deepEqual(await balance(), before);
		});
	}

	await t.test('A28: bind native JSON and SSE history to its original Responses mapping and reject stale targets', async () => {
		await reset();
		const original = await resource(['responses'], 1);
		const firstId = prefix + '-response';
		const secondId = prefix + '-stream';
		replies.set(original.path('responses'), res => json(res, { ...responseCompletion, id: firstId }));
		const initial = await send('responses', { store: true });
		assert.equal((await initial.response.json()).id, firstId);
		await initial.accounted();
		const other = await resource(['responses'], 10);
		replies.set(other.path('responses'), res => json(res, responseCompletion));
		replies.set(original.path('responses'), res => sse(res, responsesFrames.map(frame => frame.replaceAll('resp_1', secondId))));
		const continued = await send('responses', { previous_response_id: firstId, stream: true });
		assert.equal(continued.response.status, 200);
		assert.equal((await payloads(continued.response)).at(-1).response.id, secondId);
		await continued.accounted();
		assert.equal(calls[1].body.previous_response_id, firstId);
		replies.set(original.path('responses'), res => json(res, { error: 'busy' }, 503));
		const failed = await send('responses', { previous_response_id: secondId });
		assert.equal(failed.response.status, 503);
		await failed.accounted();
		assert.deepEqual(calls.map(call => call.path), Array(3).fill(original.path('responses')));
		await sql`UPDATE octafuse_gateway.providers SET api_key = 'rotated' WHERE id = ${original.id}`;
		for (const previous_response_id of [firstId, secondId, 'missing']) {
			const rejected = await send('responses', { previous_response_id });
			assert.equal(rejected.response.status, 400);
			assert.match((await rejected.response.json()).error.message, /previous_response_id/);
			await rejected.accounted();
		}
		assert.equal(calls.length, 3);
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
	async function request(fields: object = {}) {
		const result = await send('chat', fields);
		await result.response.text();
		await result.accounted();
		return settlement(result.response.headers.get('x-octafuse-request-id'));
	}
	async function balance() {
		const [row] = await sql`SELECT budget_spent, wallet_spent FROM octafuse_gateway.users WHERE id = ${user}`;
		return [Number(row.budget_spent), Number(row.wallet_spent)];
	}
	function check(row: Record<string, unknown>, cost: number, charge: number, count = 1) {
		assert.equal(Number(row.upstream_cost), cost);
		assert.equal(Number(row.user_charge), charge);
		assert.equal(row.upstream_attempt_count, count);
	}
	await t.test('A14/A21: primary and backup pricing survives local price changes and key rebinding', async () => {
		await reset();
		const primary = await resource(['chat'], 10);
		const backup = await resource(['chat'], 1);
		await price(backup.id, 0.6);
		replies.set(backup.path('chat'), res => json(res, chatCompletion));
		const first = await requestWithPrimary();
		check(first, 0.3, 0.8);
		async function requestWithPrimary() {
			replies.set(primary.path('chat'), res => json(res, chatCompletion));
			return request();
		}
		async function requestWithBackup() {
			replies.set(primary.path('chat'), res => json(res, { error: 'busy' }, 503));
			return request();
		}
		check(await requestWithBackup(), 0.6, 0.8, 2);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_models SET pricing_profile = ${profile(1.2)} WHERE id = ${modelId}`;
		check(await requestWithPrimary(), 0.3, 0.96);
		check(await requestWithBackup(), 0.6, 0.96, 2);
		assert.equal(calls.length, 6);
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${falseGroup}, ${falseGroup})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${falseGroup})`;
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = ${falseGroup} WHERE id = ${keyId}`;
		const [binding] = await sql`SELECT change_payload FROM octafuse_gateway.user_audit_logs
			WHERE api_key_id = ${keyId} AND event_type = 'moonlight_key_group_changed' ORDER BY created_at DESC LIMIT 1`;
		assert.deepEqual(JSON.parse(binding.change_payload), { previous_group_id: group, group_id: falseGroup });
		const old = await settlement(first.request_id);
		assert.equal(old.gateway_group_id, group);
		assert.equal(old.calculation_snapshot.modelProfile, profile(1));
		assert.equal(old.calculation_snapshot.resourceId, primary.id);
		assert.equal(old.calculation_snapshot.groupName, group);
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = ${group} WHERE id = ${keyId}`;
		await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${falseGroup}`;
		await sql`UPDATE octafuse_gateway.moonlight_gateway_models SET pricing_profile = ${profile(1)} WHERE id = ${modelId}`;
	});

	await t.test('A22/A36: missing price, explicit free, R4 before sticky, discounts and cost floor', async () => {
		await reset();
		const native = await resource(['chat'], 1);
		const converted = await resource(['responses'], 10);
		replies.set(native.path('chat'), res => json(res, chatCompletion));
		replies.set(converted.path('responses'), res => json(res, responseCompletion));
		await price(native.id, 0.95, null);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET break_even_enabled = true,
			selection_strategy = 'sticky_priority' WHERE id = ${group}`;
		const skipped = await request();
		check(skipped, 0.3, 0.8);
		assert.deepEqual(skipped.calculation_snapshot.skipped, [{ resourceId: native.id, reason: 'unknown_upstream_price' }]);
		await price(native.id, 0.95);
		check(await request(), 0.95, 0.95);
		assert.deepEqual(calls.map(c => c.path), [converted.path('responses'), native.path('chat')]);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET prefer_request_protocol = false WHERE id = ${group}`;
		await sql`UPDATE octafuse_gateway.users SET charged_cost_factors = ${JSON.stringify({ [modelId]: 0.5 })} WHERE id = ${user}`;
		const sticky = await request();
		check(sticky, 0.95, 0.95);
		assert.equal(sticky.calculation_snapshot.discounted, 0.4);
		assert.equal(JSON.parse(sticky.route_trace).moonlight.stickyResourceId, native.id);
		await sql`UPDATE octafuse_gateway.users SET charged_cost_factors = NULL WHERE id = ${user}`;
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET break_even_enabled = false WHERE id = ${group}`;
		const loss = await request();
		check(loss, 0.95, 0.8);
		assert.equal(loss.calculation_snapshot.margin, -0.15);
		await price(native.id, 0.95, null);
		assert.equal((await request()).upstream_cost, null);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET billing_mode = 'upstream_cost',
			prefer_request_protocol = true WHERE id = ${group}`;
		check(await request(), 0.3, 0.3);
		await price(native.id, 0.95, profile(0));
		check(await request(), 0, 0);
		assert.equal(calls.at(-1)?.path, native.path('chat'));
		const sent = calls.length;
		await price(native.id, 1, null);
		await price(converted.id, 1, null);
		const unavailable = await send('chat');
		assert.equal(unavailable.response.status, 404);
		await unavailable.accounted();
		assert.equal(calls.length, sent);
		const skippedLogs = await sql`SELECT upstream_attempt_count, route_trace FROM octafuse_gateway.api_key_request_logs
			WHERE api_key_id = ${keyId} AND error_message = 'unknown_upstream_price'`;
		assert.equal(skippedLogs.length, 1);
		assert.equal(skippedLogs[0].upstream_attempt_count, 0);
		assert.equal(JSON.parse(skippedLogs[0].route_trace).moonlight.skipped.length, 2);
	});

	await t.test('A36: sum usage on paid failure and successful failover, no user debit on exhausted routes', async () => {
		await reset(true, true, 'upstream_cost');
		const first = await resource(['chat'], 10);
		const backup = await resource(['chat'], 1);
		await price(backup.id, 0.6);
		replies.set(first.path('chat'), res => json(res, { error: 'busy', usage: chatUsage }, 503));
		replies.set(backup.path('chat'), res => json(res, chatCompletion));
		const before = await balance();
		const row = await request();
		check(row, 0.9, 0.9, 2);
		assert.equal(row.calculation_snapshot.attempts[0].status, 503);
		assert.equal(row.calculation_snapshot.attempts[0].cost, 0.3);
		assert.equal(row.calculation_snapshot.attempts[1].cost, 0.6);
		assert.equal(row.calculation_snapshot.resourceId, backup.id);
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET selection_strategy = 'priority',
			billing_mode = 'model_price', break_even_enabled = true WHERE id = ${group}`;
		check(await request(), 0.9, 0.9, 2);
		replies.set(backup.path('chat'), res => json(res, { error: 'bad request', usage: chatUsage }, 400));
		const failed = await request();
		check(failed, 0.9, 0, 2);
		assert.equal(failed.status, 'error');
		assert.equal(calls.length, 6);
		assert.equal((await balance())[0], Number((before[0] + 1.8).toFixed(6)));
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET break_even_enabled = false WHERE id = ${group}`;
	});
	await t.test('A09/A28: fail over before content, settle partial usage after content and stop on cancellation', async () => {
		await reset();
		const primary = await resource(['chat', 'messages'], 10);
		const backup = await resource(['chat', 'messages'], 1);
		replies.set(primary.path('messages'), res => sse(res, [messagesFrames[0]]));
		replies.set(backup.path('messages'), res => sse(res, messagesFrames));
		const switched = await send('messages', { stream: true });
		assert.equal(await switched.response.text(), messagesFrames.join(''));
		await switched.accounted();
		check(await settlement(), 0.6, 0.8, 2);
		assert.deepEqual(calls.map(call => call.path), [primary.path('messages'), backup.path('messages')]);

		replies.set(primary.path('chat'), res => {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write(chatChunk({ content: 'partial' }) + data({ choices: [], usage: { prompt_tokens: 13, completion_tokens: 2 } }));
			setTimeout(() => res.destroy(), 40);
		});
		const broken = await send('chat', { stream: true });
		await broken.response.text().catch(() => {});
		await broken.accounted();
		const partial = await settlement();
		assert.equal(partial.status, 'incomplete');
		check(partial, 0.12, 0.32);
		assert.equal(calls.length, 3);

		const controller = new AbortController();
		replies.set(primary.path('chat'), res => {
			controller.abort();
			json(res, { error: 'busy' }, 503);
		});
		const before = await balance();
		const cancelled = await send('chat', { stream: true }, controller.signal);
		await cancelled.response.text().catch(() => {});
		await cancelled.accounted();
		assert.equal((await settlement()).status, 'cancelled');
		assert.equal(calls.length, 4);
		assert.deepEqual(await balance(), before);
	});

	await t.test('A09: retry a pre-content SSE 503, then keep a clean EOF without a terminal event incomplete', async () => {
		await reset();
		const first = await resource(['chat'], 10);
		const second = await resource(['chat'], 1);
		replies.set(first.path('chat'), res => sse(res, [data({ usage: chatUsage, error: { status: 503 } })]));
		replies.set(second.path('chat'), res => sse(res, chatFrames));
		const recovered = await request({ stream: true });
		check(recovered, 0.6, 0.8, 2);
		assert.equal(recovered.calculation_snapshot.attempts[0].status, 503);
		replies.set(first.path('chat'), res => sse(res, [chatChunk({ content: 'partial' }), data({ choices: [], usage: chatUsage })]));
		const partial = await request({ stream: true });
		check(partial, 0.3, 0.8);
		assert.equal(partial.status, 'incomplete');
		assert.deepEqual(calls.map(c => c.path), [first.path('chat'), second.path('chat'), first.path('chat')]);
	});

	await t.test('M1: scrub late native stream errors and retain text and usage', async () => {
		for (const operation of ['messages', 'responses'] as const) {
			await reset();
			const primary = await resource([operation], 10);
			const error = { type: 'api_error', message: 'invalid mock-key' };
			const frames = operation === 'messages'
				? [...messagesFrames.slice(0, 2), event('error', { error })]
				: [...responsesFrames.slice(0, 2), event('response.failed', {
					response: { status: 'failed', error, usage: responsesUsage },
				})];
			replies.set(primary.path(operation), res => sse(res, frames.map(frame => frame.replace('mock-key', 'mock\\u002dkey'))));
			const result = await send(operation, { stream: true });
			const body = await result.response.text();
			await result.accounted();
			assert.match(body, /Weather/);
			assert.match(body, operation === 'messages' ? /event: error/ : /event: response.failed/);
			assert.match(body, /invalid \[redacted\]/);
			const row = await settlement();
			assert.doesNotMatch(JSON.stringify(row), /mock-key/);
			assert.equal(row.status, 'incomplete');
			check(row, 0.3, 0.8);
		}
	});

	await t.test('A27: preserve partial upstream usage through a two-step SSE conversion', async () => {
		await reset();
		const primary = await resource(['responses'], 10);
		await resource(['responses'], 1);
		replies.set(primary.path('responses'), res => sse(res, [
			responsesFrames[0], responsesFrames[1], event('response.failed', {
				response: { status: 'failed', error: { message: 'invalid mock-key' }, usage: { input_tokens: 13, output_tokens: 2 } },
			}),
		]));
		const converted = await send('messages', { stream: true });
		const body = await converted.response.text();
		await converted.accounted();
		const partial = await settlement();
		assert.doesNotMatch(body + JSON.stringify(partial), /mock-key/);
		check(partial, 0.12, 0.32);
		assert.equal(partial.status, 'incomplete');
		assert.deepEqual(calls.map(call => call.path), [primary.path('responses')]);
	});

	await t.test('A24: a dispatch waiting for settlement leaves its key available to the settling transaction', async () => {
		await reset();
		const target = await resource(['chat'], 1);
		replies.set(target.path('chat'), res => json(res, chatCompletion));
		let pending!: ReturnType<typeof send>;
		await sql.begin(async tx => {
			const [holder] = await tx`SELECT pg_backend_pid() AS pid FROM octafuse_gateway.users WHERE id = ${user} FOR UPDATE`;
			pending = send('chat');
			let waiting = false;
			for (let poll = 0; poll < 200 && !waiting; poll++) {
				const [row] = await sql`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
					AND ${holder.pid} = ANY(pg_blocking_pids(pid)) AND query ILIKE '%FOR SHARE%') AS waiting`;
				waiting = row.waiting;
				if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
			}
			assert.equal(waiting, true);
			await tx`SELECT 1 FROM octafuse_gateway.api_keys WHERE id = ${keyId} FOR NO KEY UPDATE NOWAIT`;
		});
		const result = await pending;
		assert.equal(result.response.status, 200);
		await result.response.text();
		await result.accounted();
		check(await settlement(), 0.3, 0.8);
	});

	await t.test('L2: concurrent debits, rollback and duplicate accounting events preserve one ledger', async () => {
		await reset();
		const target = await resource(['chat'], 10);
		replies.set(target.path('chat'), res => json(res, chatCompletion));
		await sql`UPDATE octafuse_gateway.users SET budget_max = budget_spent + 1, wallet_granted = 10 WHERE id = ${user}`;
		const [spent] = await balance();
		const rows = await Promise.all([request(), request()]);
		assert.equal(calls.length, 2);
		assert.deepEqual(rows.map(row => row.calculation_snapshot.fromBudget).sort(), [0.2, 0.8]);
		const period = Number((spent + 1).toFixed(6));
		assert.deepEqual(await balance(), [period, 0.6]);
		const requestLogId = crypto.randomUUID();
		const snapshot = rows[0].calculation_snapshot;
		const replay = (groupId: string, logId = requestLogId) => recordUsage(storage.repositories, {
			requestLogId: logId, api_key_id: keyId, user_id: user, user_email: null,
			model_id: modelId, provider_id: target.id, request_protocol: 'openai', upstream_protocol: 'openai',
			usage: snapshot.attempts[0].usage, status: 'success', route_group: group,
			model_pricing_profile: snapshot.modelProfile, route_price_override_json: JSON.stringify({ charged_factor: 0.8 }),
			moonlight: {
				...snapshot, discountMode: 'multiply',
				trace: { ...JSON.parse(rows[0].route_trace).moonlight, groupId },
			},
		});
		await sql`UPDATE octafuse_gateway.users SET wallet_spent = 999999999999.999999 WHERE id = ${user}`;
		await assert.rejects(replay(group), (error: any) => error.cause?.code === '22003' || error.code === '22003');
		assert.equal((await sql`SELECT id FROM octafuse_gateway.api_key_request_logs WHERE id = ${requestLogId}`).length, 0);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${requestLogId}`).length, 0);
		assert.equal((await sql`SELECT id FROM octafuse_gateway.user_audit_logs WHERE request_log_id = ${requestLogId}`).length, 0);
		assert.deepEqual(await balance(), [period, 999999999999.999999]);
		await sql`UPDATE octafuse_gateway.users SET wallet_spent = 0.6 WHERE id = ${user}`;
		await Promise.all([replay(group), replay(group), replay(group)]);
		check(await settlement(requestLogId), 0.3, 0.8);
		assert.deepEqual(await balance(), [period, 1.4]);
		const audits = await sql`SELECT before_user_snapshot, after_user_snapshot FROM octafuse_gateway.user_audit_logs
			WHERE request_log_id = ${requestLogId}`;
		assert.equal(audits.length, 1);
		assert.equal(JSON.parse(audits[0].before_user_snapshot).wallet_spent, 0.6);
		assert.equal(JSON.parse(audits[0].after_user_snapshot).wallet_spent, 1.4);
		assert.equal((await sql`SELECT * FROM octafuse_gateway.moonlight_cash_ledger WHERE user_id = ${user}`).length, 0);

		const racingGroup = `${prefix}-racing-group`;
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${racingGroup}, ${racingGroup})`;
		const userLocked = Promise.withResolvers<void>();
		const releaseUserLock = Promise.withResolvers<void>();
		const userLock = sql.begin(async tx => {
			await tx`SELECT id FROM octafuse_gateway.users WHERE id = ${user} FOR UPDATE`;
			userLocked.resolve();
			await releaseUserLock.promise;
		});
		await userLocked.promise;
		const racingRequestId = crypto.randomUUID();
		const racingSettlement = replay(racingGroup, racingRequestId);
		async function waitForLockedQuery(checkQuery: () => PromiseLike<Array<{ waiting: number | string }>>) {
			for (let attempt = 0; attempt < 200; attempt += 1) {
				const rows = await checkQuery();
				if (Number(rows[0]?.waiting ?? 0) > 0) return;
				await new Promise<void>(resolve => setImmediate(resolve));
			}
			throw new Error('Timed out waiting for the PostgreSQL row lock');
		}
		let groupDeletion: PromiseLike<unknown> | undefined;
		try {
			await waitForLockedQuery(() => sql`SELECT count(*) AS waiting FROM pg_stat_activity
				WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
				AND query ILIKE '%users%' AND query ILIKE '%FOR UPDATE%'`);
			groupDeletion = Promise.resolve(sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${racingGroup}`);
			await waitForLockedQuery(() => sql`SELECT count(*) AS waiting FROM pg_stat_activity
				WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
				AND query ILIKE '%moonlight_gateway_groups%'`);
		} finally {
			releaseUserLock.resolve();
		}
		await Promise.all([userLock, racingSettlement, ...(groupDeletion ? [groupDeletion] : [])]);
		const raced = await settlement(racingRequestId);
		assert.equal(raced.gateway_group_id, null);
		assert.equal(raced.calculation_snapshot.groupId, racingGroup);
		check(raced, 0.3, 0.8);
		assert.deepEqual(await balance(), [period, 2.2]);
	});

	await t.test('A14: a pending authorized text request settles once after its group is deleted', async () => {
		await reset();
		const before = await balance();
		const target = await resource(['chat'], 10);
		const originalName = `${prefix}-original-name`;
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET name = ${originalName} WHERE id = ${group}`;
		const upstreamAccepted = Promise.withResolvers<ServerResponse>();
		replies.set(target.path('chat'), res => upstreamAccepted.resolve(res));
		const pending = send('chat');
		const upstreamResponse = await upstreamAccepted.promise;
		assert.equal(calls.length, 1);
		json(upstreamResponse, chatCompletion);
		const result = await pending;
		assert.equal(result.response.status, 200);
		await result.response.json();
		await result.accounted();
		await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id = ${group}`;
		const replacementGroup = `${prefix}-replacement-group`;
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${replacementGroup}, ${originalName})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${replacementGroup})`;
		const [key] = await sql`SELECT moonlight_group_id FROM octafuse_gateway.api_keys WHERE id = ${keyId}`;
		assert.equal(key.moonlight_group_id, null);
		assert.deepEqual(await listed('?kind=all'), []);
		const requestId = result.response.headers.get('x-octafuse-request-id');
		const [row] = await sql`SELECT l.*, s.* FROM octafuse_gateway.api_key_request_logs l
			JOIN octafuse_gateway.moonlight_settlements s ON s.request_id = l.id WHERE l.id = ${requestId}`;
		assert.ok(row);
		assert.equal(row.gateway_group_id, null);
		assert.equal(row.calculation_snapshot.groupId, group);
		assert.equal(row.calculation_snapshot.groupName, originalName);
		assert.equal(row.calculation_snapshot.groupMultiplier, 0.8);
		assert.equal(row.calculation_snapshot.resourceId, target.id);
		check(row, 0.3, 0.8);
		const after = await balance();
		assert.equal(Number((after[0] - before[0] + after[1] - before[1]).toFixed(6)), 0.8);
		assert.equal((await sql`SELECT id FROM octafuse_gateway.api_key_request_logs WHERE id = ${requestId}`).length, 1);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${requestId}`).length, 1);
		assert.equal((await sql`SELECT id FROM octafuse_gateway.user_audit_logs WHERE request_log_id = ${requestId}`).length, 1);
		calls.length = 0;
		const next = await send('chat');
		assert.equal(next.response.status, 403);
		await next.response.text();
		await next.accounted();
		assert.equal(calls.length, 0);
		assert.deepEqual(await balance(), after);
	});
});
