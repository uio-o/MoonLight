'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { deferQuery } from '@/lib/defer-query';
import { useFeedback } from '@/components/feedback';
import type { GatewayProvider } from '@/lib/types';
import { loadSupplierData } from './components/supplier-mutation-error';
import type { RouteListRow } from '../routes/types';
import { deleteProviderRoutes, fetchProviderRoutes } from './provider-api';

export function useProviderRoutes(
	providerId: string | null,
	canReadRoutes: boolean,
	onChanged: () => Promise<void>
) {
	const t = useTranslations('providers.modal.relatedRoutes');
	const tCommon = useTranslations('common');
	const { confirm, notify } = useFeedback();
	const [data, setData] = useState<{
		provider: GatewayProvider;
		canReadRoutes: boolean;
		routes: RouteListRow[];
	} | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState('');
	const [revision, setRevision] = useState(0);
	const [isDeleting, setIsDeleting] = useState(false);
	const deletingRef = useRef(false);
	const reload = useCallback(() => setRevision((value) => value + 1), []);

	useEffect(() => {
		const controller = new AbortController();
		const cancelReset = deferQuery(() => {
			setData(null);
			setError('');
			setLoading(Boolean(providerId));
		});
		if (!providerId) return cancelReset;
		void Promise.all([
			loadSupplierData<GatewayProvider>('/api/admin/providers/' + encodeURIComponent(providerId), controller.signal),
			canReadRoutes ? fetchProviderRoutes(providerId, controller.signal) : [],
		])
			.then(([provider, routes]) => {
				if (provider.id !== providerId) throw new Error(t('loadFailed'));
				if (!controller.signal.aborted) setData({ provider, canReadRoutes, routes });
			})
			.catch(() => {
				if (!controller.signal.aborted) setError(t('loadFailed'));
			})
			.finally(() => {
				if (!controller.signal.aborted) setLoading(false);
			});
		return () => {
			cancelReset();
			controller.abort();
		};
	}, [providerId, canReadRoutes, revision, t]);

	const current = data?.provider.id === providerId && data.canReadRoutes === canReadRoutes ? data : null;
	const routes = current?.routes ?? [];
	const ready = Boolean(current && !loading && !error);

	const remove = async (ids: string[]) => {
		if (deletingRef.current || !ready || !providerId) return;
		const requested = routes.filter((route) => ids.includes(route.id));
		if (!requested.length) return;
		deletingRef.current = true;
		setIsDeleting(true);
		try {
			const ok = await confirm({
				title: t('deleteTitle', { count: requested.length }),
				message: t('confirmDelete', { count: requested.length }),
				confirmLabel: tCommon('delete'),
				danger: true,
			});
			if (!ok) return;
			const result = await deleteProviderRoutes(providerId, requested, ids);
			const deleted = new Set(result.deletedIds);
			const failures = result.failures.map(
				({ route, message }) =>
					`${route.model_name || route.model_id}: ${
						message || tCommon('failed')
					}`
			);
			setData((current) =>
				current?.provider.id === providerId
					? {
							...current,
							routes: current.routes.filter((route) => !deleted.has(route.id)),
					  }
					: current
			);
			if (deleted.size)
				notify('success', t('deleted', { count: deleted.size }));
			if (failures.length)
				notify(
					'error',
					t('deleteFailed', { count: failures.length }),
					failures.join('\n')
				);
			await onChanged();
			reload();
		} finally {
			deletingRef.current = false;
			setIsDeleting(false);
		}
	};

	return {
		provider: current?.provider,
		routes,
		loading: Boolean(providerId) && (loading || (!current && !error)),
		error,
		ready,
		isDeleting,
		reload,
		remove,
	};
}

export type ProviderRoutesState = ReturnType<typeof useProviderRoutes>;
