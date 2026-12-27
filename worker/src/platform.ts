/**
 * Super Admin platform API — AcademyFlow SaaS Phase 1.
 *
 * Handlers for academy lifecycle, subscription packages, subscriptions with
 * server-side limit enforcement, and the platform overview. Every handler
 * assumes it was reached through requireSuperAdmin; cross-academy exposure is
 * impossible because platform handlers read by explicit id, never by a
 * caller-scoped academy.
 */
import type { Env, SuperAdminContext } from './platformTypes';
import { auditPlatform } from './platformAuth';

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function err(message: string, status: number): Response {
  return json({ error: message }, status);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ACADEMY_STATUSES = ['active', 'suspended', 'archived'] as const;

async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

// ---- Academies ----

export async function listAcademies({ env }: SuperAdminContext): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT a.id, a.name, a.status, a.created_at,
       (SELECT COUNT(*) FROM branches b WHERE b.academy_id = a.id) AS branch_count,
       (SELECT COUNT(*) FROM staff s WHERE s.academy_id = a.id) AS staff_count,
       (SELECT COUNT(*) FROM students st WHERE st.academy_id = a.id) AS student_count
     FROM academies a ORDER BY a.name`
  ).all();
  return json(rows.results);
}

export async function getAcademyDetails({ env, params }: SuperAdminContext): Promise<Response> {
  const academy = await env.DB.prepare(
    'SELECT id, name, status, created_at FROM academies WHERE id = ?'
  ).bind(params.id).first<{ id: string; name: string; status: string; created_at: string }>();
  if (!academy) return err('Academy not found', 404);

  const [branches, staffCount, studentCount, subscription] = await Promise.all([
    env.DB.prepare(
      `SELECT id, name, address, phone, archived,
         (SELECT COUNT(*) FROM staff s WHERE s.branch_id = branches.id) AS staff_count,
         (SELECT COUNT(*) FROM students st WHERE st.branch_id = branches.id) AS student_count
       FROM branches WHERE academy_id = ? ORDER BY name`
    ).bind(params.id).all(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM staff WHERE academy_id = ?').bind(params.id).first<{ n: number }>(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM students WHERE academy_id = ?').bind(params.id).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT sub.id, sub.start_date, sub.expires_at, sub.status,
         p.id AS package_id, p.name AS package_name, p.branch_limit, p.student_limit, p.duration_days
       FROM subscriptions sub JOIN packages p ON p.id = sub.package_id
       WHERE sub.academy_id = ? ORDER BY sub.created_at DESC LIMIT 1`
    ).bind(params.id).first(),
  ]);

  return json({
    ...academy,
    branches: branches.results,
    totals: { staff: staffCount?.n ?? 0, students: studentCount?.n ?? 0 },
    subscription: subscription ?? null,
  });
}

interface AcademyPayload {
  name?: unknown;
  status?: unknown;
}

export async function createAcademy({ env, request, admin }: SuperAdminContext): Promise<Response> {
  const body = await readJson<AcademyPayload>(request);
  if (!isNonEmptyString(body?.name)) return err('name is required', 400);
  const name = body.name.trim();
  if (name.length > 120) return err('name must be 120 characters or fewer', 400);

  const dup = await env.DB.prepare('SELECT id FROM academies WHERE name = ? COLLATE NOCASE').bind(name).first();
  if (dup) return err('An academy with this name already exists', 409);

  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO academies (id, name, status) VALUES (?, ?, ?)').bind(id, name, 'active').run();

  // Every academy starts with a Main Branch, matching migration 0007 seeding,
  // so staff/student rows created later have a branch to belong to.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO branches (id, academy_id, name) VALUES (?, ?, 'Main Branch')"
  ).bind(`br-${id}`, id).run();

  await auditPlatform(env, admin, 'academy.create', 'academy', id, { name });
  return json({ id, name }, 201);
}

export async function updateAcademy({ env, request, params, admin }: SuperAdminContext): Promise<Response> {
  const existing = await env.DB.prepare('SELECT id, name, status FROM academies WHERE id = ?')
    .bind(params.id).first<{ id: string; name: string; status: string }>();
  if (!existing) return err('Academy not found', 404);

  const body = await readJson<AcademyPayload>(request);
  if (!body) return err('Invalid request body', 400);

  const name = isNonEmptyString(body.name) ? body.name.trim() : existing.name;
  if (name.length > 120) return err('name must be 120 characters or fewer', 400);
  const status = typeof body.status === 'string' && (ACADEMY_STATUSES as readonly string[]).includes(body.status)
    ? body.status : existing.status;

  const dup = await env.DB.prepare(
    'SELECT id FROM academies WHERE name = ? COLLATE NOCASE AND id <> ?'
  ).bind(name, params.id).first();
  if (dup) return err('Another academy already uses this name', 409);

  await env.DB.prepare('UPDATE academies SET name = ?, status = ? WHERE id = ?')
    .bind(name, status, params.id).run();
  await auditPlatform(env, admin, 'academy.update', 'academy', params.id, {
    from: { name: existing.name, status: existing.status }, to: { name, status },
  });
  return json({ ok: true });
}

export async function setAcademyStatus({ env, request, params, admin }: SuperAdminContext): Promise<Response> {
  const body = await readJson<{ status?: unknown }>(request);
  const status = body?.status;
  if (typeof status !== 'string' || !(ACADEMY_STATUSES as readonly string[]).includes(status)) {
    return err('status must be active, suspended or archived', 400);
  }
  const existing = await env.DB.prepare('SELECT id, name, status FROM academies WHERE id = ?')
    .bind(params.id).first<{ id: string; name: string; status: string }>();
  if (!existing) return err('Academy not found', 404);

  await env.DB.prepare('UPDATE academies SET status = ? WHERE id = ?').bind(status, params.id).run();
  await auditPlatform(env, admin, `academy.${status === 'archived' ? 'archive' : status === 'suspended' ? 'suspend' : 'activate'}`, 'academy', params.id, {
    from: existing.status, to: status,
  });
  return json({ ok: true });
}

// ---- Packages ----

interface PackageRow {
  id: string; name: string; branch_limit: number | null; student_limit: number | null;
  duration_days: number; price_cents: number | null; status: string; created_at: string;
}

interface PackagePayload {
  name?: unknown;
  branch_limit?: unknown;
  student_limit?: unknown;
  duration_days?: unknown;
  price_cents?: unknown;
  status?: unknown;
}

/** NULL means unlimited; otherwise a positive integer. */
function parseLimit(v: unknown): number | null | 'invalid' {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 'invalid';
}

export async function listPackages({ env }: SuperAdminContext): Promise<Response> {
  const rows = await env.DB.prepare(
    'SELECT id, name, branch_limit, student_limit, duration_days, price_cents, status, created_at FROM packages ORDER BY name'
  ).all();
  return json(rows.results);
}

export async function createPackage({ env, request, admin }: SuperAdminContext): Promise<Response> {
  const body = await readJson<PackagePayload>(request);
  if (!isNonEmptyString(body?.name)) return err('name is required', 400);
  const name = body.name.trim();
  const branchLimit = parseLimit(body?.branch_limit);
  const studentLimit = parseLimit(body?.student_limit);
  const duration = Number(body?.duration_days);
  if (branchLimit === 'invalid' || studentLimit === 'invalid') {
    return err('Limits must be positive integers or null for unlimited', 400);
  }
  if (!Number.isInteger(duration) || duration <= 0) return err('duration_days must be a positive integer', 400);
  const price = body?.price_cents === null || body?.price_cents === undefined ? null : Number(body.price_cents);
  if (price !== null && (!Number.isInteger(price) || price < 0)) return err('price_cents must be a non-negative integer or null', 400);

  const dup = await env.DB.prepare('SELECT id FROM packages WHERE name = ? COLLATE NOCASE').bind(name).first();
  if (dup) return err('A package with this name already exists', 409);

  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      'INSERT INTO packages (id, name, branch_limit, student_limit, duration_days, price_cents) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(id, name, branchLimit, studentLimit, duration, price).run();
  } catch {
    return err('Could not create the package', 409);
  }
  await auditPlatform(env, admin, 'package.create', 'package', id, { name, branchLimit, studentLimit, duration });
  return json({ id, name }, 201);
}

export async function updatePackage({ env, request, params, admin }: SuperAdminContext): Promise<Response> {
  const existing = await env.DB.prepare(
    'SELECT id, name, branch_limit, student_limit, duration_days, price_cents, status FROM packages WHERE id = ?'
  ).bind(params.id).first<PackageRow>();
  if (!existing) return err('Package not found', 404);

  const body = await readJson<PackagePayload>(request);
  if (!body) return err('Invalid request body', 400);

  const name = isNonEmptyString(body.name) ? body.name.trim() : existing.name;
  const branchLimit = body.branch_limit === undefined ? existing.branch_limit : parseLimit(body.branch_limit);
  const studentLimit = body.student_limit === undefined ? existing.student_limit : parseLimit(body.student_limit);
  const duration = body.duration_days === undefined ? existing.duration_days : Number(body.duration_days);
  const price = body.price_cents === undefined ? existing.price_cents
    : body.price_cents === null ? null : Number(body.price_cents);
  const status = body.status === 'active' || body.status === 'inactive' ? body.status : existing.status;

  if (branchLimit === 'invalid' || studentLimit === 'invalid') {
    return err('Limits must be positive integers or null for unlimited', 400);
  }
  if (!Number.isInteger(duration) || duration <= 0) return err('duration_days must be a positive integer', 400);
  if (price !== null && (!Number.isInteger(price) || price < 0)) return err('price_cents must be a non-negative integer or null', 400);

  const dup = await env.DB.prepare(
    'SELECT id FROM packages WHERE name = ? COLLATE NOCASE AND id <> ?'
  ).bind(name, params.id).first();
  if (dup) return err('Another package already uses this name', 409);

  await env.DB.prepare(
    'UPDATE packages SET name = ?, branch_limit = ?, student_limit = ?, duration_days = ?, price_cents = ?, status = ? WHERE id = ?'
  ).bind(name, branchLimit, studentLimit, duration, price, status, params.id).run();
  await auditPlatform(env, admin, 'package.update', 'package', params.id, { name, status });
  return json({ ok: true });
}

// ---- Subscriptions ----

interface SubscriptionPayload {
  academy_id?: unknown;
  package_id?: unknown;
  start_date?: unknown;
}

/** The one currently-active (or suspended-but-not-expired) subscription for an academy. */
async function currentSubscription(env: Env, academyId: string) {
  return env.DB.prepare(
    `SELECT id, package_id, start_date, expires_at, status FROM subscriptions
     WHERE academy_id = ? AND status IN ('active', 'suspended') ORDER BY created_at DESC LIMIT 1`
  ).bind(academyId).first<{ id: string; package_id: string; start_date: string; expires_at: string; status: string }>();
}

export async function listSubscriptions({ env }: SuperAdminContext): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT sub.id, sub.academy_id, a.name AS academy_name, sub.package_id, p.name AS package_name,
       sub.start_date, sub.expires_at, sub.status, sub.created_at
     FROM subscriptions sub
     JOIN academies a ON a.id = sub.academy_id
     JOIN packages p ON p.id = sub.package_id
     ORDER BY sub.created_at DESC`
  ).all();
  return json(rows.results);
}

export async function assignSubscription({ env, request, admin }: SuperAdminContext): Promise<Response> {
  const body = await readJson<{ academy_id?: unknown; package_id?: unknown; start_date?: unknown }>(request);
  if (!isNonEmptyString(body?.academy_id) || !isNonEmptyString(body?.package_id)) {
    return err('academy_id and package_id are required', 400);
  }
  const academy = await env.DB.prepare('SELECT id, name, status FROM academies WHERE id = ?')
    .bind(body.academy_id).first<{ id: string; name: string; status: string }>();
  if (!academy) return err('Academy not found', 404);
  if (academy.status === 'archived') return err('Cannot subscribe an archived academy', 409);

  const pkg = await env.DB.prepare(
    'SELECT id, name, duration_days, status FROM packages WHERE id = ?'
  ).bind(body.package_id).first<{ id: string; name: string; duration_days: number; status: string }>();
  if (!pkg) return err('Package not found', 404);
  if (pkg.status !== 'active') return err('This package is inactive and cannot be assigned', 409);

  const existing = await currentSubscription(env, academy.id);
  if (existing?.status === 'active') {
    return err('This academy already has an active subscription. Suspend or expire it first.', 409);
  }

  const startDate = isNonEmptyString(body.start_date) ? body.start_date.trim() : new Date().toISOString().slice(0, 10);
  if (!DATE.test(startDate)) return err('start_date must be YYYY-MM-DD', 400);
  const expires = new Date(Date.parse(`${startDate}T00:00:00Z`) + pkg.duration_days * 86_400_000)
    .toISOString().slice(0, 10);

  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO subscriptions (id, academy_id, package_id, start_date, expires_at, status) VALUES (?, ?, ?, ?, ?, 'active')"
  ).bind(id, academy.id, pkg.id, startDate, expires).run();
  await auditPlatform(env, admin, 'subscription.assign', 'subscription', id, {
    academy: academy.name, package: pkg.name, start_date: startDate, expires_at: expires,
  });
  return json({ id, expires_at: expires }, 201);
}

export async function subscriptionAction({ env, request, params, admin }: SuperAdminContext): Promise<Response> {
  const body = await readJson<{ action?: unknown }>(request);
  const action = body?.action;
  if (action !== 'renew' && action !== 'suspend' && action !== 'resume' && action !== 'expire') {
    return err('action must be renew, suspend, resume or expire', 400);
  }

  const sub = await env.DB.prepare(
    'SELECT id, academy_id, package_id, start_date, expires_at, status FROM subscriptions WHERE id = ?'
  ).bind(params.id).first<{ id: string; academy_id: string; package_id: string; start_date: string; expires_at: string; status: string }>();
  if (!sub) return err('Subscription not found', 404);

  if (action === 'renew') {
    const pkg = await env.DB.prepare('SELECT duration_days FROM packages WHERE id = ?').bind(sub.package_id)
      .first<{ duration_days: number }>();
    if (!pkg) return err('The package for this subscription no longer exists', 404);
    // Renew from expiry (or today if already past), keeping the same package.
    const base = Date.parse(`${sub.expires_at}T00:00:00Z`) > Date.now()
      ? Date.parse(`${sub.expires_at}T00:00:00Z`)
      : Date.now();
    const expires = new Date(base + pkg.duration_days * 86_400_000).toISOString().slice(0, 10);
    await env.DB.prepare(
      "UPDATE subscriptions SET expires_at = ?, status = 'active' WHERE id = ?"
    ).bind(expires, sub.id).run();
    await auditPlatform(env, admin, 'subscription.renew', 'subscription', sub.id, { to: expires });
    return json({ ok: true, expires_at: expires });
  }

  if (action === 'suspend') {
    if (sub.status !== 'active') return err('Only an active subscription can be suspended', 409);
    await env.DB.prepare("UPDATE subscriptions SET status = 'suspended' WHERE id = ?").bind(sub.id).run();
  } else if (action === 'resume') {
    if (sub.status !== 'suspended') return err('Only a suspended subscription can be resumed', 409);
    await env.DB.prepare("UPDATE subscriptions SET status = 'active' WHERE id = ?").bind(sub.id).run();
  } else {
    await env.DB.prepare("UPDATE subscriptions SET status = 'expired' WHERE id = ?").bind(sub.id).run();
  }
  await auditPlatform(env, admin, `subscription.${action}`, 'subscription', sub.id, {});
  return json({ ok: true });
}

/**
 * Server-side limit enforcement, called by the academy routes (wired in
 * index.ts) before creating a branch or student. Throws when over the limit.
 */
export async function checkAcademyLimits(
  env: Env,
  academyId: string,
  kind: 'branch' | 'student'
): Promise<{ ok: true } | { ok: false; message: string }> {
  const sub = await currentSubscription(env, academyId);
  if (!sub) return { ok: true }; // no subscription = unlimited (platform default)
  if (sub.status === 'suspended') return { ok: false, message: 'This academy subscription is suspended' };

  const pkg = await env.DB.prepare(
    'SELECT branch_limit, student_limit FROM packages WHERE id = ?'
  ).bind(sub.package_id).first<{ branch_limit: number | null; student_limit: number | null }>();
  if (!pkg) return { ok: true };

  const limit = kind === 'branch' ? pkg.branch_limit : pkg.student_limit;
  if (limit === null || limit === undefined) return { ok: true };

  const count = kind === 'branch'
    ? await env.DB.prepare('SELECT COUNT(*) AS n FROM branches WHERE academy_id = ?').bind(academyId).first<{ n: number }>()
    : await env.DB.prepare("SELECT COUNT(*) AS n FROM students WHERE academy_id = ? AND status = 'active'").bind(academyId).first<{ n: number }>();
  if ((count?.n ?? 0) >= limit) {
    return { ok: false, message: `Package limit reached: at most ${limit} ${kind}(s) allowed` };
  }
  return { ok: true };
}

// ---- Platform overview ----

export async function platformOverview({ env }: SuperAdminContext): Promise<Response> {
  const [academies, branches, students, staff, activeSubs, expiredSubs, packages] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
         SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
         SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) AS suspended,
         SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived
       FROM academies`
    ).first<{ total: number; active: number; suspended: number; archived: number }>(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM branches').first<{ n: number }>(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM students').first<{ n: number }>(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM staff').first<{ n: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE status = 'active'").first<{ n: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE status = 'expired'").first<{ n: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM packages WHERE status = 'active'").first<{ n: number }>(),
  ]);

  return json({
    academies: {
      total: academies?.total ?? 0,
      active: academies?.active ?? 0,
      suspended: academies?.suspended ?? 0,
      archived: academies?.archived ?? 0,
    },
    totals: {
      branches: branches?.n ?? 0,
      students: students?.n ?? 0,
      staff: staff?.n ?? 0,
    },
    subscriptions: {
      active: activeSubs?.n ?? 0,
      expired: expiredSubs?.n ?? 0,
      packagesAvailable: packages?.n ?? 0,
    },
  });
}

export async function platformAuditLog({ env }: SuperAdminContext): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT id, action, entity_type, entity_id, actor_id, details, created_at
     FROM platform_audit_events ORDER BY created_at DESC LIMIT 200`
  ).all();
  return json(rows.results);
}

// Env re-export shim so handlers type against the real worker Env.
export type { Env };
