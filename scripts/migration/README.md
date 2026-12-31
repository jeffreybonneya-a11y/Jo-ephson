# DataGhanaNow — Resumable Migration Tooling (Phase 4)

This directory contains **offline-prepared** migration tooling to safely migrate records from Firebase Firestore to Neon PostgreSQL without losing IDs, references, financial precision, statuses, timestamps, tombstones, or audit history.

> **Do NOT run this script against production Firestore or production Neon until you have validated a full dry-run and development-branch test and explicitly confirmed the target.**

## Safety Controls
- **Dry-run by default**: Writes to PostgreSQL only occur when `--execute` is explicitly supplied.
- **Development branch default**: `--target=dev` reads **only** `NEON_DEV_DATABASE_URL_V2` (or `NEON_DEV_DATABASE_URL`), **never** falls back to `DATABASE_URL`, and aborts if the endpoint does not match `ep-lively-rain-boqjlzjo/neondb`.
- **Explicit production lock**: `--target=production` refuses to run without `--confirm-production=I_UNDERSTAND_PRODUCTION_MIGRATION` and refuses to run if `DATABASE_URL` points to the development endpoint.
- **Firestore quota protection**: Paginates via `documentId()` + `startAfter(lastDocId)` with small batches (`--batch-size=50`, max `250`), enforces a hard `--max-reads=500` budget per run, pauses gracefully on `RESOURCE_EXHAUSTED`, and resumes cleanly via `--resume`.
- **Crash-safe checkpoints**: Written atomically (`.tmp` + `rename`) to `database/checkpoints/migration-state.json` (gitignored).
- **Redacted failure reporting**: Emails, phone/MoMo numbers, DB URIs, passwords, and tokens are redacted before logging or persisting failures; document IDs are stored only as a short prefix + SHA-256 hash.

## Required Environment Variables (Migration CLI Only)
- `FIREBASE_MIGRATION_SERVICE_ACCOUNT`: Dedicated read-only service account JSON for project `gen-lang-client-0995971216` (recommended IAM role: `roles/datastore.viewer`). The CLI **never** falls back to the backend's `FIREBASE_SERVICE_ACCOUNT`.
- `FIREBASE_PROJECT_ID`: Must equal `gen-lang-client-0995971216`.
- `FIREBASE_DATABASE_ID`: Must equal `ai-studio-a987bde9-8b24-4701-9f29-ec4c734ab001` (default database fallback is forbidden).
- `NEON_DEV_DATABASE_URL_V2` (or `NEON_DEV_DATABASE_URL`): Required for `--target=dev` (`ep-lively-rain-boqjlzjo/neondb`).
- `DATABASE_URL`: Used **only** when both `--target=production` and `--confirm-production=I_UNDERSTAND_PRODUCTION_MIGRATION` are supplied.

## Example Commands (For Future Approved Execution Only)

```bash
# 1. Safe dry-run on quota-relief config collections (no DB writes)
npx tsx scripts/migration/migrate.ts --target=dev --dry-run --collections=service_status,settings --batch-size=25 --max-reads=50

# 2. Execute small batch to Neon dev branch and save checkpoint
npx tsx scripts/migration/migrate.ts --target=dev --execute --batch-size=50 --max-reads=500 --resume

# 3. Run read-only PostgreSQL reconciliation & financial total checks (zero Firestore reads)
npx tsx scripts/migration/migrate.ts --target=dev --validate-only

# 4. Future production execution (requires explicit confirmation token)
npx tsx scripts/migration/migrate.ts --target=production --execute --confirm-production=I_UNDERSTAND_PRODUCTION_MIGRATION --batch-size=50 --max-reads=500 --resume
```

## Foreign-Key Dependency Order
1. **Tier 0** (no FKs): `service_status`, `settings`, `bundles`, `efootballProducts`, `booking_codes`
2. **Tier 1** (accounts): `users` (`customers`, `wallet_balances`)
3. **Tier 2** (agents): `agents`, `agent_stores` (`agents`, `agent_bundle_prices`)
4. **Tier 3** (core orders): `orders` (`orders`, `payments`)
5. **Tier 4** (order verticals & ledgers): `agent_orders`, `efootballOrders`, `booking_code_purchases`, `booking_code_orders`, `streamAccess`, `wallet_transactions`, `agent_commissions`, `profit_requests`, `referrals`
6. **Tier 5** (audit, tombstones & support): `deleted_orders` (append-only), `unmatched_payments`, `audit_logs` (append-only), `moolre_callback_events`, `complaints`, `messages`, `app_downloads`

`moolre_locks` are ephemeral 30-second leases and are intentionally skipped.

## Duplicate Prevention & Idempotency
- Every table uses deterministic natural/Firestore primary keys with parameterized `ON CONFLICT` upserts.
- Append-only tables (`audit_logs`, `deleted_orders`) strictly use `ON CONFLICT (id) DO NOTHING`, preventing trigger violations and preserving original history verbatim.
- `payments` deduplicates on `(provider, payment_reference)`.
- `agent_commissions` enforces deterministic `id = order_id`.
- `wallet_balances` and `agents` enforce exact integer pesewas synchronization (`NUMERIC(14,2)` + `BIGINT`).
