// Run with node --import tsx against a disposable, migrated PostgreSQL database.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { sub2ApiFixture } from '../lib/routes/admin/sub2api-fixture.ts';
import { newApiFixture } from '../lib/routes/admin/new-api-fixture.ts';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const database = process.env.MOONLIGHT_TEST_DATABASE_URL;
assert.ok(database && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(database).hostname));
const origin = 'http://127.0.0.1:18486';
const languages = [['en', 1366], ['ko', 390], ['ja', 1366], ['zh', 390]];
const username = 'test-' + randomUUID();
const password = randomUUID();
const fixture = await sub2ApiFixture();
const { state, base, tokens } = fixture;
const server = spawn(process.execPath, ['.next/standalone/packages/admin/node-server.mjs'], {
	cwd: new URL('../', import.meta.url),
	env: {
		NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: '18486',
		DATABASE_DRIVER: 'postgres', DATABASE_URL: database,
		ADMIN_USERNAME: username, ADMIN_PASSWORD: password, MOONLIGHT_DISCOVERY_SECRET: randomUUID(),
		CATALOG_BASE_URL: 'http://127.0.0.1:18487',
	},
	stdio: 'ignore',
});
let browser;
let newFixture;
try {
	for (let attempt = 0; attempt < 40; attempt++) {
		assert.equal(server.exitCode, null, 'Admin failed to start');
		if (await fetch(origin + '/gateway/providers').then(response => response.ok, () => false)) break;
		await pause(250);
	}
	browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: process.env.CHROMIUM_ARGS?.split(' ').filter(Boolean) ?? [] });
	const context = await browser.newContext({ baseURL: origin, reducedMotion: 'reduce' });
	await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
	const page = await context.newPage();
	page.setDefaultTimeout(10000);
	const api = async (path, data, status = 200) => {
		const response = await context.request.fetch('/api/' + path, {
			method: data ? 'POST' : 'GET', data, headers: { Origin: origin },
		});
		assert.equal(response.status(), status, path);
		return (await response.json()).data;
	};
	await api('auth/login', { username, password });
	const site = randomUUID();
	const name = 'M83-' + site.slice(0, 8);
	const url = 'admin/moonlight/sites/' + site;
	await api('admin/providers', { id: site, name, kind: '__custom__', resource_only: true, endpoints: { openai: { base: base + '/v1' } } });
	const account = await api(url + '/accounts', { name: 'Demo', account_kind: 'sub2api' }, 201);
	const path = url + '/accounts/' + account.id + '/discovery';
	const panel = page.locator('[role=tabpanel][id$="-supplier-panel"]');
	const open = async (lang, width, providerName = name) => {
		const messages = JSON.parse(readFileSync(new URL('../messages/' + lang + '.json', import.meta.url), 'utf8'));
		const { supplier, discovery } = messages.providers;
		await context.addCookies([{ name: 'NEXT_LOCALE', value: lang, url: origin }]);
		await page.setViewportSize({ width, height: 880 });
		await page.goto('/gateway/providers');
		await page.locator('[data-provider-status]').filter({ hasText: providerName }).locator('button').first().click({ position: { x: 5, y: 7 } });
		await page.getByRole('tab', { name: supplier.title }).click();
		await panel.getByLabel(supplier.accounts).first().waitFor();
		return { supplier, discovery, common: messages.common };
	};
	const check = async (...terms) => {
		for (const term of terms) await panel.getByText(term).filter({ visible: true }).first().waitFor();
		assert.ok(!(await panel.innerText()).includes(tokens[0]));
		assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
	};
	const form = panel.locator('form.provider-credentials');
	for (const [lang, width] of languages) {
		const { supplier, common } = await open(lang, width);
		await panel.getByText(supplier.addDirect, { exact: true }).click();
		const input = form.getByLabel(supplier.directSecret, { exact: true });
		assert.ok(await input.evaluate(element => element.required && !element.value));
		await form.locator('input').first().fill('Solo');
		const save = form.getByRole('button', { name: common.save, exact: true });
		assert.ok(await save.isDisabled());
		await input.fill(tokens[0]);
		assert.ok(await save.isEnabled());
		await check(supplier.directSecret);
		if (lang === 'zh') {
			await save.click();
			await form.waitFor({ state: 'hidden' });
			await check('Solo', common.unknown);
		}
	}
	const direct = (await api(url)).resources[0];
	assert.equal(direct.resource_kind, 'authorized_account');
	assert.ok(direct.fingerprint);
	const usage = async fault => {
		state.fault = fault;
		const { version } = (await api(url)).resources[0];
		await api(url + '/resources/' + direct.id + '/discovery', { request_id: randomUUID(), version });
	};
	for (const fault of ['wallet', 'plan', 'unrestricted', '']) {
		await usage(fault);
		const { supplier, discovery, common } = await open('zh', 390);
		await check('/v1/usage', supplier.keyLimit + ' · Solo · ' + (fault ? common.unknown : '0 USD'), discovery.last);
		if (fault === 'wallet') {
			const { allowance } = (await api(url)).resources[0].key_discovery;
			const wallet = panel.getByRole('status').filter({ hasText: '/v1/usage · balance' });
			await check([discovery.balance, 'Solo ' + direct.fingerprint, discovery.unverifiedOwner, '15 USD'].join(' · '));
			assert.ok((await wallet.innerText()).includes(discovery.last));
			assert.equal(await wallet.locator('time').getAttribute('datetime'), allowance.at);
		}
		if (fault === 'plan') await check('Basic', '0 USD', discovery.expires);
		if (fault === 'unrestricted') assert.ok(!(await panel.innerText()).includes(discovery.unlimited));
	}
	await usage('unsupported');
	state.balance = 0;
	const sync = async (fault, fields = {}) => {
		state.fault = fault;
		const { version } = await api(path);
		await api(path, { version, request_id: randomUUID(), ...fields }, fault === 'access' ? 422 : 200);
		return api(path);
	};
	await sync('summaryPartial', { management_token: tokens[0], base_url: base });
	const partial = await open('zh', 390);
	await check('/subscriptions/summary', partial.discovery.daily + ' · ' + partial.common.unknown);
	assert.ok(!(await panel.innerText()).includes(partial.discovery.expires));
	const good = await sync('');
	const failed = await sync('access');
	assert.equal(good.last_discovered_at, failed.last_discovered_at);
	for (const [lang, width] of languages) {
		const { discovery, supplier } = await open(lang, width);
		await check('/subscriptions/summary', discovery.balance + ' · #1 · 0 USD', discovery.daily + ' · 0 USD',
			discovery.access, discovery.expires, discovery.stale, '/v1/usage', '/api/v1/user/profile', supplier.keyLimit + ' · Solo · 0 USD');
		assert.ok(await panel.locator('time').evaluateAll((elements, time) =>
			elements.filter(element => element.dateTime === time).length >= 2, good.last_discovered_at));
		await panel.getByRole('button', { name: discovery.key + ' 101', exact: true }).click();
		await check(discovery.unlimited, '/api/v1/keys');
		console.log(lang, width, 'account access passed');
	}
	const { discovery } = await open('zh', 390);
	await panel.getByRole('button', { name: discovery.reauthorize }).click();
	const access = panel.getByLabel(discovery.jwt, { exact: true });
	const renewal = panel.getByLabel(discovery.refreshToken, { exact: true });
	await access.fill(tokens[0]);
	await renewal.fill(fixture.rotation.refresh);
	state.fault = 'expired';
	fixture.rotation.after = 'inventoryTimeout';
	await panel.getByRole('button', { name: discovery.sync, exact: true }).click();
	const retry = panel.getByRole('button', { name: discovery.resumeRotation });
	await retry.waitFor({ timeout: 20000 });
	assert.ok(!(await access.inputValue()) && !(await renewal.inputValue()));
	assert.equal((await api(path)).last_discovered_at, good.last_discovered_at);
	state.fault = '';
	const submitted = page.waitForRequest(request => request.url().endsWith('/' + path) && request.method() === 'POST');
	await retry.click();
	assert.deepEqual(Object.keys((await submitted).postDataJSON()).sort(), ['request_id', 'version']);
	await retry.waitFor({ state: 'hidden' });
	const recovered = await api(path);
	assert.equal(recovered.failure, null);
	assert.equal(recovered.rotation_pending, false);
	assert.notEqual(recovered.snapshot_id, good.snapshot_id);
	assert.equal(fixture.rotation.count, 1);
	console.log('Explicit reauthorization, timeout and credential-free retry passed');
	newFixture = await newApiFixture();
	const newSite = randomUUID();
	const newName = 'M831-' + newSite.slice(0, 8);
	const newUrl = 'admin/moonlight/sites/' + newSite;
	await api('admin/providers', { id: newSite, name: newName, kind: '__custom__', resource_only: true, endpoints: { openai: { base: newFixture.base + '/v1' } } });
	const newAccount = await api(newUrl + '/accounts', { name: 'Ordinary user', account_kind: 'new_api' }, 201);
	const newPath = newUrl + '/accounts/' + newAccount.id + '/discovery';
	for (const [lang, width] of [...languages.slice(0, 3), ['zh', 320]]) {
		const { discovery: labels, supplier } = await open(lang, width, newName);
		await panel.locator('summary').filter({ hasText: labels.optional }).click();
		await check(labels.manualOnly, labels.continueKey, labels.profileSite, labels.securitySite);
		assert.equal(await panel.getByRole('link', { name: labels.profileSite }).getAttribute('href'), newFixture.base + '/profile');
		await panel.getByRole('button', { name: supplier.advanced, exact: true }).click();
		assert.equal(await panel.getByLabel(labels.address, { exact: true }).count(), 1);
		await panel.getByRole('button', { name: labels.continueKey, exact: true }).click();
		await panel.getByLabel(labels.token, { exact: true }).waitFor({ state: 'hidden' });
	}
	const { discovery: newDiscovery } = await open('zh', 390, newName);
	await panel.locator('summary').filter({ hasText: newDiscovery.optional }).click();
	const pat = panel.getByLabel(newDiscovery.token, { exact: true });
	await pat.fill(newFixture.tokens[0]);
	await panel.getByRole('button', { name: newDiscovery.verify, exact: true }).click();
	await panel.getByText(newDiscovery.confirmIdentity.replace('{identity}', 'member-1 · #1').replace('{account}', 'Ordinary user'), { exact: false }).waitFor();
	assert.ok(!(await panel.innerText()).includes(newFixture.tokens[0]));
	assert.equal((await api(newPath)).summary, null);
	await panel.getByRole('button', { name: newDiscovery.confirmSync, exact: true }).click();
	await panel.getByText(newDiscovery.synced, { exact: true }).waitFor({ timeout: 20000 });
	await check(newDiscovery.balance + ' · #1 · 2 USD', '/api/status', newDiscovery.last);
	assert.deepEqual(newFixture.calls.filter(call => call.endsWith('/api/user/self')), ['GET /panel/api/user/self', 'GET /panel/api/user/self', 'GET /panel/api/user/self']);
	console.log('New API manual authorization, identity confirmation and sync passed at 390px');
} finally {
	server.kill();
	fixture.close();
	newFixture?.close();
	await browser?.close();
}
