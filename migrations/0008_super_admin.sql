-- AcademyFlow — Cloudflare D1 schema (migration 0008)
-- Super Admin / SaaS platform Phase 1: platform-level identities, subscription
-- packages, subscriptions, academy lifecycle status and a platform audit log.
-- Forward-only, like 0001-0007. DO NOT APPLY from this workspace — apply with:
--   wrangler d1 execute academyflow --remote --file=./migrations/0008_super_admin.sql
--
-- Notes:
--   * super_admins is a SEPARATE identity table from staff: a Super Admin is
--     never an academy staff member and cannot sign in through /api/auth/login.
--     There is no registration route; the first account is created out of band
--     with worker/scripts/bootstrap-super-admin.ts (prints SQL, never connects).
--   * academies.status adds the platform lifecycle: active | suspended | archived.
--     Existing rows default to 'active', so nothing changes until a Super Admin
--     acts. Package limits are nullable: NULL = unlimited, so academies without
--     a subscription keep working exactly as before.
--   * platform_audit_events is separate from audit_events because audit_events
--     has a CHECK constraint on entity_type and actor_id REFERENCES staff(id) —
--     platform actions are neither.
--   * Not re-runnable: ALTER TABLE ADD COLUMN fails on a second application.

-- 1. Platform identities (Super Admins)
CREATE TABLE IF NOT EXISTS super_admins (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, -- same PBKDF2 scheme as staff; set out of band
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  token_version INTEGER NOT NULL DEFAULT 1, -- bump invalidates all platform tokens
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. Academy lifecycle status (NULL-safe default keeps every existing row active)
ALTER TABLE academies ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active', 'suspended', 'archived'));
CREATE INDEX idx_academies_status ON academies(status);

-- 3. Subscription packages (limits are NULL = unlimited)
CREATE TABLE IF NOT EXISTS packages (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  branch_limit  INTEGER CHECK (branch_limit IS NULL OR branch_limit > 0),
  student_limit INTEGER CHECK (student_limit IS NULL OR student_limit > 0),
  duration_days INTEGER NOT NULL CHECK (duration_days > 0),
  price_cents   INTEGER CHECK (price_cents IS NULL OR price_cents >= 0),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (name)
);

-- 4. Subscriptions: one package assigned to one academy over a date range.
--    One ACTIVE subscription per academy is enforced in Worker application logic.
CREATE TABLE IF NOT EXISTS subscriptions (
  id          TEXT PRIMARY KEY,
  academy_id  TEXT NOT NULL REFERENCES academies(id),
  package_id  TEXT NOT NULL REFERENCES packages(id),
  start_date  TEXT NOT NULL, -- YYYY-MM-DD
  expires_at  TEXT NOT NULL, -- YYYY-MM-DD
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'expired')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_subscriptions_academy ON subscriptions(academy_id);
CREATE INDEX idx_subscriptions_status  ON subscriptions(status);

-- 5. Platform audit log (append-only; separate from academy audit_events)
CREATE TABLE IF NOT EXISTS platform_audit_events (
  id          TEXT PRIMARY KEY,
  action      TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  actor_id    TEXT REFERENCES super_admins(id),
  details     TEXT NOT NULL DEFAULT '', -- JSON payload
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_platform_audit_entity ON platform_audit_events(entity_type, entity_id, created_at);
CREATE INDEX idx_platform_audit_actor  ON platform_audit_events(actor_id, created_at);
