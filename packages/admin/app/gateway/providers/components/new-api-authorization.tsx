'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { readApiJson } from '@/lib/api-json';
import { generateCustomProviderId } from '@/lib/custom-provider-icon';
import { isLegacyNewApiToken, isNewApiPat, isUpstreamUserId, normalizeManagementUrl } from '@/lib/discovery-input';
import { supplierMutationError } from './supplier-mutation-error';
import { failureStage, ManagementAddress, useManagementAddress, type AuthorizationState } from './management-address';

type Verified = { subject: string; username: string | null };
const button = 'min-h-11 rounded-md border border-gray-200 bg-white px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50';
const input = 'mt-1 block min-h-11 w-full min-w-0 rounded-md border bg-white px-3 py-2 text-sm';

export function NewApiAuthorization({ url, feedback, accountName, inherited, state, onKeyMode, reload, sync }: {
	url: string;
	feedback: React.ReactNode;
	accountName: string;
	inherited: string;
	state: AuthorizationState;
	onKeyMode: () => void;
	reload: () => Promise<unknown>;
	sync: (fields: Record<string, unknown>) => Promise<unknown>;
}) {
	const t = useTranslations('providers.discovery');
	const common = useTranslations('common');
	const supplier = useTranslations('providers.supplier');
	const [open, setOpen] = useState(false);
	const [address, setAddress] = useManagementAddress(state, inherited, clear);
	const [token, setToken] = useState('');
	const [userId, setUserId] = useState('');
	const [verificationResult, setVerified] = useState<Verified & { accountVersion: string }>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [submitted, setSubmitted] = useState(false);
	const verification = useRef<AbortController | null>(null);
	const credential = useRef<HTMLInputElement>(null);
	useEffect(() => () => verification.current?.abort(), []);
	const base = normalizeManagementUrl(address.trim());
	const replaceBase = Boolean(state.base_url && state.base_url !== base);
	const path = (suffix: string) => base + suffix;
	const legacy = isLegacyNewApiToken(token.trim());
	const patValid = legacy || isNewApiPat(token.trim());
	const idValid = (!legacy && !userId.trim()) || isUpstreamUserId(userId.trim());
	const blocked = busy || state.running || !base || !patValid || !idValid;
	const verified = verificationResult?.accountVersion === state.version ? verificationResult : undefined;
	const identityLabel = verified ? `${verified.username ?? t('unnamed')} · #${verified.subject}` : '';

	function invalidate() {
		verification.current?.abort();
		setBusy(false);
		setVerified(undefined);
		setError('');
		setSubmitted(false);
	}
	function clear() {
		invalidate();
		setToken('');
		setUserId('');
	}

	async function verify() {
		if (blocked) return;
		const controller = new AbortController();
		verification.current = controller;
		setBusy(true);
		setError('');
		setVerified(undefined);
		setSubmitted(true);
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
				if (!failure) setError(supplierMutationError(response.status, result.code, supplier, common('requestFailed')));
				else {
					const hint = failure.code === 'identity' ? t('switchAccount') : t('retryVerification');
					setError([t(failureStage(failure.code)), failure.scope, t(failure.code), hint].join(' · '));
				}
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
		if (!verified || blocked) return;
		const userIdForSync = verified.subject;
		setVerified(undefined);
		setToken('');
		void sync({ base_url: base, replace_base: replaceBase, management_token: token.trim(), user_id: userIdForSync, compat_user_id: userId.trim() || undefined });
	}

	function keyMode() {
		clear();
		setOpen(false);
		onKeyMode();
	}

	return <div className="space-y-2">
	{state.configured && <div className="flex flex-wrap gap-2">
		<button type="button" className={button} disabled={busy || state.running} onClick={() => { invalidate(); setToken(''); setSubmitted(true); void sync({}); }}>{t('sync')}</button>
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
		<div className="grid min-w-0 gap-3 sm:grid-cols-2">
			<div className="min-w-0 space-y-2">
				<h5 className="font-medium">{t('steps')}</h5>
				{base && <><a className="block break-all underline underline-offset-2" href={path('/sign-in')} target="_blank" rel="noopener noreferrer">{t('loginSite', { site: base })}</a>
					<a className="block underline underline-offset-2" href={path('/profile')} target="_blank" rel="noopener noreferrer">{t('profileSite')}</a>
					<a className="block underline underline-offset-2" href={path('/security')} target="_blank" rel="noopener noreferrer">{t('securitySite')}</a></>}
				{!legacy && <p className="text-slate-600">{t('scopeGuide')}</p>}
				<p className="text-slate-600">{t('hint')}</p>
			</div>
			<div className="min-w-0 space-y-3">
				<ManagementAddress url={url} open={open} state={state} inherited={inherited} address={address}
					onChange={value => { setAddress(value); clear(); }} />
				<label className="block">{t('token')}
					<input ref={credential} type="password" autoComplete="new-password" className={input} value={token} aria-required="true" aria-invalid={!submitted && !patValid}
						onChange={event => { setToken(event.target.value); invalidate(); }} />
				</label>
				{!submitted && !patValid && (token.trim() || !feedback) && <p aria-live="polite" className="text-amber-800">{t(token.trim() ? 'invalidPat' : 'patRequired')}</p>}
				<label className="block">{t('userId')}
					<input inputMode="numeric" className={input} value={userId} aria-invalid={!submitted && !idValid} aria-required={legacy}
						onChange={event => { setUserId(event.target.value); invalidate(); }} />
				</label>
				<p aria-live="polite" className={!idValid && !submitted ? 'text-amber-800' : 'text-slate-600'}>
					{t(!submitted && !idValid ? 'idRequired' : legacy ? 'legacyId' : 'userIdOptional')}
				</p>
				<div className="flex flex-wrap gap-2">
					<button type="button" className="admin-primary min-h-11 rounded-md px-3 py-2 text-sm text-white disabled:opacity-50"
						disabled={blocked} onClick={() => void verify()}>{busy ? common('loading') : t('verify')}</button>
					{verified && <button disabled={blocked} type="button" className="admin-primary min-h-11 rounded-md px-3 py-2 text-sm text-white" onClick={confirmAndSync}>{t('confirmSync')}</button>}
				</div>
				{open && !error && !verified && feedback}
				{error && <p role="alert" className="text-red-700">{error}</p>}
				{verified && <p role="status">{t('confirmIdentity', { identity: identityLabel, account: accountName })}</p>}
				<p className="text-xs text-slate-600">{t('patOnly')} · {t('protected')}</p>
			</div>
		</div>
	</details>
	{!open && feedback}
	</div>;
}
