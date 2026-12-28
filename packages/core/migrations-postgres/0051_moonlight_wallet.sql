SET search_path TO octafuse_gateway, public;

ALTER TABLE moonlight_cash_ledger
  ADD COLUMN receipt JSONB,
  ADD COLUMN unit TEXT,
  ADD COLUMN credits NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (credits >= 0),
  ADD COLUMN bonus NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (bonus >= 0),
  ADD COLUMN related_id TEXT REFERENCES moonlight_cash_ledger(id),
  ADD COLUMN is_void BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX moonlight_one_cash_void ON moonlight_cash_ledger(related_id) WHERE is_void;
CREATE INDEX moonlight_cash_related ON moonlight_cash_ledger(related_id);

CREATE TABLE moonlight_supplier_wallets (
  account_id TEXT REFERENCES moonlight_supplier_accounts(id) ON DELETE RESTRICT,
  unit TEXT NOT NULL,
  balance NUMERIC(24,6) NOT NULL DEFAULT 0,
  basis JSONB NOT NULL DEFAULT '{}',
  PRIMARY KEY (account_id, unit)
);

CREATE TABLE moonlight_supplier_ledger (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id TEXT NOT NULL,
  unit TEXT NOT NULL,
  FOREIGN KEY (account_id, unit) REFERENCES moonlight_supplier_wallets(account_id, unit),
  kind TEXT NOT NULL CHECK (kind IN ('opening','topup','package','expense','adjust','refund','void','usage')),
  external_ref TEXT UNIQUE,
  receipt JSONB,
  request_id TEXT,
  attempt INTEGER,
  resource_id TEXT,
  quantity NUMERIC(18,6) NOT NULL,
  bonus NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (bonus >= 0),
  paid NUMERIC(18,6) NOT NULL DEFAULT 0,
  currency TEXT,
  valid_until TIMESTAMPTZ,
  actor_id TEXT,
  note TEXT,
  reversal_of BIGINT UNIQUE REFERENCES moonlight_supplier_ledger(id),
  balance_after NUMERIC(24,6) NOT NULL,
  basis_after JSONB NOT NULL,
  funding_cost JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (request_id, attempt),
  CHECK ((kind = 'usage' AND request_id IS NOT NULL AND attempt IS NOT NULL AND resource_id IS NOT NULL)
    OR (kind <> 'usage' AND external_ref IS NOT NULL AND actor_id IS NOT NULL AND currency IS NOT NULL))
);
CREATE INDEX moonlight_supplier_history ON moonlight_supplier_ledger(account_id, unit, id DESC);

CREATE FUNCTION moonlight_post_supplier_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  wallet octafuse_gateway.moonlight_supplier_wallets;
  previous octafuse_gateway.moonlight_supplier_ledger;
  fraction NUMERIC;
BEGIN
  SELECT * INTO STRICT wallet FROM octafuse_gateway.moonlight_supplier_wallets
    WHERE account_id = NEW.account_id AND unit = NEW.unit FOR UPDATE;
  NEW.balance_after := wallet.balance + NEW.quantity + NEW.bonus;
  NEW.basis_after := wallet.basis;
  IF NEW.kind = 'void' THEN
    SELECT * INTO previous FROM octafuse_gateway.moonlight_supplier_ledger
      WHERE account_id = NEW.account_id AND unit = NEW.unit AND id < NEW.reversal_of ORDER BY id DESC LIMIT 1;
    NEW.basis_after := COALESCE(previous.basis_after, '{}'::jsonb);
  ELSIF NEW.quantity < 0 THEN
    IF wallet.balance > 0 THEN
      fraction := LEAST(1, -NEW.quantity / wallet.balance);
      SELECT COALESCE(jsonb_object_agg(key, ROUND(value::numeric * fraction, 6)), '{}'),
             COALESCE(jsonb_object_agg(key, value::numeric - ROUND(value::numeric * fraction, 6)), '{}')
        INTO NEW.funding_cost, NEW.basis_after FROM jsonb_each_text(wallet.basis);
    END IF;
    IF NEW.balance_after < 0 THEN NEW.funding_cost := NULL; END IF;
  ELSIF NEW.paid > 0 AND NEW.kind <> 'expense' THEN
    NEW.basis_after := wallet.basis || jsonb_build_object(NEW.currency,
      COALESCE((wallet.basis->>NEW.currency)::numeric, 0) + NEW.paid);
  END IF;
  UPDATE octafuse_gateway.moonlight_supplier_wallets SET balance = NEW.balance_after, basis = NEW.basis_after
    WHERE account_id = NEW.account_id AND unit = NEW.unit;
  RETURN NEW;
END;
$$;
CREATE TRIGGER moonlight_post_entry BEFORE INSERT ON moonlight_supplier_ledger
  FOR EACH ROW EXECUTE FUNCTION moonlight_post_supplier_entry();

CREATE FUNCTION moonlight_post_attempt_costs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM account_id FROM octafuse_gateway.moonlight_supplier_wallets
    WHERE unit = NEW.currency AND account_id IN (
      SELECT item->>'supplierAccountId' FROM jsonb_array_elements(NEW.calculation_snapshot->'attempts') item
    ) ORDER BY account_id FOR UPDATE;
  INSERT INTO octafuse_gateway.moonlight_supplier_ledger
    (account_id, unit, kind, request_id, attempt, resource_id, quantity)
  SELECT wallet.account_id, wallet.unit, 'usage', NEW.request_id, ordinal, item->>'resourceId', -(item->>'cost')::numeric
    FROM jsonb_array_elements(NEW.calculation_snapshot->'attempts') WITH ORDINALITY AS attempts(item, ordinal)
    JOIN octafuse_gateway.moonlight_supplier_wallets wallet
      ON wallet.account_id = item->>'supplierAccountId' AND wallet.unit = NEW.currency
    WHERE (item->>'cost')::numeric > 0
    ORDER BY wallet.account_id, ordinal;
  RETURN NEW;
END;
$$;
CREATE TRIGGER moonlight_settle_wallet AFTER INSERT ON moonlight_settlements
  FOR EACH ROW EXECUTE FUNCTION moonlight_post_attempt_costs();
