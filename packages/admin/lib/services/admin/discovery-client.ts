import { normalizeManagementUrl } from '@/lib/discovery-input';
import { badRequest } from './errors';

export type DiscoveryItem = {
	kind: 'key' | 'model' | 'group';
	external_id: string;
	scope: string;
	group_key: string | null;
	metadata: Record<string, unknown> & { modelScopes?: string[] };
};
export type DiscoverySnapshot = {
	subject: string;
	summary: Record<string, unknown>;
	items: DiscoveryItem[];
};
export type DiscoveryRead = (path: string, scope: string) => Promise<unknown>;
export type FailureCode = 'invalid' | 'groupModelsUnsupported' | 'forbidden' | 'access' | 'identity' | 'revoked' | 'timeout' | 'network' | 'limit' | 'drift' | 'storage' | 'unsupported'
	| 'captcha' | 'invalidCode' | 'loginFailed' | 'refreshExpired' | 'throttled' | 'subForbidden' | 'inactive' | 'fetchFailed' | 'redirect';
export class DiscoveryError extends Error {
	constructor(readonly scope: string, readonly code: FailureCode = 'invalid') {
		super(code);
	}
}

export function managementUrl(input: unknown) {
	const base = normalizeManagementUrl(input);
	if (!base) throw badRequest('Invalid management URL');
	return base;
}

export function record(value: unknown, scope: string): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DiscoveryError(scope);
	return value as Record<string, unknown>;
}

export function label(value: unknown, scope: string, empty = false) {
	if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > 512 || value.includes('\0')) {
		throw new DiscoveryError(scope);
	}
	return value;
}

export function numeric(value: unknown, scope: string, integer = false) {
	if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isSafeInteger(value))) {
		throw new DiscoveryError(scope);
	}
	return value;
}

export function identifier(value: unknown, scope: string) {
	const id = numeric(value, scope, true);
	if (id < 1) throw new DiscoveryError(scope);
	return String(id);
}

export async function readKeyPages(read: DiscoveryRead, adapter: 'new_api' | 'sub2api',
	project: (raw: unknown, scope: string) => DiscoveryItem) {
	const items: DiscoveryItem[] = [];
	const seen = new Set<string>();
	let total: number | undefined;
	let pageSize: number | undefined;
	const prefix = adapter === 'new_api' ? '/api/token/?p=' : '/keys?page=';
	for (let page = 1; ; page++) {
		const scope = 'keys.page.' + page;
		const data = record(await read(prefix + page + '&page_size=100', scope), scope);
		const count = numeric(data.total, scope + '.total', true);
		if (count > 10000) throw new DiscoveryError(scope, 'limit');
		total ??= count;
		const actualPageSize = data.page_size;
		if (typeof actualPageSize !== 'number' || !Number.isSafeInteger(actualPageSize) || actualPageSize < 1 || actualPageSize > 100) {
			throw new DiscoveryError(scope, 'drift');
		}
		pageSize ??= actualPageSize;
		if (data.page !== page || actualPageSize !== pageSize || count !== total || data.total_is_lower_bound ||
			(adapter === 'sub2api' && data.pages !== Math.max(1, Math.ceil(total / pageSize))) ||
			!Array.isArray(data.items) || data.items.length !== Math.min(pageSize, total - items.length)) {
			throw new DiscoveryError(scope, 'drift');
		}
		for (const [index, raw] of data.items.entries()) {
			const item = project(raw, scope + '[' + index + ']');
			if (seen.has(item.external_id) || (adapter === 'new_api' && items.length &&
				Number(item.external_id) >= Number(items[items.length - 1].external_id))) throw new DiscoveryError(scope, 'drift');
			seen.add(item.external_id);
			items.push(item);
		}
		if (items.length === total) return items;
	}
}

// Translate only known reasons. Upstream messages can contain submitted credentials.
export function sub2AuthError(scope: string, status: number, reason: unknown) {
	if (typeof reason === 'string' && /CAPTCHA|TURNSTILE/.test(reason)) return new DiscoveryError(scope, 'captcha');
	if (status === 429) return new DiscoveryError(scope, 'throttled');
	if (status === 404 || status === 405) return new DiscoveryError(scope, 'unsupported');
	if (status >= 500) return new DiscoveryError(scope, 'network');
	if (reason === 'USER_NOT_ACTIVE') return new DiscoveryError(scope, 'inactive');
	if (status === 403) return new DiscoveryError(scope, 'subForbidden');
	if (scope === 'login2fa') return new DiscoveryError(scope, 'invalidCode');
	if (scope === 'login') return new DiscoveryError(scope, 'loginFailed');
	if (reason === 'REFRESH_TOKEN_EXPIRED' || reason === 'REFRESH_TOKEN_REUSED' || reason === 'REFRESH_TOKEN_INVALID') {
		return new DiscoveryError(scope, 'refreshExpired');
	}
	return new DiscoveryError(scope, 'access');
}

// Only fixed adapter paths are appended. Limit decompressed bytes, including chunked responses.
export function discoveryClient(base: string, token = '', newApi?: { userId?: string }, headers?: Record<string, string>) {
	const deadline = AbortSignal.timeout(45000);
	let remaining = 24 * 1024 * 1024;
	return async (path: string, scope: string, payload?: Record<string, string>) => {
		for (let attempt = 0; ; attempt++) {
			const signal = AbortSignal.any([deadline, AbortSignal.timeout(4000)]);
			try {
				const response = await fetch(base + path, {
					method: payload ? 'POST' : 'GET', redirect: 'manual', cache: 'no-store', signal,
					body: payload ? JSON.stringify(payload) : undefined,
					headers: {
						Accept: 'application/json',
						...(payload && { 'Content-Type': 'application/json' }),
						...(token && { Authorization: 'Bearer ' + token }),
						...(newApi?.userId && { 'New-Api-User': newApi.userId }),
						...headers,
					},
				});
				if (response.status >= 300 && response.status < 400) {
					await response.body?.cancel();
					throw new DiscoveryError(scope, 'redirect');
				}
				if ((!response.ok && !payload) || !response.body) {
					if (payload) throw response.ok ? new DiscoveryError(scope) : sub2AuthError(scope, response.status, null);
					await response.body?.cancel();
					if (!newApi && response.status === 403 && base.endsWith('/api/v1')) throw new DiscoveryError(scope, 'subForbidden');
					if (newApi && response.status === 403) throw new DiscoveryError(scope, 'forbidden');
					if ([401, 403].includes(response.status)) throw new DiscoveryError(scope, 'access');
					if ([404, 405].includes(response.status)) throw new DiscoveryError(scope, 'unsupported');
					if (response.status === 429 && attempt) throw new DiscoveryError(scope, 'throttled');
					if (response.status >= 500 || response.status === 429) throw new DiscoveryError(scope, 'network');
					throw new DiscoveryError(scope, response.ok ? 'invalid' : 'fetchFailed');
				}
				const reader = response.body.getReader();
				const decoder = new TextDecoder('utf-8', { fatal: true });
				let body = '';
				let size = 0;
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					size += value.length;
					remaining -= value.length;
					if (size > 2 * 1024 * 1024 || remaining < 0) {
						await reader.cancel();
						throw new DiscoveryError(scope, 'limit');
					}
					body += decoder.decode(value, { stream: true });
				}
				let result;
				try {
					result = record(JSON.parse(body + decoder.decode()), scope);
				} catch {
					if (!response.ok) throw sub2AuthError(scope, response.status, null);
					throw new DiscoveryError(scope);
				}
				if (!response.ok) throw sub2AuthError(scope, response.status, result.reason ?? result.error ?? result.message);
				return result;
			} catch (error) {
				const failure = error instanceof DiscoveryError ? error : new DiscoveryError(scope, signal.aborted ? 'timeout' : 'network');
				if (payload || attempt || deadline.aborted || !['network', 'timeout'].includes(failure.code)) throw failure;
				await new Promise(resolve => setTimeout(resolve, 150));
			}
		}
	};
}
