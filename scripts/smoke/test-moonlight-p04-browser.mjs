import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import postgres from 'postgres';
import { runPostgresMigrations } from '../../packages/core/src/migrate/postgres-runner.js';
import { host, listen, options, target, withServices } from './moonlight-services.js';

const chatModel = 'p04-chat';
const imageModel = 'p04-images';
const resources = ['p04-primary', 'p04-backup', 'p04-image'];
const names = ['P04 Primary', 'P04 Backup', 'P04 Image'];
const upstreamNames = ['up-primary', 'up-backup', 'up-image'];
const site = 'p04-supplier';
const price = JSON.stringify({ tiers: [{ upto: null, input_price: 100000, output_price: 200000 }] });
const cost = JSON.stringify({ tiers: [{ upto: null, input_price: 60000, output_price: 60000 }] });

async function seed(sql, port) {
  const endpoint = JSON.stringify({ openai: { base: 'http://' + host + ':' + port + '/v1' } });
  await sql`INSERT INTO providers(id,name,kind,endpoints,api_key,status)
    VALUES(${site},${site},'openai',${endpoint},${randomUUID()},'active')`;
  await sql`INSERT INTO moonlight_supplier_accounts(id,provider_id,name,account_kind)
    VALUES(${site},${site},'P04 Account','custom')`;
  for (const model of [chatModel, imageModel]) {
    await sql`INSERT INTO moonlight_gateway_models(id,name,pricing_profile) VALUES(${model},${model},${price})`;
  }
  for (const [index, id] of resources.entries()) {
    const model = index === 2 ? imageModel : chatModel;
    const capabilities = sql.json({ endpoints: [{ protocol: 'openai', operation: index === 2 ? 'images.generations' : 'chat' }] });
    await sql`INSERT INTO moonlight_resources(id,supplier_account_id,external_id,name,credential_ref)
      VALUES(${id},${site},${id},${names[index]},${site})`;
    await sql`INSERT INTO moonlight_resource_model_mappings(id,resource_id,gateway_model_id,upstream_model_name,
      upstream_protocol,capabilities,upstream_pricing_profile)
      VALUES(${randomUUID()},${id},${model},${upstreamNames[index]},'openai',${capabilities},${cost})`;
  }
}

function controls(page) {
  const button = (name, root = page) => root.getByRole('button', { name, exact: true });
  const select = (name, root = page) => root.locator('label').filter({ hasText: new RegExp('^' + name) }).locator('select');
  const card = (model = chatModel) => page.locator('[data-route-model="' + model + '"]');
  const row = (index, root = page) => root.locator('[data-route-resource="' + resources[index] + '"]');
  const preview = select('Request operation for candidates and preview');
  return { button, select, card, row, preview };
}

async function read(page, path) {
  const response = await page.request.get('/api/admin/moonlight/' + path);
  assert.equal(response.status(), 200, path);
  return (await response.json()).data;
}

async function submit(page, method, trigger) {
  const response = page.waitForResponse(res => res.request().method() === method &&
    new URL(res.url()).pathname.startsWith('/api/admin/moonlight/group'));
  await trigger();
  const saved = await response;
  return { status: saved.status(), body: saved.request().postDataJSON(), result: await saved.json() };
}

async function createDraft(page, width, pageErrors, browserRequests) {
  const { button, select, card, row, preview } = controls(page);
  const name = 'P04 ' + width;
  const landing = await page.goto('/gateway/group-routes');
  const createButton = page.getByRole('button', { name: /Create group with routes/ });
  try {
    assert.equal(landing.status(), 200);
    await createButton.waitFor({ state: 'visible', timeout: 15000 });
  } catch (error) {
    const buttons = await page.locator('button:visible').allTextContents().catch(() => []);
    const body = await page.locator('body').innerText().catch(() => '');
    const diagnostics = {
      viewport: width,
      landing: { url: landing.url(), status: landing.status() },
      body: body.replace(/(?:bearer\\s+)[^\\s]+/gi, 'Bearer [redacted]'),
      visibleButtons: buttons.map(text => text.trim()).filter(Boolean),
      pageErrors: [...pageErrors],
      requests: [...browserRequests],
    };
    await mkdir('data/m87-acceptance', { recursive: true });
    await page.screenshot({ path: 'data/m87-acceptance/p04-debug.png', fullPage: true }).catch(() => {});
    await writeFile('data/m87-acceptance/p04-debug.json', JSON.stringify(diagnostics, null, 2));
    console.error('P04 first-screen diagnostics', JSON.stringify(diagnostics));
    throw error;
  }
  const firstScreen = {
    viewport: width,
    landing: { url: landing.url(), status: landing.status() },
    body: (await page.locator('body').innerText()).replace(/(?:bearer\\s+)[^\\s]+/gi, 'Bearer [redacted]'),
    visibleButtons: (await page.locator('button:visible').allTextContents()).map(text => text.trim()).filter(Boolean),
    pageErrors: [...pageErrors],
    requests: [...browserRequests],
  };
  console.log('P04 first-screen diagnostics', JSON.stringify(firstScreen));
  await mkdir('data/m87-acceptance', { recursive: true });
  await writeFile('data/m87-acceptance/p04-debug.json', JSON.stringify(firstScreen, null, 2));
  await page.screenshot({ path: 'data/m87-acceptance/p04-debug.png', fullPage: true });
  await createButton.click();
  await page.getByLabel('Group name', { exact: true }).fill(name);
  await page.getByLabel('Description', { exact: true }).fill('retained P04 draft');
  await select('Add model').selectOption(imageModel);
  await preview.selectOption('images.generations');
  await select('Add resource', card(imageModel)).selectOption(resources[2]);
  await select('Add model').selectOption(chatModel);
  await preview.selectOption('responses');
  await select('Add resource', card()).selectOption(resources[0]);
  await select('Add resource', card()).selectOption(resources[1]);
  await card().getByText('0 native · 2 require conversion', { exact: true }).waitFor();
  await row(0, card()).getByLabel('Weight', { exact: true }).fill('3');
  await row(1, card()).getByLabel('Weight', { exact: true }).fill('2');
  await row(1, card()).getByLabel('Priority', { exact: true }).fill('5');
  await page.getByRole('checkbox', { name: 'Allow protocol conversion', exact: true }).uncheck();
  if (process.env.P04_BASELINE !== '1') {
    assert.equal(await button('Save group').isDisabled(), true);
    const issue = page.getByRole('button', { name: chatModel + ' · ' + names[0] + ' · responses', exact: true });
    await issue.click();
    assert.equal(await row(0, card()).evaluate(el => el === document.activeElement), true);
  }
  await preview.selectOption('chat');
  const summary = card().locator('.ml-preview').last();
  await summary.getByText('2 native · 0 require conversion', { exact: true }).waitFor();
  assert.equal(await summary.getByRole('listitem').filter({ hasText: 'Direct' }).count(), 2);
  if (process.env.P04_BASELINE !== '1') {
    await preview.selectOption('responses');
    await summary.getByText('0 native · 0 require conversion', { exact: true }).waitFor();
    assert.equal(await select('Request operation checked on save', row(0, card())).inputValue(), 'chat');
    await preview.selectOption('chat');
    await button('Keep draft and close').click();
    await page.getByRole('button', { name: /Resume draft/ }).click();
    await page.reload();
    assert.equal(await preview.inputValue(), 'chat');
    assert.equal(await page.getByLabel('Description', { exact: true }).inputValue(), 'retained P04 draft');
  }
  const saved = await submit(page, 'POST', () => button('Save group').click());
  const operations = Object.fromEntries(saved.body.candidate_operations.map(item => [item.resource_id, item.operation]));
  const stored = (await read(page, 'groups')).find(group => group.name === name);
  console.log(JSON.stringify({ width, native: 2, operations, status: saved.status, persisted: !!stored }));
  if (process.env.P04_BASELINE === '1') {
    assert.equal(saved.status, 400);
    assert.equal(saved.result.code, 'group_route_save_rejected');
    assert.equal(stored, undefined);
    assert.deepEqual(operations, { [resources[0]]: 'responses', [resources[1]]: 'responses', [resources[2]]: 'images.generations' });
    // Confirm the baseline workaround with the same selections in the same draft.
    await page.getByText(/Draft retained/).first().waitFor();
    await row(0, card()).getByRole('button', { name: 'Remove', exact: true }).click();
    await row(1, card()).getByRole('button', { name: 'Remove', exact: true }).click();
    await select('Add resource', card()).selectOption(resources[0]);
    await select('Add resource', card()).selectOption(resources[1]);
    assert.equal((await submit(page, 'POST', () => button('Save group').click())).status, 201);
    await page.getByText('Saved and verified', { exact: true }).waitFor();
    console.log('Baseline workaround: remove/add → 201');
    return;
  }
  assert.equal(saved.status, 201, saved.result.message);
  assert.deepEqual(operations, { [resources[0]]: 'chat', [resources[1]]: 'chat', [resources[2]]: 'images.generations' });
  assert.equal(saved.body.allow_protocol_conversion, false);
  assert.equal(saved.body.policy_version, null);
  await page.getByText('Saved and verified', { exact: true }).waitFor();
  const path = 'groups/' + stored.id + '/routes';
  const state = await read(page, path);
  assert.equal(state.policy_version, saved.result.data.policy_version);
  assert.equal(state.allow_protocol_conversion, false);
  assert.equal(state.description, 'retained P04 draft');
  assert.deepEqual(state.models.find(route => route.gateway_model_id === imageModel).targets.map(edge => edge.resource_id), [resources[2]]);
  assert.deepEqual(state.models.find(route => route.gateway_model_id === chatModel).targets.map(edge =>
    [edge.resource_id, edge.priority, edge.weight, edge.enabled]), [
    [resources[0], 10, 3, true], [resources[1], 5, 2, true],
  ]);
  await page.reload();
  await page.getByRole('button', { name: new RegExp(name + '.*Edit routes') }).click();
  await card().getByText('Primary · 10', { exact: true }).waitFor();
  await card().getByText('Fallback · 5', { exact: true }).waitFor();
  assert.equal(await row(0, card()).getByLabel('Weight', { exact: true }).inputValue(), '3');
  assert.equal(await row(1, card()).getByLabel('Weight', { exact: true }).inputValue(), '2');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  return { stored, saved };
}

async function check({ admin, proxy, cookie }, sql, calls) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ baseURL: admin, viewport: { width, height: 844 }, reducedMotion: 'reduce' });
      const pageErrors = [];
      const browserRequests = [];
      try {
        page.setDefaultTimeout(15000);
        await page.route('**/*', route => new URL(route.request().url()).origin === admin ? route.continue() : route.abort());
        await page.context().addCookies([
          { name: 'NEXT_LOCALE', value: 'en', url: admin },
          { name: 'admin_session', value: cookie.slice('admin_session='.length), url: admin },
        ]);
        page.on('pageerror', error => pageErrors.push(error.message));
        page.on('requestfailed', request => browserRequests.push({
          kind: 'requestfailed', method: request.method(), path: new URL(request.url()).pathname,
          error: request.failure()?.errorText,
        }));
        page.on('response', response => {
          const path = new URL(response.url()).pathname;
          if (response.status() >= 400 && (path.includes('/api/auth/login') || path.includes('group-route-catalog')))
            browserRequests.push({ kind: 'http-error', method: response.request().method(), path, status: response.status() });
        });
        const outcome = await createDraft(page, width, pageErrors, browserRequests);
        if (outcome) {
          await checkProxy(page, proxy, sql, calls, outcome);
          await checkExisting(page, outcome.stored, width, sql);
        }
        assert.deepEqual(pageErrors, []);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}

async function checkExisting(page, stored, width, sql) {
  const { button, select, row, card, preview } = controls(page);
  const path = 'groups/' + stored.id + '/routes';
  const initial = await read(page, path);
  // Create an existing group with a persisted primary and add the backup in resource view.
  const { name, description, enabled, policy_version, prefer_request_protocol, allow_protocol_conversion } = initial;
  const models = initial.models.map(route => route.gateway_model_id === chatModel
    ? { ...route, targets: route.targets.filter(edge => edge.resource_id !== resources[1]) }
    : route);
  const seeded = await page.request.put('/api/admin/moonlight/' + path, {
    headers: { origin: new URL(page.url()).origin },
    data: { name, description, enabled, policy_version, prefer_request_protocol, allow_protocol_conversion,
      models, request_id: randomUUID() },
  });
  assert.equal(seeded.status(), 200);
  let version = (await seeded.json()).data.policy_version;
  await page.reload();
  await page.getByRole('button', { name: new RegExp(name + '.*Edit routes') }).click();
  await page.getByText('Group settings and billing', { exact: true }).click();
  const conversion = page.getByRole('checkbox', { name: 'Allow protocol conversion', exact: true });
  await conversion.check();
  await preview.selectOption('responses');
  assert.equal(await conversion.isChecked(), true);
  assert.equal(await preview.inputValue(), 'responses');
  // Remove and re-add the saved Chat-only primary before simulating an older session.
  await button('By model').click();
  const primary = row(0, card());
  await primary.getByRole('button', { name: 'Remove', exact: true }).click();
  await select('Add resource', card()).selectOption(resources[0]);
  await row(0, card()).getByLabel('Weight', { exact: true }).fill('3');
  await conversion.uncheck();
  await preview.selectOption('chat');
  assert.equal(await button('Save group').isEnabled(), true);
  const persistedSave = await submit(page, 'PUT', () => button('Save group').click());
  assert.equal(persistedSave.status, 200, JSON.stringify(persistedSave.result));
  assert.equal(persistedSave.body.candidate_operations, undefined);
  await page.getByText('Saved and verified', { exact: true }).waitFor();
  const afterReadd = await read(page, path);
  assert.ok(afterReadd.models.find(route => route.gateway_model_id === chatModel)
    .targets.some(edge => edge.resource_id === resources[0]));
  version = afterReadd.policy_version;
  console.log('PASS ' + width + 'px persisted Chat target remove/re-add in Responses preview: Chat save 200, no candidate_operations, detail retains target');

  // Restore an older dirty session without persistedTargetKeys, then repeat the UI remove/re-add.
  const descriptionInput = page.getByLabel('Description', { exact: true });
  if (!(await descriptionInput.isVisible().catch(() => false)))
    await page.getByText('Group settings and billing', { exact: true }).click();
  await descriptionInput.fill('persisted baseline compatibility');
  await conversion.check();
  await preview.selectOption('responses');
  await page.waitForFunction(name => {
    const key = Object.keys(sessionStorage).find(item => item.startsWith('moonlight.routes:'));
    if (!key) return false;
    try { const session = JSON.parse(sessionStorage.getItem(key)); return session.draft?.name === name && session.dirty; }
    catch { return false; }
  }, name);
  await page.evaluate(() => {
    const key = Object.keys(sessionStorage).find(item => item.startsWith('moonlight.routes:'));
    if (!key) throw new Error('Expected the dirty route editor session in sessionStorage');
    const session = JSON.parse(sessionStorage.getItem(key));
    delete session.persistedTargetKeys;
    sessionStorage.setItem(key, JSON.stringify(session));
  });
  await page.reload();
  const groupSettings = page.getByText('Group settings and billing', { exact: true });
  await groupSettings.waitFor({ state: 'visible' });
  await groupSettings.click();
  await conversion.waitFor({ state: 'visible' });
  const restoredGroupName = page.getByLabel('Group name', { exact: true });
  const restoredDescription = page.getByLabel('Description', { exact: true });
  await restoredGroupName.waitFor({ state: 'visible' });
  await restoredDescription.waitFor({ state: 'visible' });
  assert.equal(await page.getByRole('button', { name: 'Load and compare current version', exact: true }).count(), 0);
  assert.equal(await button('Save group').isEnabled(), true);
  assert.equal(await conversion.isChecked(), true);
  assert.equal(await preview.inputValue(), 'responses');
  await button('By model').click();
  await row(0, card()).getByRole('button', { name: 'Remove', exact: true }).click();
  await select('Add resource', card()).selectOption(resources[0]);
  await row(0, card()).getByLabel('Weight', { exact: true }).fill('3');
  await conversion.uncheck();
  await preview.selectOption('chat');
  assert.equal(await button('Save group').isEnabled(), true);
  const legacyBaselineSave = await submit(page, 'PUT', () => button('Save group').click());
  assert.equal(legacyBaselineSave.status, 200, JSON.stringify(legacyBaselineSave.result));
  assert.equal(legacyBaselineSave.body.candidate_operations, undefined);
  await page.getByText('Saved and verified', { exact: true }).waitFor();
  const legacyReadback = await read(page, path);
  assert.equal(legacyReadback.description, 'persisted baseline compatibility');
  assert.ok(legacyReadback.models.find(route => route.gateway_model_id === chatModel)
    .targets.some(edge => edge.resource_id === resources[0]));
  version = legacyReadback.policy_version;
  console.log('PASS ' + width + 'px missing cached baseline restores without conflict: Save enabled, remove/re-add PUT 200, no candidate_operations, target read back');
  await conversion.check();
  await preview.selectOption('responses');
  await button('By resource').click();
  if (width === 390) await page.locator('.ml-current').click();
  await page.locator('.ml-model-sidebar button').filter({ hasText: names[1] }).click();
  await select('Assign to model').selectOption(chatModel);
  await row(1).getByLabel('Weight', { exact: true }).fill('4');
  await row(1).getByLabel('Priority', { exact: true }).fill('6');
  await conversion.uncheck();
  await preview.selectOption('chat');
  const operation = select('Request operation checked on save', row(1));
  assert.equal(await operation.inputValue(), 'chat');
  await button('By model').click();
  await card().getByText('2 native · 0 require conversion', { exact: true }).waitFor();

  const setBackupMapping = async (operation) => {
    const capabilities = sql.json({ endpoints: [{ protocol: 'openai', operation }] });
    await sql`UPDATE moonlight_resource_model_mappings SET capabilities=${capabilities}
      WHERE resource_id=${resources[1]} AND gateway_model_id=${chatModel}`;
  };
  await setBackupMapping('responses');
  const rejected = await submit(page, 'PUT', () => button('Save group').click());
  assert.equal(rejected.status, 400);
  assert.equal(rejected.result.code, 'group_route_save_rejected');
  const locate = op => page.getByRole('button', { name: chatModel + ' · ' + names[1] + ' · ' + op, exact: true });
  await locate('chat').click();
  const backup = row(1, card());
  const checked = select('Request operation checked on save', backup);
  assert.equal(await backup.evaluate(el => el === document.activeElement), true);
  await checked.selectOption('responses');
  assert.equal(await button('Save group').isEnabled(), true);
  assert.equal((await read(page, path)).policy_version, version);
  await button('Complete mappings', backup).click();
  await page.getByRole('heading', { name: 'Complete mappings for ' + chatModel }).waitFor();
  await setBackupMapping('chat');
  await button('Return to group').click();
  await locate('responses').click();
  assert.equal(await backup.getByLabel('Weight', { exact: true }).inputValue(), '4');
  assert.equal(await backup.getByLabel('Priority', { exact: true }).inputValue(), '6');
  await checked.selectOption('chat');

  // Let the real write succeed while simulating a lost response. Retry must replay the same receipt.
  const url = '**/api/admin/moonlight/' + path;
  let lostBody, lostStatus;
  await page.route(url, async route => {
    if (route.request().method() !== 'PUT') return route.fallback();
    lostBody = route.request().postDataJSON();
    const response = await route.fetch();
    lostStatus = response.status();
    await route.abort();
  });
  await button('Save group').click();
  await page.getByText(/Draft retained/).first().waitFor();
  assert.equal(lostStatus, 200);
  await page.unroute(url);
  await page.reload();
  const retried = await submit(page, 'PUT', () => button('Retry and verify').click());
  assert.equal(retried.status, 200);
  assert.deepEqual(retried.body, lostBody);
  assert.equal(retried.body.policy_version, version);
  assert.deepEqual(retried.body.candidate_operations, [{ model_id: chatModel, resource_id: resources[1], operation: 'chat' }]);
  await page.getByText('Saved and verified', { exact: true }).waitFor();
  const final = await read(page, path);
  assert.equal(final.policy_version, version + 1);
  assert.equal(final.allow_protocol_conversion, false);
  assert.deepEqual(final.models.find(route => route.gateway_model_id === imageModel), initial.models.find(route => route.gateway_model_id === imageModel));
  assert.deepEqual(final.models.find(route => route.gateway_model_id === chatModel).targets.map(edge =>
    [edge.resource_id, edge.priority, edge.weight]), [[resources[0], 10, 3], [resources[1], 6, 4]]);
  const catalog = await read(page, 'group-route-catalog');
  assert.deepEqual(resources.map((id, index) => catalog.mappings.find(mapping =>
    mapping.resource_id === id && mapping.gateway_model_id === (index === 2 ? imageModel : chatModel)
  ).endpoints.map(endpoint => endpoint.operation)), [['chat'], ['chat'], ['images.generations']]);
  assert.notEqual(retried.body.request_id, rejected.body.request_id);

  // A stale UI draft must lock editing and saving after the server advances the policy version.
  if (!(await page.getByLabel('Description', { exact: true }).isVisible().catch(() => false))) {
    await page.getByText('Group settings and billing', { exact: true }).click();
  }
  await page.getByLabel('Description', { exact: true }).fill('stale local draft');
  const conflict = await page.request.put('/api/admin/moonlight/' + path, {
    headers: { origin: new URL(page.url()).origin },
    data: { name: final.name, description: 'concurrent server update', enabled: final.enabled,
      policy_version: final.policy_version, prefer_request_protocol: final.prefer_request_protocol,
      allow_protocol_conversion: final.allow_protocol_conversion, models: final.models,
      request_id: randomUUID() },
  });
  assert.equal(conflict.status(), 200);
  const staleAttempt = await submit(page, 'PUT', () => button('Save group').click());
  assert.equal(staleAttempt.status, 409);
  await button('Load and compare current version').click();
  await page.getByRole('button', { name: 'Keep draft and use current version', exact: true }).waitFor();
  assert.equal(await button('Save group').isDisabled(), true);
  await page.reload();
  await page.getByRole('button', { name: 'Keep draft and use current version', exact: true }).waitFor();
  await page.getByText('Group settings and billing', { exact: true }).click();
  assert.equal(await descriptionInput.inputValue(), 'stale local draft');
  assert.equal(await descriptionInput.isDisabled(), true);
  assert.equal(await button('Save group').isDisabled(), true);
  console.log('PASS ' + width + 'px stale policy version: 409, draft retained and locked after reload');
  console.log('PASS ' + width + 'px existing group: resource view, confirmed 400, mapping return, per-target correction, same-payload replay with one version increment');

}

async function checkProxy(page, proxy, sql, calls, { stored, saved }) {
  const invalid = await page.request.post('/api/admin/moonlight/group-routes', {
    headers: { origin: new URL(page.url()).origin },
    data: { ...saved.body, name: 'P04 invalid', request_id: randomUUID(), candidate_operations:
      saved.body.candidate_operations.map(item => item.resource_id === resources[0] ? { ...item, operation: 'responses' } : item) },
  });
  assert.equal(invalid.status(), 400);
  assert.equal((await invalid.json()).code, 'group_route_save_rejected');
  assert.ok(!(await read(page, 'groups')).some(group => group.name === 'P04 invalid'));
  const id = randomUUID(), downstream = randomUUID();
  await sql`INSERT INTO users (id,email,budget_max) VALUES (${id},${id + '@example.test'},100)`;
  await sql`INSERT INTO moonlight_user_group_authorizations (user_id,gateway_group_id) VALUES (${id},${stored.id})`;
  await sql`INSERT INTO api_keys (id,key,user_id,moonlight_enabled,moonlight_group_id)
    VALUES (${id},${downstream},${id},TRUE,${stored.id})`;
  const headers = { authorization: 'Bearer ' + downstream, 'content-type': 'application/json' };
  calls.length = 0;
  const unsupported = await fetch(proxy + '/v1/responses', { headers, method: 'POST', body: JSON.stringify({ model: chatModel, input: 'test' }) });
  assert.equal(unsupported.status, 404);
  await unsupported.body?.cancel();
  assert.deepEqual(calls, []);
  const response = await fetch(proxy + '/v1/chat/completions', { headers, method: 'POST',
    body: JSON.stringify({ model: chatModel, messages: [{ role: 'user', content: 'test' }] }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, 'P04 fallback');
  assert.deepEqual(calls, [upstreamNames[0], upstreamNames[1]]);
  const requestId = response.headers.get('x-octafuse-request-id');
  assert.ok(requestId);
  let rows;
  for (let attempt = 0; attempt < 100; attempt++) {
    rows = await sql`SELECT l.status,l.upstream_attempt_count,l.charged_cost::float AS charged,
      s.upstream_cost::float AS upstream,s.user_charge::float AS settled
      FROM api_key_request_logs l JOIN moonlight_settlements s ON s.request_id=l.id WHERE l.id=${requestId}`;
    if (rows.length) break;
    await delay(50);
  }
  assert.deepEqual([...rows], [{ status: 'success', upstream_attempt_count: 2, charged: 0.8, upstream: 0.3, settled: 0.8 }]);
  const [user] = await sql`SELECT budget_spent::float FROM users WHERE id=${id}`;
  assert.equal(user.budget_spent, 0.8);
  console.log('PASS invalid save 400, Responses 404 with zero upstream, Chat primary 503 then backup 200, one settlement / charge 0.80 / cost 0.30');
}

const root = postgres(target.href, options);
const database = 'p04_' + randomUUID().replaceAll('-', '');
const url = new URL('/' + database, target).href;
const sql = postgres(url, options);
const calls = [];
const upstream = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  const { model } = JSON.parse(Buffer.concat(chunks).toString());
  calls.push(model);
  const primary = model === upstreamNames[0];
  res.writeHead(primary ? 503 : 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(primary ? { error: { message: 'P04 primary unavailable' } } : {
    id: 'p04-reply', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: 'P04 fallback' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  }));
});
let created = false;
try {
  await root`CREATE DATABASE ${root(database)} TEMPLATE template0`;
  created = true;
  await runPostgresMigrations(url);
  await seed(sql, await listen(upstream));
  await withServices(url, services => check(services, sql, calls), { CATALOG_BASE_URL: 'http://' + host + ':1' });
} finally {
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  try {
    await sql.end();
    if (created) await root`DROP DATABASE ${root(database)}`;
  } finally {
    await root.end();
  }
}
