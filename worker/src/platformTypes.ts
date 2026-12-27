/**
 * Shared types for the platform (Super Admin) API. Kept separate from db.ts
 * so the platform module never imports academy-scoped helpers.
 */
export interface Env {
  DB: D1Database;
  AUTH_TOKEN_SECRET: string;
  FRONTEND_ORIGIN: string;
}

export interface SuperAdminContext {
  request: Request;
  env: Env;
  url: URL;
  admin: { id: string; name: string; email: string; role: string };
  params: Record<string, string>;
}
