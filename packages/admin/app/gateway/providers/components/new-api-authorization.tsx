'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { readApiJson } from '@/lib/api-json';
import { generateCustomProviderId } from '@/lib/custom-provider-icon';
import { isNewApiPat, normalizeManagementUrl } from '@/lib/discovery-input';
import { supplierMutationError } from './supplier-mutation-error';

type State = {
	version: string;
	configured: boolean;
	base_url: string | null;
	management_base: string | null;
	site_base: string | null;
	subject: string | null;
	running: boolean;
	failure: { code: string; scope: string } | null;
};

type Verified = { subject: string; username: string | null };
const button = 'min-h-11 rounded-md border border-gray-200 bg-white px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50';
const input = 'mt-1 block min-h-11 w-full min-w-0 rounded-md border bg-white px-3 py-2 text-sm';

export function useSiteVersion(url: string, address: string) {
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

export function NewApiAuthorization({ url, accountName, inherited, state, onKeyMode, reload, sync }: {
	url: string;
	accountName: string;
	inherited: string;
	state: State;
	onKeyMode: () => void;
	reload: () => Promise<unknown>;
	sync: (fields: Record<string, unknown>) => Promise<unknown>;
}) {
	const t = useTranslations('providers.discovery');
	const common = useTranslations('common');
	const supplier = useTranslations('providers.supplier');
	const initialBase = state.management_base ?? state.base_url ?? inherited;
	const [open, setOpen] = useState(false);
	const [address, setAddress] = useState(initialBase);
	const [token, setToken] = useState('');
	const [userId, setUserId] = useState('');
	const [verificationResult, setVerified] = useState<Verified & { accountVersion: string }>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [advanced, setAdvanced] = useState(false);
	const verification = useRef<AbortController | null>(null);
	const credential = useRef<HTMLInputElement>(null);
	useEffect(() => () => verification.current?.abort(), []);
	const base = normalizeManagementUrl(address);
	const version = useSiteVersion(url, open ? base : '');
	const replaceBase = Boolean(state.base_url && state.base_url !== base);
	const path = (suffix: string) => base + suffix;
	const patValid = isNewApiPat(token.trim());
	const idValid = !userId.trim() || (/^[1-9]\d{0,15}$/.test(userId.trim()) && Number.isSafeInteger(Number(userId)));
	const verified = verificationResult?.accountVersion === state.version ? verificationResult : undefined;
	const identityLabel = verified ? `${verified.username ?? t('unnamed')} · #${verified.subject}` : '';

	function invalidate() {
		verification.current?.abort();
		setBusy(false);
		setVerified(undefined);
		setError('');
	}
	function clear() {
		invalidate();
		setToken('');
		setUserId('');
	}

	async function verify() {
		if (busy || !patValid || !idValid || !base) return;
		const controller = new AbortController();
		verification.current = controller;
		setBusy(true);
		setError('');
		setVerified(undefined);
		try {
			const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', signal: controller.signal,
				body: JSON.stringify({ verify: true, request_id: generateCustomProviderId(), version: state.version,
					base_url: base, replace_base: replaceBase, management_token: token.trim(), user_id: userId.trim() || undefined }) });
			const result = await readApiJson<Verified & { failure?: { code: string; scope: string } }>(response);
			if (controller.signal.aborted) return;
			if (response.status === 409 && result.code === 'SUPPLIER_VERSION_CONFLICT') {
				await reload();
				if (!controller.signal.aborted) setError(t('verifyConflict'));
				return;
			}
			if (!response.ok || !result.success || !result.data || result.data.failure) {
				const failure = result.data?.failure;
				setError(failure ? t(failure.code) : supplierMutationError(response.status, result.code, supplier, common('requestFailed')));
				if (failure?.code === 'identity') setError(t('identity') + ' ' + t('switchAccount'));
				return;
			}
			setVerified({ ...result.data, accountVersion: state.version });
		} catch {
			if (!controller.signal.aborted) setError(common('requestFailed'));
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}

	function confirmAndSync() {
		if (!verified || busy || !patValid || !base) return;
		const userIdForSync = verified.subject;
		setVerified(undefined);
		setToken('');
		setUserId('');
		void sync({ base_url: base, replace_base: replaceBase, management_token: token.trim(), user_id: userIdForSync, compat_user_id: userId.trim() || undefined });
	}

	function keyMode() {
		clear();
		setOpen(false);
		onKeyMode();
	}

	return <div className="space-y-2">
	{state.configured && <div className="flex flex-wrap gap-2">
		<button type="button" className={button} disabled={busy || state.running || state.failure?.code === 'access'} onClick={() => { clear(); void sync({}); }}>{t('sync')}</button>
		<button type="button" className={button} onClick={() => {
			clear();
			setOpen(true);
			requestAnimationFrame(() => credential.current?.focus());
		}}>{t('reauthorize')}</button>
	</div>}
	<details open={open} onToggle={event => {
		setOpen(event.currentTarget.open);
		if (!event.currentTarget.open) clear();
	}} className="space-y-3 rounded-lg border border-gray-200 bg-white p-3">
		<summary className="cursor-pointer font-medium">{t('optional')} · {state.subject ? `#${state.subject}` : supplier('keyMode')}</summary>
		<p className="text-slate-600">{t('manualOnly')}</p>
		<button type="button" className={button} onClick={keyMode}>{t('continueKey')}</button>
		{error && <p role="alert" className="text-red-700">{error}</p>}
		<div className="grid min-w-0 gap-3 sm:grid-cols-2">
			<div className="min-w-0 space-y-2">
				<h5 className="font-medium">{t('steps')}</h5>
				{base ? <><a className="block break-all underline underline-offset-2" href={path('/sign-in')} target="_blank" rel="noopener noreferrer">{t('loginSite', { site: base })}</a>
					<a className="block underline underline-offset-2" href={path('/profile')} target="_blank" rel="noopener noreferrer">{t('profileSite')}</a>
					<a className="block underline underline-offset-2" href={path('/security')} target="_blank" rel="noopener noreferrer">{t('securitySite')}</a></> : <p>{t('addressRequired')}</p>}
				<p className="text-slate-600">{t('scopeGuide')}</p>
				<p className="text-slate-600">{t('hint')}</p>
			</div>
			<div className="min-w-0 space-y-3">
				<label className="block">{t('token')}
					<input ref={credential} type="password" autoComplete="new-password" className={input} value={token} aria-invalid={Boolean(token) && !patValid}
						onChange={event => { setToken(event.target.value); invalidate(); }} />
				</label>
				{base && <p className="break-all text-xs text-slate-600">{t(replaceBase || (state.management_base && state.management_base !== inherited) ? 'overrideBase' : 'defaultBase')} · {base}</p>}
				<button type="button" className={button} onClick={() => setAdvanced(!advanced)} aria-expanded={advanced || !base}>{supplier('advanced')}</button>
				{(advanced || !base) && <div className="space-y-2">
					<label className="block">{t('address')}
						<input type="url" className={input} value={address} onChange={event => { setAddress(event.target.value); clear(); }} />
					</label>
					{(state.site_base || inherited) && address !== (state.site_base || inherited) && <button type="button" className={button} onClick={() => { setAddress(state.site_base || inherited); clear(); }}>{t('defaultBase')}</button>}
					<label className="block">{t('userId')}
					<input inputMode="numeric" pattern="[1-9][0-9]{0,15}" className={input} value={userId} aria-invalid={Boolean(userId) && !idValid}
						placeholder={t('userIdOptional')} onChange={event => { setUserId(event.target.value); invalidate(); }} />
					</label>
				</div>}
				<div className="flex flex-wrap gap-2">
					<button type="button" className="admin-primary min-h-11 rounded-md px-3 py-2 text-sm text-white disabled:opacity-50"
						disabled={busy || state.running || !patValid || !idValid || !base} onClick={() => void verify()}>{busy ? common('loading') : t('verify')}</button>
					{verified && <button type="button" className="admin-primary min-h-11 rounded-md px-3 py-2 text-sm text-white" onClick={confirmAndSync}>{t('confirmSync')}</button>}
				</div>
				{verified && <p role="status">{t('confirmIdentity', { identity: identityLabel, account: accountName })}</p>}
				<p className="text-xs text-slate-600">{version ?? common('unknown')} · {t('patOnly')} · {t('protected')}</p>
			</div>
		</div>
	</details>
	</div>;
}
