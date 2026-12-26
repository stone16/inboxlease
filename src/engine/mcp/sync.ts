import { z } from 'zod';
import { appendExternal } from '../../core/state';
import { subjectKey } from '../../core/policy';
import { cleanSubject, cleanText, detectOtp, id, mailbox, OUTBOUND_BODY_BYTES, sha256, truncate } from '../../shared/safety';
import { domainIds, ToolError, type Principal } from '../../shared/tenancy';
import { mappedThread, matchThread } from '../inbound/thread';

const ref=z.string().regex(/^[^\s\x00-\x1f]{1,254}$/);
const rfc=z.string().regex(/^<[^<>\s\x00-\x1f]{1,254}>$/);
const at=z.number().int().positive().max(253402300799);
const fields={
  domain:ref,thread_id:ref.optional(),external_thread_id:ref.optional(),external_ref:ref,
  rfc_message_id:rfc.optional(),in_reply_to:rfc.optional(),references:z.array(rfc).max(128).optional(),
  subject:z.string().max(1000),body_text:z.string().max(65536),
};
const sent=z.strictObject({...fields,our_addr:ref,counterparty:ref,sent_at:at,
  transport:z.enum(['external_gmail','external_cf_api','external_outreach']),
  actor:z.string().max(270).regex(/^(owner:gmail:[^\s:]+@[^\s:]+|script:outreach:[a-zA-Z0-9._-]+)$/),
});
const received=z.strictObject({...fields,received_at:at,our_addr:ref.optional(),counterparty:ref.optional()});
const result={thread_id:ref,deduplicated:z.boolean(),conflict:z.string().nullable().optional()};
export const syncSchemas={
  record_external_outbound:{name:'record_external_outbound',inputSchema:sent,outputSchema:z.object({...result,outbound_id:ref})},
  record_external_inbound:{name:'record_external_inbound',inputSchema:received,outputSchema:z.object({...result,message_id:ref})},
  reconcile_thread_state:{name:'reconcile_thread_state',inputSchema:z.strictObject({
    thread_id:ref,expected_version:z.number().int().nonnegative(),outcome:z.enum(['resolved','ignored']),
    reason:z.string().trim().min(1).max(500),
  }),outputSchema:z.object({state:z.enum(['resolved','ignored']),version:z.number()})},
};

type Input=z.infer<typeof sent>|z.infer<typeof received>;

export async function recordExternal(db:D1Database,p:Principal,input:Input) {
  if (!p.scopes.some(scope=>scope.startsWith('sync:'))) throw new ToolError('SCOPE_DENIED');
  const tenant=p.tenantId, name=input.domain.toLowerCase();
  const domain=await db.prepare(`SELECT id FROM domains WHERE tenant_id=? AND name=? AND status='active'
    AND EXISTS(SELECT 1 FROM json_each(?) WHERE value IN ('*',domains.id))`)
    .bind(tenant,name,domainIds(p,'sync')).first<string>('id');
  if (!domain) throw new ToolError('NOT_FOUND');
  const out='sent_at' in input ? input : null;
  const external=input.external_ref, rfc=input.rfc_message_id??null;
  const raw=input.external_thread_id;
  const provider=out && out.transport!=='external_gmail' ? 'outreach' : 'gmail';
  const mapping=raw ? {provider,externalId:raw.startsWith(provider+':')?raw.slice(provider.length+1):raw} : undefined;
  if (mapping && !mapping.externalId) throw new ToolError('INVALID_ARGUMENT');
  const mapped=mapping && await mappedThread(db,tenant,domain,mapping);
  if (mapped && input.thread_id && mapped!==input.thread_id) throw new ToolError('THREAD_MISMATCH');
  const anchor=input.thread_id??mapped;
  if (!out && !anchor) throw new ToolError('NOT_FOUND');
  const row=anchor && await db.prepare(`SELECT our_addr,counterparty,tags FROM threads
    WHERE tenant_id=? AND domain_id=? AND id=? AND channel='email'`)
    .bind(tenant,domain,anchor).first<{our_addr:string;counterparty:string;tags:string}>();
  if (anchor && !row) throw new ToolError('NOT_FOUND');
  const our=mailbox(input.our_addr??(row && row.our_addr)??'');
  const other=mailbox(input.counterparty??(row && row.counterparty)??'');
  if (!our?.endsWith('@'+name) || !other || (row && (our!==row.our_addr || other!==row.counterparty)))
    throw new ToolError('INVALID_ADDRESS');
  const subject=cleanSubject(input.subject), text=cleanText(input.body_text);
  if ((row && JSON.parse(row.tags).includes('otp')) || detectOtp(subject.value+'\n'+text.value,Infinity))
    throw new ToolError('SENSITIVE_CONTENT');
  const body=truncate(text.value,OUTBOUND_BODY_BYTES);
  const time='sent_at' in input ? input.sent_at : input.received_at;
  const digest=(key:string|null)=>sha256(JSON.stringify([out?.transport,out?.actor,our,other,input.subject,input.body_text,time,rfc,
    input.in_reply_to,input.references,key]));
  const hash=await digest(out?null:external);
  async function previous() {
    const query=out ? db.prepare(`SELECT id,thread_id,request_sha256 AS hash,external_ref,transport='worker_email' AS native
      FROM outbound WHERE tenant_id=?1 AND domain_id=?2 AND (external_ref=?3 OR provider_message_id IN (?4,trim(?4,'<>'))) LIMIT 2`)
      : db.prepare(`SELECT id,thread_id,raw_sha256 AS hash,external_ref,source='cf_inbound' AS native
        FROM messages WHERE tenant_id=?1 AND domain_id=?2 AND (external_ref=?3 OR rfc_message_id=?4) LIMIT 2`);
    const {results}=await query.bind(tenant,domain,external,rfc)
      .all<{id:string;thread_id:string;hash:string;external_ref:string|null;native:number}>();
    const found=results[0];
    if (!found) return null;
    if (results.length>1 || (anchor && anchor!==found.thread_id) ||
      (!found.native && found.hash!==(out || found.external_ref===external ? hash : await digest(found.external_ref))))
      throw new ToolError('IDEMPOTENCY_MISMATCH');
    return {thread_id:found.thread_id,...(out?{outbound_id:found.id}:{message_id:found.id}),deduplicated:true};
  }
  const prior=await previous();
  if (prior) return prior;
  const refs=input.references??[];
  const thread=anchor??await matchThread(db,tenant,domain,our,other,subjectKey(subject.value),
    input.in_reply_to?[...refs,input.in_reply_to]:refs);
  try {
    const saved=await appendExternal(db,{tenant,domain,thread:thread??id('thr'),fresh:!thread,our,other,
      subject:subject.value,body,truncated:body!==text.value,tainted:subject.suspicious||text.suspicious,
      rfc,irt:input.in_reply_to??null,refs:refs.join(' '),external,hash,mapping:mapped?undefined:mapping,
      actor:out?.actor??'system',agent:p.agent,at:time,transport:out?.transport});
    if (saved) return saved;
  } catch (error) {
    if (!String(error).includes('UNIQUE constraint failed')) throw error;
  }
  const replay=await previous();
  if (replay) return replay;
  // A tenant-wide key may belong to another domain. Never expose its owner or loop on retries.
  throw new ToolError('SYNC_CONFLICT');
}
