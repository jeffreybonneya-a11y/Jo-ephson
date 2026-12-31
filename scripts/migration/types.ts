export type MigrationTarget = 'dev' | 'production';

export type FirestoreCollectionName =
  | 'service_status'
  | 'settings'
  | 'bundles'
  | 'efootballProducts'
  | 'booking_codes'
  | 'users'
  | 'agents'
  | 'agent_stores'
  | 'orders'
  | 'agent_orders'
  | 'efootballOrders'
  | 'booking_code_purchases'
  | 'booking_code_orders'
  | 'streamAccess'
  | 'wallet_transactions'
  | 'agent_commissions'
  | 'profit_requests'
  | 'referrals'
  | 'deleted_orders'
  | 'unmatched_payments'
  | 'audit_logs'
  | 'moolre_callback_events'
  | 'complaints'
  | 'messages'
  | 'app_downloads';

export interface MigrationCollectionSpec {
  collection: FirestoreCollectionName;
  tier: number;
  targetTables: string[];
  dependsOn: FirestoreCollectionName[];
  estimatedPriority: 'immediate_quota_relief' | 'core_catalog' | 'core_accounts' | 'core_orders' | 'financial_ledgers' | 'audit_and_history' | 'support';
  appendOnly?: boolean;
  notes?: string;
}

export interface ExactMoney {
  decimal: string;
  pesewas: bigint;
}

export interface FailedRecordEntry {
  collection: FirestoreCollectionName;
  docIdHash: string;
  docIdPrefix: string;
  reason: string;
  timestampIso: string;
}

export interface CollectionCheckpoint {
  collection: FirestoreCollectionName;
  status: 'pending' | 'in_progress' | 'completed' | 'paused_quota' | 'failed';
  lastDocId: string | null;
  readsUsed: number;
  processedCount: number;
  writtenCount: number;
  skippedCount: number;
  failedCount: number;
  startedAtIso: string | null;
  updatedAtIso: string | null;
  completedAtIso: string | null;
}

export interface MigrationCheckpointState {
  schemaVersion: 1;
  target: MigrationTarget;
  endpointId: string | null;
  databaseName: string | null;
  dryRun: boolean;
  totalReadsUsed: number;
  createdAtIso: string;
  updatedAtIso: string;
  collections: Record<FirestoreCollectionName, CollectionCheckpoint>;
  failures: FailedRecordEntry[];
}

export interface MigrationCliOptions {
  target: MigrationTarget;
  dryRun: boolean;
  execute: boolean;
  validateOnly: boolean;
  resume: boolean;
  resetCheckpoint: boolean;
  batchSize: number;
  maxReads: number;
  collections: FirestoreCollectionName[];
  checkpointFile: string;
  confirmProduction: string | null;
  expectedDevEndpoint: string;
  expectedDevDb: string;
}

export interface FinancialTotalsSnapshot {
  customersCount: number;
  walletBalancesCount: number;
  walletBalanceSumGhs: string;
  agentsCount: number;
  agentProfitBalanceSumGhs: string;
  ordersCount: number;
  ordersAmountSumGhs: string;
  ordersPaidAmountSumGhs: string;
  paymentsCount: number;
  paymentsSuccessSumGhs: string;
  agentCommissionsCount: number;
  agentCommissionsCreditedSumGhs: string;
  agentCommissionsReversedSumGhs: string;
  walletTransactionsCount: number;
  walletTransactionsSuccessSumGhs: string;
  deletedOrdersCount: number;
  unmatchedPaymentsCount: number;
  auditLogsCount: number;
  serviceAvailabilityCount: number;
  appSettingsCount: number;
}

export interface ValidationIssue {
  severity: 'error' | 'warning';
  check: string;
  message: string;
  count?: number;
}

export interface ValidationReport {
  target: MigrationTarget;
  endpointId: string;
  databaseName: string;
  checkedAtIso: string;
  ok: boolean;
  totals: FinancialTotalsSnapshot;
  tableCounts: Record<string, number>;
  issues: ValidationIssue[];
}
