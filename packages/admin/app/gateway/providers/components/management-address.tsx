'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { readApiJson } from '@/lib/api-json';
import { deferQuery } from '@/lib/defer-query';
import { normalizeManagementUrl } from '@/lib/discovery-input';

export function failureStage(code: string) {
	if (['access', 'forbidden', 'identity', 'revoked', 'captcha', 'invalidCode', 'loginFailed', 'refreshExpired', 'subForbidden', 'inactive'].includes(code)) return 'authStage';
	if (code === 'invalid') return 'parseStage';
	if (code === 'storage') return 'saveStage';
	return 'fetchStage';
}

export type AuthorizationState = {
	version: string;
	configured: boolean;
	base_url: string | null;
	management_base: string | null;
	site_base: string | null;
	subject: string | null;
	running: boolean;
	failure: { code: string; scope: string } | null;
};

export function useManagementAddress(state: AuthorizationState, inherited: string, clearCredentials: () => void) {
	const saved = state.management_base ?? state.base_url ?? inherited;
	const [address, setAddress] = useState(saved);
	const [lastSaved, setLastSaved] = useState(saved);
	useEffect(() => {
		if (saved === lastSaved) return;
		return deferQuery(() => {
			setLastSaved(saved);
			// Keep an unsaved override. Adopt the canonical URL once the server has saved it.
			const current = normalizeManagementUrl(address.trim());
			if (current === normalizeManagementUrl(saved)) setAddress(saved);
			else if (address === lastSaved) {
				clearCredentials();
				setAddress(saved);
			}
		});
	}, [address, saved, lastSaved, clearCredentials]);
	return [address, setAddress] as const;
}

function useSiteVersion(url: string, address: string) {
	const [preview, setPreview] = useState<{ url: string; address: string; version: string | null }>();
	useEffect(() => {
		if (!address) return;
		const controller = new AbortController();
		const timer = setTimeout(async () => {
			try {
				const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
					signal: controller.signal, body: JSON.stringify({ preview: true, base_url: address }) });
				const result = await readApiJson<{ version: string | null }>(response);
				if (!controller.signal.aborted) setPreview({ url, address, version: result.data?.version ?? null });
			} catch {
				if (!controller.signal.aborted) setPreview({ url, address, version: null });
			}
		}, 400);
		return () => { clearTimeout(timer); controller.abort(); };
	}, [address, url]);
	return preview?.url === url && preview.address === address ? preview.version : null;
}

export function ManagementAddress({ url, open, state, inherited, address, onChange }: {
	url: string;
	open: boolean;
	state: AuthorizationState;
	inherited: string;
	address: string;
	onChange: (address: string) => void;
}) {
	const t = useTranslations('providers.discovery');
	const base = normalizeManagementUrl(address.trim());
	const version = useSiteVersion(url, open ? base : '');
	const source = base === state.management_base ? 'accountBase' : base === state.site_base ? 'siteBase'
		: base === inherited ? 'defaultBase' : 'overrideBase';
	const reset = state.management_base ?? state.base_url ?? inherited;
	return <div className="min-w-0 space-y-1">
		<label className="block">{t('address')}
			<input type="url" className="mt-1 block min-h-11 w-full rounded-md border px-3 py-2 text-sm" value={address}
				aria-required="true" aria-invalid={!base} autoComplete="off" onChange={event => onChange(event.target.value)} />
		</label>
		{base ? <p className="break-all text-slate-600">{t(source)} · {base} {version}</p>
			: <p aria-live="polite" className="text-amber-800">{t('addressRequired')}</p>}
		<p className="text-slate-600">{t('addressHint')}</p>
		{reset && reset !== base && <button type="button" className="min-h-11 underline" onClick={() => onChange(reset)}>
			{t('resetBase')} · {reset}
		</button>}
	</div>;
}
