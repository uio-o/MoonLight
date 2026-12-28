/** A01 and A17. See docs/M7-BROWSER.md for standalone build and browser prerequisites. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Locator, type Page } from 'playwright-core';
import postgres from 'postgres';
import { runPostgresMigrations } from '../../packages/core/src/migrate/postgres-runner.js';
import { host, listen, options, target, withServices } from './moonlight-services.js';

const template = {
	name: 'DeepSeek',
	vendor_key: 'deepseek',
	endpoints: {
		openai: {
			endpoints: {
				chat: 'https://catalog.example.test/chat/completions',
				responses: 'https://catalog.example.test/responses',
			},
		},
		anthropic: { base: 'https://catalog.example.test/anthropic' },
	},
};
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const routePage = '/gateway/group-routes';
const groupName = '星港创作组';

async function providers(page: Page, sql: postgres.Sql, width: number) {
	const name = '手动站点' + width;
	const endpoint = 'http://' + host + ':1/v1';
	await page.goto('/gateway/providers');
	await button(page, '添加供应商').click();
	await page.locator('select').last().selectOption('__custom__');
	await page.getByPlaceholder('例如 谷云').fill(name);
	await page.getByText('端点配置', { exact: true }).click();
	await page.getByPlaceholder('https://api.openai.com/v1').fill(endpoint);
	await button(page, '创建').click();
	await page.getByText(name, { exact: true }).first().waitFor();
	const manual = await sql`SELECT status, endpoints::jsonb AS endpoints FROM providers WHERE name=${name}`;
	assert.deepEqual([...manual], [{ status: 'disabled', endpoints: { openai: { base: endpoint } } }]);

	await button(page, '导入').click();
	const search = page.getByLabel('搜索模板名称');
	await search.fill(template.name);
	await page.getByRole('checkbox', { name: '选择 ' + template.name, exact: true }).check();
	const imported = page.waitForResponse('**/providers/import');
	await button(page, '导入选中项（1）').click();
	assert.equal((await (await imported).json()).success, true);
	await search.waitFor({ state: 'hidden' });
	const rows = await sql`SELECT id,endpoints::jsonb AS endpoints FROM providers WHERE name=${template.name}`;
	assert.equal(rows.length, 1);
	const [provider] = rows;
	assert.deepEqual(provider.endpoints, template.endpoints);

	// Create two local differences, then select opposite policies in the same dialog.
	const customName = '同步站点' + width;
	const local = {
		openai: { base: 'https://local.example.test/v1' },
		anthropic: { base: 'https://local.example.test/anthropic' },
	};
	await sql`UPDATE providers SET name=${customName},note=${name},status='disabled',endpoints=${JSON.stringify(
		local
	)} WHERE id=${provider.id}`;
	await page.reload();
	await page.getByText(customName, { exact: true }).first().waitFor();
	await button(page, '同步').first().click();
	const field = (protocol: string) =>
		page.getByRole('radiogroup', { name: new RegExp(customName + '.*' + protocol, 'i') });
	await field('OpenAI').getByText('采用官方').click();
	await field('Anthropic').getByText('保留当前').click();
	const applied = page.waitForResponse('**/providers/sync/apply');
	const supplier = field('OpenAI').locator('xpath=ancestor::*[.//button[contains(text(),"同步此供应商")]][1]');
	await supplier.getByRole('button', { name: /同步此供应商/ }).click();
	await button(page, '同步').last().click();
	assert.equal((await (await applied).json()).success, true);
	const expected = { openai: template.endpoints.openai, anthropic: local.anthropic };
	const saved = await sql`SELECT name,note,status,endpoints::jsonb AS endpoints FROM providers WHERE id=${provider.id}`;
	assert.deepEqual([...saved], [{ name: customName, note: name, status: 'disabled', endpoints: expected }]);
	await page.reload();
	await page.getByText(customName, { exact: true }).first().waitFor();
	const response = await page.request.get('/api/admin/providers/' + provider.id);
	assert.equal(response.status(), 200);
	const { data } = await response.json();
	assert.deepEqual(typeof data.endpoints === 'string' ? JSON.parse(data.endpoints) : data.endpoints, expected);
	console.log('A01', width, 'manual, import, selective sync and reload passed');
}

async function seed(sql: postgres.Sql) {
	await sql`INSERT INTO providers(id,name,endpoints,status) VALUES ('site','测试站','{"openai":{"base":"http://127.0.0.1:1/v1"}}','active')`;
	await sql`INSERT INTO moonlight_supplier_accounts(id,provider_id,name,account_kind) VALUES ('acct','site','本地账号','custom')`;
	await sql`INSERT INTO moonlight_upstream_groups(id,supplier_account_id,external_id,name) VALUES ('up','acct','up','标准')`;
	await sql`INSERT INTO moonlight_gateway_models(id,name,pricing_profile) VALUES ('copy','copy','{"tiers":[{"upto":null,"input_price":4,"output_price":4}]}')`;
	await sql`INSERT INTO moonlight_resources(id,supplier_account_id,upstream_group_id,external_id,name,resource_kind) VALUES ('r','acct','up','r','北线','api_key')`;
	await sql`INSERT INTO moonlight_resource_credentials(resource_id,api_key) VALUES ('r',${randomUUID()})`;
	await sql`INSERT INTO moonlight_resource_model_mappings(id,resource_id,gateway_model_id,upstream_model_name,upstream_protocol,capabilities)
 VALUES ('map','r','copy','fixture','openai','{"upstream_operation":"chat"}')`;
	await sql`INSERT INTO moonlight_gateway_groups(id,name) VALUES ('old','旧版公共组')`;
}

async function save(page: Page, label = '保存分组配置') {
	await button(page, label).click();
	await page.getByText('已保存并核对整组配置', { exact: true }).waitFor();
}

async function routes(desktop: Page, mobile: Page, sql: postgres.Sql) {
	await desktop.goto(routePage);
	await desktop.getByRole('button', { name: /新建分组并配置路由/ }).click();
	await desktop.getByLabel('分组名称').fill(groupName);
	await desktop.getByRole('combobox', { name: /^添加模型/ }).selectOption('copy');
	await desktop.getByLabel('添加资源').selectOption('r');
	const ids: string[] = [];
	await desktop.route('**/api/admin/moonlight/group-routes', async (route) => {
		if (route.request().method() !== 'POST') return route.continue();
		ids.push(route.request().postDataJSON().request_id);
		if (ids.length > 1) return route.continue();
		// Commit the first request at the real server, but lose its reply in transit.
		const result = await route.fetch();
		assert.equal(result.status(), 201);
		await result.dispose();
		await route.abort('failed');
	});
	await button(desktop, '保存分组配置').click();
	await button(desktop, '重试并核对').waitFor();
	assert.ok(await desktop.getByLabel('分组名称').isDisabled());
	await save(desktop, '重试并核对');
	assert.ok(ids[0]);
	assert.deepEqual(ids, [ids[0], ids[0]]);
	const groups = await sql`SELECT id FROM moonlight_gateway_groups WHERE name=${groupName}`;
	assert.equal(groups.length, 1);
	const [group] = groups;
	const receipts = await sql`SELECT request_id FROM moonlight_group_route_receipts WHERE group_id=${group.id}`;
	assert.deepEqual([...receipts], [{ request_id: ids[0] }]);
	const path = '/api/admin/moonlight/groups/' + group.id + '/routes';
	const read = async () => {
		const response = await desktop.request.get(path);
		assert.equal(response.status(), 200);
		return (await response.json()).data;
	};
	const saved = await read();
	assert.equal(saved.models[0].targets[0].resource_id, 'r');
	console.log('A17 desktop: two POSTs, same request ID, one group and receipt');
	await mobile.goto(routePage);
	const search = mobile.getByLabel('搜索分组');
	await search.fill('星港');
	const row = mobile.getByRole('button', { name: /星港创作组.*设置路由/ });
	await row.press('Enter');
	const description = mobile.getByLabel('说明');
	await description.fill('窄屏草稿');
	const filter = mobile.getByLabel('搜索可添加模型');
	const preview = mobile.getByLabel('预览请求操作');
	await filter.fill('copy');
	await preview.selectOption('messages');
	await description.focus();
	await button(mobile, '保留草稿并关闭').press('Enter');
	await row.waitFor();
	assert.equal(await search.inputValue(), '星港');
	assert.ok(await row.evaluate((el) => el === document.activeElement));
	await mobile.getByRole('button', { name: /继续编辑草稿/ }).click();
	assert.equal(await description.inputValue(), '窄屏草稿');
	assert.equal(await filter.inputValue(), 'copy');
	assert.equal(await preview.inputValue(), 'messages');
	assert.ok(await description.evaluate((el) => el === document.activeElement));
	const { policy_version, prefer_request_protocol, allow_protocol_conversion, enabled, models } = saved;
	const update = await desktop.request.put(path, {
		headers: { origin: new URL(desktop.url()).origin },
		data: {
			request_id: randomUUID(),
			policy_version,
			name: groupName,
			description: '另一会话已保存',
			prefer_request_protocol,
			allow_protocol_conversion,
			enabled,
			models,
		},
	});
	assert.equal(update.status(), 200);
	const conflict = mobile.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === 'PUT');
	await button(mobile, '保存分组配置').click();
	const denied = await conflict;
	assert.equal(denied.status(), 409);
	assert.match(await denied.text(), /group_route_version_conflict/);
	assert.ok(await description.isEditable());
	assert.equal(await description.inputValue(), '窄屏草稿');
	await button(mobile, '读取并比较当前版本').click();
	await mobile.getByText('另一会话已保存', { exact: false }).waitFor();
	mobile.once('dialog', (dialog) => dialog.accept());
	await button(mobile, '保留草稿并改用当前版本').click();
	assert.equal(await description.inputValue(), '窄屏草稿');
	await save(mobile);
	const final = await read();
	assert.equal(final.description, '窄屏草稿');
	assert.equal(final.policy_version, policy_version + 2);
	console.log('A17 mobile: draft, filters, focus, real 409 and confirmed save passed');
}

async function grants(page: Page, sql: postgres.Sql, width: number) {
	const id = randomUUID();
	await sql`INSERT INTO users(id,email) VALUES (${id},${id + '@example.test'})`;
	const count = async () => {
		const [result] = await sql`SELECT count(*)::int AS n FROM moonlight_user_group_authorizations WHERE user_id=${id}`;
		return result.n;
	};
	await page.goto('/gateway/users/' + id);
	await page.locator('button').filter({ hasText: /^API Keys$/ }).first().click();
	const first = page.getByRole('checkbox', { name: '旧版公共组' });
	const second = page.getByRole('checkbox', { name: groupName });
	const writes: string[] = [];
	await page.route('**/moonlight/users/' + id + '/groups/*', async (route) => {
		const request = route.request();
		if (request.method() !== 'PUT') return route.continue();
		writes.push(request.url());
		if (writes.length === 2)
			return route.fulfill({ status: 503, json: { success: false, message: 'fixture: grant failed' } });
		return route.continue();
	});
	const grant = async (box: Locator) => {
		const done = page.waitForResponse((r) => r.url().includes('/groups/') && r.request().method() === 'PUT');
		await box.click();
		const response = await done;
		await page.waitForFunction(() => !document.querySelector('fieldset:disabled'));
		return response.status();
	};
	assert.equal(await grant(first), 201);
	assert.equal(await grant(second), 503);
	await page.getByText('fixture: grant failed').first().waitFor();
	assert.ok(await first.isChecked());
	assert.ok(!(await second.isChecked()));
	assert.equal(await count(), 1);
	assert.equal(await grant(second), 201);
	assert.equal(writes.length, 3);
	assert.notEqual(writes[0], writes[1]);
	assert.equal(writes[1], writes[2]);
	assert.equal(await count(), 2);
	await page.reload();
	await second.waitFor();
	assert.ok((await first.isChecked()) && (await second.isChecked()));
	console.log('A17', width, 'PUT 201/503/201, failed grant only, reload passed');
}

async function scrollDraft(page: Page, sql: postgres.Sql) {
	await sql`INSERT INTO moonlight_gateway_groups(id,name) SELECT 'sc-'||i,'滚动验证-'||i FROM generate_series(1,32) i`;
	await page.goto(routePage);
	const search = page.getByLabel('搜索分组');
	await search.fill('滚动验证');
	const row = page.getByRole('button', { name: /滚动验证-.*设置路由/ }).last();
	await row.focus();
	const scroll = () => page.locator('.admin-workspace').evaluate((el) => el.scrollTop);
	const before = await scroll();
	assert.ok(before > 0);
	await page.keyboard.press('Enter');
	const description = page.getByLabel('说明');
	await description.fill('恢复测试');
	await button(page, '保留草稿并关闭').click();
	await row.waitFor();
	assert.equal(await search.inputValue(), '滚动验证');
	assert.ok(await row.evaluate((el) => el === document.activeElement));
	assert.equal(await scroll(), before);
	await page.reload();
	await description.waitFor();
	assert.equal(await description.inputValue(), '恢复测试');
	await button(page, '保留草稿并关闭').click();
	assert.equal(await search.inputValue(), '滚动验证');
	console.log('A17 mobile: scroll restored', before, 'and draft survived reload');
}

async function checkBrowser(admin: string, cookie: string, sql: postgres.Sql) {
	const browser = await chromium.launch();
	const errors: string[] = [];
	async function open(width: number) {
		const mobile = width === 390;
		const page = await browser.newPage({
			baseURL: admin,
			viewport: { width, height: mobile ? 844 : 900 },
			isMobile: mobile,
			hasTouch: mobile,
		});
		await page.context().addCookies([
			{ name: 'admin_session', value: cookie.slice('admin_session='.length), url: admin },
			{ name: 'NEXT_LOCALE', value: 'zh', url: admin },
		]);
		await page.route('**/*', (route) =>
			new URL(route.request().url()).origin === admin ? route.continue() : route.abort()
		);
		page.on('pageerror', (e) => errors.push(e.message));
		page.setDefaultTimeout(10000);
		return page;
	}
	try {
		console.log('Chromium', browser.version());
		for (const width of [1280, 390]) {
			const page = await open(width);
			await providers(page, sql, width);
			await page.close();
		}
		await routes(await open(1280), await open(390), sql);
		for (const width of [1280, 390]) await grants(await open(width), sql, width);
		await scrollDraft(await open(390), sql);
		assert.deepEqual(errors, []);
	} finally {
		await browser.close();
	}
}

const work = await mkdtemp(join(tmpdir(), 'moonlight-browser-'));
const root = postgres(target.href, options);
const name = 'browser_' + randomUUID().replaceAll('-', '');
const url = new URL('/' + name, target).href;
const sql = postgres(url, options);
let created = false;
try {
	const cert = join(work, 'catalog.pem');
	const key = join(work, 'catalog.key');
	execFileSync(
		'openssl',
		[
			'req',
			'-x509',
			'-newkey',
			'rsa:2048',
			'-nodes',
			'-days',
			'1',
			'-subj',
			'/CN=localhost',
			'-addext',
			'subjectAltName=IP:' + host,
			'-keyout',
			key,
			'-out',
			cert,
		],
		{ stdio: 'ignore' }
	);
	const catalog = createServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
		res.setHeader('content-type', 'application/json');
		res.end(JSON.stringify(req.url === '/api/catalog/providers' ? [template] : []));
	});
	await root`CREATE DATABASE ${root(name)} TEMPLATE template0`;
	created = true;
	await runPostgresMigrations(url);
	await seed(sql);
	const port = await listen(catalog);
	try {
		await withServices(url, ({ admin, cookie }) => checkBrowser(admin, cookie, sql), {
			CATALOG_BASE_URL: 'https://' + host + ':' + port,
			NODE_EXTRA_CA_CERTS: cert,
		});
	} finally {
		catalog.close();
	}
} finally {
	try {
		await sql.end();
		if (created) await root`DROP DATABASE ${root(name)}`;
	} finally {
		await root.end();
		await rm(work, { recursive: true, force: true });
	}
}
