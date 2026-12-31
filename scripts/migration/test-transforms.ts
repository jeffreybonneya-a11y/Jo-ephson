import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ALL_COLLECTION_NAMES } from './config.ts';
import {
  redactSensitiveText,
  validateCollectionTransform,
} from './transformers.ts';
import type { FirestoreCollectionName } from './types.ts';

const ISO_SAMPLE = '2026-12-01T10:00:00.000Z';
const FS_TS_OBJ = { seconds: 1796119200, nanoseconds: 0 };
const FS_TS_METHOD = { toDate: () => new Date(ISO_SAMPLE) };

interface SyntheticCase {
  docId: string;
  data: Record<string, any>;
  assertResult: (result: any) => void;
}

const SYNTHETIC_CASES: Record<FirestoreCollectionName, SyntheticCase> = {
  service_status: {
    docId: 'mtn',
    data: {
      serviceId: 'mtn',
      serviceName: 'MTN Data',
      description: 'Synthetic MTN status',
      status: 'out_of_stock',
      updatedBy: 'ops@example.test',
      updatedAt: FS_TS_METHOD,
    },
    assertResult: (r) => {
      assert.equal(r.service_id, 'mtn');
      assert.equal(r.status, 'out_of_stock');
      assert.equal(r.updated_at, ISO_SAMPLE);
    },
  },
  settings: {
    docId: 'fast_delivery',
    data: {
      enabled: true,
      feeGhs: 2.5,
      updatedBy: 'ops@example.test',
      updatedAt: FS_TS_OBJ,
    },
    assertResult: (r) => {
      assert.equal(r.setting_key, 'fast_delivery');
      assert.deepEqual(r.value, { enabled: true, feeGhs: 2.5 });
      assert.equal(typeof r.updated_at, 'string');
    },
  },
  bundles: {
    docId: 'bnd_mtn_5gb',
    data: {
      name: 'MTN 5GB',
      dataAmount: '5GB',
      network: 'MTN',
      price: 25.5,
      wholesalePrice: 23.0,
      currency: 'ghs',
      active: true,
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.id, 'bnd_mtn_5gb');
      assert.equal(r.product_kind, 'data_bundle');
      assert.equal(r.price, '25.50');
      assert.equal(r.wholesale_price, '23.00');
      assert.equal(r.currency, 'GHS');
    },
  },
  efootballProducts: {
    docId: 'ef_1040',
    data: {
      name: '1040 Coins',
      coinAmount: 1040,
      platform: 'android',
      price: '120.75',
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.product_kind, 'efootball_coin');
      assert.equal(r.network, 'eFootball');
      assert.equal(r.coin_amount, 1040);
      assert.equal(r.price, '120.75');
    },
  },
  booking_codes: {
    docId: 'bc_syn_1',
    data: {
      title: 'Weekend Slip',
      bookmaker: 'SportyBet',
      code: 'SYN1234',
      odds: 4.25,
      price: 10,
      totalPurchases: 3,
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.id, 'bc_syn_1');
      assert.equal(r.odds, '4.25');
      assert.equal(r.price, '10.00');
      assert.equal(r.total_purchases, 3);
    },
  },
  users: {
    docId: 'uid_syn_1',
    data: {
      email: 'user1@example.test',
      fullName: 'Synthetic User',
      phoneNumber: '0240000001',
      role: 'user',
      isAgent: true,
      walletBalance: 45.2,
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.customer.id, 'uid_syn_1');
      assert.equal(r.customer.is_agent, true);
      assert.equal(r.walletBalance.customer_id, 'uid_syn_1');
      assert.equal(r.walletBalance.balance, '45.20');
      assert.equal(r.walletBalance.balance_pesewas, '4520');
    },
  },
  agents: {
    docId: 'uid_syn_1',
    data: {
      agent_name: 'Synthetic Agent',
      agent_slug: 'syn agent!',
      momo_name: 'Synthetic MoMo',
      momo_number: '0240000001',
      profit_balance: 18.4,
      prices: {
        bnd_mtn_5gb: 26.5,
        bnd_bad: -5,
        bnd_nan: 'abc',
      },
      created_at: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.agent.agent_slug, 'syn-agent-');
      assert.equal(r.agent.profit_balance, '18.40');
      assert.equal(r.agent.profit_balance_pesewas, '1840');
      assert.equal(r.prices.length, 1);
      assert.equal(r.prices[0].custom_price, '26.50');
    },
  },
  agent_stores: {
    docId: 'uid_syn_1',
    data: {
      prices: {
        bnd_mtn_5gb: 27.0,
        bnd_zero: 0,
        bnd_invalid: 'bad',
      },
      updatedAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.agent_id, 'uid_syn_1');
      assert.equal(r.prices.length, 1);
      assert.equal(r.prices[0].bundle_id, 'bnd_mtn_5gb');
      assert.equal(r.prices[0].custom_price, '27.00');
      assert.equal(r.prices[0].updated_at, ISO_SAMPLE);
    },
  },
  orders: {
    docId: 'ord_syn_1',
    data: {
      id: 'DGN-SYN-1',
      userId: 'guest_abc123',
      email: 'guest@example.test',
      phone: '0240000002',
      network: 'MTN',
      bundle: '5GB',
      amount: 25.5,
      amountPaid: 25.5,
      payment_provider: 'paystack',
      paymentReference: 'REF_SYN_001',
      status: 'delivered',
      paymentStatus: 'success',
      verifiedByWebhook: true,
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.order.customer_id, null);
      assert.equal(r.order.raw_user_id, 'guest_abc123');
      assert.equal(r.order.amount, '25.50');
      assert.equal(r.order.status, 'delivered');
      assert.ok(r.payment);
      assert.equal(r.payment.provider, 'paystack');
      assert.equal(r.payment.paid_pesewas, '2550');
      assert.equal(r.payment.source, 'webhook');
    },
  },
  agent_orders: {
    docId: 'ao_syn_1',
    data: {
      id: 'ord_syn_1',
      agent_id: 'uid_syn_1',
      paymentReference: 'REF_SYN_001',
      customer_details: { name: 'Buyer', orderedAt: FS_TS_METHOD },
      wholesale_price: 23,
      agent_price: 26.5,
      profit: 3.5,
      profitCreditedAmount: 3.5,
      fulfillmentUpdatedAtMs: 'not-a-number',
      status: 'completed',
      paymentStatus: 'paid',
      created_at: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.agent_id, 'uid_syn_1');
      assert.equal(r.wholesale_price, '23.00');
      assert.equal(r.agent_price, '26.50');
      assert.equal(r.profit, '3.50');
      assert.equal(r.profit_credited_amount, '3.50');
      assert.equal(r.fulfillment_updated_at_ms, 0);
      assert.equal(r.customer_details.orderedAt, ISO_SAMPLE);
    },
  },
  efootballOrders: {
    docId: 'efo_syn_1',
    data: {
      orderId: 'ord_ef_1',
      customerId: 'guest_ef_99',
      customerEmail: 'ef@example.test',
      coinAmount: 'invalid',
      konamiId: 'KONAMI-123',
      amount: 120.75,
      paystackReference: 'EF_REF_1',
      fulfillmentUpdatedAtMs: 'bad',
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.customer_id, null);
      assert.equal(r.raw_customer_id, 'guest_ef_99');
      assert.equal(r.coin_amount, 1);
      assert.equal(r.amount, '120.75');
      assert.equal(r.fulfillment_updated_at_ms, 0);
    },
  },
  booking_code_purchases: {
    docId: 'bcp_syn_1',
    data: {
      orderId: 'ord_bc_1',
      bookingCodeId: 'bc_syn_1',
      userId: 'uid_syn_1',
      bookingCode: 'CODE99',
      odds: 2.8,
      amount: 15,
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.source_collection, 'booking_code_purchases');
      assert.equal(r.code, 'CODE99');
      assert.equal(r.odds, '2.80');
      assert.equal(r.price, '15.00');
    },
  },
  booking_code_orders: {
    docId: 'bco_syn_1',
    data: {
      orderId: 'ord_bc_2',
      bookingCodeId: 'bc_syn_1',
      userId: 'uid_syn_1',
      code: 'CODE88',
      odds: -1,
      price: 20,
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.source_collection, 'booking_code_orders');
      assert.equal(r.odds, null);
      assert.equal(r.price, '20.00');
    },
  },
  streamAccess: {
    docId: 'str_syn_1',
    data: {
      userId: 'uid_syn_1',
      userName: 'Viewer',
      userEmail: 'viewer@example.test',
      status: 'approved',
      referenceCode: 'STR-123',
      amountPaid: 30,
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.customer_id, 'uid_syn_1');
      assert.equal(r.status, 'approved');
      assert.equal(r.amount_paid, '30.00');
    },
  },
  wallet_transactions: {
    docId: 'wtx_syn_1',
    data: {
      userId: 'uid_syn_1',
      orderId: 'ord_syn_1',
      amount: 12.34,
      type: 'topup',
      status: 'success',
      reference: 'WTX_REF_1',
      description: 'Wallet top-up',
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.customer_id, 'uid_syn_1');
      assert.equal(r.amount, '12.34');
      assert.equal(r.amount_pesewas, '1234');
      assert.equal(r.tx_type, 'topup');
      assert.equal(r.status, 'success');
    },
  },
  agent_commissions: {
    docId: 'ord_syn_1',
    data: {
      orderId: 'ord_syn_1',
      agentId: 'uid_syn_1',
      amount: 3.5,
      status: 'credited',
      creditCount: 1,
      paymentReference: 'REF_SYN_001',
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.id, 'ord_syn_1');
      assert.equal(r.order_id, 'ord_syn_1');
      assert.equal(r.amount, '3.50');
      assert.equal(r.amount_pesewas, '350');
    },
  },
  profit_requests: {
    docId: 'pr_syn_1',
    data: {
      agent_id: 'uid_syn_1',
      agent_name: 'Synthetic Agent',
      momo_name: 'Synthetic MoMo',
      momo_number: '0240000001',
      withdrawal_amount: 50,
      status: 'Seen',
      created_at: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.agent_id, 'uid_syn_1');
      assert.equal(r.withdrawal_amount, '50.00');
      assert.equal(r.status, 'Seen');
    },
  },
  referrals: {
    docId: 'ref_syn_1',
    data: {
      referrerUid: 'uid_syn_1',
      referrerCode: 'REFCODE1',
      purchaserUid: 'uid_syn_2',
      orderId: 'ord_syn_1',
      orderAmount: 25.5,
      bundle: '5GB',
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.referrer_uid, 'uid_syn_1');
      assert.equal(r.purchaser_uid, 'uid_syn_2');
      assert.equal(r.order_amount, '25.50');
      assert.equal(r.reward_earned, true);
    },
  },
  deleted_orders: {
    docId: 'del_syn_1',
    data: {
      orderId: 'ord_del_1',
      firestoreDocId: 'del_syn_1',
      tombstoneKeys: ['REF_DEL_1', 'ord_del_1', 'del_syn_1'],
      deletedBy: 'admin@example.test',
      deletedByUid: 'admin_1',
      reason: 'unpaid_cleanup',
      deletedAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.order_id, 'ord_del_1');
      assert.deepEqual(r.tombstone_keys, ['del_syn_1', 'ord_del_1', 'REF_DEL_1']);
    },
  },
  unmatched_payments: {
    docId: 'up_syn_1',
    data: {
      orderId: 'ord_del_1',
      paymentReference: 'REF_LATE_1',
      amountPaid: 19.99,
      source: 'reconciler',
      status: 'requires_review',
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.amount_paid, '19.99');
      assert.equal(r.paid_pesewas, '1999');
      assert.equal(r.source, 'reconciler');
    },
  },
  audit_logs: {
    docId: 'aud_syn_1',
    data: {
      action: 'manual_agent_unlock',
      adminEmail: 'admin@example.test',
      adminUid: 'admin_1',
      targetUserId: 'uid_syn_1',
      paymentBypassed: true,
      previousIsAgent: false,
      newIsAgent: true,
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.action, 'manual_agent_unlock');
      assert.equal(r.payment_bypassed, true);
      assert.equal(r.new_is_agent, true);
    },
  },
  moolre_callback_events: {
    docId: 'evt_syn_1',
    data: {
      eventId: 'evt_moolre_1',
      event: 'payment.success',
      code: 'P01',
      processed: true,
      receivedAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.provider, 'moolre');
      assert.equal(r.event_id, 'evt_moolre_1');
      assert.equal(r.processed, true);
    },
  },
  complaints: {
    docId: 'cmp_syn_1',
    data: {
      ticketRef: 'TKT-100',
      userId: 'guest_c1',
      isGuest: true,
      phone: '0240000009',
      category: 'delivery',
      message: 'Synthetic complaint message',
      status: 'in_progress',
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.customer_id, null);
      assert.equal(r.raw_user_id, 'guest_c1');
      assert.equal(r.status, 'in_progress');
    },
  },
  messages: {
    docId: 'msg_syn_1',
    data: {
      userId: 'guest_m1',
      userEmail: 'sender@example.test',
      userName: 'Sender',
      message: 'Hello support',
      status: 'READ',
      createdAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.customer_id, null);
      assert.equal(r.status, 'read');
    },
  },
  app_downloads: {
    docId: 'dl_syn_1',
    data: {
      userId: 'uid_syn_1',
      isRegisteredUser: true,
      deviceType: 'blackberry',
      apkName: 'DataGhanaNow.apk',
      downloadedAt: ISO_SAMPLE,
    },
    assertResult: (r) => {
      assert.equal(r.device_type, 'unknown');
      assert.equal(r.apk_name, 'DataGhanaNow.apk');
    },
  },
};

function runTests() {
  let passed = 0;
  const pass = (name: string) => {
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  // 1. Verify exact 25-collection coverage
  assert.equal(ALL_COLLECTION_NAMES.length, 25, 'Expected exactly 25 collections in ALL_COLLECTION_NAMES');
  const caseKeys = Object.keys(SYNTHETIC_CASES).sort();
  const expectedKeys = [...ALL_COLLECTION_NAMES].sort();
  assert.deepEqual(caseKeys, expectedKeys, 'Synthetic test cases must cover all 25 collections exactly');
  pass('all_25_collections_registered');

  // 2. Execute validateCollectionTransform for every collection
  for (const collection of ALL_COLLECTION_NAMES) {
    const tc = SYNTHETIC_CASES[collection];
    const result = validateCollectionTransform(collection, tc.docId, tc.data);
    tc.assertResult(result);
    pass(`transform_${collection}`);
  }

  // 3. Negative / constraint-enforcement tests
  assert.throws(() => validateCollectionTransform('service_status', 'unknown_svc', {}), /Unrecognized service_status/);
  pass('reject_invalid_service_status');

  assert.throws(() => validateCollectionTransform('settings', '   ', {}), /missing a valid setting_key/);
  pass('reject_empty_setting_key');

  assert.throws(() => validateCollectionTransform('bundles', 'b1', { name: 'Bad' }), /price/);
  pass('reject_bundle_missing_price');

  assert.throws(() => validateCollectionTransform('booking_codes', 'bc1', { odds: 0, price: 5 }), /odds/);
  pass('reject_booking_code_zero_odds');

  assert.throws(() => validateCollectionTransform('agent_stores', '   ', { prices: {} }), /document ID/);
  pass('reject_agent_store_empty_id');

  assert.throws(() => validateCollectionTransform('agent_orders', 'ao1', { wholesale_price: 5 }), /agent_id/);
  pass('reject_agent_order_missing_agent_id');

  assert.throws(() => validateCollectionTransform('streamAccess', 's1', { amountPaid: 10 }), /userId/);
  pass('reject_stream_access_missing_user_id');

  assert.throws(() => validateCollectionTransform('wallet_transactions', 'w1', { amount: 10 }), /userId/);
  assert.throws(() => validateCollectionTransform('wallet_transactions', 'w2', { userId: 'u1', amount: 0 }), /positive/);
  assert.throws(() => validateCollectionTransform('wallet_transactions', 'w3', { userId: 'u1', amount: -5 }), /Negative/);
  pass('reject_invalid_wallet_transactions');

  assert.throws(() => validateCollectionTransform('agent_commissions', 'ord_1', { orderId: 'ord_2', agentId: 'a1', amount: 2 }), /does not match/);
  assert.throws(() => validateCollectionTransform('agent_commissions', 'ord_1', { orderId: 'ord_1', amount: 2 }), /agentId/);
  assert.throws(() => validateCollectionTransform('agent_commissions', 'ord_1', { orderId: 'ord_1', agentId: 'a1', amount: 0 }), /positive/);
  pass('reject_invalid_agent_commissions');

  assert.throws(() => validateCollectionTransform('profit_requests', 'pr1', { withdrawal_amount: 10 }), /agent_id/);
  assert.throws(() => validateCollectionTransform('profit_requests', 'pr2', { agent_id: 'a1', withdrawal_amount: 0 }), /positive/);
  pass('reject_invalid_profit_requests');

  assert.throws(() => validateCollectionTransform('referrals', 'r1', { purchaserUid: 'u2' }), /referrerUid/);
  assert.throws(() => validateCollectionTransform('referrals', 'r2', { referrerUid: 'u1' }), /purchaserUid/);
  assert.throws(() => validateCollectionTransform('referrals', 'r3', { referrerUid: 'u1', purchaserUid: 'u1' }), /non-self-referral/);
  pass('reject_invalid_referrals');

  assert.throws(() => validateCollectionTransform('deleted_orders', '', { tombstoneKeys: [] }), /no valid tombstoneKeys/);
  pass('reject_empty_deleted_order_tombstones');

  assert.throws(() => validateCollectionTransform('moolre_callback_events', '   ', { eventId: '' }), /event_id/);
  pass('reject_empty_moolre_event_id');

  // 4. Redaction safety check (no sensitive leakage)
  const redacted = redactSensitiveText(
    'Failed postgresql://user:supersecret@ep-demo.neon.tech/neondb for test@example.test phone 0241234567 token=abc123'
  );
  assert.equal(redacted.includes('supersecret'), false);
  assert.equal(redacted.includes('test@example.test'), false);
  assert.equal(redacted.includes('0241234567'), false);
  assert.equal(redacted.includes('abc123'), false);
  assert.equal(redacted.includes('[REDACTED_DB_URL]'), true);
  assert.equal(redacted.includes('[REDACTED_EMAIL]'), true);
  assert.equal(redacted.includes('[REDACTED_NUMBER]'), true);
  pass('redaction_strips_sensitive_data');

  // 5. Static safety check: migrate.ts contains zero Firestore write calls and wires validateCollectionTransform
  const migratePath = path.resolve('scripts/migration/migrate.ts');
  const migrateSrc = fs.readFileSync(migratePath, 'utf8');
  assert.equal(migrateSrc.includes('validateCollectionTransform(collection, docId, data)'), true);
  for (const forbidden of ['.set(', '.update(', '.delete(', '.add(', '.batch(', 'runTransaction(']) {
    assert.equal(migrateSrc.includes(forbidden), false, `Unexpected Firestore write method "${forbidden}" in migrate.ts`);
  }
  assert.equal(/if \(!opts\.dryRun\) \{\s*await pgClient\.query\('BEGIN'\);/.test(migrateSrc), true);
  pass('static_dry_run_no_write_guards');

  console.log(`ALL_TRANSFORM_TESTS_PASSED=${passed}`);
}

runTests();
