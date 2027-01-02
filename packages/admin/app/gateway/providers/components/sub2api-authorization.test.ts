import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Window } from 'happy-dom';
import { NextIntlClientProvider } from 'next-intl';
import { act, createElement as h } from 'react';
import { AccountDiscovery } from './account-discovery';

test('Sub2API keeps the submitted email and upstream error after clearing the password', async t => {
	const messages = JSON.parse(readFileSync(new URL('../../../../messages/zh.json', import.meta.url), 'utf8'));
	const window = new Window();
	const restoreGlobals: (() => void)[] = [];
	for (const [key, value] of Object.entries({ window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { value, configurable: true });
		restoreGlobals.push(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key); });
	}
	const attempts: Record<string, unknown>[] = [];
	let failed = false;
	t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return Response.json({ success: true, data: {
			version: failed ? '3' : '2', configured: false, base_url: null, site_base: null, subject: null, counts: [], items: [],
			failure: failed ? { code: 'loginFailed', scope: 'login' } : null, running: false,
		} });
		const body = JSON.parse(String(init.body)) as Record<string, unknown>;
		if (body.preview) return Response.json({ success: true, data: { version: 'v0.2.32' } });
		attempts.push(body);
		failed = true;
		return Response.json({ success: false, data: { id: body.request_id, version: '3', failure: { code: 'loginFailed', scope: 'login' } } }, { status: 422 });
	});
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(window.document.body as unknown as Element);
	t.after(async () => {
		try { await act(async () => root.unmount()); await window.happyDOM.close(); }
		finally { restoreGlobals.forEach(restore => restore()); }
	});
	await act(async () => root.render(h(NextIntlClientProvider, { locale: 'zh', messages, timeZone: 'UTC', children: h(AccountDiscovery, {
		accountName: 'Test account', url: '/discovery', canWrite: true, sub2: true, choices: [], localGroups: [],
		onKeyMode: () => {}, onBusy: () => {}, refresh: async () => {},
	}) })));
	const details = window.document.querySelector('details') as unknown as HTMLDetailsElement | null;
	assert.ok(details);
	await act(async () => { details.open = true; details.dispatchEvent(new window.Event('toggle') as unknown as Event); });
	const address = details.querySelector('input[type=url]') as HTMLInputElement | null;
	const email = details.querySelector('input[type=email]') as HTMLInputElement | null;
	const password = details.querySelector('input[type=password]') as HTMLInputElement | null;
	assert.ok(address && email && password);
	const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
	assert.ok(setValue);
	await act(async () => {
		setValue.call(address, 'http://127.0.0.1:43819/api/v1');
		address.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
		setValue.call(email, 'operator@example.test');
		email.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
		setValue.call(password, 'synthetic-password');
		password.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
	});
	const authorize = [...details.querySelectorAll('button')].find(button => button.textContent === messages.providers.discovery.authorize);
	assert.ok(authorize && !authorize.disabled);
	await act(async () => authorize.click());
	assert.equal(attempts.length, 1);
	assert.equal(attempts[0].base_url, new URL(address.value).origin);
	assert.ok(details.querySelector('[role=alert]')?.textContent?.includes(messages.providers.discovery.authStage));
	assert.equal(attempts[0].email, 'operator@example.test');
	assert.equal(attempts[0].password, 'synthetic-password');
	assert.equal(email.value, 'operator@example.test');
	assert.equal(password.value, '');
	assert.equal(details.textContent?.includes(messages.providers.discovery.loginRequired), false);
	assert.ok(window.document.body.querySelector('[role=alert]')?.textContent?.includes(messages.providers.discovery.failedFirst));
	assert.ok(window.document.body.querySelector('[role=alert]')?.textContent?.includes(messages.providers.discovery.loginFailed));
});
