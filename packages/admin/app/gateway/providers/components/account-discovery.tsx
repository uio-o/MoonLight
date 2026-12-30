'use client';

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { parseProviderEndpoints } from '@octafuse/core/provider-endpoints';
import { readApiJson } from '@/lib/api-json';
import { generateCustomProviderId } from '@/lib/custom-provider-icon';
import { loadSupplierData, supplierMutationError, supplierRequestError } from './supplier-mutation-error';
import { deferQuery } from '@/lib/defer-query';

type Kind = 'group' | 'key' | 'model';
type Item = {
	id: string; version: string; external_id: string; group_key: string | null; removed_at: string | null;
	ignored: boolean; resource_id: string | null; linked_group_key: string | null;
	metadata: { name: string; ratio: number | 'auto'; ratioSource: string; modelCount: number | null; bindingVisible: boolean;
		status: string; inherited: boolean; autoGroups: string[]; modelLimitsEnabled: boolean; modelLimits: string;
		platform?: string; modelState?: string; peak?: number; start?: string; end?: string; image?: number; video?: number;
		quota?: number; used?: number; source?: string; expires?: number; remaining?: number; unlimited?: boolean };
};
type Discovery = {
	version: string; configured: boolean; base_url: string | null; subject: string | null;
	last_discovered_at: string | null; running: boolean; attempt_id: string | null;
	failure: { code: string; scope: string } | null;
	summary: { version: string; balance: { value: number; unit: string; source: string; quota?: number; frozen?: number } } | null;
	counts: { kind: Kind; total: number; removed: number }[]; items: Item[]; page_size: number;
	unmatched_model_ids?: string[];
	references: { item_id: string; name: string; gateway_group_id: string; gateway_model_id: string }[];
};
type Change = { item?: string; body: Record<string, unknown> };
const button = 'rounded-md border border-gray-200 bg-white px-3 py-2 text-xs hover:bg-gray-50 disabled:opacity-50';
const input = 'mt-1 block w-full min-w-0 rounded-md border bg-white px-3 py-2 text-sm';

// Suggest an unambiguous base only for initial setup. The saved management URL always wins.
function suggestedBase(endpoints?: string | null) {
	const configs = Object.values(parseProviderEndpoints({ endpoints }));
	const bases = new Set<string>();
	for (const config of configs) {
		if (!config.base || config.endpoints || /[?#@{}]/.test(config.base)) return '';
		bases.add(config.base.replace(/\/+$/, '').replace(/\/v1$/, ''));
	}
	return bases.size === 1 ? [...bases][0] : '';
}

export function AccountDiscovery({ url, endpoints, canWrite, choices, onBusy, refresh, sub2 }: {
	sub2: boolean;
	endpoints?: string | null;
	url: string; canWrite: boolean; choices: { id: string; label: string }[];
	onBusy: (busy: boolean) => void; refresh: () => Promise<unknown>;
}) {
	const t = useTranslations('providers.discovery');
	const common = useTranslations('common');
	const supplier = useTranslations('providers.supplier');
	const format = useFormatter();
	const [base, setBase] = useState(() => suggestedBase(endpoints));
	const [token, setToken] = useState('');
	const [state, setState] = useState<Discovery>();
	const [kind, setKind] = useState<Kind>('group');
	const [page, setPage] = useState(1);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [pending, setPending] = useState<Change>();
	const load = useCallback(async () => {
		const data = await loadSupplierData<Discovery>(url + '?kind=' + kind + '&page=' + page);
		setState(data);
		return data;
	}, [url, kind, page]);
	const reload = useCallback(() => {
		setError('');
		setBusy(true);
		void load().catch(error => setError(supplierRequestError(error, supplier, common('requestFailed')))).finally(() => setBusy(false));
	}, [load, common, supplier]);
	useEffect(() => deferQuery(reload), [reload]);

	async function submit(change: Change) {
		setBusy(true);
		onBusy(true);
		setError('');
		try {
			const response = await fetch(url + (change.item ? '/' + change.item : ''), {
				method: change.item ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change.body),
			});
			if (response.status >= 500) throw new Error();
			const result = await readApiJson<{ id: string; version: string }>(response);
			if (!result.data || (!result.success && response.status !== 422)) {
				setPending(undefined);
				setError(supplierMutationError(response.status, result.code, supplier, common('saveFailed')));
				return;
			}
			const latest = await load();
			if (!change.item) await refresh();
			const saved = change.item ? latest.items.find(i => i.id === change.item) : latest;
			if (saved?.version !== result.data.version) setError(supplier('versionConflict'));
			else if (result.success && !change.item) setToken('');
			setPending(undefined);
		} catch {
			setPending(change);
			setError(supplier('unconfirmed'));
		} finally {
			onBusy(false);
			setBusy(false);
		}
	}
	function update(item: Item, patch: object) {
		void submit({ item: item.id, body: { request_id: generateCustomProviderId(), version: item.version, ...patch } });
	}
	const address = state?.base_url ?? base;
	const balance = state?.summary?.balance;
	const total = state?.counts.find(c => c.kind === kind)?.total ?? 0;
	return <section className="space-y-3 rounded-xl border border-gray-200 bg-slate-50 p-4 text-xs [overflow-wrap:anywhere]" aria-busy={busy}>
		<div className="flex flex-wrap items-center justify-between gap-2">
			<h4 className="font-medium text-sm">{t('title')}{state?.subject && ' · #' + state.subject}</h4>
			<button type="button" className={button} disabled={busy} onClick={() => pending ? void submit(pending) : reload()}>
				{pending ? supplier('retry') : common('reload')}
			</button>
		</div>
		{error && <p role="alert" className="text-red-700">{error}</p>}
		{state && <fieldset disabled={busy || !!pending} className="min-w-0 space-y-3">
			{canWrite && <form className="space-y-2" onSubmit={event => {
				event.preventDefault();
				void submit({ body: { request_id: generateCustomProviderId(), version: state.version,
					base_url: address.trim(), management_token: token.trim() || undefined } });
			}}>
				<div className="grid gap-3 sm:grid-cols-2">
					<label>{t('address')}<input type="url" className={input} required readOnly={!!state.base_url} value={address} onChange={e => setBase(e.target.value)} /></label>
					<label>{t(sub2 ? 'jwt' : 'token')}<input type="password" autoComplete="new-password" className={input} required={!state.configured} value={token}
						placeholder={state.configured ? supplier('keep') : ''} onChange={e => setToken(e.target.value)} /></label>
				</div>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="text-gray-600">{t(sub2 ? 'subHint' : 'hint')}</span>
					<button type="submit" className="admin-primary rounded-md px-3 py-2 text-white" disabled={state.running}>
						{state.running || busy ? common('loading') : t('sync')}
					</button>
				</div>
			</form>}
			{state.failure && <p role="alert" className="text-amber-800">{t('failed')} · {t.has(state.failure.code) ? t(state.failure.code) : common('requestFailed')}</p>}
			<div role="status" className="flex flex-wrap gap-x-4 gap-y-2">
				<span>{t('last')} {state.last_discovered_at ? format.dateTime(new Date(state.last_discovered_at), { dateStyle: 'short', timeStyle: 'medium' }) : common('unknown')}</span>
				<span>{t('balance')} {balance ? format.number(balance.value, { maximumFractionDigits: 10 }) + ' ' + balance.unit : common('unknown')}</span>
				{balance?.frozen !== undefined && <span>{t('frozen')} {balance.frozen} {balance.unit}</span>}
				{balance && <span className="text-gray-500">{state.summary?.version} · {balance.source} {balance.quota !== undefined && `(${balance.quota})`}</span>}
			</div>
			{state.summary && <div className="flex flex-wrap gap-2">
				{(['group', 'key', 'model'] as const).map(tab => <button key={tab} type="button" className={button + ' aria-pressed:border-slate-600'}
					aria-pressed={kind === tab} onClick={() => { if (kind !== tab) { setKind(tab); setPage(1); setState(undefined); } }}>
					{t(tab)} {state.counts.find(c => c.kind === tab)?.total ?? 0}
				</button>)}
			</div>}
			{state.items.map(item => <div key={item.id} className="space-y-2 border-t border-gray-200 pt-2">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="min-w-0 flex-1 space-y-1">
						<strong>{item.group_key ?? t('unbound')}</strong> {kind !== 'group' && ' · ' + item.external_id} {item.metadata.name} {item.metadata.platform} {item.metadata.source}
						{kind === 'group' && <p>×{item.metadata.ratio} · {item.metadata.ratioSource} · {t('model')} {item.metadata.modelCount ?? (item.metadata.modelState === 'unsupported' ? t('unsupported') : common('unknown'))}</p>}
						{(['peak', 'image', 'video'] as const).map(field => item.metadata[field] !== undefined && <p key={field}>
							{t(field)} ×{item.metadata[field]} {field === 'peak' && `${item.metadata.start}–${item.metadata.end}`} · /api/v1/groups/available
						</p>)}
						{kind === 'key' && <p>{item.metadata.unlimited ? t('unlimited') : `${t('remaining')} ${item.metadata.remaining} ${sub2 ? 'USD' : 'quota'}`}
							{item.metadata.expires !== undefined && item.metadata.expires >= 0 && ` · ${t('expires')} ${format.dateTime(new Date(item.metadata.expires * 1000))}`}</p>}
						{kind === 'key' && <p>{t(item.metadata.status)} {item.metadata.bindingVisible === false && common('unknown')} {item.metadata.inherited && t('inherited')} {item.metadata.autoGroups?.join(', ')} {item.metadata.modelLimitsEnabled && item.metadata.modelLimits}</p>}
						{item.removed_at && <p className="text-amber-800">{t('removed')}</p>}
						{state.unmatched_model_ids?.includes(item.id) && <p className="text-amber-800">{t('unmatchedModel')}</p>}
						{item.ignored && <p>{t('ignored')}</p>}
					</div>
					{canWrite && kind === 'group' && <button type="button" className={button} onClick={() => update(item, { ignored: !item.ignored })}>
						{t(item.ignored ? 'restore' : 'ignore')}
					</button>}
				</div>
				{kind === 'key' && <label className="block">{t('link')}
					<select className={input} value={item.resource_id ?? ''} disabled={!canWrite || ((!!item.removed_at || item.metadata.bindingVisible === false) && !item.resource_id)}
						onChange={e => update(item, { resource_id: e.target.value || null })}>
						<option value="">{t('unlinked')}</option>
						{choices.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
					</select>
					{item.resource_id && item.linked_group_key !== item.group_key && <span className="text-amber-800">{t('drift')} · {item.linked_group_key}</span>}
				</label>}
				{state.references.filter(ref => ref.item_id === item.id).map((ref, index) => <p key={index}>
					{[ref.name, ref.gateway_group_id, ref.gateway_model_id].filter(Boolean).join(' · ')}
				</p>)}
			</div>)}
			{total > state.page_size && <div className="flex items-center justify-end gap-2">
				<button type="button" className={button} disabled={page === 1} onClick={() => { setPage(page - 1); setState(undefined); }}>{common('previous')}</button>
				{page} / {Math.ceil(total / state.page_size)}
				<button type="button" className={button} disabled={page * state.page_size >= total} onClick={() => { setPage(page + 1); setState(undefined); }}>{common('next')}</button>
			</div>}
		</fieldset>}
	</section>;
}
