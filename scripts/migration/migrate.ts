import admin from 'firebase-admin';
import { getFirestore as getAdminFirestore, FieldPath } from 'firebase-admin/firestore';
import pg from 'pg';
import type { PoolClient } from 'pg';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_CHECKPOINT_FILE,
  DEFAULT_DEV_DATABASE_NAME,
  DEFAULT_DEV_ENDPOINT_ID,
  DEFAULT_MAX_READS,
  MAX_BATCH_SIZE,
  resolveCollectionSubset,
  resolveMigrationTargetConnection,
  validateFirebaseAdminConfig,
} from './config.ts';
import {
  createInitialCheckpoint,
  loadCheckpoint,
  recordRedactedFailure,
  saveCheckpointAtomically,
} from './checkpoint.ts';
import { runDatabaseValidation, upsertRow } from './queries.ts';
import {
  redactSensitiveText,
  transformAgent,
  transformAgentCommission,
  transformAgentOrder,
  transformAgentStore,
  transformAppDownload,
  transformAuditLog,
  transformBookingCode,
  transformBookingCodePurchase,
  transformBundle,
  transformComplaint,
  transformDeletedOrder,
  transformEfootballOrder,
  transformMessage,
  transformMoolreCallbackEvent,
  transformOrder,
  transformProfitRequest,
  transformReferral,
  transformServiceStatus,
  transformSetting,
  transformStreamAccess,
  transformUnmatchedPayment,
  transformUser,
  transformWalletTransaction,
  validateCollectionTransform,
} from './transformers.ts';
import type {
  FirestoreCollectionName,
  MigrationCheckpointState,
  MigrationCliOptions,
  MigrationTarget,
} from './types.ts';

function parseCliArgs(argv: string[]): MigrationCliOptions {
  let target: MigrationTarget = 'dev';
  let execute = false;
  let validateOnly = false;
  let resume = false;
  let resetCheckpoint = false;
  let batchSize = DEFAULT_BATCH_SIZE;
  let maxReads = DEFAULT_MAX_READS;
  let collectionsRaw: string[] | null = null;
  let checkpointFile = DEFAULT_CHECKPOINT_FILE;
  let confirmProduction: string | null = null;
  let expectedDevEndpoint = DEFAULT_DEV_ENDPOINT_ID;
  let expectedDevDb = DEFAULT_DEV_DATABASE_NAME;

  for (const arg of argv) {
    if (arg === '--execute') execute = true;
    else if (arg === '--dry-run') execute = false;
    else if (arg === '--validate-only') validateOnly = true;
    else if (arg === '--resume') resume = true;
    else if (arg === '--reset-checkpoint') resetCheckpoint = true;
    else if (arg.startsWith('--target=')) {
      const val = arg.slice('--target='.length).trim().toLowerCase();
      if (val !== 'dev' && val !== 'production') {
        throw new Error(`Invalid --target value "${val}". Expected "dev" or "production".`);
      }
      target = val;
    } else if (arg.startsWith('--batch-size=')) {
      const n = Number(arg.slice('--batch-size='.length));
      if (!Number.isInteger(n) || n < 1 || n > MAX_BATCH_SIZE) {
        throw new Error(`--batch-size must be an integer between 1 and ${MAX_BATCH_SIZE}.`);
      }
      batchSize = n;
    } else if (arg.startsWith('--max-reads=')) {
      const n = Number(arg.slice('--max-reads='.length));
      if (!Number.isInteger(n) || n < 1) {
        throw new Error('--max-reads must be a positive integer.');
      }
      maxReads = n;
    } else if (arg.startsWith('--collections=')) {
      collectionsRaw = arg.slice('--collections='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--checkpoint-file=')) {
      checkpointFile = arg.slice('--checkpoint-file='.length).trim() || DEFAULT_CHECKPOINT_FILE;
    } else if (arg.startsWith('--confirm-production=')) {
      confirmProduction = arg.slice('--confirm-production='.length).trim();
    } else if (arg.startsWith('--expected-dev-endpoint=')) {
      expectedDevEndpoint = arg.slice('--expected-dev-endpoint='.length).trim();
    } else if (arg.startsWith('--expected-dev-db=')) {
      expectedDevDb = arg.slice('--expected-dev-db='.length).trim();
    } else if (arg === '--help' || arg === '-h') {
      printUsageAndExit(0);
    } else {
      throw new Error(`Unknown CLI flag "${arg}". Run with --help for usage.`);
    }
  }

  return {
    target,
    dryRun: !execute,
    execute,
    validateOnly,
    resume,
    resetCheckpoint,
    batchSize,
    maxReads,
    collections: resolveCollectionSubset(collectionsRaw),
    checkpointFile,
    confirmProduction,
    expectedDevEndpoint,
    expectedDevDb,
  };
}

function printUsageAndExit(code: number): never {
  console.log(`
DataGhanaNow Firestore -> Neon PostgreSQL Resumable Migration CLI (Phase 4)

Default mode is SAFE DRY-RUN (never writes to PostgreSQL and defaults to dev branch only).

Usage:
  npx tsx scripts/migration/migrate.ts [options]

Options:
  --target=dev|production                 Target database branch (default: dev)
  --dry-run                               Validate transforms without writing to PostgreSQL (default)
  --execute                               Enable PostgreSQL writes (idempotent upserts)
  --validate-only                         Run read-only PostgreSQL reconciliation checks only (no Firestore reads)
  --collections=a,b,c                     Comma-separated subset of Firestore collections (always run in FK order)
  --batch-size=50                         Docs fetched per paginated Firestore query (1..${MAX_BATCH_SIZE})
  --max-reads=500                         Hard cap on Firestore reads for this invocation (prevents quota exhaustion)
  --resume                                Continue from saved checkpoint file
  --reset-checkpoint                      Start a fresh checkpoint file
  --checkpoint-file=PATH                  Checkpoint path (default: ${DEFAULT_CHECKPOINT_FILE})
  --confirm-production=TOKEN              Required explicit confirmation token when --target=production

Required Environment (Firestore read modes):
  FIREBASE_MIGRATION_SERVICE_ACCOUNT      Dedicated read-only credential JSON for gen-lang-client-0995971216 (never falls back to FIREBASE_SERVICE_ACCOUNT)
  FIREBASE_PROJECT_ID                     Must equal gen-lang-client-0995971216
  FIREBASE_DATABASE_ID                    Must equal ai-studio-a987bde9-8b24-4701-9f29-ec4c734ab001
`);
  process.exit(code);
}

function initAdminFirestore() {
  const validated = validateFirebaseAdminConfig(process.env);
  const appName = 'dgn-migration-reader';
  const app =
    admin.apps.find((a) => a?.name === appName) ||
    admin.initializeApp(
      {
        credential: admin.credential.cert(validated.serviceAccount),
        projectId: validated.projectId,
      },
      appName
    );
  return getAdminFirestore(app, validated.databaseId);
}

const QUOTA_EXIT_CODE = 75;

function isQuotaOrTransientError(err: unknown): boolean {
  const code = String((err as any)?.code ?? '').toUpperCase();
  const msg = String((err as any)?.message ?? '').toUpperCase();
  return (
    code === '8' ||
    code === '4' ||
    code === '14' ||
    code === 'RESOURCE_EXHAUSTED' ||
    code === 'DEADLINE_EXCEEDED' ||
    code === 'UNAVAILABLE' ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('QUOTA') ||
    msg.includes('429')
  );
}

async function persistDocument(
  client: PoolClient,
  collection: FirestoreCollectionName,
  docId: string,
  data: Record<string, any>
): Promise<void> {
  switch (collection) {
    case 'service_status':
      await upsertRow(client, 'service_availability', transformServiceStatus(docId, data), ['service_id'], 'update');
      return;
    case 'settings':
      await upsertRow(client, 'app_settings', transformSetting(docId, data), ['setting_key'], 'update');
      return;
    case 'bundles':
      await upsertRow(client, 'products_bundles', transformBundle(docId, data, 'data_bundle'), ['id'], 'update');
      return;
    case 'efootballProducts':
      await upsertRow(client, 'products_bundles', transformBundle(docId, data, 'efootball_coin'), ['id'], 'update');
      return;
    case 'booking_codes':
      await upsertRow(client, 'booking_codes', transformBookingCode(docId, data), ['id'], 'update');
      return;
    case 'users': {
      const { customer, walletBalance } = transformUser(docId, data);
      await upsertRow(client, 'customers', customer, ['id'], 'update');
      await upsertRow(client, 'wallet_balances', walletBalance, ['customer_id'], 'update');
      return;
    }
    case 'agents': {
      const { agent, prices } = transformAgent(docId, data);
      await upsertRow(client, 'agents', agent, ['id'], 'update');
      for (const p of prices) {
        await upsertRow(client, 'agent_bundle_prices', p, ['agent_id', 'bundle_id'], 'update');
      }
      return;
    }
    case 'agent_stores': {
      const { prices } = transformAgentStore(docId, data);
      for (const p of prices) {
        await upsertRow(client, 'agent_bundle_prices', p, ['agent_id', 'bundle_id'], 'update');
      }
      return;
    }
    case 'orders': {
      const { order, payment } = transformOrder(docId, data);
      await upsertRow(client, 'orders', order, ['id'], 'update');
      if (payment) {
        await upsertRow(client, 'payments', payment, ['provider', 'payment_reference'], 'update');
      }
      return;
    }
    case 'agent_orders':
      await upsertRow(client, 'agent_orders', transformAgentOrder(docId, data), ['id'], 'update');
      return;
    case 'efootballOrders':
      await upsertRow(client, 'efootball_orders', transformEfootballOrder(docId, data), ['id'], 'update');
      return;
    case 'booking_code_purchases':
    case 'booking_code_orders':
      await upsertRow(
        client,
        'booking_code_purchases',
        transformBookingCodePurchase(docId, data, collection),
        ['id'],
        'update'
      );
      return;
    case 'streamAccess':
      await upsertRow(client, 'stream_access', transformStreamAccess(docId, data), ['id'], 'update');
      return;
    case 'wallet_transactions':
      await upsertRow(client, 'wallet_transactions', transformWalletTransaction(docId, data), ['id'], 'update');
      return;
    case 'agent_commissions':
      await upsertRow(client, 'agent_commissions', transformAgentCommission(docId, data), ['id'], 'update');
      return;
    case 'profit_requests':
      await upsertRow(client, 'profit_requests', transformProfitRequest(docId, data), ['id'], 'update');
      return;
    case 'referrals':
      await upsertRow(client, 'referrals', transformReferral(docId, data), ['id'], 'update');
      return;
    case 'deleted_orders':
      // Append-only immutable table: NEVER UPDATE on conflict.
      await upsertRow(client, 'deleted_orders', transformDeletedOrder(docId, data), ['id'], 'nothing');
      return;
    case 'unmatched_payments':
      await upsertRow(client, 'unmatched_payments', transformUnmatchedPayment(docId, data), ['id'], 'update');
      return;
    case 'audit_logs':
      // Append-only immutable table: NEVER UPDATE on conflict.
      await upsertRow(client, 'audit_logs', transformAuditLog(docId, data), ['id'], 'nothing');
      return;
    case 'moolre_callback_events':
      await upsertRow(
        client,
        'payment_callback_events',
        transformMoolreCallbackEvent(docId, data),
        ['provider', 'event_id'],
        'update'
      );
      return;
    case 'complaints':
      await upsertRow(client, 'support_complaints', transformComplaint(docId, data), ['id'], 'update');
      return;
    case 'messages':
      await upsertRow(client, 'support_messages', transformMessage(docId, data), ['id'], 'update');
      return;
    case 'app_downloads':
      await upsertRow(client, 'app_downloads', transformAppDownload(docId, data), ['id'], 'update');
      return;
    default: {
      const _exhaustive: never = collection;
      throw new Error(`Unhandled Firestore collection in persistDocument: ${String(_exhaustive)}`);
    }
  }
}

function validateDryRunTransform(collection: FirestoreCollectionName, docId: string, data: Record<string, any>): void {
  validateCollectionTransform(collection, docId, data);
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const targetConn = resolveMigrationTargetConnection({
    target: opts.target,
    confirmProduction: opts.confirmProduction,
    expectedDevEndpoint: opts.expectedDevEndpoint,
    expectedDevDb: opts.expectedDevDb,
  });

  console.log(
    `[Migration] Mode=${opts.validateOnly ? 'VALIDATE_ONLY' : opts.dryRun ? 'DRY_RUN' : 'EXECUTE'} ` +
      `Target=${opts.target} Endpoint=${targetConn.endpointId} DB=${targetConn.databaseName} ` +
      `BatchSize=${opts.batchSize} MaxReads=${opts.maxReads}`
  );

  const pool = new pg.Pool({
    connectionString: targetConn.connectionString,
    max: 2,
    connectionTimeoutMillis: 15_000,
    statement_timeout: 30_000,
    ssl: { rejectUnauthorized: true },
  });

  const pgClient = await pool.connect();
  try {
    if (opts.validateOnly) {
      const report = await runDatabaseValidation(pgClient, opts.target, targetConn.endpointId, targetConn.databaseName);
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.ok ? 0 : 1;
      return;
    }

    const db = initAdminFirestore();
    let state: MigrationCheckpointState;
    if (opts.resume && !opts.resetCheckpoint) {
      state =
        loadCheckpoint(opts.checkpointFile, opts.target) ||
        createInitialCheckpoint({
          target: opts.target,
          endpointId: targetConn.endpointId,
          databaseName: targetConn.databaseName,
          dryRun: opts.dryRun,
        });
    } else {
      state = createInitialCheckpoint({
        target: opts.target,
        endpointId: targetConn.endpointId,
        databaseName: targetConn.databaseName,
        dryRun: opts.dryRun,
      });
    }

    state.dryRun = opts.dryRun;
    state.endpointId = targetConn.endpointId;
    state.databaseName = targetConn.databaseName;

    let sessionReads = 0;

    for (const collection of opts.collections) {
      const cp = state.collections[collection];
      if (opts.resume && cp.status === 'completed') {
        console.log(`[Migration] Skipping ${collection} (already completed in checkpoint).`);
        continue;
      }

      cp.status = 'in_progress';
      cp.startedAtIso = cp.startedAtIso || new Date().toISOString();
      cp.updatedAtIso = new Date().toISOString();
      saveCheckpointAtomically(opts.checkpointFile, state);

      while (true) {
        const remainingReads = opts.maxReads - sessionReads;
        if (remainingReads <= 0) {
          cp.status = 'paused_quota';
          saveCheckpointAtomically(opts.checkpointFile, state);
          console.log(
            `[Migration] HaltReason=BUDGET_REACHED Read budget reached (${opts.maxReads}). Checkpoint saved; re-run with --resume.`
          );
          return;
        }

        const pageLimit = Math.min(opts.batchSize, remainingReads);
        let q = db.collection(collection).orderBy(FieldPath.documentId()).limit(pageLimit);
        if (cp.lastDocId) {
          q = q.startAfter(cp.lastDocId);
        }

        let snap;
        try {
          snap = await q.get();
        } catch (err) {
          if (isQuotaOrTransientError(err)) {
            cp.status = 'paused_quota';
            saveCheckpointAtomically(opts.checkpointFile, state);
            console.warn(
              `[Migration] HaltReason=RESOURCE_EXHAUSTED Paused ${collection} due to Firestore quota/transient error: ${redactSensitiveText(err)}`
            );
            process.exitCode = QUOTA_EXIT_CODE;
            return;
          }
          cp.status = 'failed';
          saveCheckpointAtomically(opts.checkpointFile, state);
          throw err;
        }

        sessionReads += snap.size;
        cp.readsUsed += snap.size;
        state.totalReadsUsed += snap.size;

        if (snap.empty) {
          cp.status = 'completed';
          cp.completedAtIso = new Date().toISOString();
          saveCheckpointAtomically(opts.checkpointFile, state);
          console.log(
            `[Migration] Completed ${collection}: processed=${cp.processedCount} written=${cp.writtenCount} failed=${cp.failedCount}`
          );
          break;
        }

        if (!opts.dryRun) {
          await pgClient.query('BEGIN');
        }
        try {
          for (const docSnap of snap.docs) {
            const docId = docSnap.id;
            const docData = docSnap.data() || {};
            cp.processedCount += 1;
            cp.lastDocId = docId;

            try {
              if (opts.dryRun) {
                validateDryRunTransform(collection, docId, docData);
                cp.writtenCount += 1;
              } else {
                await pgClient.query('SAVEPOINT sp_doc');
                try {
                  await persistDocument(pgClient, collection, docId, docData);
                  await pgClient.query('RELEASE SAVEPOINT sp_doc');
                  cp.writtenCount += 1;
                } catch (docErr) {
                  await pgClient.query('ROLLBACK TO SAVEPOINT sp_doc');
                  await pgClient.query('RELEASE SAVEPOINT sp_doc');
                  throw docErr;
                }
              }
            } catch (docErr) {
              cp.failedCount += 1;
              recordRedactedFailure(state, collection, docId, docErr);
            }
          }
          if (!opts.dryRun) {
            await pgClient.query('COMMIT');
          }
        } catch (batchErr) {
          if (!opts.dryRun) {
            await pgClient.query('ROLLBACK');
          }
          throw batchErr;
        }

        cp.updatedAtIso = new Date().toISOString();
        saveCheckpointAtomically(opts.checkpointFile, state);
        console.log(
          `[Migration] Progress ${collection}: processed=${cp.processedCount} written=${cp.writtenCount} failed=${cp.failedCount} sessionReads=${sessionReads}/${opts.maxReads}`
        );

        if (snap.size < pageLimit) {
          cp.status = 'completed';
          cp.completedAtIso = new Date().toISOString();
          saveCheckpointAtomically(opts.checkpointFile, state);
          console.log(
            `[Migration] Completed ${collection}: processed=${cp.processedCount} written=${cp.writtenCount} failed=${cp.failedCount}`
          );
          break;
        }
      }
    }

    if (!opts.dryRun) {
      const report = await runDatabaseValidation(pgClient, opts.target, targetConn.endpointId, targetConn.databaseName);
      console.log('[Migration] Validation Report:', JSON.stringify(report, null, 2));
      process.exitCode = report.ok ? 0 : 1;
    } else {
      console.log('[Migration] Dry-run completed cleanly. Zero PostgreSQL writes were performed.');
    }
  } finally {
    pgClient.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[Migration] Aborted:', redactSensitiveText(err));
  process.exit(1);
});
