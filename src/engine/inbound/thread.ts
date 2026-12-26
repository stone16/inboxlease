export function messageIds(value: string) {
  return (value.match(/<[^<>\s]{1,254}>/g) ?? []).slice(0,128);
}

export type ExternalThread = {provider:string;externalId:string};

export function mappedThread(db:D1Database,tenant:string,domain:string,ref:ExternalThread) {
  return db.prepare(`SELECT thread_id FROM thread_external_refs
    WHERE tenant_id=? AND domain_id=? AND provider=? AND external_id=?`)
    .bind(tenant,domain,ref.provider,ref.externalId).first<string>('thread_id');
}

const eligible=`t.channel='email' AND NOT EXISTS(SELECT 1 FROM json_each(t.tags) WHERE value='otp')`;

export async function matchThread(db: D1Database, tenant: string, domain: string, our: string, other: string,
  key: string, refs: string[], external?:ExternalThread) {
  // The direct parent is appended last, after the References chain.
  const parent=refs.length && await db.prepare(`WITH candidates AS (
    SELECT m.thread_id,r.key AS position FROM json_each(?5) r JOIN messages m ON m.rfc_message_id=r.value
      WHERE m.tenant_id=?1 AND m.domain_id=?2
    UNION ALL
    SELECT o.thread_id,r.key FROM json_each(?5) r JOIN outbound o ON o.provider_message_id IN (r.value,trim(r.value,'<>'))
      WHERE o.tenant_id=?1 AND o.domain_id=?2 AND o.status='sent'
    ) SELECT t.id FROM candidates c JOIN threads t ON t.id=c.thread_id
    WHERE t.tenant_id=?1 AND t.domain_id=?2 AND t.our_addr=?3 AND t.counterparty=?4 AND ${eligible}
    ORDER BY c.position DESC,t.updated_at DESC LIMIT 1`)
    .bind(tenant,domain,our,other,JSON.stringify(refs)).first<string>('id');
  if (parent) return parent;
  if (external) {
    const mapped=await mappedThread(db,tenant,domain,external);
    if (mapped && await db.prepare(`SELECT 1 FROM threads t WHERE t.tenant_id=? AND t.domain_id=? AND t.id=?
      AND t.our_addr=? AND t.counterparty=? AND ${eligible}`).bind(tenant,domain,mapped,our,other).first()) return mapped;
  }
  return db.prepare(`SELECT t.id FROM threads t WHERE t.tenant_id=? AND t.domain_id=? AND t.our_addr=? AND t.counterparty=? AND ${eligible}
    AND subject_key=? AND updated_at>=unixepoch()-5184000 ORDER BY updated_at DESC LIMIT 1`)
    .bind(tenant,domain,our,other,key).first<string>('id');
}
