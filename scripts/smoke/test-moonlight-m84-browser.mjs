import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import postgres from 'postgres';
import { runPostgresMigrations } from '../../packages/core/src/migrate/postgres-runner.js';
import { host, listen, options, target, withServices } from './moonlight-services.js';

async function check({ admin, proxy, cookie }, sql) {
	const model = 'm84-model-' + randomUUID().slice(0,8);
	const site = 'm84-site-' + randomUUID().slice(0,8);
	const names = ['Key A', 'Key B', 'Key C'];
	const keys = names.map(() => randomUUID());
	const calls = [];
	let fail = false;
	const upstream = createServer(async (req, res) => {
		const index = keys.indexOf(req.headers.authorization?.slice(7) ?? req.headers['x-api-key']);
		res.setHeader('content-type','application/json');
		if (req.url === '/v1/models') {
			calls.push(['discover', index]);
			return res.end(JSON.stringify({data: [{id:model}, {id:'up-a'}]}));
		}
		let body = '';
		for await (const chunk of req) body += chunk;
		calls.push([req.url, index, JSON.parse(body).model]);
		if (fail && index === 0) {
			res.statusCode = 503;
			return res.end(JSON.stringify({error:{message:'fixture unavailable'}}));
		}
		if (req.url === '/anthropic/v1/messages') return res.end(JSON.stringify({ id: randomUUID(), type:'message', role:'assistant', model:'up-a', content:[{type:'text',text:'ok'}], stop_reason:'end_turn', usage:{input_tokens:2,output_tokens:3} }));
		if (req.url === '/v1/responses') return res.end(JSON.stringify({ id: randomUUID(), object:'response', status:'completed', model:'up-b', output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}], usage:{input_tokens:2,output_tokens:3,total_tokens:5} }));
		res.end(JSON.stringify({id:'m84-response', object:'chat.completion', choices:[{index:0,message:{role:'assistant',content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}}));
	});
	const port = await listen(upstream);
	const upstreamUrl = 'http://' + host + ':' + port + '/v1';
	let browser;
	try {
		browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
		const page = await browser.newPage({baseURL: admin, viewport: {width: 1280, height: 900}, reducedMotion: 'reduce'});
		const pageErrors = [];
		page.on('pageerror', error => pageErrors.push(error.message));
		await page.route('**/*', route => new URL(route.request().url()).origin === admin ? route.continue() : route.abort());
		page.setDefaultTimeout(22000);
		const select = name => page.locator('label').filter({ hasText: new RegExp('^' + name) }).locator('select');
		const button = (name, root = page) => root.getByRole('button', {name, exact:true});
		const api = async (path, data, method = data ? 'POST' : 'GET', status) => {
			const response = await page.request.fetch('/api/admin/' + path,{method,data,headers:{origin:admin},timeout:60000});
			const json = await response.json();
			if (status) { assert.equal(response.status(),status,JSON.stringify(json)); return json; }
			assert.ok(response.ok() && json.success, path + ' ' + response.status() + ' ' + JSON.stringify(json));
			return json.data;
		};
		await page.context().addCookies([
			{ name: 'NEXT_LOCALE', value: 'en', url: admin },
			{ name: 'admin_session', value: cookie.slice('admin_session='.length), url: admin },
		]);
		await api('providers', { id:site, name:site, kind:'__custom__', resource_only:true, status:'active', endpoints:{openai:{base: upstreamUrl},anthropic:{base: upstreamUrl.replace(/v1$/, 'anthropic')}} });
		await api('models', { id:model, display_name:model, vendor:'other', pricing_profile:JSON.stringify({tiers:[{upto:null,input_price:1,output_price:1}]}) });
		const prefix = 'moonlight/sites/' + site;
		const { id: account } = await api(prefix + '/accounts', {name:'Account', account_kind:'custom', request_id:randomUUID()});
		const { id: upstreamGroup } = await api(prefix + '/groups', {name:'Upstream', supplier_account_id:account, request_id:randomUUID()});
		await page.goto('/gateway/providers', { timeout: 90000 });
		await page.getByRole('button', { name: 'Edit provider: ' + site }).press('Enter');
		const details = page.getByRole('dialog');
		await details.getByRole('tab', { name: 'Accounts & keys' }).focus();
		await page.keyboard.press('ArrowRight');
		await details.getByText('No resources to map.', { exact: false }).waitFor();
		assert.equal(await details.getByRole('tab', { name: 'Model mappings' }).getAttribute('aria-selected'), 'true');
		await page.goto('/gateway/providers/' + site + '/keys', {timeout: 90000});
		await button('Model mappings').click();
		await page.getByText('No resources to map.', {exact:false}).waitFor();
		assert.equal(await button('Add key').count(), 0);
		await button('Accounts & keys').click();
		await button('Add key').waitFor();
		const direct = await api(prefix + '/resources', {
			name: 'Standalone account', supplier_account_id: account, resource_kind: 'authorized_account',
			api_key: randomUUID(), request_id: randomUUID(),
		});
		await page.reload();
		await button('Map models').click();
		await page.getByRole('heading', { name: /Resource model mappings.*Standalone account/ }).waitFor();
		await api(prefix + '/resources/' + direct.id, { request_id: randomUUID(), version: direct.version }, 'DELETE');
		const resources = [];
		for (const [index, name] of names.entries()) resources.push((await api(prefix + '/resources', {
			name, supplier_account_id:account, upstream_group_id:upstreamGroup, resource_kind:'api_key', api_key:keys[index], request_id:randomUUID(),
		})).id);
		const keysPage = '/gateway/providers/' + site + '/keys';
		const keyLink = index => keysPage + '?resource=' + encodeURIComponent(resources[index]);
		const keyRow = index => page.locator('div.flex.border-t').filter({
			has: page.getByText(names[index], { exact: true }),
		});
		const mappingHeading = index => page.getByRole('heading', { name: new RegExp('Resource model mappings.*' + names[index]) });
		await page.goto(keyLink(1), { timeout: 90000 });
		await keyRow(1).and(page.locator(':focus')).waitFor();
		await button('Model mappings').click();
		await mappingHeading(1).waitFor();
		const documentTime = await page.evaluate(() => performance.timeOrigin);
		await page.evaluate(href => window.history.pushState(null, '', href), keyLink(2));
		await mappingHeading(2).waitFor();
		await page.goBack();
		await mappingHeading(1).waitFor();
		assert.equal(await page.evaluate(() => performance.timeOrigin), documentTime);
		await button('Accounts & keys').click();
		await page.evaluate(href => window.history.replaceState(null, '', href), keysPage);
		await page.locator('div.flex.border-t[tabindex="-1"]').waitFor({ state: 'detached' });
		await keyRow(2).waitFor();
		await button('Map models', keyRow(2)).click();
		await mappingHeading(2).waitFor();
		assert.equal(new URL(page.url()).search, '');
		console.log('PASS Key deep link focuses the row and preselects it in mappings; same-page query changes, Back, plain entry and row mapping action');
		await page.goto('/gateway/group-routes', {timeout:90000,waitUntil:'domcontentloaded'});
		await page.getByRole('button', {name:/Create group with routes/}).click();
		const groupName = 'M84 browser ' + model;
		await page.getByLabel('Group name', {exact:true}).fill(groupName);
		await page.getByLabel('Description',{exact:true}).fill('retained draft');
		await page.getByLabel('Request operation for candidates and preview').selectOption('chat');
		await select('Add model').selectOption(model);
		await button('Complete mappings').click();
		await select('Supplier').selectOption(site);
		const resource = page.locator('select').filter({has:page.locator('option[value="'+resources[0]+'"]')});
		await resource.selectOption(resources[0]);
		await button('Read models & quota').click();
		await select('Select a suggested model').locator('option', {hasText:'Same-name suggestion'}).waitFor({state:'attached'});
		assert.deepEqual(calls.splice(0),[['discover',0]]);
		assert.equal((await api(prefix + '/resources/' + resources[0] + '/mappings')).mappings.length,0);
		const upstreamField = page.getByLabel('Upstream model name',{exact:true});
		await upstreamField.fill('up-a');
		await page.getByText('Declare endpoint operations',{exact:true}).click();
		await page.getByLabel('openai / chat',{exact:true}).check();
		await page.getByLabel('openai / responses',{exact:true}).check();
		await button('Confirm mapping').click();
		await page.getByText('Confirmed 1 mappings',{exact:true}).waitFor();
		const mapA = (await api(prefix + '/resources/' + resources[0] + '/mappings')).mappings[0];
		assert.deepEqual(mapA.endpoints.map(endpoint => endpoint.operation), ['chat', 'responses']);
		assert.equal(await page.getByLabel('openai / responses', { exact: true }).isChecked(), false, 'single confirmation clears the operation draft');
		await resource.selectOption(resources[1]);
		await upstreamField.fill('up-b');
		await page.getByText('Declare endpoint operations', { exact: true }).click();
		await page.getByLabel('openai / chat', { exact: true }).check();
		await page.getByLabel('openai / responses', { exact: true }).check();
		await button('Add to confirmation list').click();
		assert.equal(await page.getByLabel('openai / responses', { exact: true }).isChecked(), false, 'queueing clears the operation draft');
		await upstreamField.fill('up-b-extra');
		await button('Add to confirmation list').click();
		await button('Confirm 2 mappings').click();
		await page.getByText('Confirmed 2 mappings', { exact: true }).waitFor();
		const batch = (await api(prefix + '/resources/' + resources[1] + '/mappings')).mappings;
		assert.deepEqual(batch.map(mapping => [mapping.upstream_model_name,
			mapping.endpoints.map(endpoint => [endpoint.source, endpoint.operation])]), [
			['up-b', [['mapping_endpoints', 'chat'], ['mapping_endpoints', 'responses']]],
			['up-b-extra', [['protocol_default', 'chat']]],
		]);
		await button('Return to group').click();
		await page.getByText(/Candidate list refreshed. 2 /).waitFor();
		assert.equal(await page.getByLabel('Group name',{exact:true}).inputValue(),groupName);
		assert.equal(await page.getByLabel('Description',{exact:true}).inputValue(),'retained draft');
		assert.equal(await page.getByLabel('Request operation for candidates and preview').inputValue(),'chat');
		const add = select('Add resource');
		assert.deepEqual((await add.locator('option').evaluateAll(options=>options.map(option=>option.value).filter(Boolean))).sort(),resources.slice(0,2).sort());
		await select('Site').selectOption(site);
		await select('Account').selectOption(account);
		await select('Upstream group').selectOption(upstreamGroup);
		await page.getByLabel('Resource alias or source').fill(names[0]);
		assert.deepEqual(await add.locator('option').evaluateAll(options=>options.map(o=>o.value).filter(Boolean)),[resources[0]]);
		await button('Clear resource filter').click();
		await button('By resource').click();
		assert.equal(await page.locator('.ml-model-sidebar button').count(),2);
		await page.locator('.ml-model-sidebar button').filter({hasText:names[1]}).click();
		await select('Assign to model').selectOption(model);
		await button('By model').click();
		await add.selectOption(resources[0]);
		assert.equal(await page.locator('.ml-target').count(),2);
		await page.locator('.ml-target').last().press('Alt+ArrowUp');
		const priorities = page.getByLabel('Priority',{exact:true});
		await priorities.last().fill('5');
		await page.getByLabel('Weight',{exact:true}).first().fill('3');
		await button('Save group').click();
		await page.getByText('Saved and verified',{exact:true}).waitFor();
		const group = (await api('moonlight/groups')).find(group => group.name === groupName);
		const saved = await api('moonlight/groups/' + group.id + '/routes');
		assert.deepEqual(saved.models[0].targets.map(target => [target.resource_id, target.priority, target.weight]), [[resources[0],10,3],[resources[1],5,1]]);
		await page.reload();
		await page.getByRole('button',{name:new RegExp(groupName + '.*Edit routes')}).click();
		assert.equal(await page.getByLabel('Weight',{exact:true}).first().inputValue(),'3');
		assert.equal(await page.getByLabel('Priority',{exact:true}).last().inputValue(),'5');
		const mapPath = prefix + '/resources/' + resources[0] + '/mappings';
		const current = (await api(mapPath)).mappings[0];
		assert.equal(current.groups[0].id, group.id);
		assert.equal(current.groups[0].priority,10);
		assert.equal(current.groups[0].otherMappedResource,true);
		await api(prefix + '/resources/' + resources[1] + '/mappings/' + current.id,{enabled:false},'PATCH',404);
		await api(mapPath+'/'+current.id,{enabled:false,version:'stale'},'PATCH',409);
		await api(mapPath+'/'+current.id,{enabled:false,version:current.version,impact:'stale'},'PATCH',409);
		const downstream = randomUUID();
		await sql`INSERT INTO users (id,email,budget_max) VALUES (${site},${site + '@example.test'},100)`;
		await sql`INSERT INTO moonlight_user_group_authorizations (user_id,gateway_group_id) VALUES (${site},${group.id})`;
		await sql`INSERT INTO api_keys (id,key,user_id,moonlight_enabled,moonlight_group_id) VALUES (${downstream},${downstream},${site},TRUE,${group.id})`;
		const headers = {authorization:'Bearer '+downstream,'content-type':'application/json'};
		const models = await fetch(proxy + '/v1/models',{headers});
		assert.equal(models.status,200);
		assert.ok((await models.json()).data.some(item=>item.id===model));
		const call = async () => {
			const response = await fetch(proxy + '/v1/chat/completions',{headers,method:'POST',body:JSON.stringify({model,messages:[{role:'user',content:'test'}]})});
			assert.equal(response.status,200,await response.text());
		};
		await call();
		assert.deepEqual(calls.splice(0),[['/v1/chat/completions',0,'up-a']]);
		fail = true;
		await call();
		assert.deepEqual(calls.splice(0),[['/v1/chat/completions',0,'up-a'],['/v1/chat/completions',1,'up-b']]);
		await page.getByText('Group settings and billing',{exact:true}).click();
		await page.getByLabel('Description',{exact:true}).fill('edit retained after back');
		await button('Complete mappings').click();
		await page.getByRole('heading', {name:'Complete mappings for ' + model}).waitFor();
		await page.goBack();
		await page.getByLabel('Description',{exact:true}).waitFor();
		assert.equal(await page.getByLabel('Description',{exact:true}).inputValue(),'edit retained after back');
		await page.setViewportSize({width:390,height:844});
		await page.goto(keyLink(0), {timeout:90000,waitUntil:'domcontentloaded'});
		await button('Model mappings').click();
		const mappingRow = page.locator('div.rounded.border.p-2').filter({ hasText: 'up-a' });
		await button('Disable mapping',mappingRow).click();
		const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText:'up-a' });
		await dialog.getByText(groupName,{exact:false}).waitFor();
		await button('Cancel',dialog).click();
		assert.equal((await api(mapPath)).mappings[0].enabled,true);
		await button('Disable mapping',mappingRow).click();
		await button('Disable mapping',dialog).click();
		await button('Enable mapping',mappingRow).waitFor();
		assert.equal((await api(mapPath)).mappings[0].enabled,false);
		await button('Enable mapping',mappingRow).click();
		await button('Disable mapping',mappingRow).waitFor();
		assert.deepEqual((await api(mapPath)).mappings.map(mapping=>[mapping.id,mapping.enabled]),[[current.id,true]]);
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
		fail = false;
		const bPath = prefix + '/resources/' + resources[1] + '/mappings';
		const b = (await api(bPath)).mappings.find(mapping => mapping.upstream_model_name === 'up-b');
		const a = (await api(mapPath)).mappings[0];
		await api(mapPath + '/' + a.id, { enabled:true, version:a.version, impact:a.impact, capabilities:{endpoints:[{protocol:'anthropic',operation:'messages'}]} }, 'PATCH');
		await api(bPath + '/' + b.id, { enabled:true, version:b.version, impact:b.impact, capabilities:{endpoints:[{protocol:'openai',operation:'responses'},{protocol:'anthropic',operation:'messages'}]} }, 'PATCH');
		const groupPath = 'moonlight/groups/' + group.id + '/routes';
		for (const [prefer_request_protocol, allow_protocol_conversion, expected] of [
			[true, true, ['/v1/responses',1,'up-b']], [false, true, ['/anthropic/v1/messages',0,'up-a']],
			[true, false, ['/v1/responses',1,'up-b']], [false, false, ['/v1/responses',1,'up-b']],
		]) {
			const { name, description, enabled, policy_version, billing_mode, break_even_enabled, billing_multiplier, models } = await api(groupPath);
			await api(groupPath,{ name, description, enabled, policy_version, billing_mode, billing_multiplier, break_even_enabled,
				prefer_request_protocol, allow_protocol_conversion, models:models.map(route => ({...route, sticky_enabled:false})), request_id:randomUUID() }, 'PUT');
			const response = await fetch(proxy + '/v1/responses', {headers,method:'POST',body:JSON.stringify({model,input:'test'})});
			assert.equal(response.status,200,await response.text());
			assert.deepEqual(calls.splice(0),[expected]);
		}
		await page.waitForFunction(async ({ groupId, model }) => {
				const response = await fetch('/api/admin/request-logs?model_id=' + encodeURIComponent(model));
				const result = await response.json();
				return result.data?.some(log => log.historical_route?.group_id === groupId && log.historical_route.model_id === model);
		}, { groupId: group.id, model }, { polling: 500, timeout: 10000 });
		console.log('PASS Responses protocol combinations, direct preference within B and historical settlement route');
		await page.evaluate(() => sessionStorage.clear());
		const bookmark = '/gateway/routes?model_id='+model+'&provider_id='+site;
		await page.goto(bookmark);
		await page.getByText('Choose a group and resource').waitFor();
		assert.equal(await page.locator('.ml-preview .ml-actions button').count(),2);
		await page.locator('.ml-preview .ml-actions button').first().click();
		await page.locator('.ml-model-detail h3').waitFor();
		assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth));
		await page.locator('.ml-current').click();
		await page.locator('.ml-model-sidebar button').press('Enter');
		await page.goto('/gateway/group-routes?source=log&group_id=deleted&model_id='+model+'&route_group='+encodeURIComponent(group.name));
		await page.getByText(/This legacy link no longer/).waitFor();
		await page.goto('/gateway/group-routes?source=log&group_id='+group.id+'&model_id='+model);
		await page.locator('.ml-model-detail h3').waitFor();
		const legacy = await api('moonlight/groups',{name:'Legacy group',selection_strategy:'sticky_priority'});
		await sql`UPDATE moonlight_gateway_groups SET sticky_idle_ttl_seconds=90 WHERE id=${legacy.id}`;
		await sql`INSERT INTO moonlight_gateway_group_resources(gateway_group_id,resource_id) VALUES(${legacy.id},${resources[0]})`;
		await page.goto('/gateway/group-routes?group_id='+legacy.id);
		const changeSource = async (title,cancel=false) => {
			const restore = title === 'Preview undo of last edit';
			await button(title).click();
			const dialog = page.getByRole('dialog',{name:title});
			await dialog.getByText('Policies, prices and references').waitFor();
			if (restore) {
				const policies = dialog.locator('section > section > p').filter({hasText:'Prefer the last successful resource'});
				assert.equal(await policies.filter({hasText:'Affinity TTL (seconds) 90'}).count(),2);
			}
			assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)));
			if (cancel) await page.keyboard.press('Escape');
			else await button(restore ? 'Confirm undo of last edit' : 'Confirm source change',dialog).click();
			await dialog.waitFor({state:'hidden'});
		};
		await changeSource('Preview migration',true);
		const legacyPath='moonlight/groups/'+legacy.id+'/routes';
		assert.equal((await api(legacyPath)).model_routing_enabled,false);
		await changeSource('Preview migration');
		const frozen = await api(legacyPath);
		assert.equal(frozen.model_routing_enabled,true);
		await page.getByLabel('Weight',{exact:true}).first().fill('27');
		await button('Save group').click();
		await page.getByText('Saved and verified',{exact:true}).waitFor();
		assert.equal(await button('Preview rollback').count(),0);
		await changeSource('Preview undo of last edit',true);
		assert.equal((await api(legacyPath)).models[0].targets[0].weight,27);
		await changeSource('Preview undo of last edit');
		const restored = await api(legacyPath);
		assert.deepEqual(restored.models,frozen.models);
		assert.equal(restored.selection_strategy,'sticky_priority');
		assert.equal(restored.sticky_idle_ttl_seconds,90);
		assert.equal(restored.policy_version,frozen.policy_version+2);
		assert.equal(restored.model_routing_enabled,true);
		await changeSource('Preview rollback');
		assert.equal((await api(legacyPath)).policy_version,frozen.policy_version+3);
		console.log('PASS migrated group edit, cancel undo, restore snapshot and separate source rollback');
		assert.equal((await api(legacyPath)).model_routing_enabled,false);
		await sql`INSERT INTO api_keys(id,key,user_id,name) VALUES(${site},${randomUUID()},${site},'Legacy key')`;
		await page.setViewportSize({width:1280,height:900});
		await page.goto('/gateway/keys');
		await page.getByText('Legacy key',{exact:true}).click();
		await select('MoonLight group').selectOption(group.id);
		await changeSource('Preview migration');
		assert.equal((await api('moonlight/keys/'+site+'/access')).key.moonlight_enabled,true);
		await page.getByText('Legacy key',{exact:true}).click();
		await changeSource('Preview rollback');
		assert.equal((await api('moonlight/keys/'+site+'/access')).key.moonlight_enabled,false);
		console.log('PASS filters, shared draft, ambiguous supplier bookmark, historical ID and deletion, source preview/cancel/confirm/rollback on group and key');
		assert.deepEqual(pageErrors,[]);
		console.log('PASS modal keyboard tabs, standalone-account mapping entry, zero resources, selected-key discovery, same-name zero writes, single and batch confirmation, draft return, two candidate views, primary/backup reload, references and mismatch, proxy models and 503 failover; 390px disable impact, cancel, disable, same-ID restore');
	} finally {
		await browser?.close();
		upstream.closeAllConnections();
		await new Promise(resolve=>upstream.close(resolve));
	}
}

const root = postgres(target.href, options);
const database = 'm84_' + randomUUID().replaceAll('-', '');
const url = new URL('/' + database, target).href;
const sql = postgres(url, options);
let created = false;
try {
	await root`CREATE DATABASE ${root(database)} TEMPLATE template0`;
	created = true;
	await runPostgresMigrations(url);
	await withServices(url, services => check(services, sql));
} finally {
	try {
		await sql.end();
		if (created) await root`DROP DATABASE ${root(database)}`;
	} finally {
		await root.end();
	}
}
