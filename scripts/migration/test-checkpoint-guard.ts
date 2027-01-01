import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertCheckpointModeCompatibility,
  createInitialCheckpoint,
  loadCheckpoint,
  prepareMigrationCheckpointState,
  saveCheckpointAtomically,
} from './checkpoint.ts';

function runTests() {
  let passed = 0;
  const pass = (name: string) => {
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dgn-checkpoint-guard-'));
  try {
    // 1. Actual execution rejects a dry-run checkpoint without modifying the file
    const dryRunFile = path.join(tmpDir, 'phase-6-2-users.json');
    const dryState = createInitialCheckpoint({
      target: 'dev',
      endpointId: 'ep-lively-rain-boqjlzjo',
      databaseName: 'neondb',
      dryRun: true,
    });
    dryState.collections.users.status = 'paused_quota';
    dryState.collections.users.processedCount = 20;
    dryState.collections.users.writtenCount = 20;
    dryState.collections.users.readsUsed = 20;
    dryState.collections.users.lastDocId = 'user_doc_20';
    saveCheckpointAtomically(dryRunFile, dryState);
    const originalDryRaw = fs.readFileSync(dryRunFile, 'utf8');

    assert.throws(
      () =>
        loadCheckpoint(dryRunFile, 'dev', { dryRun: false }),
      /dry-run checkpoint cannot be resumed for actual execution.*new --checkpoint-file/i
    );
    assert.throws(
      () =>
        prepareMigrationCheckpointState({
          checkpointFile: dryRunFile,
          target: 'dev',
          endpointId: 'ep-lively-rain-boqjlzjo',
          databaseName: 'neondb',
          dryRun: false,
          resume: true,
          resetCheckpoint: false,
        }),
      /Refusing to resume dry-run checkpoint.*--execute/i
    );
    // File on disk must be byte-for-byte unchanged after rejection.
    assert.equal(fs.readFileSync(dryRunFile, 'utf8'), originalDryRaw);
    pass('execute_rejects_dry_run_checkpoint_without_mutation');

    // 2. Actual execution also rejects a checkpoint missing/invalid dryRun flag
    const missingFlagFile = path.join(tmpDir, 'missing-dryrun-flag.json');
    const corrupt = JSON.parse(originalDryRaw);
    delete corrupt.dryRun;
    fs.writeFileSync(missingFlagFile, JSON.stringify(corrupt, null, 2), 'utf8');
    const originalMissingRaw = fs.readFileSync(missingFlagFile, 'utf8');

    assert.throws(
      () =>
        prepareMigrationCheckpointState({
          checkpointFile: missingFlagFile,
          target: 'dev',
          endpointId: 'ep-lively-rain-boqjlzjo',
          databaseName: 'neondb',
          dryRun: false,
          resume: true,
          resetCheckpoint: false,
        }),
      /dryRun flag is missing or invalid/i
    );
    assert.equal(fs.readFileSync(missingFlagFile, 'utf8'), originalMissingRaw);
    pass('execute_rejects_missing_dry_run_flag');

    // 3. Pure mode guard rejects dryRun:true for execute without mutating input object
    const inMemoryDry = { dryRun: true };
    assert.throws(
      () => assertCheckpointModeCompatibility(inMemoryDry, 'mem.json', false),
      /new --checkpoint-file/i
    );
    assert.equal(inMemoryDry.dryRun, true);
    pass('pure_guard_does_not_mutate_input_state');

    // 4. Actual execution accepts a valid execution checkpoint (dryRun: false) and preserves cursor
    const execFile = path.join(tmpDir, 'exec-users.json');
    const execState = createInitialCheckpoint({
      target: 'dev',
      endpointId: 'ep-lively-rain-boqjlzjo',
      databaseName: 'neondb',
      dryRun: false,
    });
    execState.collections.agents.status = 'completed';
    execState.collections.agents.processedCount = 13;
    execState.collections.agents.writtenCount = 13;
    execState.collections.users.status = 'paused_quota';
    execState.collections.users.processedCount = 20;
    execState.collections.users.lastDocId = 'exec_user_20';
    saveCheckpointAtomically(execFile, execState);

    const resumedExec = prepareMigrationCheckpointState({
      checkpointFile: execFile,
      target: 'dev',
      endpointId: 'ep-lively-rain-boqjlzjo',
      databaseName: 'neondb',
      dryRun: false,
      resume: true,
      resetCheckpoint: false,
    });
    assert.equal(resumedExec.dryRun, false);
    assert.equal(resumedExec.collections.agents.status, 'completed');
    assert.equal(resumedExec.collections.users.status, 'paused_quota');
    assert.equal(resumedExec.collections.users.lastDocId, 'exec_user_20');
    pass('execute_resumes_valid_execution_checkpoint');

    // 5. Dry-run resumes its own dry-run checkpoint normally
    const resumedDry = prepareMigrationCheckpointState({
      checkpointFile: dryRunFile,
      target: 'dev',
      endpointId: 'ep-lively-rain-boqjlzjo',
      databaseName: 'neondb',
      dryRun: true,
      resume: true,
      resetCheckpoint: false,
    });
    assert.equal(resumedDry.dryRun, true);
    assert.equal(resumedDry.collections.users.status, 'paused_quota');
    assert.equal(resumedDry.collections.users.processedCount, 20);
    assert.equal(resumedDry.collections.users.lastDocId, 'user_doc_20');
    pass('dry_run_resumes_own_checkpoint');

    // 6. New execution with a fresh checkpoint path starts clean (dryRun: false)
    const freshExecFile = path.join(tmpDir, 'fresh-exec.json');
    const freshState = prepareMigrationCheckpointState({
      checkpointFile: freshExecFile,
      target: 'dev',
      endpointId: 'ep-lively-rain-boqjlzjo',
      databaseName: 'neondb',
      dryRun: false,
      resume: true,
      resetCheckpoint: false,
    });
    assert.equal(freshState.dryRun, false);
    assert.equal(freshState.collections.users.status, 'pending');
    assert.equal(freshState.collections.users.lastDocId, null);
    assert.equal(fs.existsSync(freshExecFile), false);
    pass('execute_with_new_checkpoint_path_starts_clean');

    // 7. Static sequence check: migrate.ts validates checkpoint BEFORE pool.connect() & initAdminFirestore()
    const migrateSrc = fs.readFileSync('scripts/migration/migrate.ts', 'utf8');
    const prepareIdx = migrateSrc.indexOf('prepareMigrationCheckpointState(');
    const poolConnectIdx = migrateSrc.indexOf('await pool.connect()');
    const initFirestoreIdx = migrateSrc.indexOf('const db = initAdminFirestore()');
    assert.equal(prepareIdx > -1, true, 'Expected migrate.ts to call prepareMigrationCheckpointState');
    assert.equal(poolConnectIdx > -1, true);
    assert.equal(initFirestoreIdx > -1, true);
    assert.equal(
      prepareIdx < poolConnectIdx,
      true,
      'Checkpoint compatibility guard must execute before pool.connect()'
    );
    assert.equal(
      prepareIdx < initFirestoreIdx,
      true,
      'Checkpoint compatibility guard must execute before initAdminFirestore()'
    );
    pass('migrate_ts_validates_checkpoint_before_db_and_firestore');

    console.log(`ALL_CHECKPOINT_GUARD_TESTS_PASSED=${passed}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests();
