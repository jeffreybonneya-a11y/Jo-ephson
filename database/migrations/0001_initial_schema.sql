-- DataGhanaNow — Phase 2 Neon PostgreSQL Schema Migration
-- File: database/migrations/0001_initial_schema.sql
-- Purpose: Establish the relational schema corresponding to existing Firebase Firestore collections.
-- IMPORTANT:
--   * Do NOT run directly against production before validating on an isolated Neon dev branch.
--   * All monetary fields use exact NUMERIC(14,2) (and BIGINT pesewas where gateway-exact integers apply).
--   * Zero floating-point types (REAL / DOUBLE PRECISION / FLOAT) are used anywhere in this schema.
--   * Existing Firestore document IDs, payment references, timestamps (TIMESTAMPTZ), and status strings are preserved.

BEGIN;

-- Track applied schema migrations cleanly
CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 1. CUSTOMERS (mirrors Firestore: users/{userId})
-- ============================================================================
CREATE TABLE IF NOT EXISTS customers (
  id                            TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  email                         TEXT NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
  email_lower                   TEXT GENERATED ALWAYS AS (lower(btrim(email))) STORED,
  full_name                     TEXT NOT NULL CHECK (char_length(full_name) BETWEEN 1 AND 200),
  display_name                  TEXT,
  username                      TEXT,
  phone_number                  TEXT CHECK (phone_number IS NULL OR char_length(phone_number) <= 32),
  role                          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  is_agent                      BOOLEAN NOT NULL DEFAULT FALSE,
  photo_url                     TEXT,
  auth_provider                 TEXT,
  provider_id                   TEXT,
  topup_reference               TEXT,
  referral_code                 TEXT,
  referred_by                   TEXT,
  referral_count                INTEGER NOT NULL DEFAULT 0 CHECK (referral_count >= 0),
  manual_unlock_by              TEXT,
  manual_unlock_at              TIMESTAMPTZ,
  manual_unlock_order_id        TEXT,
  manual_unlock_payment_bypassed BOOLEAN NOT NULL DEFAULT FALSE,
  manual_relock_by              TEXT,
  manual_relock_at              TIMESTAMPTZ,
  metadata                      JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_login_at                 TIMESTAMPTZ,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 2. WALLET BALANCES (normalized from users/{userId}.walletBalance)
--    Separate table isolates mutable balances for row-level locking (SELECT ... FOR UPDATE).
-- ============================================================================
CREATE TABLE IF NOT EXISTS wallet_balances (
  customer_id     TEXT PRIMARY KEY REFERENCES customers(id) ON DELETE RESTRICT,
  currency        TEXT NOT NULL DEFAULT 'GHS' CHECK (currency = 'GHS'),
  balance         NUMERIC(14,2) NOT NULL DEFAULT 0.00 CHECK (balance >= 0.00),
  balance_pesewas BIGINT NOT NULL DEFAULT 0 CHECK (balance_pesewas >= 0),
  version         BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_wallet_balance_pesewas_sync
    CHECK (balance_pesewas = ROUND(balance * 100)::BIGINT)
);

-- ============================================================================
-- 3. AGENTS & PUBLIC STOREFRONTS (mirrors Firestore: agents/{id} & agent_stores/{id})
-- ============================================================================
CREATE TABLE IF NOT EXISTS agents (
  id                     TEXT PRIMARY KEY REFERENCES customers(id) ON DELETE RESTRICT,
  agent_name             TEXT NOT NULL CHECK (char_length(agent_name) BETWEEN 1 AND 120),
  agent_slug             TEXT NOT NULL CHECK (agent_slug ~ '^[a-zA-Z0-9_-]{1,100}$'),
  momo_name              TEXT NOT NULL CHECK (char_length(momo_name) BETWEEN 1 AND 120),
  momo_number            TEXT NOT NULL CHECK (char_length(momo_number) BETWEEN 10 AND 20),
  profit_balance         NUMERIC(14,2) NOT NULL DEFAULT 0.00 CHECK (profit_balance >= 0.00),
  profit_balance_pesewas BIGINT NOT NULL DEFAULT 0 CHECK (profit_balance_pesewas >= 0),
  currency               TEXT NOT NULL DEFAULT 'GHS' CHECK (currency = 'GHS'),
  store_public_active    BOOLEAN NOT NULL DEFAULT TRUE,
  balance_version        BIGINT NOT NULL DEFAULT 1 CHECK (balance_version >= 1),
  metadata               JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_agent_profit_pesewas_sync
    CHECK (profit_balance_pesewas = ROUND(profit_balance * 100)::BIGINT)
);

-- ============================================================================
-- 4. PRODUCTS & BUNDLES (mirrors bundles/{id}, efootballProducts/{id}, pc games)
-- ============================================================================
CREATE TABLE IF NOT EXISTS products_bundles (
  id               TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  product_kind     TEXT NOT NULL DEFAULT 'data_bundle'
                   CHECK (product_kind IN ('data_bundle', 'efootball_coin', 'pc_game', 'results_checker', 'airtime', 'stream', 'other')),
  name             TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 240),
  data_amount      TEXT,
  network          TEXT NOT NULL CHECK (char_length(network) BETWEEN 1 AND 80),
  category         TEXT,
  package_type     TEXT,
  offer_slug       TEXT,
  external_plan_id TEXT,
  coin_amount      INTEGER CHECK (coin_amount IS NULL OR coin_amount >= 0),
  platform         TEXT CHECK (platform IS NULL OR char_length(platform) <= 40),
  platform_label   TEXT,
  price            NUMERIC(14,2) NOT NULL CHECK (price >= 0.00),
  wholesale_price  NUMERIC(14,2) CHECK (wholesale_price IS NULL OR wholesale_price >= 0.00),
  currency         TEXT NOT NULL DEFAULT 'GHS' CHECK (char_length(currency) BETWEEN 3 AND 8),
  display_order    INTEGER NOT NULL DEFAULT 0,
  description      TEXT,
  image_url        TEXT,
  badge            TEXT,
  active           BOOLEAN NOT NULL DEFAULT TRUE,
  deleted          BOOLEAN NOT NULL DEFAULT FALSE,
  obsolete         BOOLEAN NOT NULL DEFAULT FALSE,
  status           TEXT NOT NULL DEFAULT 'active',
  metadata         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Normalized per-agent custom storefront prices (mirrors agents.prices & agent_stores.prices maps)
CREATE TABLE IF NOT EXISTS agent_bundle_prices (
  agent_id     TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  bundle_id    TEXT NOT NULL REFERENCES products_bundles(id) ON DELETE RESTRICT,
  custom_price NUMERIC(14,2) NOT NULL CHECK (custom_price > 0.00),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agent_id, bundle_id)
);

-- Betting booking codes catalog (mirrors booking_codes/{codeId})
CREATE TABLE IF NOT EXISTS booking_codes (
  id                TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  title             TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 240),
  bookmaker         TEXT NOT NULL CHECK (char_length(bookmaker) BETWEEN 1 AND 100),
  code              TEXT NOT NULL CHECK (char_length(code) BETWEEN 1 AND 128),
  odds              NUMERIC(10,2) NOT NULL CHECK (odds > 0.00),
  price             NUMERIC(14,2) NOT NULL CHECK (price >= 0.00),
  currency          TEXT NOT NULL DEFAULT 'GHS' CHECK (char_length(currency) BETWEEN 3 AND 8),
  active            BOOLEAN NOT NULL DEFAULT TRUE,
  category          TEXT,
  sport             TEXT,
  preview_image_url TEXT,
  description       TEXT,
  total_purchases   INTEGER NOT NULL DEFAULT 0 CHECK (total_purchases >= 0),
  expires_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 5. ORDERS (mirrors Firestore: orders/{orderId})
--    Preserves guest orders (user_id nullable; guest_user_id retains 'guest_*' string),
--    all legacy reference aliases, optimistic concurrency ms, and commission flags.
-- ============================================================================
CREATE TABLE IF NOT EXISTS orders (
  id                         TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  logical_order_id           TEXT,
  reference                  TEXT,
  payment_reference          TEXT,
  paystack_reference         TEXT,
  verified_payment_reference TEXT,
  moolre_reference           TEXT,
  external_transaction_id    TEXT,
  external_order_id          TEXT,
  order_access_token         TEXT,

  -- Customer & Agent links (guest orders keep customer_id NULL and store guest_user_id)
  customer_id                TEXT REFERENCES customers(id) ON DELETE SET NULL,
  raw_user_id                TEXT,
  customer_name              TEXT,
  customer_email             TEXT NOT NULL CHECK (char_length(customer_email) BETWEEN 3 AND 254),
  customer_phone             TEXT NOT NULL CHECK (char_length(customer_phone) BETWEEN 1 AND 40),
  recipient_phone            TEXT,
  recipient_username         TEXT,
  agent_id                   TEXT REFERENCES agents(id) ON DELETE SET NULL,
  agent_name                 TEXT,
  is_agent_order             BOOLEAN NOT NULL DEFAULT FALSE,
  referred_by                TEXT,

  -- Product & Service descriptors
  bundle_id                  TEXT REFERENCES products_bundles(id) ON DELETE SET NULL,
  order_type                 TEXT,
  type_category              TEXT CHECK (type_category IS NULL OR type_category IN ('data', 'stream', 'system')),
  service_type               TEXT,
  network                    TEXT NOT NULL,
  bundle                     TEXT NOT NULL,
  exam_type                  TEXT,
  quantity                   INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),

  -- Exact monetary columns (no floating point)
  base_price                 NUMERIC(14,2) CHECK (base_price IS NULL OR base_price >= 0.00),
  wholesale_price            NUMERIC(14,2) CHECK (wholesale_price IS NULL OR wholesale_price >= 0.00),
  agent_price                NUMERIC(14,2) CHECK (agent_price IS NULL OR agent_price >= 0.00),
  agent_profit               NUMERIC(14,2) CHECK (agent_profit IS NULL OR agent_profit >= 0.00),
  hidden_fee                 NUMERIC(14,2) NOT NULL DEFAULT 0.00 CHECK (hidden_fee >= 0.00),
  fast_delivery              BOOLEAN NOT NULL DEFAULT FALSE,
  fast_delivery_fee          NUMERIC(14,2) NOT NULL DEFAULT 0.00 CHECK (fast_delivery_fee >= 0.00),
  fast_delivery_type         TEXT,
  amount                     NUMERIC(14,2) NOT NULL CHECK (amount >= 0.00),
  final_price                NUMERIC(14,2) CHECK (final_price IS NULL OR final_price >= 0.00),
  amount_paid                NUMERIC(14,2) CHECK (amount_paid IS NULL OR amount_paid >= 0.00),
  currency                   TEXT NOT NULL DEFAULT 'GHS' CHECK (char_length(currency) BETWEEN 3 AND 8),

  -- Separated lifecycle statuses (preserves all existing Firestore status values)
  status                     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
                               'pending', 'pending_payment', 'pending_verification', 'unpaid', 'checkout_unpaid',
                               'paid', 'success', 'successful', 'processing', 'accepted', 'delivered', 'completed',
                               'declined', 'failed', 'cancelled', 'requires_review', 'archived', 'deleted'
                             )),
  payment_status             TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN (
                               'pending', 'pending_verification', 'unpaid', 'not_verified',
                               'success', 'successful', 'paid', 'failed', 'reversed',
                               'cancelled', 'abandoned', 'requires_review'
                             )),
  fulfillment_status         TEXT,
  admin_status               TEXT,
  stream_type                TEXT CHECK (stream_type IS NULL OR stream_type IN ('live', 'onetime')),
  stream_status              TEXT CHECK (stream_status IS NULL OR stream_status IN ('pending', 'pending_approval', 'approved', 'rejected')),

  -- Payment gateway verification flags
  payment_method             TEXT,
  payment_provider           TEXT,
  momo_ref_code              TEXT,
  momo_number                TEXT,
  momo_sent_clicked          BOOLEAN NOT NULL DEFAULT FALSE,
  user_confirmed_at          TIMESTAMPTZ,
  verified_by_backend        BOOLEAN NOT NULL DEFAULT FALSE,
  verified_by_webhook        BOOLEAN NOT NULL DEFAULT FALSE,
  verified_by_reconciler     BOOLEAN NOT NULL DEFAULT FALSE,
  payment_review_required    BOOLEAN NOT NULL DEFAULT FALSE,
  payment_review_reason      TEXT,
  failure_reason             TEXT,
  payment_timestamp          TIMESTAMPTZ,

  -- Commission accounting flags (always coordinated atomically with agent_commissions & agents)
  profit_credited            BOOLEAN NOT NULL DEFAULT FALSE,
  profit_awarded             BOOLEAN NOT NULL DEFAULT FALSE,
  profit_credited_amount     NUMERIC(14,2) CHECK (profit_credited_amount IS NULL OR profit_credited_amount >= 0.00),
  profit_credited_at         TIMESTAMPTZ,
  profit_credited_by         TEXT,
  profit_reverted_at         TIMESTAMPTZ,
  profit_reverted_by         TEXT,
  commission_ledger_id       TEXT,

  -- Manual Agent Unlock audit fields
  manual_agent_unlock        BOOLEAN NOT NULL DEFAULT FALSE,
  manual_unlock_by           TEXT,
  manual_unlock_at           TIMESTAMPTZ,
  manual_unlock_payment_bypassed BOOLEAN NOT NULL DEFAULT FALSE,
  manual_relock_by           TEXT,
  manual_relock_at           TIMESTAMPTZ,

  -- Fulfillment & vertical-specific fields
  fc_user_id                 TEXT,
  fc_username                TEXT,
  voucher_code               TEXT,
  pin                        TEXT,
  serial_number              TEXT,
  notes                      TEXT,
  delivery_notes             TEXT,
  admin_notes                TEXT,
  external_response          TEXT,
  reported_to_admin          BOOLEAN NOT NULL DEFAULT FALSE,
  agent_report_reason        TEXT,
  fulfilled_at               TIMESTAMPTZ,
  fulfilled_by               TEXT,
  fulfillment_updated_at_ms  BIGINT NOT NULL DEFAULT 0 CHECK (fulfillment_updated_at_ms >= 0),

  -- Archiving metadata (soft-archive only; eligible unpaid orders are hard-deleted with a tombstone)
  is_archived                BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at                TIMESTAMPTZ,
  archived_by                TEXT,
  archive_reason             TEXT,
  previous_status            TEXT,
  previous_payment_status    TEXT,

  updated_by                 TEXT,
  metadata                   JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Agent store order mirror (mirrors Firestore: agent_orders/{orderId})
CREATE TABLE IF NOT EXISTS agent_orders (
  id                        TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  order_id                  TEXT REFERENCES orders(id) ON DELETE CASCADE,
  agent_id                  TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  payment_reference         TEXT,
  customer_details          JSONB NOT NULL DEFAULT '{}'::jsonb,
  wholesale_price           NUMERIC(14,2) NOT NULL CHECK (wholesale_price >= 0.00),
  agent_price               NUMERIC(14,2) NOT NULL CHECK (agent_price >= 0.00),
  profit                    NUMERIC(14,2) NOT NULL,
  status                    TEXT NOT NULL DEFAULT 'pending',
  payment_status            TEXT NOT NULL DEFAULT 'pending',
  fulfillment_status        TEXT,
  admin_status              TEXT,
  profit_credited           BOOLEAN NOT NULL DEFAULT FALSE,
  profit_awarded            BOOLEAN NOT NULL DEFAULT FALSE,
  profit_credited_amount    NUMERIC(14,2),
  profit_credited_at        TIMESTAMPTZ,
  profit_reverted_at        TIMESTAMPTZ,
  commission_ledger_id      TEXT,
  fulfillment_updated_at_ms BIGINT NOT NULL DEFAULT 0,
  is_archived               BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at               TIMESTAMPTZ,
  archived_by               TEXT,
  archive_reason            TEXT,
  previous_status           TEXT,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- eFootball coin order details (mirrors Firestore: efootballOrders/{orderId})
CREATE TABLE IF NOT EXISTS efootball_orders (
  id                  TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  order_id            TEXT REFERENCES orders(id) ON DELETE CASCADE,
  customer_id         TEXT REFERENCES customers(id) ON DELETE SET NULL,
  raw_customer_id     TEXT,
  customer_name       TEXT,
  customer_email      TEXT NOT NULL,
  customer_phone      TEXT,
  product_id          TEXT REFERENCES products_bundles(id) ON DELETE SET NULL,
  product_name        TEXT,
  coin_amount         INTEGER NOT NULL CHECK (coin_amount > 0),
  platform            TEXT,
  konami_id           TEXT NOT NULL,
  amount              NUMERIC(14,2) NOT NULL CHECK (amount >= 0.00),
  currency            TEXT NOT NULL DEFAULT 'GHS',
  payment_status      TEXT NOT NULL DEFAULT 'pending',
  fulfillment_status  TEXT,
  status              TEXT NOT NULL DEFAULT 'pending',
  paystack_reference  TEXT,
  fulfillment_updated_at_ms BIGINT NOT NULL DEFAULT 0,
  metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Booking code purchases/orders (mirrors booking_code_orders & booking_code_purchases)
CREATE TABLE IF NOT EXISTS booking_code_purchases (
  id                TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  order_id          TEXT REFERENCES orders(id) ON DELETE SET NULL,
  booking_code_id   TEXT REFERENCES booking_codes(id) ON DELETE RESTRICT,
  customer_id       TEXT REFERENCES customers(id) ON DELETE SET NULL,
  customer_email    TEXT,
  customer_phone    TEXT,
  title             TEXT,
  bookmaker         TEXT,
  code              TEXT NOT NULL,
  odds              NUMERIC(10,2),
  price             NUMERIC(14,2) NOT NULL CHECK (price >= 0.00),
  currency          TEXT NOT NULL DEFAULT 'GHS',
  payment_reference TEXT,
  payment_status    TEXT NOT NULL DEFAULT 'pending',
  status            TEXT NOT NULL DEFAULT 'pending',
  source_collection TEXT NOT NULL DEFAULT 'booking_code_purchases'
                    CHECK (source_collection IN ('booking_code_purchases', 'booking_code_orders')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Football stream access (mirrors Firestore: streamAccess/{accessId})
CREATE TABLE IF NOT EXISTS stream_access (
  id             TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  customer_id    TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  user_name      TEXT NOT NULL,
  user_email     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'revoked')),
  reference_code TEXT NOT NULL,
  amount_paid    NUMERIC(14,2) NOT NULL CHECK (amount_paid >= 0.00),
  currency       TEXT NOT NULL DEFAULT 'GHS',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 6. PAYMENTS & CALLBACK DEDUPLICATION
--    Dedicated relational financial records (supports late/unmatched payments too).
-- ============================================================================
CREATE TABLE IF NOT EXISTS payments (
  id                      TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  order_id                TEXT REFERENCES orders(id) ON DELETE SET NULL,
  provider                TEXT NOT NULL CHECK (provider IN ('paystack', 'moolre', 'wallet', 'manual_momo', 'other')),
  payment_reference       TEXT NOT NULL CHECK (char_length(payment_reference) BETWEEN 1 AND 160),
  external_transaction_id TEXT,
  expected_amount         NUMERIC(14,2) CHECK (expected_amount IS NULL OR expected_amount >= 0.00),
  amount_paid             NUMERIC(14,2) CHECK (amount_paid IS NULL OR amount_paid >= 0.00),
  expected_pesewas        BIGINT CHECK (expected_pesewas IS NULL OR expected_pesewas >= 0),
  paid_pesewas            BIGINT CHECK (paid_pesewas IS NULL OR paid_pesewas >= 0),
  currency                TEXT NOT NULL DEFAULT 'GHS' CHECK (char_length(currency) BETWEEN 3 AND 8),
  status                  TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'success', 'failed', 'reversed', 'abandoned', 'requires_review')),
  channel                 TEXT,
  source                  TEXT NOT NULL DEFAULT 'checkout'
                          CHECK (source IN ('checkout', 'webhook', 'reconciler', 'verify_payment', 'payment_status_sync', 'moolre_callback')),
  verified_by_backend     BOOLEAN NOT NULL DEFAULT FALSE,
  customer_email          TEXT,
  customer_phone          TEXT,
  gateway_response        TEXT,
  failure_reason          TEXT,
  gateway_payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
  paid_at                 TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_payments_provider_reference UNIQUE (provider, payment_reference)
);

-- Durable webhook/callback idempotency table (mirrors moolre_callback_events & Paystack events)
CREATE TABLE IF NOT EXISTS payment_callback_events (
  provider          TEXT NOT NULL CHECK (provider IN ('paystack', 'moolre')),
  event_id          TEXT NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 200),
  event_type        TEXT,
  code              TEXT,
  payment_reference TEXT,
  payload_sha256    TEXT,
  processed         BOOLEAN NOT NULL DEFAULT FALSE,
  processing_result TEXT,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at      TIMESTAMPTZ,
  PRIMARY KEY (provider, event_id)
);

-- Distributed lease lock table (optional SQL replacement for Firestore moolre_locks)
CREATE TABLE IF NOT EXISTS payment_locks (
  order_id       TEXT PRIMARY KEY CHECK (char_length(order_id) BETWEEN 1 AND 128),
  owner          TEXT NOT NULL,
  generation     BIGINT NOT NULL DEFAULT 1,
  acquired_at_ms BIGINT NOT NULL,
  expires_at_ms  BIGINT NOT NULL
);

-- Unmatched payments review queue (mirrors Firestore: unmatched_payments/{paymentId})
-- Note: Deliberately has NO FK to orders because orders were permanently deleted.
CREATE TABLE IF NOT EXISTS unmatched_payments (
  id                TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  order_id          TEXT NOT NULL,
  payment_reference TEXT NOT NULL,
  amount_paid       NUMERIC(14,2) CHECK (amount_paid IS NULL OR amount_paid >= 0.00),
  paid_pesewas      BIGINT CHECK (paid_pesewas IS NULL OR paid_pesewas >= 0),
  currency          TEXT NOT NULL DEFAULT 'GHS' CHECK (char_length(currency) BETWEEN 3 AND 16),
  payment_timestamp TIMESTAMPTZ,
  customer_email    TEXT,
  customer_phone    TEXT,
  channel           TEXT,
  source            TEXT NOT NULL CHECK (source IN ('webhook', 'reconciler', 'verify_payment', 'payment_status_sync')),
  status            TEXT NOT NULL DEFAULT 'requires_review' CHECK (status IN ('requires_review', 'resolved', 'refunded')),
  reason            TEXT NOT NULL,
  resolved_by       TEXT,
  resolved_at       TIMESTAMPTZ,
  resolution_note   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 7. WALLET TRANSACTIONS (mirrors Firestore: wallet_transactions/{txId})
-- ============================================================================
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id             TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  customer_id    TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  order_id       TEXT REFERENCES orders(id) ON DELETE SET NULL,
  amount         NUMERIC(14,2) NOT NULL CHECK (amount > 0.00),
  amount_pesewas BIGINT NOT NULL CHECK (amount_pesewas > 0),
  currency       TEXT NOT NULL DEFAULT 'GHS' CHECK (currency = 'GHS'),
  tx_type        TEXT NOT NULL CHECK (tx_type IN ('topup', 'purchase', 'refund', 'adjustment')),
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'success', 'failed', 'reversed')),
  reference      TEXT NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 160),
  balance_before NUMERIC(14,2) CHECK (balance_before IS NULL OR balance_before >= 0.00),
  balance_after  NUMERIC(14,2) CHECK (balance_after IS NULL OR balance_after >= 0.00),
  description    TEXT,
  metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_wallet_tx_pesewas_sync
    CHECK (amount_pesewas = ROUND(amount * 100)::BIGINT),
  CONSTRAINT uq_wallet_transactions_reference UNIQUE (reference)
);

-- ============================================================================
-- 8. AGENT COMMISSIONS LEDGER (mirrors Firestore: agent_commissions/{orderId})
--    Deterministic key = order_id guarantees at-most-once atomic commission crediting.
-- ============================================================================
CREATE TABLE IF NOT EXISTS agent_commissions (
  id                TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  order_id          TEXT NOT NULL UNIQUE,
  agent_id          TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  amount            NUMERIC(14,2) NOT NULL CHECK (amount > 0.00),
  amount_pesewas    BIGINT NOT NULL CHECK (amount_pesewas > 0),
  currency          TEXT NOT NULL DEFAULT 'GHS' CHECK (currency = 'GHS'),
  status            TEXT NOT NULL CHECK (status IN ('credited', 'reversed')),
  credit_count      INTEGER NOT NULL DEFAULT 1 CHECK (credit_count >= 1),
  payment_reference TEXT NOT NULL DEFAULT '',
  credited_at       TIMESTAMPTZ,
  credited_by       TEXT,
  reversed_amount   NUMERIC(14,2) CHECK (reversed_amount IS NULL OR reversed_amount >= 0.00),
  reversed_at       TIMESTAMPTZ,
  reversed_by       TEXT,
  legacy_reverted   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_agent_commissions_id_matches_order CHECK (id = order_id),
  CONSTRAINT chk_agent_commissions_pesewas_sync
    CHECK (amount_pesewas = ROUND(amount * 100)::BIGINT)
);

-- Agent profit withdrawal requests (mirrors Firestore: profit_requests/{requestId})
CREATE TABLE IF NOT EXISTS profit_requests (
  id                TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  agent_id          TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  agent_name        TEXT,
  momo_name         TEXT,
  momo_number       TEXT,
  withdrawal_amount NUMERIC(14,2) NOT NULL CHECK (withdrawal_amount > 0.00),
  currency          TEXT NOT NULL DEFAULT 'GHS' CHECK (currency = 'GHS'),
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'Seen', 'approved', 'paid', 'rejected')),
  processed_by      TEXT,
  processed_at      TIMESTAMPTZ,
  notes             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Referrals (mirrors Firestore: referrals/ref_{referrerUid}_{purchaserUid})
CREATE TABLE IF NOT EXISTS referrals (
  id               TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 260),
  referrer_uid     TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  referrer_code    TEXT NOT NULL,
  purchaser_uid    TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  purchaser_email  TEXT,
  purchaser_name   TEXT,
  order_id         TEXT REFERENCES orders(id) ON DELETE SET NULL,
  order_amount     NUMERIC(14,2) NOT NULL DEFAULT 0.00 CHECK (order_amount >= 0.00),
  bundle           TEXT,
  status           TEXT NOT NULL DEFAULT 'successful',
  reward_earned    BOOLEAN NOT NULL DEFAULT TRUE,
  reward_delivered BOOLEAN NOT NULL DEFAULT FALSE,
  reward_status    TEXT NOT NULL DEFAULT 'pending_delivery',
  delivered_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_referrals_not_self CHECK (referrer_uid <> purchaser_uid),
  CONSTRAINT uq_referrals_pair UNIQUE (referrer_uid, purchaser_uid)
);

-- ============================================================================
-- 9. SERVICE AVAILABILITY & APPLICATION SETTINGS
-- ============================================================================
-- Mirrors Firestore: service_status/{serviceId}
CREATE TABLE IF NOT EXISTS service_availability (
  service_id   TEXT PRIMARY KEY CHECK (service_id IN (
                 'mtn', 'airteltigo', 'telecel', 'checkers', 'booking_codes', 'game_coins', 'pc_games'
               )),
  service_name TEXT NOT NULL,
  description  TEXT,
  status       TEXT NOT NULL DEFAULT 'in_stock' CHECK (status IN ('in_stock', 'out_of_stock')),
  updated_by   TEXT,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Mirrors Firestore: settings/{settingId}
-- Covers: agent_store, airtime, announcement, branding, christmas, efootball_cover,
--         fast_delivery, free_data, hidden_charges, payment_methods, referral_promo, results_checker
CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY CHECK (char_length(setting_key) BETWEEN 1 AND 128),
  value       JSONB NOT NULL DEFAULT '{}'::jsonb,
  description TEXT,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 10. ORDER HISTORY, TOMBSTONES, AUDIT LOGS & SUPPORT
-- ============================================================================
-- Append-only history of every order status / payment status transition
CREATE TABLE IF NOT EXISTS order_status_history (
  id                      BIGSERIAL PRIMARY KEY,
  order_id                TEXT NOT NULL,
  event_type              TEXT NOT NULL CHECK (event_type IN (
                            'created', 'payment_updated', 'status_updated',
                            'commission_credited', 'commission_reversed',
                            'manual_agent_unlock_grant', 'manual_agent_unlock_relock',
                            'archived', 'deleted', 'note'
                          )),
  previous_status         TEXT,
  new_status              TEXT,
  previous_payment_status TEXT,
  new_payment_status      TEXT,
  actor_type              TEXT NOT NULL DEFAULT 'system' CHECK (actor_type IN ('system', 'customer', 'agent', 'admin', 'webhook', 'reconciler')),
  actor_email             TEXT,
  actor_uid               TEXT,
  reason                  TEXT,
  metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Immutable admin audit log (mirrors Firestore: audit_logs/{logId})
CREATE TABLE IF NOT EXISTS audit_logs (
  id                    TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  action                TEXT NOT NULL CHECK (char_length(action) BETWEEN 1 AND 100),
  admin_email           TEXT NOT NULL,
  admin_uid             TEXT NOT NULL DEFAULT '',
  target_user_id        TEXT,
  order_id              TEXT,
  payment_bypassed      BOOLEAN NOT NULL DEFAULT FALSE,
  previous_is_agent     BOOLEAN,
  new_is_agent          BOOLEAN,
  previous_order_status TEXT,
  new_order_status      TEXT,
  metadata              JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Durable deletion tombstones (mirrors Firestore: deleted_orders/{orderId})
CREATE TABLE IF NOT EXISTS deleted_orders (
  id                      TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  order_id                TEXT NOT NULL,
  firestore_doc_id        TEXT NOT NULL,
  tombstone_keys          TEXT[] NOT NULL CHECK (cardinality(tombstone_keys) >= 1 AND cardinality(tombstone_keys) <= 20),
  deleted_by              TEXT NOT NULL,
  deleted_by_uid          TEXT NOT NULL DEFAULT '',
  reason                  TEXT NOT NULL,
  previous_status         TEXT,
  previous_payment_status TEXT,
  deleted_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Customer support complaints (mirrors Firestore: complaints/{complaintId})
CREATE TABLE IF NOT EXISTS support_complaints (
  id              TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  ticket_ref      TEXT,
  customer_id     TEXT REFERENCES customers(id) ON DELETE SET NULL,
  raw_user_id     TEXT,
  is_guest        BOOLEAN NOT NULL DEFAULT FALSE,
  user_name       TEXT,
  user_email      TEXT,
  phone           TEXT NOT NULL,
  order_id        TEXT,
  order_ref       TEXT,
  category        TEXT NOT NULL,
  subject         TEXT,
  message         TEXT NOT NULL,
  admin_reply     TEXT,
  idempotency_key TEXT,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved')),
  resolved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Support messages (mirrors Firestore: messages/{messageId})
CREATE TABLE IF NOT EXISTS support_messages (
  id          TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  raw_user_id TEXT,
  user_email  TEXT NOT NULL,
  user_name   TEXT NOT NULL,
  subject     TEXT,
  message     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Android APK downloads log (mirrors Firestore: app_downloads/{downloadId})
CREATE TABLE IF NOT EXISTS app_downloads (
  id                 TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  customer_id        TEXT REFERENCES customers(id) ON DELETE SET NULL,
  customer_name      TEXT,
  customer_email     TEXT,
  customer_phone     TEXT,
  is_registered_user BOOLEAN NOT NULL DEFAULT FALSE,
  device_type        TEXT NOT NULL DEFAULT 'unknown' CHECK (device_type IN ('android', 'desktop', 'ios', 'unknown')),
  platform           TEXT,
  user_agent         TEXT,
  source             TEXT,
  download_url       TEXT,
  apk_name           TEXT NOT NULL,
  downloaded_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO schema_migrations (version, description)
VALUES ('0001_initial_schema', 'Initial relational schema mirroring DataGhanaNow Firestore collections')
ON CONFLICT (version) DO NOTHING;

COMMIT;
