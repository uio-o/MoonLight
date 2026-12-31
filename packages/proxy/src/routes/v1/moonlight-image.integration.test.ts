import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createPostgresStorageContext } from '@octafuse/core';
import { createProxyApp } from '../../app';

const databaseUrl = process.env.MOONLIGHT_TEST_DATABASE_URL;
type Call = {
	path: string;
	body: Record<string, unknown>;
	multipart?: Record<string, unknown>;
	contentType: string;
	credential: string | undefined;
	geminiKey: string | null;
};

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
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
			const raw = Buffer.concat(chunks);
			const contentType = String(req.headers['content-type'] ?? '');
			let body: Record<string, unknown> = {};
			let multipart: Record<string, unknown> | undefined;
			if (contentType.startsWith('multipart/form-data')) {
				const form = await new Response(raw, { headers: { 'content-type': contentType } }).formData();
				const fields: Record<string, unknown> = {};
				for (const [key, value] of form.entries()) {
					if (typeof value === 'string') fields[key] = value;
					else fields[key] = { name: value.name, type: value.type, size: value.size, text: await value.text() };
				}
				multipart = fields;
			} else {
				try {
					body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
				} catch {
					body = {};
				}
			}
			const url = new URL(req.url!, 'http://127.0.0.1');
			const call: Call = {
				path: url.pathname,
				body,
				multipart,
				contentType,
				credential: req.headers.authorization,
				geminiKey: url.searchParams.get('key'),
			};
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
			await sql`DELETE FROM octafuse_gateway.user_audit_logs WHERE user_id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.users WHERE id = ${user}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id LIKE ${`${prefix}-%`}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_resources WHERE supplier_account_id LIKE ${`${prefix}-%`}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_supplier_accounts WHERE id LIKE ${`${prefix}-%`}`;
			await sql`DELETE FROM octafuse_gateway.providers WHERE id LIKE ${`${prefix}-%`}`;
			await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${modelId}`;
		} finally {
			await sql.end();
		}
	});
	await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max) VALUES (${user}, ${`${prefix}@example.test`}, 100)`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name, prefer_request_protocol, allow_protocol_conversion) VALUES (${group}, ${group}, true, true)`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${modelId}, ${model})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group})`;
	await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled, moonlight_group_id) VALUES (${keyId}, ${keyId}, ${user}, true, ${group})`;

	async function resource(
		upstream: 'gemini' | 'openai' | 'both',
		upstreamModel: string,
		operation: 'generations' | 'edits' = 'generations',
		priority = 10,
	) {
		const id = `${prefix}-${++nextResource}`;
		const resourcePath = `/${nextResource}`;
		const endpoints = JSON.stringify({
			...(upstream !== 'openai' ? { gemini: { base: base + resourcePath + '/v1beta/models' } } : {}),
			...(upstream !== 'gemini' ? { openai: { base: base + resourcePath + '/v1' } } : {}),
		});
		await sql`INSERT INTO octafuse_gateway.providers (id, name, api_key, endpoints) VALUES (${id}, ${id}, 'mock-key', ${endpoints})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind, base_url) VALUES (${id}, ${id}, ${id}, 'custom', ${base})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref) VALUES (${id}, ${id}, ${id}, ${id}, ${id})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id, priority) VALUES (${group}, ${id}, ${priority})`;
		const protocol = upstream === 'gemini' ? 'gemini' : 'openai';
		const upstreamOperation = upstream === 'gemini'
			? 'models.generate'
			: operation === 'edits' ? 'images.edits' : 'images.generations';
		const capabilities = JSON.stringify(upstream === 'both' ? { endpoints: [
			{ protocol: 'openai', operation: 'images.generations' },
			{ protocol: 'gemini', operation: 'models.generate' },
			{ protocol: 'openai', operation: 'images.edits' },
		] } : { upstream_operation: upstreamOperation });
		await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings (id, resource_id, gateway_model_id, upstream_model_name, upstream_protocol, capabilities) VALUES (${id}, ${id}, ${modelId}, ${upstreamModel}, ${protocol}, ${capabilities}::text::jsonb)`;
		return {
			id,
			generations: resourcePath + '/v1/images/generations',
			edits: resourcePath + '/v1/images/edits',
			path: upstream !== 'openai'
				? `${resourcePath}/v1beta/models/${upstreamModel}:generateContent`
				: `${resourcePath}/v1/images/${operation}`,
			streamPath: upstream === 'gemini' ? `${resourcePath}/v1beta/models/${upstreamModel}:streamGenerateContent` : '',
		};
	}
	async function policy(prefer: boolean, allow: boolean) {
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups
			SET prefer_request_protocol = ${prefer}, allow_protocol_conversion = ${allow} WHERE id = ${group}`;
	}
	async function reset() {
		await policy(true, true);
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
	async function sendEditForm(form: FormData) {
		const pending: Promise<unknown>[] = [];
		const response = await app.request('/v1/images/edits', {
			method: 'POST', headers: { Authorization: `Bearer ${keyId}` }, body: form,
		}, { IMAGE_TIMEOUT_MS: '1000' }, {
			waitUntil: (promise: Promise<unknown>) => pending.push(promise), passThroughOnException() {}, props: {},
		});
		return { response, accounted: () => Promise.all(pending) };
	}

	const generationPath = '/v1/images/generations';
	const editPath = '/v1/images/edits';
	const geminiPath = '/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
	const streamPath = '/v1beta/models/' + encodeURIComponent(model) + ':streamGenerateContent';
	const text = { text: 'a whale' };
	const reference = { inlineData: { mimeType: 'image/png', data: 'cmVm' } };
	const turn = { role: 'user', parts: [text] };
	const generate = { contents: [turn], generationConfig: { responseModalities: ['IMAGE'] } };
	const openai = { model, prompt: text.text };
	const edit = { ...openai, image: 'data:image/png;base64,cmVm' };

	async function rejected(path: string, body: Record<string, unknown> | FormData, reason: RegExp) {
		const result = body instanceof FormData ? await sendEditForm(body) : await send(path, body);
		const answer = await result.response.json();
		await result.accounted();
		assert.equal(result.response.status, 400, JSON.stringify(answer));
		assert.match(answer.error.message, reason);
		if (path === geminiPath || path === streamPath) {
			assert.equal(answer.error.code, 400);
			assert.equal(answer.error.status, 'INVALID_ARGUMENT');
		} else {
			assert.equal(answer.error.type, 'invalid_request_error');
		}
		assert.equal(calls.length, 0);
		const [account] = await sql`SELECT budget_spent, wallet_spent FROM octafuse_gateway.users WHERE id = ${user}`;
		assert.equal(Number(account.budget_spent), 0);
		assert.equal(Number(account.wallet_spent), 0);
	}

	async function success(path: string, body: Record<string, unknown>, expectedPath: string) {
		calls.length = 0;
		const result = await send(path, body);
		const answer = await result.response.json();
		await result.accounted();
		assert.equal(result.response.status, 200, JSON.stringify(answer));
		assert.deepEqual(calls.map((call) => call.path), [expectedPath]);
		return answer;
	}

	await t.test('K3: filter image listings and reject denied Gemini and OpenAI requests before dispatch', async () => {
		await reset();
		await resource('both', 'image');
		const list = async (query: string) => {
			const response = await app.request('/v1/models' + query, { headers });
			assert.equal(response.status, 200);
			return (await response.json()).data;
		};
		assert.deepEqual(await list(''), []);
		const [entry] = await list('?kind=image');
		assert.equal(entry.id, model);
		assert.deepEqual(entry.model_info.inbound.map((item: { operation: string }) => item.operation).sort(),
			['images.edits', 'images.generations', 'models.generate']);
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'allowlist' WHERE id = ${keyId}`;
		assert.deepEqual(await list('?kind=all'), []);
		assert.equal((await send(geminiPath, generate)).response.status, 403);
		assert.equal((await send(generationPath, openai)).response.status, 403);
		assert.equal(calls.length, 0);
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_model_access_mode = 'all' WHERE id = ${keyId}`;
	});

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
			generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '3:2', imageSize: '1K' } },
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

	await t.test('OpenAI Images edits → Gemini reference-image edit conversion', async () => {
		await reset();
		const target = await resource('gemini', 'gemini-image-model');
		replies.set(target.path, (res) => json(res, geminiImage));
		const form = new FormData();
		form.set('model', model);
		form.set('prompt', 'make it sunny');
		form.set('size', '1024x1024');
		form.set('image', new File([new Uint8Array([1, 2, 3])], 'ref.png', { type: 'image/png' }));
		const result = await sendEditForm(form);
		assert.equal(result.response.status, 200);
		const answer = await result.response.json();
		assert.deepEqual(answer.data, [{ b64_json: 'Z2VtaW5p' }]);
		await result.accounted();
		assert.deepEqual(calls.map((call) => call.path), [target.path]);
		const parts = (calls[0].body.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0].parts;
		assert.deepEqual(parts[0], { text: 'make it sunny' });
		assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64') } });
		assert.deepEqual(calls[0].body.generationConfig, {
			responseModalities: ['TEXT', 'IMAGE'],
			imageConfig: { aspectRatio: '1:1', imageSize: '1K' },
		});
	});

	await t.test('A13: image dispatch waits for revoke and is denied before upstream egress', async () => {
		await reset();
		const target = await resource('openai', 'image-gate-model');
		replies.set(target.path, (res) => json(res, openAiImage));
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
		const before = await sql`SELECT budget_spent, wallet_spent FROM octafuse_gateway.users WHERE id = ${user}`;
		const pending = send(generationPath, openai);
		let settled = false;
		void pending.then(() => { settled = true; }, () => { settled = true; });
		let gateWaiting = false;
		for (let attempt = 0; attempt < 200 && !gateWaiting; attempt++) {
			const [row] = await sql`SELECT count(*)::int AS count FROM pg_stat_activity
				WHERE wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock%'`;
			gateWaiting = row.count > 0;
			if (!gateWaiting) await new Promise(resolve => setTimeout(resolve, 10));
		}
		assert.equal(gateWaiting, true, 'image dispatch reached final authorization lock');
		assert.equal(settled, false);
		finishRevoke();
		await revoking;
		const denied = await pending;
		assert.equal(denied.response.status, 403);
		await denied.response.text();
		await denied.accounted();
		assert.equal(calls.length, 0);
		const [after] = await sql`SELECT budget_spent, wallet_spent FROM octafuse_gateway.users WHERE id = ${user}`;
		assert.deepEqual(after, before[0]);
		const [log] = await sql`SELECT status, charged_cost, error_message FROM octafuse_gateway.api_key_request_logs
			WHERE api_key_id = ${keyId} AND request_operation = 'images.generations'
			ORDER BY created_at DESC LIMIT 1`;
		assert.equal(log.status, 'error');
		assert.equal(Number(log.charged_cost), 0);
		assert.match(log.error_message, /gateway.scope_denied/);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = (
			SELECT id FROM octafuse_gateway.api_key_request_logs WHERE api_key_id = ${keyId} AND request_operation = 'images.generations' ORDER BY created_at DESC LIMIT 1
		)`).length, 0);
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group})`;
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = ${group}, moonlight_enabled = true WHERE id = ${keyId}`;

		await reset();
		const editTarget = await resource('openai', 'image-edit-gate-model', 'edits');
		replies.set(editTarget.path, (res) => json(res, openAiImage));
		const form = new FormData();
		form.set('model', model);
		form.set('prompt', 'make it blue');
		form.set('image', new File([new Uint8Array([1, 2, 3])], 'ref.png', { type: 'image/png' }));
		let editRevokeReady!: () => void;
		let finishEditRevoke!: () => void;
		const editRevokeLocked = new Promise<void>(resolve => { editRevokeReady = resolve; });
		const holdEditRevoke = new Promise<void>(resolve => { finishEditRevoke = resolve; });
		const editRevoking = sql.begin(async tx => {
			await tx`SELECT pg_advisory_xact_lock(hashtextextended(${user}, 734219))`;
			await tx`DELETE FROM octafuse_gateway.moonlight_user_group_authorizations WHERE user_id = ${user} AND gateway_group_id = ${group}`;
			editRevokeReady();
			await holdEditRevoke;
			await tx`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = NULL WHERE id = ${keyId}`;
		});
		await editRevokeLocked;
		calls.length = 0;
		const editPending = sendEditForm(form);
		let editGateWaiting = false;
		for (let attempt = 0; attempt < 200 && !editGateWaiting; attempt++) {
			const [row] = await sql`SELECT count(*)::int AS count FROM pg_stat_activity
				WHERE wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock%'`;
			editGateWaiting = row.count > 0;
			if (!editGateWaiting) await new Promise(resolve => setTimeout(resolve, 10));
		}
		assert.equal(editGateWaiting, true, 'image-edit dispatch reached the final authorization lock');
		finishEditRevoke();
		await editRevoking;
		const deniedEdit = await editPending;
		assert.equal(deniedEdit.response.status, 403);
		await deniedEdit.response.text();
		await deniedEdit.accounted();
		assert.equal(calls.length, 0);
		const [editLog] = await sql`SELECT status, charged_cost, error_message FROM octafuse_gateway.api_key_request_logs
			WHERE api_key_id = ${keyId} AND request_operation = 'images.edits' ORDER BY created_at DESC LIMIT 1`;
		assert.equal(editLog.status, 'error');
		assert.equal(Number(editLog.charged_cost), 0);
		assert.match(editLog.error_message, /gateway.scope_denied/);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = (
			SELECT id FROM octafuse_gateway.api_key_request_logs WHERE api_key_id = ${keyId} AND request_operation = 'images.edits' ORDER BY created_at DESC LIMIT 1
		)`).length, 0);
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group})`;
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = ${group}, moonlight_enabled = true WHERE id = ${keyId}`;

		await reset();
		const geminiTarget = await resource('openai', 'gemini-image-gate-model');
		replies.set(geminiTarget.path, (res) => json(res, openAiImage));
		let geminiRevokeReady!: () => void;
		let finishGeminiRevoke!: () => void;
		const geminiRevokeLocked = new Promise<void>(resolve => { geminiRevokeReady = resolve; });
		const holdGeminiRevoke = new Promise<void>(resolve => { finishGeminiRevoke = resolve; });
		const geminiRevoking = sql.begin(async tx => {
			await tx`SELECT pg_advisory_xact_lock(hashtextextended(${user}, 734219))`;
			await tx`DELETE FROM octafuse_gateway.moonlight_user_group_authorizations WHERE user_id = ${user} AND gateway_group_id = ${group}`;
			geminiRevokeReady();
			await holdGeminiRevoke;
			await tx`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = NULL WHERE id = ${keyId}`;
		});
		await geminiRevokeLocked;
		calls.length = 0;
		const geminiPending = send(geminiPath, generate);
		let geminiGateWaiting = false;
		for (let attempt = 0; attempt < 200 && !geminiGateWaiting; attempt++) {
			const [row] = await sql`SELECT count(*)::int AS count FROM pg_stat_activity
				WHERE wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock%'`;
			geminiGateWaiting = row.count > 0;
			if (!geminiGateWaiting) await new Promise(resolve => setTimeout(resolve, 10));
		}
		assert.equal(geminiGateWaiting, true, 'Gemini image dispatch reached the final authorization lock');
		finishGeminiRevoke();
		await geminiRevoking;
		const deniedGemini = await geminiPending;
		assert.equal(deniedGemini.response.status, 403);
		await deniedGemini.response.text();
		await deniedGemini.accounted();
		assert.equal(calls.length, 0);
		const [geminiLog] = await sql`SELECT status, charged_cost, error_message FROM octafuse_gateway.api_key_request_logs
			WHERE api_key_id = ${keyId} AND request_protocol = 'gemini' ORDER BY created_at DESC LIMIT 1`;
		assert.equal(geminiLog.status, 'error');
		assert.equal(Number(geminiLog.charged_cost), 0);
		assert.match(geminiLog.error_message, /gateway.scope_denied/);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = (
			SELECT id FROM octafuse_gateway.api_key_request_logs WHERE api_key_id = ${keyId} AND request_protocol = 'gemini' ORDER BY created_at DESC LIMIT 1
		)`).length, 0);
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${user}, ${group})`;
		await sql`UPDATE octafuse_gateway.api_keys SET moonlight_group_id = ${group}, moonlight_enabled = true WHERE id = ${keyId}`;
	});

	await t.test('Gemini reference-image generateContent → OpenAI Images edits conversion', async () => {
		await reset();
		const target = await resource('openai', 'openai-edit-model', 'edits');
		replies.set(target.path, (res) => json(res, openAiImage));
		const result = await send(`/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
			contents: [{
				role: 'user',
				parts: [
					{ text: 'make it blue' },
					{ inlineData: { mimeType: 'image/png', data: 'cmVm' } },
				],
			}],
			generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '3:2', imageSize: '1K' } },
		});
		assert.equal(result.response.status, 200);
		const answer = await result.response.json();
		assert.deepEqual(answer.candidates[0].content.parts, [{ inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }]);
		assert.equal(answer.usageMetadata.promptTokenCount, 10);
		await result.accounted();
		assert.deepEqual(calls.map((call) => call.path), [target.path]);
		assert.equal(calls[0].credential, 'Bearer mock-key');
		assert.match(calls[0].contentType, /^multipart\/form-data/);
		assert.equal(calls[0].multipart?.model, 'openai-edit-model');
		assert.equal(calls[0].multipart?.prompt, 'make it blue');
		assert.equal(calls[0].multipart?.n, '1');
		assert.equal(calls[0].multipart?.response_format, 'b64_json');
		assert.equal(calls[0].multipart?.size, '1536x1024');
		const image = calls[0].multipart?.image as { type: string; text: string; size: number };
		assert.equal(image.type, 'image/png');
		assert.equal(image.text, 'ref');
		assert.equal(image.size, 3);
	});

	for (const operation of ['generations', 'edits'] as const) {
		await t.test('Gemini ' + operation + ' rejects resolution, count and state loss before dispatch', async () => {
			await reset();
			await resource('openai', 'image-only', operation);
			const parts = operation === 'edits' ? [text, reference] : [text];
			const content = { role: 'user', parts };
			const contents = [content];
			for (const imageConfig of [{ imageSize: '2K' }, { imageSize: '2K', aspectRatio: '3:2' }, { imageSize: '4K' }]) {
				await rejected(geminiPath, { contents, generationConfig: { imageConfig } }, /imageSize/);
			}
			await rejected(geminiPath, { contents, generationConfig: { candidateCount: 2 } }, /candidateCount/);
			await rejected(geminiPath, { contents, generationConfig: { responseModalities: ['IMAGE', 'TEXT'] } }, /responseModalities/);
			await rejected(geminiPath, { contents: [turn, { ...turn, role: 'model' }, content] }, /single user turn/);
			await rejected(geminiPath, { contents: [{ ...content, role: 'model' }] }, /role/);
			await rejected(geminiPath, { contents: [{ parts: [{ ...text, thoughtSignature: 'sig' }, ...parts.slice(1)] }] }, /thoughtSignature/);
			await rejected(geminiPath, { contents: [{ parts: [{ ...text, ...reference }] }] }, /inlineData/);
			if (operation === 'edits') {
				await rejected(geminiPath, { contents: [{ parts: [text, { ...reference, thought: true }] }] }, /thought/);
				await rejected(geminiPath, { contents: [{ parts: [text, { inlineData: { ...reference.inlineData, state: 1 } }] }] }, /state/);
			}
		});
	}

	await t.test('MoonLight inspects OpenAI fields before normalization or extras can discard them', async () => {
		await reset();
		const target = await resource('gemini', 'gemini-image');
		for (const [key, value] of Object.entries({
			prompt: ' ', background: 'transparent', quality: 'high', style: 'vivid', output_format: 'webp',
			output_compression: 50, response_format: 'url', moderation: 'low', user: 'u', n: 2, size: '1200x1040',
			stream: true, partial_images: 1, watermark: true, mask: edit.image, image: [edit.image, edit.image],
			generationConfig: { candidateCount: 2 }, extra_body: { generationConfig: { imageConfig: { imageSize: '2K' } } },
		})) {
			await rejected(generationPath, { ...openai, [key]: value }, new RegExp(key));
		}
		await rejected(generationPath, { model }, /prompt/);
		await rejected(generationPath, { ...openai, size: '2048x2048' }, /size/);
		await rejected(editPath, { ...edit, mask: edit.image }, /mask/);
		await rejected(editPath, { ...edit, images: [edit.image] }, /image/);
		await rejected(editPath, { ...edit, stream: true }, /stream/);
		await rejected(editPath, { ...edit, output_format: 'jpeg' }, /output_format/);
		await rejected(editPath, { ...edit, size: '1200x1040' }, /size/);
		const form = new FormData();
		form.set('model', model);
		form.set('prompt', 'edit');
		form.set('image', new File(['ref'], 'ref.png', { type: 'image/png' }));
		form.set('stream', 'true');
		await rejected(editPath, form, /stream/);
		replies.set(target.path, (res) => json(res, geminiImage));
		await success(generationPath, { ...edit, stream: false, output_format: 'png', background: 'auto' }, target.path);
		assert.deepEqual(calls[0].body.contents, [{ role: 'user', parts: [text, reference] }]);
		await success(editPath, { ...edit, stream: false, size: '1024x1536' }, target.path);
		assert.deepEqual(calls[0].body.contents, [{ role: 'user', parts: [text, reference] }]);
		assert.deepEqual(calls[0].body.generationConfig, {
			responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '2:3', imageSize: '1K' },
		});
	});

	await t.test('disabled conversion blocks both directions without dispatch for either protocol preference', async () => {
		for (const prefer of [true, false]) {
			await reset();
			await policy(prefer, false);
			await resource('gemini', 'gemini-only');
			await rejected(generationPath, openai, /disabled/);
			await rejected(editPath, edit, /disabled/);
			await reset();
			await policy(prefer, false);
			await resource('openai', 'openai-only');
			await rejected(geminiPath, generate, /disabled/);
		}
	});

	await t.test('preference orders native above higher priority converters in both directions', async () => {
		for (const native of ['gemini', 'openai'] as const) {
			await reset();
			const direct = await resource(native, 'native', 'generations', 10);
			const converter = await resource(native === 'gemini' ? 'openai' : 'gemini', 'converter', 'generations', 20);
			replies.set(direct.path, (res) => json(res, native === 'gemini' ? geminiImage : openAiImage));
			replies.set(converter.path, (res) => json(res, native === 'gemini' ? openAiImage : geminiImage));
			const path = native === 'gemini' ? geminiPath : generationPath;
			const body = native === 'gemini' ? generate : openai;
			await success(path, body, direct.path);
			await policy(false, true);
			await success(path, body, converter.path);
			await policy(false, false);
			await success(path, body, direct.path);
		}
	});

	await t.test('one dual-protocol resource always uses the original operation for all switch combinations', async () => {
		await reset();
		const dual = await resource('both', 'dual');
		replies.set(dual.path, (res) => json(res, geminiImage));
		replies.set(dual.generations, (res) => json(res, openAiImage));
		replies.set(dual.edits, (res) => json(res, openAiImage));
		for (const prefer of [false, true]) {
			for (const allow of [false, true]) {
				await policy(prefer, allow);
				assert.deepEqual(await success(geminiPath, generate, dual.path), geminiImage);
				assert.deepEqual(calls[0].body, generate);
				assert.deepEqual(await success(generationPath, openai, dual.generations), openAiImage);
				assert.equal(calls[0].body.model, 'dual');
				assert.deepEqual(await success(editPath, edit, dual.edits), openAiImage);
				assert.deepEqual(calls[0].body, { ...edit, n: 1, model: 'dual' });
			}
		}
	});

	await t.test('native Gemini keeps conversation state, 2K, candidate count and ordered streaming events', async () => {
		await reset();
		await policy(false, true);
		await resource('openai', 'primary', 'generations', 30);
		const direct = await resource('gemini', 'native-gemini');
		const body = {
			contents: [turn, { role: 'model', parts: [{ ...reference, thoughtSignature: 'sig' }] }, turn],
			generationConfig: { candidateCount: 2, imageConfig: { imageSize: '2K', aspectRatio: '16:9' } },
		};
		replies.set(direct.path, (res) => json(res, geminiImage));
		assert.deepEqual(await success(geminiPath, body, direct.path), geminiImage);
		assert.deepEqual(calls[0].body, body);
		const first = 'data: ' + JSON.stringify({ candidates: [{ content: { parts: [text] } }] }) + '\n\n';
		const last = 'data: ' + JSON.stringify(geminiImage) + '\n\n';
		replies.set(direct.streamPath, (res) => {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write(first);
			res.end(last);
		});
		calls.length = 0;
		const stream = await send(streamPath + '?alt=sse', generate);
		assert.equal(stream.response.status, 200);
		assert.match(stream.response.headers.get('content-type') ?? '', /text\/event-stream/);
		assert.equal(await stream.response.text(), first + last);
		await stream.accounted();
		assert.deepEqual(calls.map((call) => call.path), [direct.streamPath]);
		assert.deepEqual(calls[0].body, generate);
	});

	await t.test('A07: Gemini image calls consume one weighted round-robin slot per request', async () => {
		await reset();
		const first = await resource('gemini', 'round-robin');
		const second = await resource('gemini', 'round-robin');
		const targets = [first, second];
		const credentials = ['fixture-gemini-a', 'fixture-gemini-b'];
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET model_routing_enabled = true WHERE id = ${group}`;
		try {
			await sql`UPDATE octafuse_gateway.moonlight_group_models SET sticky_enabled = false,
				tier_strategies = '{"10":"weighted_round_robin"}' WHERE gateway_group_id = ${group} AND gateway_model_id = ${modelId}`;
			// Use distinct credentials at the same site, and the same endpoint for both.
			await sql`UPDATE octafuse_gateway.moonlight_resources SET supplier_account_id = ${first.id}, credential_ref = ${first.id} WHERE id = ${second.id}`;
			const event = 'data: ' + JSON.stringify(geminiImage) + '\n\n';
			for (const [position, target] of targets.entries()) {
				await sql`INSERT INTO octafuse_gateway.moonlight_resource_credentials (resource_id, api_key) VALUES (${target.id}, ${credentials[position]})`;
				await sql`INSERT INTO octafuse_gateway.moonlight_group_model_resources (gateway_group_id, gateway_model_id, resource_id, priority, position, weight)
					VALUES (${group}, ${modelId}, ${target.id}, 10, ${position}, 1)`;
			}
			replies.set(first.path, res => json(res, geminiImage));
			replies.set(first.streamPath, res => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(event);
			});
			const resources: string[] = [];
			for (const streaming of [false, false, false, false, true, true, true, true]) {
				const before = calls.length;
				const result = await send(streaming ? streamPath + '?alt=sse' : geminiPath, generate);
				assert.equal(result.response.status, 200);
				if (streaming) assert.equal(await result.response.text(), event);
				else assert.deepEqual(await result.response.json(), geminiImage);
				await result.accounted();
				assert.deepEqual(calls.slice(before).map(call => call.path), [streaming ? first.streamPath : first.path]);
				const requestId = result.response.headers.get('x-octafuse-request-id');
				assert.ok(requestId);
				const rows = await sql`SELECT l.upstream_attempt_count, s.calculation_snapshot
					FROM octafuse_gateway.api_key_request_logs l JOIN octafuse_gateway.moonlight_settlements s ON s.request_id = l.id
					WHERE l.id = ${requestId}`;
				assert.equal(rows.length, 1);
				assert.equal(rows[0].upstream_attempt_count, 1);
				assert.equal(rows[0].calculation_snapshot.attempts.length, 1);
				resources.push(rows[0].calculation_snapshot.attempts[0].resourceId);
			}
			assert.deepEqual(calls.map(call => call.geminiKey), [...credentials, ...credentials, ...credentials, ...credentials]);
			assert.deepEqual(resources, [...targets, ...targets, ...targets, ...targets].map(target => target.id));
		} finally {
			await sql`DELETE FROM octafuse_gateway.moonlight_group_model_resources WHERE gateway_group_id = ${group}`;
			await sql`UPDATE octafuse_gateway.moonlight_group_models SET sticky_enabled = NULL, tier_strategies = '{}'
				WHERE gateway_group_id = ${group} AND gateway_model_id = ${modelId}`;
			await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET model_routing_enabled = false WHERE id = ${group}`;
		}
	});

	await t.test('OpenAI direct fallback preserves generation options, JSON and multipart edit masks', async () => {
		await reset();
		await policy(false, true);
		await resource('gemini', 'primary', 'generations', 30);
		const direct = await resource('openai', 'native-openai');
		const edits = await resource('openai', 'native-edit', 'edits');
		const pair = { ...openAiImage, data: [...openAiImage.data, ...openAiImage.data], output_format: 'webp' };
		replies.set(direct.path, (res) => json(res, pair));
		replies.set(edits.path, (res) => json(res, openAiImage));
		await rejected(generationPath, { ...openai, stream: true }, /stream/);
		await rejected(editPath, { ...edit, partial_images: 2 }, /partial_images/);
		const options = { ...openai, n: 2, size: '2048x2048', background: 'transparent', output_format: 'webp', quality: 'high' };
		assert.deepEqual(await success(generationPath, options, direct.path), pair);
		assert.deepEqual(calls[0].body, { ...options, model: 'native-openai' });
		await success(editPath, { ...edit, mask: edit.image }, edits.path);
		assert.deepEqual(calls[0].body, { ...edit, model: 'native-edit', mask: edit.image, n: 1 });
		calls.length = 0;
		const form = new FormData();
		form.set('model', model);
		form.set('prompt', 'edit');
		form.set('image', new File(['ref'], 'ref.png', { type: 'image/png' }));
		form.set('mask', new File(['mask'], 'mask.png', { type: 'image/png' }));
		const result = await sendEditForm(form);
		assert.deepEqual(await result.response.json(), openAiImage);
		await result.accounted();
		assert.deepEqual(calls.map((call) => call.path), [edits.path]);
		assert.equal(calls[0].multipart?.model, 'native-edit');
		assert.deepEqual(calls[0].multipart?.mask, { name: 'mask.png', type: 'image/png', size: 4, text: 'mask' });
	});

	await t.test('a generation-only resource is skipped for an eligible reference conversion', async () => {
		await reset();
		await resource('openai', 'wrong-operation', 'generations', 20);
		const target = await resource('openai', 'right-operation', 'edits');
		replies.set(target.path, (res) => json(res, { ...openAiImage, output_format: 'webp' }));
		const answer = await success(geminiPath, { contents: [{ parts: [text, reference] }] }, target.path);
		assert.equal(answer.candidates[0].content.parts[0].inlineData.mimeType, 'image/webp');
		assert.equal(calls[0].multipart?.model, 'right-operation');
	});

	await t.test('A/B/C failover tries both native paths before crossing protocols', async () => {
		for (const path of [geminiPath, generationPath]) {
			await reset();
			const a = await resource('openai', 'a', 'generations', 30);
			const b = await resource('gemini', 'b', 'generations', 20);
			const c = await resource('both', 'c', 'generations', 10);
			const gemini = path === geminiPath;
			const order = gemini ? [b.path, c.path, a.path] : [a.path, c.generations, b.path];
			for (const native of order.slice(0, 2)) {
				replies.set(native, (res) => json(res, { error: { message: 'Temporarily unavailable' } }, 503));
			}
			replies.set(order[2], (res) => json(res, gemini ? openAiImage : geminiImage));
			const result = await send(path, gemini ? generate : openai);
			const answer = await result.response.json();
			await result.accounted();
			assert.deepEqual(calls.map((call) => call.path), order);
			assert.equal(result.response.status, 200);
			if (gemini) assert.equal(answer.candidates[0].content.parts[0].inlineData.data, 'aW1hZ2U=');
			else assert.deepEqual(answer.data, [{ b64_json: 'Z2VtaW5p' }]);
		}
	});

	await t.test('converted responses reject unexpected counts or image formats', async () => {
		await reset();
		const a = await resource('openai', 'a');
		replies.set(a.path, (res) => json(res, { ...openAiImage, data: [...openAiImage.data, ...openAiImage.data] }));
		const wrongCount = await send(geminiPath, generate);
		assert.equal(wrongCount.response.status, 502);
		assert.equal((await wrongCount.response.json()).error.code, 502);
		await wrongCount.accounted();
		await reset();
		const b = await resource('gemini', 'b');
		replies.set(b.path, (res) => json(res, { candidates: [...geminiImage.candidates, ...geminiImage.candidates] }));
		const multiple = await send(generationPath, openai);
		assert.equal(multiple.response.status, 502);
		assert.match((await multiple.response.json()).error.message, /one Gemini output/);
		await multiple.accounted();
		await reset();
		const c = await resource('gemini', 'c');
		const parts = [{ inlineData: { mimeType: 'image/jpeg', data: 'cmVm' } }];
		replies.set(c.path, (res) => json(res, { candidates: [{ content: { parts } }] }));
		const wrongFormat = await send(editPath, { ...edit, output_format: 'png' });
		assert.equal(wrongFormat.response.status, 502);
		assert.match((await wrongFormat.response.json()).error.message, /output_format/);
		await wrongFormat.accounted();
	});

	await t.test('upstream failures use the client protocol and native errors retain details', async () => {
		const googleError = { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'bad image', details: [] } };
		const openAiError = { error: { type: 'invalid_request_error', message: 'bad image', param: 'image' } };
		for (const upstream of ['gemini', 'openai'] as const) {
			await reset();
			const target = await resource(upstream, 'error-model');
			const failure = upstream === 'gemini' ? googleError : openAiError;
			replies.set(target.path, (res) => json(res, failure, 400));
			for (const path of [geminiPath, generationPath]) {
				const result = await send(path, path === geminiPath ? generate : openai);
				const answer = await result.response.json();
				await result.accounted();
				assert.equal(result.response.status, 400);
				assert.equal(answer.error.message, 'bad image');
				if ((path === geminiPath) === (upstream === 'gemini')) assert.deepEqual(answer, failure);
				else if (path === geminiPath) {
					assert.equal(answer.error.status, 'INVALID_ARGUMENT');
					assert.equal(answer.error.code, 400);
				} else assert.equal(answer.error.type, 'invalid_request_error');
			}
			assert.deepEqual(calls.map((call) => call.path), [target.path, target.path]);
		}
	});

	await t.test('M1: bodyless 304 image failures are accounted before returning 502', async () => {
		for (const upstream of ['gemini', 'openai'] as const) {
			for (const path of [geminiPath, generationPath]) {
				await reset();
				const target = await resource(upstream, 'bodyless');
				replies.set(target.path, res => res.writeHead(304, { 'x-request-id': 'mock-key' }).end());
				const result = await send(path, path === geminiPath ? generate : openai);
				const body = await result.response.text();
				await result.accounted();
				assert.equal(result.response.status, 502);
				const requestId = result.response.headers.get('x-octafuse-request-id');
				const [row] = await sql`SELECT l.*, s.calculation_snapshot FROM octafuse_gateway.api_key_request_logs l
					JOIN octafuse_gateway.moonlight_settlements s ON s.request_id = l.id WHERE l.id = ${requestId}`;
				assert.equal(row.status, 'error');
				assert.equal(Number(row.charged_cost), 0);
				assert.equal(row.calculation_snapshot.attempts[0].status, 304);
				assert.doesNotMatch(body + JSON.stringify(row), /mock-key/);
			}
		}
	});

	await t.test('image errors discard reflected credentials while keeping the client protocol', async () => {
		for (const upstream of ['gemini', 'openai'] as const) {
			await reset();
			const target = await resource(upstream, 'reflected');
			replies.set(target.path, res => json(res, { error: { message: 'invalid mock-key', details: ['mock-key'] } }, 400));
			for (const path of [geminiPath, generationPath]) {
				const result = await send(path, path === geminiPath ? generate : openai);
				const answer = await result.response.json();
				await result.accounted();
				assert.equal(result.response.status, 400);
				assert.doesNotMatch(JSON.stringify(answer), /mock-key/);
				if (path === geminiPath) assert.equal(answer.error.code, 400);
				else assert.equal(answer.error.type, 'invalid_request_error');
			}
		}
	});

	await t.test('streaming, unsupported ratios and generation-only reference images are rejected before outbound', async () => {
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
			generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9', imageSize: '1K' } },
		});
		assert.equal(ratio.response.status, 400);
		assert.match(await ratio.response.text(), /1:1, 3:2, or 2:3/);
		assert.equal(calls.length, 0);
		await streamed.accounted();
		await reference.accounted();
		await ratio.accounted();
	});

	await t.test('edit capability gaps are rejected before outbound in both directions', async () => {
		await reset();
		const geminiTarget = await resource('gemini', 'gemini-image-model');
		replies.set(geminiTarget.path, (res) => json(res, geminiImage));
		const masked = new FormData();
		masked.set('model', model);
		masked.set('prompt', 'edit the mask');
		masked.set('image', new File([new Uint8Array([1, 2, 3])], 'ref.png', { type: 'image/png' }));
		masked.set('mask', new File([new Uint8Array([9, 9])], 'mask.png', { type: 'image/png' }));
		const maskedResult = await sendEditForm(masked);
		assert.equal(maskedResult.response.status, 400);
		assert.match(await maskedResult.response.text(), /mask/);
		await maskedResult.accounted();
		const multi = new FormData();
		multi.set('model', model);
		multi.set('prompt', 'two outputs');
		multi.set('n', '2');
		multi.set('image', new File([new Uint8Array([1, 2, 3])], 'ref.png', { type: 'image/png' }));
		const multiResult = await sendEditForm(multi);
		assert.equal(multiResult.response.status, 400);
		assert.match(await multiResult.response.text(), /one output image|n must be 1/);
		await multiResult.accounted();
		const transparent = new FormData();
		transparent.set('model', model);
		transparent.set('prompt', 'transparent');
		transparent.set('background', 'transparent');
		transparent.set('image', new File([new Uint8Array([1, 2, 3])], 'ref.png', { type: 'image/png' }));
		const transparentResult = await sendEditForm(transparent);
		assert.equal(transparentResult.response.status, 400);
		assert.match(await transparentResult.response.text(), /background/);
		await transparentResult.accounted();
		assert.equal(calls.length, 0);

		await reset();
		const openAiEdit = await resource('openai', 'openai-edit-model', 'edits');
		replies.set(openAiEdit.path, (res) => json(res, openAiImage));
		const twoRefs = await send(`/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
			contents: [{
				role: 'user',
				parts: [
					{ text: 'merge' },
					{ inlineData: { mimeType: 'image/png', data: 'cmVm' } },
					{ inlineData: { mimeType: 'image/png', data: 'cmVm' } },
				],
			}],
			generationConfig: { responseModalities: ['IMAGE'] },
		});
		assert.equal(twoRefs.response.status, 400);
		assert.match(await twoRefs.response.text(), /multiple reference images/);
		await twoRefs.accounted();
		const twoOutputs = await send(`/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
			contents: [{ role: 'user', parts: [{ text: 'two' }, { inlineData: { mimeType: 'image/png', data: 'cmVm' } }] }],
			generationConfig: { responseModalities: ['IMAGE'], candidateCount: 2 },
		});
		assert.equal(twoOutputs.response.status, 400);
		assert.match(await twoOutputs.response.text(), /one output image/);
		await twoOutputs.accounted();
		const streamEdit = await send(`/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`, {
			contents: [{ role: 'user', parts: [{ text: 'stream edit' }, { inlineData: { mimeType: 'image/png', data: 'cmVm' } }] }],
			generationConfig: { responseModalities: ['IMAGE'] },
		});
		assert.equal(streamEdit.response.status, 400);
		assert.match(await streamEdit.response.text(), /Streaming image conversion/);
		await streamEdit.accounted();
		assert.equal(calls.length, 0);
	});
	const perImage = JSON.stringify({ image_billing_mode: 'per_image', image: { default: 1 } });
	const perToken = JSON.stringify({ image_billing_mode: 'token', tiers: [
		{ upto: null, input_price: 0, output_price: 0, image_input_price: 0, image_output_price: 10000 },
	] });
	async function price(id: string, local: string, upstream: string | null) {
		await sql`UPDATE octafuse_gateway.moonlight_gateway_models SET pricing_profile = ${local} WHERE id = ${modelId}`;
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET billing_multiplier = 0.8 WHERE id = ${group}`;
		await sql`UPDATE octafuse_gateway.moonlight_resources SET cost_multiplier = 0.3 WHERE id = ${id}`;
		await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET upstream_pricing_profile = ${upstream} WHERE resource_id = ${id}`;
	}
	async function spent() {
		const [row] = await sql`SELECT budget_spent FROM octafuse_gateway.users WHERE id = ${user}`;
		return Number(row.budget_spent);
	}
	async function billed(path: string, body: Record<string, unknown>, cost: number | null, charge: number, status = 'success') {
		const before = await spent();
		const result = await send(path, body);
		await result.response.text().catch(() => {});
		await result.accounted();
		const requestId = result.response.headers.get('x-octafuse-request-id');
		assert.ok(requestId, String(result.response.status));
		const rows = await sql`SELECT l.status, l.charged_cost, l.output_image_count, l.upstream_attempt_count, s.*
			FROM octafuse_gateway.api_key_request_logs l JOIN octafuse_gateway.moonlight_settlements s
			ON s.request_id = l.id WHERE l.id = ${requestId}`;
		assert.equal(rows.length, 1);
		const row = rows[0];
		assert.equal(row.status, status);
		assert.equal(row.upstream_cost == null ? null : Number(row.upstream_cost), cost);
		assert.equal(Number(row.user_charge), charge);
		assert.equal(row.charged_cost, row.user_charge);
		assert.equal(row.output_image_count, status === 'error' ? 0 : 1);
		assert.equal(row.upstream_attempt_count, row.calculation_snapshot.attempts.length);
		assert.equal(await spent(), Number((before + charge).toFixed(6)));
		return row.calculation_snapshot;
	}
	await t.test('A35: independent image and token prices across native and converted requests', async () => {
		await reset();
		const target = await resource('openai', 'image-native');
		await price(target.id, perToken, perToken);
		replies.set(target.path, res => json(res, openAiImage));
		const tokens = await billed(generationPath, { ...openai, size: '1024x1024' }, 0.3, 0.8);
		assert.equal(tokens.unit, 'million_image_tokens');
		assert.equal(tokens.image.size, '1024x1024');
		assert.equal(tokens.attempts[0].imageUsage.image_output_tokens, 100);
		await price(target.id, perImage, perToken);
		const converted = await billed(geminiPath, generate, 0.3, 0.8);
		assert.equal(converted.unit, 'image');
		assert.equal(converted.attempts[0].unit, 'million_image_tokens');
		await price(target.id, perToken, perToken);
		replies.set(target.path, res => json(res, { data: openAiImage.data }));
		await billed(generationPath, { ...openai, size: '1024x1024' }, null, 0);
		replies.set(target.path, res => json(res, { error: { message: 'failed' }, usage: openAiUsage }, 400));
		await billed(generationPath, { ...openai, size: '1024x1024' }, 0.3, 0, 'error');
		assert.deepEqual(calls.map(c => c.path), Array(4).fill(target.path));
	});
	await t.test('M1: a credential matching IMAGE preserves Gemini token pricing and modality', async () => {
		await reset();
		const target = await resource('gemini', 'image-usage');
		await sql`UPDATE octafuse_gateway.providers SET api_key = 'IMAGE' WHERE id = ${target.id}`;
		await price(target.id, perToken, perToken);
		replies.set(target.streamPath, res => {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.end('data: ' + JSON.stringify(geminiImage) + '\n\n');
		});
		const snapshot = await billed(streamPath, generate, 0.3, 0.8);
		assert.equal(snapshot.attempts[0].imageUsage.image_output_tokens, 100);
	});

	await t.test('M1: Gemini late errors retain the delivered image and redact the wire key', async () => {
		await reset();
		const primary = await resource('gemini', 'late-error');
		await price(primary.id, perImage, perImage);
		replies.set(primary.streamPath, res => {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write('data: ' + JSON.stringify(geminiImage) + '\n\n');
			res.end('data: {"error":{"message":"invalid mock-key","code":503}}\n\n');
		});
		const result = await send(streamPath, generate);
		const body = await result.response.text();
		await result.accounted();
		assert.ok(body.includes(JSON.stringify(geminiImage)));
		assert.match(body, /invalid \[redacted\]/);
		const requestId = result.response.headers.get('x-octafuse-request-id');
		const [row] = await sql`SELECT l.*, s.user_charge, s.upstream_cost, s.calculation_snapshot
			FROM octafuse_gateway.api_key_request_logs l JOIN octafuse_gateway.moonlight_settlements s
			ON s.request_id = l.id WHERE l.id = ${requestId}`;
		assert.doesNotMatch(body + JSON.stringify(row), /mock-key/);
		assert.equal(row.status, 'incomplete');
		assert.equal(Number(row.user_charge), 0.8);
		assert.equal(Number(row.upstream_cost), 0.3);
	});

	await t.test('A35: exclude thought images and never replay an interrupted Gemini image', async () => {
		await reset();
		const primary = await resource('gemini', 'image-primary');
		const secondary = await resource('gemini', 'image-secondary', 'generations', 1);
		await price(primary.id, perImage, perImage);
		await price(secondary.id, perImage, perImage);
		const image = geminiImage.candidates[0].content.parts[0];
		const output = { ...geminiImage, candidates: [{ content: { parts: [{ ...image, thought: true }, image] } }] };
		replies.set(primary.path, res => json(res, output));
		const response = await billed(geminiPath, generate, 0.3, 0.8);
		assert.equal(response.attempts[0].unit, 'image');
		assert.equal(response.resourceId, primary.id);
		replies.set(primary.streamPath, res => {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write('data: ' + JSON.stringify(output) + '\n\n');
			setTimeout(() => res.destroy(), 40);
		});
		await billed(streamPath, generate, 0.3, 0.8, 'incomplete');
		assert.deepEqual(calls.map(c => c.path), [primary.path, primary.streamPath]);
		replies.set(primary.streamPath, res => {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.end('data: ' + JSON.stringify({ usageMetadata: geminiUsage }) + '\n\n');
		});
		await price(primary.id, perImage, perToken);
		replies.set(secondary.streamPath, res => {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.end('data: ' + JSON.stringify(output) + '\n\n');
		});
		const switched = await billed(streamPath, generate, 0.6, 0.8);
		assert.equal(switched.attempts.length, 2);
		assert.equal(switched.attempts[0].cost, 0.3);
		assert.deepEqual(calls.slice(2).map(c => c.path), [primary.streamPath, secondary.streamPath]);
	});

	await t.test('A14: a pending authorized image request settles once after its group is deleted', async () => {
		await reset();
		const before = await spent();
		const target = await resource('openai', 'pending-image');
		await price(target.id, perImage, perImage);
		const originalName = `${prefix}-original-name`;
		await sql`UPDATE octafuse_gateway.moonlight_gateway_groups SET name = ${originalName} WHERE id = ${group}`;
		const upstreamAccepted = Promise.withResolvers<ServerResponse>();
		replies.set(target.path, res => upstreamAccepted.resolve(res));
		const pending = send(generationPath, { ...openai, size: '1024x1024' });
		const upstreamResponse = await upstreamAccepted.promise;
		assert.equal(calls.length, 1);
		json(upstreamResponse, openAiImage);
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
		const requestId = result.response.headers.get('x-octafuse-request-id');
		const [row] = await sql`SELECT l.*, s.* FROM octafuse_gateway.api_key_request_logs l
			JOIN octafuse_gateway.moonlight_settlements s ON s.request_id = l.id WHERE l.id = ${requestId}`;
		assert.ok(row);
		assert.equal(row.gateway_group_id, null);
		assert.equal(row.calculation_snapshot.groupId, group);
		assert.equal(row.calculation_snapshot.groupName, originalName);
		assert.equal(row.calculation_snapshot.groupMultiplier, 0.8);
		assert.equal(row.calculation_snapshot.resourceId, target.id);
		assert.equal(Number(row.upstream_cost), 0.3);
		assert.equal(Number(row.user_charge), 0.8);
		assert.equal(Number(row.charged_cost), 0.8);
		assert.deepEqual(await spent(), Number((before + 0.8).toFixed(6)));
		assert.equal((await sql`SELECT id FROM octafuse_gateway.api_key_request_logs WHERE id = ${requestId}`).length, 1);
		assert.equal((await sql`SELECT request_id FROM octafuse_gateway.moonlight_settlements WHERE request_id = ${requestId}`).length, 1);
		assert.equal((await sql`SELECT id FROM octafuse_gateway.user_audit_logs WHERE request_log_id = ${requestId}`).length, 1);
		calls.length = 0;
		const next = await send(generationPath, openai);
		assert.equal(next.response.status, 403);
		await next.response.text();
		await next.accounted();
		assert.equal(calls.length, 0);
		assert.deepEqual(await spent(), Number((before + 0.8).toFixed(6)));
	});
});
