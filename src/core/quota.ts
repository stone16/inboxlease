import { id, webhookUrl } from '../shared/safety';
import { ToolError } from '../shared/tenancy';
import type { EventType } from './outbox';
import { effectivePlan, plans, type BillingPlan } from '../billing/provider';

export const outboundCount = (tenant:string, since:string) =>
  `(SELECT count(*) FROM outbound WHERE tenant_id=${tenant} AND created_at>=${since} AND transport='worker_email' AND status NOT IN ('rejected','cancelled'))`;

export async function tenantLimits(db: D1Database, tenantId: string) {
  const row = await db.prepare(`SELECT plan, plan_status, current_period_end, unixepoch() AS now,
    unixepoch('now','start of day') AS day, unixepoch('now','start of month') AS month FROM tenants WHERE id=?`)
    .bind(tenantId).first<BillingPlan & {now: number; day: number; month: number}>();
  if (!row) throw new Error('Unknown tenant');
  const plan=effectivePlan(row,row.now);
  return { ...plans[plan], plan, day: row.day, month: row.month };
}

export class InboundThrottled extends Error {
  readonly level: 'domain' | 'tenant';

  constructor(level: 'domain' | 'tenant') {
    super('Inbound rate limit');
    this.level = level;
  }
}

export async function checkInbound(db: D1Database, tenantId: string, domainId: string, size: number, elevatedTenants?: string) {
  const limits = await tenantLimits(db, tenantId);
  const stats = await db.prepare(`SELECT
    (SELECT count(*) FROM messages WHERE tenant_id=?1 AND source='cf_inbound' AND domain_id=?2 AND received_at>unixepoch()-600) AS dn,
    (SELECT total(size_bytes) FROM messages WHERE tenant_id=?1 AND source='cf_inbound' AND domain_id=?2 AND received_at>unixepoch()-600) AS db,
    (SELECT count(*) FROM messages WHERE tenant_id=?1 AND source='cf_inbound' AND received_at>unixepoch()-600) AS tn,
    (SELECT total(size_bytes) FROM messages WHERE tenant_id=?1 AND source='cf_inbound' AND received_at>unixepoch()-600) AS tb,
    CASE WHEN ?3 IS NULL THEN 0 ELSE
      (SELECT count(*) FROM messages WHERE tenant_id=?1 AND source='cf_inbound' AND received_at>=?4) END AS mn`)
    .bind(tenantId, domainId, limits.inboundMonth, limits.month)
    .first<{dn: number; db: number; tn: number; tb: number; mn: number}>();
  if (!stats) throw new Error('Inbound counts unavailable');
  const [domainCount, domainBytes, tenantCount, tenantBytes] = elevatedTenants?.split(',').some(entry=>entry.trim()===tenantId) ? plans.scale.burst : limits.burst;
  const level = limits.inboundMonth !== null && stats.mn >= limits.inboundMonth * 3 ? "month"
    : stats.dn >= domainCount || stats.db + size > domainBytes ? "domain"
    : stats.tn >= tenantCount || stats.tb + size > tenantBytes ? "tenant"
    : null;
  if (!level) return true;
  await db.prepare(`INSERT INTO audit_log (id,tenant_id,domain_id,at,actor,action,detail)
    SELECT ?1,?2,?3,unixepoch(),'system','inbound.fuse',json_object('level',?4)
    WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE tenant_id=?2 AND domain_id=?3
      AND action='inbound.fuse' AND at>unixepoch()-600)`)
    .bind(id("aud"),tenantId,domainId,level).run();
  if (level === "month") return false;
  throw new InboundThrottled(level);
}


// Control-plane writes use the same plan source and serialize the count with the insertion.
export async function activateDomain(db:D1Database,tenantId:string,id:string,name:string,sla:number|null) {
  const {domains}=await tenantLimits(db,tenantId);
  const {meta}=await db.prepare(`INSERT INTO domains (id,tenant_id,name,status,reply_sla_minutes,created_at,updated_at)
    SELECT ?1,?2,?3,'active',?4,unixepoch(),unixepoch()
    WHERE (?5 IS NULL OR (SELECT count(*) FROM domains WHERE tenant_id=?2 AND status='active')<?5)
    AND NOT EXISTS(SELECT 1 FROM users WHERE substr(email,instr(email,'@')+1)=?3)`)
    .bind(id,tenantId,name,sla,domains).run();
  if (!meta.changes) {
    if (await db.prepare("SELECT 1 FROM users WHERE substr(email,instr(email,'@')+1)=? LIMIT 1").bind(name).first()) {
      throw new ToolError("HOSTED_LOGIN_EMAIL");
    }
    throw new ToolError('QUOTA_EXCEEDED',{metric:'domains'});
  }
}

export async function insertToken(db:D1Database,tenantId:string,token:{
  id:string;agent:string;hash:string;scopes:string[];expiresAt:number|null;
}) {
  if (!token.scopes.length || (token.scopes.some(s=>s.startsWith('otp:')) && token.scopes.some(s=>s.startsWith('sync:'))) ||
       token.scopes.some(scope=>!/^(?:read|draft|sync|otp):(?:\*|dom_[0-9A-Z]{26})$/.test(scope))) {
    throw new ToolError('INVALID_SCOPE');
  }
  const limits=await tenantLimits(db,tenantId);
  const scopes=JSON.stringify(token.scopes);
  const {meta}=await db.prepare(`INSERT INTO tokens (id,tenant_id,agent_name,secret_sha256,scopes,expires_at,created_at)
    SELECT ?1,?2,?3,?4,?5,?6,unixepoch()
    WHERE NOT EXISTS (SELECT 1 FROM json_each(?5) s WHERE substr(s.value,instr(s.value,':')+1) <> '*'
        AND NOT EXISTS (SELECT 1 FROM domains d WHERE d.tenant_id=?2 AND d.status='active'
          AND d.id=substr(s.value,instr(s.value,':')+1)))
      AND (?7 IS NULL OR (SELECT count(*) FROM tokens WHERE tenant_id=?2 AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at>unixepoch()))<?7)`)
    .bind(token.id,tenantId,token.agent,token.hash,scopes,token.expiresAt,limits.tokens).run();
  if (!meta.changes) {
    const active=await db.prepare(`SELECT count(*) AS n FROM domains WHERE tenant_id=?1 AND status='active'
      AND id IN (SELECT substr(value,instr(value,':')+1) FROM json_each(?2))`).bind(tenantId,scopes).first<number>('n');
    const requested=new Set(token.scopes.map(scope=>scope.split(':')[1]).filter(scope=>scope!=='*'));
    if (active!==requested.size) throw new ToolError('NOT_FOUND');
    throw new ToolError('QUOTA_EXCEEDED',{metric:'tokens'});
  }
}

export async function insertWebhook(db:D1Database,tenantId:string,hook:{
  id:string;url:string;domains:string[];events:EventType[];
},gatewayHosts:readonly string[],deniedHosts?:string) {
  const url=webhookUrl(hook.url,gatewayHosts,deniedHosts);
  const limits=await tenantLimits(db,tenantId);
  const {meta}=await db.prepare(`INSERT INTO webhooks (id,tenant_id,url,domains,events,created_at)
    SELECT ?1,?2,?3,?4,?5,unixepoch()
    WHERE NOT EXISTS (SELECT 1 FROM json_each(?4) s WHERE s.value<>'*'
      AND NOT EXISTS (SELECT 1 FROM domains d WHERE d.tenant_id=?2 AND d.id=s.value AND d.status='active'))
    AND (?6 IS NULL OR (SELECT count(*) FROM webhooks WHERE tenant_id=?2 AND active=1)<?6)`)
    .bind(hook.id,tenantId,url.href,JSON.stringify(hook.domains),JSON.stringify(hook.events),limits.webhooks).run();
  if (!meta.changes) {
    const active=await db.prepare(`SELECT count(*) AS n FROM domains WHERE tenant_id=?1 AND status='active'
      AND id IN (SELECT value FROM json_each(?2))`).bind(tenantId,JSON.stringify(hook.domains)).first<number>('n');
    if (active!==new Set(hook.domains.filter(domain=>domain!=='*')).size) throw new ToolError('NOT_FOUND');
    throw new ToolError('QUOTA_EXCEEDED',{metric:'webhooks'});
  }
}
