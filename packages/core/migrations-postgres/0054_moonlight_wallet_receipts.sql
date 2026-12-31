SET search_path TO octafuse_gateway, public;

ALTER TABLE moonlight_supplier_wallets ADD COLUMN unknown_basis BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE moonlight_supplier_ledger
  ADD COLUMN related_id BIGINT REFERENCES moonlight_supplier_ledger(id),
  ADD COLUMN valid_from TIMESTAMPTZ,
  ADD COLUMN order_ref TEXT,
  ADD COLUMN conversion JSONB,
  ADD COLUMN unknown_basis_after BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN funding_basis_unknown BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CHECK (valid_from IS NULL OR (valid_until IS NOT NULL AND valid_until > valid_from));
CREATE INDEX moonlight_supplier_related ON moonlight_supplier_ledger(related_id) WHERE related_id IS NOT NULL;
CREATE UNIQUE INDEX moonlight_supplier_order ON moonlight_supplier_ledger(account_id, order_ref) WHERE order_ref IS NOT NULL;
ALTER TABLE moonlight_cash_ledger ADD COLUMN order_ref TEXT, ADD COLUMN conversion JSONB;
CREATE UNIQUE INDEX moonlight_cash_order ON moonlight_cash_ledger(user_id, order_ref) WHERE order_ref IS NOT NULL;

-- Purchases with recorded paid amounts already have a verifiable original-currency basis.
-- A legacy opening with quantity and no recorded cost remains unknown until that pool is depleted.
WITH periods AS (
  SELECT l.id, l.account_id, l.unit, l.balance_after, l.kind, l.paid, l.quantity, l.bonus, l.funding_cost,
    reversal.id IS NOT NULL AS reversed,
    count(*) FILTER (WHERE l.balance_after <= 0 AND reversal.id IS NULL) OVER wallet_order AS period
  FROM moonlight_supplier_ledger l LEFT JOIN moonlight_supplier_ledger reversal ON reversal.reversal_of = l.id
  WINDOW wallet_order AS (PARTITION BY l.account_id, l.unit ORDER BY l.id)
), basis_status AS (
  SELECT id, account_id, unit, kind, funding_cost,
    balance_after > 0 AND bool_or(kind = 'opening' AND paid = 0 AND quantity + bonus > 0 AND NOT reversed)
      OVER (PARTITION BY account_id, unit, period ORDER BY id) AS unknown_after
  FROM periods
), state AS (
  SELECT id, kind, funding_cost, unknown_after,
    lag(unknown_after, 1, FALSE) OVER (PARTITION BY account_id, unit ORDER BY id) AS unknown_before
  FROM basis_status
)
UPDATE moonlight_supplier_ledger l SET unknown_basis_after = s.unknown_after,
    funding_basis_unknown = s.kind = 'usage' AND (s.unknown_before OR s.funding_cost IS NULL)
  FROM state s WHERE l.id = s.id AND (s.unknown_after OR (s.kind = 'usage' AND (s.unknown_before OR s.funding_cost IS NULL)));

UPDATE moonlight_supplier_wallets w SET unknown_basis = w.balance > 0 AND COALESCE((
  SELECT l.unknown_basis_after FROM moonlight_supplier_ledger l
    WHERE l.account_id = w.account_id AND l.unit = w.unit ORDER BY l.id DESC LIMIT 1
), TRUE) WHERE w.balance > 0;

ALTER TABLE moonlight_supplier_ledger DROP CONSTRAINT moonlight_supplier_ledger_bonus_check,
  ADD CHECK (kind = 'void' OR (kind = 'refund' AND bonus <= 0) OR (kind <> 'refund' AND bonus >= 0));

-- One reservation per reference. Preexisting collisions remain readable and the API rejects their replay.
CREATE TABLE moonlight_wallet_references (external_ref TEXT PRIMARY KEY);
INSERT INTO moonlight_wallet_references (external_ref)
  SELECT external_ref FROM moonlight_supplier_ledger WHERE external_ref IS NOT NULL
  UNION SELECT external_ref FROM moonlight_cash_ledger WHERE external_ref IS NOT NULL;

CREATE FUNCTION moonlight_check_wallet_reference() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.external_ref IS NOT DISTINCT FROM OLD.external_ref THEN RETURN NEW; END IF;
  IF NEW.external_ref IS NULL THEN RETURN NEW; END IF;
  INSERT INTO octafuse_gateway.moonlight_wallet_references (external_ref) VALUES (NEW.external_ref);
  RETURN NEW;
END;
$$;
CREATE TRIGGER moonlight_claim_supplier_reference BEFORE INSERT OR UPDATE OF external_ref ON moonlight_supplier_ledger
  FOR EACH ROW EXECUTE FUNCTION moonlight_check_wallet_reference();
CREATE TRIGGER moonlight_claim_cash_reference BEFORE INSERT OR UPDATE OF external_ref ON moonlight_cash_ledger
  FOR EACH ROW EXECUTE FUNCTION moonlight_check_wallet_reference();

CREATE OR REPLACE FUNCTION moonlight_post_supplier_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  wallet octafuse_gateway.moonlight_supplier_wallets;
  previous octafuse_gateway.moonlight_supplier_ledger;
  fraction NUMERIC;
  delta NUMERIC;
BEGIN
  SELECT * INTO STRICT wallet FROM octafuse_gateway.moonlight_supplier_wallets
    WHERE account_id = NEW.account_id AND unit = NEW.unit FOR UPDATE;
  delta := NEW.quantity + NEW.bonus;
  NEW.balance_after := wallet.balance + delta;
  NEW.basis_after := wallet.basis;
  NEW.unknown_basis_after := wallet.unknown_basis;
  IF NEW.kind = 'void' THEN
    SELECT * INTO previous FROM octafuse_gateway.moonlight_supplier_ledger
      WHERE account_id = NEW.account_id AND unit = NEW.unit AND id < NEW.reversal_of ORDER BY id DESC LIMIT 1;
    NEW.basis_after := COALESCE(previous.basis_after, '{}'::jsonb);
    NEW.unknown_basis_after := COALESCE(previous.unknown_basis_after, FALSE);
  ELSIF delta < 0 THEN
    IF wallet.balance > 0 THEN
      fraction := LEAST(1, -delta / wallet.balance);
      SELECT COALESCE(jsonb_object_agg(key, ROUND(value::numeric * fraction, 6)), '{}'),
             COALESCE(jsonb_object_agg(key, value::numeric - ROUND(value::numeric * fraction, 6)), '{}')
        INTO NEW.funding_cost, NEW.basis_after FROM jsonb_each_text(wallet.basis);
    END IF;
    IF NEW.balance_after < 0 THEN NEW.funding_cost := NULL; END IF;
    NEW.funding_basis_unknown := wallet.unknown_basis OR NEW.funding_cost IS NULL;
    IF NEW.balance_after <= 0 THEN NEW.unknown_basis_after := FALSE; END IF;
  ELSIF NEW.kind = 'opening' AND NEW.receipt ? 'openingCost' THEN
    NEW.unknown_basis_after := NEW.receipt->'openingCost' = 'null'::jsonb;
    IF NOT NEW.unknown_basis_after THEN
      NEW.basis_after := jsonb_build_object(NEW.currency, (NEW.receipt->>'openingCost')::numeric);
    END IF;
  ELSIF NEW.paid > 0 AND NEW.kind <> 'expense' THEN
    NEW.basis_after := wallet.basis || jsonb_build_object(NEW.currency,
      COALESCE((wallet.basis->>NEW.currency)::numeric, 0) + NEW.paid);
  END IF;
  UPDATE octafuse_gateway.moonlight_supplier_wallets SET balance = NEW.balance_after, basis = NEW.basis_after,
      unknown_basis = NEW.unknown_basis_after WHERE account_id = NEW.account_id AND unit = NEW.unit;
  RETURN NEW;
END;
$$;
