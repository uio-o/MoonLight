'use client';

import { useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { readApiJson } from '@/lib/api-json';
import { generateCustomProviderId } from '@/lib/custom-provider-icon';

type Item = {
	id: string; name: string; account: string; account_name: string; version: string; external_id: string;
	manual: boolean; local_name?: string; status: string; ignored: boolean; removed: boolean; last_success: string | null; warnings: string[];
	failure: { code: string; scope: string } | null; fresh?: boolean;
	resource_id?: string;
	references: { resource: string; model: string | null; upstream: string | null; gateway: string | null; gateway_id: string | null; active: boolean }[];
};
type Result = {
	items: Item[]; accounts: [string, string][]; total: number; unused: number; total_groups: number; page: number; page_size: number;
};
const root = '/api/admin/moonlight';
const control = 'rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 disabled:opacity-50';
const button = control + ' hover:bg-slate-50 aria-pressed:border-slate-700 aria-pressed:bg-slate-100';

export function useDiscoveryCounts(providers: unknown[], editing: boolean) {
	const [counts, setCounts] = useState<Record<string, number>>({});
	useEffect(() => {
		if (!providers.length || editing) return;
		const controller = new AbortController();
		const { signal } = controller;
		void fetch(root + '/discovery-counts', { signal, cache: 'no-store' })
			.then(response => readApiJson<Record<string, number>>(response))
			.then(result => { if (!signal.aborted) setCounts(result.data ?? {}); })
			.catch(() => { if (!signal.aborted) setCounts({}); });
		return () => controller.abort();
	}, [providers, editing]);
	return counts;
}

function firstView(item: Item) {
	if (item.removed || item.failure) return false;
	const key = 'moonlight.group.seen.' + item.id;
	try {
		if (localStorage.getItem(key)) return false;
		localStorage.setItem(key, '1');
		return true;
	} catch { return false; }
}

type Gateway = { id: string; name: string; enabled: boolean };

function GatewayModels({ item }: { item: Item }) {
	const t = useTranslations('providers.discovery');
	const common = useTranslations('common');
	const [groups, setGroups] = useState<Gateway[] | null>();
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		void fetch(root + '/groups', { signal, cache: 'no-store' })
			.then(response => readApiJson<Gateway[]>(response))
			.then(result => { if (!signal.aborted) setGroups(result.success && result.data ? result.data : null); })
			.catch(() => { if (!signal.aborted) setGroups(null); });
		return () => controller.abort();
	}, []);
	if (groups === null) return <p role="alert">{common('requestFailed')}</p>;
	if (!groups) return <p role="status">{common('loading')}</p>;
	const models = item.references.filter(ref => ref.model);
	return <section className="space-y-1 rounded-lg bg-slate-50 p-3" aria-label={t('routes')}>
		<strong>{t('routes')}</strong>
		{models.filter(ref => !ref.gateway_id).map((ref, index) => <p key={index}>{ref.resource} · {ref.upstream} → {ref.model} · {t('notJoined')}</p>)}
		{!groups.length && <p>{common('noDataFound')}</p>}
		<ul className="max-h-48 divide-y overflow-y-auto">
			{groups.map(group => {
				const linked = models.filter(ref => ref.gateway_id === group.id);
				return <li key={group.id} className="py-1">
					<strong>{group.name}</strong> · {t(group.enabled ? 'active' : 'disabled')}
					{!linked.length && ` · ${t('notJoined')}`}
					{linked.map((ref, index) => <p key={index}>{ref.resource} · {ref.upstream} → {ref.model}</p>)}
				</li>;
			})}
		</ul>
	</section>;
}

export function DiscoveryGroups({ site, canWrite, canReadRoutes, onOpen, onClose, initialAccount }: {
	initialAccount?: string;
	site: { id: string; name: string }; canWrite: boolean; canReadRoutes: boolean;
	onOpen: (account: string, resource?: string) => void; onClose: () => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const t = useTranslations('providers.discovery');
	const common = useTranslations('common');
	const supplier = useTranslations('providers.supplier');
	const format = useFormatter();
	const url = root + '/sites/' + encodeURIComponent(site.id);
	const [filters, setFilters] = useState({ view: 'unused', q: '', status: 'all', account: initialAccount ?? '', page: '1' });
	const [result, setResult] = useState<Result>();
	const [gatewayItem, setGatewayItem] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState('');
	const [pending, setPending] = useState<{ path: string; body: string }>();
	useEffect(() => {
		const element = dialog.current!;
		element.showModal();
		return () => element.close();
	}, []);
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		const timer = setTimeout(async () => {
			try {
				const response = await fetch(url + '/discovery-groups?' + new URLSearchParams(filters), { signal, cache: 'no-store' });
				const data = await readApiJson<Result>(response);
				if (!data.success || !data.data) throw new Error();
				if (signal.aborted) return;
				for (const item of data.data.items) item.fresh = firstView(item);
				setResult(data.data);
			} catch { if (!signal.aborted) setError(common('requestFailed')); }
		}, filters.q ? 180 : 0);
		return () => { clearTimeout(timer); controller.abort(); };
	}, [filters, url, common]);
	function change(patch: Partial<typeof filters>) {
		setError('');
		setGatewayItem(undefined);
		setResult(undefined);
		setFilters({ ...filters, page: '1', ...patch });
	}
	async function save(operation: { path: string; body: string }) {
		setSaving(true);
		try {
			const response = await fetch(operation.path, { method: 'PATCH', body: operation.body, headers: { 'Content-Type': 'application/json' } });
			if (response.status >= 500) throw new Error();
			const data = await readApiJson(response);
			setPending(undefined);
			if (!data.success) setError(response.status === 409 ? supplier('conflict') : common('saveFailed'));
			else change({ page: String(result?.page ?? 1) });
		} catch {
			setPending(operation);
			setError(supplier('unconfirmed'));
		} finally { setSaving(false); }
	}
	const all = filters.view === 'all';
	const statuses = ['missing', 'unmapped', 'unrouted'];
	if (all) statuses.push('used', 'ignored', 'disabled', 'unknown', 'removed');
	const accounts = result?.accounts ?? [];
	return <dialog ref={dialog} aria-labelledby="discovery-title" onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}
		onClick={event => { if (event.target === event.currentTarget && !saving) onClose(); }}
		className="fixed inset-0 m-auto h-[86dvh] w-[calc(100%-1.5rem)] max-w-5xl overflow-hidden rounded-2xl bg-white text-slate-900 shadow-xl backdrop:bg-slate-950/40">
		<div className="flex h-full min-w-0 flex-col gap-4 p-4 sm:p-6">
			<header className="flex items-center justify-between gap-3">
				<h2 className="truncate text-lg font-semibold" id="discovery-title">{site.name} · {t('group')}</h2>
				<button className={button + ' shrink-0'} disabled={saving} onClick={onClose}>{common('close')}</button>
			</header>
			<fieldset disabled={saving || !!pending} className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-[auto_minmax(10rem,1fr)_minmax(7rem,12rem)_minmax(7rem,10rem)]">
				<div className="col-span-2 flex gap-1 sm:col-span-1">
					{['unused', 'all'].map(view => <button key={view} className={button} aria-pressed={filters.view === view}
						onClick={() => change({ view, status: 'all' })}>{view === 'all' ? common('all') : t('unused')}
						{result && ` ${view === 'all' ? result.total_groups : result.unused}`}</button>)}
				</div>
				<input type="search" maxLength={512} className={control + ' col-span-2 min-w-0 sm:col-span-1'} value={filters.q}
					aria-label={t('search')} placeholder={t('search')} onChange={event => change({ q: event.target.value })} />
				<select className={control + ' min-w-0'} aria-label={supplier('accounts')} value={filters.account} onChange={event => change({ account: event.target.value })}>
					<option value="">{t('accounts')}</option>
					{accounts.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
				</select>
				<select className={control + ' min-w-0'} aria-label={common('status')} value={filters.status} onChange={event => change({ status: event.target.value })}>
					<option value="all">{t('statuses')}</option>
					{statuses.map(status => <option key={status} value={status}>{t(status)}</option>)}
				</select>
			</fieldset>
			{error && <div role="alert" className="text-sm text-red-700">{error} <button className={button} disabled={saving}
				onClick={() => pending ? void save(pending) : change({ page: filters.page })}>{pending ? supplier('retry') : common('reload')}</button></div>}
			<div className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto overscroll-contain border-y text-sm [overflow-wrap:anywhere]">
				{!result && !error && <p className="p-6 text-center">{common('loading')}</p>}
				{result?.items.length === 0 && <p className="p-6 text-center text-slate-500">{!all && !filters.q && filters.status === 'all' ? t('noneUnused') : common('noDataFound')}</p>}
				{result?.items.map(item => <article key={item.id} className="grid gap-3 py-4 sm:grid-cols-[1fr_1.5fr_auto] sm:pr-3">
					<div className="min-w-0 space-y-1">
						<strong>{item.name}</strong> {item.local_name && item.local_name !== item.name && ' · ' + item.local_name}
						{item.fresh && <span className="text-xs text-blue-700">{t('fresh')}</span>}
						<p className="text-xs text-slate-600">{item.manual ? supplier('custom') : t('group')} · {item.account_name} · {item.external_id}</p>
					</div>
					<div className="min-w-0 space-y-1 text-xs leading-5 text-slate-600">
						<strong className={item.status === 'used' ? 'text-emerald-700' : 'text-slate-900'}>{t(item.status)}</strong>
						<p>{t(item.status + 'Help')}</p>
						{item.failure && <p className="text-amber-800">{t(item.failure.code)}{item.failure.code !== 'groupModelsUnsupported' && ' · ' + item.failure.scope}</p>}
						{item.warnings.map(warning => <p className="text-amber-800" key={warning}>{t(warning)}</p>)}
						{item.last_success && <p>{t('last')} {format.dateTime(new Date(item.last_success), { dateStyle: 'short', timeStyle: 'medium' })}</p>}
						{item.references.length > 0 && <details open={item.removed}>
							<summary className="cursor-pointer font-medium text-slate-900">{t('references')} ({item.references.length})</summary>
							{item.references.map((ref, index) => <p key={index}>{[ref.resource, ref.upstream, ref.gateway, ref.model, ref.active && t('used')].filter(Boolean).join(' · ')}</p>)}
						</details>}
					</div>
					<fieldset className="flex flex-wrap items-start gap-2 sm:flex-col" disabled={saving || !!pending}>
						{item.status === 'unrouted' && canReadRoutes && <button className={button} aria-expanded={gatewayItem === item.id}
							onClick={() => setGatewayItem(gatewayItem === item.id ? undefined : item.id)}>{t('routes')}</button>}
						<button className={button} onClick={() => onOpen(item.account, item.resource_id)}>{supplier('title')}</button>
						{canWrite && (!item.removed || item.ignored) && <button className={button} onClick={() => void save({
							path: item.manual ? url + '/groups/' + encodeURIComponent(item.id) : url + '/accounts/' + encodeURIComponent(item.account) + '/discovery/' + item.id,
							body: JSON.stringify({ version: item.version, request_id: generateCustomProviderId(), ignored: !item.ignored }),
						})}>{t(item.ignored ? 'restore' : 'ignore')}</button>}
					</fieldset>
					{canReadRoutes && gatewayItem === item.id && <div className="text-xs leading-5 sm:col-span-3"><GatewayModels item={item} /></div>}
				</article>)}
			</div>
			{result && <fieldset className="flex items-center justify-end gap-3 text-xs" disabled={saving || !!pending}>
				<button className={button} disabled={result.page <= 1} onClick={() => change({ page: String(result.page - 1) })}>{common('previous')}</button>
				<span role="status">{result.page} / {Math.max(1, Math.ceil(result.total / result.page_size))}</span>
				<button className={button} disabled={result.page * result.page_size >= result.total} onClick={() => change({ page: String(result.page + 1) })}>{common('next')}</button>
			</fieldset>}
		</div>
	</dialog>;
}
