'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { KeyIcon, UserCircleIcon } from '@heroicons/react/24/outline';
import { useFeedback } from '@/components/feedback';
import { readApiJson } from '@/lib/api-json';
import { generateCustomProviderId } from '@/lib/custom-provider-icon';
import { WalletDetails } from '@/app/gateway/analytics/wallet/wallet';
import { AccountDiscovery } from './account-discovery';
import { deferQuery } from '@/lib/defer-query';
import { SupplierMappingEditor } from './supplier-mapping-editor';

type Collection = 'accounts' | 'groups' | 'resources';
type Item = { id: string; name: string; status: string; version: string };
type Account = Item & { account_kind: 'new_api' | 'sub2api' | 'custom' };
type Group = Item & { supplier_account_id: string };
type Resource = Group & {
	resource_kind: 'api_key' | 'authorized_account' | 'legacy';
	upstream_group_id: string | null;
	fingerprint: string | null;
	inherited: boolean;
	cost_multiplier: string;
	mapping_count: number;
};
type Site = { provider: { status: string }; accounts: Account[]; groups: Group[]; resources: Resource[] };
type Draft = {
	collection: Collection;
	item?: Item;
	groupId?: string;
	accountId?: string;
	name: string;
	kind: string;
	secret: string;
	cost: string;
};
type Mutation = { collection: Collection; method: 'POST' | 'PATCH' | 'DELETE'; item?: Item; fields?: object };
const button = 'rounded-md border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const input = 'mt-1 block w-full rounded-md border bg-white px-3 py-2 text-sm';

export function SupplierResources({ siteId, endpoints, visible, canWrite, setBusy, initialAccount, initialResource }: {
	initialAccount?: string;
	initialResource?: string;
	endpoints?: string | null;
	siteId: string; visible: boolean; canWrite: boolean; setBusy: (busy: boolean) => void;
}) {
	const t = useTranslations('providers.supplier');
	const common = useTranslations('common');
	const { confirm } = useFeedback();
	const url = '/api/admin/moonlight/sites/' + encodeURIComponent(siteId);
	const [site, setSite] = useState<Site>();
	const [selected, setSelected] = useState(initialAccount ?? '');
	const focused = useRef<HTMLDivElement>(null);
	const loaded = Boolean(site);
	useEffect(() => {
		if (!loaded || !visible || !focused.current) return;
		focused.current.focus({ preventScroll: true });
		focused.current.scrollIntoView({ block: 'center' });
	}, [loaded, visible, initialResource]);
	const [draft, setDraft] = useState<Draft>();
	const [pending, setPending] = useState<(Mutation & { requestId: string })>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState('');
	const account = site?.accounts.find(a => a.id === selected) ?? site?.accounts[0];
	const resources = site?.resources.filter(r => r.supplier_account_id === account?.id) ?? [];
	const groups = site?.groups.filter(g => g.supplier_account_id === account?.id) ?? [];
	const load = useCallback(async () => {
		const result = await readApiJson<Site>(await fetch(url, { cache: 'no-store' }));
		if (!result.success || !result.data) throw new Error();
		setSite(result.data);
		return result.data;
	}, [url]);
	const refresh = useCallback(() => {
		setError('');
		void load().catch(() => setError(common('requestFailed')));
	}, [load, common]);
	useEffect(() => {
		if (visible && !site) return deferQuery(refresh);
	}, [visible, site, refresh]);

	function edit(collection: Collection, item?: Item, groupId?: string) {
		setError('');
		setDraft({ collection, item, groupId, accountId: account?.id, name: item?.name ?? '', secret: '',
			kind: item && 'account_kind' in item ? String(item.account_kind) : 'custom',
			cost: item && 'cost_multiplier' in item ? String(Number(item.cost_multiplier)) : '1' });
	}

	async function submit(change: Mutation, requestId: string = generateCustomProviderId()) {
		const { collection, method, item, fields } = change;
		setSaving(true);
		setBusy(true);
		setError('');
		try {
			const endpoint = url + '/' + collection + (item ? '/' + encodeURIComponent(item.id) : '');
			const response = await fetch(endpoint, { method, headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ...fields, request_id: requestId, version: item?.version }) });
			if (response.status >= 500) throw new Error();
			const result = await readApiJson<{ id: string; version: string }>(response);
			if (!result.success || !result.data) {
				setPending(undefined);
				setError(response.status === 409 ? t('conflict') : result.message || common('saveFailed'));
				return;
			}
			const { id, version } = result.data;
			const saved = await load();
			const row = saved[collection].find(entry => entry.id === id);
			if (method === 'DELETE' ? Boolean(row) : row?.version !== version) {
				// Acknowledged creates must not become a second POST after a concurrent edit.
				if (method === 'POST') setDraft(undefined);
				setPending(undefined);
				setError(t('conflict'));
				return;
			}
			if (collection === 'accounts') setSelected(id);
			setDraft(undefined);
			setPending(undefined);
		} catch {
			// Reuse the receipt when the response or read-back was lost.
			setPending({ ...change, requestId });
			setError(t('unconfirmed'));
		} finally {
			setSaving(false);
			setBusy(false);
		}
	}

	function save(form: Draft) {
		const { collection, item, groupId } = form;
		const fields: Record<string, unknown> = { name: form.name.trim() };
		if (collection === 'accounts') fields.account_kind = form.kind;
		else if (!item) fields.supplier_account_id = form.accountId;
		if (collection === 'resources') {
			if (!item) {
				fields.resource_kind = groupId ? 'api_key' : 'authorized_account';
				fields.upstream_group_id = groupId;
			}
			if (form.secret.trim()) fields.api_key = form.secret.trim();
			fields.cost_multiplier = Number(form.cost);
		}
		void submit({ collection, item, method: item ? 'PATCH' : 'POST', fields });
	}

	function actions(collection: Collection, item: Item) {
		const active = item.status === 'active';
		return <div className="flex flex-wrap items-center gap-3 text-xs">
			<span className={active ? 'text-emerald-700' : 'text-gray-500'}>{active ? common('active') : common('inactive')}</span>
			{canWrite && <>
				<button type="button" className="text-gray-700 hover:underline" onClick={() => edit(collection, item)}>{t('edit')}</button>
				<button type="button" onClick={() => void submit({ collection, item, method: 'PATCH', fields: { status: active ? 'disabled' : 'active' } })}>
					{active ? t('disable') : t('enable')}
				</button>
				<button type="button" className="text-red-700 hover:underline" onClick={async () => {
					if (await confirm({ title: common('delete'), message: t('remove', { name: item.name }), danger: true, confirmLabel: common('delete') })) {
						await submit({ collection, method: 'DELETE', item });
					}
				}}>{common('delete')}</button>
			</>}
		</div>;
	}

	function row(resource: Resource) {
		const Icon = resource.resource_kind === 'authorized_account' ? UserCircleIcon : KeyIcon;
		const targeted = resource.id === initialResource;
		return <div key={resource.id} ref={targeted ? focused : undefined} tabIndex={targeted ? -1 : undefined}
			className={`flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 px-4 py-3 ${targeted ? 'bg-blue-50 outline-offset-[-2px]' : ''}`}>
			<div className="flex min-w-0 items-center gap-2">
				<Icon className="h-5 w-5 shrink-0 text-slate-400" aria-hidden />
				<div className="min-w-0 break-all">
					<span className="font-medium">{resource.name}</span>
					<code className="ml-2 text-xs text-gray-600">{resource.fingerprint ?? t('missing')}</code>
					<p className="mt-1 text-xs text-gray-500">{resource.inherited ? t('inherited') : t(resource.resource_kind)} · {t('mapped', { count: resource.mapping_count })}</p>
				</div>
			</div>
			<div className="flex items-center gap-3">
				{canWrite && <SupplierMappingEditor siteId={siteId} resourceId={resource.id} reload={load} />}
				{actions('resources', resource)}
			</div>
		</div>;
	}

	const showResourceFirst = initialResource && account?.id === initialAccount;
	const discovery = account && account.account_kind !== 'custom' && <AccountDiscovery key={account.id} endpoints={endpoints} sub2={account.account_kind === 'sub2api'}
		url={url + '/accounts/' + encodeURIComponent(account.id) + '/discovery'} canWrite={canWrite}
		refresh={load} onBusy={busy => { setBusy(busy); setSaving(busy); }}
		choices={resources.filter(r => r.resource_kind === 'api_key').map(r => ({ id: r.id,
			label: [groups.find(g => g.id === r.upstream_group_id)?.name, r.name, r.fingerprint].filter(Boolean).join(' · ') }))} />;
	const heading = draft?.item ? t('edit') : draft?.collection === 'resources'
		? t(draft.groupId ? 'addKey' : 'addDirect') : t(draft?.collection === 'groups' ? 'addGroup' : 'addAccount');
	return <div className="space-y-4 pb-5 text-sm text-gray-800" aria-busy={saving}>
		{error && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-red-50 p-3 text-red-700">
			{error}
			<button className={button} disabled={saving} onClick={() => pending ? void submit(pending, pending.requestId) : refresh()}>
				{pending ? t('retry') : common('reload')}
			</button>
		</div>}
		{!site && !error && common('loading')}
		{site?.provider.status === 'disabled' && <p className="text-xs text-amber-800">{t('paused')}</p>}
		{draft && <form className="provider-credentials" onSubmit={event => { event.preventDefault(); save(draft); }}>
			<fieldset disabled={saving || Boolean(pending)} className="min-w-0 space-y-3">
				<legend className="font-medium">{heading} · {draft.item?.name ?? (draft.collection === 'accounts' ? t('accounts') : account?.name)}</legend>
				<div className="grid gap-3 sm:grid-cols-2">
					<label>{common('name')}<input className={input} autoFocus required maxLength={160} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
					{draft.collection === 'accounts' && <label>{t('kind')}
						<select className={input} value={draft.kind} onChange={e => setDraft({ ...draft, kind: e.target.value })}>
							{(['custom', 'new_api', 'sub2api'] as const).map(kind => <option key={kind} value={kind}>{t(kind)}</option>)}
						</select>
					</label>}
					{draft.collection === 'resources' && <label>{t('secret')}
						<input type="password" autoComplete="new-password" className={input} required={!draft.item} placeholder={draft.item ? t('keep') : ''}
							value={draft.secret} onChange={e => setDraft({ ...draft, secret: e.target.value })} />
					</label>}
				</div>
				{draft.collection === 'resources' && <>
					<p className="text-xs leading-5 text-gray-500">{t('auth', { kind: t(account?.account_kind ?? 'custom') })}</p>
					<details><summary className="cursor-pointer text-xs">{t('advanced')}</summary>
						<label className="mt-2 block max-w-xs">{t('cost')}<input className={input} type="number" min="0" step="0.00000001" required value={draft.cost} onChange={e => setDraft({ ...draft, cost: e.target.value })} /></label>
					</details>
				</>}
				<div className="flex justify-end gap-2">
					<button className={button} type="button" onClick={() => { setDraft(undefined); setError(''); }}>{common('cancel')}</button>
					<button className="admin-primary rounded-md px-4 py-2 text-xs text-white" disabled={!draft.name.trim()}>{saving ? common('saving') : common('save')}</button>
				</div>
			</fieldset>
		</form>}
		{site && <fieldset disabled={saving || Boolean(draft) || Boolean(pending)} className="min-w-0 space-y-4">
			<div className="provider-credentials space-y-3">
				<div className="flex flex-wrap items-center gap-2">
					<h3 className="provider-section-title"><UserCircleIcon className="h-4 w-4" aria-hidden />{t('accounts')}</h3>
					{account && <select aria-label={t('accounts')} className="min-w-0 flex-1 rounded-md border bg-white px-3 py-2" value={account.id} onChange={e => setSelected(e.target.value)}>
						{site.accounts.map(a => <option key={a.id} value={a.id}>{a.name} · {t(a.account_kind)}</option>)}
					</select>}
					{canWrite && <button className={button} onClick={() => edit('accounts')}>{t('addAccount')}</button>}
				</div>
				<p className="text-xs leading-5 text-gray-500">{t('hint')}</p>
				{account && <WalletDetails key={account.id} owner={account.id} supplier canWrite={canWrite} />}
				{account && <div className="flex flex-wrap items-center justify-between gap-3">
					{actions('accounts', account)}
					{canWrite && <div className="flex flex-wrap gap-2">
						{!resources.some(r => r.resource_kind === 'authorized_account') && <button className={button} onClick={() => edit('resources')}>{t('addDirect')}</button>}
						<button className="admin-primary rounded-md px-3 py-2 text-xs text-white" onClick={() => edit('groups')}>{t('addGroup')}</button>
					</div>}
				</div>}
			</div>
			{!showResourceFirst && discovery}
			{resources.some(r => !r.upstream_group_id) && <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
				{resources.filter(r => !r.upstream_group_id).map(row)}
			</div>}
			{groups.map(group => <section className="overflow-hidden rounded-xl border border-gray-200 bg-white" key={group.id}>
				<div className="flex flex-wrap items-center justify-between gap-3 bg-slate-50 px-4 py-3">
					<h4 className="break-all font-medium">{group.name}</h4>
					<div className="flex flex-wrap items-center gap-4">
						{actions('groups', group)}
						{canWrite && <button className={button} onClick={() => edit('resources', undefined, group.id)}>{t('addKey')}</button>}
					</div>
				</div>
				{resources.filter(r => r.upstream_group_id === group.id).map(row)}
			</section>)}
			{showResourceFirst && discovery}
		</fieldset>}
	</div>;
}
