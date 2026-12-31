'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { api, RequestError } from '@/lib/moonlight-api';
import { zonedDatetimeLocalInputToInstant } from '@/lib/business-timezone-client';
import { useGatewayDateTime } from '@/lib/use-gateway-datetime';
import type { ReceiptConversion, WalletQuote } from '@/lib/moonlight-wallet-quote';
import { supplierMutationError } from '../../providers/components/supplier-mutation-error';
import { WalletReceipt } from './wallet-receipt';

function useWalletError() {
	const common = useTranslations('common');
	const t = useTranslations('moonlightBilling');
	const supplier = useTranslations('providers.supplier');
	return useCallback((error: unknown, fallback: 'saveFailed' | 'requestFailed') => {
		if (!(error instanceof RequestError)) return common(fallback);
		if (error.code === 'WALLET_QUOTE_CHANGED') return t('walletQuoteChanged');
		if (error.code === 'WALLET_RATE_REQUIRED') return t('walletRateRequired');
		if (error.code === 'WALLET_UNIT_REQUIRED') return t('walletUnitRequired');
		if (error.code === 'WALLET_ORIGINAL_UNIT_CONFLICT') return t('walletOriginalUnitConflict');
		if (error.code === 'WALLET_CONVERSION_RANGE') return t('walletConversionRange');
		if (error.status === 409) return t(error.code === 'WALLET_REFERENCE_CONFLICT' ? 'walletReferenceConflict' : 'walletConflict');
		return supplierMutationError(error.status, error.code, supplier, common(fallback));
	}, [common, t, supplier]);
}

const field = 'block w-full min-w-0 rounded-md border bg-white p-2 text-sm';
const button = 'rounded-md border bg-white px-3 py-2 text-sm disabled:opacity-50';
type Row = Record<string, unknown>;
type Report = {
	user?: { balance: string; balance_unit: string | null; email: string | null };
	account?: Row;
	quote?: WalletQuote;
	cash?: Row[];
	usage?: Row[];
	funding?: Row[];
	unknown_funding?: string;
	credits?: Row[];
	wallets?: Row[];
	entries: Row[];
};

function useDisplay() {
	const t = useTranslations('moonlightBilling');
	const locale = useLocale();
	const { formatDateTime } = useGatewayDateTime();
	const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
	return (key: string, value: unknown): string => {
		if (value == null) return '—';
		if (['created_at', 'valid_from', 'valid_until', 'last_discovered_at'].includes(key)) return formatDateTime(String(value));
		if (key === 'last_discovery_status') return t(value === 'success' ? 'syncSucceeded' : 'syncFailed');
		if (key === 'unknown_basis') return value ? t('unknownFunding') : '—';
		if (['ledger_source', 'cash_kind', 'snapshot_status'].includes(key)) return t(String(value));
		if (key === 'observed' && typeof value === 'object' && 'value' in value) {
			return value.value == null ? '—' : format.format(Number(value.value)) + ('unit' in value ? ' ' + String(value.unit) : '');
		}
		if (typeof value === 'object') return Object.entries(value).map(([k, v]) => k + ' ' + format.format(Number(v))).join(' · ') || '—';
		return String(value);
	};
}

function Table({ rows, columns, title }: { rows?: Row[]; columns: string[]; title: string }) {
	const t = useTranslations('moonlightBilling');
	const display = useDisplay();
	if (!rows) return null;
	return <section className="min-w-0 space-y-2">
		<h3 className="text-sm font-semibold">{t(title)}</h3>
		{rows.length ? <div className="overflow-x-auto rounded-md border">
			<table className="w-full whitespace-nowrap text-left text-xs">
				<thead className="bg-gray-50"><tr>{columns.map(key => <th scope="col" key={key} className="p-2">{t(key)}</th>)}</tr></thead>
				<tbody>{rows.map((row, index) => <tr className="border-t" key={index}>
					{columns.map(key => <td key={key} className="p-2 tabular-nums">{display(key, row[key])}</td>)}
				</tr>)}</tbody>
			</table>
		</div> : <p className="text-xs text-gray-500">{t('empty')}</p>}
	</section>;
}

function Ledger({ rows, supplier, owner, selected, filtered }: { rows?: Row[]; supplier: boolean; owner?: string; selected: string; filtered: boolean }) {
	const t = useTranslations('moonlightBilling');
	const display = useDisplay();
	const locale = useLocale();
	const money = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
	const { formatDateTime } = useGatewayDateTime();
	const highlighted = useRef<HTMLDetailsElement>(null);
	useEffect(() => {
		if (selected && highlighted.current) highlighted.current.open = true;
	}, [selected, rows]);
	if (!rows) return null;
	return <section className="space-y-2">
		<h3 className="text-sm font-semibold">{t('entries')}</h3>
		{rows.length === 0 && <p className="text-gray-600">{t(filtered ? 'noMatchingEntries' : 'empty')}</p>}
		<div className="space-y-2">
			{rows.map(row => {
				const kind = row.is_void ? 'void' : String(row.kind ?? row.entry_kind);
				const amount = supplier ? row.paid : row.entry_kind === 'refund' ? -Number(row.amount) : row.amount;
				const snapshot = row.conversion as ReceiptConversion | null | undefined;
				const keys = supplier ? ['unit', 'quantity', 'bonus', 'balance_after', 'funding_cost', 'resource_name', 'key_fingerprint', 'resource_id', 'request_id', 'valid_from', 'valid_until', 'related_id', 'reversal_of'] :
					['ledger_source', 'cash_kind', 'owner', 'unit', 'credits', 'bonus', 'related_id', 'valid_from', 'valid_until', 'snapshot_status'];
				const active = String(row.id) === selected;
				return <details ref={active ? highlighted : undefined} className="min-w-0 rounded-md border p-2 sm:p-3" key={String(row.ledger_source ?? '') + ':' + String(row.owner ?? owner) + ':' + kind + ':' + String(row.id)}>
					<summary className="cursor-pointer break-words text-sm">
						<span className="font-medium">{t(kind)}</span>
						{row.ledger_source != null && <span className="mx-2 text-xs text-gray-600">{display('ledger_source', row.ledger_source)}</span>}
						<span className="mx-2 text-xs text-gray-600">{display('created_at', row.created_at)}</span>
						{amount != null && row.currency != null && <span className="inline-block tabular-nums">{money.format(Number(amount))} {String(row.currency)}</span>}
						{kind === 'usage' && <span className="inline-block tabular-nums">{money.format(Number(row.quantity))} {String(row.unit)}</span>}
					</summary>
					<dl className="mt-3 grid min-w-0 gap-x-4 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
						{['id', ...keys, 'order_ref', 'external_ref', 'note'].filter(key => row[key] != null).map(key => <div className="min-w-0" key={key}>
							<dt className="text-gray-600">{t(key)}</dt><dd className="break-all tabular-nums">{display(key, row[key])}</dd>
						</div>)}
						{snapshot && <>
							{kind === 'opening' && <div><dt>{t('openingCost')}</dt><dd>{money.format(snapshot.originalAmount)} {snapshot.currency}</dd></div>}
							<div><dt>{t('convertedAmount')}</dt><dd>{money.format(snapshot.convertedAmount)} {snapshot.unit}</dd></div>
							{snapshot.unitPrice !== null && <div><dt>{t('unitPrice')}</dt><dd>{money.format(snapshot.unitPrice)} {snapshot.currency}</dd></div>}
							{snapshot.rate !== null && snapshot.rateUpdatedAt && <div><dt>{t('rateSnapshot')}</dt><dd>{t('systemRate', { rate: money.format(snapshot.rate), when: formatDateTime(snapshot.rateUpdatedAt) })}</dd></div>}
						</>}
						{!snapshot && row.snapshot_status == null && !['usage', 'adjust'].includes(kind) && <div><dt>{t('rateSnapshot')}</dt><dd>{t('notRecorded')}</dd></div>}
						{kind === 'refund' && !row.related_id && <div><dt>{t('related_id')}</dt><dd>{t('notRecorded')}</dd></div>}
						{kind === 'usage' && (row.funding_basis_unknown || row.funding_cost == null) && <div><dt>{t('funding_cost')}</dt><dd>{t('unknownFunding')}</dd></div>}
					</dl>
				</details>;
			})}
		</div>
	</section>;
}

type WalletProps = { owner?: string; supplier?: boolean; canWrite?: boolean; onSaved?: () => void };
export function Wallet({ owner, supplier = false, canWrite, onSaved }: WalletProps) {
	const t = useTranslations('moonlightBilling');
	const { businessTimezone } = useGatewayDateTime();
	const filterForm = useRef<HTMLFormElement>(null);
	const [query, setQuery] = useState('');
	const [revision, setRevision] = useState(0);
	const [report, setReport] = useState<Report>();
	const [resource, setResource] = useState('');
	const [error, setError] = useState('');
	const [filterError, setFilterError] = useState('');
	const [savedId, setSavedId] = useState('');
	const [loading, setLoading] = useState(true);
	const walletError = useWalletError();
	const path = owner ? (supplier ? 'accounts/' : 'users/') + encodeURIComponent(owner) + '/wallet' : 'reconciliation';
	useEffect(() => {
		let current = true;
		api<Report>(path + '?' + query).then(data => {
			if (current) { setReport(data); setError(''); setLoading(false); }
		}).catch(e => {
			if (current) { setError(walletError(e, 'requestFailed')); setLoading(false); }
		});
		return () => { current = false; };
	}, [path, query, revision, walletError]);
	function reload() {
		setLoading(true);
		setRevision(value => value + 1);
	}
	function filter(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const params = new URLSearchParams();
		for (const [key, value] of new FormData(event.currentTarget)) {
			if (!value) continue;
			const instant = zonedDatetimeLocalInputToInstant(String(value), businessTimezone);
			if (!instant) { setFilterError(t('filterDatesInvalid')); return; }
			params.set(key, instant.toISOString());
		}
		const from = params.get('from');
		const until = params.get('until');
		if (from && until && from >= until) { setFilterError(t('filterDatesInvalid')); return; }
		setFilterError('');
		setResource('');
		setQuery(params.toString());
		reload();
	}
	function resetFilter() {
		filterForm.current?.reset();
		setResource('');
		setQuery('');
		setFilterError('');
		reload();
	}
	const entries = report?.entries;
	const resources = new Map<string, string>();
	for (const row of entries ?? []) {
		if (typeof row.resource_id === 'string') resources.set(row.resource_id, String(row.resource_name ?? row.resource_id) + (row.key_fingerprint ? ' · ' + String(row.key_fingerprint) : ''));
	}
	const visible = resource ? entries?.filter(row => row.resource_id === resource) : entries;
	return <div className="min-w-0 space-y-4 text-sm text-gray-800">
		{canWrite && owner && report?.quote && <WalletReceipt supplier={supplier} path={path} quote={report.quote} timezone={businessTimezone}
			subject={String(report.account?.name ?? report.user?.email ?? owner)} errorText={walletError} onRefresh={(id) => {
				if (id) { setSavedId(id); onSaved?.(); }
				reload();
			}} />}
		{error && <div className="flex flex-wrap items-center gap-2"><p role="alert" className="text-red-700">{error}</p><button className={button} onClick={reload}>{t('retry')}</button></div>}
		{report?.user && <p>{t('balance')} · {report.user.balance} {report.user.balance_unit ?? '—'}</p>}
		{report?.account && <Table title="observed" rows={[report.account]} columns={['observed', 'last_discovered_at', 'last_discovery_status']} />}
		<Table title="wallets" rows={report?.wallets} columns={owner
			? ['unit', 'balance', 'difference', 'basis', 'average_cost', 'unknown_basis']
			: ['site', 'name', 'account_id', 'balance', 'unit']} />
		<form ref={filterForm} className="flex flex-wrap items-end gap-3 rounded-md border p-3 text-xs" onSubmit={filter}>
			<p className="w-full text-sm font-medium">{t('ledgerFilter')} · {businessTimezone}</p>
			{['from', 'until'].map(key => <label className="min-w-0" key={key}>{t(key)}<input name={key} className={field} type="datetime-local" /></label>)}
			<button type="submit" className={button}>{t('search')}</button>
			<button type="button" className={button} onClick={resetFilter}>{t('resetFilters')}</button>
			{filterError && <p className="w-full text-red-700" role="alert">{filterError}</p>}
		</form>
		{loading && <p role="status">{t('loadingWallet')}</p>}
		<Table title="cash" rows={report?.cash} columns={owner ? (supplier ? ['currency', 'supplier_net', 'consumed'] : ['currency', 'received_net']) :
			['currency', 'supplier_net', 'received_net', 'net_expense', 'historical_opening', 'consumed']} />
		{Number(report?.unknown_funding) > 0 && <p>{t('unknownFundingCount', { count: Number(report?.unknown_funding) })}</p>}
		<Table title="usageSummary" rows={report?.usage} columns={['unit', 'charged', 'cost', 'margin', 'unknown_costs']} />
		<Table title="consumed" rows={report?.funding} columns={['currency', 'consumed']} />
		<Table title="credits" rows={report?.credits} columns={['unit', 'granted', 'bonus']} />
		{supplier && resources.size > 0 && <label className="block max-w-md">{t('resource_name')}
			<select className={field} value={resource} onChange={e => setResource(e.target.value)}>
				<option value="">{t('all')}</option>
				{[...resources].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
			</select>
		</label>}
		{savedId && !loading && !visible?.some(row => String(row.id) === savedId) && <button type="button" className={button} onClick={resetFilter}>{t('showSaved')}</button>}
		<Ledger rows={visible} owner={owner} supplier={supplier} selected={savedId} filtered={Boolean(query || resource)} />
	</div>;
}

export function WalletDetails(props: WalletProps) {
	const t = useTranslations('moonlightBilling');
	const [loaded, setLoaded] = useState(false);
	return <details className="my-3 min-w-0 rounded-lg border bg-white p-3" onToggle={e => { if (e.currentTarget.open) setLoaded(true); }}>
		<summary className="cursor-pointer text-sm font-medium">{t(props.supplier ? 'wallets' : 'userWallet')}</summary>
		{loaded && <div className="mt-3"><Wallet key={props.owner} {...props} /></div>}
	</details>;
}
