import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

// Synthetic calls are logged by key index, without credential headers or query values.
export async function supplierModelsFixture() {
	const keys: string[] = [randomUUID(), randomUUID()];
	const state = { changed: false, empty: false, denied: false, repeated: false, transient: 0, bearer: false };
	const calls: { protocol: string; key: number; next: boolean }[] = [];
	const server = createServer((request, response) => {
		const url = new URL(request.url!, 'http://localhost');
		const send = (status: number, body: object) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
		const token = request.headers.authorization?.replace(/^Bearer /, '');
		if (request.method !== 'GET' || request.headers['new-api-user'] || request.headers.cookie) return send(400, {});
		switch (url.pathname) {
			case '/openai/v1/models': {
				const key = keys.indexOf(token ?? '');
				calls.push({ protocol: 'openai', key, next: false });
				if (key < 0 || request.headers['x-api-key']) return send(403, {});
				const models = key === 1 ? ['shared-model', 'second-only'] : state.empty ? [] :
					['shared-model', 'shared-model', state.changed ? 'added-model' : 'removed-model'];
				return send(200, { data: models.map(id => ({ id })) });
			}
			case '/anthropic/v1/models': {
				const key = keys.indexOf(String(request.headers['x-api-key']));
				const next = url.searchParams.has('after_id');
				calls.push({ protocol: 'anthropic', key, next });
				if (token || request.headers['anthropic-version'] !== '2023-06-01' || key !== 0 || state.denied) return send(403, {});
				if (next && state.transient > 0) {
					state.transient--;
					return send(503, {});
				}
				if (next && url.searchParams.get('after_id') !== 'anthropic-first') return send(400, {});
				const more = !next || state.repeated;
				return send(200, { data: [{ id: 'shared-model' }, { id: more ? 'anthropic-first' : 'anthropic-second' }],
					has_more: more, last_id: more ? 'anthropic-first' : 'anthropic-second' });
			}
			case '/gemini/v1beta/models': {
				const key = keys.indexOf((state.bearer ? token : url.searchParams.get('key')) ?? '');
				const next = url.searchParams.has('pageToken');
				calls.push({ protocol: 'gemini', key, next });
				if (key !== 0 || (state.bearer ? url.searchParams.has('key') : Boolean(token))) return send(403, {});
				if (next && url.searchParams.get('pageToken') !== 'next+/=') return send(400, {});
				return send(200, { models: [{ name: 'models/shared-model' }, { name: next ? 'models/gemini-second' : 'models/gemini-first' }],
					...(!next && { nextPageToken: 'next+/=' }) });
			}
			default:
				calls.push({ protocol: 'unexpected', key: -1, next: false });
				return send(404, {});
		}
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	return { base: 'http://127.0.0.1:' + address.port, keys, calls, state, close: () => server.close() };
}
