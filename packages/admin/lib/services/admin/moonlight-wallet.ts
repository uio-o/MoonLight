import { buildWalletCreditAuditRow, mapStorageUserToRow, roundGatewayMoney, type GatewayRepositories } from '@octafuse/core';
import { badRequest, conflict, notFound } from './errors';
import { readModelCatalogPricingConfig } from './models-service';

type PgClient = Extract<GatewayRepositories['client'], { driver: 'postgres' }>;
type Transaction = Parameters<Parameters<PgClient['raw']['begin']>[1]>[0];

function required(value: unknown, field: string, limit = 160) {
	if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) throw badRequest('Invalid ' + field);
	return value.trim();
}

function money(value: unknown, signed = false) {
	if (value === undefined) return 0;
	if (typeof value !== 'number' || !Number.isFinite(value) || (!signed && value < 0) ||
		Math.abs(value) >= 1e9 || roundGatewayMoney(value) !== value) throw badRequest('Invalid amount or precision');
	return value;
}

function parseReceipt(input: unknown, supplier: boolean, unit: string) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('Invalid entry');
	const body = input as Record<string, unknown>;
	const kind = required(body.kind, 'kind');
	const allowed = supplier ? ['opening', 'package', 'topup', 'expense', 'adjust', 'refund', 'void'] : ['cash_received', 'refund', 'void'];
	if (!allowed.includes(kind)) throw badRequest('Invalid entry kind');
	const ref = required(body.external_ref, 'external_ref');
	const note = body.note == null ? null : required(body.note, 'note', 1000);
	const amount = money(body.amount);
	const credits = money(body.credits, kind === 'adjust');
	const bonus = money(body.bonus);
	const currency = required(body.currency, 'currency', 3);
	if (!/^[A-Z]{3}$/.test(currency)) throw badRequest('Invalid currency');
	const related = kind === 'void' || (!supplier && kind === 'refund') ? required(body.related_id, 'related_id') : null;
	if (kind === 'void') {
		if (amount || credits || bonus) throw badRequest('Void amounts are derived from the original');
	} else if (!amount && !credits && !bonus) throw badRequest('Empty receipt');
	if (kind === 'adjust' && (!note || amount || bonus)) throw badRequest('Adjustment requires credits and a note');
	if (kind === 'expense' && (credits || bonus)) throw badRequest('Expense cannot grant credit');
	if (supplier && kind === 'refund' && bonus) throw badRequest('Invalid supplier refund');
	if (supplier && ['topup', 'package', 'opening'].includes(kind) && !(credits + bonus)) throw badRequest('Missing credits');
	const until = kind === 'package' ? required(body.valid_until, 'valid_until') : null;
	if (until && !Number.isFinite(Date.parse(until))) throw badRequest('Invalid expiration');
	return { kind, ref, note, amount, credits, bonus, currency, unit, related, until };
}

type Receipt = ReturnType<typeof parseReceipt>;

async function postSupplier(sql: Transaction, account: string, actor: string, entry: Receipt) {
	const { kind, ref, note, currency, unit, related, until } = entry;
	const [owner] = await sql`SELECT id FROM octafuse_gateway.moonlight_supplier_accounts WHERE id = ${account} FOR KEY SHARE`;
	if (!owner) throw notFound('Account not found');
	await sql`INSERT INTO octafuse_gateway.moonlight_supplier_wallets(account_id, unit) VALUES (${account}, ${unit}) ON CONFLICT DO NOTHING`;
	const [wallet] = await sql`SELECT balance FROM octafuse_gateway.moonlight_supplier_wallets
		WHERE account_id = ${account} AND unit = ${unit} FOR UPDATE`;
	const [last] = await sql`SELECT * FROM octafuse_gateway.moonlight_supplier_ledger
		WHERE account_id = ${account} AND unit = ${unit} ORDER BY id DESC LIMIT 1`;
	if (kind === 'opening' && last) throw conflict('Opening balance already established');
	let paid = kind === 'refund' ? -entry.amount : entry.amount;
	let quantity = kind === 'refund' ? -entry.credits : entry.credits;
	if (kind === 'void') {
		if (!last || String(last.id) !== related || last.currency !== currency || ['usage', 'void'].includes(last.kind)) {
			throw conflict('Only the latest unconsumed purchase or adjustment can be voided');
		}
		paid = -Number(last.paid);
		quantity = -roundGatewayMoney(Number(last.quantity) + Number(last.bonus));
	}
	if (kind === 'refund' && -quantity > Number(wallet.balance)) throw conflict('Insufficient supplier balance');
	const [saved] = await sql`INSERT INTO octafuse_gateway.moonlight_supplier_ledger
		(account_id, unit, kind, actor_id, external_ref, receipt, note, paid, currency, quantity, bonus, valid_until, reversal_of)
		VALUES (${account}, ${unit}, ${kind}, ${actor}, ${ref}, ${JSON.stringify(entry)}::text::jsonb, ${note},
			${paid}, ${currency}, ${quantity}, ${entry.bonus}, ${until}, ${related}) RETURNING id`;
	return saved;
}

async function postCash(sql: Transaction, userId: string, actor: string, entry: Receipt) {
	const { kind, currency, unit, ref, related, note } = entry;
	const [user] = await sql`SELECT * FROM octafuse_gateway.users WHERE id = ${userId} FOR UPDATE`;
	if (!user) throw notFound('User not found');
	let { credits, amount, bonus } = entry;
	let refund = kind === 'refund';
	if (related) {
		const [original] = await sql`SELECT original.* FROM octafuse_gateway.moonlight_cash_ledger original
			WHERE original.user_id = ${userId} AND original.id = ${related} AND original.currency = ${currency}
			AND original.unit = ${unit} AND NOT original.is_void AND NOT EXISTS (
				SELECT 1 FROM octafuse_gateway.moonlight_cash_ledger WHERE related_id = original.id AND is_void)`;
		if (!original) throw conflict('Original receipt unavailable');
		const [used] = await sql`SELECT count(*)::int AS count, sum(amount) AS amount, sum(credits) AS credits, sum(bonus) AS bonus
			FROM octafuse_gateway.moonlight_cash_ledger payment WHERE related_id = ${related} AND NOT is_void AND NOT EXISTS (
				SELECT 1 FROM octafuse_gateway.moonlight_cash_ledger WHERE related_id = payment.id AND is_void)`;
		if (kind === 'void') {
			if (used.count) throw conflict('Void related refunds first');
			refund = original.entry_kind === 'cash_received';
			credits = Number(original.credits);
			amount = Number(original.amount);
			bonus = Number(original.bonus);
		} else if (original.entry_kind !== 'cash_received' || roundGatewayMoney(amount + Number(used.amount)) > Number(original.amount) ||
			roundGatewayMoney(credits + Number(used.credits)) > Number(original.credits) ||
			roundGatewayMoney(bonus + Number(used.bonus)) > Number(original.bonus)) throw conflict('Refund exceeds receipt');
	}
	const delta = roundGatewayMoney((refund ? -1 : 1) * (credits + bonus));
	const [saved] = await sql`INSERT INTO octafuse_gateway.moonlight_cash_ledger
		(id, user_id, entry_kind, external_ref, actor_id, note, currency, unit, amount, credits, bonus, related_id, is_void, receipt)
		VALUES (gen_random_uuid()::text, ${userId}, ${refund ? 'refund' : 'cash_received'}, ${ref}, ${actor}, ${note},
			${currency}, ${unit}, ${amount}, ${credits}, ${bonus}, ${related}, ${kind === 'void'}, ${JSON.stringify(entry)}::text::jsonb) RETURNING id`;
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

export async function postReceipt(repos: GatewayRepositories, owner: string, supplier: boolean, actor: string, body: unknown) {
	const { client } = repos;
	if (client.driver !== 'postgres') throw badRequest('PostgreSQL required');
	const { billing } = await readModelCatalogPricingConfig(repos);
	const entry = parseReceipt(body, supplier, billing);
	return client.raw.begin(async sql => {
		await sql`SELECT pg_advisory_xact_lock(hashtextextended(${entry.ref}, 51))`;
		const [prior] = await sql`SELECT id::text, account_id AS owner, true AS supplier, receipt = ${JSON.stringify(entry)}::text::jsonb AS matches
			FROM octafuse_gateway.moonlight_supplier_ledger WHERE external_ref = ${entry.ref}
			UNION ALL SELECT id, user_id, false, receipt = ${JSON.stringify(entry)}::text::jsonb
			FROM octafuse_gateway.moonlight_cash_ledger WHERE external_ref = ${entry.ref}`;
		if (prior) {
			if (prior.owner !== owner || prior.supplier !== supplier || !prior.matches) throw conflict('Receipt reference conflict', 'WALLET_REFERENCE_CONFLICT');
			return { id: prior.id, duplicate: true };
		}
		const saved = supplier ? await postSupplier(sql, owner, actor, entry) : await postCash(sql, owner, actor, entry);
		return { id: String(saved.id), duplicate: false };
	});
}

export async function walletHistory(client: PgClient, owner: string, supplier: boolean, from?: string, until?: string) {
	validatePeriod(from, until);
	return client.raw.begin('isolation level repeatable read read only', async sql => {
		const period = sql`created_at >= ${from ?? '-infinity'}::timestamptz AND created_at < ${until ?? 'infinity'}::timestamptz`;
		if (!supplier) {
			const [user] = await sql`SELECT wallet_granted, wallet_spent, wallet_granted - wallet_spent AS balance
				FROM octafuse_gateway.users WHERE id = ${owner}`;
			if (!user) throw notFound('User not found');
			const entries = await sql`SELECT * FROM octafuse_gateway.moonlight_cash_ledger WHERE user_id = ${owner} AND ${period} ORDER BY created_at DESC`;
			const usage = await sql`SELECT currency AS unit, sum(user_charge) AS charged, sum(upstream_cost) AS cost,
				sum(user_charge - upstream_cost) AS margin, count(*) FILTER (WHERE upstream_cost IS NULL) AS unknown_costs
				FROM octafuse_gateway.moonlight_settlements WHERE user_id = ${owner}
				AND settled_at >= ${from ?? '-infinity'}::timestamptz AND settled_at < ${until ?? 'infinity'}::timestamptz GROUP BY currency`;
			const cash = await sql`SELECT currency, sum(CASE WHEN entry_kind = 'refund' THEN -amount ELSE amount END) AS received_net
				FROM octafuse_gateway.moonlight_cash_ledger WHERE user_id = ${owner} AND ${period} GROUP BY currency`;
			const funding = await sql`SELECT key AS currency, sum(value::numeric) AS consumed
				FROM octafuse_gateway.moonlight_supplier_ledger l JOIN octafuse_gateway.moonlight_settlements s USING(request_id),
				jsonb_each_text(l.funding_cost) WHERE s.user_id = ${owner} AND l.kind = 'usage'
				AND s.settled_at >= ${from ?? '-infinity'}::timestamptz AND s.settled_at < ${until ?? 'infinity'}::timestamptz GROUP BY key`;
			return { user, entries, usage, cash, funding };
		}
		const wallets = await sql`SELECT wallet.*, account.last_discovered_at, account.last_discovery_status,
			discovery.summary->'balance' AS observed, CASE WHEN discovery.summary->'balance'->>'unit' = wallet.unit
			THEN (discovery.summary->'balance'->>'value')::numeric - wallet.balance END AS difference
			FROM octafuse_gateway.moonlight_supplier_wallets wallet JOIN octafuse_gateway.moonlight_supplier_accounts account
			ON account.id = wallet.account_id LEFT JOIN octafuse_gateway.moonlight_discovery_accounts discovery USING (account_id)
			WHERE wallet.account_id = ${owner}`;
		const entries = await sql`SELECT * FROM octafuse_gateway.moonlight_supplier_ledger WHERE account_id = ${owner} AND ${period} ORDER BY id DESC`;
		return { wallets, entries };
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
		const period = sql`created_at >= ${from ?? '-infinity'}::timestamptz AND created_at < ${until ?? 'infinity'}::timestamptz`;
		const cash = await sql`WITH amounts AS (
			SELECT currency, paid AS expense, 0 AS income, 0 AS consumed FROM octafuse_gateway.moonlight_supplier_ledger
				WHERE kind <> 'usage' AND ${period}
			UNION ALL SELECT currency, 0, CASE WHEN entry_kind = 'refund' THEN -amount ELSE amount END, 0
				FROM octafuse_gateway.moonlight_cash_ledger WHERE ${period}
			UNION ALL SELECT key, 0, 0, value::numeric FROM octafuse_gateway.moonlight_supplier_ledger,
				jsonb_each_text(funding_cost) WHERE kind = 'usage' AND ${period}
		) SELECT currency, sum(expense) AS supplier_net, sum(income) AS received_net, sum(expense - income) AS net_expense,
			sum(consumed) AS consumed FROM amounts GROUP BY currency ORDER BY currency`;
		const usage = await sql`SELECT currency AS unit, sum(user_charge) AS charged, sum(upstream_cost) AS cost,
			sum(user_charge - upstream_cost) AS margin, count(*) FILTER (WHERE upstream_cost IS NULL) AS unknown_costs
			FROM octafuse_gateway.moonlight_settlements WHERE settled_at >= ${from ?? '-infinity'}::timestamptz
			AND settled_at < ${until ?? 'infinity'}::timestamptz GROUP BY currency ORDER BY currency`;
		const credits = await sql`SELECT unit, sum(CASE WHEN entry_kind = 'refund' THEN -credits ELSE credits END) AS granted,
			sum(CASE WHEN entry_kind = 'refund' THEN -bonus ELSE bonus END) AS bonus
			FROM octafuse_gateway.moonlight_cash_ledger WHERE ${period} AND unit IS NOT NULL GROUP BY unit ORDER BY unit`;
		const wallets = await sql`SELECT w.account_id, w.unit, w.balance, a.name, p.name AS site
			FROM octafuse_gateway.moonlight_supplier_wallets w JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = w.account_id
			JOIN octafuse_gateway.providers p ON p.id = a.provider_id ORDER BY p.name, a.name, w.unit`;
		const entries = await sql`SELECT user_id AS owner, entry_kind AS kind, amount, currency, credits, bonus, unit, external_ref, created_at
			FROM octafuse_gateway.moonlight_cash_ledger WHERE ${period}
			UNION ALL SELECT account_id, kind, paid, currency, quantity, bonus, unit, external_ref, created_at
			FROM octafuse_gateway.moonlight_supplier_ledger WHERE kind <> 'usage' AND ${period} ORDER BY created_at DESC`;
		return { cash, usage, credits, wallets, entries };
	});
}
