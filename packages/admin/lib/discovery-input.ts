// QuantumNous/new-api v1.0.0-rc.53 docs/authentication.md, PAT contract.
export function isNewApiPat(value: unknown): value is string {
	return typeof value === 'string' && /^nap_[A-Za-z0-9]{43}$/.test(value);
}

// v0.11.8 GenerateRandomKey encodes 21–24 random bytes using standard base64.
export function isLegacyNewApiToken(value: unknown): value is string {
	return typeof value === 'string' && /^(?:[A-Za-z0-9+/]{28}|[A-Za-z0-9+/]{30}(?:==|[A-Za-z0-9+/]=|[A-Za-z0-9+/]{2}))$/.test(value);
}

export function isUpstreamUserId(value: unknown): value is string {
	return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}

export function normalizeUpstreamUrl(input: unknown, stripManagementSuffix = false) {
	if (typeof input !== 'string' || input.length > 2048 || /[?#\\\s]/.test(input) || !/^https?:\/\//i.test(input)) return '';
	let url: URL;
	try { url = new URL(input); } catch { return ''; }
	const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
	if (url.username || url.password || (url.protocol !== 'https:' && !local)) return '';
	const pathname = url.pathname.replace(/\/+$/, '');
	return url.origin + (stripManagementSuffix ? pathname.replace(/\/(?:api\/v1|v1)$/i, '') : pathname);
}

export function normalizeManagementUrl(input: unknown) {
	return normalizeUpstreamUrl(input, true);
}
