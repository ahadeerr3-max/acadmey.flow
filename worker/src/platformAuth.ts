/**
 * Platform-level (Super Admin) authentication for AcademyFlow.
 *
 * Super Admins are a SEPARATE identity class from academy staff: their rows
 * live in super_admins, their tokens are scoped ('platform') and are rejected
 * by every academy route, and academy staff tokens are rejected here. There
 * is no registration endpoint — accounts are created out of band with
 * worker/scripts/bootstrap-super-admin.ts.
 */
import type { Env } from './db';

const TOKEN_TTL_MS = 8 * 60 * 60 * 1000; // 8h — shorter than staff tokens

export interface SuperAdminUser {
  id: string;
  name: string;
  email: string;
  scope: 'platform';
}

interface PlatformTokenPayload {
  adminId: string;
  tv: number;
  exp: number;
  scope: 'platform';
}

async function hmac(message: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function b64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export async function issuePlatformToken(
  adminId: string,
  tokenVersion: number,
  secret: string
): Promise<string> {
  const payload: PlatformTokenPayload = {
    adminId, tv: tokenVersion, exp: Date.now() + TOKEN_TTL_MS, scope: 'platform',
  };
  const payloadB64 = btoa(JSON.stringify(payload));
  const sig = await hmac(payloadB64, secret);
  return `${payloadB64}.${sig}`;
}

/**
 * Verify a platform Bearer token and resolve the Super Admin from the DB on
 * every request, so disabling an account or bumping token_version takes
 * effect immediately. Returns null for missing/invalid/expired tokens,
 * academy-staff tokens (no scope claim), or disabled accounts.
 */
export async function authenticateSuperAdmin(request: Request, env: Env): Promise<SuperAdminUser | null> {
  const header = request.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) return null;
  const [payloadB64, sigB64] = header.slice(7).split('.');
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = await hmac(payloadB64, env.AUTH_TOKEN_SECRET);
  if (!timingSafeEqual(sigB64, expectedSig)) return null;

  let payload: PlatformTokenPayload;
  try {
    payload = JSON.parse(atob(payloadB64));
  } catch {
    return null;
  }
  if (
    payload.scope !== 'platform' ||
    typeof payload.adminId !== 'string' ||
    typeof payload.tv !== 'number' ||
    typeof payload.exp !== 'number' ||
    Date.now() >= payload.exp
  ) return null;

  const row = await env.DB.prepare(
    'SELECT id, name, email, status, token_version FROM super_admins WHERE id = ?'
  ).bind(payload.adminId).first<{
    id: string; name: string; email: string; status: string; token_version: number;
  }>();
  if (!row || row.status !== 'active' || row.token_version !== payload.tv) return null;

  return { id: row.id, name: row.name, email: row.email, scope: 'platform' };
}

/** 401 when no valid Super Admin token; 403 when a staff token tries its luck. */
export function unauthorized(kind: 'missing' | 'forbidden'): Response {
  if (kind === 'forbidden') {
    return new Response(JSON.stringify({ error: 'Platform access only' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  return new Response(JSON.stringify({ error: 'Unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export interface PlatformAuditActor {
  id: string;
  role: string;
}

export async function auditPlatform(
  env: Env,
  actor: PlatformAuditActor | null,
  action: string,
  entityType: string,
  entityId: string,
  details: unknown
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO platform_audit_events (id, action, entity_type, entity_id, actor_id, details) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(
    crypto.randomUUID(), action, entityType, entityId,
    actor?.id ?? null, JSON.stringify(details ?? {})
  ).run();
}
