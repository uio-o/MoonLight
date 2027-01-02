'use client';

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { parseProviderEndpoints } from '@octafuse/core/provider-endpoints';
import { readApiJson } from '@/lib/api-json';
import { generateCustomProviderId } from '@/lib/custom-provider-icon';
import { loadSupplierData, supplierMutationError, supplierRequestError } from './supplier-mutation-error';
import { failureStage } from './management-address';
import { Sub2ApiAuthorization } from './sub2api-authorization';
import { NewApiAuthorization } from './new-api-authorization';
import { normalizeManagementUrl } from '@/lib/discovery-input';
import { deferQuery } from '@/lib/defer-query';

type Kind = 'group' | 'key' | 'model';
type Item = {
	id: string; version: string; external_id: string; group_key: string | null; removed_at: string | null;
	ignored: boolean; resource_id: string | null; linked_group_key: string | null;
	metadata: { name: string; ratio: number | 'auto'; ratioSource: string; modelCount: number | null; bindingVisible: boolean;
		status: string; inherited: boolean; autoGroups?: string[]; autoGroupsState?: 'known' | 'unknown'; modelLimitsEnabled: boolean; modelLimits: string;
		platform?: string; modelState?: string; peak?: number; start?: string; end?: string; image?: number; video?: number;
		quota?: number; used?: number; source?: string; expires?: number; remaining?: number; unlimited?: boolean };
};
type Discovery = {
	version: string; configured: boolean; base_url: string | null; management_base: string | null; site_base: string | null; subject: string | null;
	last_discovered_at: string | null; running: boolean; attempt_id: string | null;
	failure: { code: string; scope: string } | null;
	renewable: boolean; rotation_pending: boolean;
	summary: { version: string;
		plans?: { id: string; name: string; expires: string | null; periods: { period: string; remaining: number | null }[] }[];
		balance: { value: number; unit: string; source: string; quota?: number; perUnit?: number; frozen?: number } } | null;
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
		bases.add(normalizeManagementUrl(config.base));
	}
	return bases.size === 1 ? [...bases][0] : '';
}

type LocalGroup = { id: string; name: string; version: string; status: string; discovery_group_id?: string };

export function AccountDiscovery({ accountName, onKeyMode, url, endpoints, canWrite, choices, onBusy, refresh, sub2, onGroup, localGroups }: {
	accountName: string; onKeyMode: () => void;
	localGroups: LocalGroup[];
	onGroup?: (remote: { id: string; name: string }, local?: LocalGroup) => void;
	sub2: boolean;
	endpoints?: string | null;
	url: string; canWrite: boolean; choices: { id: string; label: string }[];
	onBusy: (busy: boolean) => void; refresh: () => Promise<unknown>;
}) {
	const t = useTranslations('providers.discovery');
	const common = useTranslations('common');
	const supplier = useTranslations('providers.supplier');
	const format = useFormatter();
	const now = useNow({ updateInterval: 60000 });
	const [state, setState] = useState<Discovery>();
	const [kind, setKind] = useState<Kind>('group');
	const [page, setPage] = useState(1);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [syncing, setSyncing] = useState(false);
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

	async function submit(change: Change): Promise<string | undefined> {
		setBusy(true);
		const background = !sub2 && !change.item;
		const temporary = 'management_token' in change.body || 'refresh_token' in change.body || 'password' in change.body || 'challenge' in change.body;
		if (!background) onBusy(true);
		if (!change.item) setSyncing(true);
		setError('');
		try {
			const response = await fetch(url + (change.item ? '/' + change.item : ''), {
				method: change.item ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change.body),
			});
			if (response.status >= 500) throw new Error();
			const result = await readApiJson<{ id: string; version: string; challenge?: string }>(response);
			if (!result.data || (!result.success && response.status !== 422)) {
				setPending(undefined);
				if (response.status === 409) { await load(); await refresh(); }
				setError(supplierMutationError(response.status, result.code, supplier, common('saveFailed')));
				return;
			}
			if (result.success && result.data.challenge) return result.data.challenge;
			const latest = await load();
			await refresh();
			const saved = change.item ? latest.items.find(i => i.id === change.item) : latest;
			if (saved?.version !== result.data.version) setError(supplier('versionConflict'));
			setPending(undefined);
		} catch {
			if (!change.item) {
				const latest = await load().catch(() => null);
				if (latest && latest.attempt_id === change.body.request_id && !latest.running) {
					if (temporary && latest.version === change.body.version) setError(common('requestFailed'));
					setPending(undefined);
					await refresh().catch(() => setError(common('requestFailed')));
					return;
				}
			}
			if (temporary) {
				setError(common('requestFailed'));
				return;
			}
			setPending(change);
			setError(supplier('unconfirmed'));
		} finally {
			if (!background) onBusy(false);
			setSyncing(false);
			setBusy(false);
		}
	}
	function update(item: Item, patch: object) {
		void submit({ item: item.id, body: { request_id: generateCustomProviderId(), version: item.version, ...patch } });
	}
	const inherited = suggestedBase(endpoints);

	const last = state?.last_discovered_at ? format.dateTime(new Date(state.last_discovered_at), { dateStyle: 'short', timeStyle: 'medium' }) : common('unknown');
	const balance = state?.summary?.balance;
	const lastSuccess = <span>{t('last')} <time dateTime={state?.last_discovered_at ?? undefined} title={state?.last_discovered_at ?? undefined}>{last}</time>
		{state?.failure && state.last_discovered_at && <span className="text-amber-800"> · {t('stale')}{state.failure.code === 'access' && ' · ' + t('access')}</span>}
	</span>;
	function activeCount(tab: Kind) {
		const count = state?.counts.find(c => c.kind === tab);
		return count ? count.total - count.removed : 0;
	}
	useEffect(() => {
		if (!state?.running || busy) return;
		const timer = setTimeout(reload, 2000);
		return () => clearTimeout(timer);
	}, [state, busy, reload]);
	const failure = state?.failure;
	const feedback = state && failure && !state.running && !syncing && <div role="alert" className="space-y-1 rounded-md bg-amber-50 p-3 text-amber-900">
		{failure.code === 'groupModelsUnsupported' ? t('groupModelsUnsupported') : <>
			<p className="font-medium">{t(state.last_discovered_at || state.summary ? 'failed' : 'failedFirst')}</p>
			<p>{t(failureStage(failure.code))} · {failure.scope} · {t.has(failure.code) ? t(failure.code) : common('requestFailed')}</p>
			{state.rotation_pending && failureStage(failure.code) !== 'authStage' && <p>{t('authorizedPending')}</p>}
			{failure.code === 'identity' && <p>{t('switchAccount')}</p>}
			{failure.code === 'unsupported' && <p>{t('checkSite')}</p>}
			{canWrite && !state.rotation_pending && failureStage(failure.code) !== 'authStage' &&
				<p>{t(state.configured ? 'retrySync' : 'retryAuthorization')}</p>}
		</>}
	</div>;
	const total = state?.counts.find(c => c.kind === kind)?.total ?? 0;
	return <section className="space-y-3 rounded-xl border border-gray-200 bg-slate-50 p-4 text-xs [overflow-wrap:anywhere]" aria-busy={busy}>
		<div className="flex flex-wrap items-center justify-between gap-2">
			<h4 className="font-medium text-sm">{t('title')}{state?.subject && ' · #' + state.subject}</h4>
			<button type="button" className={button} disabled={busy} onClick={() => pending ? void submit(pending) : reload()}>
				{pending ? supplier('retry') : common('reload')}
			</button>
		</div>
		{error && <p role="alert" className="text-red-700">{error}</p>}
		{busy && !syncing && <p role="status">{common('loading')}</p>}
		{state && <fieldset disabled={busy || !!pending} className="min-w-0 space-y-3">
			{canWrite && !sub2 && <NewApiAuthorization key={url} feedback={feedback}
				url={url} accountName={accountName} inherited={inherited} state={state} onKeyMode={onKeyMode}
				reload={load} sync={fields => submit({ body: { request_id: generateCustomProviderId(), version: state.version, ...fields } })} />}
			{canWrite && sub2 && <Sub2ApiAuthorization key={url} feedback={feedback}
				url={url} inherited={inherited} state={state} onKeyMode={onKeyMode}
				sync={fields => submit({ body: { request_id: generateCustomProviderId(), version: state.version, ...fields } })} />}
			{!canWrite && feedback}
			{state.rotation_pending && canWrite && !syncing && <button type="button" className={button} disabled={state.running}
				onClick={() => void submit({ body: { request_id: generateCustomProviderId(), version: state.version } })}>
				{t('resumeRotation')}
			</button>}
			<div role="status" className="flex flex-wrap gap-x-4 gap-y-2">
				<strong>{syncing || state.running ? t('syncing') : state.summary ? t(state.failure ? 'stale' : 'synced') : !state.failure && t('notSynced')}</strong>
				<span>{t('balance')} · {state?.subject ? '#' + state.subject : common('unknown')} · {balance ? format.number(balance.value, { maximumFractionDigits: 10 }) + ' ' + balance.unit : common('unknown')}</span>
				{balance?.frozen !== undefined && <span>{t('frozen')} {balance.frozen} {balance.unit}</span>}
				{balance && <span className="text-gray-600">{state.summary?.version} · {balance.source}
					{balance.quota !== undefined && ' · ' + balance.quota + ' quota'}{balance.perUnit && ' · quota_per_unit ' + balance.perUnit}</span>}
				{state.last_discovered_at && lastSuccess}
			</div>
			{state.summary?.plans?.map(plan => <div className="space-y-1 rounded-lg bg-white p-3" key={plan.id}>
				<strong>{t('plan')} #{plan.id} · {plan.name}</strong>
				{!plan.periods.length && <p>{common('unknown')}</p>}
				{plan.periods.map(entry => <p key={entry.period}>{t(entry.period)} · {entry.remaining == null ? common('unknown') : entry.remaining + ' USD'}</p>)}
				{plan.expires && <p>{t('expires')} {format.dateTime(new Date(plan.expires), { dateStyle: 'medium', timeStyle: 'medium' })}
					{Date.parse(plan.expires) <= now.getTime() && ' · ' + t('expired')}</p>}
				<p>/api/v1/subscriptions/summary · {lastSuccess}</p>
			</div>)}
			{state.summary && <div className="flex flex-wrap gap-2">
				{(['group', 'key', 'model'] as const).map(tab => <button key={tab} type="button" className={button + ' aria-pressed:border-slate-600'}
					aria-pressed={kind === tab} onClick={() => { if (kind !== tab) { setKind(tab); setPage(1); setState(undefined); } }}>
					{t(tab)} {activeCount(tab)}
				</button>)}
			</div>}
			{state.summary && !activeCount('group') && <p>{t('noGroups')}</p>}
			{state.items.map(item => <div key={item.id} className="space-y-2 border-t border-gray-200 pt-2">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="min-w-0 flex-1 space-y-1">
						<strong>{item.group_key ?? t('unbound')}</strong> {kind !== 'group' && ' · ' + item.external_id} {item.metadata.name} {item.metadata.platform} {item.metadata.source}
						{kind === 'group' && <p>×{item.metadata.ratio} · {item.metadata.ratioSource} · {t('model')} {item.metadata.modelCount ?? (item.metadata.modelState === 'unsupported' ? t('unsupported') : common('unknown'))}</p>}
						{(['peak', 'image', 'video'] as const).map(field => item.metadata[field] !== undefined && <p key={field}>
							{t(field)} ×{item.metadata[field]} {field === 'peak' && `${item.metadata.start}–${item.metadata.end}`} · /api/v1/groups/available
						</p>)}
						{kind === 'key' && <p>{supplier('keyLimit')} · {item.metadata.unlimited ? t('unlimited') : item.metadata.remaining == null ? common('unknown') :
							item.metadata.remaining + (sub2 ? ' USD' : ' quota')} · {sub2 ? '/api/v1/keys · quota − quota_used' : '/api/token/ · remain_quota'} · {lastSuccess}</p>}
						{kind === 'key' && <p>{t(item.metadata.status)} {item.metadata.bindingVisible === false && common('unknown')} {item.metadata.inherited && t('inherited')}{' '}
							{!sub2 && (item.metadata.autoGroupsState === 'unknown' || (!item.metadata.autoGroupsState && !item.metadata.autoGroups?.length)
								? <span className="text-amber-800">{t('autoGroupsUnknown')}</span> : item.metadata.autoGroups?.join(', '))} {item.metadata.modelLimitsEnabled && item.metadata.modelLimits}</p>}
						{item.removed_at && <p className="text-amber-800">{t('removed')}</p>}
						{state.unmatched_model_ids?.includes(item.id) && <p className="text-amber-800">{t('unmatchedModel')}</p>}
						{item.ignored && <p>{t('ignored')}</p>}
					</div>
					{canWrite && onGroup && kind === 'group' && !item.removed_at && <button type="button" className={button} onClick={() =>
						onGroup({ id: item.id, name: item.metadata.name }, localGroups.find(group => group.discovery_group_id === item.id))}>{supplier('manualHint')}</button>}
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
