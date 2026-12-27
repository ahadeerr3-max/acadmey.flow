# Project memory

## Product intent & audience

- Project: "academy.flow" (repo `neatislam238-bit/acadmey.flow`), an academy/e-learning platform being extended with a Super Admin backend for managing academies, packages, and subscriptions.
- Phase 1 (Super Admin backend) is complete and verified; no platform console frontend yet.

## Brand personality & voice

- No distinct brand personality inferred yet; awaiting user direction.

## Visual design & UX direction

- Stack styling per `.bolt/prompt` (Tailwind, lucide-react, `@/` alias). No project-specific design system observed yet.

## Decisions, constraints & rationale

- Stack: React + TypeScript + Vite frontend; Cloudflare Worker backend with D1-style migrations.
- Git is blocked in the workspace; repo imported via downloaded GitHub archive. Use archive download for future imports.
- Super Admin is a separate identity table (`super_admins`), distinct from academy staff; no registration endpoint. First account bootstrapped out of band via `worker/scripts/bootstrap-super-admin.ts` (emits SQL with PBKDF2 hash only).
- Auth: scope-stamped tokens (`scope: 'platform'`) so platform and academy tokens are mutually rejected; accounts re-read from DB each request so disabling/`token_version` bump is immediate. All platform actions logged to `platform_audit_events`.
- API surface under `/api/platform/`: auth/login; overview; audit-log; academies (list/create/detail/patch, status PUT); packages (list/create/patch); subscriptions (list/create, action PUT for renew/suspend/resume/expire). Academy creation auto-seeds a Main Branch.
- Migration `migrations/0008_super_admin.sql` created but NOT applied — must be run manually with wrangler. Adds `super_admins`, `packages`, `subscriptions`, `platform_audit_events`, plus a lifecycle `status` column on `academies`. NULL package limits mean unlimited (backward compatible).
- Limit enforcement: `checkAcademyLimits` in branch and student creation; suspended subscriptions block both, package limits return 403 when reached.
- Known noise: type warnings from a third-party dependency, not app code.
- Worker typecheck and frontend production build both pass.

## Open questions & assumptions

- Subscription expiry is date-tracked but not self-enforcing; needs a scheduled check (Phase 2 candidate).
- Platform login lacks per-account brute-force throttle (academy login has one).
- Platform console frontend not built (Phase 1 was backend-only).
- Is the Cloudflare worker setup fully active in deployment, or partially vestigial?
- No credentials, tokens, or secrets stored here; any auth values go in secure storage only.