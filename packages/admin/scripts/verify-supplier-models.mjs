// Requires a disposable, migrated PostgreSQL database and a standalone Admin build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import postgres from 'postgres';
import { supplierModelsFixture } from '../lib/routes/admin/supplier-models-fixture.ts';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const database = process.env.MOONLIGHT_TEST_DATABASE_URL;
assert.ok(database && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(database).hostname));
const origin = 'http://127.0.0.1:18486';
const username = 'fixture-' + randomUUID();
const passphrase = randomUUID();
const messages = JSON.parse(readFileSync(new URL('../messages/zh.json', import.meta.url), 'utf8'));
const { supplier: labels, discovery } = messages.providers;
const common = messages.common;
const sql = postgres(database);
const fixture = await supplierModelsFixture();
const { base, keys, calls, state } = fixture;
const server = spawn(process.execPath, ['.next/standalone/packages/admin/node-server.mjs'], {
	cwd: new URL('../', import.meta.url),
	env: { NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: '18486', DATABASE_URL: database,
		ADMIN_USERNAME: username, ADMIN_PASSWORD: passphrase, CATALOG_BASE_URL: 'http://127.0.0.1:18487' },
	stdio: 'ignore',
});
let browser;
try {
	let ready = false;
	for (let attempt = 0; attempt < 60 && !ready; attempt++) {
		assert.equal(server.exitCode, null, 'Admin failed to start');
		ready = await fetch(origin + '/gateway/providers').then(response => response.ok, () => false);
		if (!ready) await pause(250);
	}
	assert.ok(ready, 'Admin did not become ready');
	browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
		args: process.env.CHROMIUM_ARGS?.split(' ').filter(Boolean) ?? [] });
	const context = await browser.newContext({ baseURL: origin, reducedMotion: 'reduce', viewport: { width: 1280, height: 880 } });
	await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
	await context.addCookies([{ name: 'NEXT_LOCALE', value: 'zh', url: origin }]);
	const page = await context.newPage();
	page.setDefaultTimeout(10000);
	const api = async (path, data, status = 200) => {
		const response = await context.request.fetch('/api/' + path, { method: data ? 'POST' : 'GET', data, headers: { Origin: origin } });
		assert.equal(response.status(), status, path);
		return (await response.json()).data;
	};
	await api('auth/login', { username, password: passphrase });
	const site = randomUUID();
	const legacy = randomUUID();
	const legacyAccount = randomUUID();
	const legacyKey = randomUUID();
	const gatewayGroup = randomUUID();
	const gateway = randomUUID();
	const name = '模型发现夹具 ' + site.slice(0, 8);
	const oldName = '旧供应商夹具 ' + legacy.slice(0, 8);
	const root = 'admin/moonlight/sites/';
	const endpoints = { openai: { base: base + '/openai/v1' }, anthropic: { base: base + '/anthropic' },
		gemini: { base: base + '/gemini/v1beta/models' }, dashscope: { base: base + '/dashscope' } };
	await api('admin/providers', { id: site, name, kind: '__custom__', status: 'active', resource_only: true, endpoints });
	await api('admin/providers', { id: legacy, name: oldName, kind: '__custom__', status: 'active', api_key: keys[0], endpoints });
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts (id, provider_id, name, account_kind) VALUES (${legacyAccount}, ${legacy}, '旧账号', 'custom')`;
	await sql`INSERT INTO octafuse_gateway.moonlight_resources (id, supplier_account_id, external_id, name, credential_ref)
		VALUES (${legacyKey}, ${legacyAccount}, ${legacyKey}, '旧资源', ${legacy})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models (id, name) VALUES (${gateway}, ${'夹具网关模型 ' + gateway.slice(0, 8)})`;
	const oldMap = await api(root + legacy + '/resources/' + legacyKey + '/mappings', { gateway_model_id: gateway,
		upstream_model_name: '旧手动模型', upstream_protocol: 'openai', enabled: true }, 201);

	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups (id, name) VALUES (${gatewayGroup}, ${'旧路由组 ' + gatewayGroup.slice(0, 8)})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_group_models (gateway_group_id, gateway_model_id) VALUES (${gatewayGroup}, ${gateway})`;
	await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources (gateway_group_id, resource_id) VALUES (${gatewayGroup}, ${legacyKey})`;

	await page.goto('/gateway/providers/' + site + '/keys');
	const keyPanel = page.getByRole('region', { name: labels.keyManagerTitle, exact: true });
	const form = keyPanel.locator('form.provider-credentials');
	for (const [index, key] of keys.entries()) {
		await keyPanel.getByRole('button', { name: labels.addKey, exact: true }).click();
		await form.locator('input').first().fill('调用 Key ' + (index + 1));
		await form.getByLabel(labels.secret, { exact: true }).fill(key);
		const saved = page.waitForResponse(response => response.url().endsWith(root + site + '/resources') && response.request().method() === 'POST');
		await form.getByRole('button', { name: common.save, exact: true }).click();
		assert.equal((await saved).status(), 201);
		await form.waitFor({ state: 'hidden' });
	}
	const supplier = await api(root + site);
	const [keyA, keyB] = supplier.resources;
	assert.equal(supplier.accounts.length, 1);
	assert.deepEqual(supplier.groups, []);
	assert.ok(supplier.resources.every(resource => resource.upstream_group_id === null));
	console.log('zh 1280: created two calling keys without a pre-existing account or group');

	const openKeys = () => page.goto('/gateway/providers/' + site + '/keys');
	const readFromRow = keyPanel.getByRole('button', { name: labels.readModels, exact: true }).first();
	await readFromRow.click();
	const keyPagePicker = keyPanel.getByRole('combobox', { name: labels.resourceMappings, exact: true });
	await keyPagePicker.waitFor();
	assert.equal(await keyPagePicker.inputValue(), keyA.id);
	assert.deepEqual(await keyPanel.getByRole('combobox', { name: labels.catalogEndpoint, exact: true }).locator('option').allTextContents(),
		['openai', 'anthropic', 'gemini']);
	assert.equal(calls.length, 0);
	for (const protocol of ['anthropic', 'gemini']) {
		await sql`UPDATE octafuse_gateway.providers SET endpoints = ${JSON.stringify({ [protocol]: endpoints[protocol] })} WHERE id = ${site}`;
		await openKeys();
		const submitted = page.waitForResponse(response => response.url().endsWith(root + site + '/resources/' + keyA.id + '/discovery') &&
			response.request().method() === 'POST');
		await readFromRow.click();
		const response = await submitted;
		assert.equal(response.status(), 200);
		assert.equal(response.request().postDataJSON().protocol, protocol);
		await keyPanel.getByText(new RegExp(' · ' + protocol + ' · .* · 3')).waitFor();
		assert.deepEqual(calls.splice(0), [false, true].map(next => ({ protocol, key: 0, next })));
	}
	await sql`UPDATE octafuse_gateway.providers SET endpoints = ${JSON.stringify(endpoints)} WHERE id = ${site}`;
	console.log('zh 1280: custom key rows open the multi-protocol picker and directly read single Anthropic and Gemini catalogs');

	const openMappings = async providerName => {
		await page.goto('/gateway/providers');
		const card = page.locator('article.provider-account').filter({ hasText: providerName });
		const editPrefix = messages.providers.card.editProvider.split('{name}')[0];
		await card.getByRole('button', { name: editPrefix }).press('Enter');
		const dialog = page.getByRole('dialog');
		await dialog.getByRole('tab', { name: labels.mappingTab, exact: true }).click();
		await dialog.getByRole('combobox', { name: labels.resourceMappings, exact: true }).waitFor();
		return dialog;
	};
	let dialog = await openMappings(name);
	const selectKey = id => dialog.getByRole('combobox', { name: labels.resourceMappings, exact: true }).selectOption(id);
	const candidateOptions = () => dialog.getByRole('combobox', { name: labels.candidates, exact: true }).locator('option');
	const protocolRow = protocol => dialog.locator('li').filter({ has: page.locator('strong').filter({ hasText: new RegExp('^' + protocol + '$') }) }).first();
	const fetchModels = async (id, protocol) => {
		const button = dialog.getByRole('button', { name: labels.readModels, exact: true });
		await dialog.getByRole('combobox', { name: labels.catalogEndpoint, exact: true }).selectOption(protocol);
		const submitted = page.waitForResponse(response => response.url().endsWith(root + site + '/resources/' + id + '/discovery') && response.request().method() === 'POST');
		await button.click();
		const response = await submitted;
		assert.equal(response.status(), 200);
		const body = response.request().postDataJSON();
		assert.equal(body.protocol, protocol);
		assert.deepEqual(Object.keys(body).sort(), ['endpoint_version', 'protocol', 'request_id', 'version']);
		await page.waitForFunction(label => [...document.querySelectorAll('button')].some(button => button.textContent === label && !button.matches(':disabled')), labels.readModels);
	};
	await selectKey(keyA.id);
	assert.match(await protocolRow('dashscope').innerText(), new RegExp(discovery.unsupported));
	assert.equal(await dialog.getByRole('button', { name: labels.addGroup, exact: true }).count(), 0);
	await fetchModels(keyA.id, 'openai');
	await fetchModels(keyA.id, 'anthropic');
	await fetchModels(keyA.id, 'gemini');
	assert.deepEqual(calls.splice(0), [
		{ protocol: 'openai', key: 0, next: false }, { protocol: 'anthropic', key: 0, next: false }, { protocol: 'anthropic', key: 0, next: true },
		{ protocol: 'gemini', key: 0, next: false }, { protocol: 'gemini', key: 0, next: true },
	]);
	const shared = (await candidateOptions().allTextContents()).filter(option => option.startsWith('shared-model '));
	assert.equal(shared.length, 3);
	assert.ok(shared.some(option => option.includes('/anthropic/v1/models')));
	assert.ok(shared.some(option => option.includes('/gemini/v1beta/models')));
	await dialog.getByRole('combobox', { name: common.model, exact: true }).selectOption(gateway);
	const options = await candidateOptions().allTextContents();
	const choice = options.findIndex(option => option.startsWith('shared-model · anthropic'));
	assert.ok(choice > 0);
	await dialog.getByRole('combobox', { name: labels.candidates, exact: true }).selectOption({ index: choice });
	await dialog.getByRole('button', { name: labels.confirmMapping, exact: true }).click();
	await dialog.getByText(labels.confirmedMappings.replace('{count}', '1'), { exact: true }).waitFor();
	const mappingsPath = root + site + '/resources/' + keyA.id + '/mappings';
	const [saved] = (await api(mappingsPath)).mappings;
	assert.equal(saved.upstream_protocol, 'anthropic');
	assert.equal(saved.upstream_model_name, 'shared-model');
	console.log('zh 1280: three catalog contracts, same-name sources and explicit mapping save');

	await selectKey(keyB.id);
	await fetchModels(keyB.id, 'openai');
	await fetchModels(keyB.id, 'anthropic');
	await protocolRow('anthropic').getByRole('alert').waitFor();
	assert.match(await protocolRow('anthropic').innerText(), new RegExp(discovery.access));
	assert.ok((await candidateOptions().allTextContents()).some(option => option.startsWith('second-only ')));
	assert.ok(!(await candidateOptions().allTextContents()).some(option => option.includes('anthropic-first') || option.includes('removed-model')));
	assert.deepEqual(calls.splice(0), [{ protocol: 'openai', key: 1, next: false }, { protocol: 'anthropic', key: 1, next: false }]);
	assert.deepEqual((await api(root + site + '/resources/' + keyB.id + '/mappings')).mappings, []);
	await page.setViewportSize({ width: 390, height: 880 });
	await page.reload();
	dialog = await openMappings(name);
	await selectKey(keyA.id);
	state.denied = true;
	await fetchModels(keyA.id, 'anthropic');
	assert.match(await protocolRow('anthropic').innerText(), new RegExp(discovery.stale));
	assert.ok((await candidateOptions().allTextContents()).some(option => option.includes('anthropic-first')));
	state.denied = false;
	await fetchModels(keyA.id, 'anthropic');
	assert.equal(await protocolRow('anthropic').getByRole('alert').count(), 0);
	state.changed = true;
	await fetchModels(keyA.id, 'openai');
	const delta = labels.catalogDifference.replace('{added}', '1').replace('{removed}', '1');
	await protocolRow('openai').getByText(delta, { exact: true }).click();
	await protocolRow('openai').getByText('added-model', { exact: false }).waitFor();
	assert.ok((await candidateOptions().allTextContents()).every(option => !option.includes('removed-model')));
	assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
	assert.equal((await api(mappingsPath)).mappings[0].id, saved.id);
	console.log('zh 390: two permission scopes, old snapshot on denial, retry, diff and persisted mapping');
	await selectKey(keyB.id);
	await dialog.getByRole('combobox', { name: common.model, exact: true }).selectOption(gateway);
	await dialog.getByRole('textbox', { name: labels.upstreamModel, exact: true }).fill('manual-override-model');
	await dialog.getByRole('button', { name: labels.confirmMapping, exact: true }).click();
	await dialog.getByText(labels.confirmedMappings.replace('{count}', '1'), { exact: true }).waitFor();
	assert.equal((await api(root + site + '/resources/' + keyB.id + '/mappings')).mappings[0].upstream_model_name, 'manual-override-model');
	assert.deepEqual((await api(root + site)).groups, []);
	console.log('zh 390: manual model mapping saved after unsupported discovery, with no group created');


	dialog = await openMappings(oldName);
	await dialog.getByText('旧手动模型', { exact: true }).waitFor();
	await dialog.getByRole('tab', { name: messages.providers.modal.basicInfo, exact: true }).click();
	await dialog.getByLabel(messages.providers.modal.nameRequired, { exact: true }).fill(oldName + ' 改名');
	const patched = page.waitForResponse(response => response.url().endsWith('admin/providers/' + legacy) && response.request().method() === 'PATCH');
	await dialog.getByRole('button', { name: common.save, exact: true }).click();
	const result = await patched;
	assert.equal(result.status(), 200);
	assert.ok(!Object.hasOwn(result.request().postDataJSON(), 'api_key'));
	dialog = await openMappings(oldName + ' 改名');
	await dialog.getByText('旧手动模型', { exact: true }).waitFor();
	assert.ok((await api('admin/providers/' + legacy + '/api-key')).api_key === keys[0]);
	assert.equal((await api(root + legacy)).resources[0].id, legacyKey);
	const [legacyMapping] = (await api(root + legacy + '/resources/' + legacyKey + '/mappings')).mappings;
	assert.equal(legacyMapping.id, oldMap.id);
	assert.deepEqual(legacyMapping.groups.map(group => group.id), [gatewayGroup]);
	const visibleText = await dialog.innerText();
	assert.ok(keys.every(key => !visibleText.includes(key)));
	console.log('zh 390: legacy key, resource and mapping IDs, and route reference survived edit and reload');
} finally {
	server.kill();
	fixture.close();
	await browser?.close();
	await sql.end();
}
