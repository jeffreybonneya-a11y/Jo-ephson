import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFAULT_DEV_DATABASE_NAME,
  DEFAULT_DEV_ENDPOINT_ID,
  EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
  EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
} from './config.ts';
import {
  buildDirectNodeInvocation,
  buildIsolatedMigrationEnv,
  buildMigrationArgs,
  classifyHaltReason,
  createSpawnExecutor,
  DEFAULT_PHASE_6_3_MAX_PER_COLLECTION,
  DEFAULT_PHASE_6_3_MAX_TOTAL_READS,
  DEFAULT_PRIORITY_COLLECTIONS,
  hasExplicitMigrationEnv,
  MAX_ERROR_SUMMARY_LENGTH,
  parseWrapperCliOptions,
  QUOTA_EXIT_CODE,
  redactDiagnosticText,
  resolveLocalTsxCliPath,
  resolveWrapperSourceEnv,
  runQuotaAwareDryRun,
  SKIPPED_ALREADY_SAMPLED_COLLECTIONS,
  summarizeExecutionError,
  validatePlanOptions,
} from './dry-run-quota-aware.ts';
import type { FirestoreCollectionName } from './types.ts';

function makeValidEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin',
    HOME: '/tmp',
    FIREBASE_MIGRATION_SERVICE_ACCOUNT: JSON.stringify({
      type: 'service_account',
      project_id: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
      client_email: `dataghananow-migration@${EXPECTED_MIGRATION_FIREBASE_PROJECT_ID}.iam.gserviceaccount.com`,
      private_key: '-----BEGIN PRIVATE KEY-----\nSYNTHETIC\n-----END PRIVATE KEY-----\n',
    }),
    FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
    FIREBASE_DATABASE_ID: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
    NEON_DEV_DATABASE_URL_V2: `postgresql://user:pass@${DEFAULT_DEV_ENDPOINT_ID}.example.neon.tech/${DEFAULT_DEV_DATABASE_NAME}`,
    // Deliberately include production vars to prove isolation strips them out.
    FIREBASE_SERVICE_ACCOUNT: '{"project_id":"dataghananow-moolre-staging"}',
    DATABASE_URL: 'postgresql://prod:secret@prod.example.neon.tech/prod',
  };
}

function runTests() {
  let passed = 0;
  const pass = (name: string) => {
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  // 1. Default priority & limits
  assert.deepEqual(DEFAULT_PRIORITY_COLLECTIONS, ['users', 'agents', 'orders']);
  assert.equal(DEFAULT_PHASE_6_3_MAX_TOTAL_READS, 30);
  assert.equal(DEFAULT_PHASE_6_3_MAX_PER_COLLECTION, 10);
  assert.equal(SKIPPED_ALREADY_SAMPLED_COLLECTIONS.has('service_status'), true);
  assert.equal(SKIPPED_ALREADY_SAMPLED_COLLECTIONS.has('settings'), true);
  assert.equal(SKIPPED_ALREADY_SAMPLED_COLLECTIONS.has('bundles'), true);
  pass('default_priority_and_limits');

  // 2. Rejects already-sampled collections
  for (const skipped of ['service_status', 'settings', 'bundles'] as FirestoreCollectionName[]) {
    assert.throws(
      () => validatePlanOptions({ collections: [skipped], maxTotalReads: 30, maxPerCollection: 10 }),
      /already sampled/
    );
  }
  pass('rejects_already_sampled_collections');

  // 3. Strictly isolates child env (strips FIREBASE_SERVICE_ACCOUNT and DATABASE_URL)
  const isolated = buildIsolatedMigrationEnv(makeValidEnv());
  assert.equal(Boolean(isolated.FIREBASE_MIGRATION_SERVICE_ACCOUNT), true);
  assert.equal(Boolean(isolated.NEON_DEV_DATABASE_URL_V2), true);
  assert.equal('FIREBASE_SERVICE_ACCOUNT' in isolated, false);
  assert.equal('DATABASE_URL' in isolated, false);
  pass('env_isolation_strips_production_vars');

  // 4. Generated CLI args always enforce dev, dry-run, resume, and cap
  const args = buildMigrationArgs({
    collection: 'users',
    cap: 10,
    checkpointFile: 'database/checkpoints/phase-6-2-users.json',
  });
  assert.equal(args.includes('--target=dev'), true);
  assert.equal(args.includes('--dry-run'), true);
  assert.equal(args.includes('--resume'), true);
  assert.equal(args.includes('--max-reads=10'), true);
  assert.equal(args.includes('--batch-size=10'), true);
  assert.equal(args.includes('--execute'), false);
  assert.equal(args.includes('--reset-checkpoint'), false);
  pass('args_enforce_dev_dry_run_resume_and_cap');

  // 5. Stops IMMEDIATELY on RESOURCE_EXHAUSTED (exit code 75) without touching agents or orders
  const callsQuota75: string[] = [];
  const reportQuota75 = runQuotaAwareDryRun({
    sourceEnv: makeValidEnv(),
    executor: ({ collection }) => {
      callsQuota75.push(collection);
      return {
        exitCode: QUOTA_EXIT_CODE,
        combinedOutput: '[Migration] HaltReason=RESOURCE_EXHAUSTED Paused users due to Firestore quota/transient error',
        readsUsed: 0,
        processed: 0,
        transformSucceeded: 0,
        transformFailed: 0,
        status: 'paused_quota',
        failures: [],
      };
    },
  });
  assert.deepEqual(callsQuota75, ['users']);
  assert.equal(reportQuota75.haltedEarly, true);
  assert.equal(reportQuota75.haltReason, 'resource_exhausted');
  assert.equal(reportQuota75.haltedCollection, 'users');
  assert.equal(reportQuota75.results.length, 1);
  pass('stops_immediately_on_resource_exhausted_exit_75');

  // 6. Stops IMMEDIATELY on RESOURCE_EXHAUSTED text even if exitCode is 0
  const callsQuotaText: string[] = [];
  const reportQuotaText = runQuotaAwareDryRun({
    sourceEnv: makeValidEnv(),
    executor: ({ collection }) => {
      callsQuotaText.push(collection);
      if (collection === 'users') {
        return {
          exitCode: 0,
          combinedOutput: '[Migration] HaltReason=BUDGET_REACHED',
          readsUsed: 10,
          processed: 10,
          transformSucceeded: 10,
          transformFailed: 0,
          status: 'paused_quota',
          failures: [],
        };
      }
      return {
        exitCode: 0,
        combinedOutput: '8 RESOURCE_EXHAUSTED: Quota limit exceeded',
        readsUsed: 0,
        processed: 0,
        transformSucceeded: 0,
        transformFailed: 0,
        status: 'paused_quota',
        failures: [],
      };
    },
  });
  assert.deepEqual(callsQuotaText, ['users', 'agents']);
  assert.equal(reportQuotaText.haltedEarly, true);
  assert.equal(reportQuotaText.haltReason, 'resource_exhausted');
  assert.equal(reportQuotaText.haltedCollection, 'agents');
  assert.equal(reportQuotaText.totalAdditionalReads, 10);
  pass('stops_immediately_on_resource_exhausted_message');

  // 7. Stops IMMEDIATELY on PERMISSION_DENIED
  const callsPerm: string[] = [];
  const reportPerm = runQuotaAwareDryRun({
    sourceEnv: makeValidEnv(),
    executor: ({ collection }) => {
      callsPerm.push(collection);
      return {
        exitCode: 1,
        combinedOutput: '7 PERMISSION_DENIED: Missing or insufficient permissions',
        readsUsed: 0,
        processed: 0,
        transformSucceeded: 0,
        transformFailed: 0,
        status: 'failed',
        failures: [],
      };
    },
  });
  assert.deepEqual(callsPerm, ['users']);
  assert.equal(reportPerm.haltReason, 'permission_denied');
  pass('stops_immediately_on_permission_denied');

  // 8. Normal completion across all 3 priority collections respects 10/col and 30 total
  const callsOk: Array<{ collection: string; cap: number; checkpointFile: string; hasProdVars: boolean }> = [];
  const reportOk = runQuotaAwareDryRun({
    sourceEnv: makeValidEnv(),
    executor: ({ collection, cap, checkpointFile, env }) => {
      callsOk.push({
        collection,
        cap,
        checkpointFile,
        hasProdVars: 'FIREBASE_SERVICE_ACCOUNT' in env || 'DATABASE_URL' in env,
      });
      return {
        exitCode: 0,
        combinedOutput: '[Migration] HaltReason=BUDGET_REACHED',
        readsUsed: cap,
        processed: cap,
        transformSucceeded: cap,
        transformFailed: 0,
        status: 'paused_quota',
        failures: [],
      };
    },
  });
  assert.equal(callsOk.length, 3);
  assert.deepEqual(
    callsOk.map((c) => [c.collection, c.cap, c.checkpointFile, c.hasProdVars]),
    [
      ['users', 10, 'database/checkpoints/phase-6-2-users.json', false],
      ['agents', 10, 'database/checkpoints/phase-6-2-agents.json', false],
      ['orders', 10, 'database/checkpoints/phase-6-2-orders.json', false],
    ]
  );
  assert.equal(reportOk.totalAdditionalReads, 30);
  assert.equal(reportOk.haltedEarly, false);
  assert.equal(reportOk.haltReason, 'completed');
  assert.equal(reportOk.dryRun, true);
  assert.equal(reportOk.target, 'dev');
  pass('normal_run_respects_10_per_col_30_total_and_preserves_checkpoints');

  // 9. Refuses to invoke executor if migration credential or dev endpoint is invalid
  let execCount = 0;
  const badEnv = makeValidEnv();
  delete badEnv.FIREBASE_MIGRATION_SERVICE_ACCOUNT;
  assert.throws(() =>
    runQuotaAwareDryRun({
      sourceEnv: badEnv,
      executor: () => {
        execCount += 1;
        throw new Error('Should never run');
      },
    })
  );
  assert.equal(execCount, 0);

  const wrongNeonEnv = makeValidEnv();
  wrongNeonEnv.NEON_DEV_DATABASE_URL_V2 = 'postgresql://user:pass@ep-wrong-endpoint.example.neon.tech/neondb';
  assert.throws(() =>
    runQuotaAwareDryRun({
      sourceEnv: wrongNeonEnv,
      executor: () => {
        execCount += 1;
        throw new Error('Should never run');
      },
    })
  );
  assert.equal(execCount, 0);
  pass('preflight_guards_block_executor_on_bad_cred_or_endpoint');

  // 10. classifyHaltReason accuracy + migrate.ts emits HaltReason markers
  assert.equal(classifyHaltReason(0, '[Migration] HaltReason=BUDGET_REACHED'), 'budget_reached');
  assert.equal(classifyHaltReason(QUOTA_EXIT_CODE, ''), 'resource_exhausted');
  assert.equal(classifyHaltReason(0, 'HTTP 429 Too Many Requests'), 'resource_exhausted');
  const migrateSrc = fs.readFileSync('scripts/migration/migrate.ts', 'utf8');
  assert.equal(migrateSrc.includes('HaltReason=RESOURCE_EXHAUSTED'), true);
  assert.equal(migrateSrc.includes('HaltReason=BUDGET_REACHED'), true);
  assert.equal(migrateSrc.includes('process.exitCode = QUOTA_EXIT_CODE'), true);
  pass('migrate_ts_emits_quota_halt_markers');

  // 11. Windows / standalone local execution accepts explicit process.env without /proc
  const winEnv: NodeJS.ProcessEnv = {
    Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    FIREBASE_MIGRATION_SERVICE_ACCOUNT: makeValidEnv().FIREBASE_MIGRATION_SERVICE_ACCOUNT,
    FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
    FIREBASE_DATABASE_ID: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
    NEON_DEV_DATABASE_URL: `postgresql://user:pass@${DEFAULT_DEV_ENDPOINT_ID}.example.neon.tech/${DEFAULT_DEV_DATABASE_NAME}`,
    FIREBASE_SERVICE_ACCOUNT: '{"project_id":"should-be-stripped"}',
    DATABASE_URL: 'postgresql://prod:secret@prod.example.neon.tech/prod',
  };
  assert.equal(hasExplicitMigrationEnv(winEnv), true);
  assert.equal(resolveWrapperSourceEnv(winEnv, 'win32'), winEnv);
  const winIsolated = buildIsolatedMigrationEnv(winEnv);
  assert.equal(winIsolated.SystemRoot, 'C:\\Windows');
  assert.equal(winIsolated.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.equal(winIsolated.NEON_DEV_DATABASE_URL, winEnv.NEON_DEV_DATABASE_URL);
  assert.equal('FIREBASE_SERVICE_ACCOUNT' in winIsolated, false);
  assert.equal('DATABASE_URL' in winIsolated, false);

  // Missing explicit env on Windows fails cleanly with redacted error (never checks /proc)
  assert.throws(
    () => resolveWrapperSourceEnv({ DATABASE_URL: 'postgresql://prod:secret@prod.example.neon.tech/prod' }, 'win32'),
    /Never falling back to FIREBASE_SERVICE_ACCOUNT or DATABASE_URL/
  );
  pass('windows_standalone_env_without_proc');

  // 12. CLI parser validates read caps and rejects unknown flags
  const parsedOpts = parseWrapperCliOptions([
    '--approved',
    '--max-total-reads=50',
    '--max-per-collection=20',
    '--collections=users,agents,orders',
  ]);
  assert.equal(parsedOpts.maxTotalReads, 50);
  assert.equal(parsedOpts.maxPerCollection, 20);
  assert.deepEqual(parsedOpts.collections, ['users', 'agents', 'orders']);
  assert.throws(() => parseWrapperCliOptions(['--max-total-reads=0']), /positive integer/);
  assert.throws(() => parseWrapperCliOptions(['--unknown-flag']), /Unknown CLI flag/);

  // 50-read cap stops accurately at 50 across 3 collections (20 + 20 + 10)
  const capCalls: number[] = [];
  const capReport = runQuotaAwareDryRun({
    sourceEnv: winEnv,
    maxTotalReads: 50,
    maxPerCollection: 20,
    executor: ({ cap }) => {
      capCalls.push(cap);
      return {
        exitCode: 0,
        combinedOutput: '[Migration] HaltReason=BUDGET_REACHED',
        readsUsed: cap,
        processed: cap,
        transformSucceeded: cap,
        transformFailed: 0,
        status: 'paused_quota',
        failures: [],
      };
    },
  });
  assert.deepEqual(capCalls, [20, 20, 10]);
  assert.equal(capReport.totalAdditionalReads, 50);
  assert.equal(capReport.dryRun, true);
  pass('cli_options_and_50_read_cap_enforcement');

  // 13. Local tsx CLI resolution works on Windows & POSIX and fails clearly when missing
  const winPkgPath = 'C:\\Users\\Dev User\\dataghananow\\node_modules\\tsx\\dist\\cli.mjs';
  assert.equal(
    resolveLocalTsxCliPath({
      platform: 'win32',
      cwd: 'C:\\Users\\Dev User\\dataghananow',
      resolveFn: () => winPkgPath,
      existsSyncFn: (p) => p === winPkgPath,
    }),
    winPkgPath
  );

  // Fallback to local node_modules\tsx\dist\cli.mjs when package export throws
  assert.equal(
    resolveLocalTsxCliPath({
      platform: 'win32',
      cwd: 'C:\\repo',
      resolveFn: () => {
        throw new Error('Cannot find module');
      },
      existsSyncFn: (p) => p === 'C:\\repo\\node_modules\\tsx\\dist\\cli.mjs',
    }),
    'C:\\repo\\node_modules\\tsx\\dist\\cli.mjs'
  );

  // Fails clearly when missing (never downloads or installs dependencies)
  assert.throws(
    () =>
      resolveLocalTsxCliPath({
        platform: 'win32',
        cwd: 'C:\\missing-repo',
        resolveFn: () => {
          throw new Error('Cannot find module');
        },
        existsSyncFn: () => false,
      }),
    /Unable to resolve locally installed tsx CLI entrypoint.*Automatic dependency installation is disabled/
  );

  // Direct Node resolution on current workspace actually finds local tsx/cli
  const localTsxPath = resolveLocalTsxCliPath();
  assert.equal(fs.existsSync(localTsxPath), true);
  assert.equal(localTsxPath.includes('tsx'), true);
  pass('local_tsx_cli_resolution_windows_and_local');

  // 14. buildDirectNodeInvocation uses process.execPath + shell: false (never npx.cmd)
  const invocation = buildDirectNodeInvocation({
    args: buildMigrationArgs({
      collection: 'users',
      cap: 20,
      checkpointFile: 'database/checkpoints/phase-6-2-users.json',
    }),
    tsxCliPath: winPkgPath,
    nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
  });
  assert.equal(invocation.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(invocation.shell, false);
  assert.equal(invocation.args[0], winPkgPath);
  assert.equal(invocation.args[1], 'scripts/migration/migrate.ts');
  assert.equal(invocation.args.includes('npx.cmd'), false);
  assert.equal(invocation.args.includes('npx'), false);
  assert.equal(invocation.args.includes('--dry-run'), true);
  assert.equal(invocation.args.includes('--execute'), false);
  pass('direct_node_invocation_uses_shell_false_no_npx');

  // 15. Windows PATH/Path deduplication & case-insensitive production var stripping
  const dupWinEnv: NodeJS.ProcessEnv = {
    ...winEnv,
    PATH: 'C:\\Windows\\System32;C:\\Tools',
    Path: 'c:\\windows\\system32;C:\\Program Files\\nodejs;C:\\Tools',
    LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local',
    firebase_service_account: '{"project_id":"forbidden"}',
    Database_Url: 'postgresql://prod:secret@prod.example.neon.tech/prod',
  };
  const dedupIsolated = buildIsolatedMigrationEnv(dupWinEnv, 'win32');
  const pathKeys = Object.keys(dedupIsolated).filter((k) => k.toLowerCase() === 'path');
  assert.equal(pathKeys.length, 1);
  assert.equal(
    dedupIsolated[pathKeys[0]],
    'c:\\windows\\system32;C:\\Program Files\\nodejs;C:\\Tools'
  );
  assert.equal(dedupIsolated.LOCALAPPDATA, 'C:\\Users\\Dev\\AppData\\Local');
  for (const k of Object.keys(dedupIsolated)) {
    assert.notEqual(k.toLowerCase(), 'firebase_service_account');
    assert.notEqual(k.toLowerCase(), 'database_url');
  }
  pass('windows_path_deduplication_and_case_insensitive_isolation');

  // 16. createSpawnExecutor distinguishes spawn failure, null status, signal, and missing tsx
  let spawnCalls = 0;
  const missingTsxExecutor = createSpawnExecutor({
    resolveTsxCliPathFn: () => {
      throw new Error('tsx CLI missing');
    },
    spawnSyncFn: (() => {
      spawnCalls += 1;
      throw new Error('Should never spawn when tsx is missing');
    }) as any,
  });
  const missingTsxOut = missingTsxExecutor({
    collection: 'users',
    args: buildMigrationArgs({
      collection: 'users',
      cap: 10,
      checkpointFile: 'database/checkpoints/nonexistent-phase83-test.json',
    }),
    env: dedupIsolated,
    checkpointFile: 'database/checkpoints/nonexistent-phase83-test.json',
  });
  assert.equal(spawnCalls, 0);
  assert.equal(missingTsxOut.exitCode, 1);
  assert.equal(missingTsxOut.failureSource, 'spawn');
  assert.match(String(missingTsxOut.errorSummary), /Process launch failed.*tsx CLI missing/);

  let capturedCmd = '';
  let capturedShell: boolean | undefined;
  let capturedArgs: string[] = [];
  const spawnErrExecutor = createSpawnExecutor({
    nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
    resolveTsxCliPathFn: () => winPkgPath,
    spawnSyncFn: ((cmd: string, cmdArgs: string[], opts: { shell?: boolean }) => {
      capturedCmd = cmd;
      capturedArgs = cmdArgs;
      capturedShell = opts.shell;
      const err = Object.assign(new Error('spawn C:\\Program Files\\nodejs\\node.exe ENOENT'), {
        code: 'ENOENT',
      });
      return { status: null, signal: null, stdout: '', stderr: '', error: err };
    }) as any,
  });
  const spawnErrOut = spawnErrExecutor({
    collection: 'users',
    args: buildMigrationArgs({
      collection: 'users',
      cap: 10,
      checkpointFile: 'database/checkpoints/nonexistent-phase83-test.json',
    }),
    env: dedupIsolated,
    checkpointFile: 'database/checkpoints/nonexistent-phase83-test.json',
  });
  assert.equal(capturedCmd, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(capturedShell, false);
  assert.equal(capturedArgs[0], winPkgPath);
  assert.equal(spawnErrOut.exitCode, 1);
  assert.equal(spawnErrOut.failureSource, 'spawn');
  assert.match(String(spawnErrOut.errorSummary), /Process launch failed \(ENOENT\)/);

  const nullStatusSummary = summarizeExecutionError({
    spawnStatus: null,
    spawnSignal: null,
    stdout: '',
    stderr: '',
    exitCode: 1,
  });
  assert.equal(nullStatusSummary.failureSource, 'spawn');
  assert.match(String(nullStatusSummary.errorSummary), /null exit status/);

  const signalSummary = summarizeExecutionError({
    spawnStatus: null,
    spawnSignal: 'SIGTERM',
    stdout: '',
    stderr: '',
    exitCode: 1,
  });
  assert.equal(signalSummary.failureSource, 'child');
  assert.match(String(signalSummary.errorSummary), /SIGTERM/);
  pass('spawn_failure_null_status_and_signal_diagnostics');

  // 17. Child nonzero exit preserves exit code, picks multiline error tail, and redacts secrets
  const secretLeakStderr = [
    '(node:1234) ExperimentalWarning: something noisy',
    '[Migration] Mode=DRY_RUN Target=dev Endpoint=ep-lively-rain-boqjlzjo DB=neondb',
    'DEBUG payload={"type":"service_account","project_id":"gen-lang-client-0995971216","private_key":"-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0\\n-----END PRIVATE KEY-----\\n","client_email":"sa@gen-lang-client-0995971216.iam.gserviceaccount.com"}',
    '[Migration] Aborted: connect failed for postgresql://neondb_owner:SuperSecretPass@ep-lively-rain-boqjlzjo-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require Authorization: Bearer ya29.a0AfH6SMCSuperSecretToken',
  ].join('\n');

  const childErrExecutor = createSpawnExecutor({
    nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
    resolveTsxCliPathFn: () => winPkgPath,
    spawnSyncFn: (() => ({
      status: 2,
      signal: null,
      stdout: '',
      stderr: secretLeakStderr,
      error: undefined,
    })) as any,
  });

  const childErrReport = runQuotaAwareDryRun({
    sourceEnv: winEnv,
    maxTotalReads: 50,
    maxPerCollection: 20,
    checkpointDir: 'database/checkpoints/__nonexistent_phase83__',
    executor: childErrExecutor,
  });
  assert.equal(childErrReport.haltedEarly, true);
  assert.equal(childErrReport.haltReason, 'error');
  assert.equal(childErrReport.haltedCollection, 'users');
  assert.equal(childErrReport.results.length, 1);
  const childResult = childErrReport.results[0];
  assert.equal(childResult.exitCode, 2);
  assert.equal(childResult.failureSource, 'child');
  assert.equal(childResult.readsUsed, 0);
  const summary = String(childResult.errorSummary);
  assert.match(summary, /Child exited with code 2/);
  assert.match(summary, /\[REDACTED_DB_URL\]/);
  assert.equal(summary.includes('SuperSecretPass'), false);
  assert.equal(summary.includes('MIIEvQIBADANBgkqhkiG9w0'), false);
  assert.equal(summary.includes('ya29.a0AfH6SMCSuperSecretToken'), false);
  assert.equal(summary.includes('sa@gen-lang-client-0995971216.iam.gserviceaccount.com'), false);
  assert.equal(summary.length <= MAX_ERROR_SUMMARY_LENGTH, true);
  pass('child_nonzero_exit_preserves_code_and_redacts_secrets');

  // 18. Comprehensive secret redaction & truncation edge cases
  const rawSecrets = [
    '-----BEGIN PRIVATE KEY-----\nTOPSECRETKEYMATERIAL123456\n-----END PRIVATE KEY-----',
    '{"password":"QuotedPassword!","client_secret":"MyClientSecret","private_key_id":"kid123"}',
    'PGPASSWORD=DbEnvPassword token=RawTok123',
    'jwt=eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePartHere',
    'conn=postgres://admin:p@ss@ep-lively-rain-boqjlzjo.neon.tech/neondb?sslmode=require',
    'email=user@example.com phone=+233241234567',
  ].join(' ');
  const redacted = redactDiagnosticText(rawSecrets, 300);
  assert.equal(redacted.length <= 300, true);
  for (const leaked of [
    'TOPSECRETKEYMATERIAL123456',
    'QuotedPassword!',
    'MyClientSecret',
    'kid123',
    'DbEnvPassword',
    'RawTok123',
    'signaturePartHere',
    'p@ss',
    'user@example.com',
    '241234567',
  ]) {
    assert.equal(redacted.includes(leaked), false, `Expected "${leaked}" to be redacted in: ${redacted}`);
  }
  assert.match(redacted, /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(redacted, /\[REDACTED_DB_URL\]/);
  assert.match(redacted, /\[REDACTED_JWT\]/);
  assert.match(redacted, /\[REDACTED_EMAIL\]/);

  const truncatedPem = redactDiagnosticText(
    'err=-----BEGIN RSA PRIVATE KEY-----\nTRUNCATEDSECRET999\nMORE_SECRET_LINES'
  );
  assert.equal(truncatedPem.includes('TRUNCATEDSECRET999'), false);
  assert.equal(truncatedPem.includes('MORE_SECRET_LINES'), false);
  assert.match(truncatedPem, /\[REDACTED_PRIVATE_KEY\]/);
  pass('comprehensive_secret_redaction_and_length_cap');

  console.log(`ALL_QUOTA_AWARE_DRY_RUN_TESTS_PASSED=${passed}`);
}

runTests();
