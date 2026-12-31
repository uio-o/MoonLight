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
import { SupplierResources } from '../../components/supplier-resources';

type Provider = { id: string; name: string; endpoints?: string | null };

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
	const resource = useSearchParams().get('resource') ?? undefined;
	const t = useTranslations('providers.supplier');
	const common = useTranslations('common');
	const canWrite = useAdminPagePermissions().includes('providers.write');
	const [provider, setProvider] = useState<Provider>();
	const [error, setError] = useState('');
	const [attempt, setAttempt] = useState(0);
	const [busy, setBusy] = useState(false);
	const [mapping, setMapping] = useState(false);

	useEffect(() => {
		let active = true;
		void loadSupplierData<Provider>(`/api/admin/providers/${encodeURIComponent(id)}`)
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
							{[false, true].map(mode => <button key={String(mode)} type="button" aria-pressed={mapping === mode} disabled={busy}
								className="rounded border px-3 py-2 text-sm aria-pressed:bg-slate-100" onClick={() => setMapping(mode)}>{t(mode ? 'mappingTab' : 'title')}</button>)}
						</div>
						<SupplierResources
							mapping={mapping}
							onOpenMapping={() => setMapping(true)}
							key={provider.id + ':' + (resource ?? '')}
							initialResource={resource}
							siteId={provider.id}
							endpoints={provider.endpoints}
							visible
							canWrite={canWrite}
							setBusy={setBusy}
						/>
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
