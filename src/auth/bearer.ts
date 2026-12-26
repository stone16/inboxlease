import { timingSafeEqual } from "node:crypto";
import { sha256 } from "../shared/safety";
import type { Principal } from "../shared/tenancy";

export async function authenticate(request: Request, db: D1Database): Promise<Principal|null> {
  const bearer = /^Bearer ilk_(tok_[0-9A-Z]{26})_([a-z0-9_-]{32,128})$/i.exec(request.headers.get('Authorization') ?? '');
  if (!bearer) return null;
  const row=await db.prepare(`SELECT tenant_id,agent_name,secret_sha256,scopes,sends_per_hour FROM tokens
    WHERE id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>unixepoch()) /* tenancy: auth-token */`)
    .bind(bearer[1]).first<{tenant_id:string;agent_name:string;secret_sha256:string;scopes:string;sends_per_hour:number}>();
  const digest = await sha256(bearer[2]);
  const expected = row?.secret_sha256 ?? '0'.repeat(64);
  if (!/^[0-9a-f]{64}$/.test(expected) || !timingSafeEqual(Buffer.from(digest),Buffer.from(expected)) || !row) return null;
  const scopes: unknown = JSON.parse(row.scopes);
  if (!Array.isArray(scopes) || !scopes.every(scope=>typeof scope==='string' && /^(read|draft|send|sync|otp):(?:\*|dom_[0-9A-Z]{26})$/.test(scope)) ||
      (scopes.some(scope=>scope.startsWith('otp:')) && scopes.some(scope=>scope.startsWith('send:') || scope.startsWith('sync:')))) return null;
  return {tenantId:row.tenant_id,agent:row.agent_name,scopes,sendsPerHour:row.sends_per_hour};
}
