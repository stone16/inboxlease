import { ToolError, domainIds, type Principal } from '../../shared/tenancy';
import { id } from '../../shared/safety';

export async function getOtp(db: D1Database, principal: Principal, input: {domain: string; to_addr?: string; sender_domain?: string}) {
  const domain = await db.prepare(`SELECT id FROM domains WHERE tenant_id=?1 AND name=?2 AND status='active'
      AND EXISTS(SELECT 1 FROM json_each(?3) WHERE value IN ('*',domains.id))`)
    .bind(principal.tenantId, input.domain.toLowerCase(), domainIds(principal,'otp')).first<string>('id');
  if (!domain) throw new ToolError('NOT_FOUND');
  const value = await db.prepare(`UPDATE otp_codes SET claimed_by=?5,claimed_at=COALESCE(claimed_at,unixepoch())
    WHERE tenant_id=?1 AND domain_id=?2 AND id=(SELECT id FROM otp_codes
      WHERE tenant_id=?1 AND domain_id=?2 AND (?3 IS NULL OR to_addr=?3) AND (?4 IS NULL OR sender_domain=?4)
      AND expires_at>unixepoch() AND (claimed_by IS NULL OR (claimed_by=?5 AND claimed_at>unixepoch()-60))
      ORDER BY received_at DESC,id DESC LIMIT 1)
    RETURNING id AS otp_id,kind,secret AS value,sender_domain,received_at,expires_at`)
    .bind(principal.tenantId,domain,input.to_addr ?? null,input.sender_domain ?? null,principal.agent)
    .first<{otp_id: string; sender_domain: string}>();
  if (!value) throw new ToolError('NOT_FOUND');
  await db.prepare(`INSERT INTO audit_log (id,tenant_id,at,actor,action,domain_id,target_id)
    VALUES (?,?,unixepoch(),?,'otp.read',?,?)`).bind(id('aud'),principal.tenantId,'agent:'+principal.agent,domain,value.otp_id).run();
  return value;
}
