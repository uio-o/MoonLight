import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import { NextIntlClientProvider } from 'next-intl';
import { act, createElement as h } from 'react';
import { AccountDiscovery } from './account-discovery';

async function renderAuthorization(t: TestContext, locale: string) {
	const messages = JSON.parse(readFileSync(new URL('../../../../messages/' + locale + '.json', import.meta.url), 'utf8'));
	const window = new Window();
	const restoreGlobals: (() => void)[] = [];
	for (const [key, value] of Object.entries({ window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { value, configurable: true });
		restoreGlobals.push(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key); });
	}
	let version = '1';
	const attempts: string[] = [];
	t.mock.method(globalThis, 'fetch', async (_path: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return Response.json({ success: true, data: {
			version, configured: false, base_url: 'https://example.test/panel', site_base: 'https://example.test/panel',
			subject: null, counts: [], items: [],
		} });
		const body = JSON.parse(String(init.body));
		if (body.preview) return Response.json({ success: true, data: { version: null } });
		assert.equal(body.verify, true);
		attempts.push(body.version);
		if (body.version !== version) {
			return Response.json({ success: false, code: 'SUPPLIER_VERSION_CONFLICT' }, { status: 409 });
		}
		return Response.json({ success: true, data: { subject: '7', username: 'member' } });
	});
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(document.body);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			await window.happyDOM.close();
		} finally {
			restoreGlobals.forEach(restore => restore());
		}
	});
	await act(async () => root.render(h(NextIntlClientProvider, { locale, messages, timeZone: 'UTC', children: h(AccountDiscovery, {
		accountName: 'Ordinary user', url: '/discovery', canWrite: true, sub2: false, choices: [], localGroups: [],
		onKeyMode: () => {}, onBusy: () => {}, refresh: async () => {}, onGroup: () => {},
	}) })));
	const details = window.document.querySelector('details');
	assert.ok(details);
	await act(async () => {
		details.open = true;
		details.dispatchEvent(new window.Event('toggle'));
	});
	return { window, details, messages, attempts, bumpVersion: () => { version = '2'; } };
}

for (const locale of ['en', 'zh', 'ja', 'ko']) {
	test('New API displays PAT expiry guidance in ' + locale, async t => {
		const { details, messages } = await renderAuthorization(t, locale);
		assert.ok(details.open);
		assert.ok(details.textContent.includes(messages.providers.discovery.hint));
	});
}

test('New API keeps authorization open and retries with the refreshed account version after a 409', async t => {
	const { window, details, messages, attempts, bumpVersion } = await renderAuthorization(t, 'zh');
	const panel = window.document.body;
	const verify = () => {
		const button = [...panel.querySelectorAll('button')].find(button => button.textContent === messages.providers.discovery.verify);
		assert.ok(button);
		assert.equal(button.disabled, false);
		return button;
	};
	const pat = [...details.querySelectorAll('input')].find(input => input.type === 'password');
	assert.ok(pat);
	const value = 'nap_' + (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 43);
	const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
	assert.ok(setValue);
	await act(async () => {
		setValue.call(pat, value);
		pat.dispatchEvent(new window.Event('input', { bubbles: true }));
	});
	bumpVersion();
	await act(async () => verify().click());
	assert.deepEqual(attempts, ['1']);
	assert.ok(panel.querySelector('details[open]') === details, 'Authorization should remain open after the conflict');
	assert.ok(messages.providers.discovery.verifyConflict);
	assert.equal(details.querySelector('[role=alert]')?.textContent, messages.providers.discovery.verifyConflict);
	assert.ok(pat.value === value);
	assert.equal(details.querySelector('[role=status]'), null);
	await act(async () => verify().click());
	assert.deepEqual(attempts, ['1', '2']);
	assert.equal(details.querySelector('[role=alert]'), null);
	assert.match(details.querySelector('[role=status]')?.textContent ?? '', /member · #7/);
});
