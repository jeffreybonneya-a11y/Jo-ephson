import fs from 'node:fs';
import path from 'node:path';
import { ALL_COLLECTION_NAMES } from './config.ts';
import type {
  CollectionCheckpoint,
  FailedRecordEntry,
  FirestoreCollectionName,
  MigrationCheckpointState,
  MigrationTarget,
} from './types.ts';
import { hashDocIdForReport, redactSensitiveText } from './transformers.ts';

function createEmptyCollectionCheckpoint(
  collection: FirestoreCollectionName
): CollectionCheckpoint {
  return {
    collection,
    status: 'pending',
    lastDocId: null,
    readsUsed: 0,
    processedCount: 0,
    writtenCount: 0,
    skippedCount: 0,
    failedCount: 0,
    startedAtIso: null,
    updatedAtIso: null,
    completedAtIso: null,
  };
}

export function createInitialCheckpoint(params: {
  target: MigrationTarget;
  endpointId: string | null;
  databaseName: string | null;
  dryRun: boolean;
}): MigrationCheckpointState {
  const nowIso = new Date().toISOString();
  const collections = {} as Record<FirestoreCollectionName, CollectionCheckpoint>;
  for (const name of ALL_COLLECTION_NAMES) {
    collections[name] = createEmptyCollectionCheckpoint(name);
  }
  return {
    schemaVersion: 1,
    target: params.target,
    endpointId: params.endpointId,
    databaseName: params.databaseName,
    dryRun: params.dryRun,
    totalReadsUsed: 0,
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
    collections,
    failures: [],
  };
}

export function loadCheckpoint(
  checkpointFile: string,
  expectedTarget: MigrationTarget
): MigrationCheckpointState | null {
  if (!fs.existsSync(checkpointFile)) {
    return null;
  }
  const parsed = JSON.parse(fs.readFileSync(checkpointFile, 'utf8')) as MigrationCheckpointState;
  if (!parsed || parsed.schemaVersion !== 1) {
    throw new Error(`Unsupported checkpoint format in ${checkpointFile}.`);
  }
  if (parsed.target !== expectedTarget) {
    throw new Error(
      `Checkpoint target mismatch: file is for "${parsed.target}", but CLI requested "${expectedTarget}".`
    );
  }
  // Backfill any newly added collections without losing existing progress.
  for (const name of ALL_COLLECTION_NAMES) {
    if (!parsed.collections[name]) {
      parsed.collections[name] = createEmptyCollectionCheckpoint(name);
    }
  }
  return parsed;
}

/**
 * Atomic write-to-temp + rename so an interrupted process or crash never corrupts the checkpoint.
 */
export function saveCheckpointAtomically(
  checkpointFile: string,
  state: MigrationCheckpointState
): void {
  state.updatedAtIso = new Date().toISOString();
  const dir = path.dirname(checkpointFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${checkpointFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, checkpointFile);
}

export function recordRedactedFailure(
  state: MigrationCheckpointState,
  collection: FirestoreCollectionName,
  docId: string,
  error: unknown
): FailedRecordEntry {
  const { docIdHash, docIdPrefix } = hashDocIdForReport(docId);
  const entry: FailedRecordEntry = {
    collection,
    docIdHash,
    docIdPrefix,
    reason: redactSensitiveText(error),
    timestampIso: new Date().toISOString(),
  };
  // Keep failure list bounded so checkpoints stay compact.
  if (state.failures.length < 500) {
    state.failures.push(entry);
  }
  return entry;
}
