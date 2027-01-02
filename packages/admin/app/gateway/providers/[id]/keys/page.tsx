'use client';

import '../../providers-workspace.css';
import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ArrowLeftIcon, KeyIcon } from '@heroicons/react/24/outline';
import { AdminPageTitle } from '@/components/admin-page-title';
import { useAdminPagePermissions } from '@/lib/admin-page-permissions';
import { loadSupplierData, supplierRequestError } from '../../components/supplier-mutation-error';
import { readApiJson } from '@/lib/api-json';
import type { GatewayProvider } from '../../types';
import { protocolSummariesFromEndpoints, providerHasApiKey } from '../../provider-utils';
import { SupplierResources } from '../../components/supplier-resources';

function ProviderKey({ provider, onSaved, setBusy }: {
	provider: GatewayProvider; onSaved: (row: GatewayProvider) => void; setBusy: (busy: boolean) => void;
}) {
	const t = useTranslations('providers.supplier');
	const common = useTranslations('common');
	const [editing, setEditing] = useState(false);
	const [secret, setSecret] = useState('');
	const [error, setError] = useState('');
	const url = '/api/admin/providers/' + encodeURIComponent(provider.id);
	async function replace() {
		if (!secret.trim()) return;
		setBusy(true);
		setError('');
		try {
			const response = await fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ api_key: secret.trim(), version: provider.version }) });
			const result = await readApiJson<{ version?: string }>(response);
			if (!result.success) {
				setError(response.status === 409 ? t('versionConflict') : common('saveFailed'));
				return;
			}
			const saved = await loadSupplierData<GatewayProvider>(url);
			if (!result.data?.version || saved.version !== result.data.version) {
				setError(t('unconfirmed'));
				return;
			}
			setSecret('');
			setEditing(false);
			onSaved(saved);
		} catch {
			setError(t('unconfirmed'));
		} finally { setBusy(false); }
	}
	return <section className="mt-5 space-y-2 border-t pt-4 text-sm">
		<h3 className="font-medium">{t('legacyKey')} · {providerHasApiKey(provider) ? provider.api_key : t('missing')}</h3>
		<p className="text-xs text-gray-600">{t('legacyHint')}</p>
		{editing ? <form className="space-y-2" onSubmit={event => { event.preventDefault(); void replace(); }}>
			<label>{t('secret')}<input type="password" required autoComplete="new-password" value={secret}
				className="mt-1 block w-full rounded border px-3 py-2" onChange={event => setSecret(event.target.value)} /></label>
			{error && <p role="alert" className="text-red-700">{error}</p>}
			<button type="button" onClick={() => { setSecret(''); setEditing(false); setError(''); }}>{common('cancel')}</button>
			<button disabled={!secret.trim()} className="admin-primary ml-4 rounded px-3 py-2 text-white disabled:opacity-50">{common('save')}</button>
		</form> : <button type="button" className="underline" onClick={() => setEditing(true)}>{t('changeKey')}</button>}
	</section>;
}

export default function ProviderKeysPage() {
	const common = useTranslations('common');
	return (
		<Suspense fallback={<div role="status" className="p-4 text-sm text-gray-600">{common('loading')}</div>}>
			<ProviderKeysContent />
		</Suspense>
	);
}

function ProviderKeysContent() {
	const params = useParams<{ id: string }>();
	const id = params.id;
	const search = useSearchParams();
	const resource = search.get('resource') ?? undefined;
	const account = search.get('account') ?? undefined;
	const t = useTranslations('providers.supplier');
	const common = useTranslations('common');
	const permissions = useAdminPagePermissions();
	const canWrite = permissions.includes('providers.write');
	const [provider, setProvider] = useState<GatewayProvider>();
	const [error, setError] = useState('');
	const [attempt, setAttempt] = useState(0);
	const [busy, setBusy] = useState(false);
	const [mapping, setMapping] = useState(false);
	const [replacing, setReplacing] = useState(false);

	useEffect(() => {
		let active = true;
		void loadSupplierData<GatewayProvider>(`/api/admin/providers/${encodeURIComponent(id)}`)
			.then(data => {
				if (!active) return;
				setProvider(data);
				setError('');
			})
			.catch(error => {
				if (active) setError(supplierRequestError(error, t, common('requestFailed')));
			});
		return () => {
			active = false;
		};
	}, [id, common, t, attempt]);

	return (
		<div className="providers-design-workspace min-h-full min-w-0 bg-gray-50 p-4 pb-8 sm:p-6 lg:p-8">
			<div className="mx-auto max-w-6xl">
				<Link
					href="/gateway/providers"
					className="mb-4 inline-flex min-h-9 items-center gap-2 rounded-md px-2 text-sm text-gray-600 hover:bg-white hover:text-gray-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-500"
				>
					<ArrowLeftIcon className="h-4 w-4" aria-hidden />
					{t('backToProviders')}
				</Link>
				<div className="mb-5 flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0">
						<AdminPageTitle>{t('keyManagerTitle')}</AdminPageTitle>
						{provider && <p className="mt-1 break-words text-sm text-gray-500">{provider.name}</p>}
					</div>
					<span
						className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-600"
						aria-live="polite"
					>
						<KeyIcon className="h-4 w-4" aria-hidden />
						{busy ? common('saving') : t('keyManager')}
					</span>
				</div>
				{error ? (
					<div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
						{error}
						<button
							type="button"
							className="ml-3 underline"
							onClick={() => {
								setError('');
								setAttempt(value => value + 1);
							}}
						>
							{common('reload')}
						</button>
					</div>
				) : provider ? (
					<section className="min-w-0 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:p-5" aria-label={t('keyManagerTitle')}>
						<div className="mb-4 flex flex-wrap gap-2">
							{[false, true].map(mode => <button key={String(mode)} type="button" aria-pressed={mapping === mode} disabled={busy || replacing}
								className="rounded border px-3 py-2 text-sm aria-pressed:bg-slate-100" onClick={() => setMapping(mode)}>{t(mode ? 'mappingTab' : 'title')}</button>)}
						</div>
						{!mapping && <details className="mb-4 text-sm">
							<summary className="cursor-pointer">{t('endpointSource')} · {provider.name}</summary>
							{protocolSummariesFromEndpoints(provider.endpoints, provider.id).map(protocol => (
								<div key={protocol.key} className="mt-2 break-all text-xs">
									<strong>{protocol.label} {protocol.baseUrl}</strong>
									{protocol.endpoints.map(endpoint => <p key={endpoint.capability}>{endpoint.capability} · {endpoint.url}</p>)}
								</div>
							))}
						</details>}
						<fieldset disabled={replacing} className="min-w-0">
						<SupplierResources
							keyManager
							canReadRoutes={permissions.includes('routes.read')}
							initialAccount={account}
							onOpenKeys={() => setMapping(false)}
							mapping={mapping}
							onOpenMapping={() => setMapping(true)}
							key={JSON.stringify([provider.id, account, resource])}
							initialResource={resource}
							siteId={provider.id}
							endpoints={provider.endpoints}
							providerVersion={provider.version}
							visible
							canWrite={canWrite}
							setBusy={setBusy}
						/>
						</fieldset>
						{!mapping && canWrite && (providerHasApiKey(provider) || provider.has_pending_key || !!provider.routes_count) &&
							<fieldset className="min-w-0" disabled={busy || replacing}>
								<ProviderKey key={provider.id} provider={provider} onSaved={setProvider} setBusy={setReplacing} />
							</fieldset>}
					</section>
				) : (
					<div role="status" className="rounded-xl border border-gray-200 bg-white p-4 text-sm text-gray-600">
						{common('loading')}
					</div>
				)}
			</div>
		</div>
	);
}
