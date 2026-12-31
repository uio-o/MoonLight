import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { fetchProvidersList } from '@/app/gateway/providers/provider-api';
import { SupplierResources } from '@/app/gateway/providers/components/supplier-resources';
import type { GatewayProvider } from '@/lib/types';

export type MappingContext = { model: string; site?: string; resource?: string; scroll: number };

export function MappingPanel({ context, modelName, close, onBusy }: {
	context: MappingContext; modelName: string; close: () => void; onBusy: (busy: boolean) => void;
}) {
	const t = useTranslations('groupRoutes');
	const common = useTranslations('common');
	const [providers, setProviders] = useState<GatewayProvider[]>();
	const [site, setSite] = useState(context.site ?? '');
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const title = useRef<HTMLHeadingElement>(null);
	const provider = providers?.find(provider => provider.id === site);
	useEffect(() => { title.current?.focus(); }, []);
	useEffect(() => {
		let active = true;
		void fetchProvidersList().then(providers => { if (active) setProviders(providers); })
			.catch(() => { if (active) setFailure(true); });
		return () => { active = false; };
	}, [attempt]);
	return <section className="ml-card min-w-0 space-y-3" aria-labelledby="group-mapping-title">
		<div className="ml-card-heading">
			<h2 id="group-mapping-title" ref={title} tabIndex={-1} className="break-words">{t('completeModelMapping', { model: modelName })}</h2>
			<button type="button" disabled={busy} onClick={close}>{t('returnToGroup')}</button>
		</div>
		{failure ? <div role="alert" className="ml-error">{common('requestFailed')} <button type="button" onClick={() => {
			setFailure(false); setAttempt(value => value + 1);
		}}>{common('reload')}</button></div> : !providers ? <p role="status">{common('loading')}</p>
			: providers.length ? <label className="block min-w-0">{t('mappingSupplier')}
				<select className="block w-full min-w-0 rounded border bg-white p-2" value={provider?.id ?? ''} disabled={busy} onChange={event => setSite(event.target.value)}>
					<option value="">{t('choose')}</option>
					{providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
				</select>
			</label> : <p role="status">{t('noMappingSuppliers')}</p>}
		{provider && <SupplierResources key={provider.id} siteId={provider.id} endpoints={provider.endpoints}
			initialModel={context.model} initialResource={provider.id === context.site ? context.resource : undefined}
			visible mapping canWrite setBusy={value => { setBusy(value); onBusy(value); }} />}
	</section>;
}
