# DataGhanaNow — Neon PostgreSQL Migrations (Phase 2)

This directory contains versioned SQL schema migrations designed strictly from the existing DataGhanaNow source code (`firebase-blueprint.json`, `firestore.rules`, `server.ts`, `src/server/*`, `src/lib/*`, and `server/payments/moolre/*`).

## Important Safety Rules
- **Do NOT run these migrations against the production Neon branch yet.**
- **Do NOT migrate production Firestore data in Phase 2.**
- Test first on a **separate Neon development branch** using `psql` with that branch's connection string:

```bash
psql "$NEON_DEV_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/0001_initial_schema.sql
psql "$NEON_DEV_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/0002_indexes_and_constraints.sql
psql "$NEON_DEV_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/0003_seed_reference_defaults.sql
```

## Migration Files
1. `0001_initial_schema.sql` — Core tables, exact `NUMERIC(14,2)` / `BIGINT` pesewas monetary columns (zero floats), `TEXT` primary keys matching Firestore IDs, `TIMESTAMPTZ` timestamps, status `CHECK` constraints, and `schema_migrations` tracking table.
2. `0002_indexes_and_constraints.sql` — Tracking/admin/agent indexes, partial pending-order index for the 60s Paystack reconciler, GIN index on `deleted_orders.tombstone_keys`, append-only immutability triggers, delete-blocking triggers on financial ledgers, and `updated_at` triggers.
3. `0003_seed_reference_defaults.sql` — Idempotent seed for the 7 managed `service_availability` definitions (`ON CONFLICT DO NOTHING`). No product prices or user/order data.

## Firestore Collection → PostgreSQL Table Mapping
| Firestore Collection | PostgreSQL Table(s) |
| --- | --- |
| `users` | `customers`, `wallet_balances` |
| `wallet_transactions` | `wallet_transactions` |
| `agents`, `agent_stores` | `agents`, `agent_bundle_prices` |
| `bundles`, `efootballProducts` | `products_bundles` |
| `booking_codes` | `booking_codes` |
| `orders` | `orders`, `payments`, `order_status_history` |
| `agent_orders` | `agent_orders` |
| `efootballOrders` | `efootball_orders` |
| `booking_code_orders`, `booking_code_purchases` | `booking_code_purchases` |
| `streamAccess` | `stream_access` |
| `agent_commissions` | `agent_commissions` |
| `profit_requests` | `profit_requests` |
| `referrals` | `referrals` |
| `service_status` | `service_availability` |
| `settings` | `app_settings` |
| `audit_logs` | `audit_logs` |
| `deleted_orders` | `deleted_orders` |
| `unmatched_payments` | `unmatched_payments` |
| `moolre_callback_events` | `payment_callback_events` |
| `moolre_locks` | `payment_locks` |
| `complaints` | `support_complaints` |
| `messages` | `support_messages` |
| `app_downloads` | `app_downloads` |
