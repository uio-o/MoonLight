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
	const legacy = randomUUID();
	const legacyAccount = randomUUID();
	const legacyKey = randomUUID();
	const gatewayGroup = randomUUID();
	const gateway = randomUUID();
	const name = '模型发现夹具 ' + gateway.slice(0, 8);
	const oldName = '旧供应商夹具 ' + legacy.slice(0, 8);
	const root = 'admin/moonlight/sites/';
	const endpoints = { openai: { base: base + '/openai/v1' }, anthropic: { base: base + '/anthropic' },
		gemini: { base: base + '/gemini/v1beta/models' }, dashscope: { base: base + '/dashscope' } };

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

	await page.goto('/gateway/providers');
	await page.getByRole('button', { name: messages.providers.addCard.title, exact: true }).click();
	const editor = page.getByRole('dialog');
	const modal = messages.providers.modal;
	const basicTab = editor.getByRole('tab', { name: modal.basicInfo, exact: true });
	const endpointsTab = editor.getByRole('tab', { name: modal.endpointSettings, exact: true });
	const keysTab = editor.getByRole('tab', { name: labels.title, exact: true });
	await editor.getByLabel(modal.kindRequired, { exact: true }).selectOption('__custom__');
	await editor.getByLabel(modal.nameRequired, { exact: true }).fill(name);
	await editor.getByRole('checkbox', { name: modal.enableSite, exact: true }).check();
	await basicTab.press('ArrowRight');
	assert.equal(await endpointsTab.getAttribute('aria-selected'), 'true');
	for (const [protocol, label] of [['openai', 'openaiOptional'], ['anthropic', 'anthropicOptional'], ['gemini', 'geminiOptional'], ['dashscope', 'dashscopeOptional']]) {
		await editor.getByRole('checkbox', { name: modal[label], exact: true }).check();
		await editor.getByRole('group', { name: modal[label], exact: true }).getByLabel(modal.baseUrl, { exact: true }).fill(endpoints[protocol].base);
	}
	const created = page.waitForResponse(response => response.url().endsWith('/api/admin/providers') && response.request().method() === 'POST');
	await editor.getByRole('button', { name: common.create, exact: true }).click();
	const createResponse = await created;
	assert.ok(createResponse.ok());
	const site = createResponse.request().postDataJSON().id;
	assert.equal(new URL(page.url()).pathname, '/gateway/providers');
	assert.equal(context.pages().length, 1);
	await editor.getByRole('tab', { name: labels.title, selected: true }).waitFor();
	const form = editor.locator('form.provider-credentials');
	const keyName = form.getByLabel(common.name, { exact: true });
	const keyField = form.getByLabel(labels.secret, { exact: true });
	await editor.getByRole('button', { name: labels.addKey, exact: true }).click();
	await keyName.fill('调用 Key 1');
	await keyField.fill(keys[0]);
	const keyBoxes = async () => Promise.all([keyName.boundingBox(), keyField.boundingBox()]);
	const [wideName, wideKey] = await keyBoxes();
	assert.equal(wideName.y, wideKey.y);
	assert.equal(wideName.height, wideKey.height);
	await endpointsTab.click();
	const firstBase = editor.getByRole('group', { name: modal.openaiOptional, exact: true }).getByLabel(modal.baseUrl, { exact: true });
	await firstBase.fill(endpoints.openai.base + '/');
	await keysTab.click();
	await editor.getByRole('button', { name: labels.saveEndpointsAndContinue, exact: true }).click();
	await editor.getByRole('button', { name: labels.saveEndpointsAndContinue, exact: true }).waitFor({ state: 'hidden' });
	assert.equal(await keyName.inputValue(), '调用 Key 1');
	assert.equal(await keyField.inputValue(), keys[0]);
	await keyName.press('Escape');
	await page.getByRole('alertdialog').getByRole('button', { name: common.cancel, exact: true }).click();
	assert.equal(await keyName.inputValue(), '调用 Key 1');
	const createdKey = () => page.waitForResponse(response => response.url().endsWith(root + site + '/resources') && response.request().method() === 'POST');
	const firstKey = createdKey();
	await form.getByRole('button', { name: labels.saveAndAddKey, exact: true }).click();
	assert.equal((await firstKey).status(), 201);
	await editor.getByText(labels.keySaved.replace('{name}', '调用 Key 1'), { exact: true }).waitFor();
	assert.equal(await keyName.inputValue(), '');
	assert.equal(await keyField.inputValue(), '');
	await page.waitForFunction(input => document.activeElement === input, await keyName.elementHandle());
	await page.setViewportSize({ width: 320, height: 880 });
	const [narrowName, narrowKey] = await keyBoxes();
	assert.equal(narrowName.x, narrowKey.x);
	assert.ok(narrowKey.y > narrowName.y);
	assert.ok(await editor.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
	await keyName.fill('重复 Key');
	await keyField.fill(keys[0]);
	const duplicateKey = createdKey();
	await keyField.press('Enter');
	assert.equal((await duplicateKey).status(), 409);
	await editor.getByRole('alert').filter({ hasText: labels.duplicateCredential }).waitFor();
	assert.equal(await keyName.inputValue(), '重复 Key');
	assert.equal(await keyField.inputValue(), keys[0]);
	await keyName.fill('调用 Key 2');
	await keyField.fill(keys[1]);
	const secondKey = createdKey();
	await keyField.press('Enter');
	assert.equal((await secondKey).status(), 201);
	await form.waitFor({ state: 'hidden' });
	const keyRow = editor.locator('div.border-t').filter({ has: page.getByText('调用 Key 2', { exact: true }) });
	await keyRow.getByRole('button', { name: labels.edit, exact: true }).click();
	await form.getByRole('button', { name: labels.changeKey, exact: true }).click();
	await keyField.fill(keys[0]);
	await form.getByRole('button', { name: labels.cancelKeyChange, exact: true }).click();
	await form.getByRole('button', { name: labels.changeKey, exact: true }).click();
	assert.equal(await keyField.inputValue(), '');
	await form.getByRole('button', { name: common.cancel, exact: true }).click();
	await form.waitFor({ state: 'hidden' });
	assert.equal(new URL(page.url()).pathname, '/gateway/providers');
	assert.equal(context.pages().length, 1);
	console.log('zh 1280/320: first save, endpoint draft, two Keys, keyboard validation, duplicate retry, alignment and canceled replacement in one supplier dialog');
	await page.setViewportSize({ width: 1280, height: 880 });
	await page.goto('/gateway/providers/' + site + '/keys');
	const keyPanel = page.getByRole('region', { name: labels.keyManagerTitle, exact: true });
	const supplier = await api(root + site);
	const keyA = supplier.resources.find(resource => resource.name === '调用 Key 1');
	const keyB = supplier.resources.find(resource => resource.name === '调用 Key 2');
	assert.ok(keyA && keyB);
	assert.equal(supplier.accounts.length, 1);
	assert.deepEqual(supplier.groups, []);
	assert.ok(supplier.resources.every(resource => resource.upstream_group_id === null));
	console.log('zh 1280: created two calling keys without a pre-existing account or group');

	const openKeys = () => page.goto('/gateway/providers/' + site + '/keys');
	const readFromRow = keyPanel.locator('div.border-t').filter({ has: page.getByText('调用 Key 1', { exact: true }) })
		.getByRole('button', { name: labels.readModels, exact: true });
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
		const [response] = await Promise.all([
			page.waitForResponse(response => response.url().endsWith(root + site + '/resources/' + keyA.id + '/discovery') && response.request().method() === 'POST'),
			readFromRow.click(),
		]);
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
		if (providerName.startsWith(oldName)) await card.getByRole('button', { name: editPrefix }).press('Enter');
		else await card.getByRole('button', { name: labels.keyManager, exact: true }).press('Enter');
		assert.equal(new URL(page.url()).pathname, '/gateway/providers');
		assert.equal(context.pages().length, 1);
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
	const gatewaySearch = dialog.getByRole('searchbox', { name: labels.searchGatewayModels, exact: true });
	await gatewaySearch.fill('夹具网关模型 ' + gateway.slice(0, 8));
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
	const mappingSearch = dialog.getByRole('searchbox', { name: labels.searchMappings, exact: true });
	const filter = dialog.getByRole('combobox', { name: labels.mappingStatus, exact: true });
	await mappingSearch.fill('shared-model');
	await filter.selectOption('unmapped');
	assert.equal((await candidateOptions().allTextContents()).filter(option => option.startsWith('shared-model ')).length, 2);
	await filter.selectOption('mapped');
	assert.ok((await candidateOptions().allTextContents()).some(option => option.includes('anthropic') && option.includes(labels.mappedStatus)));
	await filter.selectOption('all');
	await mappingSearch.fill('');
	await dialog.getByRole('textbox', { name: labels.upstreamModel, exact: true }).fill('切换前草稿');
	for (const enabled of [false, true]) {
		await endpointsTab.click();
		await dialog.getByRole('checkbox', { name: modal.anthropicOptional, exact: true }).setChecked(enabled);
		if (enabled) await dialog.getByRole('group', { name: modal.anthropicOptional, exact: true })
			.getByLabel(modal.baseUrl, { exact: true }).fill(endpoints.anthropic.base);
		await dialog.getByRole('tab', { name: labels.mappingTab, exact: true }).click();
		const refreshed = page.waitForResponse(response => response.url().endsWith(mappingsPath) && response.request().method() === 'GET');
		await dialog.getByRole('button', { name: labels.saveEndpointsAndContinue, exact: true }).click();
		assert.ok((await refreshed).ok());
		const draft = dialog.getByRole('textbox', { name: labels.upstreamModel, exact: true });
		await draft.waitFor();
		assert.equal(await draft.inputValue(), '切换前草稿');
		assert.equal((await api(mappingsPath)).mappings[0].endpoints[0].usable, enabled);
		assert.equal((await dialog.innerText()).includes(labels.endpointUnavailable), !enabled);
	}
	console.log('Endpoint availability refreshed twice with the mapping draft retained');
	await selectKey(keyB.id);
	await page.getByRole('alertdialog').getByRole('button', { name: common.cancel, exact: true }).click();
	assert.equal(await dialog.getByRole('textbox', { name: labels.upstreamModel, exact: true }).inputValue(), '切换前草稿');
	await dialog.getByRole('tab', { name: labels.title, exact: true }).click();
	await dialog.getByRole('tab', { name: labels.mappingTab, exact: true }).click();
	assert.equal(await dialog.getByRole('textbox', { name: labels.upstreamModel, exact: true }).inputValue(), '切换前草稿');
	await selectKey(keyB.id);
	await page.getByRole('alertdialog').getByRole('button', { name: labels.discardTitle, exact: true }).click();
	await dialog.getByRole('textbox', { name: labels.upstreamModel, exact: true }).waitFor();
	console.log('zh 1280: three catalog contracts, candidate search and mapped status, resource drafts and explicit mapping save');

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
	const impactDialog = page.getByRole('alertdialog');
	const currentMapping = () => api(mappingsPath).then(data => data.mappings.find(mapping => mapping.id === saved.id));
	await dialog.getByRole('button', { name: labels.manualOperations, exact: true }).click();
	await dialog.getByRole('checkbox', { name: 'openai / chat', exact: true }).check();
	await dialog.getByRole('button', { name: common.save, exact: true }).click();
	await impactDialog.getByRole('button', { name: common.save, exact: true }).click();
	await dialog.getByText(labels.confirmedMappings.replace('{count}', '1'), { exact: true }).waitFor();
	assert.ok((await currentMapping()).endpoints.some(endpoint => endpoint.protocol === 'openai' && endpoint.operation === 'chat' && endpoint.source !== 'protocol_default'));
	await dialog.getByRole('button', { name: labels.disableMapping, exact: true }).click();
	await impactDialog.getByRole('button', { name: labels.disableMapping, exact: true }).click();
	await dialog.getByRole('button', { name: labels.enableMapping, exact: true }).waitFor();
	assert.equal((await currentMapping()).enabled, false);
	dialog = await openMappings(name);
	await selectKey(keyA.id);
	await dialog.getByRole('combobox', { name: labels.mappingStatus, exact: true }).selectOption('inactive');
	await dialog.getByRole('button', { name: labels.enableMapping, exact: true }).waitFor();
	assert.ok((await dialog.innerText()).includes('openai / chat'));
	await dialog.getByRole('button', { name: labels.enableMapping, exact: true }).click();
	await dialog.getByRole('combobox', { name: labels.mappingStatus, exact: true }).selectOption('all');
	await dialog.getByRole('button', { name: labels.disableMapping, exact: true }).waitFor();
	assert.equal((await currentMapping()).enabled, true);
	console.log('zh 390: edited operation and disabled mapping survived reload, then enabled the same mapping');
	console.log('zh 390: two permission scopes, old snapshot on denial, retry, diff and persisted mapping');
	await selectKey(keyB.id);
	await dialog.getByRole('combobox', { name: common.model, exact: true }).selectOption(gateway);
	await dialog.getByRole('textbox', { name: labels.upstreamModel, exact: true }).fill('manual-override-model');
	// The real POST commits, but the browser loses the reply and reads one stale snapshot.
	const mappingUrl = origin + '/api/' + root + site + '/resources/' + keyB.id + '/mappings';
	let writes = 0;
	let stale;
	await page.route(mappingUrl, async route => {
		const response = await route.fetch();
		if (route.request().method() === 'POST') {
			writes++;
			assert.equal(response.status(), 201);
			return route.abort();
		}
		if (!writes) stale = await response.json();
		else if (stale) {
			const json = stale;
			stale = undefined;
			return route.fulfill({ json });
		}
		return route.fulfill({ response });
	});
	const confirmMapping = dialog.getByRole('button', { name: labels.confirmMapping, exact: true });
	await confirmMapping.click();
	await dialog.getByRole('alert').filter({ hasText: labels.unconfirmed }).waitFor();
	await confirmMapping.click();
	await dialog.getByText(labels.confirmedMappings.replace('{count}', '1'), { exact: true }).waitFor();
	assert.equal(writes, 1);
	await page.unroute(mappingUrl);
	console.log('A lost mapping response and stale read were reconciled without a duplicate POST');
	assert.equal((await api(root + site + '/resources/' + keyB.id + '/mappings')).mappings[0].upstream_model_name, 'manual-override-model');
	assert.deepEqual((await api(root + site)).groups, []);
	console.log('zh 390: manual model mapping saved after unsupported discovery, with no group created');


	await keysTab.click();
	await dialog.getByRole('button', { name: labels.addKey, exact: true }).click();
	await keyName.fill('临时草稿资源');
	await keyField.fill(crypto.randomUUID());
	await form.getByRole('button', { name: common.save, exact: true }).click();
	await form.waitFor({ state: 'hidden' });
	await dialog.getByRole('tab', { name: labels.mappingTab, exact: true }).click();
	await dialog.getByRole('textbox', { name: labels.upstreamModel, exact: true }).fill('将被删除的草稿');
	await keysTab.click();
	const temporaryRow = dialog.locator('div.border-t').filter({ has: page.getByText('临时草稿资源', { exact: true }) });
	await temporaryRow.getByRole('button', { name: common.delete, exact: true }).click();
	await impactDialog.getByText(labels.discardHint, { exact: false }).waitFor();
	await impactDialog.getByRole('button', { name: common.delete, exact: true }).click();
	await temporaryRow.waitFor({ state: 'detached' });
	await basicTab.click();
	await page.waitForFunction(label => [...document.querySelectorAll('button')].some(button => button.textContent.trim() === label && !button.matches(':disabled')), modal.deleteProvider);
	await dialog.getByRole('button', { name: common.cancel, exact: true }).click();
	await dialog.waitFor({ state: 'hidden' });
	assert.equal(await impactDialog.count(), 0);
	console.log('Deleting a resource with a draft released the supplier dialog');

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
	const params = dialog.getByRole('tab', { name: modal.paramsSettings, exact: true });
	await params.click();
	await dialog.locator('#provider-params-tab-gemini').click();
	await dialog.getByRole('button', { name: common.duplicate, exact: true }).click();
	await params.click();
	assert.equal(await dialog.locator('#provider-params-tab-openai').getAttribute('aria-selected'), 'true');
	console.log('Duplicating a provider reset the custom parameter tab');
} finally {
	server.kill();
	fixture.close();
	await browser?.close();
	await sql.end();
}
