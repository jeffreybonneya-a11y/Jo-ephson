import type { PoolClient } from 'pg';
import type {
  FinancialTotalsSnapshot,
  MigrationTarget,
  ValidationIssue,
  ValidationReport,
} from './types.ts';

/**
 * Generic parameterized INSERT ... ON CONFLICT builder using explicit column whitelists
 * from our internal transformers (never untrusted user keys).
 */
export async function upsertRow(
  client: PoolClient,
  table: string,
  row: Record<string, any>,
  conflictColumns: string[],
  mode: 'update' | 'nothing'
): Promise<void> {
  const columns = Object.keys(row);
  const values = columns.map((c) => {
    const v = row[c];
    if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      return JSON.stringify(v);
    }
    return v;
  });

  const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
  const colList = columns.map((c) => `"${c}"`).join(', ');
  const conflictList = conflictColumns.map((c) => `"${c}"`).join(', ');

  let sql: string;
  if (mode === 'nothing') {
    sql = `INSERT INTO "${table}" (${colList}) VALUES (${placeholders}) ON CONFLICT (${conflictList}) DO NOTHING`;
  } else {
    const updateCols = columns.filter((c) => !conflictColumns.includes(c));
    if (updateCols.length === 0) {
      sql = `INSERT INTO "${table}" (${colList}) VALUES (${placeholders}) ON CONFLICT (${conflictList}) DO NOTHING`;
    } else {
      const setClause = updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ');
      sql = `INSERT INTO "${table}" (${colList}) VALUES (${placeholders}) ON CONFLICT (${conflictList}) DO UPDATE SET ${setClause}`;
    }
  }

  await client.query(sql, values);
}

const ALL_VALIDATION_TABLES = [
  'schema_migrations',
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
  'payment_callback_events',
  'payment_locks',
  'unmatched_payments',
  'wallet_transactions',
  'agent_commissions',
  'profit_requests',
  'referrals',
  'service_availability',
  'app_settings',
  'order_status_history',
  'audit_logs',
  'deleted_orders',
  'support_complaints',
  'support_messages',
  'app_downloads',
];

/**
 * Runs read-only reconciliation checks on financial totals, record counts, and relational integrity.
 */
export async function runDatabaseValidation(
  client: PoolClient,
  target: MigrationTarget,
  endpointId: string,
  databaseName: string
): Promise<ValidationReport> {
  const tableCounts: Record<string, number> = {};
  for (const tbl of ALL_VALIDATION_TABLES) {
    const res = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM "${tbl}"`);
    tableCounts[tbl] = res.rows[0]?.c ?? 0;
  }

  const sumsRes = await client.query<{
    wallet_sum: string;
    agent_profit_sum: string;
    orders_amount_sum: string;
    orders_paid_sum: string;
    payments_success_sum: string;
    comm_credited_sum: string;
    comm_reversed_sum: string;
    wtx_success_sum: string;
  }>(`
    SELECT
      COALESCE((SELECT SUM(balance) FROM wallet_balances), 0.00)::numeric(14,2)::text AS wallet_sum,
      COALESCE((SELECT SUM(profit_balance) FROM agents), 0.00)::numeric(14,2)::text AS agent_profit_sum,
      COALESCE((SELECT SUM(amount) FROM orders WHERE is_archived = FALSE), 0.00)::numeric(14,2)::text AS orders_amount_sum,
      COALESCE((SELECT SUM(amount_paid) FROM orders WHERE amount_paid IS NOT NULL AND payment_status IN ('success', 'successful', 'paid')), 0.00)::numeric(14,2)::text AS orders_paid_sum,
      COALESCE((SELECT SUM(amount_paid) FROM payments WHERE amount_paid IS NOT NULL AND status = 'success'), 0.00)::numeric(14,2)::text AS payments_success_sum,
      COALESCE((SELECT SUM(amount) FROM agent_commissions WHERE status = 'credited'), 0.00)::numeric(14,2)::text AS comm_credited_sum,
      COALESCE((SELECT SUM(COALESCE(reversed_amount, amount)) FROM agent_commissions WHERE status = 'reversed'), 0.00)::numeric(14,2)::text AS comm_reversed_sum,
      COALESCE((SELECT SUM(amount) FROM wallet_transactions WHERE status = 'success'), 0.00)::numeric(14,2)::text AS wtx_success_sum
  `);

  const s = sumsRes.rows[0];
  const totals: FinancialTotalsSnapshot = {
    customersCount: tableCounts.customers,
    walletBalancesCount: tableCounts.wallet_balances,
    walletBalanceSumGhs: s.wallet_sum,
    agentsCount: tableCounts.agents,
    agentProfitBalanceSumGhs: s.agent_profit_sum,
    ordersCount: tableCounts.orders,
    ordersAmountSumGhs: s.orders_amount_sum,
    ordersPaidAmountSumGhs: s.orders_paid_sum,
    paymentsCount: tableCounts.payments,
    paymentsSuccessSumGhs: s.payments_success_sum,
    agentCommissionsCount: tableCounts.agent_commissions,
    agentCommissionsCreditedSumGhs: s.comm_credited_sum,
    agentCommissionsReversedSumGhs: s.comm_reversed_sum,
    walletTransactionsCount: tableCounts.wallet_transactions,
    walletTransactionsSuccessSumGhs: s.wtx_success_sum,
    deletedOrdersCount: tableCounts.deleted_orders,
    unmatchedPaymentsCount: tableCounts.unmatched_payments,
    auditLogsCount: tableCounts.audit_logs,
    serviceAvailabilityCount: tableCounts.service_availability,
    appSettingsCount: tableCounts.app_settings,
  };

  const issues: ValidationIssue[] = [];

  // 1. Every customer should have a matching wallet_balances row.
  const missingWallets = await client.query<{ c: number }>(`
    SELECT COUNT(*)::int AS c
    FROM customers c
    LEFT JOIN wallet_balances wb ON wb.customer_id = c.id
    WHERE wb.customer_id IS NULL
  `);
  if ((missingWallets.rows[0]?.c ?? 0) > 0) {
    issues.push({
      severity: 'warning',
      check: 'customers_without_wallet_row',
      message: 'Some customers do not yet have a corresponding wallet_balances row.',
      count: missingWallets.rows[0].c,
    });
  }

  // 2. Service availability must contain all 7 managed services.
  if (tableCounts.service_availability !== 7) {
    issues.push({
      severity: 'error',
      check: 'service_availability_count',
      message: `Expected 7 service_availability rows, found ${tableCounts.service_availability}.`,
      count: tableCounts.service_availability,
    });
  }

  // 3. No commission row should violate deterministic id = order_id.
  const badComm = await client.query<{ c: number }>(`
    SELECT COUNT(*)::int AS c FROM agent_commissions WHERE id <> order_id
  `);
  if ((badComm.rows[0]?.c ?? 0) > 0) {
    issues.push({
      severity: 'error',
      check: 'commission_id_order_mismatch',
      message: 'Found agent_commissions rows where id does not match order_id.',
      count: badComm.rows[0].c,
    });
  }

  // 4. Orders marked profit_credited=true with positive agent_profit should have a commission ledger entry.
  const unledgeredCredited = await client.query<{ c: number }>(`
    SELECT COUNT(*)::int AS c
    FROM orders o
    LEFT JOIN agent_commissions ac ON ac.order_id = o.id
    WHERE o.profit_credited = TRUE
      AND COALESCE(o.agent_profit, 0) > 0
      AND ac.id IS NULL
  `);
  if ((unledgeredCredited.rows[0]?.c ?? 0) > 0) {
    issues.push({
      severity: 'warning',
      check: 'credited_orders_missing_commission_ledger',
      message: 'Some legacy orders have profit_credited=true without an agent_commissions row (expected for pre-Phase 1.1 legacy orders; reconcile manually).',
      count: unledgeredCredited.rows[0].c,
    });
  }

  // 5. Ensure no floating-point or money columns exist.
  const floatCols = await client.query<{ c: number }>(`
    SELECT COUNT(*)::int AS c
    FROM information_schema.columns
    WHERE table_schema = 'public' AND data_type IN ('real', 'double precision', 'money')
  `);
  if ((floatCols.rows[0]?.c ?? 0) > 0) {
    issues.push({
      severity: 'error',
      check: 'no_floating_point_money',
      message: 'Detected forbidden floating-point or money columns in schema.',
      count: floatCols.rows[0].c,
    });
  }

  // 6. Check pesewas exact sync across balances and commissions.
  const pesewaMismatch = await client.query<{ c: number }>(`
    SELECT (
      (SELECT COUNT(*)::int FROM wallet_balances WHERE balance_pesewas <> ROUND(balance * 100)::BIGINT) +
      (SELECT COUNT(*)::int FROM agents WHERE profit_balance_pesewas <> ROUND(profit_balance * 100)::BIGINT) +
      (SELECT COUNT(*)::int FROM agent_commissions WHERE amount_pesewas <> ROUND(amount * 100)::BIGINT)
    )::int AS c
  `);
  if ((pesewaMismatch.rows[0]?.c ?? 0) > 0) {
    issues.push({
      severity: 'error',
      check: 'pesewas_sync',
      message: 'Detected mismatch between NUMERIC(14,2) amounts and integer pesewas columns.',
      count: pesewaMismatch.rows[0].c,
    });
  }

  return {
    target,
    endpointId,
    databaseName,
    checkedAtIso: new Date().toISOString(),
    ok: !issues.some((i) => i.severity === 'error'),
    totals,
    tableCounts,
    issues,
  };
}
