import assert from 'node:assert/strict';
import {
  EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
  EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
  validateFirebaseAdminConfig,
} from './config.ts';

const FAKE_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nFAKE_KEY_NEVER_LOG_THIS\n-----END PRIVATE KEY-----\n';
const FAKE_CLIENT_EMAIL = 'fake-sa@dataghananow-moolre-staging.iam.gserviceaccount.com';

function makeServiceAccountJson(projectId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'service_account',
    project_id: projectId,
    client_email: FAKE_CLIENT_EMAIL,
    private_key: FAKE_PRIVATE_KEY,
    ...overrides,
  });
}

function assertNoCredentialLeak(message: string): void {
  assert.equal(message.includes('FAKE_KEY_NEVER_LOG_THIS'), false, 'Private key leaked in error message');
  assert.equal(message.includes('BEGIN PRIVATE KEY'), false, 'Private key header leaked in error message');
  assert.equal(message.includes(FAKE_CLIENT_EMAIL), false, 'Service account client_email leaked in error message');
  assert.equal(message.includes('postgresql://'), false, 'Database URL leaked in error message');
}

function runTest(name: string, fn: () => void): void {
  fn();
  console.log(`PASS: ${name}`);
}

// 1. Valid dedicated migration credential + expected project/database IDs
runTest('valid_dedicated_migration_credential', () => {
  const result = validateFirebaseAdminConfig({
    FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
    FIREBASE_DATABASE_ID: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
    FIREBASE_MIGRATION_SERVICE_ACCOUNT: makeServiceAccountJson(EXPECTED_MIGRATION_FIREBASE_PROJECT_ID),
  });
  assert.equal(result.projectId, EXPECTED_MIGRATION_FIREBASE_PROJECT_ID);
  assert.equal(result.databaseId, EXPECTED_MIGRATION_FIREBASE_DATABASE_ID);
});

// 2. Does NOT fall back to production backend FIREBASE_SERVICE_ACCOUNT
runTest('no_fallback_to_backend_firebase_service_account', () => {
  let caughtMessage = '';
  try {
    validateFirebaseAdminConfig({
      FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
      FIREBASE_DATABASE_ID: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
      FIREBASE_SERVICE_ACCOUNT: makeServiceAccountJson(EXPECTED_MIGRATION_FIREBASE_PROJECT_ID),
    });
    assert.fail('Expected error when only FIREBASE_SERVICE_ACCOUNT is provided');
  } catch (err: any) {
    caughtMessage = String(err?.message || err);
  }
  assert.match(caughtMessage, /Missing FIREBASE_MIGRATION_SERVICE_ACCOUNT/i);
  assert.match(caughtMessage, /will not fall back to FIREBASE_SERVICE_ACCOUNT/i);
  assertNoCredentialLeak(caughtMessage);
});

// 3. Dedicated migration credential succeeds even when unrelated FIREBASE_SERVICE_ACCOUNT is present
runTest('isolated_from_mismatched_backend_service_account', () => {
  const result = validateFirebaseAdminConfig({
    FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
    FIREBASE_DATABASE_ID: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
    FIREBASE_SERVICE_ACCOUNT: makeServiceAccountJson('dataghananow-moolre-staging'),
    FIREBASE_MIGRATION_SERVICE_ACCOUNT: makeServiceAccountJson(EXPECTED_MIGRATION_FIREBASE_PROJECT_ID, {
      client_email: 'migration-reader@gen-lang-client-0995971216.iam.gserviceaccount.com',
    }),
  });
  assert.equal(result.projectId, EXPECTED_MIGRATION_FIREBASE_PROJECT_ID);
  assert.equal(
    result.serviceAccount.client_email,
    'migration-reader@gen-lang-client-0995971216.iam.gserviceaccount.com'
  );
});

// 4. Mismatched project ID in migration credential -> fail immediately with redacted error
runTest('mismatched_migration_credential_project_rejected_redacted', () => {
  let caughtMessage = '';
  try {
    validateFirebaseAdminConfig({
      FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
      FIREBASE_DATABASE_ID: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
      FIREBASE_MIGRATION_SERVICE_ACCOUNT: makeServiceAccountJson('dataghananow-moolre-staging'),
    });
    assert.fail('Expected mismatch error');
  } catch (err: any) {
    caughtMessage = String(err?.message || err);
  }
  assert.match(caughtMessage, /project mismatch/i);
  assert.match(caughtMessage, /dataghananow-moolre-staging/);
  assert.match(caughtMessage, new RegExp(EXPECTED_MIGRATION_FIREBASE_PROJECT_ID));
  assertNoCredentialLeak(caughtMessage);
});

// 5. Unexpected FIREBASE_PROJECT_ID rejected even when SA matches it
runTest('unexpected_firebase_project_id_rejected', () => {
  assert.throws(
    () =>
      validateFirebaseAdminConfig({
        FIREBASE_PROJECT_ID: 'some-other-project',
        FIREBASE_DATABASE_ID: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
        FIREBASE_MIGRATION_SERVICE_ACCOUNT: makeServiceAccountJson('some-other-project'),
      }),
    /Unexpected FIREBASE_PROJECT_ID/i
  );
});

// 6. Missing FIREBASE_PROJECT_ID rejected
runTest('missing_project_id_rejected', () => {
  assert.throws(
    () =>
      validateFirebaseAdminConfig({
        FIREBASE_DATABASE_ID: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
        FIREBASE_MIGRATION_SERVICE_ACCOUNT: makeServiceAccountJson(EXPECTED_MIGRATION_FIREBASE_PROJECT_ID),
      }),
    /Missing FIREBASE_PROJECT_ID/i
  );
});

// 7. Missing FIREBASE_DATABASE_ID rejected
runTest('missing_database_id_rejected', () => {
  assert.throws(
    () =>
      validateFirebaseAdminConfig({
        FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
        FIREBASE_MIGRATION_SERVICE_ACCOUNT: makeServiceAccountJson(EXPECTED_MIGRATION_FIREBASE_PROJECT_ID),
      }),
    /Missing or invalid FIREBASE_DATABASE_ID/i
  );
});

// 8. Default database ID forbidden
runTest('default_database_id_rejected', () => {
  assert.throws(
    () =>
      validateFirebaseAdminConfig({
        FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
        FIREBASE_DATABASE_ID: '(default)',
        FIREBASE_MIGRATION_SERVICE_ACCOUNT: makeServiceAccountJson(EXPECTED_MIGRATION_FIREBASE_PROJECT_ID),
      }),
    /default database fallback is forbidden/i
  );
});

// 9. Wrong named database ID rejected
runTest('wrong_named_database_id_rejected', () => {
  assert.throws(
    () =>
      validateFirebaseAdminConfig({
        FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
        FIREBASE_DATABASE_ID: 'wrong-database-id',
        FIREBASE_MIGRATION_SERVICE_ACCOUNT: makeServiceAccountJson(EXPECTED_MIGRATION_FIREBASE_PROJECT_ID),
      }),
    /Unexpected FIREBASE_DATABASE_ID/i
  );
});

// 10. Malformed JSON in migration credential does not leak raw content
runTest('malformed_migration_service_account_json_redacted', () => {
  let caughtMessage = '';
  try {
    validateFirebaseAdminConfig({
      FIREBASE_PROJECT_ID: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
      FIREBASE_DATABASE_ID: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
      FIREBASE_MIGRATION_SERVICE_ACCOUNT: `{broken:${FAKE_CLIENT_EMAIL}:${FAKE_PRIVATE_KEY}`,
    });
    assert.fail('Expected invalid JSON error');
  } catch (err: any) {
    caughtMessage = String(err?.message || err);
  }
  assert.match(caughtMessage, /not valid JSON/i);
  assertNoCredentialLeak(caughtMessage);
});

console.log('ALL_CREDENTIAL_GUARD_TESTS_PASSED=10');
