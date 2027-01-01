'use client';

import { useTranslations } from 'next-intl';
import { RelatedRoutesPanel } from '@/components/related-routes-panel';
import type { ProviderRoutesState } from '../use-provider-routes';

export function ProviderRelatedRoutes({ state, disabled, canReadRoutes }: {
	state: ProviderRoutesState;
	disabled: boolean;
	canReadRoutes: boolean;
}) {
	const t = useTranslations('providers.modal.relatedRoutes');
	const supplier = useTranslations('providers.supplier');
	const common = useTranslations('common');
	const card = useTranslations('providers.card');
	if (state.error) return <p role="alert" className="text-sm text-red-700">
		{state.error} <button type="button" className="underline" onClick={state.reload}>{t('retry')}</button>
	</p>;
	if (!state.ready) return <p role="status" className="text-sm text-gray-500">{common('loading')}</p>;

	const usage = state.provider?.usage;
	const resources = Map.groupBy(usage?.references ?? [], row => row.resource_id);
	const groupCount = canReadRoutes ? usage?.group_count : null;
	return <div className="space-y-4 text-sm [overflow-wrap:anywhere]">
		{usage && <section className="space-y-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h3 className="font-medium">{card('resources', { count: usage.resource_count })}
					{usage.endpoint_ref_count > 0 && ' · ' + card('endpointRefs', { count: usage.endpoint_ref_count })}
					{usage.inherited_key_count > 0 && ' · ' + card('inheritedKeys', { count: usage.inherited_key_count })}
					{groupCount != null && ' · ' + supplier('mappingReferences', { count: groupCount })}
				</h3>
				<button type="button" onClick={state.reload} disabled={state.isDeleting} className="text-xs underline">{t('refresh')}</button>
			</div>
			{groupCount == null && <p>{supplier('referencesUnavailable')}</p>}
			{usage.endpoint_ref_count > 0 && <p className="text-amber-800">{supplier('providerEndpointInUse')}</p>}
			{usage.has_wallet && <p className="text-amber-800">{supplier('providerWalletHistoryRetained')}</p>}
			{Array.from(resources, ([id, rows]) => {
				const resource = rows[0];
				return <div key={id} className="space-y-1 rounded-lg border border-gray-200 px-3 py-2">
					<p>{resource.site} · {resource.account} · <strong>{resource.resource}</strong>
						<span className="ml-2 text-xs text-gray-600">{t(resource.explicit_endpoint ? 'endpoint' : resource.endpoint ? 'siteEndpoint' : 'otherEndpoint')}</span>
						{resource.inherited && <span className="ml-2 text-xs text-gray-600">{supplier('inherited')}</span>}
					</p>
					{groupCount != null && rows.map(row => row.group_id ? (
						<a key={JSON.stringify([row.group_id, row.model_id])} target="_blank" rel="noopener noreferrer"
							className="block w-fit text-xs leading-5 text-blue-700 underline underline-offset-2"
							href={'/gateway/group-routes?' + new URLSearchParams({ source: 'provider', group_id: row.group_id,
								...(row.model_id && { model_id: row.model_id, resource_id: id }) })}>
							{row.group_name} → {row.model ?? t('dynamic')}
							{!row.group_enabled && ' · ' + t('groupDisabled')}
							{!row.target_enabled && ' · ' + t('targetDisabled')}
						</a>
					) : <p key={id} className="text-xs text-gray-500">{supplier('noRouteReferences')}</p>)}
				</div>;
			})}
		</section>}
		{canReadRoutes && (state.routes.length > 0 || !usage) && <section className="space-y-2">
			<h3 className="font-medium">{t('legacy')}</h3>
			<RelatedRoutesPanel state={state} disabled={disabled} />
		</section>}
	</div>;
}
