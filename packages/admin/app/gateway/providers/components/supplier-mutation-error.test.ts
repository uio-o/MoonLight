import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assignmentAccountKind, toggleKeyReplacement } from './supplier-key-form';
import { Window } from 'happy-dom';
import { createElement as h, act, useState } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { FeedbackProvider } from '@/components/feedback';
import { SupplierResources } from './supplier-resources';
import { supplierMutationError } from './supplier-mutation-error';

const english = 'Internal English error from the server';
const site = {
	provider: { status: 'active' },
	accounts: [{ id: 'account', name: 'Account', account_kind: 'new_api', status: 'active' }],
	groups: [],
	resources: [{ id: 'resource', name: 'Resource', supplier_account_id: 'account', resource_kind: 'legacy',
		status: 'active', fingerprint: '***', cost_multiplier: '1', mapping_count: 0 }],
};

for (const locale of ['zh', 'ja', 'ko', 'en']) {
	test('Key manager translates discovery, wallet, mapping and assignment errors in ' + locale, async t => {
		const messages = JSON.parse(readFileSync(new URL('../../../../messages/' + locale + '.json', import.meta.url), 'utf8'));
		const { providers: { supplier, discovery }, moonlightBilling: billing } = messages;
		const win = new Window();
		const globals = { window: win, document: win.document, HTMLElement: win.HTMLElement, FormData: win.FormData, IS_REACT_ACT_ENVIRONMENT: true };
		for (const [key, value] of Object.entries(globals)) {
			const previous = Object.getOwnPropertyDescriptor(globalThis, key);
			Object.defineProperty(globalThis, key, { value, configurable: true });
			t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
		}
		const { createRoot } = await import('react-dom/client');
		const root = createRoot(document.body);
		const reject = (status: number, code?: string) => Response.json({ success: false, message: english, code }, { status });
		let siteAvailable = false;
		let discoveryAvailable = false;
		let discoveryFailed = true;
		let resourceCode = 'SUPPLIER_DUPLICATE_CREDENTIAL';
		t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit = {}) => {
			if (path.includes('/wallet')) return init.method === 'POST' ? reject(409, 'WALLET_REFERENCE_CONFLICT') : reject(403);
			if (path.endsWith('/mappings')) return reject(404);
			if (path.includes('/discovery')) {
				if (init.method === 'POST') return reject(400);
				if (!discoveryAvailable) return reject(403);
				return Response.json({ success: true, data: { configured: true, base_url: 'https://example.test', counts: [], items: [],
					failure: discoveryFailed ? { code: 'access', scope: 'self' } : null } });
			}
			if (init.method === 'PATCH') return reject(409, resourceCode);
			if (!siteAvailable) return reject(404);
			return Response.json({ success: true, data: site });
		});
		function button(label: string) {
			const target = Array.from(document.querySelectorAll('button')).find(el => el.textContent === label);
			assert.ok(target, label);
			return target;
		}
		function hasAlert(label: string) {
			assert.ok(label && Array.from(document.querySelectorAll('[role=alert]')).some(el => el.textContent?.includes(label)), label);
			assert.ok(!document.body.textContent?.includes(english));
		}
		async function submit(label: string) {
			const form = button(label).closest('form');
			assert.ok(form);
			await act(async () => { form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
		}
		try {
			function ResourceWorkspace() {
				const [mapping, setMapping] = useState(false);
				return h('div', null, h('button', { onClick: () => setMapping(false) }, 'Return'), h(SupplierResources,
					{ siteId: 'demo', mapping, onOpenMapping: () => setMapping(true), canWrite: true, visible: true, setBusy: () => {} }));
			}
			const resources = h(ResourceWorkspace);
			await act(async () => root.render(h(NextIntlClientProvider, { locale, messages, timeZone: 'UTC',
				children: h(FeedbackProvider, { children: resources }) })));
			hasAlert(supplier.itemMissing);
			siteAvailable = true;
			await act(async () => button(messages.common.reload).click());
			hasAlert(supplier.accessDenied);
			discoveryAvailable = true;
			await act(async () => button(messages.common.reload).click());
			hasAlert(discovery.access);
			discoveryFailed = false;
			await act(async () => button(messages.common.reload).click());
			await act(async () => button(discovery.sync).click());
			hasAlert(supplier.invalidInput);
			const wallet = [...document.querySelectorAll('summary')].find(summary => summary.textContent === billing.wallets)?.closest('details');
			assert.ok(wallet);
			await act(async () => {
				wallet.open = true;
				wallet.dispatchEvent(new window.Event('toggle'));
			});
			hasAlert(supplier.accessDenied);
			await submit(billing.post);
			hasAlert(billing.walletReferenceConflict);
			await act(async () => button(supplier.configureMappings).click());
			hasAlert(supplier.itemMissing);
			await act(async () => button('Return').click());
			await act(async () => button(supplier.assign).click());
			for (const [code, label] of [['SUPPLIER_DUPLICATE_CREDENTIAL', supplier.duplicateCredential],
				['SUPPLIER_VERSION_CONFLICT', supplier.versionConflict], ['SUPPLIER_LEGACY_ASSIGNMENT_CONFLICT', supplier.legacyAssignmentConflict]]) {
				resourceCode = code;
				await submit(messages.common.save);
				hasAlert(label);
			}
			const translate = (key: string) => supplier[key];
			assert.equal(supplierMutationError(409, 'PROVIDER_ENDPOINT_RESOURCE_IN_USE', translate, ''), supplier.providerEndpointInUse);
			assert.equal(supplierMutationError(409, 'PROVIDER_WALLET_HISTORY_RETAINED', translate, ''), supplier.providerWalletHistoryRetained);
			assert.equal(supplierMutationError(500, english, translate, messages.common.saveFailed), messages.common.saveFailed);
		} finally {
			await act(async () => root.unmount());
			await win.happyDOM.close();
		}
	});
}

test('legacy assignment follows the selected account, independent of the initially displayed account', () => {
	const accounts = [
		{ id: 'one', account_kind: 'new_api' as const },
		{ id: 'two', account_kind: 'sub2api' as const },
	];
	assert.equal(assignmentAccountKind(accounts, 'one'), 'new_api');
	assert.equal(assignmentAccountKind(accounts, 'two'), 'sub2api');
});
test('canceling a replacement keeps the fingerprint and clears the pending key', () => {
	const draft = { fingerprint: '***', replaceSecret: false, secret: '' };
	const replacing = toggleKeyReplacement(draft);
	assert.equal(replacing.replaceSecret, true);
	const kept = toggleKeyReplacement({ ...replacing, secret: crypto.randomUUID() });
	assert.deepEqual(kept, draft);
	assert.equal(toggleKeyReplacement(kept).secret, '');
});
