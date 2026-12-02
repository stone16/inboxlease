import { id } from '../shared/safety';

export type EventType = 'thread.ready' | 'approval.requested' | 'otp.received';
export type ReadyCause = 'inbound' | 'released' | 'rejected' | 'voided' | 'send_failed' | 'lease_expired';

export function fanout(
  db: D1Database, tenantId: string, domainId: string, type: EventType,
  fieldsSql: string, sourceSql: string, bindings: (string | number | null)[],
) {
  const eventId = id('evt');
  return db.prepare(`INSERT INTO deliveries (id,tenant_id,webhook_id,payload,status,next_attempt_at,created_at)
    SELECT ?1 || ':' || w.id, d.tenant_id,w.id,
      json_patch(json_object('id',?1,'type',?2,'domain',d.name,'occurred_at',strftime('%Y-%m-%dT%H:%M:%SZ','now')), ${fieldsSql}),
      'pending',unixepoch(),unixepoch()
    FROM domains d JOIN webhooks w ON w.tenant_id=d.tenant_id
    ${sourceSql}
    AND d.tenant_id=?3 AND d.id=?4 AND w.active=1 AND EXISTS (SELECT 1 FROM json_each(w.events) WHERE value=?2)
    AND EXISTS (SELECT 1 FROM json_each(w.domains) WHERE value IN ('*',d.id))`)
    .bind(eventId, type, tenantId, domainId, ...bindings);
}

export function ready(db: D1Database, tenantId: string, domainId: string, threadId: string,
  cause: ReadyCause, credential: 'audit_log' | 'messages' | 'outbound', credentialId: string) {
  return fanout(db, tenantId, domainId, 'thread.ready',
    `json_object('thread_id',t.id,'our_addr',t.our_addr,'state',t.state,'version',t.version,'cause',?6,
      'last_actor',t.last_actor,'flags',json(COALESCE((SELECT json_extract(m.entities,'$.flags') FROM messages m
        WHERE m.tenant_id=t.tenant_id AND m.thread_id=t.id ORDER BY m.received_at DESC,m.rowid DESC LIMIT 1),'[]')),'tags',json(t.tags),
      'tainted',json(CASE t.tainted WHEN 1 THEN 'true' ELSE 'false' END),
      'due_at',strftime('%Y-%m-%dT%H:%M:%SZ',t.due_at,'unixepoch'))`,
    `JOIN threads t ON t.tenant_id=d.tenant_id AND t.domain_id=d.id
     WHERE t.id=?5 AND t.state='triaged'
     AND EXISTS (SELECT 1 FROM ${credential} WHERE tenant_id=?3 AND id=?7)`,
    [threadId, cause, credentialId]);
}
