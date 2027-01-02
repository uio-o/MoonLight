import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { normalizeManagementUrl, normalizeUpstreamUrl } from '../../discovery-input';
import { readKeyPages, type DiscoveryItem } from './discovery-client';
import { newApiFixture } from '../../routes/admin/new-api-fixture';
import { discoverNewApi } from './new-api-discovery';
import { refreshSub2Api } from './sub2api-discovery';

test('New API preserves both pages when optional groups are missing, empty or malformed', async t => {
	const { close, base, tokens, legacyToken, state } = await newApiFixture();
	t.after(close);
	state.fault = 'mixedGroups';
	const result = await discoverNewApi(base, tokens[0], null);
	const keys = result.items.filter(item => item.kind === 'key');
	assert.equal(keys.length, 101);
	assert.deepEqual(keys.slice(0, 13).map(item => item.metadata.autoGroupsState), [
		'unknown', 'known', 'known', 'known', 'unknown', 'unknown', 'unknown', 'unknown',
		'unknown', 'unknown', 'unknown', 'unknown', 'known',
	]);
	assert.equal(keys[0].metadata.modelLimits, '');
	assert.equal(result.items.find(item => item.kind === 'group' && item.external_id === 'team / A')?.metadata.name, 'team / A');
	assert.deepEqual(keys[12].metadata.autoGroups, ['team / A', 'vip']);
	assert.equal(keys[100].metadata.autoGroupsState, 'unknown');
	for (const key of keys) if (key.metadata.autoGroupsState === 'unknown') assert.deepEqual(key.metadata.autoGroups, []);
	state.fault = '';
	const legacy = await discoverNewApi(base, legacyToken, '1', '1');
	assert.equal(legacy.items.find(item => item.kind === 'key')?.metadata.autoGroupsState, 'known');
});

for (const [fault, code] of Object.entries({ keyBusiness: 'fetchFailed', keyExpired: 'access', keyForbidden: 'forbidden',
	keyUnsupported: 'unsupported', keyMalformed: 'invalid', groupsDrift: 'drift' })) {
	test('New API distinguishes ' + fault + ' on page two', async t => {
		const { close, base, tokens, state } = await newApiFixture();
		t.after(close);
		state.fault = fault;
		await assert.rejects(discoverNewApi(base, tokens[0], null), { code, scope: fault === 'groupsDrift' ? 'key.1' : 'keys.page.2' });
	});
}

test('management URLs remove supported Sub2API API prefixes', () => {
	assert.equal(normalizeManagementUrl('https://sub.example/api/v1/'), 'https://sub.example');
	assert.equal(normalizeManagementUrl('https://sub.example/v1'), 'https://sub.example');
	assert.equal(normalizeManagementUrl('https://v1'), 'https://v1');
	assert.equal(normalizeUpstreamUrl('https://sub.example/openai/v1/'), 'https://sub.example/openai/v1');
	assert.equal(normalizeManagementUrl('https://sub.example/console/'), 'https://sub.example/console');
});

test('key pagination accepts a stable upstream-clamped page size and rejects drift', async () => {
	const calls: number[] = [];
	const read = async (path: string) => {
		const page = Number(new URL('https://local' + path).searchParams.get('p'));
		calls.push(page);
		const ids = page === 1 ? ['9', '8'] : ['7'];
		return { page, page_size: 2, total: 3, items: ids.map(external_id => ({ external_id })) };
	};
	const project = (raw: unknown): DiscoveryItem => ({ kind: 'key', external_id: (raw as { external_id: string }).external_id,
		scope: '', group_key: null, metadata: {} });
	assert.deepEqual((await readKeyPages(read, 'new_api', project)).map(item => item.external_id), ['9', '8', '7']);
	assert.deepEqual(calls, [1, 2]);
	await assert.rejects(readKeyPages(async path => {
		const page = Number(new URL('https://local' + path).searchParams.get('p'));
		const ids = page === 1 ? ['9', '8'] : ['7'];
		return { page, page_size: page === 1 ? 2 : 1, total: 3, items: ids.map(external_id => ({ external_id })) };
	}, 'new_api', project), /drift/);
});

test('Sub2API refresh preserves a reusable refresh token when rotation is omitted', async t => {
	const requests: string[] = [];
	const server = createServer((request, response) => {
		let body = '';
		request.on('data', chunk => { body += chunk; });
		request.on('end', () => {
			requests.push(body);
			response.writeHead(200, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify({ code: 0, data: { access_token: 'access-token-new' } }));
		});
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections(); server.close(); });
	const address = server.address();
	assert.ok(address && typeof address !== 'string');
	const result = await refreshSub2Api('http://127.0.0.1:' + address.port, 'refresh-token-valid');
	assert.deepEqual(result, { token: 'access-token-new', refresh: 'refresh-token-valid' });
	assert.deepEqual(requests, ['{"refresh_token":"refresh-token-valid"}']);
});
