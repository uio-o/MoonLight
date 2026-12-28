'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { ModelSyncPricingField } from '@/lib/model-sync-diff';
import { api } from '@/lib/moonlight-api';

type Source = { source: string; source_model_id: string; provider?: string; currency: string; unit: string; updated_at?: string };
type Preview = { revision: string; manual: boolean; fields: ModelSyncPricingField[]; origin: Source };
const input = 'block w-full rounded-md border bg-white p-2';

export function GatewayPrice({ model, writable }: { model: string; writable: boolean }) {
	const t = useTranslations('moonlightBilling');
	const [source, setSource] = useState('manual');
	const [reference, setReference] = useState(model);
	const [provider, setProvider] = useState('');
	const [profile, setProfile] = useState('');
	const [current, setCurrent] = useState<Source | null>();
	const [preview, setPreview] = useState<Preview>();
	const [busy, setBusy] = useState(false);
	const [selected, setSelected] = useState(false);
	const [error, setError] = useState('');
	const [saved, setSaved] = useState(false);
	useEffect(() => {
		let active = true;
		api<{ profile: string | null; price_source: Source | null }>('prices/' + encodeURIComponent(model)).then(data => {
			if (!active) return;
			setProfile(JSON.stringify(JSON.parse(data.profile ?? '{}'), null, 2));
			setCurrent(data.price_source);
		}).catch(e => { if (active) setError(String(e)); });
		return () => { active = false; };
	}, [model]);
	async function submit(apply: boolean) {
		if (busy || (apply && (!selected || !preview))) return;
		setBusy(true);
		setError('');
		setSaved(false);
		setSelected(false);
		setPreview(undefined);
		try {
			const body = { model_id: model, source, source_model_id: reference, provider,
				pricing_profile: source === 'manual' ? JSON.parse(profile) : undefined };
			if (!apply) {
				setPreview(await api<Preview>('prices/preview', 'POST', body));
				return;
			}
			const result = await api<{ price_source: Source; pricing_profile: string }>('prices/apply', 'POST', {
				...body, selected, revision: preview?.revision, replace_manual: preview?.manual,
			});
			setCurrent(result.price_source);
			setProfile(JSON.stringify(JSON.parse(result.pricing_profile), null, 2));
			setSaved(true);
		} catch (e) { setError(String(e)); }
		finally { setBusy(false); }
	}
	function describe(value: Source) {
		return [value.source, value.provider, value.source_model_id, value.currency, value.unit, value.updated_at].filter(Boolean).join(' · ');
	}
	return <details className="mb-4 rounded-lg border p-3 text-xs">
		<summary className="cursor-pointer font-semibold">{t('priceTitle')}</summary>
		<p className="my-2 break-all">{t('current')} · {current ? describe(current) : t('inherited')}</p>
		<fieldset disabled={busy || current === undefined} onChange={() => { setPreview(undefined); setSaved(false); }} className="space-y-2">
			<label>{t('source')}<select className={input} value={source} onChange={e => setSource(e.target.value)}>
				<option value="manual">{t('manual')}</option><option value="octafuse">OctaFuse</option><option value="models.dev">models.dev</option>
			</select></label>
			{source === 'models.dev' && <label>{t('provider')}<input className={input} value={provider} onChange={e => setProvider(e.target.value)} /></label>}
			{source === 'manual' ? <label>{t('manual')}<textarea rows={6} className={input + ' font-mono'} value={profile} onChange={e => setProfile(e.target.value)} /></label>
				: <label>{t('reference')}<input className={input} value={reference} onChange={e => setReference(e.target.value)} /></label>}
			<button type="button" className="rounded border px-3 py-2" onClick={() => submit(false)}>{t('preview')}</button>
		</fieldset>
		{preview && <div className="mt-3 space-y-2">
			<p>{describe(preview.origin)}</p>
			{preview.fields.flatMap(f => f.rows).map(row => <p key={row.path} className="break-all font-mono">{row.path} · {row.current ?? '—'} → {row.official ?? '—'}</p>)}
			{!preview.fields.length && <p>{t('same')}</p>}
			{writable && <><label className="flex items-center gap-2"><input type="checkbox" checked={selected} onChange={e => setSelected(e.target.checked)} />
				{t(preview.manual && source !== 'manual' ? 'replace' : 'select')}</label>
				<button type="button" className="admin-primary rounded px-3 py-2 text-white disabled:opacity-50" disabled={!selected || busy} onClick={() => submit(true)}>{t('apply')}</button></>}
		</div>}
		{saved && <p role="status">{t('saved')}</p>}
		{error && <p role="alert" className="text-red-700">{error}</p>}
	</details>;
}
