-- DataGhanaNow — Phase 2 Indexes, Immutability Guards & Timestamp Triggers
-- File: database/migrations/0002_indexes_and_constraints.sql
-- Purpose:
--   * Add targeted indexes for Paystack reconciliation, order tracking, admin dashboards, and tombstone lookups.
--   * Enforce append-only immutability on financial/audit tables (audit_logs, deleted_orders, agent_commissions deletes, order_status_history).
--   * Auto-maintain updated_at columns on mutable tables.

BEGIN;

-- ============================================================================
-- 1. PERFORMANCE & LOOKUP INDEXES
-- ============================================================================

-- Customers & Agents
CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_email_lower ON customers (email_lower);
CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_referral_code ON customers (upper(referral_code)) WHERE referral_code IS NOT NULL AND btrim(referral_code) <> '';
CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers (phone_number) WHERE phone_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_customers_is_agent ON customers (is_agent) WHERE is_agent = TRUE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_agents_slug_lower ON agents (lower(agent_slug));

-- Products & Bundles
CREATE INDEX IF NOT EXISTS idx_products_kind_active ON products_bundles (product_kind, network, display_order) WHERE active = TRUE AND deleted = FALSE AND obsolete = FALSE;
CREATE INDEX IF NOT EXISTS idx_products_offer_slug ON products_bundles (offer_slug) WHERE offer_slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_booking_codes_active ON booking_codes (active, expires_at DESC) WHERE active = TRUE;

-- Orders: tracking, admin dashboard, agent dashboard, and Paystack reconciler hot paths
CREATE INDEX IF NOT EXISTS idx_orders_created_at_desc ON orders (created_at DESC) WHERE is_archived = FALSE;
CREATE INDEX IF NOT EXISTS idx_orders_customer_created ON orders (customer_id, created_at DESC) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_email_lower_created ON orders (lower(customer_email), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_phone_created ON orders (customer_phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_recipient_phone ON orders (recipient_phone) WHERE recipient_phone IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_agent_created ON orders (agent_id, created_at DESC) WHERE agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_payment_ref ON orders (payment_reference) WHERE payment_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_paystack_ref ON orders (paystack_reference) WHERE paystack_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_reference ON orders (reference) WHERE reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_logical_id ON orders (logical_order_id) WHERE logical_order_id IS NOT NULL;

-- Partial index specifically designed for the 60s Paystack background reconciler
-- (replaces scanning Firestore orders and eliminates RESOURCE_EXHAUSTED quota issues)
CREATE INDEX IF NOT EXISTS idx_orders_pending_paystack_reconcile
  ON orders (created_at ASC)
  WHERE is_archived = FALSE
    AND payment_status IN ('pending', 'pending_verification', 'unpaid', 'not_verified')
    AND status IN ('pending', 'pending_payment', 'pending_verification', 'unpaid', 'checkout_unpaid')
    AND COALESCE(lower(payment_provider), 'paystack') <> 'moolre'
    AND COALESCE(lower(payment_method), '') NOT IN ('momo_direct', 'momo', 'manual_momo', 'moolre');

-- Agent Orders, eFootball Orders, Booking Code Purchases
CREATE INDEX IF NOT EXISTS idx_agent_orders_agent_created ON agent_orders (agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_orders_payment_ref ON agent_orders (payment_reference) WHERE payment_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_efootball_orders_customer_created ON efootball_orders (customer_id, created_at DESC) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_efootball_orders_created_desc ON efootball_orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_booking_purchases_customer ON booking_code_purchases (customer_id, created_at DESC) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_booking_purchases_payment_ref ON booking_code_purchases (payment_reference) WHERE payment_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stream_access_customer ON stream_access (customer_id, created_at DESC);

-- Payments & Callbacks & Unmatched Queue
CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_reference ON payments (payment_reference);
CREATE INDEX IF NOT EXISTS idx_payments_external_tx ON payments (external_transaction_id) WHERE external_transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_status_created ON payments (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_unmatched_payments_status_created ON unmatched_payments (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_unmatched_payments_ref ON unmatched_payments (payment_reference);
CREATE INDEX IF NOT EXISTS idx_payment_callback_unprocessed ON payment_callback_events (provider, received_at ASC) WHERE processed = FALSE;

-- Wallets, Commissions, Withdrawals, Referrals
CREATE INDEX IF NOT EXISTS idx_wallet_tx_customer_created ON wallet_transactions (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wallet_tx_order_id ON wallet_transactions (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_agent_commissions_agent_created ON agent_commissions (agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_commissions_status ON agent_commissions (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_profit_requests_agent_created ON profit_requests (agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_profit_requests_pending ON profit_requests (created_at ASC) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_referrals_referrer_created ON referrals (referrer_uid, created_at DESC);

-- History, Tombstones, Audit & Support
CREATE INDEX IF NOT EXISTS idx_order_status_history_order_created ON order_status_history (order_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_order_id ON audit_logs (order_id, created_at DESC) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_desc ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deleted_orders_order_id ON deleted_orders (order_id);
CREATE INDEX IF NOT EXISTS idx_deleted_orders_tombstone_keys_gin ON deleted_orders USING GIN (tombstone_keys);
CREATE INDEX IF NOT EXISTS idx_complaints_status_created ON support_complaints (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_complaints_customer ON support_complaints (customer_id, created_at DESC) WHERE customer_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_complaints_idempotency_key ON support_complaints (idempotency_key) WHERE idempotency_key IS NOT NULL AND btrim(idempotency_key) <> '';
CREATE INDEX IF NOT EXISTS idx_support_messages_status_created ON support_messages (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_downloads_downloaded_desc ON app_downloads (downloaded_at DESC);

-- ============================================================================
-- 2. IMMUTABILITY & UPDATED_AT TRIGGERS
-- ============================================================================

CREATE OR REPLACE FUNCTION fn_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_prevent_delete()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Deletion from immutable financial/audit table % is forbidden.', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_prevent_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Modification or deletion on append-only table % is forbidden.', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

-- Immutable append-only tables (no UPDATE or DELETE allowed)
DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_mutation();

DROP TRIGGER IF EXISTS trg_deleted_orders_immutable ON deleted_orders;
CREATE TRIGGER trg_deleted_orders_immutable
  BEFORE UPDATE OR DELETE ON deleted_orders
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_mutation();

DROP TRIGGER IF EXISTS trg_order_status_history_immutable ON order_status_history;
CREATE TRIGGER trg_order_status_history_immutable
  BEFORE UPDATE OR DELETE ON order_status_history
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_mutation();

-- Commission ledger & unmatched payments allow status transitions (e.g. credited -> reversed) but NEVER deletion
DROP TRIGGER IF EXISTS trg_agent_commissions_no_delete ON agent_commissions;
CREATE TRIGGER trg_agent_commissions_no_delete
  BEFORE DELETE ON agent_commissions
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_delete();

DROP TRIGGER IF EXISTS trg_unmatched_payments_no_delete ON unmatched_payments;
CREATE TRIGGER trg_unmatched_payments_no_delete
  BEFORE DELETE ON unmatched_payments
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_delete();

DROP TRIGGER IF EXISTS trg_wallet_transactions_no_delete ON wallet_transactions;
CREATE TRIGGER trg_wallet_transactions_no_delete
  BEFORE DELETE ON wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_delete();

-- Automatically maintain updated_at on mutable tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'customers',
    'wallet_balances',
    'agents',
    'products_bundles',
    'agent_bundle_prices',
    'booking_codes',
    'orders',
    'agent_orders',
    'efootball_orders',
    'booking_code_purchases',
    'stream_access',
    'payments',
    'unmatched_payments',
    'wallet_transactions',
    'agent_commissions',
    'profit_requests',
    'referrals',
    'service_availability',
    'app_settings',
    'support_complaints'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_updated_at ON %I;', tbl, tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_%I_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();',
      tbl,
      tbl
    );
  END LOOP;
END;
$$;

INSERT INTO schema_migrations (version, description)
VALUES ('0002_indexes_and_constraints', 'Add performance indexes (including reconciler partial index), immutability guards, and updated_at triggers')
ON CONFLICT (version) DO NOTHING;

COMMIT;
