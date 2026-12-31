import crypto from 'node:crypto';
import type { ExactMoney, FirestoreCollectionName } from './types.ts';

const VALID_ORDER_STATUSES = new Set([
  'pending', 'pending_payment', 'pending_verification', 'unpaid', 'checkout_unpaid',
  'paid', 'success', 'successful', 'processing', 'accepted', 'delivered', 'completed',
  'declined', 'failed', 'cancelled', 'requires_review', 'archived', 'deleted',
]);

const VALID_PAYMENT_STATUSES = new Set([
  'pending', 'pending_verification', 'unpaid', 'not_verified',
  'success', 'successful', 'paid', 'failed', 'reversed',
  'cancelled', 'abandoned', 'requires_review',
]);

const VALID_SERVICE_IDS = new Set([
  'mtn', 'airteltigo', 'telecel', 'checkers', 'booking_codes', 'game_coins', 'pc_games',
]);

/**
 * Redacts connection URIs, emails, phone numbers, MoMo numbers, tokens, and passwords
 * before any error message or failed-record note is logged or written to a checkpoint.
 */
export function redactSensitiveText(input: unknown): string {
  let msg =
    input instanceof Error
      ? input.message
      : typeof input === 'string'
        ? input
        : String(input ?? 'Unknown error');

  msg = msg
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DB_URL]')
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[REDACTED]@')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\+?\d[\d\s\-()]{8,}\d/g, '[REDACTED_NUMBER]')
    .replace(/(password|secret|token|apikey|api_key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .trim();

  return msg.length > 240 ? `${msg.slice(0, 237)}...` : msg;
}

export function hashDocIdForReport(docId: string): { docIdHash: string; docIdPrefix: string } {
  const hash = crypto.createHash('sha256').update(String(docId || '')).digest('hex').slice(0, 12);
  const clean = String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const prefix = clean.length <= 6 ? clean : `${clean.slice(0, 6)}…`;
  return { docIdHash: hash, docIdPrefix: prefix || 'unknown' };
}

/**
 * Converts a Firestore numeric/string GHS amount to exact integer pesewas and NUMERIC(14,2) decimal string.
 * Rejects NaN, Infinity, or unsafe values instead of rounding garbage silently.
 */
export function toExactMoney(
  raw: unknown,
  options: { allowNegative?: boolean; defaultZero?: boolean; fieldName?: string } = {}
): ExactMoney {
  const fieldName = options.fieldName || 'amount';
  if (raw === null || raw === undefined || raw === '') {
    if (options.defaultZero) return { decimal: '0.00', pesewas: 0n };
    throw new Error(`Missing required monetary field "${fieldName}"`);
  }

  let str: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new Error(`Non-finite monetary value in "${fieldName}"`);
    }
    str = raw.toFixed(2);
  } else if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/,/g, '');
    if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
      throw new Error(`Invalid numeric string in "${fieldName}"`);
    }
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Non-finite numeric string in "${fieldName}"`);
    }
    str = parsed.toFixed(2);
  } else {
    throw new Error(`Unsupported monetary type in "${fieldName}"`);
  }

  const negative = str.startsWith('-');
  if (negative && !options.allowNegative) {
    throw new Error(`Negative monetary value disallowed in "${fieldName}"`);
  }

  const unsigned = negative ? str.slice(1) : str;
  const [whole, frac = ''] = unsigned.split('.');
  const frac2 = `${frac}00`.slice(0, 2);
  const absPesewas = BigInt(whole) * 100n + BigInt(frac2);
  const pesewas = negative ? -absPesewas : absPesewas;
  const decimal = `${negative ? '-' : ''}${whole}.${frac2}`;
  return { decimal, pesewas };
}

export function toOptionalExactMoney(
  raw: unknown,
  options: { allowNegative?: boolean; fieldName?: string } = {}
): ExactMoney | null {
  if (raw === null || raw === undefined || raw === '') return null;
  return toExactMoney(raw, options);
}

/**
 * Safely converts Firestore Timestamp, {seconds, nanoseconds}, {_seconds}, Date, epoch ms, or ISO string to ISO UTC.
 */
export function toIsoTimestamp(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw.toISOString();
  }
  if (typeof (raw as any)?.toDate === 'function') {
    const d = (raw as any).toDate();
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const sec =
      typeof obj.seconds === 'number'
        ? obj.seconds
        : typeof obj._seconds === 'number'
          ? obj._seconds
          : null;
    if (sec !== null && Number.isFinite(sec)) {
      const nanos =
        typeof obj.nanoseconds === 'number'
          ? obj.nanoseconds
          : typeof obj._nanoseconds === 'number'
            ? obj._nanoseconds
            : 0;
      return new Date(sec * 1000 + Math.floor(nanos / 1e6)).toISOString();
    }
    if (typeof obj.__firestoreTimestamp === 'string') {
      const d = new Date(obj.__firestoreTimestamp);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === 'string') {
    const d = new Date(raw.trim());
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

export function cleanString(raw: unknown, maxLen = 500): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function normalizeStatus(raw: unknown, allowed: Set<string>, fallback: string): { value: string; legacyOriginal: string | null } {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return { value: fallback, legacyOriginal: null };
  if (allowed.has(s)) return { value: s, legacyOriginal: null };
  return { value: fallback, legacyOriginal: String(raw) };
}

function isPlainJsonSafe(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
  if (val instanceof Date) return val.toISOString();
  if (typeof (val as any)?.toDate === 'function') {
    const d = (val as any).toDate();
    return d instanceof Date ? d.toISOString() : null;
  }
  if (Array.isArray(val)) return val.map(isPlainJsonSafe);
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = isPlainJsonSafe(v);
    }
    return out;
  }
  return String(val);
}

export function transformServiceStatus(docId: string, data: Record<string, any>) {
  const serviceId = String(data.serviceId || docId).trim().toLowerCase();
  if (!VALID_SERVICE_IDS.has(serviceId)) {
    throw new Error(`Unrecognized service_status ID "${serviceId}"`);
  }
  const status = String(data.status || 'in_stock').trim().toLowerCase() === 'out_of_stock'
    ? 'out_of_stock'
    : 'in_stock';
  return {
    service_id: serviceId,
    service_name: cleanString(data.serviceName, 120) || serviceId,
    description: cleanString(data.description, 400),
    status,
    updated_by: cleanString(data.updatedBy, 200),
    updated_at: toIsoTimestamp(data.updatedAt) || new Date().toISOString(),
  };
}

export function transformSetting(docId: string, data: Record<string, any>) {
  const settingKey = cleanString(docId, 128);
  if (!settingKey) {
    throw new Error('settings document is missing a valid setting_key');
  }
  const { updatedAt, updatedBy, ...rest } = data || {};
  return {
    setting_key: settingKey,
    value: isPlainJsonSafe(rest),
    description: null,
    updated_by: cleanString(updatedBy, 200),
    updated_at: toIsoTimestamp(updatedAt) || new Date().toISOString(),
  };
}

export function transformBundle(docId: string, data: Record<string, any>, productKind: 'data_bundle' | 'efootball_coin' = 'data_bundle') {
  const price = toExactMoney(data.price, { defaultZero: false, fieldName: 'price' });
  const wholesale = toOptionalExactMoney(data.wholesalePrice, { fieldName: 'wholesalePrice' });
  return {
    id: docId,
    product_kind: productKind,
    name: cleanString(data.name, 240) || docId,
    data_amount: cleanString(data.dataAmount, 120),
    network: cleanString(data.network, 80) || (productKind === 'efootball_coin' ? 'eFootball' : 'Unknown'),
    category: cleanString(data.category, 120),
    package_type: cleanString(data.packageType, 80),
    offer_slug: cleanString(data.offerSlug, 160),
    external_plan_id: cleanString(data.externalPlanId, 160),
    coin_amount: Number.isFinite(Number(data.coinAmount)) && Number(data.coinAmount) >= 0 ? Math.trunc(Number(data.coinAmount)) : null,
    platform: cleanString(data.platform, 40),
    platform_label: cleanString(data.platformLabel, 80),
    price: price.decimal,
    wholesale_price: wholesale?.decimal ?? null,
    currency: (cleanString(data.currency, 8) || 'GHS').toUpperCase(),
    display_order: Number.isFinite(Number(data.displayOrder)) ? Math.trunc(Number(data.displayOrder)) : 0,
    description: cleanString(data.description, 2000),
    image_url: cleanString(data.imageUrl, 1000),
    badge: cleanString(data.badge, 80),
    active: data.active !== false,
    deleted: data.deleted === true || data.isDeleted === true,
    obsolete: data.obsolete === true,
    status: cleanString(data.status, 64) || (data.active === false ? 'inactive' : 'active'),
    metadata: isPlainJsonSafe({}),
    created_at: toIsoTimestamp(data.createdAt) || new Date().toISOString(),
    updated_at: toIsoTimestamp(data.updatedAt) || toIsoTimestamp(data.createdAt) || new Date().toISOString(),
  };
}

export function transformBookingCode(docId: string, data: Record<string, any>) {
  const price = toExactMoney(data.price, { defaultZero: true, fieldName: 'price' });
  const oddsNum = Number(data.odds);
  if (!Number.isFinite(oddsNum) || oddsNum <= 0) {
    throw new Error('Invalid booking_codes odds');
  }
  return {
    id: docId,
    title: cleanString(data.title, 240) || docId,
    bookmaker: cleanString(data.bookmaker, 100) || 'Unknown',
    code: cleanString(data.code, 128) || 'PENDING',
    odds: oddsNum.toFixed(2),
    price: price.decimal,
    currency: (cleanString(data.currency, 8) || 'GHS').toUpperCase(),
    active: data.active !== false,
    category: cleanString(data.category, 100),
    sport: cleanString(data.sport, 100),
    preview_image_url: cleanString(data.previewImageUrl, 1000),
    description: cleanString(data.description, 2000),
    total_purchases: Number.isFinite(Number(data.totalPurchases)) && Number(data.totalPurchases) >= 0 ? Math.trunc(Number(data.totalPurchases)) : 0,
    expires_at: toIsoTimestamp(data.expiresAt),
    created_at: toIsoTimestamp(data.createdAt) || new Date().toISOString(),
    updated_at: toIsoTimestamp(data.updatedAt) || toIsoTimestamp(data.createdAt) || new Date().toISOString(),
  };
}

export function transformUser(docId: string, data: Record<string, any>) {
  const email = cleanString(data.email || data.gmail, 254) || `missing-${docId.slice(0, 12)}@invalid.local`;
  const fullName = cleanString(data.fullName || data.displayName || data.username, 200) || 'Customer';
  const role = String(data.role || 'user').trim().toLowerCase() === 'admin' ? 'admin' : 'user';
  const wallet = toExactMoney(data.walletBalance, { defaultZero: true, fieldName: 'walletBalance' });
  const createdAt = toIsoTimestamp(data.createdAt) || new Date().toISOString();
  const updatedAt = toIsoTimestamp(data.updatedAt) || createdAt;
  const referralCount = Number.isFinite(Number(data.referralCount)) && Number(data.referralCount) >= 0
    ? Math.trunc(Number(data.referralCount))
    : 0;

  return {
    customer: {
      id: docId,
      email,
      full_name: fullName,
      display_name: cleanString(data.displayName, 200),
      username: cleanString(data.username, 120),
      phone_number: cleanString(data.phoneNumber, 32),
      role,
      is_agent: data.isAgent === true,
      photo_url: cleanString(data.photoURL, 1000),
      auth_provider: cleanString(data.authProvider, 64),
      provider_id: cleanString(data.providerId, 64),
      topup_reference: cleanString(data.topupReference, 160),
      referral_code: cleanString(data.referralCode, 64),
      referred_by: cleanString(data.referredBy, 64),
      referral_count: referralCount,
      manual_unlock_by: cleanString(data.manualUnlockBy, 200),
      manual_unlock_at: toIsoTimestamp(data.manualUnlockAt),
      manual_unlock_order_id: cleanString(data.manualUnlockOrderId, 128),
      manual_unlock_payment_bypassed: data.manualUnlockPaymentBypassed === true,
      manual_relock_by: cleanString(data.manualRelockBy, 200),
      manual_relock_at: toIsoTimestamp(data.manualRelockAt),
      metadata: isPlainJsonSafe({
        emailFallbackUsed: !cleanString(data.email || data.gmail, 254),
      }),
      last_login_at: toIsoTimestamp(data.lastLoginAt || data.lastSignInTime),
      created_at: createdAt,
      updated_at: updatedAt,
    },
    walletBalance: {
      customer_id: docId,
      currency: 'GHS',
      balance: wallet.decimal,
      balance_pesewas: wallet.pesewas.toString(),
      updated_at: updatedAt,
    },
  };
}

export function extractAgentPrices(agentId: string, pricesMap: unknown, updatedAtIso: string) {
  if (!pricesMap || typeof pricesMap !== 'object') return [];
  const rows: Array<{ agent_id: string; bundle_id: string; custom_price: string; updated_at: string }> = [];
  for (const [bundleId, rawPrice] of Object.entries(pricesMap as Record<string, unknown>)) {
    const cleanBundleId = cleanString(bundleId, 128);
    if (!cleanBundleId) continue;
    try {
      const m = toExactMoney(rawPrice, { fieldName: `prices.${cleanBundleId}` });
      if (m.pesewas > 0n) {
        rows.push({
          agent_id: agentId,
          bundle_id: cleanBundleId,
          custom_price: m.decimal,
          updated_at: updatedAtIso,
        });
      }
    } catch {
      // Ignore invalid legacy price entries safely; they are never silently rounded to 0.
    }
  }
  return rows;
}

export function transformAgent(docId: string, data: Record<string, any>) {
  const profit = toExactMoney(data.profit_balance, { defaultZero: true, fieldName: 'profit_balance' });
  const rawSlug = cleanString(data.agent_slug, 100) || docId;
  const safeSlug = rawSlug.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 100) || docId;
  const momoNumber = cleanString(data.momo_number, 20) || '0000000000';
  const createdAt = toIsoTimestamp(data.created_at) || new Date().toISOString();
  const updatedAt = toIsoTimestamp(data.updated_at) || createdAt;
  return {
    agent: {
      id: docId,
      agent_name: cleanString(data.agent_name, 120) || 'Agent',
      agent_slug: safeSlug,
      momo_name: cleanString(data.momo_name, 120) || 'Unknown',
      momo_number: momoNumber.length >= 10 ? momoNumber : momoNumber.padEnd(10, '0'),
      profit_balance: profit.decimal,
      profit_balance_pesewas: profit.pesewas.toString(),
      currency: 'GHS',
      store_public_active: true,
      metadata: isPlainJsonSafe({}),
      created_at: createdAt,
      updated_at: updatedAt,
    },
    prices: extractAgentPrices(docId, data.prices, updatedAt),
  };
}

export function transformOrder(docId: string, data: Record<string, any>) {
  const amount = toExactMoney(data.amount ?? data.finalPrice ?? 0, { defaultZero: true, fieldName: 'amount' });
  const basePrice = toOptionalExactMoney(data.basePrice, { fieldName: 'basePrice' });
  const wholesalePrice = toOptionalExactMoney(data.wholesalePrice ?? data.wholesale_price, { fieldName: 'wholesalePrice' });
  const agentPrice = toOptionalExactMoney(data.agentPrice ?? data.agent_price, { fieldName: 'agentPrice' });
  const agentProfit = toOptionalExactMoney(data.agent_profit ?? data.profit, { fieldName: 'agent_profit' });
  const hiddenFee = toExactMoney(data.hiddenFee, { defaultZero: true, fieldName: 'hiddenFee' });
  const fastDeliveryFee = toExactMoney(data.fastDeliveryFee, { defaultZero: true, fieldName: 'fastDeliveryFee' });
  const finalPrice = toOptionalExactMoney(data.finalPrice, { fieldName: 'finalPrice' });
  const amountPaid = toOptionalExactMoney(data.amountPaid, { fieldName: 'amountPaid' });
  const profitCreditedAmount = toOptionalExactMoney(data.profitCreditedAmount, { fieldName: 'profitCreditedAmount' });

  const normStatus = normalizeStatus(data.status, VALID_ORDER_STATUSES, 'pending');
  const normPaymentStatus = normalizeStatus(data.paymentStatus, VALID_PAYMENT_STATUSES, 'pending');
  const rawUserId = cleanString(data.userId, 128);
  const isGuest = !rawUserId || rawUserId.startsWith('guest_');
  const createdAt = toIsoTimestamp(data.createdAt) || new Date().toISOString();
  const updatedAt = toIsoTimestamp(data.updatedAt) || createdAt;
  const paymentRef = cleanString(data.paymentReference || data.paystackReference || data.reference, 160);
  const rawProvider = String(data.payment_provider || data.paymentMethod || '').toLowerCase();
  const paymentProvider = rawProvider.includes('moolre')
    ? 'moolre'
    : rawProvider.includes('wallet')
      ? 'wallet'
      : rawProvider.includes('momo_direct') || rawProvider.includes('manual')
        ? 'manual_momo'
        : rawProvider.includes('paystack')
          ? 'paystack'
          : paymentRef
            ? 'paystack'
            : 'other';

  const order = {
    id: docId,
    logical_order_id: cleanString(data.id || data.orderId, 128),
    reference: cleanString(data.reference, 160),
    payment_reference: cleanString(data.paymentReference, 160),
    paystack_reference: cleanString(data.paystackReference, 160),
    verified_payment_reference: cleanString(data.verifiedPaymentReference, 160),
    moolre_reference: cleanString(data.moolreReference, 160),
    external_transaction_id: cleanString(data.externalTransactionId, 160),
    external_order_id: cleanString(data.externalOrderId, 160),
    order_access_token: cleanString(data.orderAccessToken, 200),
    customer_id: isGuest ? null : rawUserId,
    raw_user_id: rawUserId,
    customer_name: cleanString(data.customerName, 200),
    customer_email: cleanString(data.email, 254) || 'missing@invalid.local',
    customer_phone: cleanString(data.phone || data.customerPhone, 40) || '0000000000',
    recipient_phone: cleanString(data.recipientPhone || data.phone, 40),
    recipient_username: cleanString(data.recipientUsername, 120),
    agent_id: cleanString(data.agentId || data.agent_id, 128),
    agent_name: cleanString(data.agentName || data.agent_name, 120),
    is_agent_order: data.isAgentOrder === true,
    referred_by: cleanString(data.referredBy, 64),
    bundle_id: cleanString(data.bundleId, 128),
    order_type: cleanString(data.orderType, 80),
    type_category: ['data', 'stream', 'system'].includes(String(data.type || '').toLowerCase())
      ? String(data.type).toLowerCase()
      : null,
    service_type: cleanString(data.serviceType, 80),
    network: cleanString(data.network, 80) || 'Unknown',
    bundle: cleanString(data.bundle, 240) || 'Unknown',
    exam_type: cleanString(data.examType, 80),
    quantity: Number.isFinite(Number(data.quantity)) && Number(data.quantity) >= 1 ? Math.trunc(Number(data.quantity)) : 1,
    base_price: basePrice?.decimal ?? null,
    wholesale_price: wholesalePrice?.decimal ?? null,
    agent_price: agentPrice?.decimal ?? null,
    agent_profit: agentProfit?.decimal ?? null,
    hidden_fee: hiddenFee.decimal,
    fast_delivery: data.fastDelivery === true,
    fast_delivery_fee: fastDeliveryFee.decimal,
    fast_delivery_type: cleanString(data.fastDeliveryType, 80),
    amount: amount.decimal,
    final_price: finalPrice?.decimal ?? null,
    amount_paid: amountPaid?.decimal ?? null,
    currency: (cleanString(data.currency, 8) || 'GHS').toUpperCase(),
    status: normStatus.value,
    payment_status: normPaymentStatus.value,
    fulfillment_status: cleanString(data.fulfillmentStatus, 80),
    admin_status: cleanString(data.adminStatus, 80),
    stream_type: ['live', 'onetime'].includes(String(data.streamType || '').toLowerCase())
      ? String(data.streamType).toLowerCase()
      : null,
    stream_status: ['pending', 'pending_approval', 'approved', 'rejected'].includes(String(data.streamStatus || '').toLowerCase())
      ? String(data.streamStatus).toLowerCase()
      : null,
    payment_method: cleanString(data.paymentMethod, 80),
    payment_provider: cleanString(data.payment_provider, 80),
    momo_ref_code: cleanString(data.momoRefCode, 120),
    momo_number: cleanString(data.momoNumber, 32),
    momo_sent_clicked: data.momoSentClicked === true,
    user_confirmed_at: toIsoTimestamp(data.userConfirmedAt),
    verified_by_backend: data.verifiedByBackend === true,
    verified_by_webhook: data.verifiedByWebhook === true,
    verified_by_reconciler: data.verifiedByReconciler === true,
    payment_review_required: data.paymentReviewRequired === true,
    payment_review_reason: cleanString(data.paymentReviewReason, 240),
    failure_reason: cleanString(data.failureReason, 400),
    payment_timestamp: toIsoTimestamp(data.paymentTimestamp),
    profit_credited: data.profit_credited === true,
    profit_awarded: data.profitAwarded === true,
    profit_credited_amount: profitCreditedAmount?.decimal ?? null,
    profit_credited_at: toIsoTimestamp(data.profitCreditedAt),
    profit_credited_by: cleanString(data.profitCreditedBy, 200),
    profit_reverted_at: toIsoTimestamp(data.profitRevertedAt),
    profit_reverted_by: cleanString(data.profitRevertedBy, 200),
    commission_ledger_id: cleanString(data.commissionLedgerId, 128),
    manual_agent_unlock: data.manualAgentUnlock === true,
    manual_unlock_by: cleanString(data.manualUnlockBy, 200),
    manual_unlock_at: toIsoTimestamp(data.manualUnlockAt),
    manual_unlock_payment_bypassed: data.manualUnlockPaymentBypassed === true,
    manual_relock_by: cleanString(data.manualRelockBy, 200),
    manual_relock_at: toIsoTimestamp(data.manualRelockAt),
    fc_user_id: cleanString(data.fcUserId, 128),
    fc_username: cleanString(data.fcUsername, 128),
    voucher_code: cleanString(data.voucherCode, 200),
    pin: cleanString(data.pin, 200),
    serial_number: cleanString(data.serialNumber || data.serial, 200),
    notes: cleanString(data.notes, 2000),
    delivery_notes: cleanString(data.deliveryNotes, 2000),
    admin_notes: cleanString(data.adminNotes, 2000),
    external_response: cleanString(data.externalResponse, 2000),
    reported_to_admin: data.reportedToAdmin === true,
    agent_report_reason: cleanString(data.agentReportReason, 400),
    fulfilled_at: toIsoTimestamp(data.fulfilledAt),
    fulfilled_by: cleanString(data.fulfilledBy, 200),
    fulfillment_updated_at_ms: Number.isFinite(Number(data.fulfillmentUpdatedAtMs)) && Number(data.fulfillmentUpdatedAtMs) >= 0
      ? Math.trunc(Number(data.fulfillmentUpdatedAtMs))
      : 0,
    is_archived: data.archived === true || data.isArchived === true || data.deleted === true || data.isDeleted === true,
    archived_at: toIsoTimestamp(data.archivedAt || data.archivedAtIso),
    archived_by: cleanString(data.archivedBy, 200),
    archive_reason: cleanString(data.archiveReason, 240),
    previous_status: cleanString(data.previousStatus, 64),
    previous_payment_status: cleanString(data.previousPaymentStatus, 64),
    updated_by: cleanString(data.updatedBy, 200),
    metadata: isPlainJsonSafe({
      ...(data.metadata && typeof data.metadata === 'object' ? data.metadata : {}),
      ...(normStatus.legacyOriginal ? { legacyStatus: normStatus.legacyOriginal } : {}),
      ...(normPaymentStatus.legacyOriginal ? { legacyPaymentStatus: normPaymentStatus.legacyOriginal } : {}),
    }),
    created_at: createdAt,
    updated_at: updatedAt,
  };

  // Synthesize a payment row when a verified or referenced payment exists.
  const payment = paymentRef
    ? {
        id: `${paymentProvider}_${paymentRef}`.slice(0, 128),
        order_id: docId,
        provider: paymentProvider,
        payment_reference: paymentRef,
        external_transaction_id: cleanString(data.externalTransactionId, 160),
        expected_amount: amount.decimal,
        amount_paid: amountPaid?.decimal ?? null,
        expected_pesewas: amount.pesewas.toString(),
        paid_pesewas: amountPaid ? amountPaid.pesewas.toString() : null,
        currency: order.currency,
        status: ['success', 'successful', 'paid'].includes(normPaymentStatus.value)
          ? 'success'
          : ['failed', 'reversed', 'abandoned', 'requires_review'].includes(normPaymentStatus.value)
            ? normPaymentStatus.value
            : 'pending',
        channel: null,
        source: data.verifiedByWebhook === true
          ? 'webhook'
          : data.verifiedByReconciler === true
            ? 'reconciler'
            : 'checkout',
        verified_by_backend: data.verifiedByBackend === true,
        customer_email: order.customer_email,
        customer_phone: order.customer_phone,
        gateway_response: null,
        failure_reason: order.failure_reason,
        gateway_payload: {},
        paid_at: order.payment_timestamp,
        created_at: createdAt,
        updated_at: updatedAt,
      }
    : null;

  return { order, payment };
}

export function transformAgentCommission(docId: string, data: Record<string, any>) {
  const orderId = cleanString(data.orderId || docId, 128)!;
  if (orderId !== docId) {
    throw new Error(`Commission docId does not match orderId`);
  }
  const amount = toExactMoney(data.amount, { fieldName: 'amount' });
  if (amount.pesewas <= 0n) {
    throw new Error('Commission amount must be positive');
  }
  const reversed = toOptionalExactMoney(data.reversedAmount, { fieldName: 'reversedAmount' });
  const status = String(data.status || 'credited').trim().toLowerCase() === 'reversed'
    ? 'reversed'
    : 'credited';
  const createdAt = toIsoTimestamp(data.createdAt || data.creditedAt) || new Date().toISOString();
  const updatedAt = toIsoTimestamp(data.updatedAt) || createdAt;
  const agentId = cleanString(data.agentId, 128);
  if (!agentId) {
    throw new Error('Commission document is missing required agentId');
  }
  return {
    id: docId,
    order_id: orderId,
    agent_id: agentId,
    amount: amount.decimal,
    amount_pesewas: amount.pesewas.toString(),
    currency: 'GHS',
    status,
    credit_count: Math.max(1, Math.trunc(Number(data.creditCount || 1))),
    payment_reference: cleanString(data.paymentReference, 160) || '',
    credited_at: toIsoTimestamp(data.creditedAt),
    credited_by: cleanString(data.creditedBy, 200),
    reversed_amount: reversed?.decimal ?? null,
    reversed_at: toIsoTimestamp(data.reversedAt),
    reversed_by: cleanString(data.reversedBy, 200),
    legacy_reverted: data.legacyReverted === true,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

export function transformDeletedOrder(docId: string, data: Record<string, any>) {
  const rawKeys = Array.isArray(data.tombstoneKeys) ? data.tombstoneKeys : [];
  const keys = Array.from(
    new Set(
      [docId, cleanString(data.orderId, 128), ...rawKeys.map((k) => cleanString(k, 128))]
        .filter((k): k is string => Boolean(k))
    )
  ).slice(0, 20);
  if (keys.length === 0) {
    throw new Error('deleted_orders document has no valid tombstoneKeys');
  }
  return {
    id: docId,
    order_id: cleanString(data.orderId || docId, 128)!,
    firestore_doc_id: cleanString(data.firestoreDocId || docId, 128)!,
    tombstone_keys: keys,
    deleted_by: cleanString(data.deletedBy, 200) || 'unknown',
    deleted_by_uid: cleanString(data.deletedByUid, 128) || '',
    reason: cleanString(data.reason, 200) || 'admin_deleted',
    previous_status: cleanString(data.previousStatus, 64),
    previous_payment_status: cleanString(data.previousPaymentStatus, 64),
    deleted_at: toIsoTimestamp(data.deletedAt || data.deletedAtIso) || new Date().toISOString(),
  };
}

export function transformAuditLog(docId: string, data: Record<string, any>) {
  return {
    id: docId,
    action: cleanString(data.action, 100) || 'unknown',
    admin_email: cleanString(data.adminEmail, 254) || 'unknown@invalid.local',
    admin_uid: cleanString(data.adminUid, 128) || '',
    target_user_id: cleanString(data.targetUserId, 128),
    order_id: cleanString(data.orderId, 128),
    payment_bypassed: data.paymentBypassed === true,
    previous_is_agent: typeof data.previousIsAgent === 'boolean' ? data.previousIsAgent : null,
    new_is_agent: typeof data.newIsAgent === 'boolean' ? data.newIsAgent : null,
    previous_order_status: cleanString(data.previousOrderStatus, 64),
    new_order_status: cleanString(data.newOrderStatus, 64),
    metadata: isPlainJsonSafe({}),
    created_at: toIsoTimestamp(data.createdAt) || new Date().toISOString(),
  };
}

export function transformUnmatchedPayment(docId: string, data: Record<string, any>) {
  const paid = toOptionalExactMoney(data.amountPaid, { fieldName: 'amountPaid' });
  const rawPesewas = Number(data.paidPesewas);
  const paidPesewas = Number.isFinite(rawPesewas) && rawPesewas >= 0
    ? Math.trunc(rawPesewas).toString()
    : paid
      ? paid.pesewas.toString()
      : null;
  const source = ['webhook', 'reconciler', 'verify_payment', 'payment_status_sync'].includes(String(data.source || ''))
    ? String(data.source)
    : 'webhook';
  const status = ['requires_review', 'resolved', 'refunded'].includes(String(data.status || ''))
    ? String(data.status)
    : 'requires_review';
  const createdAt = toIsoTimestamp(data.createdAt) || new Date().toISOString();
  return {
    id: docId,
    order_id: cleanString(data.orderId, 128) || docId,
    payment_reference: cleanString(data.paymentReference, 160) || docId,
    amount_paid: paid?.decimal ?? null,
    paid_pesewas: paidPesewas,
    currency: (cleanString(data.currency, 16) || 'GHS').toUpperCase(),
    payment_timestamp: toIsoTimestamp(data.paymentTimestamp),
    customer_email: cleanString(data.customerEmail, 200),
    customer_phone: cleanString(data.customerPhone, 40),
    channel: cleanString(data.channel, 64),
    source,
    status,
    reason: cleanString(data.reason, 200) || 'paid_after_deleted',
    resolved_by: cleanString(data.resolvedBy, 200),
    resolved_at: toIsoTimestamp(data.resolvedAt),
    resolution_note: cleanString(data.resolutionNote, 500),
    created_at: createdAt,
    updated_at: toIsoTimestamp(data.updatedAt) || createdAt,
  };
}

export function transformAgentStore(docId: string, data: Record<string, any>) {
  const agentId = cleanString(docId, 128);
  if (!agentId) {
    throw new Error('agent_stores document is missing a valid document ID');
  }
  const updatedAtIso = toIsoTimestamp(data.updated_at || data.updatedAt) || new Date().toISOString();
  return {
    agent_id: agentId,
    prices: extractAgentPrices(agentId, data.prices, updatedAtIso),
  };
}

export function transformAgentOrder(docId: string, data: Record<string, any>) {
  const agentId = cleanString(data.agent_id || data.agentId, 128);
  if (!agentId) {
    throw new Error('agent_orders document is missing required agent_id');
  }
  const wholesale = toExactMoney(data.wholesale_price, { defaultZero: true, fieldName: 'wholesale_price' });
  const agentPrice = toExactMoney(data.agent_price, { defaultZero: true, fieldName: 'agent_price' });
  const profit = toExactMoney(data.profit, { allowNegative: true, defaultZero: true, fieldName: 'profit' });
  const profitCreditedAmount = toOptionalExactMoney(data.profitCreditedAmount, { fieldName: 'profitCreditedAmount' });
  const rawMs = Number(data.fulfillmentUpdatedAtMs);
  const createdAt = toIsoTimestamp(data.created_at || data.createdAt) || new Date().toISOString();
  return {
    id: docId,
    order_id: cleanString(data.id || docId, 128),
    agent_id: agentId,
    payment_reference: cleanString(data.paymentReference, 160),
    customer_details: data.customer_details && typeof data.customer_details === 'object'
      ? isPlainJsonSafe(data.customer_details)
      : {},
    wholesale_price: wholesale.decimal,
    agent_price: agentPrice.decimal,
    profit: profit.decimal,
    status: cleanString(data.status, 64) || 'pending',
    payment_status: cleanString(data.paymentStatus, 64) || 'pending',
    fulfillment_status: cleanString(data.fulfillmentStatus, 80),
    admin_status: cleanString(data.adminStatus, 80),
    profit_credited: data.profit_credited === true,
    profit_awarded: data.profitAwarded === true,
    profit_credited_amount: profitCreditedAmount?.decimal ?? null,
    profit_credited_at: toIsoTimestamp(data.profitCreditedAt),
    profit_reverted_at: toIsoTimestamp(data.profitRevertedAt),
    commission_ledger_id: cleanString(data.commissionLedgerId, 128),
    fulfillment_updated_at_ms: Number.isFinite(rawMs) && rawMs >= 0 ? Math.trunc(rawMs) : 0,
    is_archived: data.archived === true || data.isArchived === true,
    archived_at: toIsoTimestamp(data.archivedAt || data.archivedAtIso),
    archived_by: cleanString(data.archivedBy, 200),
    archive_reason: cleanString(data.archiveReason, 240),
    previous_status: cleanString(data.previousStatus, 64),
    created_at: createdAt,
    updated_at: toIsoTimestamp(data.updatedAt) || createdAt,
  };
}

export function transformEfootballOrder(docId: string, data: Record<string, any>) {
  const amount = toExactMoney(data.amount, { defaultZero: true, fieldName: 'amount' });
  const rawCustomerId = cleanString(data.customerId || data.userId, 128);
  const rawCoins = Number(data.coinAmount);
  const rawMs = Number(data.fulfillmentUpdatedAtMs);
  const createdAt = toIsoTimestamp(data.createdAt) || new Date().toISOString();
  return {
    id: docId,
    order_id: cleanString(data.orderId || docId, 128),
    customer_id: rawCustomerId && !rawCustomerId.startsWith('guest_') ? rawCustomerId : null,
    raw_customer_id: rawCustomerId,
    customer_name: cleanString(data.customerName, 200),
    customer_email: cleanString(data.customerEmail, 254) || 'missing@invalid.local',
    customer_phone: cleanString(data.customerPhone, 40),
    product_id: cleanString(data.productId, 128),
    product_name: cleanString(data.productName, 240),
    coin_amount: Number.isFinite(rawCoins) && rawCoins >= 1 ? Math.trunc(rawCoins) : 1,
    platform: cleanString(data.platform, 64),
    konami_id: cleanString(data.konamiId, 128) || 'unknown',
    amount: amount.decimal,
    currency: (cleanString(data.currency, 8) || 'GHS').toUpperCase(),
    payment_status: cleanString(data.paymentStatus, 64) || 'pending',
    fulfillment_status: cleanString(data.fulfillmentStatus, 80),
    status: cleanString(data.status, 64) || 'pending',
    paystack_reference: cleanString(data.paystackReference, 160),
    fulfillment_updated_at_ms: Number.isFinite(rawMs) && rawMs >= 0 ? Math.trunc(rawMs) : 0,
    metadata: {},
    created_at: createdAt,
    updated_at: toIsoTimestamp(data.updatedAt) || createdAt,
  };
}

export function transformBookingCodePurchase(
  docId: string,
  data: Record<string, any>,
  sourceCollection: 'booking_code_purchases' | 'booking_code_orders'
) {
  const price = toExactMoney(data.price ?? data.amount, { defaultZero: true, fieldName: 'price' });
  const oddsVal = Number(data.odds);
  const createdAt = toIsoTimestamp(data.createdAt) || new Date().toISOString();
  return {
    id: docId,
    order_id: cleanString(data.orderId, 128),
    booking_code_id: cleanString(data.bookingCodeId, 128),
    customer_id: cleanString(data.userId, 128),
    customer_email: cleanString(data.customerEmail, 254),
    customer_phone: cleanString(data.customerPhone, 40),
    title: cleanString(data.title, 240),
    bookmaker: cleanString(data.bookmaker, 100),
    code: cleanString(data.code || data.bookingCode, 128) || 'PENDING',
    odds: Number.isFinite(oddsVal) && oddsVal > 0 ? oddsVal.toFixed(2) : null,
    price: price.decimal,
    currency: (cleanString(data.currency, 8) || 'GHS').toUpperCase(),
    payment_reference: cleanString(data.paymentReference, 160),
    payment_status: cleanString(data.paymentStatus, 64) || 'pending',
    status: cleanString(data.status, 64) || 'pending',
    source_collection: sourceCollection,
    created_at: createdAt,
    updated_at: toIsoTimestamp(data.updatedAt) || createdAt,
  };
}

export function transformStreamAccess(docId: string, data: Record<string, any>) {
  const customerId = cleanString(data.userId, 128);
  if (!customerId) {
    throw new Error('streamAccess document is missing required userId');
  }
  const paid = toExactMoney(data.amountPaid, { defaultZero: true, fieldName: 'amountPaid' });
  const status = ['pending', 'approved', 'revoked'].includes(String(data.status || ''))
    ? String(data.status)
    : 'pending';
  const createdAt = toIsoTimestamp(data.createdAt) || new Date().toISOString();
  return {
    id: docId,
    customer_id: customerId,
    user_name: cleanString(data.userName, 200) || 'Customer',
    user_email: cleanString(data.userEmail, 254) || 'missing@invalid.local',
    status,
    reference_code: cleanString(data.referenceCode, 128) || docId,
    amount_paid: paid.decimal,
    currency: 'GHS',
    created_at: createdAt,
    updated_at: toIsoTimestamp(data.updatedAt) || createdAt,
  };
}

export function transformWalletTransaction(docId: string, data: Record<string, any>) {
  const customerId = cleanString(data.userId, 128);
  if (!customerId) {
    throw new Error('wallet_transactions document is missing required userId');
  }
  const amount = toExactMoney(data.amount, { fieldName: 'amount' });
  if (amount.pesewas <= 0n) {
    throw new Error('wallet_transactions amount must be positive');
  }
  const txType = ['topup', 'purchase', 'refund', 'adjustment'].includes(String(data.type || ''))
    ? String(data.type)
    : 'purchase';
  const status = ['pending', 'success', 'failed', 'reversed'].includes(String(data.status || ''))
    ? String(data.status)
    : 'pending';
  const createdAt = toIsoTimestamp(data.createdAt) || new Date().toISOString();
  return {
    id: docId,
    customer_id: customerId,
    order_id: cleanString(data.orderId, 128),
    amount: amount.decimal,
    amount_pesewas: amount.pesewas.toString(),
    currency: 'GHS',
    tx_type: txType,
    status,
    reference: cleanString(data.reference, 160) || docId,
    description: cleanString(data.description, 500),
    metadata: {},
    created_at: createdAt,
    updated_at: toIsoTimestamp(data.updatedAt) || createdAt,
  };
}

export function transformProfitRequest(docId: string, data: Record<string, any>) {
  const agentId = cleanString(data.agent_id || data.agentId, 128);
  if (!agentId) {
    throw new Error('profit_requests document is missing required agent_id');
  }
  const amt = toExactMoney(data.withdrawal_amount, { fieldName: 'withdrawal_amount' });
  if (amt.pesewas <= 0n) {
    throw new Error('profit_requests withdrawal_amount must be positive');
  }
  const status = ['pending', 'Seen', 'approved', 'paid', 'rejected'].includes(String(data.status || ''))
    ? String(data.status)
    : 'pending';
  const createdAt = toIsoTimestamp(data.created_at || data.createdAt) || new Date().toISOString();
  return {
    id: docId,
    agent_id: agentId,
    agent_name: cleanString(data.agent_name, 120),
    momo_name: cleanString(data.momo_name, 120),
    momo_number: cleanString(data.momo_number, 20),
    withdrawal_amount: amt.decimal,
    currency: 'GHS',
    status,
    created_at: createdAt,
    updated_at: toIsoTimestamp(data.updatedAt) || createdAt,
  };
}

export function transformReferral(docId: string, data: Record<string, any>) {
  const referrerUid = cleanString(data.referrerUid, 128);
  const purchaserUid = cleanString(data.purchaserUid, 128);
  if (!referrerUid) {
    throw new Error('referrals document is missing required referrerUid');
  }
  if (!purchaserUid) {
    throw new Error('referrals document is missing required purchaserUid');
  }
  if (referrerUid === purchaserUid) {
    throw new Error('referrals document violates non-self-referral constraint');
  }
  const amt = toExactMoney(data.orderAmount, { defaultZero: true, fieldName: 'orderAmount' });
  const createdAt = toIsoTimestamp(data.createdAt) || new Date().toISOString();
  return {
    id: docId,
    referrer_uid: referrerUid,
    referrer_code: cleanString(data.referrerCode, 64) || 'UNKNOWN',
    purchaser_uid: purchaserUid,
    purchaser_email: cleanString(data.purchaserEmail, 254),
    purchaser_name: cleanString(data.purchaserName, 200),
    order_id: cleanString(data.orderId, 128),
    order_amount: amt.decimal,
    bundle: cleanString(data.bundle, 240),
    status: cleanString(data.status, 64) || 'successful',
    reward_earned: data.rewardEarned !== false,
    reward_delivered: data.rewardDelivered === true,
    reward_status: cleanString(data.rewardStatus, 64) || 'pending_delivery',
    created_at: createdAt,
    updated_at: toIsoTimestamp(data.updatedAt) || createdAt,
  };
}

export function transformMoolreCallbackEvent(docId: string, data: Record<string, any>) {
  const eventId = cleanString(data.eventId || docId, 200);
  if (!eventId) {
    throw new Error('moolre_callback_events document is missing a valid event_id');
  }
  return {
    provider: 'moolre',
    event_id: eventId,
    event_type: cleanString(data.event, 120),
    code: cleanString(data.code, 64),
    processed: data.processed === true,
    received_at: toIsoTimestamp(data.receivedAt) || new Date().toISOString(),
  };
}

export function transformComplaint(docId: string, data: Record<string, any>) {
  const status = ['open', 'in_progress', 'resolved'].includes(String(data.status || ''))
    ? String(data.status)
    : 'open';
  const rawUserId = cleanString(data.userId, 128);
  const createdAt = toIsoTimestamp(data.createdAt) || new Date().toISOString();
  return {
    id: docId,
    ticket_ref: cleanString(data.ticketRef, 80),
    customer_id: rawUserId && !rawUserId.startsWith('guest_') ? rawUserId : null,
    raw_user_id: rawUserId,
    is_guest: data.isGuest === true,
    user_name: cleanString(data.userName, 200),
    user_email: cleanString(data.userEmail || data.email, 254),
    phone: cleanString(data.phone || data.userPhone, 40) || '0000000000',
    order_id: cleanString(data.orderId, 128),
    order_ref: cleanString(data.orderRef, 128),
    category: cleanString(data.category, 80) || 'general',
    subject: cleanString(data.subject, 200),
    message: cleanString(data.message, 4000) || '',
    admin_reply: cleanString(data.adminReply, 4000),
    idempotency_key: cleanString(data.idempotencyKey, 160),
    status,
    resolved_at: toIsoTimestamp(data.resolvedAt),
    created_at: createdAt,
    updated_at: toIsoTimestamp(data.updatedAt) || createdAt,
  };
}

export function transformMessage(docId: string, data: Record<string, any>) {
  const status = String(data.status || '').toLowerCase() === 'read' ? 'read' : 'unread';
  const rawUserId = cleanString(data.userId, 128);
  return {
    id: docId,
    customer_id: rawUserId && !rawUserId.startsWith('guest_') ? rawUserId : null,
    raw_user_id: rawUserId,
    user_email: cleanString(data.userEmail, 254) || 'missing@invalid.local',
    user_name: cleanString(data.userName, 200) || 'Customer',
    subject: cleanString(data.subject, 200),
    message: cleanString(data.message, 4000) || '',
    status,
    created_at: toIsoTimestamp(data.createdAt) || new Date().toISOString(),
  };
}

export function transformAppDownload(docId: string, data: Record<string, any>) {
  const deviceType = ['android', 'desktop', 'ios', 'unknown'].includes(String(data.deviceType || ''))
    ? String(data.deviceType)
    : 'unknown';
  return {
    id: docId,
    customer_id: cleanString(data.userId, 128),
    customer_name: cleanString(data.customerName, 200),
    customer_email: cleanString(data.customerEmail, 254),
    customer_phone: cleanString(data.customerPhone, 40),
    is_registered_user: data.isRegisteredUser === true,
    device_type: deviceType,
    platform: cleanString(data.platform, 80),
    user_agent: cleanString(data.userAgent, 500),
    source: cleanString(data.source, 120),
    download_url: cleanString(data.downloadUrl, 500),
    apk_name: cleanString(data.apkName, 200) || 'King-J-Deals.apk',
    downloaded_at: toIsoTimestamp(data.downloadedAt) || new Date().toISOString(),
  };
}

/**
 * Exhaustive pure transformation dispatcher covering all 25 Firestore collections.
 * Guarantees dry-run validation exercises the exact same transform logic used in execute mode.
 * Zero Firestore or PostgreSQL side effects.
 */
export function validateCollectionTransform(
  collection: FirestoreCollectionName,
  docId: string,
  data: Record<string, any>
): unknown {
  switch (collection) {
    case 'service_status':
      return transformServiceStatus(docId, data);
    case 'settings':
      return transformSetting(docId, data);
    case 'bundles':
      return transformBundle(docId, data, 'data_bundle');
    case 'efootballProducts':
      return transformBundle(docId, data, 'efootball_coin');
    case 'booking_codes':
      return transformBookingCode(docId, data);
    case 'users':
      return transformUser(docId, data);
    case 'agents':
      return transformAgent(docId, data);
    case 'agent_stores':
      return transformAgentStore(docId, data);
    case 'orders':
      return transformOrder(docId, data);
    case 'agent_orders':
      return transformAgentOrder(docId, data);
    case 'efootballOrders':
      return transformEfootballOrder(docId, data);
    case 'booking_code_purchases':
      return transformBookingCodePurchase(docId, data, 'booking_code_purchases');
    case 'booking_code_orders':
      return transformBookingCodePurchase(docId, data, 'booking_code_orders');
    case 'streamAccess':
      return transformStreamAccess(docId, data);
    case 'wallet_transactions':
      return transformWalletTransaction(docId, data);
    case 'agent_commissions':
      return transformAgentCommission(docId, data);
    case 'profit_requests':
      return transformProfitRequest(docId, data);
    case 'referrals':
      return transformReferral(docId, data);
    case 'deleted_orders':
      return transformDeletedOrder(docId, data);
    case 'unmatched_payments':
      return transformUnmatchedPayment(docId, data);
    case 'audit_logs':
      return transformAuditLog(docId, data);
    case 'moolre_callback_events':
      return transformMoolreCallbackEvent(docId, data);
    case 'complaints':
      return transformComplaint(docId, data);
    case 'messages':
      return transformMessage(docId, data);
    case 'app_downloads':
      return transformAppDownload(docId, data);
    default: {
      const _exhaustive: never = collection;
      throw new Error(`Unhandled Firestore collection in transform validator: ${String(_exhaustive)}`);
    }
  }
}
