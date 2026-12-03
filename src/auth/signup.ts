import { id } from '../shared/safety';
import type { Env } from '../shared/tenancy';
import { members } from './identity';

export async function canSignIn(env:Env,email:string) {
  if ((await members(env.DB,email)).length) return true;
  return env.OPEN_SIGNUP==='free' && !await env.DB.prepare(
    "SELECT 1 FROM domains WHERE name=? AND status='active' /* tenancy: auth-signup */",
  ).bind(email.split('@')[1]).first();
}

export async function provision(env:Env,email:string) {
  if (env.OPEN_SIGNUP!=='free') return;
  const tenant=id('ten');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO tenants(id,slug,plan,created_at)
      SELECT ?1,?2,'free',unixepoch()
      WHERE NOT EXISTS(SELECT 1 FROM users u JOIN memberships m ON m.user_id=u.id WHERE u.email=?3)
        AND NOT EXISTS(SELECT 1 FROM domains WHERE name=?4 AND status='active') /* tenancy: auth-signup */`)
      .bind(tenant,tenant.replace('_','-').toLowerCase(),email,email.split('@')[1]),
    env.DB.prepare(`INSERT OR IGNORE INTO users(id,email,created_at)
      SELECT ?,?,unixepoch() FROM tenants WHERE id=?`).bind(id('usr'),email,tenant),
    env.DB.prepare(`INSERT INTO memberships(tenant_id,user_id,role,created_at)
      SELECT t.id,u.id,'owner',unixepoch() FROM tenants t CROSS JOIN users u
      WHERE t.id=? AND u.email=? /* tenancy: auth-signup */`).bind(tenant,email),
  ]);
}
