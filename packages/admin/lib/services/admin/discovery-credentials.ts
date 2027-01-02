import { DiscoveryError } from './discovery-client';

const encoder = new TextEncoder();
const prefix = 'moonlight:v1:';

async function encryptionKey(account: string) {
	const secret = process.env.MOONLIGHT_DISCOVERY_SECRET || process.env.ADMIN_PASSWORD;
	if (!secret) throw new DiscoveryError('credentials', 'storage');
	const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'PBKDF2', false, ['deriveKey']);
	return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600000,
		salt: encoder.encode(prefix + account) }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

type Credentials = { token: string; refresh: string | null; expiresAt?: number; candidateBase?: string; candidateSubject?: string; compatibilityUserId?: string };

export async function sealCredentials(account: string, base: string, token: string, refresh: string | null, options?: Pick<Credentials, 'expiresAt' | 'candidateBase' | 'candidateSubject' | 'compatibilityUserId'>) {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const payload = encoder.encode(JSON.stringify({ token, refresh, ...options }));
	const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(base) },
		await encryptionKey(account), payload);
	return prefix + btoa(String.fromCharCode(...iv, ...new Uint8Array(ciphertext)));
}

export async function openCredentials(account: string, base: string, saved: string): Promise<Credentials> {
	if (!saved.startsWith(prefix)) return { token: saved, refresh: null };
	try {
		const bytes = Uint8Array.from(atob(saved.slice(prefix.length)), char => char.charCodeAt(0));
		const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: encoder.encode(base) },
			await encryptionKey(account), bytes.slice(12));
		return JSON.parse(new TextDecoder().decode(data)) as Credentials;
	} catch { throw new DiscoveryError('credentials', 'access'); }
}
