import { createRemoteJWKSet, jwtVerify } from 'jose';
import { mailbox, sha256 } from '../shared/safety';
import type { Env } from '../shared/tenancy';
import { cookie, sessionCookie, tokenPattern } from './security';

export type Member={tenant_id:string;slug:string;user_id:string;role:'owner'|'approver'};

export async function members(db:D1Database,email:string) {
  const {results}=await db.prepare(`SELECT m.tenant_id,t.slug,m.user_id,m.role FROM users u
    JOIN memberships m ON m.user_id=u.id JOIN tenants t ON t.id=m.tenant_id
    WHERE u.email=? AND NOT EXISTS(SELECT 1 FROM domains
      WHERE status='active' AND name=substr(u.email,instr(u.email,'@')+1) /* tenancy: login-domain */)
    ORDER BY t.slug LIMIT 100`).bind(email).all<Member>();
  return results;
}

const keysets=new Map<string,ReturnType<typeof createRemoteJWKSet>>();
export async function accessEmail(request:Request,env:Env) {
  const assertion=request.headers.get('Cf-Access-Jwt-Assertion');
  if (!assertion || !env.POLICY_AUD || !env.TEAM_DOMAIN ||
      !/^[a-z0-9][a-z0-9.-]+$/.test(env.TEAM_DOMAIN)) return null;
  const issuer='https://'+env.TEAM_DOMAIN;
  let keys=keysets.get(issuer);
  if (!keys) {
    keys=createRemoteJWKSet(new URL('/cdn-cgi/access/certs',issuer));
    keysets.set(issuer,keys);
  }
  try {
    const {payload}=await jwtVerify(assertion,keys,{algorithms:['RS256'],issuer,audience:env.POLICY_AUD,requiredClaims:['exp']});
    return typeof payload.email==='string' ? mailbox(payload.email) : null;
  } catch { return null; }
}

export function authMode(env:Env) {
  return env.AUTH_MODE ?? env.CONSOLE_AUTH ?? 'magic_link';
}

export async function sessionIdentity(request:Request,env:Env) {
  const secret=cookie(request,sessionCookie);
  if (!secret || !tokenPattern.test(secret)) return null;
  const hash=await sha256(secret);
  const row=await env.DB.prepare(`SELECT u.id,u.email FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.id=? AND s.expires_at>unixepoch()`).bind(hash).first<{id:string;email:string}>();
  return row ? {...row,hash} : null;
}
