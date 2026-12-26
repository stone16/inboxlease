import { domainIds, type Principal } from '../shared/tenancy';

export const threadStates=['triaged','claimed','needs_approval','waiting_reply','resolved','ignored'] as const;

// The action-specific domain list is bound by threadKey at ?3.
export function threadGuard() {
  return `t.id=?1 AND t.tenant_id=?2 AND EXISTS (
    SELECT 1 FROM domains d WHERE d.id=t.domain_id AND d.tenant_id=t.tenant_id AND d.status='active')
    AND EXISTS (SELECT 1 FROM json_each(?3) WHERE value IN ('*',t.domain_id))`;
}

export function threadKey(principal: Principal, threadId: string, action = 'draft') {
  return [threadId, principal.tenantId, domainIds(principal, action)] as const;
}

export interface Followup {
  stage: string | null;
  next_action: string | null;
  followup_due_at: number | null;
  lead_url: string | null;
}

export interface Thread extends Followup {
  id: string; tenant_id: string; domain_id: string; domain: string; subject: string;
  our_addr: string; counterparty: string; state: string; version: number; fence: number;
  lease_owner: string | null; lease_until: number | null; now: number; tainted: number;
  last_actor:string|null; last_outbound_actor:string|null; last_outbound_at:number|null; updated_at:number;
  tags: string; priority: number; due_at: number | null; last_inbound_at: number | null;
}

export function findThread(db: D1Database, principal: Principal, threadId: string, action = 'draft') {
  return db.prepare(`SELECT t.*,d.name AS domain,unixepoch() AS now FROM threads t
    JOIN domains d ON d.tenant_id=t.tenant_id AND d.id=t.domain_id WHERE ${threadGuard()}`)
    .bind(...threadKey(principal, threadId, action)).first<Thread>();
}
