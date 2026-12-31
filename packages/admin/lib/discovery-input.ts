// QuantumNous/new-api v1.0.0-rc.53 docs/authentication.md, PAT contract.
export function isNewApiPat(value: unknown): value is string {
	return typeof value === 'string' && /^nap_[A-Za-z0-9]{43}$/.test(value);
}

export function normalizeManagementUrl(input: unknown) {
	if (typeof input !== 'string' || input.length > 2048 || /[?#\\\s]/.test(input) || !/^https?:\/\//i.test(input)) return '';
	let url: URL;
	try { url = new URL(input); } catch { return ''; }
	const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
	if (url.username || url.password || (url.protocol !== 'https:' && !local)) return '';
	return url.href.replace(/\/+$/, '');
}
