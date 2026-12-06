-- BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
-- Additive only: new ln_* tables and functions. No existing table, trigger or
-- function is altered, so this is safe to apply to the shared bitpos schema.
SET search_path=bitpos,public;

-- One LNbits wallet per merchant. Only the public wallet id is stored here;
-- the invoice/read key lives in the private LN wallets file outside the DB.
CREATE TABLE ln_merchant_wallets(
 merchant_id uuid PRIMARY KEY REFERENCES merchants,
 wallet_id text NOT NULL CHECK(wallet_id ~ '^[0-9a-f]{32}$'),
 enabled boolean NOT NULL DEFAULT false,
 max_invoice_sat bigint NOT NULL DEFAULT 40000 CHECK(max_invoice_sat BETWEEN 1 AND 10000000),
 version int NOT NULL DEFAULT 1,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- A BOLT11 invoice issued for one order. Amounts are integers only.
-- fiat_* is the server quote that was converted; rate_* is the frozen BTC price.
CREATE TABLE ln_invoices(
 merchant_id uuid NOT NULL,
 id uuid NOT NULL DEFAULT gen_random_uuid(),
 order_id uuid NOT NULL,
 order_version int NOT NULL,
 idempotency_key text NOT NULL CHECK(octet_length(idempotency_key) BETWEEN 1 AND 128),
 wallet_id text NOT NULL CHECK(wallet_id ~ '^[0-9a-f]{32}$'),
 payment_hash text NOT NULL UNIQUE CHECK(payment_hash ~ '^[0-9a-f]{64}$'),
 bolt11 text NOT NULL CHECK(bolt11 ~ '^ln(bc|tb|bcrt)[0-9a-z]+$' AND octet_length(bolt11)<=4096),
 amount_sat bigint NOT NULL CHECK(amount_sat>0),
 fiat_currency text NOT NULL CHECK(fiat_currency IN ('THB','USD','USDG')),
 fiat_decimals smallint NOT NULL CHECK(fiat_decimals BETWEEN 0 AND 6),
 fiat_total_minor numeric(20,0) NOT NULL CHECK(fiat_total_minor>0),
 rate_fiat_minor_per_btc numeric(30,0) NOT NULL CHECK(rate_fiat_minor_per_btc>0),
 rate_sources jsonb NOT NULL,
 rate_observed_at timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','PAID','LATE_PAID','EXPIRED')),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 paid_at timestamptz,
 verified_amount_msat bigint,
 last_checked_at timestamptz,
 check_failures int NOT NULL DEFAULT 0,
 PRIMARY KEY(merchant_id,id),
 UNIQUE(merchant_id,order_id,idempotency_key),
 FOREIGN KEY(merchant_id,order_id) REFERENCES orders(merchant_id,id),
 CHECK(expires_at>created_at),
 CHECK((status IN ('PAID','LATE_PAID'))=(paid_at IS NOT NULL AND verified_amount_msat IS NOT NULL)),
 CHECK(verified_amount_msat IS NULL OR verified_amount_msat=amount_sat*1000)
);
CREATE UNIQUE INDEX ln_one_pending_invoice ON ln_invoices(merchant_id,order_id) WHERE status='PENDING';
CREATE UNIQUE INDEX ln_one_paid_invoice ON ln_invoices(merchant_id,order_id) WHERE status IN ('PAID','LATE_PAID');
CREATE INDEX ln_pending_due ON ln_invoices(status,last_checked_at) WHERE status='PENDING';

-- Settlement evidence: exactly one row per paid invoice (dedupes every effect).
CREATE TABLE ln_payments(
 merchant_id uuid NOT NULL,
 id uuid NOT NULL DEFAULT gen_random_uuid(),
 order_id uuid NOT NULL,
 invoice_id uuid NOT NULL,
 payment_hash text NOT NULL UNIQUE,
 amount_sat bigint NOT NULL CHECK(amount_sat>0),
 state text NOT NULL CHECK(state IN ('SETTLED','RECOVERY')),
 verified_via text NOT NULL CHECK(verified_via IN ('status_poll','webhook','worker')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(merchant_id,id),
 UNIQUE(merchant_id,invoice_id),
 FOREIGN KEY(merchant_id,invoice_id) REFERENCES ln_invoices(merchant_id,id),
 FOREIGN KEY(merchant_id,order_id) REFERENCES orders(merchant_id,id)
);

CREATE FUNCTION ln_immutable_payment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'IMMUTABLE_PAYMENT_EVIDENCE' USING ERRCODE='23514'; END $$;
CREATE TRIGGER ln_immutable_payments BEFORE UPDATE OR DELETE ON ln_payments FOR EACH ROW EXECUTE FUNCTION ln_immutable_payment();

-- Invoice facts never change after issue; only lifecycle columns may move,
-- and a paid invoice never returns to pending or expired.
CREATE FUNCTION ln_invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'IMMUTABLE_PAYMENT_EVIDENCE' USING ERRCODE='23514'; END IF;
 IF (NEW.merchant_id,NEW.id,NEW.order_id,NEW.order_version,NEW.idempotency_key,NEW.wallet_id,NEW.payment_hash,NEW.bolt11,NEW.amount_sat,
     NEW.fiat_currency,NEW.fiat_decimals,NEW.fiat_total_minor,NEW.rate_fiat_minor_per_btc,NEW.rate_sources,NEW.rate_observed_at,NEW.expires_at,NEW.created_at)
    IS DISTINCT FROM
    (OLD.merchant_id,OLD.id,OLD.order_id,OLD.order_version,OLD.idempotency_key,OLD.wallet_id,OLD.payment_hash,OLD.bolt11,OLD.amount_sat,
     OLD.fiat_currency,OLD.fiat_decimals,OLD.fiat_total_minor,OLD.rate_fiat_minor_per_btc,OLD.rate_sources,OLD.rate_observed_at,OLD.expires_at,OLD.created_at) THEN
  RAISE EXCEPTION 'IMMUTABLE_PAYMENT_EVIDENCE' USING ERRCODE='23514';
 END IF;
 IF OLD.status IN ('PAID','LATE_PAID') AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.paid_at IS DISTINCT FROM OLD.paid_at OR NEW.verified_amount_msat IS DISTINCT FROM OLD.verified_amount_msat) THEN
  RAISE EXCEPTION 'IMMUTABLE_PAYMENT_EVIDENCE' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER ln_invoice_guard BEFORE UPDATE OR DELETE ON ln_invoices FOR EACH ROW EXECUTE FUNCTION ln_invoice_guard();

ALTER TABLE ln_merchant_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE ln_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE ln_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_access ON ln_merchant_wallets FOR ALL TO bitpos_app USING(merchant_id::text=current_setting('bitpos.merchant',true)) WITH CHECK(merchant_id::text=current_setting('bitpos.merchant',true));
CREATE POLICY tenant_access ON ln_invoices FOR ALL TO bitpos_app USING(merchant_id::text=current_setting('bitpos.merchant',true)) WITH CHECK(merchant_id::text=current_setting('bitpos.merchant',true));
CREATE POLICY tenant_access ON ln_payments FOR ALL TO bitpos_app USING(merchant_id::text=current_setting('bitpos.merchant',true)) WITH CHECK(merchant_id::text=current_setting('bitpos.merchant',true));
GRANT SELECT,INSERT,UPDATE ON ln_merchant_wallets,ln_invoices TO bitpos_app;
GRANT SELECT,INSERT ON ln_payments TO bitpos_app;

-- Cross-tenant work list for the worker: pending invoices that are due for a
-- status check (never more often than every 3 s), oldest first.
CREATE FUNCTION ln_work_queue() RETURNS TABLE(merchant_id uuid,invoice_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=bitpos,pg_temp AS $$
 SELECT i.merchant_id,i.id FROM bitpos.ln_invoices i
 WHERE i.status='PENDING' AND (i.last_checked_at IS NULL OR i.last_checked_at<clock_timestamp()-interval '3 seconds')
 ORDER BY i.last_checked_at NULLS FIRST,i.created_at LIMIT 200
$$;
REVOKE ALL ON FUNCTION ln_work_queue() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ln_work_queue() TO bitpos_app;

-- Webhook lookup: resolve a payment hash to its merchant without a tenant context.
CREATE FUNCTION ln_resolve_invoice(p_hash text) RETURNS TABLE(merchant_id uuid,invoice_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=bitpos,pg_temp AS $$
 SELECT i.merchant_id,i.id FROM bitpos.ln_invoices i WHERE i.payment_hash=p_hash
$$;
REVOKE ALL ON FUNCTION ln_resolve_invoice(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ln_resolve_invoice(text) TO bitpos_app;
