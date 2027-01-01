'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useFeedback } from '@/components/feedback';
import { api, RequestError } from '@/lib/moonlight-api';
import { isMappingProtocol, mappingOperations, type MappingEndpoint, type MappingProtocol } from '@/lib/moonlight-mapping-operations';
import { supplierMutationError, supplierRequestError } from './supplier-mutation-error';

type Model = { id: string; name: string };
type Mapping = {
	id: string; version: string; impact: string | null; enabled: boolean; alternatives: number; gateway_model_name: string;
	groups: { id: string; name: string; priority: number; enabled: boolean; otherMappedResource: boolean }[] | null;
	endpoints: (MappingEndpoint & { usable: boolean; source: string })[];
} & Pick<Entry, 'gateway_model_id' | 'upstream_model_name' | 'upstream_protocol'>;
type Snapshot = { models: Model[]; mappings: Mapping[] };
type Entry = {
	gateway_model_id: string; upstream_model_name: string; upstream_protocol: MappingProtocol;
	capabilities?: { endpoints: MappingEndpoint[] };
};
type Candidate = { name: string; protocol: string; source?: string };
const field = 'w-full min-w-0 rounded-md border border-gray-300 bg-white px-2 py-2 text-sm';
const button = 'rounded-md border bg-white px-3 py-2 text-xs font-medium disabled:opacity-50';
const primary = 'admin-primary rounded-md px-3 py-2 text-xs font-medium text-white disabled:opacity-50';
const identity = (entry: Pick<Entry, 'gateway_model_id' | 'upstream_model_name' | 'upstream_protocol'>) =>
	JSON.stringify([entry.gateway_model_id, entry.upstream_model_name, entry.upstream_protocol]);

export function SupplierMappingEditor({ siteId, resourceId, resourceLabel, initialModel, reload, canWrite, setBusy, candidates, focus }: {
	candidates: Candidate[]; initialModel?: string; resourceLabel: string; focus: boolean;
	siteId: string; resourceId: string; reload: () => Promise<unknown>; canWrite: boolean; setBusy: (busy: boolean) => void;
}) {
	const t = useTranslations('providers.supplier');
	const common = useTranslations('common');
	const { confirm } = useFeedback();
	const heading = useRef<HTMLHeadingElement>(null);
	const manualHint = useId();
	const running = useRef(false);
	const pendingWrites = useRef(new Map<string, Set<string>>());
	const [snapshot, setSnapshot] = useState<Snapshot>();
	const [model, setModel] = useState(initialModel ?? '');
	const [upstream, setUpstream] = useState('');
	const [protocol, setProtocol] = useState<MappingProtocol>('openai');
	const [editingMapping, setEditingMapping] = useState<Mapping>();
	const [operations, setOperations] = useState<MappingEndpoint[]>([]);
	const [queue, setQueue] = useState<Entry[]>([]);
	const [failed, setFailed] = useState<Record<string, string>>({});
	const [error, setError] = useState('');
	const [notice, setNotice] = useState('');
	const [busy, setLocalBusy] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const base = 'sites/' + encodeURIComponent(siteId) + '/resources/' + encodeURIComponent(resourceId) + '/mappings';

	useEffect(() => {
		let active = true;
		void api<Snapshot>(base).then(data => {
			if (active) setSnapshot(data);
		}).catch(error => {
			if (active) setError(supplierRequestError(error, t, common('requestFailed')));
		});
		return () => { active = false; };
	}, [base, attempt, common, t]);
	useEffect(() => {
		if (focus) heading.current?.focus();
	}, [focus]);

	const enabledModel = snapshot?.models.find(entry => entry.id === model);
	const entry: Entry = { gateway_model_id: model, upstream_model_name: upstream.trim(), upstream_protocol: protocol,
		...(operations.length && { capabilities: { endpoints: operations } }) };
	const existing = snapshot?.mappings.find(mapping => identity(mapping) === identity(entry));
	const valid = !!enabledModel && !!entry.upstream_model_name && (!existing || pendingWrites.current.has(identity(entry)));
	const choices = [...new Map(candidates.filter(candidate => isMappingProtocol(candidate.protocol))
		.map(candidate => [JSON.stringify([candidate.name, candidate.protocol, candidate.source]), candidate])).values()].sort((a, b) =>
		Number(b.name === enabledModel?.name) - Number(a.name === enabledModel?.name) || a.name.localeCompare(b.name));

	function message(error: unknown) {
		return error instanceof RequestError ? supplierMutationError(error.status, error.code, t, common('saveFailed')) : t('unconfirmed');
	}
	async function refresh() {
		const data = await api<Snapshot>(base);
		setSnapshot(data);
		return data;
	}
	async function run(action: () => Promise<void>) {
		if (running.current) return;
		running.current = true;
		setLocalBusy(true);
		setBusy(true);
		setError('');
		setNotice('');
		try { await action(); }
		catch (error) { setError(message(error)); }
		finally { running.current = false; setLocalBusy(false); setBusy(false); }
	}
	function clearEntry() {
		setUpstream('');
		setOperations([]);
	}
	function queueEntry(candidate: Entry) {
		setQueue(previous => [...previous.filter(item => identity(item) !== identity(candidate)), candidate]);
	}
	async function save(entries: Entry[]) {
		await run(async () => {
			const before = await refresh();
			const errors: Record<string, string> = {};
			const acknowledged = new Map<string, string>();
			for (const candidate of entries) {
				const key = identity(candidate);
				if (before.mappings.some(mapping => identity(mapping) === key)) {
					errors[key] = t('alreadyMapped');
					continue;
				}
				if (!pendingWrites.current.has(key)) pendingWrites.current.set(key, new Set(before.mappings.map(mapping => mapping.id)));
				try {
					const result = await api<{ id: string }>(base, 'POST', { ...candidate, enabled: true, confirm_new: true });
					acknowledged.set(key, result.id);
				} catch (error) { errors[key] = message(error); }
			}
			// After an ambiguous response, reconcile only the requested tuple and capability set.
			const actual = await refresh();
			const confirmed = new Set(entries.filter(candidate => actual.mappings.some(mapping => {
				const key = identity(candidate);
				if (!mapping.enabled || identity(mapping) !== key || (!pendingWrites.current.has(key) || pendingWrites.current.get(key)!.has(mapping.id))) return false;
				if (acknowledged.has(key) && acknowledged.get(key) !== mapping.id) return false;
				const endpoints = candidate.capabilities?.endpoints;
				return endpoints ? mapping.endpoints.length === endpoints.length && endpoints.every(endpoint =>
					mapping.endpoints.some(actual => actual.protocol === endpoint.protocol && actual.operation === endpoint.operation))
					: mapping.endpoints.every(endpoint => endpoint.source === 'protocol_default');
			})).map(identity));
			for (const candidate of entries) pendingWrites.current.delete(identity(candidate));
			setQueue(previous => previous.filter(candidate => !confirmed.has(identity(candidate))));
			if (!editingMapping && confirmed.has(identity(entry))) clearEntry();
			setFailed(Object.fromEntries(entries.filter(candidate => !confirmed.has(identity(candidate))).map(candidate =>
				[identity(candidate), errors[identity(candidate)] ?? t('unconfirmed')])));
			if (confirmed.size) setNotice(t('confirmedMappings', { count: confirmed.size }));
			await reload();
		});
	}
	async function changeStatus(mapping: Mapping, capabilities?: Entry['capabilities']) {
		await run(async () => {
			const current = (await refresh()).mappings.find(item => item.id === mapping.id);
			if (!current || current.version !== mapping.version) throw new RequestError(t('versionConflict'), 409, 'SUPPLIER_VERSION_CONFLICT');
			if (current.enabled || capabilities) {
				const affected = current.groups?.map(group => t('mappingImpactGroup', {
					name: group.name, priority: group.priority,
					status: group.enabled ? group.otherMappedResource ? t('otherMappedResource') : t('noOtherMappedResource') : common('inactive'),
				})).join(' · ');
				const references = current.groups === null ? t('referencesUnavailable') : affected || t('noRouteReferences');
				const details = [resourceLabel, current.gateway_model_name + ' ← ' + current.upstream_model_name,
					current.endpoints.map(endpoint => endpoint.protocol + ' / ' + endpoint.operation).join(', ') || current.upstream_protocol,
					references, t('remainingMappings', { count: current.alternatives })];
				const label = t(capabilities ? 'manualOperations' : 'disableMapping');
				if (!await confirm({ title: label, message: details.join(' · '), danger: !capabilities, confirmLabel: capabilities ? common('save') : label })) return;
			}
			await api(base + '/' + encodeURIComponent(current.id), 'PATCH', { enabled: capabilities ? current.enabled : !current.enabled, ...(capabilities && { capabilities }), version: current.version, ...(current.impact && { impact: current.impact }) });
			await refresh();
			await reload();
			if (capabilities) { setEditingMapping(undefined); setOperations([]); }
		});
	}

	return <section className="min-w-0 space-y-3 rounded-lg border bg-white p-3" aria-busy={busy}>
		<h4 ref={heading} tabIndex={-1} className="break-words font-medium">{t('resourceMappings')} · {resourceLabel}</h4>
		{error && <div role="alert" className="flex flex-wrap gap-2 text-xs text-red-700">{error}<button type="button" className="underline" disabled={busy}
			onClick={() => { setError(''); setAttempt(value => value + 1); }}>{common('reload')}</button></div>}
		{!snapshot && !error && <p role="status">{common('loading')}</p>}
		{notice && <p role="status" className="text-xs text-green-800">{notice}</p>}
		{snapshot?.mappings.map(mapping => <div key={mapping.id} className="flex flex-wrap items-start justify-between gap-2 rounded border p-2 text-xs">
			<div className="min-w-0 break-words [overflow-wrap:anywhere]">
				<p><strong>{mapping.gateway_model_name}</strong> ← <code>{mapping.upstream_model_name}</code> · {mapping.upstream_protocol} · {common(mapping.enabled ? 'active' : 'inactive')}</p>
				{mapping.endpoints.length ? mapping.endpoints.map((endpoint, index) => <p key={endpoint.protocol + ':' + endpoint.operation + ':' + index}>
					{endpoint.protocol} / {endpoint.operation} · {t(endpoint.source === 'protocol_default' ? 'unverifiedOperation' : 'declaredOperation')}
					{!endpoint.usable && ' · ' + t('endpointUnavailable')}</p>) : <p>{t('unverifiedOperation')}</p>}
				{mapping.groups?.length ? <details><summary className="cursor-pointer">{t('mappingReferences', { count: mapping.groups.length })}</summary>
					<ul>{mapping.groups.map(group => <li key={group.id}>{group.name} · {t('mappingPriority', { priority: group.priority })}{!group.enabled && ' · ' + common('inactive')}</li>)}</ul>
				</details> : <p>{t(mapping.groups === null ? 'referencesUnavailable' : 'noRouteReferences')}</p>}
			</div>
			{canWrite && <div className="flex flex-wrap gap-2">
				{mapping.enabled && mapping.endpoints.every(endpoint => isMappingProtocol(endpoint.protocol) && (mappingOperations[endpoint.protocol] as readonly string[]).includes(endpoint.operation)) &&
					<button type="button" className={button} disabled={busy} onClick={() => {
						setEditingMapping(mapping); setOperations(mapping.endpoints.map(({ protocol, operation }) => ({ protocol, operation })));
					}}>{t('manualOperations')}</button>}
				<button type="button" className={button} disabled={busy || (!mapping.enabled && !snapshot.models.some(model => model.id === mapping.gateway_model_id))}
				onClick={() => void changeStatus(mapping)}>{t(mapping.enabled ? 'disableMapping' : 'enableMapping')}</button></div>}
		</div>)}
		{canWrite && snapshot && <fieldset className="min-w-0 space-y-2" disabled={busy}>
			{!snapshot.models.length ? <div role="status" className="rounded border bg-amber-50 p-2 text-xs">
				{t('noGatewayModels')} <a href="/gateway/models" className="underline">{t('manageGatewayModels')}</a>
			</div> : <>
				{editingMapping ? <p className="text-sm break-words">{editingMapping.gateway_model_name} ← {editingMapping.upstream_model_name}</p> : <div className="grid min-w-0 gap-2 sm:grid-cols-2">
					<label className="min-w-0">{common('model')}<select className={field} value={model} onChange={event => setModel(event.target.value)}>
						<option value="">{t('chooseGatewayModel')}</option>
						{model && !enabledModel && <option value={model} disabled>{t('modelUnavailable', { model })}</option>}
						{snapshot.models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
					</select></label>
					{choices.length > 0 && <label className="min-w-0">{t('candidates')}<select className={field} value="" onChange={event => {
						const selected = choices[Number(event.target.value)];
						if (!selected || !isMappingProtocol(selected.protocol)) return;
						setUpstream(selected.name); setProtocol(selected.protocol); setOperations([]);
					}}><option value="" disabled>{t('candidates')}</option>
						{choices.map((candidate, index) => <option key={index} value={index}>{candidate.name} · {candidate.protocol}{candidate.source && ' · ' + candidate.source}{candidate.name === enabledModel?.name ? ' · ' + t('sameName') : ''}</option>)}
					</select></label>}
					<div className="min-w-0"><label>{t('upstreamModel')}<input className={field} maxLength={256} value={upstream}
						onChange={event => setUpstream(event.target.value)} aria-describedby={manualHint} /></label>
						<p id={manualHint} className="mt-1 text-xs text-gray-600">{t('catalogManual')}</p></div>
					<label className="min-w-0">{t('protocol')}<select className={field} value={protocol} onChange={event => {
						const value = event.target.value;
						if (isMappingProtocol(value)) setProtocol(value);
					}}>{Object.keys(mappingOperations).map(item => <option key={item}>{item}</option>)}</select></label>
				</div>}
				<details open={editingMapping ? true : undefined} className="rounded border p-2 text-xs"><summary className="cursor-pointer">{t('manualOperations')}</summary>
					<p className="my-2">{t('operationHint')}</p>
					<div className="flex flex-wrap gap-x-4 gap-y-2">
						{Object.entries(mappingOperations).flatMap(([protocol, items]) => items.map(operation => {
							const endpoint = { protocol: protocol as MappingProtocol, operation };
							const same = (item: MappingEndpoint) => item.protocol === protocol && item.operation === operation;
							return <label key={protocol + ':' + operation} className="flex min-h-8 items-center gap-1"><input type="checkbox" checked={operations.some(same)}
								onChange={event => setOperations(previous => event.target.checked ? [...previous, endpoint] : previous.filter(item => !same(item)))} />{protocol} / {operation}</label>;
						}))}
					</div>
				</details>
				{editingMapping ? <div className="flex flex-wrap gap-2">
					<button type="button" className={primary} disabled={!operations.length} onClick={() => void changeStatus(editingMapping, { endpoints: operations })}>{common('save')}</button>
					<button type="button" className={button} onClick={() => { setEditingMapping(undefined); setOperations([]); }}>{common('cancel')}</button>
				</div> : <>
				{existing && <p role="status" className="text-xs">{t('alreadyMapped')} · {common(existing.enabled ? 'active' : 'inactive')}</p>}
				{failed[identity(entry)] && <p role="alert" className="text-xs text-red-700">{failed[identity(entry)]}</p>}
				<div className="flex flex-wrap gap-2">
					<button type="button" className={primary} disabled={!valid} onClick={() => void save([entry])}>{t('confirmMapping')}</button>
					<button type="button" className={button} disabled={!valid} onClick={() => { queueEntry(entry); clearEntry(); }}>{t('queueMapping')}</button>
				</div></>}
			</>}
			{queue.length > 0 && <div className="space-y-2 rounded border p-2">
				<h5 className="font-medium">{t('pendingMappings')}</h5>
				{queue.map(candidate => <div key={identity(candidate)} className="flex flex-wrap items-center justify-between gap-2 text-xs">
					<div className="min-w-0 break-words [overflow-wrap:anywhere]">{snapshot.models.find(model => model.id === candidate.gateway_model_id)?.name ?? candidate.gateway_model_id} ← {candidate.upstream_model_name} · {candidate.upstream_protocol}
						{candidate.capabilities && ' · ' + candidate.capabilities.endpoints.map(endpoint => endpoint.protocol + '/' + endpoint.operation).join(', ')}
						{failed[identity(candidate)] && <p role="alert" className="text-red-700">{failed[identity(candidate)]}</p>}
					</div>
					<div className="flex flex-wrap gap-2">
						<button type="button" className={button} onClick={() => void save([candidate])}>{t('confirmMapping')}</button>
						<button type="button" className={button} onClick={() => setQueue(queue.filter(item => item !== candidate))}>{common('delete')}</button>
					</div>
				</div>)}
				<button type="button" className={primary} onClick={() => void save(queue)}>{t('confirmMappings', { count: queue.length })}</button>
			</div>}
		</fieldset>}
	</section>;
}
