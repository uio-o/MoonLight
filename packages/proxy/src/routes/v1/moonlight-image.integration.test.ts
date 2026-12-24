import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createProxyApp } from '../../app';

const databaseUrl = process.env.MOONLIGHT_TEST_DATABASE_URL;
type Call = { path: string; body: Record<string, unknown>; credential: string | undefined };

const openAiUsage = {
	input_tokens: 10,
	input_tokens_details: { text_tokens: 10, image_tokens: 0, cached_tokens: 0 },
	output_tokens: 100,
	output_tokens_details: { text_tokens: 0, image_tokens: 100 },
	total_tokens: 110,
};
const openAiImage = {
	created: 123,
	data: [{ b64_json: 'aW1hZ2U=' }],
	usage: openAiUsage,
};
const geminiUsage = {
	promptTokenCount: 12,
	candidatesTokenCount: 100,
	totalTokenCount: 112,
	promptTokensDetails: [{ modality: 'TEXT', tokenCount: 12 }],
	candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 100 }],
};
const geminiImage = {
	candidates: [{
		index: 0,
		content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: 'Z2VtaW5p' } }] },
		finishReason: 'STOP',
	}],
	usageMetadata: geminiUsage,
};

function json(res: ServerResponse, body: unknown, status = 200): void {
	res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

test('MoonLight real proxy image entries with isolated PostgreSQL and HTTP upstreams', { skip: !databaseUrl }, async (t) => {
	const storage = await createPostgresStorageContext(databaseUrl!);
	const { client } = storage;
	assert.equal(client.driver, 'postgres');
	const sql = client.raw;
	const calls: Call[] = [];
	const replies = new Map<string, (res: ServerResponse, call: Call) => void>();
	const server = createServer(async (req, res) => {
		try {
			let body = '';
			for await (const chunk of req) body += chunk;
			const call = { path: new URL(req.url!, 'http://127.0.0.1').pathname, body: JSON.parse(body) as Record<string, unknown>, credential: req.headers.authorization as string | undefined };
			calls.push(call);
			const reply = replies.get(call.path);
			if (!reply) return json(res, { error: { message: 'Unexpected upstream path' } }, 500);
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
	const prefix = `test-img-${crypto.randomUUID()}`;
	const user = `${prefix}-user`;
	const model = `${prefix}-image-model`;
	const modelId = `${prefix}-model-id`;
	const group = `${prefix}-group`;
	const keyId = `${prefix}-key`;
	const headers = { Authorization: `Bearer ${keyId}`, 'Content-Type': 'application/json' };
	let nextResource = 0;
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
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name, prefer_request_protocol, allow_protocol_conversion) VALUES (${group}, ${group}, true, true)`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${modelId}, ${model})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group})`;
	await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled, moonlight_group_id) VALUES (${keyId}, ${keyId}, ${user}, true, ${group})`;

	async function resource(upstream: 'gemini' | 'openai', upstreamModel: string) {
		const id = `${prefix}-${++nextResource}`;
		const resourcePath = `/${nextResource}`;
		const endpoints = JSON.stringify(upstream === 'gemini'
			? { gemini: { base: `${base}${resourcePath}/v1beta/models` } }
			: { openai: { base: `${base}${resourcePath}/v1` } });
		await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key, endpoints) VALUES (${id}, ${id}, 'mock-key', ${endpoints})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind, base_url) VALUES (${id}, ${id}, ${id}, 'custom', ${base})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref) VALUES (${id}, ${id}, ${id}, ${id}, ${id})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id, priority) VALUES (${group}, ${id}, 10)`;
		const protocol = upstream === 'gemini' ? 'gemini' : 'openai';
		const operation = upstream === 'gemini' ? 'models.generate' : 'images.generations';
		const capabilities = JSON.stringify({ upstream_operation: operation });
		await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings (id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, capabilities) VALUES (${id}, ${id}, ${modelId}, ${upstreamModel}, ${protocol}, ${capabilities}::text::jsonb)`;
		return {
			path: upstream === 'gemini' ? `${resourcePath}/v1beta/models/${upstreamModel}:generateContent` : `${resourcePath}/v1/images/generations`,
			streamPath: upstream === 'gemini' ? `${resourcePath}/v1beta/models/${upstreamModel}:streamGenerateContent` : '',
		};
	}
	async function reset() {
		await sql`DELETE FROM octafuse_gateway.moonlight_gateway_group_resources WHERE gateway_group_id = ${group}`;
		calls.length = 0;
		replies.clear();
	}
	async function send(path: string, body: Record<string, unknown>) {
		const pending: Promise<unknown>[] = [];
		const response = await app.request(path, {
			method: 'POST', headers, body: JSON.stringify(body),
		}, { IMAGE_TIMEOUT_MS: '1000' }, {
			waitUntil: (promise: Promise<unknown>) => pending.push(promise), passThroughOnException() {}, props: {},
		});
		return { response, accounted: () => Promise.all(pending) };
	}

	await t.test('OpenAI Images generations → Gemini real conversion and response restore', async () => {
		await reset();
		const target = await resource('gemini', 'gemini-image-model');
		replies.set(target.path, (res) => json(res, geminiImage));
		const result = await send('/v1/images/generations', { model, prompt: 'a red lantern', n: 1, size: '1536x1024', response_format: 'b64_json' });
		assert.equal(result.response.status, 200);
		const answer = await result.response.json();
		assert.deepEqual(answer.data, [{ b64_json: 'Z2VtaW5p' }]);
		assert.equal(answer.output_format, 'png');
		assert.equal(answer.usage.input_tokens, 12);
		assert.equal(answer.usage.output_tokens, 100);
		await result.accounted();
		assert.deepEqual(calls.map((call) => call.path), [target.path]);
		assert.equal(calls[0].credential, undefined);
		assert.deepEqual((calls[0].body.contents as Array<{ parts: Array<{ text: string }> }>)[0].parts[0], { text: 'a red lantern' });
		assert.deepEqual(calls[0].body.generationConfig, { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '3:2', imageSize: '1K' } });
	});

	await t.test('Gemini generateContent → OpenAI Images real conversion and response restore', async () => {
		await reset();
		const target = await resource('openai', 'openai-image-model');
		replies.set(target.path, (res) => json(res, openAiImage));
		const result = await send(`/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
			contents: [{ role: 'user', parts: [{ text: 'a blue whale' }] }],
			generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '3:2', imageSize: '2K' } },
		});
		assert.equal(result.response.status, 200);
		const answer = await result.response.json();
		assert.deepEqual(answer.candidates[0].content.parts, [{ inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }]);
		assert.equal(answer.usageMetadata.promptTokenCount, 10);
		assert.equal(answer.usageMetadata.candidatesTokenCount, 100);
		await result.accounted();
		assert.deepEqual(calls.map((call) => call.path), [target.path]);
		assert.equal(calls[0].credential, 'Bearer mock-key');
		assert.deepEqual(calls[0].body, {
			prompt: 'a blue whale', n: 1, response_format: 'b64_json', size: '1536x1024', model: 'openai-image-model',
		});
	});

	await t.test('streaming, reference images and unsupported ratios are rejected before outbound', async () => {
		await reset();
		const target = await resource('openai', 'openai-image-model');
		replies.set(target.path, (res) => json(res, openAiImage));
		const streamed = await send(`/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`, {
			contents: [{ role: 'user', parts: [{ text: 'a blue whale' }] }],
			generationConfig: { responseModalities: ['IMAGE'] },
		});
		assert.equal(streamed.response.status, 400);
		assert.match(await streamed.response.text(), /Streaming image conversion/);
		const reference = await send(`/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
			contents: [{ role: 'user', parts: [{ text: 'edit' }, { inlineData: { mimeType: 'image/png', data: 'cmVm' } }] }],
			generationConfig: { responseModalities: ['IMAGE'] },
		});
		assert.equal(reference.response.status, 400);
		assert.match(await reference.response.text(), /reference image editing/);
		const ratio = await send(`/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
			contents: [{ role: 'user', parts: [{ text: 'wide' }] }],
			generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9', imageSize: '2K' } },
		});
		assert.equal(ratio.response.status, 400);
		assert.match(await ratio.response.text(), /1:1, 3:2, or 2:3/);
		assert.equal(calls.length, 0);
		await streamed.accounted();
		await reference.accounted();
		await ratio.accounted();
	});

	await t.test('OpenAI Images edits are rejected when only Gemini resources exist', async () => {
		await reset();
		await resource('gemini', 'gemini-image-model');
		const form = new FormData();
		form.set('model', model);
		form.set('prompt', 'make it sunny');
		form.set('image', new File([new Uint8Array([1, 2, 3])], 'ref.png', { type: 'image/png' }));
		const pending: Promise<unknown>[] = [];
		const response = await app.request('/v1/images/edits', { method: 'POST', headers: { Authorization: `Bearer ${keyId}` }, body: form }, {}, {
			waitUntil: (promise: Promise<unknown>) => pending.push(promise), passThroughOnException() {}, props: {},
		});
		assert.equal(response.status, 400);
		assert.match(await response.text(), /reference image editing|conversion/i);
		assert.equal(calls.length, 0);
		await Promise.all(pending);
	});
});
