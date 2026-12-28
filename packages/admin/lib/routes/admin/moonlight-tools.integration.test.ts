import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPostgresStorageContext, s256Challenge } from '@octafuse/core';
import { createAdminApp } from '@/lib/admin-app';

const databaseUrl = process.env.MOONLIGHT_TEST_DATABASE_URL;
const issuer = 'https://gateway.example.test';
const redirect = 'http://127.0.0.1:4455/m6-callback';
const jsonHeaders = { 'content-type': 'application/json' };

test('A15: REST and MCP with key and OAuth settle independently in PostgreSQL', { skip: !databaseUrl }, async context => {
	const storage = await createPostgresStorageContext(databaseUrl!);
	assert.equal(storage.client.driver, 'postgres');
	const sql = storage.client.raw;
	const admin = createAdminApp();
	const { createProxyApp } = await import(new URL('../../../../proxy/src/app.ts', import.meta.url).href);
	const { createMockMcpUpstream } = await import(new URL('../../../../proxy/src/services/mcp/mock-upstream.ts', import.meta.url).href);
	const proxy = createProxyApp(async () => storage);
	const slug = 'm6-' + randomUUID().slice(0, 10);
	const key = 'sk-' + randomUUID();
	const settings = ['MCP_OAUTH_ISSUER', 'WEB_SEARCH_ACTIVE', 'WEB_SEARCH_CATALOG'];
	const original = await sql`SELECT * FROM octafuse_gateway.system_config WHERE key IN ${sql(settings)}`;
	context.after(async () => {
		try {
			await sql.begin(async tx => {
				await tx`DELETE FROM octafuse_gateway.system_config WHERE key IN ${tx(settings)}`;
				if (original.length) await tx`INSERT INTO octafuse_gateway.system_config ${tx(original)}`;
				await tx`DELETE FROM octafuse_gateway.mcp_servers WHERE slug = ${slug}`;
				await tx`DELETE FROM octafuse_gateway.oauth_authorization_requests WHERE client_id IN
					(SELECT client_id FROM octafuse_gateway.oauth_clients WHERE client_name = ${slug})`;
				await tx`DELETE FROM octafuse_gateway.oauth_clients WHERE client_name = ${slug}`;
				await tx`DELETE FROM octafuse_gateway.oauth_apps WHERE slug = ${slug}`;
				await tx`DELETE FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${slug}`;
				await tx`DELETE FROM octafuse_gateway.user_audit_logs WHERE user_id = ${slug}`;
				await tx`DELETE FROM octafuse_gateway.users WHERE id = ${slug}`;
			});
		} finally { await sql.end(); }
	});
	await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max) VALUES (${slug}, ${slug + '@example.test'}, 1)`;
	await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id) VALUES (${slug}, ${key}, ${slug})`;
	async function manage(path: string, body?: object, method = body ? 'POST' : 'GET') {
		const response = await admin.request('/admin/' + path, {
			method, headers: jsonHeaders, body: JSON.stringify(body),
		}, { STORAGE_CONTEXT: storage, ADMIN_IDENTITY: { type: 'api_key', id: slug, keyId: slug,
			permissions: ['rest.write', 'mcp.write', 'config.write'] } });
		const result = await response.json() as { success: boolean; data: Record<string, any>; message?: string };
		assert.ok(response.ok && result.success, path + ' ' + result.message);
		return result.data;
	}
	const upstream = createMockMcpUpstream();
	const failed = createMockMcpUpstream({ isError: true });
	let fail = false;
	let searches = 0;
	const url = 'https://mcp.example.test/mcp';
	context.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit) => {
		if (String(input) === url) return (fail ? failed : upstream).fetchImpl(input, init);
		assert.equal(String(input), 'https://api.bochaai.com/v1/web-search');
		searches++;
		return fail ? Response.json({ message: 'unavailable' }, { status: 500 }) :
			Response.json({ code: 200, data: { webPages: { value: [] } } });
	});
	const pricing = { v: 2, standard: 0.01, chargedFactor: 1.2, meteredFactor: 0.8 };
	await manage('rest-services', { changes: [
		{ key: 'WEB_SEARCH_CATALOG', value: JSON.stringify({ bocha: { apiKey: slug, pricing } }) },
		{ key: 'WEB_SEARCH_ACTIVE', value: 'bocha' },
	] }, 'PUT');
	await manage('config', { key: 'MCP_OAUTH_ISSUER', value: issuer }, 'PUT');
	await manage('oauth/apps', { name: slug, slug, redirect_uris: [redirect] });
	const server = await manage('mcp-servers', { name: slug, slug, url, pricing: { prices: { standard: 0.02, metered: 0.01, charged: 0.03 } } });
	const path = 'mcp-servers/' + server.id;
	await manage(path + '/sync', {});
	const [item] = (await manage(path)).items;
	await manage(path + '/items/status', { ids: [item.id], status: 'enabled' });
	const auth = (credential: string) => ({ ...jsonHeaders, Authorization: 'Bearer ' + credential });
	const search = (credential: string) => proxy.request('/v1/tools/web-search', {
		method: 'POST', headers: auth(credential), body: JSON.stringify({ query: 'test' }),
	});
	assert.equal((await search('invalid')).status, 401);
	assert.equal((await search(key)).status, 200);
	fail = true;
	assert.equal((await search(key)).status, 502);
	fail = false;
	const rpc = (credential: string, method: string, params: object = {}) => proxy.request('/mcp/' + slug, {
		method: 'POST', headers: { ...auth(credential), accept: 'application/json, text/event-stream' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	});
	const init = await rpc(key, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: slug, version: '1' } });
	assert.ok((await init.json()).result.capabilities.tools);
	const [tool] = (await (await rpc(key, 'tools/list')).json()).result.tools;
	assert.equal(tool.name, slug + '__echo');
	const call = (credential: string) => rpc(credential, 'tools/call', { name: tool.name, arguments: {} });
	assert.equal((await (await call(key)).json()).result._meta.octafuse.charged, 0.03);

	const form = (endpoint: string, fields: Record<string, string>) => proxy.request('/oauth/' + endpoint, {
		method: 'POST', body: new URLSearchParams(fields),
	});
	const registration = await proxy.request('/oauth/register', { method: 'POST', headers: jsonHeaders,
		body: JSON.stringify({ client_name: slug, redirect_uris: [redirect] }) });
	assert.equal(registration.status, 201);
	const { client_id } = await registration.json();
	const verifier = randomUUID() + randomUUID();
	const params = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: 'code', state: slug,
		code_challenge: await s256Challenge(verifier), code_challenge_method: 'S256', resource: issuer + '/mcp' });
	const authorization = await proxy.request('/oauth/authorize?' + params);
	assert.equal(authorization.status, 302);
	const consent = new URL(authorization.headers.get('location'));
	assert.equal(consent.origin, issuer);
	const approval = await form('consent', { request_id: consent.searchParams.get('request_id')!, decision: 'approve', api_key: key });
	assert.equal(approval.status, 303);
	const callback = new URL(approval.headers.get('location'));
	assert.equal(callback.searchParams.get('state'), slug);
	const exchange = await form('token', { grant_type: 'authorization_code', client_id, redirect_uri: redirect,
		code: callback.searchParams.get('code')!, code_verifier: verifier });
	assert.equal(exchange.status, 200);
	const tokens = await exchange.json();
	assert.equal((await search(tokens.access_token)).status, 403);
	assert.equal((await (await call(tokens.access_token)).json()).result.content[0].text, 'ok');
	const rotated = await form('token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id });
	assert.equal(rotated.status, 200);
	const next = await rotated.json();
	assert.equal((await call(tokens.access_token)).status, 401);
	fail = true;
	assert.equal((await (await call(next.access_token)).json()).result.isError, true);
	assert.equal((await form('revoke', { token: next.refresh_token, client_id })).status, 200);
	assert.equal((await call(next.access_token)).status, 401);
	assert.equal(searches, 2);
	assert.equal(upstream.calls.filter((c: { method: string }) => c.method === 'tools/call').length, 2);
	assert.equal(failed.calls.filter((c: { method: string }) => c.method === 'tools/call').length, 1);
	const logs = await sql`SELECT * FROM octafuse_gateway.api_key_request_logs WHERE user_id = ${slug}`;
	assert.equal(logs.length, 5);
	for (const [model, status, oauth, standard, metered, charged] of [
		['tool:web-search', 'success', false, 0.01, 0.008, 0.012], ['tool:web-search', 'error', false, 0, 0, 0],
		['mcp:' + slug + '/echo', 'success', false, 0.02, 0.01, 0.03],
		['mcp:' + slug + '/echo', 'success', true, 0.02, 0.01, 0.03],
		['mcp:' + slug + '/echo', 'error', true, 0, 0, 0],
	] as const) {
		const row = logs.find(log => log.model_id === model && log.status === status && Boolean(log.oauth_access_token_id) === oauth);
		assert.ok(row, model + ' ' + status);
		assert.equal(row.api_key_id, oauth ? null : slug);
		assert.deepEqual([row.standard_cost, row.metered_cost, row.charged_cost].map(Number), [standard, metered, charged]);
	}
	const [user] = await sql`SELECT budget_spent FROM octafuse_gateway.users WHERE id = ${slug}`;
	assert.equal(Number(user.budget_spent), 0.072);
});
