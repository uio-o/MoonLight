'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { normalizeManagementUrl } from '@/lib/discovery-input';
import { ManagementAddress, useManagementAddress, type AuthorizationState } from './management-address';

const button = 'min-h-11 rounded-md border border-gray-200 bg-white px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50';
const input = 'mt-1 block min-h-11 w-full rounded-md border bg-white px-3 py-2 text-sm';

export function Sub2ApiAuthorization({ url, feedback, state, inherited, onKeyMode, sync }: {
	url: string;
	feedback: React.ReactNode;
	state: AuthorizationState;
	inherited: string;
	onKeyMode: () => void;
	sync: (fields: Record<string, unknown>) => Promise<string | undefined>;
}) {
	const t = useTranslations('providers.discovery');
	const supplier = useTranslations('providers.supplier');
	const common = useTranslations('common');
	const [address, setAddress] = useManagementAddress(state, inherited, reset);
	const [open, setOpen] = useState(false);
	const [mode, setMode] = useState<'login' | 'refresh'>('login');
	const [email, setEmail] = useState('');
	const [credential, setCredential] = useState('');
	const [code, setCode] = useState('');
	const [challenge, setChallenge] = useState<{ value: string; version: string }>();
	const [submitted, setSubmitted] = useState(false);
	const generation = useRef(0);
	const base = normalizeManagementUrl(address.trim());
	const second = challenge?.version === state.version ? challenge.value : undefined;
	const secret = second ? code : credential;
	const refresh = mode === 'refresh';
	const valid = second ? /^\d{6}$/.test(secret) : refresh ? /^[!-~]{8,8192}$/.test(secret.trim())
		: /^[^\s@]+@[^\s@]+$/.test(email.trim()) && Boolean(secret);
	const blocked = !base || !valid || state.running;

	function reset() {
		generation.current++;
		setChallenge(undefined);
		setEmail('');
		setCredential('');
		setCode('');
		setSubmitted(false);
	}

	async function authorize() {
		if (blocked) return;
		setSubmitted(true);
		const fields = second ? { challenge: second, totp_code: secret } : refresh ? { refresh_token: secret.trim() }
			: { email: email.trim(), password: secret };
		setCredential('');
		setCode('');
		setChallenge(undefined);
		const attempt = ++generation.current;
		const value = await sync({ base_url: base, replace_base: Boolean(state.base_url && state.base_url !== base), ...fields });
		if (attempt === generation.current && value) setChallenge({ value, version: state.version });
	}

	return <div className="space-y-2">
		{state.configured && <div className="flex flex-wrap gap-2">
			<button type="button" className={button} disabled={state.running} onClick={() => { reset(); setSubmitted(true); void sync({}); }}>{t('sync')}</button>
			<button type="button" className={button} onClick={() => { reset(); setOpen(true); }}>{t('reauthorize')}</button>
		</div>}
		<details open={open} className="space-y-3 rounded-lg border border-gray-200 bg-white p-3" onToggle={event => {
			setOpen(event.currentTarget.open);
			if (!event.currentTarget.open) reset();
		}}>
			<summary className="cursor-pointer font-medium">{t('optional')} · {state.subject ? '#' + state.subject : supplier('keyMode')}</summary>
			<ManagementAddress url={url} open={open} state={state} inherited={inherited} address={address}
				onChange={value => { reset(); setAddress(value); }} />
			<p className="text-slate-600">{t('subHint')} {t('protected')}</p>
			<div className="flex flex-wrap gap-2">
				{(['login', 'refresh'] as const).map(option => <button key={option} type="button" className={button + ' aria-pressed:border-slate-700 aria-pressed:bg-slate-100'}
					aria-pressed={option === mode} onClick={() => { if (mode !== option) { reset(); setMode(option); } }}>
					{t(option === 'login' ? 'loginMode' : 'refreshMode')}
				</button>)}
			</div>
			<form noValidate autoComplete="off" className="space-y-2" onSubmit={event => { event.preventDefault(); void authorize(); }}>
				{second && <p role="status">{t('secondFactor')}</p>}
				{!refresh && !second && <label className="block">{t('email')}
					<input className={input} type="email" autoComplete="off" maxLength={320} value={email} onChange={event => { setEmail(event.target.value); setSubmitted(false); }} />
				</label>}
				<label className="block">{t(second ? 'otp' : refresh ? 'refreshToken' : 'loginPassword')}
					<input key={second ? 'otp' : mode} className={input} type="password" inputMode={second ? 'numeric' : undefined}
						autoComplete={second ? 'one-time-code' : 'new-password'} maxLength={second ? 6 : refresh ? 8192 : 4096}
						value={secret} onChange={event => { setSubmitted(false); if (second) setCode(event.target.value); else setCredential(event.target.value); }} />
				</label>
				{!submitted && !valid && (secret || !feedback) && <p aria-live="polite" className="text-amber-800">{t(second ? 'codeRequired' : refresh ? 'refreshRequired' : 'loginRequired')}</p>}
				<div className="flex flex-wrap gap-2">
					<button type="submit" className="admin-primary min-h-11 rounded-md px-3 py-2 text-sm text-white disabled:opacity-50" disabled={blocked}>{t('authorize')}</button>
					{second && <button type="button" className={button} onClick={reset}>{common('cancel')}</button>}
					<button type="button" className={button} onClick={() => { reset(); setOpen(false); onKeyMode(); }}>{t('continueKey')}</button>
				</div>
				{open && !second && feedback}
			</form>
		</details>
		{!open && feedback}
	</div>;
}
