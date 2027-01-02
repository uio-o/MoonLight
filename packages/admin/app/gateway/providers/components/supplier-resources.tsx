'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { KeyIcon, UserCircleIcon } from '@heroicons/react/24/outline';
import { useFeedback } from '@/components/feedback';
import { readApiJson } from '@/lib/api-json';
import { isMappingProtocol, type MappingProtocol } from '@/lib/moonlight-mapping-operations';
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
type Catalog = ReadState & { models?: string[]; difference?: { added: string[]; removed: string[] } };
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
		catalog?: Catalog;
		catalogs?: Partial<Record<MappingProtocol, Catalog>>;
		allowance?: ReadState & { remaining?: number | null; unit?: string; unlimited?: boolean; name?: string; expires?: string;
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
	endpoint_provider_id: string;
	endpoint_name: string;
	endpoint_status: string;
	endpoint_version: string | null;
	model_discovery: { protocol: string; url: string | null; overrides: string[] }[];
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
type Mutation = { collection: Collection; method: 'POST' | 'PATCH' | 'DELETE'; item?: Item; fields?: object; discover?: boolean; fromDraft?: boolean; continueAdding?: boolean };
const button = 'rounded-md border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const input = 'mt-1 block w-full rounded-md border bg-white px-3 py-2 text-sm';

function supportedModelEndpoints(resource?: Resource) {
	return (resource?.model_discovery ?? []).filter((endpoint): endpoint is typeof endpoint & { protocol: MappingProtocol; url: string } =>
		Boolean(endpoint.url) && isMappingProtocol(endpoint.protocol));
}

export function SupplierResources({ siteId, endpoints, providerVersion, visible, canWrite, setBusy, initialAccount, initialResource, initialModel, mapping = false, keyManager = false, onOpenKeys, onOpenMapping, onDraftChange, canReadRoutes = false }: {
	canReadRoutes?: boolean;
	initialAccount?: string;
	initialResource?: string;
	initialModel?: string;
	mapping?: boolean;
	keyManager?: boolean;
	onOpenKeys?: () => void;
	onDraftChange?: (dirty: boolean) => void;
	onOpenMapping?: () => void;
	endpoints?: string | null;
	providerVersion?: string;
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
	const [visited, setVisited] = useState({ keys: false, mappings: false });
	const panel = mapping ? 'mappings' : 'keys';
	useEffect(() => {
		if (visible && !visited[panel]) {
			return deferQuery(() => setVisited(previous => ({ ...previous, [panel]: true })));
		}
	}, [visible, panel, visited]);
	const [mappingDirty, setMappingDirty] = useState(false);
	const [discoveryProtocol, setDiscoveryProtocol] = useState('');
	const mappingHeading = useId();
	const { confirm } = useFeedback();
	const url = '/api/admin/moonlight/sites/' + encodeURIComponent(siteId);
	const [site, setSite] = useState<Site>();
	const [selected, setSelected] = useState(initialAccount ?? '');
	const resourcesPanel = useRef<HTMLDivElement>(null);
	const focused = useRef<HTMLDivElement>(null);
	const nameInput = useRef<HTMLInputElement>(null);
	const draftTrigger = useRef<HTMLElement | null>(null);
	const restoreDraftFocus = useRef<'name' | 'trigger' | undefined>(undefined);
	const writing = useRef(false);
	const [loadedProviderVersion, setLoadedProviderVersion] = useState(providerVersion);
	const loaded = Boolean(site);
	const keysUrl = '/gateway/providers/' + encodeURIComponent(siteId) + '/keys';
	useEffect(() => {
		if (!loaded || !visible || mapping || !focused.current) return;
		focused.current.focus({ preventScroll: true });
		focused.current.scrollIntoView({ block: 'center' });
	}, [loaded, visible, target, showGroups, mapping]);
	const [draft, setDraft] = useState<Draft>();
	const [pending, setPending] = useState<(Mutation & { requestId: string })>();
	const [saving, setSaving] = useState(false);
	const [readingModels, setReadingModels] = useState(false);
	const [mappingWriting, setMappingWriting] = useState(false);
	const [notice, setNotice] = useState('');
	const [error, setError] = useState('');
	const initialOwner = site?.resources.find(resource => resource.id === initialResource)?.supplier_account_id;
	const account = site?.accounts.find(a => a.id === (selected || initialOwner)) ?? site?.accounts[0];
	const resources = site?.resources.filter(r => r.supplier_account_id === account?.id) ?? [];
	const groups = site?.groups.filter(g => g.supplier_account_id === account?.id) ?? [];
	const selectedId = mappingResource || (site?.resources.length === 1 ? site.resources[0].id : '');
	const selectedResource = site?.resources.find(resource => resource.id === selectedId);
	const resourceLabel = (resource: Resource) => [site?.accounts.find(account => account.id === resource.supplier_account_id)?.name,
		site?.groups.find(group => group.id === resource.upstream_group_id)?.name, resource.name, resource.fingerprint].filter(Boolean).join(' · ');
	const load = useCallback(async () => {
		const data = await loadSupplierData<Site>(url);
		setSite(data);
		setLoadedProviderVersion(providerVersion);
		return data;
	}, [providerVersion, url]);
	const refresh = useCallback(() => {
		setError('');
		void load().catch(error => setError(supplierRequestError(error, t, common('requestFailed'))));
	}, [load, common, t]);
	useEffect(() => {
		if (visible && !site) return deferQuery(refresh);
	}, [visible, site, refresh]);
	useEffect(() => {
		if (!visible || mapping || saving || !restoreDraftFocus.current) return;
		const target = restoreDraftFocus.current === 'name' ? nameInput.current : draftTrigger.current;
		restoreDraftFocus.current = undefined;
		target?.focus();
	}, [draft, mapping, saving, visible]);
	const hasDraft = Boolean(draft || pending || mappingDirty);
	useEffect(() => { onDraftChange?.(hasDraft); }, [hasDraft, onDraftChange]);
	const refreshingEndpoints = loaded && loadedProviderVersion !== providerVersion;
	useEffect(() => {
		if (refreshingEndpoints) return deferQuery(refresh);
	}, [refreshingEndpoints, refresh]);

	useEffect(() => {
		if (!account || !visible || showGroups) return;
		const controller = new AbortController();
		void loadSupplierData<{ unused: number }>(url + '/discovery-groups?account=' + encodeURIComponent(account.id))
			.then(data => { if (!controller.signal.aborted) setUnused(data.unused); })
			.catch(() => { if (!controller.signal.aborted) setUnused(undefined); });
		return () => controller.abort();
	}, [account, visible, url, showGroups]);

	async function chooseResource(id: string) {
		if (id === selectedId) return true;
		if (mappingDirty && !await confirm({ title: t('discardTitle'), message: t('discardMappingHint'),
			confirmLabel: t('discardTitle'), danger: true })) return false;
		setMappingDirty(false);
		setMappingResource(id);
		setDiscoveryProtocol('');
		return true;
	}
	function edit(collection: Collection, item?: Item, remote?: { id: string; name: string }) {
		setError('');
		setNotice('');
		draftTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const resourceGroupId = item?.upstream_group_id ?? undefined;
		const existingResourceKind = item?.resource_kind;
		const resourceKind = existingResourceKind === 'legacy' ? 'api_key' : existingResourceKind;
		setDraft({
			collection,
			item,
			groupId: resourceGroupId,
			accountId: account?.id,
			name: item?.name ?? remote?.name.slice(0, 160) ?? '',
			discoveryGroupId: item ? undefined : remote?.id,
			ratio: item?.manual_ratio ?? '',
			models: item?.manual_models ?? [],
			secret: '',
			kind: item?.account_kind ?? resourceKind ?? (collection === 'resources' ? 'api_key' : 'custom'),
			replaceSecret: false,
			cost: item && 'cost_multiplier' in item ? String(Number(item.cost_multiplier)) : '1',
		});
	}

	async function submit(change: Mutation, requestId: string = generateCustomProviderId()) {
		if (writing.current) return;
		writing.current = true;
		const { collection, method, item, fields } = change;
		setReadingModels(Boolean(change.discover));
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
				if (method === 'POST' && change.fromDraft) setDraft(undefined);
				setPending(undefined);
				setError(t('versionConflict'));
				return;
			}
			if (collection === 'accounts') setSelected(id);
			const resource = collection === 'resources' ? saved.resources.find(entry => entry.id === id) : undefined;
			if (resource && change.fromDraft) {
				setSelected(resource.supplier_account_id);
				if (!mappingDirty) setMappingResource(id);
				setNotice(t('keySaved', { name: resource.name }));
			}
			if (resource && change.discover) {
				setDraft(previous => previous?.item?.id === id && previous.item.version === item?.version
					? { ...previous, item: resource } : previous);
			}
			if (change.fromDraft) {
				setDraft(previous => change.continueAdding && previous && resource ? {
					...previous, accountId: resource.supplier_account_id, name: '', secret: '', kind: 'api_key',
					groupId: undefined, cost: '1', replaceSecret: false,
				} : undefined);
				restoreDraftFocus.current = change.continueAdding ? 'name' : 'trigger';
			}
			setPending(undefined);
		} catch {
			// Reuse the receipt when the response or read-back was lost.
			setPending({ ...change, requestId });
			setError(t('unconfirmed'));
		} finally {
			writing.current = false;
			setReadingModels(false);
			setSaving(false);
			setBusy(false);
		}
	}

	function save(form: Draft, continueAdding: boolean) {
		if (saving || pending || !form.name.trim() || (needsCredential && !form.secret.trim())) return;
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
				if (!form.accountId) fields.first_account = t('localAccount');
				fields.resource_kind = form.kind;
				fields.upstream_group_id = groupId;
			} else if (item.resource_kind === 'api_key' && !item.upstream_group_id && groupId) {
				fields.resource_kind = 'api_key';
				fields.upstream_group_id = groupId;
			} else if (item.resource_kind === 'legacy') {
				fields.supplier_account_id = form.accountId;
				fields.resource_kind = form.kind;
				fields.upstream_group_id = form.kind === 'api_key' ? form.groupId : null;
			}
			if (form.secret.trim()) fields.api_key = form.secret.trim();
			fields.cost_multiplier = Number(form.cost);
		}
		void submit({ collection, item, method: item ? 'PATCH' : 'POST', fields, fromDraft: true, continueAdding });
	}

	function actions(collection: Collection, item: Item) {
		const active = item.status === 'active';
		const editable = canWrite && (keyManager || collection === 'accounts');
		const needsAssignment = collection === 'resources' && item.resource_kind === 'legacy';
		return <div className="flex flex-wrap items-center gap-3 text-xs">
			<span className={active ? 'text-emerald-700' : 'text-gray-500'}>{active ? common('active') : common('inactive')}</span>
			{editable && <>
				<button type="button" className={button} onClick={() => edit(collection, item)}>{t(needsAssignment ? 'assign' : 'edit')}</button>
				<button type="button" className={button} onClick={() => void submit({ collection, item, method: 'PATCH', fields: { status: active ? 'disabled' : 'active' } })}>
					{active ? t('disable') : t('enable')}
				</button>
				<button type="button" className={button + " !text-red-700"} onClick={async () => {
					const discardsMapping = mappingDirty && collection === 'resources' && item.id === selectedResource?.id;
					const message = t('remove', { name: item.name }) + (discardsMapping ? ' ' + t('discardHint') : '');
					if (await confirm({ title: common('delete'), message, danger: true, confirmLabel: common('delete') })) {
						await submit({ collection, method: 'DELETE', item });
					}
				}}>{common('delete')}</button>
			</>}
		</div>;
	}

	function row(resource: Resource) {
		const Icon = resource.resource_kind === 'authorized_account' ? UserCircleIcon : KeyIcon;
		const targeted = resource.id === target;
		const endpoints = supportedModelEndpoints(resource);
		const [firstEndpoint] = endpoints;
		const readQuota = endpoints.some(endpoint => endpoint.protocol === 'openai') &&
			(account?.account_kind === 'new_api' || account?.account_kind === 'sub2api');
		const canReadModels = canWrite && Boolean(resource.fingerprint);
		const catalogs = { openai: resource.key_discovery?.catalog, ...resource.key_discovery?.catalogs };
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
					{resource.endpoint_name && <p className="text-xs text-slate-600">{t('endpointSource')} · {resource.endpoint_name}</p>}
					{resource.endpoint_status === 'disabled' && resource.endpoint_provider_id !== siteId && <p className="text-xs text-amber-800">{t('paused')}</p>}
					{endpoints.map(endpoint => {
						const catalog = catalogs[endpoint.protocol];
						return catalog && <p key={endpoint.protocol} className="text-xs">
							{discoveryText('model')} · {endpoint.protocol} · {endpoint.url} · {catalog.models?.length ?? common('unknown')}
							{catalog.at && ' · ' + discoveryText('last') + ' ' + format.dateTime(new Date(catalog.at), { dateStyle: 'short', timeStyle: 'medium' })}
							{catalog.failure && <span role="alert"> · {discoveryText(catalog.failure)} · {t('manualHint')}</span>}</p>;
					})}
				</div>
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-3">
				{canReadModels && firstEndpoint && (readQuota || endpoints.length === 1) && <button type="button" className={button} disabled={Boolean(probeBlock(resource))}
					onClick={() => void submit({ collection: 'resources', item: resource, method: 'POST', discover: true,
						fields: { protocol: readQuota ? undefined : firstEndpoint.protocol, endpoint_version: resource.endpoint_version ?? undefined } })}>
					{t(readQuota ? 'readKey' : 'readModels')}
				</button>}
				<button type="button" className={button} onClick={async () => { if (await chooseResource(resource.id)) onOpenMapping?.(); }}>{t(canReadModels && endpoints.length > 1 ? 'readModels' : canWrite ? 'configureMappings' : 'viewMappings')}</button>
				{actions('resources', resource)}
			</div>
		</div>;
	}

	function probeBlock(resource: Resource) {
		const owner = site?.accounts.find(item => item.id === resource.supplier_account_id);
		if (!resource.fingerprint) return t('missing');
		if (resource.status !== 'active') return t('catalogKeyDisabled');
		if (owner?.status !== 'active') return discoveryText('disabledHelp');
		if (resource.endpoint_status === 'disabled') return t('paused');
		return '';
	}

	const resourceGroup = site?.groups.find(group => group.id === selectedResource?.upstream_group_id);
	const savedDiscovery = selectedResource?.key_discovery;
	const catalogs = { openai: savedDiscovery?.catalog, ...savedDiscovery?.catalogs };
	const modelEndpoints = selectedResource?.model_discovery ?? [];
	const supported = supportedModelEndpoints(selectedResource);
	const protocolToRead = supported.find(endpoint => endpoint.protocol === discoveryProtocol)?.protocol ?? supported[0]?.protocol;
	const groupCandidates = [
		...(resourceGroup?.manual_models ?? []).map(candidate => ({ ...candidate, source: [resourceGroup?.name, t('custom')].join(' · ') })),
		...(resourceGroup?.discovered_models ?? []).map(candidate => ({ ...candidate, source: [resourceGroup?.name, discoveryText('group')].join(' · ') })),
	];
	const mappingCandidates = [...groupCandidates, ...supported.flatMap(endpoint =>
		(catalogs[endpoint.protocol as MappingProtocol]?.models ?? []).map(name => ({ name, protocol: endpoint.protocol, source: endpoint.url ?? undefined })))];
	const discovery = account && account.account_kind !== 'custom' && <AccountDiscovery accountName={account.name}
		onKeyMode={() => resourcesPanel.current?.focus()} key={account.id + account.account_kind} localGroups={groups} onGroup={keyManager ? (remote, local) => edit('groups', local, remote) : undefined} endpoints={endpoints} sub2={account.account_kind === 'sub2api'}
		url={url + '/accounts/' + encodeURIComponent(account.id) + '/discovery'} canWrite={canWrite && account.status === 'active'}
		refresh={load} onBusy={busy => { setBusy(busy); setSaving(busy); }}
		choices={resources.filter(r => r.resource_kind === 'api_key').map(r => ({ id: r.id,
			label: [groups.find(g => g.id === r.upstream_group_id)?.name, r.name, r.fingerprint].filter(Boolean).join(' · ') }))} />;
	const needsCredential = draft?.collection === 'resources' && (!draft.item?.fingerprint || draft.replaceSecret);
	const heading = draft?.item
		? t(draft.collection === 'resources' && draft.item.resource_kind === 'legacy' ? 'assign' : 'edit')
		: draft?.collection === 'resources'
		? t('addKey')
		: t(draft?.collection === 'groups' ? 'addGroup' : 'addAccount');
	return <div className="space-y-4 pb-5 text-sm text-gray-800" aria-busy={saving || mappingWriting || refreshingEndpoints}>
		{error && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-red-50 p-3 text-red-700">
			{error}
			<button type="button" className={button} disabled={saving} onClick={() => pending ? void submit(pending, pending.requestId) : refresh()}>
				{pending ? t('retry') : common('reload')}
			</button>
		</div>}
		{(!site || refreshingEndpoints) && !error && <p role="status">{common('loading')}</p>}
		{notice && !mapping && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-emerald-900 [overflow-wrap:anywhere]">{notice}</p>}
		{site && !keyManager && <button type="button" className={button} disabled={saving || mappingWriting || Boolean(draft || pending)} onClick={refresh}>
			{t('refreshKeys')}
		</button>}
		{site?.provider.status === 'disabled' && <p className="text-xs text-amber-800">{t('paused')}</p>}
		{draft && <form hidden={mapping} className="provider-credentials" onSubmit={event => { event.preventDefault();
			const submitter = (event.nativeEvent as SubmitEvent).submitter;
			save(draft, submitter?.getAttribute('value') === 'continue'); }}>
			<fieldset disabled={saving || Boolean(pending) || loadedProviderVersion !== providerVersion} className="min-w-0 space-y-3">
				<legend className="block max-w-full whitespace-normal break-words font-medium">{heading} · {draft.item?.name ?? (draft.collection === 'accounts' ? t('accounts') : account?.name ?? t('localAccount'))}</legend>
				<div className="grid min-w-0 gap-3 sm:grid-cols-2 [&>label]:min-w-0">
					<label>{common('name')}<input className={input + " h-10"} ref={nameInput} autoFocus required pattern=".*\S.*" maxLength={160} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
					{draft.collection === 'accounts' && <label>{t('kind')}
						<select className={input} value={draft.kind} onChange={e => setDraft({ ...draft, kind: e.target.value })}>
							{(['custom', 'new_api', 'sub2api'] as const).map(kind => <option key={kind} value={kind}>{t(kind)}</option>)}
						</select>
					</label>}
					{draft.collection === 'groups' && <label>{t('ratio')} · {t('custom')}
						<input className={input} inputMode="decimal" pattern="[0-9]{1,10}([.][0-9]{1,8})?" value={draft.ratio}
							placeholder={common('unknown')} onChange={event => setDraft({ ...draft, ratio: event.target.value })} />
					</label>}
					{draft.collection === 'resources' && <div className="min-w-0">
						<label className="block min-w-0">
							{draft.kind === 'authorized_account' ? t('directSecret') : t('secret')}
							{needsCredential ? <input
								type="password"
								autoComplete="new-password"
								className={input + " h-10"}
								required pattern=".*\S.*" value={draft.secret}
								onChange={event => setDraft({ ...draft, secret: event.target.value })}
							/> : <input className={input + ' h-10 bg-slate-50 font-mono'} value={draft.item?.fingerprint ?? ''} readOnly />}
						</label>
						{draft.item?.fingerprint && <button type="button" className={button + " mt-2"}
							onClick={() => setDraft(toggleKeyReplacement(draft))}>
							{draft.replaceSecret ? t('cancelKeyChange') : t('changeKey')}
						</button>}
					</div>}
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
					<div className="grid min-w-0 gap-3 sm:grid-cols-3 [&>label]:min-w-0">
						{draft.item?.resource_kind === 'legacy' && <label>{t('accounts')}
							<select className={input} required value={draft.accountId ?? ''}
								onChange={event => setDraft({ ...draft, accountId: event.target.value, groupId: undefined })}>
								{site?.accounts.map(owner => <option key={owner.id} value={owner.id}>{owner.name} · {t(owner.account_kind)}</option>)}
							</select>
						</label>}
						{(draft.item?.resource_kind === 'legacy' || (!draft.item && account && !resources.some(r => r.resource_kind === 'authorized_account'))) &&
							<label>{t('resourceKind')}
								<select className={input} value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value, groupId: undefined })}>
									<option value="api_key">{t('api_key')}</option>
									<option value="authorized_account">{t('authorized_account')}</option>
								</select>
							</label>}
						{draft.kind === 'api_key' && (!draft.item?.upstream_group_id || draft.item?.resource_kind === 'legacy') &&
							site?.groups.some(group => group.supplier_account_id === draft.accountId) && <label>{t('groups')}
								<select className={input} value={draft.groupId ?? ''} onChange={event => setDraft({ ...draft, groupId: event.target.value || undefined })}>
									<option value="">{t('selectGroup')}</option>
									{site.groups.filter(group => group.supplier_account_id === draft.accountId).map(group => (
										<option key={group.id} value={group.id} disabled={group.status !== 'active' || Boolean(group.removed_at)}>
											{group.name} · ×{group.manual_ratio ?? group.upstream_ratio ?? common('unknown')}
										</option>
									))}
								</select>
							</label>}
					</div>
					<p className="text-xs leading-5 text-gray-500">
						{t('auth', {
							kind: t(assignmentAccountKind(site?.accounts ?? [], draft.accountId)),
						})}
					</p>
					<details><summary className="cursor-pointer text-xs">{t('advanced')}</summary>
						<label className="mt-2 block max-w-xs">{t('cost')}<input className={input} type="number" min="0" step="0.00000001" required value={draft.cost} onChange={e => setDraft({ ...draft, cost: e.target.value })} /></label>
					</details>
				</>}
				<div className="flex flex-wrap justify-end gap-2">
					<button className={button} type="button" onClick={() => {
						restoreDraftFocus.current = 'trigger';
						setDraft(undefined); setError('');
					}}>{common('cancel')}</button>
					<button type="submit" className="admin-primary rounded-md px-4 py-2 text-xs text-white" disabled={!draft.name.trim() || (needsCredential && !draft.secret.trim())}>{saving ? common('saving') : common('save')}</button>
					{draft.collection === 'resources' && !draft.item && <button type="submit" value="continue" className={button}
						disabled={!draft.name.trim() || !draft.secret.trim()}>{t('saveAndAddKey')}</button>}
				</div>
			</fieldset>
		</form>}
		{site && visited.mappings && <fieldset hidden={!mapping} aria-labelledby={mappingHeading} disabled={mappingWriting || saving || Boolean(pending) || refreshingEndpoints} className="min-w-0 space-y-3">
			<h3 id={mappingHeading} className="font-medium">{t('mappingTab')}</h3>
			{site.resources.length ? <label className="block min-w-0">{t('resourceMappings')}
				<select className={input} value={selectedResource?.id ?? ''} onChange={event => void chooseResource(event.target.value)}>
					<option value="">{t('chooseMappingResource')}</option>
					{site.resources.map(resource => <option key={resource.id} value={resource.id}>{resourceLabel(resource)}{resource.status !== 'active' ? ' · ' + common('inactive') : ''}</option>)}
				</select>
			</label> : <p role="status">{t('noMappingResources')}</p>}
			{selectedResource && <>
				<div className="space-y-2 rounded-lg border bg-white p-3 text-xs">
					<p className="break-words [overflow-wrap:anywhere]">{[selectedResource.endpoint_name && t('endpointSource') + ' · ' + selectedResource.endpoint_name, t('mapped', { count: selectedResource.mapping_count })].filter(Boolean).join(' · ')}</p>
					{readingModels && <p role="status">{common('loading')}</p>}
					{canWrite && protocolToRead && <div className="flex flex-wrap items-end gap-2">
						<label className="min-w-0">{t('catalogEndpoint')}
							<select className={input} value={protocolToRead} onChange={event => setDiscoveryProtocol(event.target.value)}>
								{supported.map(endpoint => <option key={endpoint.protocol} value={endpoint.protocol}>{endpoint.protocol}</option>)}
							</select>
						</label>
						<button className={button} type="button" disabled={Boolean(probeBlock(selectedResource))}
							onClick={() => void submit({ collection: 'resources', item: selectedResource, method: 'POST', discover: true,
								fields: { protocol: protocolToRead, endpoint_version: selectedResource.endpoint_version ?? undefined } })}>{t('readModels')}</button>
						{probeBlock(selectedResource) && <p role="status">{probeBlock(selectedResource)}</p>}
					</div>}
					{!modelEndpoints.length && <p role="status">{t('catalogNoEndpoints')}</p>}
					<ul className="space-y-2" aria-live="polite">
						{modelEndpoints.map(endpoint => {
							const catalog = isMappingProtocol(endpoint.protocol) ? catalogs[endpoint.protocol] : undefined;
							const difference = catalog?.difference;
							return <li key={endpoint.protocol} className="min-w-0 [overflow-wrap:anywhere]">
								<p><strong>{endpoint.protocol}</strong> · {endpoint.url ?? discoveryText('unsupported')}
									{catalog?.models && ' · ' + t('catalogCount', { count: catalog.models.length })}
									{endpoint.url && !catalog && ' · ' + t('catalogUnread')}
									{catalog?.at && ' · ' + discoveryText('last') + ' ' + format.dateTime(new Date(catalog.at), { dateStyle: 'short', timeStyle: 'medium' })}
								</p>
								{catalog?.failure && <p role="alert" className="text-amber-800">{discoveryText(catalog.failure)}
									{catalog.at && ' · ' + discoveryText('stale')}</p>}
								{endpoint.overrides.length > 0 && <p>{t('catalogOverrides', { operations: endpoint.overrides.join(', ') })}</p>}
								{difference && (difference.added.length || difference.removed.length ? <details>
									<summary className="cursor-pointer">{t('catalogDifference', { added: difference.added.length, removed: difference.removed.length })}</summary>
									{difference.added.length > 0 && <p>{t('catalogAdded')} · {difference.added.join(', ')}</p>}
									{difference.removed.length > 0 && <p>{t('catalogRemoved')} · {difference.removed.join(', ')}</p>}
								</details> : <p>{t('catalogUnchanged')}</p>)}
							</li>;
						})}
					</ul>
				</div>
				<SupplierMappingEditor key={selectedResource.id} providerVersion={providerVersion} siteId={siteId} resourceId={selectedResource.id}
					resourceLabel={resourceLabel(selectedResource)} initialModel={initialModel} candidates={mappingCandidates} reload={load}
					canWrite={canWrite} setBusy={busy => { setMappingWriting(busy); setBusy(busy); }} focus={visible && mapping} onDraftChange={setMappingDirty} />
			</>}
			{mappingResource && !selectedResource && <p role="status">{t('mappingResourceMissing')}</p>}
			{!site.resources.length && (onOpenKeys
				? <button className={button} type="button" onClick={onOpenKeys}>{t('keyManager')}</button>
				: <a className="inline-block text-blue-700 underline" href={keysUrl}>{t('keyManager')}</a>)}
		</fieldset>}
		{site && visited.keys && <fieldset hidden={mapping} disabled={saving || Boolean(draft) || Boolean(pending) || refreshingEndpoints} className="min-w-0 space-y-4">
			<div className="provider-credentials space-y-3">
				<div className="flex flex-wrap items-center gap-2">
					<h3 className="provider-section-title"><UserCircleIcon className="h-4 w-4" aria-hidden />{t('accounts')}</h3>
					{account && <select aria-label={t('accounts')} className="min-w-0 max-w-full flex-1 rounded-md border bg-white px-3 py-2" value={account.id} onChange={e => setSelected(e.target.value)}>
						{site.accounts.map(a => <option key={a.id} value={a.id}>{a.name} · {t(a.account_kind)}</option>)}
					</select>}
					{canWrite && <button className={button} onClick={() => edit('accounts')}>{t('addAccount')}</button>}
				</div>
				<p className="text-xs leading-5 text-gray-500">{t('hint')}</p>
				<div className="flex flex-wrap items-center gap-3">
					{keyManager ? canWrite && (!account || account.status === 'active') &&
						<button className="admin-primary rounded-md px-4 py-2 text-sm text-white" onClick={() => edit('resources')}>{t('addKey')}</button>
						: <a href={keysUrl + (account ? '?account=' + encodeURIComponent(account.id) : '')}
							className="admin-primary rounded-md px-4 py-2 text-sm text-white">{t('keyManager')}</a>}
					<p className="text-xs">{t('keyOnly')}</p>
				</div>
				{account && unused !== undefined && <button type="button" className={button} onClick={() => setShowGroups(true)}>{discoveryText('count', { count: unused })}</button>}
				{account && <div className="flex flex-wrap items-center justify-between gap-3">
					{actions('accounts', account)}
					{keyManager && canWrite && account.status === 'active' && <button className={button} onClick={() => edit('groups')}>{t('addGroup')}</button>}
				</div>}
			</div>
			{account && (account.status === 'disabled' || (account.account_kind !== 'custom' && (!canWrite || draft))) &&
				<p className="text-xs text-amber-800">{account.status === 'disabled' ? discoveryText('disabledHelp') : draft ? discoveryText('finishEdit') : t('accessDenied')}</p>}
			<fieldset disabled={account?.status === 'disabled'} className="min-w-0 space-y-4">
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
					</div>
				</div>
				{resources.filter(r => r.upstream_group_id === group.id).map(row)}
			</section>)}
			</div>
			{discovery}
			</fieldset>
			{account && <WalletDetails key={account.id} owner={account.id} supplier canWrite={canWrite} />}
		</fieldset>}
		{showGroups && account && <DiscoveryGroups site={{ id: siteId, name: account.name }} initialAccount={account.id}
			canReadRoutes={canReadRoutes} canWrite={canWrite} onClose={() => { setShowGroups(false); refresh(); }}
			onOpen={(id, resource) => { setShowGroups(false); setSelected(id); setTarget(resource); refresh(); }}
		/>}
	</div>;
}
