'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { readApiJson } from '@/lib/api-json';
import { loadSupplierData, supplierMutationError, supplierRequestError } from './supplier-mutation-error';
import { useFeedback } from '@/components/feedback';

type Mapping = { id: string; gateway_model_name: string; upstream_model_name: string; upstream_protocol: string; enabled: boolean; groups: { id: string; name: string }[] };
type Model = { id: string; name: string };
type Snapshot = { models: Model[]; mappings: Mapping[] };
const field = 'min-w-0 rounded-md border border-gray-200 bg-white px-2 py-2 text-xs';

export function SupplierMappingEditor({ siteId, resourceId, reload, canWrite, candidates = [] }: {
	candidates?: { name: string; protocol?: string | null }[];
	siteId: string; resourceId: string; reload: () => Promise<unknown>; canWrite: boolean }) {
	const t = useTranslations('providers.supplier');
	const common = useTranslations('common');
	const { confirm } = useFeedback();
	const [open, setOpen] = useState(false);
	const [snapshot, setSnapshot] = useState<Snapshot>();
	const [model, setModel] = useState('');
	const [upstream, setUpstream] = useState('');
	const [protocol, setProtocol] = useState('openai');
	const [error, setError] = useState('');
	const base = '/api/admin/moonlight/sites/' + encodeURIComponent(siteId) + '/resources/' + encodeURIComponent(resourceId) + '/mappings';
	async function refresh() {
		try {
			const data = await loadSupplierData<Snapshot>(base);
			setSnapshot(data);
			setModel(data.models[0]?.id ?? '');
			setError('');
		} catch (error) {
			setSnapshot(undefined);
			setError(supplierRequestError(error, t, common('requestFailed')));
		}
	}
	async function show() {
		setOpen(!open);
		if (!open) await refresh();
	}
	async function mutate(path: string, method: 'PATCH' | 'POST', fields: object) {
		try {
			const response = await fetch(path, {
				method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
			});
			const result = await readApiJson(response);
			if (!result.success) {
				setError(supplierMutationError(response.status, result.code, t, common('saveFailed')));
				return;
			}
		} catch {
			setError(common('saveFailed'));
			return;
		}
		if (method === 'POST') setUpstream('');
		await refresh();
		await reload().catch(error => setError(supplierRequestError(error, t, common('requestFailed'))));
	}
	async function disable(mapping: Mapping) {
		const affected = mapping.groups.map(group => group.name).join(' · ') || t('noRouteReferences');
		if (!await confirm({ title: t('disableMapping'), message: `${mapping.gateway_model_name} ← ${mapping.upstream_model_name} · ${affected}`, danger: true, confirmLabel: t('disableMapping') })) return;
		await mutate(base + '/' + encodeURIComponent(mapping.id), 'PATCH', { enabled: false });
	}
	async function save(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		await mutate(base, 'POST', {
			gateway_model_id: model, upstream_model_name: upstream.trim(), upstream_protocol: protocol, enabled: true,
		});
	}
	return <div className="min-w-0">
		<button type="button" className="text-xs text-blue-700 hover:underline" onClick={() => void show()}>{t(canWrite ? 'configureMappings' : 'viewMappings')}</button>
		{open && <section className="mt-3 w-full min-w-0 space-y-3 rounded-lg border border-blue-100 bg-blue-50 p-3 sm:min-w-[min(32rem,80vw)]">
			<h5 className="font-medium">{t('resourceMappings')}</h5>
			{error && <p role="alert" className="text-xs text-red-700">{error}</p>}
			{snapshot?.mappings.map(mapping => <div key={mapping.id} className="flex flex-wrap items-center justify-between gap-2 rounded border bg-white p-2 text-xs">
				<span className="min-w-0 break-all"><strong>{mapping.gateway_model_name}</strong> ← <code>{mapping.upstream_model_name}</code> · {mapping.upstream_protocol} · {mapping.enabled ? common('active') : common('inactive')}<br />{mapping.groups.length ? mapping.groups.map(group => group.name).join(' · ') : t('noRouteReferences')}</span>
				{mapping.enabled && canWrite && <button type="button" className="text-red-700 hover:underline" onClick={() => void disable(mapping)}>{t('disableMapping')}</button>}
			</div>)}
			{canWrite && snapshot && snapshot.models.length === 0 ? (
				<div role="status" className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
					<p>{t('noGatewayModels')}</p>
					<a href="/gateway/models" className="mt-2 inline-block font-medium underline underline-offset-2">{t('manageGatewayModels')}</a>
				</div>
			) : canWrite && snapshot ? (
				<form className="grid min-w-0 gap-2 sm:grid-cols-3" onSubmit={save}>
					<select aria-label={common('model')} required className={field} value={model} onChange={event => setModel(event.target.value)}>{snapshot.models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
					{candidates.length > 0 && <select className={field + ' sm:col-span-3'} aria-label={t('candidates')} value="" onChange={event => {
						const entry = candidates[Number(event.target.value)];
						setUpstream(entry.name);
						if (entry.protocol && ['openai', 'anthropic', 'gemini'].includes(entry.protocol)) setProtocol(entry.protocol);
					}}>
						<option value="" disabled>{t('candidates')}</option>
						{candidates.map((candidate, index) => <option key={index} value={index}>{candidate.name} · {candidate.protocol ?? t('protocol')}</option>)}
					</select>}
					<input aria-label={t('upstreamModel')} required maxLength={256} className={field} placeholder={t('upstreamModel')} value={upstream} onChange={event => setUpstream(event.target.value)} />
					<select aria-label={t('protocol')} className={field} value={protocol} onChange={event => setProtocol(event.target.value)}>{['openai', 'anthropic', 'gemini'].map(item => <option key={item}>{item}</option>)}</select>
					<button className="rounded-md bg-blue-700 px-3 py-2 text-xs font-medium text-white disabled:opacity-50 sm:col-span-3" disabled={!model || !upstream.trim()}>{t('addMapping')}</button>
				</form>
			) : null}
		</section>}
	</div>;
}
