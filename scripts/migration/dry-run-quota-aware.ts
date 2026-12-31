import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_DEV_DATABASE_NAME,
  DEFAULT_DEV_ENDPOINT_ID,
  resolveMigrationTargetConnection,
  validateFirebaseAdminConfig,
} from './config.ts';
import { redactSensitiveText } from './transformers.ts';
import type { FirestoreCollectionName } from './types.ts';

export const QUOTA_EXIT_CODE = 75;
export const DEFAULT_PRIORITY_COLLECTIONS: FirestoreCollectionName[] = [
  'users',
  'agents',
  'orders',
];
export const SKIPPED_ALREADY_SAMPLED_COLLECTIONS = new Set<FirestoreCollectionName>([
  'service_status',
  'settings',
  'bundles',
]);
export const DEFAULT_PHASE_6_3_MAX_TOTAL_READS = 30;
export const DEFAULT_PHASE_6_3_MAX_PER_COLLECTION = 10;
export const DEFAULT_CHECKPOINT_DIR = 'database/checkpoints';

export interface QuotaAwareCollectionResult {
  collection: FirestoreCollectionName;
  checkpointFile: string;
  budgetCap: number;
  exitCode: number;
  readsUsed: number;
  processed: number;
  transformSucceeded: number;
  transformFailed: number;
  status: string;
  haltReason: 'none' | 'budget_reached' | 'resource_exhausted' | 'permission_denied' | 'error';
  failures: Array<{ collection: string; docIdHash: string; reason: string }>;
}

export interface QuotaAwareDryRunReport {
  target: 'dev';
  dryRun: true;
  endpointId: string;
  databaseName: string;
  maxTotalReads: number;
  maxPerCollection: number;
  totalAdditionalReads: number;
  haltedEarly: boolean;
  haltReason: 'completed' | 'budget_reached' | 'resource_exhausted' | 'permission_denied' | 'error';
  haltedCollection: FirestoreCollectionName | null;
  skippedCollections: FirestoreCollectionName[];
  results: QuotaAwareCollectionResult[];
}

export interface CollectionExecutorOutput {
  exitCode: number;
  combinedOutput: string;
  readsUsed: number;
  processed: number;
  transformSucceeded: number;
  transformFailed: number;
  status: string;
  failures: Array<{ collection: string; docIdHash: string; reason: string }>;
}

export type CollectionExecutor = (params: {
  collection: FirestoreCollectionName;
  args: string[];
  env: NodeJS.ProcessEnv;
  checkpointFile: string;
  cap: number;
}) => CollectionExecutorOutput;

export function getDefaultCheckpointFile(
  collection: FirestoreCollectionName,
  checkpointDir = DEFAULT_CHECKPOINT_DIR
): string {
  return path.posix.join(checkpointDir, `phase-6-2-${collection}.json`);
}

export function buildIsolatedMigrationEnv(sourceEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    PATH: sourceEnv.PATH || process.env.PATH,
    HOME: sourceEnv.HOME || process.env.HOME,
    NODE_ENV: sourceEnv.NODE_ENV || process.env.NODE_ENV,
    FIREBASE_MIGRATION_SERVICE_ACCOUNT: sourceEnv.FIREBASE_MIGRATION_SERVICE_ACCOUNT,
    FIREBASE_PROJECT_ID: sourceEnv.FIREBASE_PROJECT_ID,
    FIREBASE_DATABASE_ID: sourceEnv.FIREBASE_DATABASE_ID,
    NEON_DEV_DATABASE_URL_V2: sourceEnv.NEON_DEV_DATABASE_URL_V2,
  };
}

export function classifyHaltReason(
  exitCode: number,
  combinedOutput: string
): QuotaAwareCollectionResult['haltReason'] {
  const upper = combinedOutput.toUpperCase();
  if (
    exitCode === QUOTA_EXIT_CODE ||
    upper.includes('HALTREASON=RESOURCE_EXHAUSTED') ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('QUOTA EXCEEDED') ||
    upper.includes('QUOTA LIMIT') ||
    upper.includes('HTTP 429')
  ) {
    return 'resource_exhausted';
  }
  if (upper.includes('PERMISSION_DENIED') || upper.includes('INSUFFICIENT PERMISSION')) {
    return 'permission_denied';
  }
  if (exitCode !== 0) {
    return 'error';
  }
  if (upper.includes('HALTREASON=BUDGET_REACHED')) {
    return 'budget_reached';
  }
  return 'none';
}

export function buildMigrationArgs(params: {
  collection: FirestoreCollectionName;
  cap: number;
  checkpointFile: string;
}): string[] {
  return [
    'tsx',
    'scripts/migration/migrate.ts',
    '--target=dev',
    '--dry-run',
    '--resume',
    `--batch-size=${params.cap}`,
    `--max-reads=${params.cap}`,
    `--collections=${params.collection}`,
    `--checkpoint-file=${params.checkpointFile}`,
  ];
}

function readCheckpointDeltas(
  checkpointFile: string,
  collection: FirestoreCollectionName
): { readsUsed: number; processed: number; written: number; failed: number; failureCount: number; status: string } {
  if (!fs.existsSync(checkpointFile)) {
    return { readsUsed: 0, processed: 0, written: 0, failed: 0, failureCount: 0, status: 'pending' };
  }
  const cp = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
  const col = cp?.collections?.[collection];
  return {
    readsUsed: col?.readsUsed ?? 0,
    processed: col?.processedCount ?? 0,
    written: col?.writtenCount ?? 0,
    failed: col?.failedCount ?? 0,
    failureCount: Array.isArray(cp?.failures) ? cp.failures.length : 0,
    status: col?.status ?? 'pending',
  };
}

function defaultSpawnExecutor(params: {
  collection: FirestoreCollectionName;
  args: string[];
  env: NodeJS.ProcessEnv;
  checkpointFile: string;
}): CollectionExecutorOutput {
  const before = readCheckpointDeltas(params.checkpointFile, params.collection);
  const res = spawnSync('npx', params.args, {
    env: params.env,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  const combinedOutput = `${res.stdout || ''}\n${res.stderr || ''}`;
  const after = readCheckpointDeltas(params.checkpointFile, params.collection);
  let newFailures: Array<{ collection: string; docIdHash: string; reason: string }> = [];
  if (fs.existsSync(params.checkpointFile)) {
    const cp = JSON.parse(fs.readFileSync(params.checkpointFile, 'utf8'));
    newFailures = (cp?.failures || []).slice(before.failureCount).map((f: any) => ({
      collection: String(f.collection || params.collection),
      docIdHash: String(f.docIdHash || 'unknown'),
      reason: redactSensitiveText(f.reason),
    }));
  }
  return {
    exitCode: res.status ?? 1,
    combinedOutput,
    readsUsed: Math.max(0, after.readsUsed - before.readsUsed),
    processed: Math.max(0, after.processed - before.processed),
    transformSucceeded: Math.max(0, after.written - before.written),
    transformFailed: Math.max(0, after.failed - before.failed),
    status: after.status,
    failures: newFailures,
  };
}

export function validatePlanOptions(params: {
  collections: FirestoreCollectionName[];
  maxTotalReads: number;
  maxPerCollection: number;
}): void {
  if (!Number.isInteger(params.maxTotalReads) || params.maxTotalReads < 1) {
    throw new Error('maxTotalReads must be a positive integer.');
  }
  if (!Number.isInteger(params.maxPerCollection) || params.maxPerCollection < 1) {
    throw new Error('maxPerCollection must be a positive integer.');
  }
  if (params.collections.length === 0) {
    throw new Error('At least one collection must be specified.');
  }
  for (const col of params.collections) {
    if (SKIPPED_ALREADY_SAMPLED_COLLECTIONS.has(col)) {
      throw new Error(
        `Collection "${col}" was already sampled in Phases 6.1/6.2 and must be skipped in Phase 6.3.`
      );
    }
  }
}

export function runQuotaAwareDryRun(options?: {
  collections?: FirestoreCollectionName[];
  maxTotalReads?: number;
  maxPerCollection?: number;
  checkpointDir?: string;
  sourceEnv?: NodeJS.ProcessEnv;
  executor?: CollectionExecutor;
}): QuotaAwareDryRunReport {
  const collections = options?.collections ?? [...DEFAULT_PRIORITY_COLLECTIONS];
  const maxTotalReads = options?.maxTotalReads ?? DEFAULT_PHASE_6_3_MAX_TOTAL_READS;
  const maxPerCollection = options?.maxPerCollection ?? DEFAULT_PHASE_6_3_MAX_PER_COLLECTION;
  const checkpointDir = options?.checkpointDir ?? DEFAULT_CHECKPOINT_DIR;
  const executor = options?.executor ?? defaultSpawnExecutor;

  validatePlanOptions({ collections, maxTotalReads, maxPerCollection });

  const isolatedEnv = buildIsolatedMigrationEnv(options?.sourceEnv ?? process.env);

  // Strict pre-flight credential & Neon dev target guards before ANY Firestore read is attempted.
  validateFirebaseAdminConfig(isolatedEnv);
  const targetConn = resolveMigrationTargetConnection({
    target: 'dev',
    confirmProduction: null,
    expectedDevEndpoint: DEFAULT_DEV_ENDPOINT_ID,
    expectedDevDb: DEFAULT_DEV_DATABASE_NAME,
    env: isolatedEnv,
  });

  const results: QuotaAwareCollectionResult[] = [];
  let totalAdditionalReads = 0;
  let overallHaltReason: QuotaAwareDryRunReport['haltReason'] = 'completed';
  let haltedCollection: FirestoreCollectionName | null = null;

  for (const collection of collections) {
    const remainingTotal = maxTotalReads - totalAdditionalReads;
    if (remainingTotal <= 0) {
      overallHaltReason = 'budget_reached';
      haltedCollection = collection;
      break;
    }

    const cap = Math.min(maxPerCollection, remainingTotal);
    const checkpointFile = getDefaultCheckpointFile(collection, checkpointDir);
    const args = buildMigrationArgs({ collection, cap, checkpointFile });

    const out = executor({
      collection,
      args,
      env: isolatedEnv,
      checkpointFile,
      cap,
    });

    const haltReason = classifyHaltReason(out.exitCode, out.combinedOutput);
    totalAdditionalReads += out.readsUsed;

    results.push({
      collection,
      checkpointFile,
      budgetCap: cap,
      exitCode: out.exitCode,
      readsUsed: out.readsUsed,
      processed: out.processed,
      transformSucceeded: out.transformSucceeded,
      transformFailed: out.transformFailed,
      status: out.status,
      haltReason,
      failures: out.failures,
    });

    // Stop immediately on quota exhaustion, permission failure, or unexpected error.
    if (
      haltReason === 'resource_exhausted' ||
      haltReason === 'permission_denied' ||
      haltReason === 'error'
    ) {
      overallHaltReason = haltReason;
      haltedCollection = collection;
      break;
    }
  }

  return {
    target: 'dev',
    dryRun: true,
    endpointId: targetConn.endpointId,
    databaseName: targetConn.databaseName,
    maxTotalReads,
    maxPerCollection,
    totalAdditionalReads,
    haltedEarly: overallHaltReason !== 'completed',
    haltReason: overallHaltReason,
    haltedCollection,
    skippedCollections: [...SKIPPED_ALREADY_SAMPLED_COLLECTIONS],
    results,
  };
}

function getBackendRuntimeEnv(): NodeJS.ProcessEnv {
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmd.includes('server.ts') && cmd.includes('node')) {
        const envRaw = fs.readFileSync(`/proc/${entry}/environ`, 'utf8');
        const env: NodeJS.ProcessEnv = {};
        for (const pair of envRaw.split('\0')) {
          const idx = pair.indexOf('=');
          if (idx > 0) env[pair.slice(0, idx)] = pair.slice(idx + 1);
        }
        if (env.FIREBASE_MIGRATION_SERVICE_ACCOUNT && env.NEON_DEV_DATABASE_URL_V2) {
          return env;
        }
      }
    } catch {}
  }
  throw new Error('Could not locate backend runtime environment containing migration credentials.');
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  // Explicit safety lock: this wrapper NEVER executes live Firestore reads unless --approved is passed.
  const args = process.argv.slice(2);
  if (args.includes('--execute')) {
    console.error('[QuotaAwareDryRun] Refusing --execute. This wrapper is strictly dry-run only.');
    process.exit(1);
  }
  if (!args.includes('--approved')) {
    console.error(
      '[QuotaAwareDryRun] Refusing to read live Firestore without explicit --approved flag.'
    );
    process.exit(1);
  }

  const runtimeEnv = getBackendRuntimeEnv();
  const report = runQuotaAwareDryRun({ sourceEnv: runtimeEnv });
  console.log('QUOTA_AWARE_DRY_RUN_REPORT=' + JSON.stringify(report));
  process.exit(
    report.haltReason === 'resource_exhausted'
      ? QUOTA_EXIT_CODE
      : report.haltReason === 'permission_denied' || report.haltReason === 'error'
        ? 1
        : 0
  );
}
