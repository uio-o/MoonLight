'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { KeyIcon, UserCircleIcon } from '@heroicons/react/24/outline';
import { useFeedback } from '@/components/feedback';
import { readApiJson } from '@/lib/api-json';
import { generateCustomProviderId } from '@/lib/custom-provider-icon';
import { WalletDetails } from '@/app/gateway/analytics/wallet/wallet';
import { DiscoveryGroups } from './discovery-groups';
import { AccountDiscovery } from './account-discovery';
import { deferQuery } from '@/lib/defer-query';
import { assignmentAccountKind, toggleKeyReplacement } from './supplier-key-form';
import { loadSupplierData, supplierMutationError, supplierRequestError } from './supplier-mutation-error';
import { SupplierMappingEditor } from './supplier-mapping-editor';

type Candidate = { name: string; protocol: string };
type ReadState = { at?: string; failure?: string };
type Collection = 'accounts' | 'groups' | 'resources';
type Item = {
	id: string;
	name: string;
	status: string;
	version: string;
	account_kind?: 'new_api' | 'sub2api' | 'custom';
	resource_kind?: 'api_key' | 'authorized_account' | 'legacy';
	upstream_group_id?: string | null;
	cost_multiplier?: string;
	fingerprint?: string | null;
	manual_models?: Candidate[];
	manual_ratio?: string | null;
	discovery_group_id?: string;
	discovered_models?: Candidate[];
	upstream_ratio?: string;
	removed_at?: string;
	key_discovery?: {
		catalog: ReadState & { models?: string[] };
		allowance: ReadState & { remaining?: number | null; unit?: string; unlimited?: boolean; name?: string; expires?: string;
			subject?: { type: 'key'; value: string | null; ownerVerified: false };
			sourceKind?: 'key' | 'balance' | 'plan' | 'unknown'; source?: string };
	};
};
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
	replaceSecret: boolean;
	secret: string;
	cost: string;
	ratio: string;
	models: Candidate[];
	discoveryGroupId?: string;
};
type Mutation = { collection: Collection; method: 'POST' | 'PATCH' | 'DELETE'; item?: Item; fields?: object; discover?: boolean };
const button = 'rounded-md border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const input = 'mt-1 block w-full rounded-md border bg-white px-3 py-2 text-sm';

export function SupplierResources({ siteId, endpoints, visible, canWrite, setBusy, initialAccount, initialResource, initialModel, mapping = false, onOpenMapping, canReadRoutes = false }: {
	canReadRoutes?: boolean;
	initialAccount?: string;
	initialResource?: string;
	initialModel?: string;
	mapping?: boolean;
	onOpenMapping?: () => void;
	endpoints?: string | null;
	siteId: string; visible: boolean; canWrite: boolean; setBusy: (busy: boolean) => void;
}) {
	const t = useTranslations('providers.supplier');
	const format = useFormatter();
	const now = useNow({ updateInterval: 60000 });
	const common = useTranslations('common');
	const discoveryText = useTranslations('providers.discovery');
	const [showGroups, setShowGroups] = useState(false);
	const [unused, setUnused] = useState<number>();
	const [target, setTarget] = useState(initialResource);
	const [mappingResource, setMappingResource] = useState(initialResource ?? '');
	const [mappingGroup, setMappingGroup] = useState('');
	const mappingHeading = useId();
	const { confirm } = useFeedback();
	const url = '/api/admin/moonlight/sites/' + encodeURIComponent(siteId);
	const [site, setSite] = useState<Site>();
	const [selected, setSelected] = useState(initialAccount ?? '');
	const resourcesPanel = useRef<HTMLDivElement>(null);
	const focused = useRef<HTMLDivElement>(null);
	const loaded = Boolean(site);
	useEffect(() => {
		if (!loaded || !visible || mapping || !focused.current) return;
		focused.current.focus({ preventScroll: true });
		focused.current.scrollIntoView({ block: 'center' });
	}, [loaded, visible, target, showGroups, mapping]);
	const [draft, setDraft] = useState<Draft>();
	const [pending, setPending] = useState<(Mutation & { requestId: string })>();
	const [saving, setSaving] = useState(false);
	const [mappingWriting, setMappingWriting] = useState(false);
	const [error, setError] = useState('');
	const initialOwner = site?.resources.find(resource => resource.id === initialResource)?.supplier_account_id;
	const account = site?.accounts.find(a => a.id === (selected || initialOwner)) ?? site?.accounts[0];
	const resources = site?.resources.filter(r => r.supplier_account_id === account?.id) ?? [];
	const groups = site?.groups.filter(g => g.supplier_account_id === account?.id) ?? [];
	const selectedResource = site?.resources.find(resource => resource.id === mappingResource);
	const resourceLabel = (resource: Resource) => [site?.accounts.find(account => account.id === resource.supplier_account_id)?.name,
		site?.groups.find(group => group.id === resource.upstream_group_id)?.name, resource.name, resource.fingerprint].filter(Boolean).join(' · ');
	const load = useCallback(async () => {
		const data = await loadSupplierData<Site>(url);
		setSite(data);
		return data;
	}, [url]);
	const refresh = useCallback(() => {
		setError('');
		void load().catch(error => setError(supplierRequestError(error, t, common('requestFailed'))));
	}, [load, common, t]);
	useEffect(() => {
		if (visible && !site) return deferQuery(refresh);
	}, [visible, site, refresh]);

	useEffect(() => {
		if (!account || !visible || showGroups) return;
		const controller = new AbortController();
		void loadSupplierData<{ unused: number }>(url + '/discovery-groups?account=' + encodeURIComponent(account.id))
			.then(data => { if (!controller.signal.aborted) setUnused(data.unused); })
			.catch(() => { if (!controller.signal.aborted) setUnused(undefined); });
		return () => controller.abort();
	}, [account, visible, url, showGroups]);

	function edit(collection: Collection, item?: Item, groupId?: string, remote?: { id: string; name: string }) {
		setError('');
		const resourceGroupId = item?.upstream_group_id ?? undefined;
		const existingResourceKind = item?.resource_kind;
		const resourceKind = existingResourceKind === 'legacy' ? (resourceGroupId ? 'api_key' : 'authorized_account') : existingResourceKind;
		setDraft({
			collection,
			item,
			groupId: groupId ?? resourceGroupId,
			accountId: account?.id,
			name: item?.name ?? remote?.name.slice(0, 160) ?? '',
			discoveryGroupId: remote?.id,
			ratio: item?.manual_ratio ?? '',
			models: item?.manual_models ?? [],
			secret: '',
			kind: item?.account_kind ?? resourceKind ?? (collection === 'resources' ? (groupId ? 'api_key' : 'authorized_account') : 'custom'),
			replaceSecret: false,
			cost: item && 'cost_multiplier' in item ? String(Number(item.cost_multiplier)) : '1',
		});
	}

	async function submit(change: Mutation, requestId: string = generateCustomProviderId()) {
		const { collection, method, item, fields } = change;
		setSaving(true);
		setBusy(true);
		setError('');
		try {
			const endpoint = url + '/' + collection + (item ? '/' + encodeURIComponent(item.id) : '') + (change.discover ? '/discovery' : '');
			const response = await fetch(endpoint, { method, headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ...fields, request_id: requestId, version: item?.version }) });
			if (response.status >= 500) throw new Error();
			const result = await readApiJson<{ id: string; version: string }>(response);
			if (!result.success || !result.data) {
				setPending(undefined);
				if (response.status === 409) await load();
				setError(supplierMutationError(response.status, result.code, t, common('saveFailed')));
				return;
			}
			const { id, version } = result.data;
			const saved = await load();
			const row = saved[collection].find(entry => entry.id === id);
			if (method === 'DELETE' ? Boolean(row) : row?.version !== version) {
				// Acknowledged creates must not become a second POST after a concurrent edit.
				if (method === 'POST' && !change.discover) setDraft(undefined);
				setPending(undefined);
				setError(t('versionConflict'));
				return;
			}
			if (collection === 'accounts') setSelected(id);
			if (collection === 'resources' && method !== 'DELETE' && !change.discover) setMappingResource(id);
			if (collection === 'resources' && typeof (fields as Record<string, unknown> | undefined)?.supplier_account_id === 'string') {
				setSelected((fields as Record<string, string>).supplier_account_id);
			}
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
		if (collection === 'groups') {
			fields.manual_ratio = form.ratio || null;
			fields.manual_models = form.models;
			fields.discovery_group_id = form.discoveryGroupId;
		}
		if (collection === 'resources') {
			if (!item) {
				fields.resource_kind = groupId ? 'api_key' : 'authorized_account';
				fields.upstream_group_id = groupId;
			} else if ('resource_kind' in item && item.resource_kind === 'legacy') {
				fields.supplier_account_id = form.accountId;
				fields.resource_kind = form.kind;
				fields.upstream_group_id = form.kind === 'api_key' ? form.groupId : null;
			}
			if (form.secret.trim()) fields.api_key = form.secret.trim();
			fields.cost_multiplier = Number(form.cost);
		}
		void submit({ collection, item, method: item ? 'PATCH' : 'POST', fields });
	}

	function actions(collection: Collection, item: Item) {
		const active = item.status === 'active';
		const needsAssignment = collection === 'resources' && item.resource_kind === 'legacy';
		return <div className="flex flex-wrap items-center gap-3 text-xs">
			<span className={active ? 'text-emerald-700' : 'text-gray-500'}>{active ? common('active') : common('inactive')}</span>
			{canWrite && <>
				<button type="button" className="text-gray-700 hover:underline" onClick={() => edit(collection, item)}>{t(needsAssignment ? 'assign' : 'edit')}</button>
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
		const targeted = resource.id === target;
		const catalog = resource.key_discovery?.catalog;
		const allowance = resource.key_discovery?.allowance;
		const value = allowance?.remaining == null ? common('unknown') : allowance.remaining + ' ' + allowance.unit;
		return <div key={resource.id} ref={targeted ? focused : undefined} tabIndex={targeted ? -1 : undefined}
			className={`flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 px-4 py-3 ${targeted ? 'bg-blue-50 outline-offset-[-2px]' : ''}`}>
			<div className="flex min-w-0 items-center gap-2">
				<Icon className="h-5 w-5 shrink-0 text-slate-400" aria-hidden />
				<div className="min-w-0 break-all">
					<span className="font-medium">{resource.name}</span>
					<code className="ml-2 text-xs text-gray-600">{resource.fingerprint ?? t('missing')}</code>
					<p className="mt-1 text-xs text-gray-500">{resource.resource_kind === 'legacy' ? t('needsAssignment') : resource.inherited ? t('inherited') : t(resource.resource_kind)} · {t('mapped', { count: resource.mapping_count })}</p>
					<div className="mt-1 space-y-1 text-xs" role="status">
						<p>{t('keyLimit')} · {resource.name} · {allowance?.sourceKind === 'key'
							? allowance.unlimited ? discoveryText('unlimited') : value : common('unknown')}</p>
						{allowance?.sourceKind === 'balance' && <p>{discoveryText('balance')} · {resource.name} {allowance.subject?.value ?? resource.fingerprint}
							{' · '}{discoveryText('unverifiedOwner')} · {value}</p>}
						{allowance?.sourceKind === 'plan' && <p>{discoveryText('plan')} · {allowance.name} · {value}</p>}
						{allowance?.sourceKind === 'plan' && allowance.expires && <p>{discoveryText('expires')} {format.dateTime(new Date(allowance.expires), { dateStyle: 'medium', timeStyle: 'medium' })}
							{Date.parse(allowance.expires) <= now.getTime() && ' · ' + discoveryText('expired')}</p>}
						{allowance?.at && <p className="text-gray-600">{allowance.source} · {discoveryText('last')} <time dateTime={allowance.at} title={allowance.at}>
							{format.dateTime(new Date(allowance.at), { dateStyle: 'short', timeStyle: 'medium' })}</time></p>}
						{allowance?.failure && <p className="text-amber-800">{discoveryText(allowance.failure)}{allowance.at && ' · ' + discoveryText('stale')}</p>}
					</div>
					{catalog && <p className="text-xs">{discoveryText('model')} · /v1/models · {catalog.models?.length ?? common('unknown')}
						{catalog.at && ' · ' + discoveryText('last') + ' ' + new Date(catalog.at).toLocaleString()}
						{catalog.failure && <span role="alert"> · {discoveryText(catalog.failure)} · {t('manualHint')}</span>}</p>}
				</div>
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-3">
				{canWrite && resource.fingerprint && <button type="button" className={button} disabled={resource.status === 'disabled'}
					onClick={() => void submit({ collection: 'resources', item: resource, method: 'POST', discover: true })}>{t('readKey')}</button>}
				<button type="button" className={button} onClick={() => {
					setMappingResource(resource.id);
					onOpenMapping?.();
				}}>{t(canWrite ? 'configureMappings' : 'viewMappings')}</button>
				{actions('resources', resource)}
			</div>
		</div>;
	}

	const mappingGroupOptions = groups.filter(group => group.status === 'active');
	const selectedGroup = mappingGroupOptions.find(group => group.id === mappingGroup) ?? mappingGroupOptions[0];
	const resourceGroup = site?.groups.find(group => group.id === selectedResource?.upstream_group_id);
	const catalog = selectedResource?.key_discovery?.catalog;
	const candidates = [...(resourceGroup?.manual_models ?? []), ...(resourceGroup?.discovered_models ?? [])]
		.map(candidate => ({ ...candidate, source: 'group' as const }));
	const mappingCandidates = [...candidates, ...(catalog?.models ?? []).map(name => ({ name, protocol: 'openai', source: 'key' as const }))];
	const legacy = site?.resources.filter(resource => resource.resource_kind === 'legacy') ?? [];
	const showResourceFirst = initialResource && account?.id === (initialAccount ?? initialOwner);
	const discovery = account && account.account_kind !== 'custom' && <AccountDiscovery accountName={account.name}
		onKeyMode={() => resourcesPanel.current?.focus()} key={account.id + account.account_kind} localGroups={groups} onGroup={(remote, local) => edit('groups', local, undefined, remote)} endpoints={endpoints} sub2={account.account_kind === 'sub2api'}
		url={url + '/accounts/' + encodeURIComponent(account.id) + '/discovery'} canWrite={canWrite && account.status === 'active'}
		refresh={load} onBusy={busy => { setBusy(busy); setSaving(busy); }}
		choices={resources.filter(r => r.resource_kind === 'api_key').map(r => ({ id: r.id,
			label: [groups.find(g => g.id === r.upstream_group_id)?.name, r.name, r.fingerprint].filter(Boolean).join(' · ') }))} />;
	const needsCredential = draft?.collection === 'resources' && (!draft.item?.fingerprint || draft.replaceSecret);
	const heading = draft?.item
		? t(draft.collection === 'resources' && draft.item.resource_kind === 'legacy' ? 'assign' : 'edit')
		: draft?.collection === 'resources'
		? t(draft.groupId ? 'addKey' : 'addDirect')
		: t(draft?.collection === 'groups' ? 'addGroup' : 'addAccount');
	return <div className="space-y-4 pb-5 text-sm text-gray-800" aria-busy={saving || mappingWriting}>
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
				<legend className="block max-w-full whitespace-normal break-words font-medium">{heading} · {draft.item?.name ?? (draft.collection === 'accounts' ? t('accounts') : account?.name)}</legend>
				<div className="grid gap-3 sm:grid-cols-2">
					<label>{common('name')}<input className={input} autoFocus required maxLength={160} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
					{draft.collection === 'accounts' && <label>{t('kind')}
						<select className={input} value={draft.kind} onChange={e => setDraft({ ...draft, kind: e.target.value })}>
							{(['custom', 'new_api', 'sub2api'] as const).map(kind => <option key={kind} value={kind}>{t(kind)}</option>)}
						</select>
					</label>}
					{draft.collection === 'groups' && <label>{t('ratio')} · {t('custom')}
						<input className={input} inputMode="decimal" pattern="[0-9]{1,10}([.][0-9]{1,8})?" value={draft.ratio}
							placeholder={common('unknown')} onChange={event => setDraft({ ...draft, ratio: event.target.value })} />
					</label>}
					{draft.collection === 'resources' && (
						<div className="min-w-0">
							{Boolean(draft.item?.fingerprint) && (
								<button
									type="button"
									className={button}
									aria-label={draft.replaceSecret ? t('cancelKeyChange') : t('changeKey')}
									aria-pressed={draft.replaceSecret}
									onClick={() => setDraft(toggleKeyReplacement(draft))}
								>
									{draft.replaceSecret ? t('cancelKeyChange') : t('changeKey')}
								</button>
							)}
							{needsCredential && (
								<label className="mt-2 block min-w-0">
									{draft.kind === 'authorized_account' ? t('directSecret') : t('secret')}
									<input
										type="password"
										autoComplete="new-password"
										className={input}
										aria-label={draft.kind === 'authorized_account' ? t('directSecret') : t('secret')}
										required pattern=".*\S.*"
										value={draft.secret}
										onChange={(event) => setDraft({ ...draft, secret: event.target.value })}
									/>
								</label>
							)}
						</div>
					)}
				</div>
				{draft.collection === 'groups' && <div className="space-y-2">
					{draft.models.map((entry, index) => <div className="grid gap-2 sm:grid-cols-[1fr_auto_auto]" key={index}>
						<input className={input} aria-label={t('upstreamModel')} maxLength={256} required pattern=".*\S.*" placeholder={t('upstreamModel')}
							value={entry.name} onChange={event => setDraft({ ...draft, models: draft.models.with(index, { ...entry, name: event.target.value }) })} />
						<select className={input} aria-label={t('protocol')} value={entry.protocol}
							onChange={event => setDraft({ ...draft, models: draft.models.with(index, { ...entry, protocol: event.target.value }) })}>
							{['openai', 'anthropic', 'gemini'].map(protocol => <option key={protocol}>{protocol}</option>)}
						</select>
						<button type="button" className={button} onClick={() => setDraft({ ...draft, models: draft.models.toSpliced(index, 1) })}>{common('delete')}</button>
					</div>)}
					<button className={button} type="button" disabled={draft.models.length >= 512}
						onClick={() => setDraft({ ...draft, models: [...draft.models, { name: '', protocol: 'openai' }] })}>{t('addModel')}</button>
				</div>}
				{draft.collection === 'resources' && <>
					{draft.item?.resource_kind === 'legacy' && (
						<div className="grid min-w-0 gap-3 sm:grid-cols-3 [&>label]:min-w-0">
							<label>
								{t('accounts')}
								<select
									className={input}
									required
									value={draft.accountId ?? ''}
									onChange={(event) =>
										setDraft({
											...draft,
											accountId: event.target.value,
											groupId: undefined,
										})
									}
								>
									{site?.accounts.map((account) => (
										<option key={account.id} value={account.id}>
											{account.name} · {t(account.account_kind)}
										</option>
									))}
								</select>
							</label>
							<label>
								{t('resourceKind')}
								<select
									className={input}
									value={draft.kind}
									onChange={(event) =>
										setDraft({
											...draft,
											kind: event.target.value,
											groupId: undefined,
										})
									}
								>
									<option value="api_key">{t('api_key')}</option>
									<option value="authorized_account">{t('authorized_account')}</option>
								</select>
							</label>
							{draft.kind === 'api_key' && (
								<label>
									{t('groups')}
									<select
										className={input}
										required
										value={draft.groupId ?? ''}
										onChange={(event) =>
											setDraft({
												...draft,
												groupId: event.target.value || undefined,
											})
										}
									>
										<option value="">{t('selectGroup')}</option>
										{site?.groups
											.filter((group) => group.supplier_account_id === draft.accountId)
											.map((group) => (
												<option key={group.id} value={group.id}>
													{group.name}
												</option>
											))}
									</select>
								</label>
							)}
						</div>
					)}
					<p className="text-xs leading-5 text-gray-500">
						{t('auth', {
							kind: t(assignmentAccountKind(site?.accounts ?? [], draft.accountId)),
						})}
					</p>
					<details><summary className="cursor-pointer text-xs">{t('advanced')}</summary>
						<label className="mt-2 block max-w-xs">{t('cost')}<input className={input} type="number" min="0" step="0.00000001" required value={draft.cost} onChange={e => setDraft({ ...draft, cost: e.target.value })} /></label>
					</details>
				</>}
				<div className="flex justify-end gap-2">
					<button className={button} type="button" onClick={() => { setDraft(undefined); setError(''); }}>{common('cancel')}</button>
					<button className="admin-primary rounded-md px-4 py-2 text-xs text-white" disabled={!draft.name.trim() || (needsCredential && !draft.secret.trim())}>{saving ? common('saving') : common('save')}</button>
				</div>
			</fieldset>
		</form>}
		{site && mapping && <fieldset aria-labelledby={mappingHeading} disabled={mappingWriting || saving || Boolean(draft) || Boolean(pending)} className="min-w-0 space-y-3">
			<h3 id={mappingHeading} className="font-medium">{t('mappingTab')}</h3>
			{site.resources.length ? <label className="block min-w-0">{t('resourceMappings')}
				<select className={input} value={mappingResource} onChange={event => setMappingResource(event.target.value)}>
					<option value="">{t('chooseMappingResource')}</option>
					{site.resources.map(resource => <option key={resource.id} value={resource.id}>{resourceLabel(resource)}{resource.status !== 'active' ? ' · ' + common('inactive') : ''}</option>)}
				</select>
			</label> : <p role="status">{t('noMappingResources')}</p>}
			{selectedResource && <>
				<div className="flex flex-wrap items-center gap-2 text-xs">
					{canWrite && <button className={button} type="button" disabled={!selectedResource.fingerprint || selectedResource.status !== 'active'}
						onClick={() => void submit({ collection: 'resources', item: selectedResource, method: 'POST', discover: true })}>{t('readKey')}</button>}
					{catalog && <p role="status">/v1/models · {catalog.models?.length ?? common('unknown')}
						{catalog.at && ' · ' + discoveryText('last') + ' ' + format.dateTime(new Date(catalog.at), { dateStyle: 'short', timeStyle: 'medium' })}
						{catalog.failure && ' · ' + discoveryText(catalog.failure) + ' · ' + t('manualHint')}
						{catalog.failure && catalog.at && ' · ' + discoveryText('stale')}
					</p>}
				</div>
				<SupplierMappingEditor key={selectedResource.id} siteId={siteId} resourceId={selectedResource.id}
					resourceLabel={resourceLabel(selectedResource)} initialModel={initialModel} candidates={mappingCandidates} reload={load}
					canWrite={canWrite} setBusy={busy => { setMappingWriting(busy); setBusy(busy); }} focus={visible} />
			</>}
			{mappingResource && !selectedResource && <p role="status">{t('mappingResourceMissing')}</p>}
			{canWrite && (!selectedResource || legacy.length > 0) && <div className="flex flex-wrap items-end gap-2">
				{account && <label className="min-w-0 max-w-full">{t('accounts')}<select className={input} value={account.id} onChange={event => setSelected(event.target.value)}>
					{site.accounts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
				</select></label>}
				{!account && <button type="button" className={button} onClick={() => edit('accounts')}>{t('addAccount')}</button>}
				{account?.status === 'active' && <>
					{selectedGroup ? <>
						<label className="min-w-0 max-w-full">{t('groups')}<select className={input} value={selectedGroup.id} onChange={event => setMappingGroup(event.target.value)}>
							{mappingGroupOptions.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
						</select></label>
						<button type="button" className={button} onClick={() => edit('resources', undefined, selectedGroup.id)}>{t('addKey')}</button>
					</> : <button type="button" className={button} onClick={() => edit('groups')}>{t('addGroup')}</button>}
					{!resources.some(resource => resource.resource_kind === 'authorized_account') && <button type="button" className={button} onClick={() => edit('resources')}>{t('addDirect')}</button>}
				</>}
				{legacy.map(resource => <button key={resource.id} type="button" className={button} onClick={() => edit('resources', resource)}>{t('assign')} · {resourceLabel(resource)}</button>)}
			</div>}
		</fieldset>}
		{site && !mapping && <fieldset disabled={saving || Boolean(draft) || Boolean(pending)} className="min-w-0 space-y-4">
			<div className="provider-credentials space-y-3">
				<div className="flex flex-wrap items-center gap-2">
					<h3 className="provider-section-title"><UserCircleIcon className="h-4 w-4" aria-hidden />{t('accounts')}</h3>
					{account && <select aria-label={t('accounts')} className="min-w-0 flex-1 rounded-md border bg-white px-3 py-2" value={account.id} onChange={e => setSelected(e.target.value)}>
						{site.accounts.map(a => <option key={a.id} value={a.id}>{a.name} · {t(a.account_kind)}</option>)}
					</select>}
					{canWrite && <button className={button} onClick={() => edit('accounts')}>{t('addAccount')}</button>}
				</div>
				<p className="text-xs leading-5 text-gray-500">{t('hint')}</p>
				{account && <p className="text-xs">{t('keyOnly')}</p>}
				{account && unused !== undefined && <button type="button" className={button} onClick={() => setShowGroups(true)}>{discoveryText('count', { count: unused })}</button>}
				{account && <div className="flex flex-wrap items-center justify-between gap-3">
					{actions('accounts', account)}
					{canWrite && account.status === 'active' && <div className="flex flex-wrap gap-2">
						{!resources.some(r => r.resource_kind === 'authorized_account') && <button className={button} onClick={() => edit('resources')}>{t('addDirect')}</button>}
						<button className="admin-primary rounded-md px-3 py-2 text-xs text-white" onClick={() => edit('groups')}>{t('addGroup')}</button>
					</div>}
				</div>}
			</div>
			{account && account.account_kind !== 'custom' && (account.status === 'disabled' || !canWrite || draft) &&
				<p className="text-xs text-amber-800">{account.status === 'disabled' ? discoveryText('disabledHelp') : draft ? discoveryText('finishEdit') : t('accessDenied')}</p>}
			<fieldset disabled={account?.status === 'disabled'} className="min-w-0 space-y-4">
			{!showResourceFirst && discovery}
			<div ref={resourcesPanel} tabIndex={-1} className="min-w-0 space-y-4 outline-none">
			{resources.some(r => !r.upstream_group_id) && <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
				{resources.filter(r => !r.upstream_group_id).map(row)}
			</div>}
			{groups.map(group => <section className="overflow-hidden rounded-xl border border-gray-200 bg-white" key={group.id}>
				<div className="flex flex-wrap items-center justify-between gap-3 bg-slate-50 px-4 py-3">
					<div className="min-w-0 break-all"><h4 className="font-medium">{group.name}</h4>
						<p className="text-xs">{group.manual_ratio != null || !group.upstream_ratio ? t('custom') : discoveryText('group')} · {t('ratio')} {group.manual_ratio ?? group.upstream_ratio ?? common('unknown')}</p>
						{group.removed_at && <p className="text-amber-800">{discoveryText('removed')}</p>}
						{group.manual_models?.map((model, index) => <p className="text-xs" key={index}>{t('custom')} · {model.name} · {model.protocol}</p>)}
					</div>
					<div className="flex flex-wrap items-center gap-4">
						{actions('groups', group)}
						{canWrite && <button className={button} onClick={() => edit('resources', undefined, group.id)}>{t('addKey')}</button>}
					</div>
				</div>
				{resources.filter(r => r.upstream_group_id === group.id).map(row)}
			</section>)}
			{showResourceFirst && discovery}
			</div>
			</fieldset>
			{account && <WalletDetails key={account.id} owner={account.id} supplier canWrite={canWrite} />}
		</fieldset>}
		{showGroups && account && <DiscoveryGroups site={{ id: siteId, name: account.name }} initialAccount={account.id}
			canReadRoutes={canReadRoutes} canWrite={canWrite} onClose={() => { setShowGroups(false); refresh(); }}
			onOpen={(id, resource) => { setShowGroups(false); setSelected(id); setTarget(resource); refresh(); }}
		/>}
	</div>;
}
