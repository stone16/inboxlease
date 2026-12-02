import { normalizedSubject } from '../../core/policy';

export function messageIds(value: string) {
  return (value.match(/<[^<>\s]{1,254}>/g) ?? []).slice(0,128);
}

export function subjectKey(subject: string) {
  return normalizedSubject(subject).toLowerCase().replace(/\s+/g,' ').trim();
}

export async function matchThread(db: D1Database, tenant: string, domain: string, our: string, other: string, key: string, refs: string[]) {
  return await db.prepare(`SELECT t.id FROM messages m JOIN threads t
    ON t.tenant_id=m.tenant_id AND t.domain_id=m.domain_id AND t.id=m.thread_id
    WHERE m.tenant_id=?1 AND m.domain_id=?2 AND t.our_addr=?3 AND t.counterparty=?4
    AND m.rfc_message_id IN (SELECT value FROM json_each(?5)) ORDER BY m.received_at DESC LIMIT 1`)
    .bind(tenant,domain,our,other,JSON.stringify(refs)).first<string>('id')
    ?? await db.prepare(`SELECT id FROM threads WHERE tenant_id=? AND domain_id=? AND our_addr=? AND counterparty=?
      AND subject_key=? AND updated_at>=unixepoch()-5184000 ORDER BY updated_at DESC LIMIT 1`)
      .bind(tenant,domain,our,other,key).first<string>('id');
}
