'use client';

import { supplierMutationError } from '../../providers/components/supplier-mutation-error';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { api, RequestError } from '@/lib/moonlight-api';
import { useBillingCurrency } from '@/lib/use-billing-currency';

function useWalletError() {
	const common = useTranslations('common');
	const t = useTranslations('moonlightBilling');
	const supplier = useTranslations('providers.supplier');
	return useCallback((error: unknown, fallback: 'saveFailed' | 'requestFailed') => {
		if (!(error instanceof RequestError)) return common(fallback);
		if (error.status === 409) return t(error.code === 'WALLET_REFERENCE_CONFLICT' ? 'walletReferenceConflict' : 'walletConflict');
		return supplierMutationError(error.status, error.code, supplier, common(fallback));
	}, [common, t, supplier]);
}

const field = 'block w-full min-w-0 rounded-md border bg-white p-2 text-sm';
const button = 'rounded-md border bg-white px-3 py-2 text-sm disabled:opacity-50';
type Row = Record<string, unknown>;
type Report = {
	user?: { balance: string };
	cash?: Row[];
	usage?: Row[];
	funding?: Row[];
	credits?: Row[];
	wallets?: Row[];
	entries: Row[];
};

function Table({ rows, columns, title }: { rows?: Row[]; columns: string[]; title: string }) {
	const t = useTranslations('moonlightBilling');
	if (!rows) return null;
	function display(key: string, value: Row[string]) {
		if (value == null) return '—';
		if (key === 'kind' || key === 'entry_kind') return t(String(value));
		if (['created_at', 'valid_until', 'last_discovered_at'].includes(key)) return new Date(String(value)).toLocaleString();
		if (typeof value === 'object') return Object.entries(value).map(([k, v]) => k + ' ' + v).join(' · ');
		return String(value);
	}
	return <section className="min-w-0 space-y-2">
		<h3 className="text-sm font-semibold">{t(title)}</h3>
		{rows.length ? <div className="overflow-x-auto rounded-md border">
			<table className="w-full whitespace-nowrap text-left text-xs">
				<thead className="bg-gray-50"><tr>{columns.map(key => <th key={key} className="p-2">{t(key)}</th>)}</tr></thead>
				<tbody>{rows.map((row, index) => <tr className="border-t" key={index}>
					{columns.map(key => <td key={key} className="p-2 tabular-nums">{display(key, row[key])}</td>)}
				</tr>)}</tbody>
			</table>
		</div> : <p className="text-xs text-gray-500">{t('empty')}</p>}
	</section>;
}

function Receipt({ supplier, path, onSaved }: { supplier: boolean; path: string; onSaved: () => void }) {
	const t = useTranslations('moonlightBilling');
	const { currency } = useBillingCurrency();
	const [kind, setKind] = useState(supplier ? 'topup' : 'cash_received');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const walletError = useWalletError();
	const [saved, setSaved] = useState('');
	const kinds = supplier ? ['opening', 'topup', 'package', 'expense', 'adjust', 'refund', 'void'] : ['cash_received', 'refund', 'void'];
	const fields = ['amount', 'credits', 'bonus'].filter(name => {
		if (kind === 'void') return false;
		if (kind === 'adjust') return name === 'credits';
		if (kind === 'expense') return name === 'amount';
		return !(supplier && kind === 'refund' && name === 'bonus');
	});
	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const form = event.currentTarget;
		const data = new FormData(form);
		const body: Record<string, unknown> = { kind };
		for (const [key, value] of data) {
			if (!value) continue;
			body[key] = fields.includes(key) ? Number(value) : value;
		}
		if (data.get('valid_until')) body.valid_until = new Date(String(data.get('valid_until'))).toISOString();
		setBusy(true);
		setSaved('');
		setError('');
		try {
			const result = await api<{ id: string; duplicate: boolean }>(path, 'POST', body);
			setSaved(t(result.duplicate ? 'duplicate' : 'saved') + ' · ' + result.id);
			form.reset();
			onSaved();
		} catch (e) { setError(walletError(e, 'saveFailed')); }
		finally { setBusy(false); }
	}
	return <form onSubmit={submit} className="space-y-2 rounded-md border bg-gray-50 p-3 text-xs">
		<fieldset disabled={busy} className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-3">
			<label>{t('kind')}<select className={field} value={kind} onChange={e => setKind(e.target.value)}>
				{kinds.map(k => <option key={k} value={k}>{t(k)}</option>)}
			</select></label>
			<label>{t('external_ref')}<input className={field} required name="external_ref" /></label>
			<label>{t('currency')}<input className={field} required name="currency" defaultValue={currency} pattern="[A-Z]{3}" /></label>
			{fields.map(name => <label key={name}>{t(name)} {name !== 'amount' && currency}
				<input className={field} type="number" name={name} min={kind === 'adjust' ? undefined : 0} step="0.000001" />
			</label>)}
			{kind === 'package' && <label>{t('valid_until')}<input className={field} required type="datetime-local" name="valid_until" /></label>}
			{(kind === 'void' || (!supplier && kind === 'refund')) && <label>{t('related_id')}<input className={field} name="related_id" required /></label>}
			<label>{t('note')}<input className={field} name="note" required={kind === 'adjust'} /></label>
			<button type="submit" className="admin-primary self-end rounded-md px-3 py-2 text-sm text-white">{t('post')}</button>
		</fieldset>
		{error && <p role="alert" className="text-red-700">{error}</p>}
		{saved && <p role="status">{saved}</p>}
	</form>;
}

type WalletProps = { owner?: string; supplier?: boolean; canWrite?: boolean; onSaved?: () => void };
export function Wallet({ owner, supplier = false, canWrite, onSaved }: WalletProps) {
	const t = useTranslations('moonlightBilling');
	const [query, setQuery] = useState('');
	const [revision, setRevision] = useState(0);
	const [report, setReport] = useState<Report>();
	const [resource, setResource] = useState('');
	const [error, setError] = useState('');
	const walletError = useWalletError();
	const path = owner ? (supplier ? 'accounts/' : 'users/') + encodeURIComponent(owner) + '/wallet' : 'reconciliation';
	useEffect(() => {
		let current = true;
		api<Report>(path + '?' + query).then(data => {
			if (current) { setReport(data); setError(''); }
		}).catch(e => {
			if (current) { setReport(undefined); setError(walletError(e, 'requestFailed')); }
		});
		return () => { current = false; };
	}, [path, query, revision, walletError]);
	function filter(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const params = new URLSearchParams();
		for (const [key, value] of new FormData(event.currentTarget)) {
			if (value) params.set(key, new Date(String(value)).toISOString());
		}
		setResource('');
		setQuery(params.toString());
		setRevision(r => r + 1);
	}
	const entries = report?.entries;
	const resources = [...new Set(entries?.map(row => row.resource_id).filter((id): id is string => typeof id === 'string'))];
	return <div className="min-w-0 space-y-4 text-sm text-gray-800">
		{canWrite && owner && <Receipt supplier={supplier} path={path} onSaved={() => { setRevision(r => r + 1); onSaved?.(); }} />}
		<form className="flex flex-wrap items-end gap-3 text-xs" onSubmit={filter}>
			{['from', 'until'].map(key => <label key={key}>{t(key)}<input name={key} className={field} type="datetime-local" /></label>)}
			<button type="submit" className={button}>{t('refresh')}</button>
		</form>
		{error && <p role="alert" className="text-red-700">{error}</p>}
		{report?.user && <p>{t('balance')} · {report.user.balance}</p>}
		<Table title="cash" rows={report?.cash} columns={owner ? ['currency', 'received_net'] : ['currency', 'supplier_net', 'received_net', 'net_expense', 'consumed']} />
		<Table title="usageSummary" rows={report?.usage} columns={['unit', 'charged', 'cost', 'margin', 'unknown_costs']} />
		<Table title="consumed" rows={report?.funding} columns={['currency', 'consumed']} />
		<Table title="credits" rows={report?.credits} columns={['unit', 'granted', 'bonus']} />
		<Table title="wallets" rows={report?.wallets} columns={owner
			? ['unit', 'balance', 'basis', 'observed', 'difference', 'last_discovered_at', 'last_discovery_status']
			: ['site', 'name', 'account_id', 'balance', 'unit']} />
		{supplier && resources.length > 0 && <label>{t('resource_id')}
			<select className={field} value={resource} onChange={e => setResource(e.target.value)}>
				<option value="">{t('all')}</option>
				{resources.map(id => <option key={id}>{id}</option>)}
			</select>
		</label>}
		<Table title="entries" rows={resources.includes(resource) ? entries?.filter(row => row.resource_id === resource) : entries} columns={supplier
			? ['id', 'kind', 'created_at', 'paid', 'currency', 'quantity', 'bonus', 'unit', 'balance_after', 'funding_cost', 'resource_id', 'request_id', 'external_ref', 'valid_until', 'note', 'reversal_of']
			: owner ? ['id', 'entry_kind', 'is_void', 'created_at', 'amount', 'currency', 'credits', 'bonus', 'unit', 'external_ref', 'related_id', 'note']
			: ['created_at', 'owner', 'kind', 'amount', 'currency', 'credits', 'bonus', 'unit', 'external_ref']} />
	</div>;
}

export function WalletDetails(props: WalletProps) {
	const t = useTranslations('moonlightBilling');
	const [open, setOpen] = useState(false);
	return <details className="my-3 min-w-0 rounded-lg border bg-white p-3" onToggle={e => setOpen(e.currentTarget.open)}>
		<summary className="cursor-pointer text-sm font-medium">{t(props.supplier ? 'wallets' : 'userWallet')}</summary>
		{open && <div className="mt-3"><Wallet key={props.owner} {...props} /></div>}
	</details>;
}
