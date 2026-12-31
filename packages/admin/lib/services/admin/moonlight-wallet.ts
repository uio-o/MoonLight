import { isDeepStrictEqual } from 'node:util';
import { buildWalletCreditAuditRow, mapStorageUserToRow, roundGatewayMoney, type GatewayRepositories } from '@octafuse/core';
import { BILLING_CURRENCY_KEY, DEFAULT_BILLING_CURRENCY, tryParseGatewaySupportedBillingCurrencyInput, tryParseUsdToCnyRate, USD_TO_CNY_RATE_KEY } from '@octafuse/core/lib/billing-currency';
import { validWalletAmount, walletConversion, walletCurrencies, walletReceiptPreview, type ReceiptConversion, type WalletQuote } from '@/lib/moonlight-wallet-quote';
import { AdminServiceError, badRequest, conflict, notFound } from './errors';

type PgClient = Extract<GatewayRepositories['client'], { driver: 'postgres' }>;
type Transaction = Parameters<Parameters<PgClient['raw']['begin']>[1]>[0];

function required(value: unknown, field: string, limit = 160) {
	if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) throw badRequest('Invalid ' + field);
	return value.trim();
}

function money(value: unknown, signed = false) {
	if (value === undefined) return 0;
	if (typeof value !== 'number' || !validWalletAmount(value, signed)) throw badRequest('Invalid amount or precision');
	return value || 0;
}

function timestamp(value: unknown, field: string) {
	const date = Date.parse(required(value, field));
	if (!Number.isFinite(date)) throw badRequest('Invalid ' + field);
	return new Date(date).toISOString();
}

function parseReceipt(body: Record<string, unknown>, supplier: boolean, ref: string) {
	const kind = required(body.kind, 'kind');
	const allowed = supplier ? ['opening', 'package', 'topup', 'expense', 'adjust', 'refund', 'void'] : ['cash_received', 'refund', 'void'];
	if (!allowed.includes(kind)) throw badRequest('Invalid entry kind');
	const note = body.note == null ? null : required(body.note, 'note', 1000);
	const order = body.order_ref == null ? null : required(body.order_ref, 'order_ref');
	const amount = money(body.amount);
	const credits = money(body.credits, kind === 'adjust');
	const autoCredits = body.credits_mode === 'converted';
	if (body.credits_mode !== undefined && (!autoCredits || !['topup', 'package', 'cash_received'].includes(kind))) {
		throw badRequest('Invalid credits_mode');
	}
	const bonus = money(body.bonus);
	const currency = required(body.currency, 'currency', 3);
	const linked = kind === 'void' || kind === 'refund';
	if (!(linked ? /^[A-Z]{3}$/.test(currency) : walletCurrencies.includes(currency))) throw badRequest('Invalid currency');
	const related = linked ? required(body.related_id, 'related_id') : null;
	if (supplier && related && (!/^[1-9][0-9]{0,18}$/.test(related) || BigInt(related) > BigInt('9223372036854775807'))) throw badRequest('Invalid related_id');
	if (kind === 'void') {
		if (!note || amount || credits || bonus) throw badRequest('Void requires a note and derives amounts from the original');
	} else if (!amount && !credits && !bonus) throw badRequest('Empty receipt');
	if (kind === 'adjust' && (!note || amount || bonus)) throw badRequest('Adjustment requires credits and a note');
	if (kind === 'expense' && (!note || amount <= 0 || credits || bonus)) throw badRequest('Expense requires a positive amount and a note');
	if (supplier && ['opening', 'package'].includes(kind) && bonus) throw badRequest('Invalid supplier bonus');
	if (supplier && ['topup', 'package', 'opening'].includes(kind) && !(credits + bonus)) throw badRequest('Missing credits');
	const from = kind === 'package' ? timestamp(body.valid_from, 'valid_from') : null;
	const until = kind === 'package' ? timestamp(body.valid_until, 'valid_until') : null;
	if (from && until && from >= until) throw badRequest('Package end must be after its start');
	const openingCost = kind === 'opening' && body.amount !== undefined ? amount : null;
	return { version: 2, kind, ref, note, amount, credits, bonus, currency, related, from, until, order, openingCost, ...(autoCredits ? { autoCredits: true } : {}) } as const;
}

type Receipt = ReturnType<typeof parseReceipt>;

async function walletQuote(sql: Transaction, lock = false): Promise<WalletQuote> {
	const settings = await sql<{ key: string; value: string; updated_at: string }[]>`
		SELECT key, value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
		FROM octafuse_gateway.system_config WHERE key IN (${BILLING_CURRENCY_KEY}, ${USD_TO_CNY_RATE_KEY})
		ORDER BY key ${lock ? sql`FOR SHARE` : sql``}`;
	const rate = settings.find(row => row.key === USD_TO_CNY_RATE_KEY);
	return {
		unit: tryParseGatewaySupportedBillingCurrencyInput(settings.find(row => row.key === BILLING_CURRENCY_KEY)?.value ?? DEFAULT_BILLING_CURRENCY),
		rate: tryParseUsdToCnyRate(rate?.value), rateUpdatedAt: rate?.updated_at ?? null,
	};
}

function conversionForReceipt(entry: Receipt, quote: WalletQuote, expected: unknown) {
	const creditsMode = entry.autoCredits ? 'converted' : 'manual';
	const hasCost = entry.kind !== 'adjust' && !(entry.kind === 'opening' && entry.openingCost === null);
	const conversion = hasCost ? walletConversion(entry.amount, entry.currency, quote, entry.credits, entry.bonus) : null;
	if (expected !== undefined && !isDeepStrictEqual(expected,
		walletReceiptPreview(quote.unit, entry.currency, entry.credits, entry.bonus, creditsMode, conversion))) throw quoteChanged();
	if (hasCost && !conversion) throw new AdminServiceError(400, 'A valid wallet exchange rate and converted amount are required',
		entry.currency !== quote.unit && quote.rate === null ? 'WALLET_RATE_REQUIRED' : 'WALLET_CONVERSION_RANGE');
	if (entry.autoCredits && entry.credits !== conversion?.convertedAmount) throw quoteChanged();
	return conversion;
}

function quoteChanged() {
	return conflict('Wallet conversion changed. Confirm the updated quote.', 'WALLET_QUOTE_CHANGED');
}

function refundConversion(original: ReceiptConversion | null, amount: number, credits: number, bonus: number,
	alreadyRefunded: number, alreadyConverted: number | null) {
	if (!original || alreadyConverted === null) return null;
	const scale = 1_000_000;
	const micros = (value: number) => BigInt(Math.round(value * scale));
	const originalAmount = micros(original.originalAmount);
	const total = micros(amount) + micros(alreadyRefunded);
	const converted = originalAmount === BigInt(0) ? BigInt(0) :
		(micros(original.convertedAmount) * total + originalAmount / BigInt(2)) / originalAmount;
	return {
		...original, originalAmount: -amount, convertedAmount: Number(micros(alreadyConverted) - converted) / scale,
		credits: -credits, bonus: -bonus, unitPrice: null, convertedUnitPrice: null,
	};
}

function voidConversion(original: ReceiptConversion | null) {
	if (!original) return null;
	return { ...original, originalAmount: -original.originalAmount, convertedAmount: -original.convertedAmount,
		credits: -original.credits, bonus: -original.bonus, unitPrice: null, convertedUnitPrice: null };
}

const supplierRefundKinds = ['topup', 'package', 'expense'];

async function postSupplier(sql: Transaction, account: string, actor: string, entry: Receipt, quote: WalletQuote | null, expected: unknown) {
	const { kind, ref, note, currency, related, from, until, order } = entry;
	const [owner] = await sql`SELECT id FROM octafuse_gateway.moonlight_supplier_accounts WHERE id = ${account} FOR KEY SHARE`;
	if (!owner) throw notFound('Account not found');
	// The original supplies the immutable wallet key. Lock the wallet before reading refund state.
	const [target] = related ? await sql`SELECT unit FROM octafuse_gateway.moonlight_supplier_ledger
		WHERE account_id = ${account} AND id = ${related} AND currency = ${currency}` : [];
	if (related && !target) throw conflict('Original receipt unavailable');
	const unit = target ? String(target.unit) : quote!.unit;
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_wallets(account_id, unit) VALUES (${account}, ${unit}) ON CONFLICT DO NOTHING`;
	const [wallet] = await sql`SELECT balance FROM octafuse_gateway.moonlight_supplier_wallets
		WHERE account_id = ${account} AND unit = ${unit} FOR UPDATE`;
	const [original] = related ? await sql`SELECT * FROM octafuse_gateway.moonlight_supplier_ledger
		WHERE account_id = ${account} AND unit = ${unit} AND id = ${related} AND currency = ${currency} FOR UPDATE` : [];
	if (related && !original) throw conflict('Original receipt unavailable');
	let paid = kind === 'opening' ? 0 : entry.amount;
	let quantity = entry.credits;
	let bonus = entry.bonus;
	let conversion: ReceiptConversion | null = null;
	if (kind === 'opening' || kind === 'void') {
		// Reversed rows cannot block undoing the next active entry.
		const [last] = await sql`SELECT item.id, item.kind FROM octafuse_gateway.moonlight_supplier_ledger item
			WHERE account_id = ${account} AND unit = ${unit} AND item.kind <> 'void' AND NOT EXISTS (
				SELECT 1 FROM octafuse_gateway.moonlight_supplier_ledger WHERE reversal_of = item.id)
			ORDER BY id DESC LIMIT 1`;
		if (kind === 'opening' && last) throw conflict('Opening balance already established');
		if (kind === 'void') {
			if (!last || String(last.id) !== related || last.kind === 'usage') throw conflict('Only the latest active entry can be voided');
			paid = -Number(original.paid);
			quantity = -Number(original.quantity);
			bonus = -Number(original.bonus);
			conversion = voidConversion(original.conversion);
		}
	}
	if (kind === 'refund') {
		if (!supplierRefundKinds.includes(original.kind)) throw conflict('Original receipt unavailable');
		const [used] = await sql`SELECT sum(-item.paid) AS amount, sum(-item.quantity) AS credits, sum(-item.bonus) AS bonus,
			count(*) FILTER (WHERE item.paid <> 0 AND item.conversion IS NULL)::int AS missing_conversion,
			sum(-(item.conversion->>'convertedAmount')::numeric) AS converted
			FROM octafuse_gateway.moonlight_supplier_ledger item WHERE item.related_id = ${related} AND item.kind = 'refund' AND NOT EXISTS (
				SELECT 1 FROM octafuse_gateway.moonlight_supplier_ledger WHERE reversal_of = item.id)`;
		const [voided] = await sql`SELECT id FROM octafuse_gateway.moonlight_supplier_ledger WHERE reversal_of = ${related}`;
		if (voided || roundGatewayMoney(entry.amount + Number(used.amount)) > Number(original.paid) ||
			roundGatewayMoney(entry.credits + Number(used.credits)) > Number(original.quantity) ||
			roundGatewayMoney(entry.bonus + Number(used.bonus)) > Number(original.bonus)) {
			throw conflict('Refund exceeds available original receipt');
		}
		paid = -entry.amount;
		quantity = -entry.credits;
		bonus = -entry.bonus;
		conversion = refundConversion(original.conversion, entry.amount, entry.credits, entry.bonus, Number(used.amount),
			used.missing_conversion ? null : Number(used.converted));
	}
	if (!related) conversion = conversionForReceipt(entry, quote!, expected);
	const delta = roundGatewayMoney(quantity + bonus);
	if ((kind === 'refund' || kind === 'void') && delta < 0 && -delta > Number(wallet.balance)) throw conflict('Insufficient supplier balance');
	const [saved] = await sql`INSERT INTO octafuse_gateway.moonlight_supplier_ledger
		(account_id, unit, kind, actor_id, external_ref, receipt, note, paid, currency, quantity, bonus, valid_until,
		 reversal_of, related_id, order_ref, valid_from, conversion)
		VALUES (${account}, ${unit}, ${kind}, ${actor}, ${ref}, ${JSON.stringify(entry)}::text::jsonb, ${note},
			${paid}, ${currency}, ${quantity}, ${bonus}, ${until}, ${kind === 'void' ? related : null},
			${kind === 'refund' ? related : null}, ${order}, ${from}, ${conversion ? JSON.stringify(conversion) : null}::text::jsonb) RETURNING id`;
	return saved;
}

async function postCash(sql: Transaction, userId: string, actor: string, entry: Receipt, quote: WalletQuote | null, expected: unknown) {
	const { kind, currency, ref, related, note, order } = entry;
	const [user] = await sql`SELECT * FROM octafuse_gateway.users WHERE id = ${userId} FOR UPDATE`;
	if (!user) throw notFound('User not found');
	let { credits, amount, bonus } = entry;
	let unit = quote?.unit ?? null;
	let refund = kind === 'refund';
	let conversion: ReceiptConversion | null;
	if (related) {
		const [original] = await sql`SELECT original.* FROM octafuse_gateway.moonlight_cash_ledger original
			WHERE original.user_id = ${userId} AND original.id = ${related} AND original.currency = ${currency}
			AND NOT original.is_void AND NOT EXISTS (
				SELECT 1 FROM octafuse_gateway.moonlight_cash_ledger WHERE related_id = original.id AND is_void) FOR UPDATE OF original`;
		if (!original) throw conflict('Original receipt unavailable');
		unit = original.unit;
		const [used] = await sql`SELECT count(*)::int AS count, sum(amount) AS amount, sum(credits) AS credits, sum(bonus) AS bonus,
			count(*) FILTER (WHERE payment.amount > 0 AND payment.conversion IS NULL)::int AS missing_conversion,
			sum(-(payment.conversion->>'convertedAmount')::numeric) AS converted
			FROM octafuse_gateway.moonlight_cash_ledger payment WHERE related_id = ${related} AND entry_kind = 'refund' AND NOT is_void AND NOT EXISTS (
				SELECT 1 FROM octafuse_gateway.moonlight_cash_ledger WHERE related_id = payment.id AND is_void)`;
		if (kind === 'void') {
			if (used.count) throw conflict('Void related refunds first');
			refund = original.entry_kind === 'cash_received';
			credits = Number(original.credits);
			amount = Number(original.amount);
			bonus = Number(original.bonus);
			conversion = voidConversion(original.conversion);
		} else {
			if (original.entry_kind !== 'cash_received' || roundGatewayMoney(amount + Number(used.amount)) > Number(original.amount) ||
				roundGatewayMoney(credits + Number(used.credits)) > Number(original.credits) ||
				roundGatewayMoney(bonus + Number(used.bonus)) > Number(original.bonus)) throw conflict('Refund exceeds receipt');
			conversion = refundConversion(original.conversion, amount, credits, bonus, Number(used.amount),
				used.missing_conversion ? null : Number(used.converted));
		}
	} else conversion = conversionForReceipt(entry, quote!, expected);
	// The user balance holds gateway credits. Cash conversion is recorded independently.
	const delta = roundGatewayMoney((refund ? -1 : 1) * (credits + bonus));
	if (related && delta !== 0 && (!quote?.unit || unit !== quote.unit)) {
		throw conflict('Original credits use a different wallet unit', 'WALLET_ORIGINAL_UNIT_CONFLICT');
	}
	const [saved] = await sql`INSERT INTO octafuse_gateway.moonlight_cash_ledger
		(id, user_id, entry_kind, external_ref, actor_id, note, currency, unit, amount, credits, bonus, related_id, is_void, receipt, order_ref, conversion)
		VALUES (gen_random_uuid()::text, ${userId}, ${refund ? 'refund' : 'cash_received'}, ${ref}, ${actor}, ${note},
			${currency}, ${unit}, ${amount}, ${credits}, ${bonus}, ${related}, ${kind === 'void'}, ${JSON.stringify(entry)}::text::jsonb, ${order},
			${conversion ? JSON.stringify(conversion) : null}::text::jsonb) RETURNING id`;
	const before = mapStorageUserToRow({
		id: userId, email: user.email, status: user.status, metadata: user.metadata, rateLimit: user.rate_limit,
		budgetMax: user.budget_max, budgetSpent: user.budget_spent, budgetBase: user.budget_base,
		budgetPeriod: user.budget_period, budgetResetAt: user.budget_reset_at,
		walletGranted: user.wallet_granted, walletSpent: user.wallet_spent, chargedCostFactors: user.charged_cost_factors,
		externalSystem: user.external_system, externalUserId: user.external_user_id, createdAt: user.created_at, updatedAt: user.updated_at,
	});
	const { audit } = buildWalletCreditAuditRow(before, { userId, actorId: actor, amount: delta,
		kind: refund ? 'refund' : 'topup', reason: note, externalRef: ref, source: 'moonlight' }, saved.id);
	await sql`INSERT INTO octafuse_gateway.user_audit_logs
		(id, user_id, event_type, actor_type, actor_id, reason_code, reason_text, source, dedup_key, change_payload,
		 before_user_snapshot, after_user_snapshot, changed_fields, correlation_id)
		VALUES (${saved.id}, ${userId}, 'wallet_credit', 'admin', ${actor}, ${audit.reasonCode ?? null}, ${audit.reasonText ?? null}, 'moonlight',
			${ref}, ${audit.changePayload ?? null}, ${audit.beforeUserSnapshot ?? null}, ${audit.afterUserSnapshot ?? null},
			${audit.changedFields ?? null}, ${saved.id})`;
	const changed = await sql`UPDATE octafuse_gateway.users SET wallet_granted = wallet_granted + ${delta}, updated_at = NOW()
		WHERE id = ${userId} AND (${delta}::numeric >= 0 OR wallet_granted + ${delta} >= wallet_spent) RETURNING id`;
	if (!changed.length) throw conflict('Insufficient user wallet balance');
	return saved;
}

type ReceiptReference = {
	id: string;
	owner: string;
	supplier: boolean;
	unit: string | null;
	receipt: unknown;
	legacy_cash: unknown;
};

function isLegacyReplay(body: Record<string, unknown>, ref: string, prior: ReceiptReference) {
	if (body.order_ref != null || body.valid_from != null || body.credits_mode !== undefined) return false;
	const { supplier, unit, receipt, legacy_cash: legacyCash } = prior;
	if (receipt === null) {
		// Pre-0051 cash rows have zero credits/bonus and no unit, linked entry or validity dates.
		if (!legacyCash || body.valid_until != null || body.quote !== undefined || body.conversion !== undefined ||
			(body.unit !== undefined && body.unit !== unit)) return false;
		return isDeepStrictEqual(legacyCash, {
			kind: required(body.kind, 'kind'), ref,
			note: body.note == null ? null : required(body.note, 'note', 1000),
			amount: money(body.amount), credits: money(body.credits), bonus: money(body.bonus),
			currency: required(body.currency, 'currency', 3), unit,
			related: body.related_id == null ? null : required(body.related_id, 'related_id'),
		});
	}
	if (typeof receipt !== 'object' || 'version' in receipt) return false;
	const kind = required(body.kind, 'kind');
	return isDeepStrictEqual(receipt, {
		kind, ref, note: body.note == null ? null : required(body.note, 'note', 1000),
		amount: money(body.amount), credits: money(body.credits, kind === 'adjust'), bonus: money(body.bonus),
		currency: typeof body.currency === 'string' ? body.currency.trim() : body.currency, unit,
		related: kind === 'void' || (!supplier && kind === 'refund') ? required(body.related_id, 'related_id') : null,
		until: kind === 'package' ? required(body.valid_until, 'valid_until') : null,
	});
}

export async function postReceipt(repos: GatewayRepositories, owner: string, supplier: boolean, actor: string, input: unknown) {
	const { client } = repos;
	if (client.driver !== 'postgres') throw badRequest('PostgreSQL required');
	if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('Invalid entry');
	const body = input as Record<string, unknown>;
	const ref = required(body.external_ref, 'external_ref');
	return client.raw.begin(async sql => {
		await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ref}, 51))`;
		const references = await sql<ReceiptReference[]>`SELECT id::text, account_id AS owner, true AS supplier, receipt, unit, NULL::jsonb AS legacy_cash
			FROM octafuse_gateway.moonlight_supplier_ledger WHERE external_ref = ${ref}
			UNION ALL SELECT id, user_id, false, receipt, unit,
				CASE WHEN receipt IS NULL AND NOT is_void THEN jsonb_build_object(
					'kind', entry_kind, 'ref', external_ref, 'note', note, 'amount', amount,
					'credits', credits, 'bonus', bonus, 'currency', currency, 'unit', unit, 'related', related_id
				) END
			FROM octafuse_gateway.moonlight_cash_ledger WHERE external_ref = ${ref}`;
		const referenceConflict = () => conflict('Receipt reference conflict', 'WALLET_REFERENCE_CONFLICT');
		// Per-ledger unique indexes and the reference lock serialize new writes across both ledgers.
		if (references.length > 1) throw referenceConflict();
		const [prior] = references;
		if (prior && (prior.owner !== owner || prior.supplier !== supplier)) throw referenceConflict();
		let entry: Receipt;
		try {
			if (prior && isLegacyReplay(body, ref, prior)) return { id: prior.id, duplicate: true };
			entry = parseReceipt(body, supplier, ref);
		} catch (error) {
			if (prior) throw referenceConflict();
			throw error;
		}
		if (prior) {
			if (!isDeepStrictEqual(prior.receipt, entry)) throw referenceConflict();
			return { id: prior.id, duplicate: true };
		}
		const quote = entry.related && supplier ? null : await walletQuote(sql, true);
		if (!entry.related && !quote?.unit) throw new AdminServiceError(400, 'Set the wallet billing currency to USD or CNY', 'WALLET_UNIT_REQUIRED');
		// The submitted preview is evidence of confirmation. The server computes the snapshot from business inputs.
		if (body.conversion !== undefined) throw quoteChanged();
		const saved = supplier ? await postSupplier(sql, owner, actor, entry, quote, body.quote) :
			await postCash(sql, owner, actor, entry, quote, body.quote);
		return { id: String(saved.id), duplicate: false };
	});
}

export async function walletOriginals(client: PgClient, owner: string, supplier: boolean, search: string) {
	const exact = search ? required(search, 'original') : null;
	return client.raw.begin('isolation level repeatable read read only', async sql => {
		if (supplier) return sql`WITH active AS (
			SELECT item.*, row_number() OVER (PARTITION BY unit ORDER BY id DESC) AS position
			FROM octafuse_gateway.moonlight_supplier_ledger item WHERE account_id = ${owner} AND kind <> 'void'
			AND NOT EXISTS (SELECT 1 FROM octafuse_gateway.moonlight_supplier_ledger WHERE reversal_of = item.id)
		) SELECT item.id::text, item.kind, item.currency, item.unit, item.created_at, item.conversion, item.order_ref,
			item.paid - COALESCE(used.amount, 0) AS remaining_amount,
			item.quantity - COALESCE(used.credits, 0) AS remaining_credits,
			item.bonus - COALESCE(used.bonus, 0) AS remaining_bonus,
			item.paid AS amount, item.quantity AS credits, item.bonus,
			item.kind IN ('topup', 'package', 'expense') AS can_refund, item.position = 1 AS can_void
			FROM active item LEFT JOIN LATERAL (
				SELECT sum(-r.paid) AS amount, sum(-r.quantity) AS credits, sum(-r.bonus) AS bonus
				FROM octafuse_gateway.moonlight_supplier_ledger r WHERE r.related_id = item.id AND r.kind = 'refund' AND NOT EXISTS (
					SELECT 1 FROM octafuse_gateway.moonlight_supplier_ledger WHERE reversal_of = r.id)
			) used ON true
			WHERE (item.kind IN ('topup', 'package', 'expense') OR (item.kind <> 'usage' AND item.position = 1))
			AND (${exact}::text IS NULL OR item.id::text = ${exact} OR item.order_ref = ${exact}) ORDER BY item.id DESC LIMIT 100`;
		return sql`SELECT item.id, item.entry_kind AS kind, item.currency, item.unit, item.created_at, item.conversion, item.order_ref,
			item.amount - COALESCE(used.amount, 0) AS remaining_amount,
			item.credits - COALESCE(used.credits, 0) AS remaining_credits,
			item.bonus - COALESCE(used.bonus, 0) AS remaining_bonus, item.amount, item.credits, item.bonus,
			item.entry_kind = 'cash_received' AS can_refund, used.count = 0 AS can_void
			FROM octafuse_gateway.moonlight_cash_ledger item LEFT JOIN LATERAL (
				SELECT count(*) AS count, sum(r.amount) AS amount, sum(r.credits) AS credits, sum(r.bonus) AS bonus
				FROM octafuse_gateway.moonlight_cash_ledger r WHERE r.related_id = item.id AND r.entry_kind = 'refund' AND NOT r.is_void AND NOT EXISTS (
					SELECT 1 FROM octafuse_gateway.moonlight_cash_ledger WHERE related_id = r.id AND is_void)
			) used ON true WHERE item.user_id = ${owner} AND NOT item.is_void
			AND NOT EXISTS (SELECT 1 FROM octafuse_gateway.moonlight_cash_ledger WHERE related_id = item.id AND is_void)
			AND (${exact}::text IS NULL OR item.id = ${exact} OR item.order_ref = ${exact}) ORDER BY item.created_at DESC, item.id DESC LIMIT 100`;
	});
}

export async function walletHistory(client: PgClient, owner: string, supplier: boolean, from?: string, until?: string) {
	validatePeriod(from, until);
	return client.raw.begin('isolation level repeatable read read only', async sql => {
		const period = sql`created_at >= ${from || '-infinity'}::timestamptz AND created_at < ${until || 'infinity'}::timestamptz`;
		const quote = await walletQuote(sql);
		if (!supplier) {
			const [user] = await sql`SELECT email, wallet_granted, wallet_spent, wallet_granted - wallet_spent AS balance
				FROM octafuse_gateway.users WHERE id = ${owner}`;
			if (!user) throw notFound('User not found');
			const entries = await sql`SELECT * FROM octafuse_gateway.moonlight_cash_ledger WHERE user_id = ${owner} AND ${period} ORDER BY created_at DESC, id DESC`;
			const usage = await sql`SELECT currency AS unit, sum(user_charge) AS charged, sum(upstream_cost) AS cost,
				sum(user_charge - upstream_cost) AS margin, count(*) FILTER (WHERE upstream_cost IS NULL) AS unknown_costs
				FROM octafuse_gateway.moonlight_settlements WHERE user_id = ${owner}
				AND settled_at >= ${from || '-infinity'}::timestamptz AND settled_at < ${until || 'infinity'}::timestamptz GROUP BY currency`;
			const cash = await sql`SELECT currency, sum(CASE WHEN entry_kind = 'refund' THEN -amount ELSE amount END) AS received_net
				FROM octafuse_gateway.moonlight_cash_ledger WHERE user_id = ${owner} AND ${period} GROUP BY currency`;
			const funding = await sql`SELECT key AS currency, sum(value::numeric) AS consumed
				FROM octafuse_gateway.moonlight_supplier_ledger l JOIN octafuse_gateway.moonlight_settlements s USING(request_id),
				jsonb_each_text(l.funding_cost) WHERE s.user_id = ${owner} AND l.kind = 'usage'
				AND s.settled_at >= ${from || '-infinity'}::timestamptz AND s.settled_at < ${until || 'infinity'}::timestamptz GROUP BY key`;
			const [unknown] = await sql`SELECT count(*) AS unknown_funding FROM octafuse_gateway.moonlight_supplier_ledger l
				JOIN octafuse_gateway.moonlight_settlements s USING(request_id) WHERE s.user_id = ${owner} AND l.kind = 'usage'
				AND (l.funding_basis_unknown OR l.funding_cost IS NULL)
				AND s.settled_at >= ${from || '-infinity'}::timestamptz AND s.settled_at < ${until || 'infinity'}::timestamptz`;
			return { user: { ...user, balance_unit: quote.unit }, entries, usage, cash, funding, quote, unknown_funding: unknown.unknown_funding };
		}
		const [account] = await sql`SELECT account.id, account.name, account.last_discovered_at, account.last_discovery_status,
			discovery.summary->'balance' AS observed FROM octafuse_gateway.moonlight_supplier_accounts account
			LEFT JOIN octafuse_gateway.moonlight_discovery_accounts discovery ON discovery.account_id = account.id WHERE account.id = ${owner}`;
		if (!account) throw notFound('Account not found');
		const wallets = await sql`SELECT wallet.*, CASE WHEN wallet.balance > 0 AND NOT wallet.unknown_basis THEN (
			SELECT jsonb_object_agg(key, round(value::numeric / wallet.balance, 6)) FROM jsonb_each_text(wallet.basis)
		) END AS average_cost, account.last_discovered_at, account.last_discovery_status,
			discovery.summary->'balance' AS observed, CASE WHEN discovery.summary->'balance'->>'unit' = wallet.unit
			THEN (discovery.summary->'balance'->>'value')::numeric - wallet.balance END AS difference
			FROM octafuse_gateway.moonlight_supplier_wallets wallet JOIN octafuse_gateway.moonlight_supplier_accounts account
			ON account.id = wallet.account_id LEFT JOIN octafuse_gateway.moonlight_discovery_accounts discovery USING (account_id)
			WHERE wallet.account_id = ${owner} ORDER BY wallet.unit`;
		const entries = await sql`SELECT item.*, COALESCE(attempt.data->>'resourceName', resource.name) AS resource_name,
			attempt.data->>'keyFingerprint' AS key_fingerprint
			FROM octafuse_gateway.moonlight_supplier_ledger item
			LEFT JOIN octafuse_gateway.moonlight_resources resource ON resource.id = item.resource_id
			LEFT JOIN LATERAL (SELECT s.calculation_snapshot->'attempts'->(item.attempt - 1) AS data
				FROM octafuse_gateway.moonlight_settlements s WHERE s.request_id = item.request_id) attempt ON true
			WHERE item.account_id = ${owner} AND item.created_at >= ${from || '-infinity'}::timestamptz
			AND item.created_at < ${until || 'infinity'}::timestamptz ORDER BY item.id DESC`;
		const cash = await sql`WITH amounts AS (
			SELECT currency, paid AS expense, 0 AS consumed FROM octafuse_gateway.moonlight_supplier_ledger
				WHERE account_id = ${owner} AND kind <> 'usage' AND paid <> 0 AND ${period}
			UNION ALL SELECT key, 0, value::numeric FROM octafuse_gateway.moonlight_supplier_ledger,
				jsonb_each_text(funding_cost) WHERE account_id = ${owner} AND kind = 'usage' AND ${period}
		) SELECT currency, sum(expense) AS supplier_net, sum(consumed) AS consumed FROM amounts GROUP BY currency ORDER BY currency`;
		const [funding] = await sql`SELECT count(*) AS unknown_funding FROM octafuse_gateway.moonlight_supplier_ledger
			WHERE account_id = ${owner} AND kind = 'usage' AND (funding_basis_unknown OR funding_cost IS NULL) AND ${period}`;
		return { account, wallets, entries, quote, cash, unknown_funding: funding.unknown_funding };
	});
}

function validatePeriod(from?: string, until?: string) {
	const start = from ? Date.parse(from) : -Infinity;
	const end = until ? Date.parse(until) : Infinity;
	if (!(start < end)) throw badRequest('Invalid time range');
}

export async function reconciliation(client: PgClient, from?: string, until?: string) {
	validatePeriod(from, until);
	return client.raw.begin('isolation level repeatable read read only', async sql => {
		const period = sql`created_at >= ${from || '-infinity'}::timestamptz AND created_at < ${until || 'infinity'}::timestamptz`;
		const cash = await sql`WITH supplier AS (
			SELECT currency, sum(paid) AS supplier_net,
				sum(paid) FILTER (WHERE kind = 'opening' OR (kind = 'void' AND reversal_of IN (
					SELECT id FROM octafuse_gateway.moonlight_supplier_ledger WHERE kind = 'opening'
				))) AS historical_opening
			FROM octafuse_gateway.moonlight_supplier_ledger WHERE kind <> 'usage' AND paid <> 0 AND ${period} GROUP BY currency
		), receipts AS (
			SELECT currency, sum(CASE WHEN entry_kind = 'refund' THEN -amount ELSE amount END) AS received_net
			FROM octafuse_gateway.moonlight_cash_ledger WHERE ${period} GROUP BY currency
		), funding AS (
			SELECT key AS currency, sum(value::numeric) AS consumed FROM octafuse_gateway.moonlight_supplier_ledger,
				jsonb_each_text(funding_cost) WHERE kind = 'usage' AND ${period} GROUP BY key
		) SELECT currency, COALESCE(supplier_net, 0) AS supplier_net, COALESCE(received_net, 0) AS received_net,
			COALESCE(supplier_net, 0) - COALESCE(received_net, 0) AS net_expense,
			COALESCE(historical_opening, 0) AS historical_opening, COALESCE(consumed, 0) AS consumed
			FROM supplier FULL JOIN receipts USING (currency) FULL JOIN funding USING (currency) ORDER BY currency`;
		const usage = await sql`SELECT currency AS unit, sum(user_charge) AS charged, sum(upstream_cost) AS cost,
			sum(user_charge - upstream_cost) AS margin, count(*) FILTER (WHERE upstream_cost IS NULL) AS unknown_costs
			FROM octafuse_gateway.moonlight_settlements WHERE settled_at >= ${from || '-infinity'}::timestamptz
			AND settled_at < ${until || 'infinity'}::timestamptz GROUP BY currency ORDER BY currency`;
		const credits = await sql`SELECT unit, sum(CASE WHEN entry_kind = 'refund' THEN -credits ELSE credits END) AS granted,
			sum(CASE WHEN entry_kind = 'refund' THEN -bonus ELSE bonus END) AS bonus
			FROM octafuse_gateway.moonlight_cash_ledger WHERE ${period} AND unit IS NOT NULL GROUP BY unit ORDER BY unit`;
		const wallets = await sql`SELECT w.account_id, w.unit, w.balance, a.name, p.name AS site
			FROM octafuse_gateway.moonlight_supplier_wallets w JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = w.account_id
			JOIN octafuse_gateway.providers p ON p.id = a.provider_id ORDER BY p.name, a.name, w.unit`;
		const entries = await sql`SELECT id, user_id AS owner, 'user_ledger' AS ledger_source,
			CASE WHEN is_void THEN 'void' ELSE entry_kind END AS kind, entry_kind AS cash_kind,
			CASE WHEN entry_kind = 'refund' THEN -amount ELSE amount END AS amount, currency,
			CASE WHEN entry_kind = 'refund' THEN -credits ELSE credits END AS credits,
			CASE WHEN entry_kind = 'refund' THEN -bonus ELSE bonus END AS bonus,
			unit, external_ref, created_at, related_id, order_ref, conversion, note,
			CASE WHEN conversion IS NULL THEN 'notRecorded' ELSE 'snapshotRecorded' END AS snapshot_status,
			NULL::timestamptz AS valid_from, NULL::timestamptz AS valid_until
			FROM octafuse_gateway.moonlight_cash_ledger WHERE ${period}
			UNION ALL SELECT id::text, account_id, 'supplier_ledger', kind, NULL, paid, currency, quantity, bonus, unit, external_ref, created_at,
			COALESCE(related_id, reversal_of)::text, order_ref, conversion, note,
			CASE WHEN conversion IS NOT NULL THEN 'snapshotRecorded' WHEN kind = 'adjust' THEN 'snapshotNotApplicable'
				ELSE 'notRecorded' END, valid_from, valid_until
			FROM octafuse_gateway.moonlight_supplier_ledger WHERE kind <> 'usage' AND ${period} ORDER BY created_at DESC`;
		const [funding] = await sql`SELECT count(*) AS unknown_funding FROM octafuse_gateway.moonlight_supplier_ledger
			WHERE kind = 'usage' AND (funding_basis_unknown OR funding_cost IS NULL) AND ${period}`;
		return { cash, usage, credits, wallets, entries, unknown_funding: funding.unknown_funding };
	});
}
