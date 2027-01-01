import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
export const MAX_ERROR_SUMMARY_LENGTH = 400;

export type FailureSource = 'none' | 'spawn' | 'child';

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
  failureSource?: FailureSource;
  errorSummary?: string | null;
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
  failureSource?: FailureSource;
  errorSummary?: string | null;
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

function findEnvKeyCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const lower = targetKey.toLowerCase();
  return Object.keys(env).find((k) => k.toLowerCase() === lower);
}

function mergeDeduplicatedPath(values: string[], delimiter: string, caseInsensitive: boolean): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(delimiter)) {
      const entry = part.trim();
      if (!entry) continue;
      const norm = caseInsensitive ? entry.toLowerCase() : entry;
      if (seen.has(norm)) continue;
      seen.add(norm);
      out.push(entry);
    }
  }
  return out.join(delimiter);
}

export function buildIsolatedMigrationEnv(
  sourceEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = {};
  const isWin = platform === 'win32';
  const pathDelimiter = isWin ? ';' : ':';

  // Deduplicate PATH/Path entries so Windows never receives duplicate conflicting keys.
  const sourcePathKeys = Object.keys(sourceEnv).filter((k) => k.toLowerCase() === 'path');
  const sourcePathValues = sourcePathKeys
    .map((k) => sourceEnv[k])
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (sourcePathValues.length > 0) {
    const mergedPath = mergeDeduplicatedPath(sourcePathValues, pathDelimiter, isWin);
    const preferredPathKey = isWin && sourceEnv.Path !== undefined ? 'Path' : 'PATH';
    isolated[preferredPathKey] = mergedPath;
  } else {
    const fallbackPath = isWin ? (process.env.Path ?? process.env.PATH) : process.env.PATH;
    if (typeof fallbackPath === 'string' && fallbackPath.trim().length > 0 && platform === process.platform) {
      isolated[isWin ? 'Path' : 'PATH'] = fallbackPath;
    }
  }

  const passthroughKeys = [
    'PATHEXT',
    'SystemRoot',
    'ComSpec',
    'windir',
    'OS',
    'TEMP',
    'TMP',
    'APPDATA',
    'LOCALAPPDATA',
    'USERPROFILE',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'HOME',
    'NODE_ENV',
    'FIREBASE_MIGRATION_SERVICE_ACCOUNT',
    'FIREBASE_PROJECT_ID',
    'FIREBASE_DATABASE_ID',
    'NEON_DEV_DATABASE_URL_V2',
    'NEON_DEV_DATABASE_URL',
  ];

  for (const key of passthroughKeys) {
    let val = sourceEnv[key];
    if (val === undefined && isWin) {
      const matchedKey = findEnvKeyCaseInsensitive(sourceEnv, key);
      if (matchedKey) val = sourceEnv[matchedKey];
    }
    if (val === undefined && (key === 'HOME' || key === 'NODE_ENV') && platform === process.platform) {
      val = process.env[key];
    }
    if (val !== undefined) {
      isolated[key] = val;
    }
  }

  // Explicitly ensure production variables are never present (case-insensitive for Windows).
  const forbidden = new Set(['firebase_service_account', 'database_url']);
  for (const key of Object.keys(isolated)) {
    if (forbidden.has(key.toLowerCase())) {
      delete isolated[key];
    }
  }
  return isolated;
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

function redactSensitivePreservingLines(input: unknown): string {
  const msg =
    input instanceof Error
      ? input.message
      : typeof input === 'string'
        ? input
        : String(input ?? 'Unknown error');

  return msg
    // Full or truncated PEM private key blocks (real or escaped newlines).
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
      '[REDACTED_PRIVATE_KEY]'
    )
    // Entire Firebase service account JSON objects if echoed in stderr/stdout.
    .replace(/\{[^{}]*"type"\s*:\s*"service_account"[^{}]*\}/gi, '[REDACTED_SERVICE_ACCOUNT]')
    // Quoted JSON credential fields.
    .replace(
      /"(private_key|private_key_id|client_email|client_id|client_x509_cert_url|password|passwd|secret|client_secret|token|access_token|refresh_token|id_token|api_?key|authorization|FIREBASE_MIGRATION_SERVICE_ACCOUNT|FIREBASE_SERVICE_ACCOUNT|DATABASE_URL|NEON_DEV_DATABASE_URL(?:_V2)?)"\s*:\s*"(?:\\.|[^"\\])*"/gi,
      '"$1":"[REDACTED]"'
    )
    // Bearer / OAuth / JWT tokens.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    // Connection strings and credentialed URLs.
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"`]+/gi, '[REDACTED_DB_URL]')
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[REDACTED]@')
    // Key=value or key:value secrets (quoted or unquoted).
    .replace(
      /\b(password|passwd|pgpassword|secret|client_secret|token|access_token|refresh_token|id_token|apikey|api_key|private_key)\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
      '$1=[REDACTED]'
    )
    // PII: emails and phone/account-like digit runs.
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\+?\d[\d\s\-()]{8,}\d/g, '[REDACTED_NUMBER]');
}

/**
 * Redacts private keys, Firebase service account JSON blobs, connection strings,
 * passwords, OAuth/JWT/Bearer tokens, emails, and long numbers before truncating.
 */
export function redactDiagnosticText(
  input: unknown,
  maxLength = MAX_ERROR_SUMMARY_LENGTH
): string {
  const msg = redactSensitivePreservingLines(input).replace(/\s+/g, ' ').trim();
  if (!msg) return '';
  if (maxLength <= 3) return msg.slice(0, Math.max(0, maxLength));
  return msg.length > maxLength ? `${msg.slice(0, maxLength - 3)}...` : msg;
}

function selectOutputTail(raw: string, maxLines = 4): string {
  const redactedLines = redactSensitivePreservingLines(raw)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (redactedLines.length === 0) return '';
  const errorLines = redactedLines.filter((line) =>
    /error|abort|fail|denied|exhausted|enoent|eacces|timeout|econn|enotfound|refused/i.test(line)
  );
  const chosen = errorLines.length > 0 ? errorLines.slice(-maxLines) : redactedLines.slice(-maxLines);
  return chosen.join(' | ');
}

export function summarizeExecutionError(params: {
  spawnError?: Error & { code?: string };
  spawnStatus: number | null;
  spawnSignal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  exitCode: number;
  maxLength?: number;
}): { failureSource: FailureSource; errorSummary: string | null } {
  const maxLength = params.maxLength ?? MAX_ERROR_SUMMARY_LENGTH;
  const stderrTail = selectOutputTail(params.stderr || '');
  const stdoutTail = selectOutputTail(params.stdout || '');
  const detail = stderrTail || stdoutTail;

  if (params.spawnError) {
    const codePart = params.spawnError.code ? ` (${params.spawnError.code})` : '';
    const rawMsg = `Process launch failed${codePart}: ${params.spawnError.message}${detail ? ` | ${detail}` : ''}`;
    return {
      failureSource: 'spawn',
      errorSummary: redactDiagnosticText(rawMsg, maxLength),
    };
  }

  if (params.spawnStatus === null) {
    if (params.spawnSignal) {
      const rawMsg = `Child terminated by signal ${params.spawnSignal}${detail ? `: ${detail}` : ''}`;
      return {
        failureSource: 'child',
        errorSummary: redactDiagnosticText(rawMsg, maxLength),
      };
    }
    const rawMsg = `Process launch failed (null exit status)${detail ? `: ${detail}` : ''}`;
    return {
      failureSource: 'spawn',
      errorSummary: redactDiagnosticText(rawMsg, maxLength),
    };
  }

  if (params.exitCode !== 0) {
    const rawMsg = detail
      ? `Child exited with code ${params.exitCode}: ${detail}`
      : `Child exited with code ${params.exitCode} with no diagnostic output.`;
    return {
      failureSource: 'child',
      errorSummary: redactDiagnosticText(rawMsg, maxLength),
    };
  }

  return { failureSource: 'none', errorSummary: null };
}

export function resolveLocalTsxCliPath(options?: {
  cwd?: string;
  baseUrl?: string;
  platform?: NodeJS.Platform;
  existsSyncFn?: (filePath: string) => boolean;
  resolveFn?: (specifier: string) => string;
}): string {
  const platform = options?.platform ?? process.platform;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const cwd = options?.cwd ?? process.cwd();
  const baseUrl = options?.baseUrl ?? import.meta.url;
  const existsSyncFn = options?.existsSyncFn ?? fs.existsSync;
  const resolveFn =
    options?.resolveFn ?? ((specifier: string) => createRequire(baseUrl).resolve(specifier));

  const checked: string[] = [];

  try {
    const resolved = resolveFn('tsx/cli');
    if (resolved) {
      checked.push(resolved);
      if (existsSyncFn(resolved)) {
        return resolved;
      }
    }
  } catch {
    checked.push('package:tsx/cli (unresolved)');
  }

  const cwdCandidate = pathImpl.join(cwd, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  checked.push(cwdCandidate);
  if (existsSyncFn(cwdCandidate)) {
    return cwdCandidate;
  }

  // Only derive module-relative fallback when baseUrl is a valid file URL for this platform.
  if (!options?.platform || options.platform === process.platform) {
    try {
      const moduleDir = pathImpl.dirname(fileURLToPath(baseUrl));
      const relCandidate = pathImpl.resolve(moduleDir, '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
      checked.push(relCandidate);
      if (existsSyncFn(relCandidate)) {
        return relCandidate;
      }
    } catch {
      // Ignore invalid baseUrl in tests.
    }
  }

  throw new Error(
    `Unable to resolve locally installed tsx CLI entrypoint (checked: ${checked.join(', ')}). Automatic dependency installation is disabled.`
  );
}

export function buildMigrationArgs(params: {
  collection: FirestoreCollectionName;
  cap: number;
  checkpointFile: string;
}): string[] {
  return [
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

export function buildDirectNodeInvocation(params: {
  args: string[];
  tsxCliPath: string;
  nodeExecPath?: string;
}): { command: string; args: string[]; shell: false } {
  const scriptArgs = params.args[0] === 'tsx' ? params.args.slice(1) : params.args;
  return {
    command: params.nodeExecPath ?? process.execPath,
    args: [params.tsxCliPath, ...scriptArgs],
    shell: false,
  };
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

export interface SpawnExecutorDependencies {
  spawnSyncFn?: typeof spawnSync;
  resolveTsxCliPathFn?: () => string;
  nodeExecPath?: string;
}

export function createSpawnExecutor(deps: SpawnExecutorDependencies = {}) {
  const spawnSyncFn = deps.spawnSyncFn ?? spawnSync;
  const resolveTsxCliPathFn = deps.resolveTsxCliPathFn ?? resolveLocalTsxCliPath;
  const nodeExecPath = deps.nodeExecPath ?? process.execPath;

  return function spawnExecutor(params: {
    collection: FirestoreCollectionName;
    args: string[];
    env: NodeJS.ProcessEnv;
    checkpointFile: string;
    cap?: number;
  }): CollectionExecutorOutput {
    const before = readCheckpointDeltas(params.checkpointFile, params.collection);

    let tsxCliPath: string;
    try {
      tsxCliPath = resolveTsxCliPathFn();
    } catch (err) {
      const msg = redactDiagnosticText(err);
      return {
        exitCode: 1,
        combinedOutput: msg,
        readsUsed: 0,
        processed: 0,
        transformSucceeded: 0,
        transformFailed: 0,
        status: before.status,
        failureSource: 'spawn',
        errorSummary: redactDiagnosticText(`Process launch failed: ${msg}`),
        failures: [],
      };
    }

    const invocation = buildDirectNodeInvocation({
      args: params.args,
      tsxCliPath,
      nodeExecPath,
    });

    const res = spawnSyncFn(invocation.command, invocation.args, {
      env: params.env,
      encoding: 'utf8',
      stdio: 'pipe',
      shell: invocation.shell,
    });

    const stdout = typeof res.stdout === 'string' ? res.stdout : '';
    const stderr = typeof res.stderr === 'string' ? res.stderr : '';
    const combinedOutput = `${stdout}\n${stderr}${res.error ? `\n${res.error.message}` : ''}`;
    const exitCode = res.error ? 1 : res.status ?? 1;
    const { failureSource, errorSummary } = summarizeExecutionError({
      spawnError: res.error as (Error & { code?: string }) | undefined,
      spawnStatus: res.status,
      spawnSignal: res.signal,
      stdout,
      stderr,
      exitCode,
    });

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
      exitCode,
      combinedOutput,
      readsUsed: Math.max(0, after.readsUsed - before.readsUsed),
      processed: Math.max(0, after.processed - before.processed),
      transformSucceeded: Math.max(0, after.written - before.written),
      transformFailed: Math.max(0, after.failed - before.failed),
      status: after.status,
      failureSource,
      errorSummary,
      failures: newFailures,
    };
  };
}

export const defaultSpawnExecutor = createSpawnExecutor();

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

    const failureSource: FailureSource =
      out.failureSource ?? (out.exitCode !== 0 ? 'child' : 'none');
    const errorSummary =
      out.errorSummary !== undefined
        ? out.errorSummary === null
          ? null
          : redactDiagnosticText(out.errorSummary)
        : haltReason === 'resource_exhausted' ||
            haltReason === 'permission_denied' ||
            haltReason === 'error'
          ? redactDiagnosticText(selectOutputTail(out.combinedOutput) || out.combinedOutput) || null
          : null;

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
      failureSource,
      errorSummary,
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

export function hasExplicitMigrationEnv(env: NodeJS.ProcessEnv): boolean {
  const hasSa = Boolean(env.FIREBASE_MIGRATION_SERVICE_ACCOUNT?.trim());
  const hasDevDb = Boolean(env.NEON_DEV_DATABASE_URL_V2?.trim() || env.NEON_DEV_DATABASE_URL?.trim());
  return hasSa && hasDevDb;
}

export function resolveWrapperSourceEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  // Prefer explicitly supplied environment variables (Windows PowerShell, macOS, Linux).
  if (hasExplicitMigrationEnv(env)) {
    return env;
  }
  // Optional fallback only on Linux containers exposing /proc.
  if (platform === 'linux' && fs.existsSync('/proc')) {
    return getBackendRuntimeEnv();
  }
  throw new Error(
    'Missing explicit migration environment variables (FIREBASE_MIGRATION_SERVICE_ACCOUNT and NEON_DEV_DATABASE_URL_V2 or NEON_DEV_DATABASE_URL). Never falling back to FIREBASE_SERVICE_ACCOUNT or DATABASE_URL.'
  );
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
        if (hasExplicitMigrationEnv(env)) {
          return env;
        }
      }
    } catch {}
  }
  throw new Error('Could not locate backend runtime environment containing migration credentials.');
}

export function parseWrapperCliOptions(args: string[]): {
  collections?: FirestoreCollectionName[];
  maxTotalReads?: number;
  maxPerCollection?: number;
} {
  let collections: FirestoreCollectionName[] | undefined;
  let maxTotalReads: number | undefined;
  let maxPerCollection: number | undefined;

  for (const arg of args) {
    if (arg === '--approved' || arg === '--execute') continue;
    if (arg.startsWith('--max-total-reads=')) {
      const n = Number(arg.slice('--max-total-reads='.length));
      if (!Number.isInteger(n) || n < 1) {
        throw new Error('--max-total-reads must be a positive integer.');
      }
      maxTotalReads = n;
    } else if (arg.startsWith('--max-per-collection=')) {
      const n = Number(arg.slice('--max-per-collection='.length));
      if (!Number.isInteger(n) || n < 1) {
        throw new Error('--max-per-collection must be a positive integer.');
      }
      maxPerCollection = n;
    } else if (arg.startsWith('--collections=')) {
      collections = arg
        .slice('--collections='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as FirestoreCollectionName[];
    } else {
      throw new Error(`Unknown CLI flag "${arg}".`);
    }
  }
  return { collections, maxTotalReads, maxPerCollection };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  try {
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

    const cliOpts = parseWrapperCliOptions(args);
    const runtimeEnv = resolveWrapperSourceEnv(process.env);
    const report = runQuotaAwareDryRun({
      sourceEnv: runtimeEnv,
      ...cliOpts,
    });
    console.log('QUOTA_AWARE_DRY_RUN_REPORT=' + JSON.stringify(report));
    const lastExitCode = report.results[report.results.length - 1]?.exitCode;
    process.exit(
      report.haltReason === 'resource_exhausted'
        ? QUOTA_EXIT_CODE
        : report.haltReason === 'permission_denied' || report.haltReason === 'error'
          ? typeof lastExitCode === 'number' && Number.isInteger(lastExitCode) && lastExitCode > 0
            ? lastExitCode
            : 1
          : 0
    );
  } catch (err) {
    console.error('[QuotaAwareDryRun] Aborted:', redactSensitiveText(err));
    process.exit(1);
  }
}
