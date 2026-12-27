/**
 * One-time bootstrap: create the first platform Super Admin.
 *
 * Usage (from the worker/ directory):
 *   node --experimental-strip-types scripts/bootstrap-super-admin.ts <name> <email> <password>
 *
 * There is no registration route and no hardcoded credential anywhere: the
 * password is hashed with the same PBKDF2-SHA256 scheme the Worker uses
 * (100,000 iterations, 16-byte salt) and ONLY the hash is printed. The script
 * prints the SQL to run — it never connects to D1 itself. Run the printed
 * INSERT with:
 *   wrangler d1 execute academyflow --command "<insert>" --remote
 *
 * Requires migration 0008_super_admin.sql to be applied first.
 */
import { hashPassword } from '../src/auth.ts';

function esc(s: string): string {
  return s.replace(/'/g, "''");
}

async function main(): Promise<void> {
  const [name, email, password] = process.argv.slice(2);
  if (!name || !email || !password) {
    console.error('Usage: node --experimental-strip-types scripts/bootstrap-super-admin.ts <name> <email> <password>');
    process.exit(1);
  }
  if (password.length < 12 || !/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
    console.error('Password must be at least 12 characters with letters and digits.');
    process.exit(1);
  }

  const id = crypto.randomUUID();
  const hash = await hashPassword(password);

  const sql =
    `INSERT INTO super_admins (id, name, email, password_hash, status, token_version) ` +
    `VALUES ('${id}', '${esc(name)}', '${esc(email.trim().toLowerCase())}', '${hash}', 'active', 1);`;

  console.log('\nRun this command to create the Super Admin:\n');
  console.log(`wrangler d1 execute academyflow --remote --command "${sql.replace(/"/g, '\\"')}"`);
  console.log('\nThen verify with:');
  console.log(`wrangler d1 execute academyflow --remote --command "SELECT id, name, email, status FROM super_admins WHERE id = '${id}'"`);
}

void main();
