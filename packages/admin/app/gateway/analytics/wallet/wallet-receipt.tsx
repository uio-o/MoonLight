'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { AdminDialog } from '@/components/admin-dialog';
import { zonedDatetimeLocalInputToInstant } from '@/lib/business-timezone-client';
import { api, RequestError } from '@/lib/moonlight-api';
import { validWalletAmount, walletConversion, walletCurrencies, walletReceiptPreview, type ReceiptConversion, type WalletQuote } from '@/lib/moonlight-wallet-quote';
import { roundGatewayMoney } from '@octafuse/core/lib/money-precision';

const field = 'block w-full min-w-0 rounded-md border bg-white p-2 text-sm';
const button = 'rounded-md border bg-white px-3 py-2 text-sm disabled:opacity-50';
const amountFields = ['amount', 'credits', 'bonus'] as const;
type AmountField = typeof amountFields[number];
type Draft = Record<AmountField | 'currency' | 'valid_from' | 'valid_until' | 'order_ref' | 'note', string>;
type Original = {
	id: string; kind: string; currency: string; unit: string | null; created_at: string; order_ref: string | null;
	remaining_amount: string; remaining_credits: string; remaining_bonus?: string;
	amount: string; credits: string; bonus: string; conversion: ReceiptConversion | null;
	can_refund: boolean; can_void: boolean;
};
const emptyDraft: Draft = { amount: '', credits: '', bonus: '', currency: '', valid_from: '', valid_until: '', order_ref: '', note: '' };

export function WalletReceipt({ supplier, path, subject, quote, timezone, errorText, onRefresh }: {
	supplier: boolean; path: string; subject: string; quote: WalletQuote; timezone: string;
	errorText: (error: unknown, fallback: 'saveFailed' | 'requestFailed') => string;
	onRefresh: (savedId?: string) => void;
}) {
	const t = useTranslations('moonlightBilling');
	const common = useTranslations('common');
	const locale = useLocale();
	const formId = useId();
	const notification = useRef<HTMLParagraphElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	const [kind, setKind] = useState(supplier ? 'topup' : 'cash_received');
	const [draft, setDraft] = useState(emptyDraft);
	const [manual, setManual] = useState(false);
	const [busy, setBusy] = useState(false);
	const sending = useRef(false);
	const [error, setError] = useState('');
	const [saved, setSaved] = useState('');
	const [retryBody, setRetryBody] = useState<Record<string, unknown>>();
	const reference = useRef<string | null>(null);
	const [originals, setOriginals] = useState<Original[]>();
	const [originalError, setOriginalError] = useState('');
	const [related, setRelated] = useState('');
	const [lookup, setLookup] = useState('');
	const [search, setSearch] = useState({ value: '' });
	const [staleQuote, setStaleQuote] = useState<WalletQuote>();
	const kinds = supplier ? ['opening', 'topup', 'package', 'expense', 'adjust', 'refund', 'void'] : ['cash_received', 'refund', 'void'];
	const linked = kind === 'refund' || kind === 'void';
	const options = originals?.filter(item => kind === 'refund' ? item.can_refund && (
		Number(item.remaining_amount) > 0 || Number(item.remaining_credits) > 0 || Number(item.remaining_bonus) > 0
	) : item.can_void);
	const original = options?.find(item => item.id === related);
	const unit = linked ? original?.unit : quote.unit;
	const currency = linked ? original?.currency ?? '' : (kind === 'adjust' ? quote.unit : draft.currency || quote.unit) || 'USD';
	const fields = amountFields.filter(name => {
		if (kind === 'void') return false;
		if (kind === 'adjust') return name === 'credits';
		if (kind === 'expense') return name === 'amount';
		return !(supplier && ['opening', 'package'].includes(kind) && name === 'bonus');
	});
	const auto = ['topup', 'package', 'cash_received'].includes(kind);
	const hasCost = !linked && kind !== 'adjust' && (kind !== 'opening' || draft.amount !== '');
	const cross = hasCost && currency !== quote.unit;
	const amount = fields.includes('amount') ? Number(draft.amount) : 0;
	const automatic = auto && !manual ? walletConversion(amount, currency, quote, 0, 0) : null;
	const credits = fields.includes('credits') ? (auto && !manual ? automatic?.convertedAmount ?? 0 : Number(draft.credits)) : 0;
	const bonus = fields.includes('bonus') ? Number(draft.bonus) : 0;
	const conversion = hasCost ? walletConversion(amount, currency, quote, credits, bonus) : null;
	const total = roundGatewayMoney(credits + bonus);
	const number = (value: number, minimumFractionDigits = 0) => new Intl.NumberFormat(locale, { maximumFractionDigits: 6, minimumFractionDigits }).format(value);
	const formatTime = (value: string) => new Date(value).toLocaleString(locale, { timeZone: timezone });

	useEffect(() => {
		if (error) notification.current?.focus();
	}, [error]);

	useEffect(() => {
		if (!open || !linked) return;
		let current = true;
		api<Original[]>(path + '?' + new URLSearchParams({ original: search.value })).then(items => {
			if (current) { setOriginals(items); setOriginalError(''); }
		}).catch(e => {
			if (current) { setOriginals(undefined); setOriginalError(errorText(e, 'requestFailed')); }
		});
		return () => { current = false; };
	}, [open, linked, path, search, errorText]);

	function changeKind(value: string) {
		setKind(value);
		setDraft(current => ({ ...emptyDraft, currency: current.currency, note: current.note, order_ref: current.order_ref }));
		setManual(false);
		setRelated('');
		setError('');
	}

	function reset() {
		setDraft(emptyDraft);
		setKind(supplier ? 'topup' : 'cash_received');
		setManual(false);
		setRelated('');
		setLookup('');
		setSearch({ value: '' });
		setError('');
		setStaleQuote(undefined);
		reference.current = null;
	}

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (sending.current) return;
		let body = retryBody;
		if (!body) {
			if (invalidDraft || emptyEntry || invalidAmount) return;
			const starts = zonedDatetimeLocalInputToInstant(draft.valid_from, timezone);
			const ends = zonedDatetimeLocalInputToInstant(draft.valid_until, timezone);
			if (kind === 'package' && (!starts || !ends || starts >= ends)) {
				setError(t('packageDatesInvalid'));
				event.currentTarget.querySelector<HTMLInputElement>('[name="valid_until"]')?.focus();
				return;
			}
			reference.current ??= Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
			body = { kind, currency, external_ref: reference.current };
			for (const name of fields) {
				if (name === 'amount' && kind === 'opening' && draft.amount === '') continue;
				body[name] = { amount, credits, bonus }[name];
			}
			if (auto && !manual) body.credits_mode = 'converted';
			if (linked) body.related_id = related;
			else body.quote = walletReceiptPreview(quote.unit, currency, credits, bonus, auto && !manual ? 'converted' : 'manual', conversion);
			if (draft.note.trim()) body.note = draft.note;
			if (draft.order_ref.trim()) body.order_ref = draft.order_ref;
			if (kind === 'package' && starts && ends) {
				body.valid_from = starts.toISOString();
				body.valid_until = ends.toISOString();
			}
		}
		sending.current = true;
		setBusy(true);
		setError('');
		setRetryBody(body);
		try {
			const result = await api<{ id: string; duplicate: boolean }>(path, 'POST', body);
			setRetryBody(undefined);
			setSaved(t(result.duplicate ? 'duplicate' : 'saved') + ' · ' + result.id);
			reset();
			setOpen(false);
			onRefresh(result.id);
		} catch (e) {
			const rejected = e instanceof RequestError && [400, 401, 403, 404, 409, 413, 422].includes(e.status);
			if (rejected) {
				setRetryBody(undefined);
				if (e.code === 'WALLET_QUOTE_CHANGED') {
					setStaleQuote(quote);
					onRefresh();
				} else if (linked) setSearch({ value: search.value });
			}
			setError(rejected ? errorText(e, 'saveFailed') : t('retrySameReceipt'));
		} finally {
			setBusy(false);
			sending.current = false;
		}
	}

	const blockedQuote = staleQuote !== undefined && quote === staleQuote;
	const refundExceedsOriginal = kind === 'refund' && original && (amount > Number(original.remaining_amount) ||
		credits > Number(original.remaining_credits) || bonus > Number(original.remaining_bonus ?? 0));
	const emptyEntry = kind !== 'void' && amount === 0 && credits === 0 && bonus === 0;
	const missingCredits = ['topup', 'package', 'opening'].includes(kind) && total <= 0;
	const invalidAmount = !validWalletAmount(amount) || !validWalletAmount(credits, kind === 'adjust') || !validWalletAmount(bonus);
	const originalUnitConflict = !supplier && original && original.unit !== quote.unit &&
		(kind === 'void' ? Number(original.credits) + Number(original.bonus) !== 0 : total !== 0);
	const invalidDraft = linked ? !original || refundExceedsOriginal || originalUnitConflict :
		!quote.unit || (hasCost && !conversion) || blockedQuote || missingCredits;
	return <>
		<div className="flex flex-wrap items-center gap-3">
			<button ref={trigger} type="button" className="admin-primary rounded-md px-3 py-2 text-sm text-white" onClick={() => setOpen(true)}>{t('post')}</button>
			{saved && <p role="status" className="break-all text-sm">{saved}</p>}
		</div>
		<AdminDialog open={open} title={t('post')} hint={subject} fallbackFocusRef={trigger} busy={busy} onClose={() => setOpen(false)} footer={
			<div className="flex flex-wrap justify-end gap-2">
				<button type="button" className={button} disabled={busy} onClick={() => { if (!retryBody) reset(); setOpen(false); }}>
					{retryBody ? common('close') : common('cancel')}
				</button>
				<button form={formId} type="submit" className="admin-primary rounded-md px-3 py-2 text-sm text-white disabled:opacity-50"
					disabled={busy || (!retryBody && (invalidDraft || emptyEntry || invalidAmount))}>
					{retryBody && !busy ? t('retry') : common('confirm')}
				</button>
			</div>
		}>
			<form id={formId} onSubmit={submit} className="space-y-4 text-sm">
				<fieldset disabled={busy || Boolean(retryBody)} className="grid min-w-0 gap-3 sm:grid-cols-2">
					<label>{t('kind')}<select className={field} value={kind} onChange={e => changeKind(e.target.value)}>
						{kinds.map(k => <option key={k} value={k}>{t(k)}</option>)}
					</select></label>
					<p className="self-end break-all py-2">{t('unit')} · {unit ?? '—'}</p>
					{linked && <div className="space-y-2 sm:col-span-2">
						<div className="flex flex-wrap items-end gap-2">
							<label className="min-w-0 flex-1">{t('findOriginal')}<input className={field} value={lookup} maxLength={160}
								onChange={e => setLookup(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); setRelated(''); setOriginals(undefined); setSearch({ value: lookup.trim() }); } }} /></label>
							<button type="button" className={button} onClick={() => { setRelated(''); setOriginals(undefined); setSearch({ value: lookup.trim() }); }}>{t('search')}</button>
						</div>
						<label>{t('related_id')}<select className={field} required value={related} onChange={e => setRelated(e.target.value)}>
							<option value="">{t('selectOriginal')}</option>
							{options?.map(item => <option key={item.id} value={item.id}>{t(item.kind)} · {item.id}{item.order_ref ? ' · ' + item.order_ref : ''} · {formatTime(item.created_at)}</option>)}
						</select></label>
						{originalError ? <p role="alert" className="text-red-700">{originalError}</p> :
							!options?.length && <p role="status">{t(originals ? 'empty' : 'loadingWallet')}</p>}
						{original && kind === 'refund' && <p>{t('refundLimit', { amount: number(Number(original.remaining_amount)), currency,
							credits: number(Number(original.remaining_credits)), bonus: number(Number(original.remaining_bonus ?? 0)) })}</p>}
						{original && kind === 'void' && <p>{t('voidValues', { amount: number(Number(original.amount)), currency,
							credits: number(Number(original.credits)), bonus: number(Number(original.bonus)) })}</p>}
					</div>}
					{fields.includes('amount') && <label>{t(kind === 'opening' ? 'openingCost' : 'amount')}
						<input className={field} name="amount" type="number" min={kind === 'expense' ? 0.000001 : 0}
							max={999999999.999999} step="0.000001" value={draft.amount} required={kind === 'expense'}
							onChange={e => setDraft({ ...draft, amount: e.target.value })} />
					</label>}
					{kind !== 'adjust' && (!linked || original) && <label>{t('currency')}<select className={field} value={currency} disabled={linked}
						onChange={e => setDraft({ ...draft, currency: e.target.value })}>
						{(linked ? [currency] : walletCurrencies).map(code => <option key={code}>{code}</option>)}
					</select></label>}
					{fields.filter(name => name !== 'amount').map(name => <div key={name}>
						<label>{t(name)} {unit}<input className={field} name={name} type="number" min={kind === 'adjust' ? -999999999.999999 : 0}
							max={999999999.999999} step="0.000001" required={name === 'credits' && ['opening', 'package', 'adjust'].includes(kind)}
							value={name === 'credits' && auto && !manual ? (draft.amount === '' || !automatic ? '' : String(credits)) : draft[name]}
							onChange={e => { if (name === 'credits') setManual(true); setDraft({ ...draft, [name]: e.target.value }); }} />
						</label>
						{name === 'credits' && auto && manual && <button className="mt-1 text-blue-700 underline" type="button" onClick={() => setManual(false)}>{t('resetAutomatic')}</button>}
					</div>)}
					{kind === 'package' && <>
						{(['valid_from', 'valid_until'] as const).map(name => <label key={name}>{t(name)} · {timezone}
							<input className={field} name={name} type="datetime-local" required value={draft[name]}
								onChange={e => setDraft({ ...draft, [name]: e.target.value })} />
						</label>)}
						<p className="text-gray-600 sm:col-span-2">{t('packagePostsNow')}</p>
					</>}
					<div className="space-y-1 rounded-md border bg-gray-50 p-3 tabular-nums sm:col-span-2" aria-live="polite">
						{conversion && draft.amount !== '' && <>
							{cross && quote.rate && quote.rateUpdatedAt && <p>{t('systemRate', { rate: number(quote.rate), when: formatTime(quote.rateUpdatedAt) })}</p>}
							<p>{t('convertedAmount')} · {number(conversion.convertedAmount, 2)} {quote.unit}</p>
							<p>{t('unitPrice')} · {conversion.unitPrice === null ? '—' : number(conversion.unitPrice) + ' ' + currency +
								(cross ? ' / ' + number(conversion.convertedUnitPrice!) + ' ' + quote.unit : '')}</p>
						</>}
						{!linked && !quote.unit && <p className="text-red-700">{t('walletUnitRequired')}</p>}
						{quote.unit && hasCost && !conversion && <p className="text-red-700">{t(cross && quote.rate === null ? 'walletRateRequired' : 'walletConversionRange')}</p>}
						{refundExceedsOriginal && <p className="text-red-700">{t('refundExceedsOriginal')}</p>}
						{originalUnitConflict && <p className="text-red-700">{t('walletOriginalUnitConflict')}</p>}
						{original?.conversion && <p>{t('originalConversion')} · {number(original.conversion.convertedAmount, 2)} {original.conversion.unit}</p>}
						{kind !== 'void' && <p>{t('creditChange')} · {number(kind === 'refund' ? -total : total)} {unit ?? '—'}</p>}
						{!supplier && !linked && unit && <p>{t('creditedInUnit', { unit })}</p>}
					</div>
					<label>{t('order_ref')}<input className={field} value={draft.order_ref} maxLength={160} onChange={e => setDraft({ ...draft, order_ref: e.target.value })} /></label>
					<label>{t('note')}<textarea className={field} required={['expense', 'adjust', 'void'].includes(kind)} value={draft.note}
						maxLength={1000} onChange={e => setDraft({ ...draft, note: e.target.value })} /></label>
				</fieldset>
				{blockedQuote && <button type="button" className={button} onClick={() => onRefresh()}>{t('refresh')}</button>}
				{error && <p ref={notification} tabIndex={-1} role="alert" className="text-red-700">{error}</p>}
			</form>
		</AdminDialog>
	</>;
}
