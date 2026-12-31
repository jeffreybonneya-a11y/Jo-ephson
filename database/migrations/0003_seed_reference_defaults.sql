-- DataGhanaNow — Phase 2 Reference Seed (Non-Financial Defaults Only)
-- File: database/migrations/0003_seed_reference_defaults.sql
-- Purpose: Populate the 7 managed service_availability rows defined in src/lib/serviceStatus.ts.
-- Safe & idempotent: ON CONFLICT DO NOTHING preserves any existing availability state.
-- Contains NO product prices, NO customer records, NO orders, NO balances, and NO credentials.

BEGIN;

INSERT INTO service_availability (service_id, service_name, description, status, updated_by)
VALUES
  ('mtn',           'MTN Data',         'MTN data bundles and topups',                      'in_stock', 'migration_seed'),
  ('airteltigo',    'AirtelTigo (AT)',  'AirtelTigo / AT data bundles',                     'in_stock', 'migration_seed'),
  ('telecel',       'Telecel',          'Telecel data bundles and topups',                  'in_stock', 'migration_seed'),
  ('checkers',      'Checkers',         'Results checker pins (WAEC, BECE, NOVDEC)',        'in_stock', 'migration_seed'),
  ('booking_codes', 'Booking Codes',    'VIP betting booking codes',                        'in_stock', 'migration_seed'),
  ('game_coins',    'Game Coins',       'FC Mobile points and mobile game currency',        'in_stock', 'migration_seed'),
  ('pc_games',      'PC Games',         'PC games digital downloads and setups',            'in_stock', 'migration_seed')
ON CONFLICT (service_id) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('0003_seed_reference_defaults', 'Seed the 7 managed service_availability definitions (no prices or user data)')
ON CONFLICT (version) DO NOTHING;

COMMIT;
