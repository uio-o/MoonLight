import { readApiJson } from '@/lib/api-json';
import { RequestError } from '@/lib/moonlight-api';

type Translate = (key: string) => string;

export function supplierMutationError(status: number, code: string | undefined, t: Translate, fallback: string) {
	if (status === 400 || status === 422) return t('invalidInput');
	if (status === 403) return t('accessDenied');
	if (status === 404) return t('itemMissing');
	if (status !== 409) return fallback;
	switch (code) {
		case 'SUPPLIER_DUPLICATE_CREDENTIAL': return t('duplicateCredential');
		case 'SUPPLIER_VERSION_CONFLICT': return t('versionConflict');
		case 'SUPPLIER_LEGACY_ASSIGNMENT_CONFLICT': return t('legacyAssignmentConflict');
		case 'PROVIDER_ENDPOINT_RESOURCE_IN_USE': return t('providerEndpointInUse');
		case 'PROVIDER_WALLET_HISTORY_RETAINED': return t('providerWalletHistoryRetained');
		case 'PROVIDER_ROUTE_IN_USE': return t('providerRouteInUse');
		default: return t('conflict');
	}
}

export async function loadSupplierData<T>(url: string, signal?: AbortSignal): Promise<T> {
	const response = await fetch(url, { cache: 'no-store', signal });
	const result = await readApiJson<T>(response);
	if (!response.ok || !result.success || !result.data) {
		throw new RequestError('', response.status, result.code);
	}
	return result.data;
}

export function supplierRequestError(error: unknown, t: Translate, fallback: string) {
	return error instanceof RequestError ? supplierMutationError(error.status, error.code, t, fallback) : fallback;
}
