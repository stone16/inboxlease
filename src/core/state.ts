import { byteLength, cleanHeader, cleanSubject, cleanText, detectOtp, id, mailbox, OUTBOUND_BODY_BYTES, sha256 } from '../shared/safety';
import { ToolError, type Principal } from '../shared/tenancy';
import { validateName } from './profile';
import { findThread, threadGuard, threadKey } from './lease';
import { fanout, ready } from './outbox';
import { holdReasons, replySubject, subjectKey } from './policy';
import { outboundCount, tenantLimits } from './quota';

export const creatorActor = `CASE WHEN instr(created_by,':')=0 THEN 'agent:'||created_by ELSE created_by END`;
export const inflightStatus = `status IN ('held','queued','sending','unknown')`;

export async function claim(db: D1Database, p: Principal, thread: string, seconds: number, fence?: number) {
  const limits = await tenantLimits(db,p.tenantId);
  const result = await db.prepare(`UPDATE threads AS t SET state='claimed',lease_owner=?4,lease_until=unixepoch()+?5,
    fence=fence+CASE WHEN ?6 IS NULL THEN 1 ELSE 0 END,
    version=version+CASE WHEN ?6 IS NULL THEN 1 ELSE 0 END,updated_at=unixepoch(),last_actor='agent:'||?4
    WHERE ${threadGuard()} AND (
      (?6 IS NOT NULL AND t.state='claimed' AND t.lease_owner=?4 AND t.fence=?6 AND t.lease_until>=unixepoch())
      OR (?6 IS NULL AND (t.state IN ('triaged','waiting_reply') OR (t.state='claimed' AND t.lease_until<unixepoch()))
        AND NOT EXISTS(SELECT 1 FROM outbound WHERE tenant_id=?2 AND thread_id=?1 AND status IN ('held','unknown'))
        AND (?7 IS NULL OR (SELECT count(*) FROM threads WHERE tenant_id=?2 AND state='claimed'
          AND lease_until>=unixepoch())<?7)))
    RETURNING fence,lease_until,version`).bind(...threadKey(p,thread),p.agent,seconds,fence ?? null,limits.leases).first();
  if (result) return result;
  const row = await findThread(db,p,thread);
  if (!row) throw new ToolError('NOT_FOUND');
  if (fence !== undefined) throw new ToolError('LEASE_LOST');
  if (row.state === 'claimed' && (row.lease_until ?? 0) >= row.now) {
    throw new ToolError('LEASE_CONFLICT',{owner:row.lease_owner,lease_until:row.lease_until},true);
  }
  const pending=await db.prepare(`SELECT id AS outbound_id,status FROM outbound
    WHERE tenant_id=? AND thread_id=? AND status IN ('held','unknown')`).bind(p.tenantId,thread).first();
  if (pending) throw new ToolError('OUTBOUND_IN_FLIGHT',pending);
  if (!['triaged','waiting_reply','claimed'].includes(row.state)) throw new ToolError('INVALID_STATE',{state:row.state});
  throw new ToolError('QUOTA_EXCEEDED',{metric:'leases'},true);
}

export async function finishLease(db: D1Database, p: Principal, input: {
  thread_id: string; fence: number; outcome?: 'resolved' | 'ignored'; reason?: string;
  tags_add?: string[]; tags_remove?: string[]; priority?: number; note?: string;
}) {
  const row = await findThread(db,p,input.thread_id);
  if (!row) throw new ToolError('NOT_FOUND');
  const credential = id('aud');
  const tags = [...new Set([...JSON.parse(row.tags) as string[],...input.tags_add ?? []])]
    .filter(tag => !input.tags_remove?.includes(tag)).slice(0,20);
  const actor = 'agent:'+p.agent;
  const results = await db.batch([
    db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,detail)
      SELECT ?4,t.tenant_id,unixepoch(),?5,?6,t.domain_id,t.id,?7 FROM threads t
      WHERE ${threadGuard()} AND t.state='claimed' AND t.lease_owner=?8
      AND t.fence=?9 AND t.lease_until>=unixepoch() AND t.version=?10`)
      .bind(...threadKey(p,row.id),credential,actor,input.outcome ? 'thread.resolve' : 'thread.release',
        JSON.stringify({note:input.reason ?? input.note}),p.agent,input.fence,row.version),
    db.prepare(`UPDATE threads SET state=COALESCE(?1,CASE WHEN last_outbound_at>=COALESCE(last_inbound_at,0)
      THEN 'waiting_reply' ELSE 'triaged' END),lease_owner=NULL,lease_until=NULL,version=version+1,
      tags=?2,priority=?3,last_actor=?4,updated_at=unixepoch()
      WHERE tenant_id=?5 AND id=?6 AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?5 AND id=?7)
      RETURNING state,version`).bind(input.outcome ?? null,JSON.stringify(tags),input.priority ?? row.priority,actor,p.tenantId,row.id,credential),
    ready(db,p.tenantId,row.domain_id,row.id,'released','audit_log',credential),
  ]);
  if (!results[0].meta.changes) throw new ToolError('LEASE_LOST',{state:row.state});
  return results[1].results[0];
}

export async function submitReply(db: D1Database, p: Principal, input: {
  thread_id: string; fence: number; based_on_version: number; idempotency_key: string; body_text: string; agent_note?: string;
}, appHost: string) {
  const row = await findThread(db,p,input.thread_id);
  if (!row) throw new ToolError('NOT_FOUND');
  if (byteLength(input.body_text)>OUTBOUND_BODY_BYTES) throw new ToolError('BODY_TOO_LARGE');
  const hash = await sha256(JSON.stringify([input.thread_id,input.fence,input.based_on_version,input.body_text,
    ...(input.agent_note===undefined ? [] : [input.agent_note])]));
  const previous = async () => {
    const existing = await db.prepare(`SELECT id,thread_id,domain_id,request_sha256,policy_reasons FROM outbound
      WHERE tenant_id=?1 AND created_by IN (?2,'agent:'||?2) AND idempotency_key=?3`).bind(p.tenantId,p.agent,input.idempotency_key)
      .first<{id:string;thread_id:string;domain_id:string;request_sha256:string;policy_reasons:string}>();
    if (!existing) return null;
    if (existing.thread_id!==row.id || existing.domain_id!==row.domain_id || existing.request_sha256!==hash) throw new ToolError('IDEMPOTENCY_MISMATCH');
    return {outbound_id:existing.id,status:'held',reasons:JSON.parse(existing.policy_reasons),thread_state:'needs_approval'};
  };
  const replay = await previous();
  if (replay) return replay;
  const limits = await tenantLimits(db,p.tenantId);
  const subject = replySubject(row.subject);
  const [last, contact, profile] = await db.batch([
    db.prepare(`SELECT rfc_message_id,references_hdr,entities FROM messages WHERE tenant_id=? AND thread_id=?
      ORDER BY received_at DESC,id DESC LIMIT 1`).bind(p.tenantId,row.id),
    db.prepare(`SELECT 1 FROM outbound WHERE tenant_id=? AND domain_id=? AND to_addr=? AND status='sent' LIMIT 1`)
      .bind(p.tenantId,row.domain_id,row.counterparty),
    db.prepare(`SELECT COALESCE(m.display_name,d.display_name) AS name,COALESCE(m.footer_text,d.footer_text) AS footer
      FROM domains d LEFT JOIN mailbox_profiles m ON m.tenant_id=d.tenant_id AND m.domain_id=d.id AND m.addr=?3
      WHERE d.tenant_id=?1 AND d.id=?2`).bind(p.tenantId,row.domain_id,row.our_addr),
  ]);
  const {name,footer}=profile.results[0] as {name:string|null;footer:string|null};
  validateName(name);
  const body=footer ? input.body_text+'\n\n'+footer : input.body_text;
  if (byteLength(body)>OUTBOUND_BODY_BYTES) throw new ToolError('BODY_TOO_LARGE');
  const message = last.results[0] as {rfc_message_id: string | null; references_hdr: string | null; entities: string} | undefined;
  const reasons = holdReasons(subject,body,!contact.results.length,!!row.tainted,
    !!message && JSON.parse(message.entities).flags?.includes('automated_sender'));
  const referenceIds = ((message?.references_hdr ?? '')+' '+(message?.rfc_message_id ?? '')).match(/<[^<>\s]+>/g) ?? [];
  const references = referenceIds.length>11 ? [referenceIds[0],...referenceIds.slice(-10)] : referenceIds;
  const out = id('out');
  const guard = `EXISTS (SELECT 1 FROM outbound WHERE tenant_id=?1 AND id=?2)`;
  try {
    const [receipt] = await db.batch([
      db.prepare(`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
        from_name,agent_note,from_addr,to_addr,subject,body_text,in_reply_to,references_hdr,based_on_version,policy_reasons,created_at,updated_at)
        SELECT ?4,t.tenant_id,t.domain_id,t.id,'agent:'||?5,?6,?7,'held',?20,?21,t.our_addr,t.counterparty,?8,?9,?10,?11,t.version,?12,unixepoch(),unixepoch()
        FROM threads t WHERE ${threadGuard()} AND t.state='claimed' AND t.lease_owner=?5
        AND t.fence=?13 AND t.lease_until>=unixepoch() AND t.version=?14
        AND (?15 IS NULL OR ${outboundCount('?2','?16')}<?15)
        AND (?17 IS NULL OR ${outboundCount('?2','?18')}<?17)
        AND (SELECT count(*) FROM outbound WHERE tenant_id=?2 AND transport='worker_email' AND created_by IN (?5,'agent:'||?5) AND created_at>unixepoch()-3600)<?19`)
        .bind(...threadKey(p,row.id),out,p.agent,input.idempotency_key,hash,subject,body,
          cleanHeader(message?.rfc_message_id ?? '') || null,references.join(' ') || null,JSON.stringify(reasons),
          input.fence,input.based_on_version,limits.outboundMonth,limits.month,limits.outboundDay,limits.day,p.sendsPerHour,name,input.agent_note ?? null),
      db.prepare(`UPDATE threads SET state='needs_approval',lease_owner=NULL,lease_until=NULL,version=version+1,
        updated_at=unixepoch(),last_actor='agent:'||?4 WHERE tenant_id=?1 AND id=?3 AND ${guard}`).bind(p.tenantId,out,row.id,p.agent),
      fanout(db,p.tenantId,row.domain_id,'approval.requested',
        `json_object('thread_id',o.thread_id,'outbound_id',o.id,'reasons',json(o.policy_reasons),'console_url','https://'||?6||'/t/'||tn.slug||'/console/queue?open='||o.id)`,
        `JOIN outbound o ON o.tenant_id=d.tenant_id AND o.domain_id=d.id JOIN tenants tn ON tn.id=d.tenant_id WHERE o.id=?5`,[out,appHost]),
      db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,target_id)
        SELECT ?3,?1,unixepoch(),'agent:'||?4,'outbound.submit',?5,?6,?2 WHERE ${guard}`)
        .bind(p.tenantId,out,id('aud'),p.agent,row.domain_id,row.id),
    ]);
    if (receipt.meta.changes) return {outbound_id:out,status:'held',reasons,thread_state:'needs_approval'};
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('UNIQUE constraint failed')) throw error;
  }
  const concurrentReplay = await previous();
  if (concurrentReplay) return concurrentReplay;
  const inflight = await db.prepare(`SELECT id AS outbound_id,status FROM outbound WHERE tenant_id=? AND thread_id=?
    AND ${inflightStatus}`).bind(p.tenantId,row.id).first();
  if (inflight) throw new ToolError('OUTBOUND_IN_FLIGHT',inflight);
  const current = await findThread(db,p,row.id);
  if (!current) throw new ToolError('NOT_FOUND');
  if (current.state!=='claimed' || current.lease_owner!==p.agent || current.fence!==input.fence ||
      (current.lease_until ?? 0)<current.now) throw new ToolError('LEASE_LOST');
  if (current.version!==input.based_on_version) throw new ToolError('STALE_CONTEXT');
  const counts = await db.prepare(`SELECT
    ${outboundCount('?1','?2')} AS month_count,
    ${outboundCount('?1','?3')} AS day_count,
    (SELECT count(*) FROM outbound WHERE tenant_id=?1 AND transport='worker_email' AND created_by IN (?4,'agent:'||?4) AND created_at>unixepoch()-3600) AS agent_count`)
    .bind(p.tenantId,limits.month,limits.day,p.agent).first<{month_count:number;day_count:number;agent_count:number}>();
  if (counts && limits.outboundMonth!==null && counts.month_count>=limits.outboundMonth) throw new ToolError('QUOTA_EXCEEDED',{metric:'outbound_month'});
  if (counts && limits.outboundDay!==null && counts.day_count>=limits.outboundDay) throw new ToolError('QUOTA_EXCEEDED',{metric:'outbound_day'});
  if (counts && counts.agent_count>=p.sendsPerHour) throw new ToolError('RATE_LIMITED',{},true);
  throw new ToolError('INVALID_STATE');
}
type Human = {tenantId:string;userId:string};
type HumanSend = {idempotency_key:string;body_text:string;acknowledged:boolean};
export type Category = 'primary' | 'updates';

async function previousHumanSend(db:D1Database,tenant:string,actor:string,key:string,hash:string) {
  const receipt=await db.prepare(`SELECT thread_id,id AS outbound_id,request_sha256 FROM outbound
    WHERE tenant_id=? AND created_by=? AND idempotency_key=?`).bind(tenant,actor,key)
    .first<{thread_id:string;outbound_id:string;request_sha256:string}>();
  if (!receipt) return null;
  if (receipt.request_sha256!==hash) throw new ToolError('IDEMPOTENCY_MISMATCH');
  return {thread_id:receipt.thread_id,outbound_id:receipt.outbound_id};
}

function validateHumanBody(input:HumanSend) {
  if (!input.body_text.trim() || byteLength(input.body_text)>OUTBOUND_BODY_BYTES) throw new ToolError('INVALID_BODY');
}

function confirmWarnings(input:HumanSend,reasons:string[]) {
  if (!input.acknowledged && reasons.length) throw new ToolError('CONFIRMATION_REQUIRED',{reasons});
}

function humanSendAudit(db:D1Database,tenant:string,out:string,action:string) {
  return db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,target_id)
    SELECT ?,tenant_id,unixepoch(),created_by,?,domain_id,thread_id,id FROM outbound WHERE tenant_id=? AND id=?`)
    .bind(id('aud'),action,tenant,out);
}

export async function humanCompose(db:D1Database,human:Human,input:HumanSend & {
  from_local:string;from_domain:string;to:string;subject:string;
},loginFrom:string) {
  validateHumanBody(input);
  const tenant=human.tenantId;
  const actor='human:'+human.userId;
  const from=mailbox(input.from_local+'@'+input.from_domain);
  const to=mailbox(input.to);
  if (!from || !to || from===to || from===loginFrom?.toLowerCase()) throw new ToolError('INVALID_ADDRESS');
  const subject=cleanSubject(input.subject).value.trim();
  if (!subject || Array.from(cleanText(cleanHeader(input.subject)).value).length>300) throw new ToolError('INVALID_SUBJECT');
  const domain=from.split('@')[1];
  const hash=await sha256(JSON.stringify([from,to,subject,input.body_text]));
  const previous=()=>previousHumanSend(db,tenant,actor,input.idempotency_key,hash);
  const replay=await previous();
  if (replay) return replay;
  const reasons=detectOtp(subject+'\n'+input.body_text,Infinity) ? ['CODE_LIKE'] : [];
  confirmWarnings(input,reasons);
  const active=()=>db.prepare("SELECT id FROM domains WHERE tenant_id=? AND name=? AND status='active'").bind(tenant,domain).first();
  if (!await active()) throw new ToolError('NOT_FOUND');
  const limits=await tenantLimits(db,tenant);
  const thread=id('thr');
  const out=id('out');
  const [receipt]=await db.batch([
    db.prepare(`INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,subject,subject_key,state,created_at,updated_at,last_actor)
      SELECT ?1,d.tenant_id,d.id,?2,?3,?4,?5,'waiting_reply',unixepoch(),unixepoch(),?8 FROM domains d
      WHERE d.tenant_id=?6 AND d.name=?7 AND d.status='active'
      AND NOT EXISTS (SELECT 1 FROM outbound WHERE tenant_id=?6 AND created_by=?8 AND idempotency_key=?9)
      AND (?10 IS NULL OR ${outboundCount('?6','?11')}<?10)
      AND (?12 IS NULL OR ${outboundCount('?6','?13')}<?12)`)
      .bind(thread,from,to,subject,subjectKey(subject),tenant,domain,actor,input.idempotency_key,
        limits.outboundMonth,limits.month,limits.outboundDay,limits.day),
    db.prepare(`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
      from_addr,to_addr,subject,body_text,based_on_version,policy_reasons,decided_by,decided_at,next_attempt_at,created_at,updated_at,approved_inbound_id)
      SELECT ?1,t.tenant_id,t.domain_id,t.id,?2,?3,?4,'queued',t.our_addr,t.counterparty,t.subject,?5,t.version,?6,
      ?2,unixepoch(),unixepoch(),unixepoch(),unixepoch(),'' FROM threads t WHERE t.tenant_id=?7 AND t.id=?8`)
      .bind(out,actor,input.idempotency_key,hash,input.body_text,JSON.stringify(reasons),tenant,thread),
    humanSendAudit(db,tenant,out,'outbound.human_compose'),
  ]);
  if (receipt.meta.changes) return {thread_id:thread,outbound_id:out};
  const concurrentReplay=await previous();
  if (concurrentReplay) return concurrentReplay;
  if (!await active()) throw new ToolError('NOT_FOUND');
  throw new ToolError('QUOTA_EXCEEDED');
}

export async function humanReply(db:D1Database,human:Human,input:HumanSend & {
  thread_id:string;version:number;
},loginFrom:string) {
  validateHumanBody(input);
  const tenant=human.tenantId;
  const actor='human:'+human.userId;
  const thread=input.thread_id;
  const hash=await sha256(JSON.stringify([thread,input.version,input.body_text]));
  const previous=()=>previousHumanSend(db,tenant,actor,input.idempotency_key,hash);
  const replay=await previous();
  if (replay) return replay;
  const current=()=>db.prepare(`SELECT t.version,t.state,t.lease_until,t.subject,t.tainted,t.our_addr,t.counterparty,
    d.status AS domain_status,unixepoch() AS now FROM threads t JOIN domains d ON d.tenant_id=t.tenant_id AND d.id=t.domain_id
    WHERE t.tenant_id=? AND t.id=? AND t.channel='email'`).bind(tenant,thread)
    .first<{version:number;state:string;lease_until:number|null;subject:string;tainted:number;our_addr:string;
      counterparty:string;domain_status:string;now:number}>();
  const eligible=async ()=>{
    const row=await current();
    if (!row || row.domain_status!=='active') throw new ToolError('NOT_FOUND');
    if (!mailbox(row.our_addr) || !mailbox(row.counterparty) || row.our_addr===loginFrom?.toLowerCase() || row.our_addr===row.counterparty) throw new ToolError('INVALID_ADDRESS');
    const inflight=await db.prepare(`SELECT id AS outbound_id,status FROM outbound WHERE tenant_id=? AND thread_id=?
      AND ${inflightStatus}`).bind(tenant,thread).first();
    if (inflight) throw new ToolError('OUTBOUND_IN_FLIGHT',inflight);
    if (row.version!==input.version) throw new ToolError('STALE_CONTEXT');
    if (row.state==='claimed' && (row.lease_until ?? row.now)>=row.now) throw new ToolError('LEASE_CONFLICT');
    if (row.state==='needs_approval') throw new ToolError('OUTBOUND_IN_FLIGHT');
    return row;
  };
  const row=await eligible().catch(async error=>{
    const concurrentReplay=await previous();
    if (concurrentReplay) return concurrentReplay;
    throw error;
  });
  if ('outbound_id' in row) return row;
  const [inbound,sent]=await db.batch([
    db.prepare(`SELECT rfc_message_id,references_hdr,entities FROM messages WHERE tenant_id=? AND thread_id=?
      ORDER BY received_at DESC,id DESC LIMIT 1`).bind(tenant,thread),
    db.prepare(`SELECT provider_message_id FROM outbound WHERE tenant_id=? AND thread_id=? AND status='sent'
      ORDER BY COALESCE(sent_at,updated_at) DESC,id DESC LIMIT 1`).bind(tenant,thread),
  ]);
  const message=inbound.results[0] as {rfc_message_id:string|null;references_hdr:string|null;entities:string}|undefined;
  const fallback=(sent.results[0] as {provider_message_id?:string}|undefined)?.provider_message_id;
  const replyId=message ? cleanHeader(message.rfc_message_id ?? '') :
    typeof fallback==='string' && /^<[^<>\s]+>$/.test(fallback) ? fallback : '';
  const ids=((message?.references_hdr ?? '')+' '+replyId).match(/<[^<>\s]+>/g) ?? [];
  const references=ids.length>11 ? [ids[0],...ids.slice(-10)] : ids;
  const subject=replySubject(row.subject);
  const reasons=holdReasons(subject,input.body_text,false,!!row.tainted,
    !!message && JSON.parse(message.entities).flags?.includes('automated_sender')).filter(reason=>reason!=='AUTO_SEND_OFF');
  confirmWarnings(input,reasons);
  const out=id('out');
  const limits=await tenantLimits(db,tenant);
  const [receipt]=await db.batch([
    db.prepare(`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
      from_addr,to_addr,subject,body_text,in_reply_to,references_hdr,based_on_version,policy_reasons,
      decided_by,decided_at,next_attempt_at,created_at,updated_at,approved_inbound_id)
      SELECT ?1,t.tenant_id,t.domain_id,t.id,?2,?3,?4,'queued',t.our_addr,t.counterparty,?5,?6,?7,?8,t.version,?9,
      ?2,unixepoch(),unixepoch(),unixepoch(),unixepoch(),COALESCE((SELECT id FROM messages
        WHERE tenant_id=?10 AND thread_id=?11 ORDER BY rowid DESC LIMIT 1),'')
      FROM threads t JOIN domains d ON t.tenant_id=d.tenant_id AND t.domain_id=d.id
      WHERE t.tenant_id=?10 AND t.id=?11 AND t.version=?12 AND d.status='active'
      AND (t.state IN ('triaged','waiting_reply','resolved','ignored') OR (t.state='claimed' AND t.lease_until<unixepoch()))
      AND NOT EXISTS (SELECT 1 FROM outbound WHERE tenant_id=?10 AND
        ((thread_id=?11 AND ${inflightStatus}) OR (created_by=?2 AND idempotency_key=?3)))
      AND (?13 IS NULL OR ${outboundCount('?10','?14')}<?13)
      AND (?15 IS NULL OR ${outboundCount('?10','?16')}<?15)`)
      .bind(out,actor,input.idempotency_key,hash,subject,input.body_text,replyId || null,references.join(' ') || null,
        JSON.stringify(reasons),tenant,thread,input.version,limits.outboundMonth,limits.month,limits.outboundDay,limits.day),
    db.prepare(`UPDATE threads SET state='waiting_reply',version=version+1,updated_at=unixepoch(),last_actor=?1,
      fence=fence+CASE WHEN state='claimed' THEN 1 ELSE 0 END,lease_owner=NULL,lease_until=NULL
      WHERE tenant_id=?2 AND id=?3 AND EXISTS (SELECT 1 FROM outbound WHERE tenant_id=?2 AND id=?4)`)
      .bind(actor,tenant,thread,out),
    humanSendAudit(db,tenant,out,'outbound.human_reply'),
  ]);
  if (receipt.meta.changes) return {thread_id:thread,outbound_id:out};
  const concurrentReplay=await previous();
  if (concurrentReplay) return concurrentReplay;
  await eligible();
  throw new ToolError('QUOTA_EXCEEDED');
}

export async function labelThread(db:D1Database,human:Human,input:{
  id:string;version:number;category?:Category;tags_add?:string[];tags_remove?:string[];requireAllTags?:boolean;
}) {
  const tenant=human.tenantId;
  const row=await db.prepare('SELECT tags FROM threads WHERE tenant_id=? AND id=?').bind(tenant,input.id).first<string>('tags');
  if (row===null) throw new ToolError('NOT_FOUND');
  const tags=[...new Set([...JSON.parse(row) as string[],...input.tags_add ?? []])]
    .filter(tag=>!input.tags_remove?.includes(tag));
  if (input.requireAllTags && tags.length>20) throw new ToolError('TAG_LIMIT');
  const saved=JSON.stringify(tags.slice(0,20));
  const audit=id('aud');
  const [receipt]=await db.batch([
    db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,detail)
      SELECT ?1,tenant_id,unixepoch(),?2,'thread.label',domain_id,id,json_object('category',COALESCE(?3,category),'tags',json(?4))
      FROM threads WHERE tenant_id=?5 AND id=?6 AND version=?7`)
      .bind(audit,'human:'+human.userId,input.category ?? null,saved,tenant,input.id,input.version),
    db.prepare(`UPDATE threads SET category=COALESCE(?1,category),tags=?2,version=version+1
      WHERE tenant_id=?3 AND id=?4 AND EXISTS (SELECT 1 FROM audit_log WHERE tenant_id=?3 AND id=?5)`)
      .bind(input.category ?? null,saved,tenant,input.id,audit),
  ]);
  if (!receipt.meta.changes) throw new ToolError('STALE_CONTEXT');
}

function holdForInbound(db:D1Database,tenant:string,thread:string,message:string) {
  return db.prepare(`UPDATE outbound SET status='held',version=version+1,updated_at=unixepoch(),
      policy_reasons=CASE WHEN EXISTS(SELECT 1 FROM json_each(policy_reasons) WHERE value='NEW_INBOUND')
        THEN policy_reasons ELSE json_insert(policy_reasons,'$[#]','NEW_INBOUND') END
      WHERE tenant_id=?1 AND thread_id=?2 AND status IN ('queued','held')
      AND EXISTS(SELECT 1 FROM messages WHERE tenant_id=?1 AND id=?3
        AND (source='cf_inbound' OR received_at>=outbound.created_at))`).bind(tenant,thread,message);
}

export async function recordInbound(db: D1Database, m: {
  tenant:string; domain:string; msgId:string; key:string; hash:string; size:number; thread:string; fresh:boolean;
  subject:string; subjectKey:string; to:string; counterparty:string; sla:number|null; noise:boolean; tainted:boolean;
  parseStatus:string; body:string|null; truncated:boolean; from:string; fromName:string|null; reply:string|null;
  recipients:string; cc:string; rfcId:string|null; irt:string|null; refs:string; entities:string;
  otp:{kind:'code'|'link';value:string}|null;
}) {
  const statements = [];
  if (m.fresh) statements.push(db.prepare(`INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,subject,subject_key,state,
    tags,due_at,created_at,updated_at,category) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,unixepoch()+?10*60,unixepoch(),unixepoch(),?12
    WHERE NOT EXISTS (SELECT 1 FROM messages WHERE tenant_id=?2 AND domain_id=?3 AND raw_sha256=?11)`)
    .bind(m.thread,m.tenant,m.domain,m.to,m.counterparty,m.subject,m.subjectKey,m.noise ? 'ignored' : 'triaged',
      m.otp ? '["otp"]' : '[]',m.sla,m.hash,m.noise ? 'updates' : 'primary'));
  statements.push(
    db.prepare(`INSERT INTO messages(id,tenant_id,domain_id,thread_id,rfc_message_id,in_reply_to,references_hdr,from_addr,from_name,reply_to,
      to_addrs,cc_addrs,subject,received_at,raw_key,raw_sha256,size_bytes,body_text,body_truncated,entities,parse_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,unixepoch(),?,?,?,?,?,?,?) ON CONFLICT(domain_id,raw_sha256) DO NOTHING`)
      .bind(m.msgId,m.tenant,m.domain,m.thread,m.rfcId,m.irt,m.refs,m.from,m.fromName,m.reply,m.recipients,m.cc,m.subject,m.key,m.hash,m.size,m.body,+m.truncated,m.entities,m.parseStatus),
    holdForInbound(db,m.tenant,m.thread,m.msgId),
    db.prepare(`UPDATE threads SET version=version+1,last_inbound_at=unixepoch(),updated_at=unixepoch(),tainted=max(tainted,?4),
      last_actor='system',state=CASE WHEN state IN ('claimed','needs_approval') THEN state
      WHEN EXISTS(SELECT 1 FROM outbound WHERE tenant_id=?1 AND thread_id=?2 AND status IN ('held','unknown')) THEN 'needs_approval'
      WHEN state='ignored' AND ?5=1 THEN 'ignored' ELSE 'triaged' END
      WHERE tenant_id=?1 AND id=?2 AND EXISTS(SELECT 1 FROM messages WHERE tenant_id=?1 AND id=?3)`)
      .bind(m.tenant,m.thread,m.msgId,+m.tainted,+m.noise),
    db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,target_id)
      SELECT ?,tenant_id,unixepoch(),'system','inbound.received',domain_id,thread_id,id FROM messages WHERE tenant_id=? AND id=?`)
      .bind(id('aud'),m.tenant,m.msgId),
  );
  if (m.otp) {
    const otpId = id('otp');
    statements.push(
      db.prepare(`INSERT INTO otp_codes(id,tenant_id,domain_id,message_id,to_addr,sender_domain,kind,secret,r2_key,received_at,expires_at)
        SELECT ?,tenant_id,domain_id,id,?,?,?,?,raw_key,received_at,received_at+600 FROM messages WHERE tenant_id=? AND id=?`)
        .bind(otpId,m.to,m.from.split('@')[1] ?? '',m.otp.kind,m.otp.value,m.tenant,m.msgId),
      fanout(db,m.tenant,m.domain,'otp.received',
        `json_object('otp_id',o.id,'to_addr',o.to_addr,'sender_domain',o.sender_domain,'kind',o.kind,'expires_at',strftime('%Y-%m-%dT%H:%M:%SZ',o.expires_at,'unixepoch'))`,
        `JOIN otp_codes o ON o.tenant_id=d.tenant_id AND o.domain_id=d.id WHERE o.id=?5`,[otpId]),
    );
  } else statements.push(ready(db,m.tenant,m.domain,m.thread,'inbound','messages',m.msgId));
  const results = await db.batch(statements);
  return results[m.fresh ? 1 : 0].meta.changes===1;
}

export interface SendingRow {
  id:string; tenant_id:string; domain_id:string; thread_id:string; version:number; attempts:number;
  from_name:string|null; from_addr:string; to_addr:string; body_text:string; subject:string; in_reply_to:string|null; references_hdr:string|null;
}

export async function settleSend(db: D1Database,row: SendingRow,status: 'queued'|'sent'|'failed'|'unknown',code: string|null,
  receipt: string|null = null,delay: number|null = null) {
  const audit=id('aud');
  const statements = [
    db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,target_id)
      SELECT ?,tenant_id,unixepoch(),'system',?,domain_id,thread_id,id FROM outbound
      WHERE tenant_id=? AND id=? AND version=? AND status='sending'`)
      .bind(audit,'outbound.'+status,row.tenant_id,row.id,row.version),
    db.prepare(`UPDATE outbound SET status=?1,sent_at=CASE WHEN ?1='sent' THEN unixepoch() ELSE sent_at END,error=?2,provider_message_id=?3,
    next_attempt_at=unixepoch()+?4,updated_at=unixepoch(),version=version+1
    WHERE tenant_id=?5 AND id=?6 AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?5 AND id=?7)`)
    .bind(status,code,receipt,delay,row.tenant_id,row.id,audit)];
  if (status!=='queued') {
    const tag = code==='E_RECIPIENT_SUPPRESSED' ? 'recipient_suppressed'
      : code==='E_RECIPIENT_PLAN_RESTRICTED' ? 'plan_restricted' : 'send_failed';
    statements.push(db.prepare(`UPDATE threads SET
      state=CASE WHEN ?1='unknown' THEN 'needs_approval' WHEN ?1='failed' THEN 'triaged' ELSE state END,
      last_outbound_at=CASE WHEN ?1='sent' THEN unixepoch() ELSE last_outbound_at END,
      last_outbound_actor=CASE WHEN ?1='sent' THEN (SELECT ${creatorActor}
        FROM outbound WHERE tenant_id=threads.tenant_id AND id=?6) ELSE last_outbound_actor END,
      tags=CASE WHEN ?1='failed' AND NOT EXISTS(SELECT 1 FROM json_each(tags) WHERE value=?2)
        THEN json_insert(tags,'$[#]',?2) ELSE tags END,
      lease_owner=CASE WHEN ?1='sent' THEN lease_owner ELSE NULL END,
      lease_until=CASE WHEN ?1='sent' THEN lease_until ELSE NULL END,
      version=version+1,updated_at=unixepoch(),last_actor='system'
      WHERE tenant_id=?3 AND id=?4 AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?3 AND id=?5)`)
      .bind(status,tag,row.tenant_id,row.thread_id,audit,row.id));
    if (status==='failed') statements.push(ready(db,row.tenant_id,row.domain_id,row.thread_id,'send_failed','audit_log',audit));
  }
  await db.batch(statements);
}

export async function recoverLease(db: D1Database, row: {id:string;tenant_id:string;domain_id:string;fence:number}) {
  const audit = id('aud');
  await db.batch([
    db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id)
      SELECT ?1,tenant_id,unixepoch(),'system','lease.expire',domain_id,id FROM threads
      WHERE tenant_id=?2 AND id=?3 AND state='claimed' AND fence=?4 AND lease_until<unixepoch()`)
      .bind(audit,row.tenant_id,row.id,row.fence),
    db.prepare(`UPDATE threads SET state=CASE WHEN last_outbound_at>=COALESCE(last_inbound_at,0) THEN 'waiting_reply' ELSE 'triaged' END,
      lease_owner=NULL,lease_until=NULL,last_actor='system',version=version+1,updated_at=unixepoch()
      WHERE tenant_id=?1 AND id=?2 AND EXISTS (SELECT 1 FROM audit_log WHERE tenant_id=?1 AND id=?3)`)
      .bind(row.tenant_id,row.id,audit),
    ready(db,row.tenant_id,row.domain_id,row.id,'lease_expired','audit_log',audit),
  ]);
}


export async function decideOutbound(db:D1Database, human:{tenantId:string;userId:string}, input:{
  id:string;version:number;decision:'approve'|'reject'|'confirm_sent'|'retry'|'void';
  body?:string;note?:string;confirmedUnsent?:boolean;reviewedInbound?:boolean;
}) {
  if ((input.decision==='reject' || input.decision==='void') && !input.note?.trim()) throw new ToolError('REASON_REQUIRED');
  if (input.decision==='retry' && input.confirmedUnsent!==true) throw new ToolError('CONFIRMATION_REQUIRED');
  if (input.body!==undefined && (input.decision!=='approve' || !input.body.trim() ||
      byteLength(input.body)>OUTBOUND_BODY_BYTES)) throw new ToolError('INVALID_BODY');

  const row=await db.prepare('SELECT thread_id,domain_id,policy_reasons,version FROM outbound WHERE tenant_id=? AND id=?')
    .bind(human.tenantId,input.id).first<{thread_id:string;domain_id:string;policy_reasons:string;version:number}>();
  if (!row) throw new ToolError('NOT_FOUND');
  if (input.decision==='approve' && row.version===input.version && !input.reviewedInbound &&
      (JSON.parse(row.policy_reasons) as string[]).includes('NEW_INBOUND')) throw new ToolError('NEW_INBOUND_REVIEW_REQUIRED');
  const previous=input.decision==='approve' || input.decision==='reject' ? 'held' : 'unknown';
  const next={approve:'queued',reject:'rejected',confirm_sent:'sent',retry:'queued',void:'cancelled'}[input.decision];
  const receipt=id('aud');
  const actor='human:'+human.userId;
  const [result]=await db.batch([
    db.prepare(`INSERT INTO audit_log (id,tenant_id,at,actor,action,domain_id,thread_id,target_id)
      SELECT ?1,o.tenant_id,unixepoch(),?2,?3,o.domain_id,o.thread_id,o.id FROM outbound o
      JOIN threads t ON t.tenant_id=o.tenant_id AND t.domain_id=o.domain_id AND t.id=o.thread_id
      WHERE o.tenant_id=?4 AND o.id=?5 AND o.version=?6 AND o.status=?7
      AND t.state IN ('needs_approval','waiting_reply')
      AND (?8<>'approve' OR ?9=1 OR NOT EXISTS(SELECT 1 FROM json_each(o.policy_reasons) WHERE value='NEW_INBOUND'))`)
      .bind(receipt,actor,'outbound.'+input.decision,human.tenantId,input.id,input.version,previous,input.decision,+!!input.reviewedInbound),
    db.prepare(`UPDATE threads SET state=CASE
      WHEN ?1='queued' THEN 'waiting_reply' WHEN ?1 IN ('rejected','cancelled') THEN 'triaged'
      WHEN EXISTS (SELECT 1 FROM outbound o WHERE o.tenant_id=?2 AND o.id=?6 AND CASE
        WHEN o.approved_inbound_id IS NULL THEN EXISTS (SELECT 1 FROM messages m
          WHERE m.tenant_id=?2 AND m.thread_id=?4 AND m.received_at>=COALESCE(o.decided_at,o.created_at))
        ELSE o.approved_inbound_id IS NOT COALESCE((SELECT id FROM messages
          WHERE tenant_id=?2 AND thread_id=?4 ORDER BY rowid DESC LIMIT 1),'') END)
      THEN 'triaged' ELSE 'waiting_reply' END,
      last_outbound_at=CASE WHEN ?1='sent' THEN unixepoch() ELSE last_outbound_at END,
      last_outbound_actor=CASE WHEN ?1='sent' THEN (SELECT ${creatorActor}
        FROM outbound WHERE tenant_id=threads.tenant_id AND id=?6) ELSE last_outbound_actor END,
      version=version+1,updated_at=unixepoch(),last_actor=?3,lease_owner=NULL,lease_until=NULL
      WHERE tenant_id=?2 AND id=?4 AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?2 AND id=?5)`)
      .bind(next,human.tenantId,actor,row.thread_id,receipt,input.id),
    db.prepare(`UPDATE outbound SET status=?1,sent_at=CASE WHEN ?1='sent' THEN unixepoch() ELSE sent_at END,version=version+1,updated_at=unixepoch(),
      original_body=CASE WHEN ?2 IS NULL THEN original_body ELSE COALESCE(original_body,body_text) END,
      body_text=COALESCE(?2,body_text),decision_note=?3,decided_by=?4,decided_at=unixepoch(),
      approved_inbound_id=CASE WHEN ?8='approve' THEN COALESCE((SELECT id FROM messages
        WHERE tenant_id=?5 AND thread_id=outbound.thread_id ORDER BY rowid DESC LIMIT 1),'') ELSE approved_inbound_id END,
      next_attempt_at=CASE WHEN ?1='queued' THEN unixepoch() END,
      attempts=CASE WHEN ?8='retry' THEN 0 ELSE attempts END
      WHERE tenant_id=?5 AND id=?6 AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?5 AND id=?7)`)
      .bind(next,input.body ?? null,input.note ?? null,actor,human.tenantId,input.id,receipt,input.decision),
    ready(db,human.tenantId,row.domain_id,row.thread_id,input.decision==='void' ? 'voided' :
      input.decision==='reject' ? 'rejected' : 'inbound','audit_log',receipt),
  ]);
  if (!result.meta.changes) throw new ToolError('STALE_CONTEXT');
  return {outbound_id:input.id,status:next};
}


export async function manageThread(db:D1Database,human:{tenantId:string;userId:string},input:{
  id:string;version:number;action:'force_release'|'close';reason:string;
}) {
  if (!input.reason.trim()) throw new ToolError('REASON_REQUIRED');
  const row=await db.prepare(`SELECT domain_id FROM threads WHERE tenant_id=? AND id=?`)
    .bind(human.tenantId,input.id).first<{domain_id:string}>();
  if (!row) throw new ToolError('NOT_FOUND');
  const audit=id('aud');
  const actor='human:'+human.userId;
  const tenant=human.tenantId;
  const [receipt]=await db.batch([
    db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,detail)
      SELECT ?1,t.tenant_id,unixepoch(),?2,'thread.'||?3,t.domain_id,t.id,json_object('reason',?4)
      FROM threads t WHERE t.tenant_id=?5 AND t.id=?6 AND t.version=?7 AND
      ((?3='force_release' AND t.state='claimed') OR (?3='close' AND t.state NOT IN ('resolved','ignored')
        AND NOT EXISTS (SELECT 1 FROM outbound o WHERE o.tenant_id=?5 AND o.thread_id=t.id
          AND o.${inflightStatus})))`)
      .bind(audit,actor,input.action,input.reason,tenant,input.id,input.version),
    db.prepare(`UPDATE threads SET state=CASE WHEN ?1='close' THEN 'resolved'
      WHEN last_outbound_at>=COALESCE(last_inbound_at,0) THEN 'waiting_reply' ELSE 'triaged' END,
      lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1,updated_at=unixepoch(),last_actor=?2
      WHERE tenant_id=?3 AND id=?4 AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?3 AND id=?5)`)
      .bind(input.action,actor,tenant,input.id,audit),
    ready(db,tenant,row.domain_id,input.id,'released','audit_log',audit),
  ]);
  if (!receipt.meta.changes) throw new ToolError('STALE_CONTEXT');
}

export async function reconcileThread(db:D1Database,p:Principal,input:{
  thread_id:string;expected_version:number;outcome:'resolved'|'ignored';reason:string;
}) {
  if (!p.scopes.some(s=>s.startsWith('sync:'))) throw new ToolError('SCOPE_DENIED');
  const audit=id('aud'), actor='agent:'+p.agent;
  const detail=JSON.stringify({reason:input.reason,outcome:input.outcome,expected_version:input.expected_version});
  const key=threadKey(p,input.thread_id,'sync');
  const [,changed]=await db.batch([
    db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,detail)
      SELECT ?4,t.tenant_id,unixepoch(),?5,'thread.reconcile',t.domain_id,t.id,?6 FROM threads t
      WHERE ${threadGuard()} AND t.version=?7
      AND NOT EXISTS(SELECT 1 FROM outbound WHERE tenant_id=?2 AND thread_id=?1 AND ${inflightStatus})`)
      .bind(...key,audit,actor,detail,input.expected_version),
    db.prepare(`UPDATE threads SET state=?1,last_actor=?2,lease_owner=NULL,lease_until=NULL,
      version=version+1,updated_at=unixepoch() WHERE tenant_id=?3 AND id=?4
      AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?3 AND id=?5) RETURNING state,version`)
      .bind(input.outcome,actor,p.tenantId,input.thread_id,audit),
  ]);
  if (changed.results.length) return changed.results[0];
  const row=await findThread(db,p,input.thread_id,'sync');
  if (!row) throw new ToolError('NOT_FOUND');
  if (row.version===input.expected_version+1 && row.state===input.outcome &&
    await db.prepare(`SELECT 1 FROM audit_log WHERE tenant_id=? AND thread_id=? AND action='thread.reconcile' AND actor=? AND detail=?`)
      .bind(p.tenantId,row.id,actor,detail).first()) return {state:row.state,version:row.version};
  throw new ToolError(row.version===input.expected_version ? 'OUTBOUND_IN_FLIGHT' : 'STALE_CONTEXT');
}

export type SyncMail = {
  tenant:string;domain:string;thread:string;fresh:boolean;our:string;other:string;subject:string;body:string;
  truncated:boolean;tainted:boolean;rfc:string|null;irt:string|null;refs:string;external:string;hash:string;
  mapping?:{provider:string;externalId:string};actor:string;at:number;transport?:string;agent:string;
};

export async function appendExternal(db:D1Database,m:SyncMail) {
  const {tenant,domain,thread,transport,actor,at}=m;
  const target=id(transport?'out':'msg'), audit=id('aud');
  const credential=`EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?1 AND id=?2)`;
  const key=[tenant,audit,thread] as const;
  // The receipt serializes all dependent writes against domain deactivation and native mail delivery.
  const statements=[db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,target_id,detail)
    SELECT ?2,tenant_id,unixepoch(),?4,?5,id,?3,?6,?7 FROM domains WHERE tenant_id=?1 AND id=?8 AND status='active'
    AND NOT EXISTS(SELECT 1 FROM ${transport?'outbound':'messages'} WHERE tenant_id=?1 AND domain_id=?8
      AND ${transport?"provider_message_id IN (?9,trim(?9,'<>'))":"rfc_message_id=?9"})`)
    .bind(...key,actor,transport?'outbound.external_sync':'inbound.external_sync',target,
      JSON.stringify({transport:transport??'external_gmail',external_ref:m.external,agent:m.agent}),domain,m.rfc)];
  if (m.fresh) statements.push(db.prepare(`INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,
    subject,subject_key,state,created_at,updated_at)
    SELECT ?3,?1,?4,?5,?6,?7,?8,'waiting_reply',unixepoch(),unixepoch() FROM audit_log WHERE tenant_id=?1 AND id=?2`)
    .bind(...key,domain,m.our,m.other,m.subject,subjectKey(m.subject)));
  if (m.mapping) statements.push(db.prepare(`INSERT INTO thread_external_refs(tenant_id,domain_id,thread_id,provider,external_id,created_at)
    SELECT ?1,?4,?3,?5,?6,unixepoch() FROM audit_log WHERE tenant_id=?1 AND id=?2`)
    .bind(...key,domain,m.mapping.provider,m.mapping.externalId));
  if (transport) {
    statements.push(
      db.prepare(`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
        from_addr,to_addr,subject,body_text,in_reply_to,references_hdr,based_on_version,created_at,updated_at,
        transport,external_ref,provider_message_id,sent_at)
        SELECT ?4,?1,domain_id,?3,?5,?6,?7,'sent',our_addr,counterparty,?8,?9,?10,?11,version,?12,unixepoch(),?13,?6,?14,?12
        FROM threads WHERE tenant_id=?1 AND id=?3 AND ${credential}`)
        .bind(...key,target,actor,m.external,m.hash,m.subject,m.body,m.irt,m.refs,at,transport,m.rfc),
      db.prepare(`UPDATE outbound SET status='cancelled',superseded_by=?4,decision_note='Superseded by '||?5,
        version=version+1,updated_at=unixepoch() WHERE tenant_id=?1 AND thread_id=?3 AND status='held'
        AND created_at<=?6 AND ${credential}`).bind(...key,target,actor,at),
      db.prepare(`UPDATE threads SET
        state=CASE WHEN ?4>=coalesce(last_inbound_at,0) THEN 'waiting_reply'
          WHEN state='needs_approval' THEN 'triaged' ELSE state END,
        lease_owner=NULL,lease_until=NULL WHERE tenant_id=?1 AND id=?3 AND ${credential}
        AND ?4>=coalesce(last_outbound_at,0)
        AND (?4>=coalesce(last_inbound_at,0) OR state='needs_approval')
        AND NOT EXISTS(SELECT 1 FROM outbound WHERE tenant_id=?1 AND thread_id=?3 AND ${inflightStatus})`)
        .bind(...key,at),
      db.prepare(`UPDATE threads SET last_outbound_at=max(coalesce(last_outbound_at,0),?4),
        last_outbound_actor=CASE WHEN ?4>=coalesce(last_outbound_at,0) THEN ?5 ELSE last_outbound_actor END,
        last_actor=?5,updated_at=unixepoch(),version=version+1 WHERE tenant_id=?1 AND id=?3 AND ${credential}`)
        .bind(...key,at,actor),
    );
  } else {
    const review=`EXISTS(SELECT 1 FROM outbound WHERE tenant_id=?1 AND thread_id=?3 AND status IN ('held','unknown'))`;
    statements.push(
      db.prepare(`INSERT INTO messages(id,tenant_id,domain_id,thread_id,source,external_ref,rfc_message_id,in_reply_to,
        references_hdr,from_addr,to_addrs,subject,received_at,raw_key,raw_purged,raw_sha256,size_bytes,body_text,body_truncated,parse_status)
        SELECT ?4,?1,?5,?3,'external_gmail',?6,?7,?8,?9,?10,?11,?12,?13,'',1,?14,?15,?16,?17,'ok' FROM audit_log WHERE tenant_id=?1 AND id=?2`)
        .bind(...key,target,domain,m.external,m.rfc,m.irt,m.refs,m.other,JSON.stringify([m.our]),m.subject,at,
          m.hash,byteLength(m.body),m.body,+m.truncated),
      holdForInbound(db,tenant,thread,target),
      db.prepare(`UPDATE threads SET last_inbound_at=max(coalesce(last_inbound_at,0),?4),last_actor='system',
        state=CASE WHEN ${review} THEN 'needs_approval'
          WHEN ?4>coalesce(last_outbound_at,0) THEN 'triaged' ELSE state END,
        lease_owner=CASE WHEN ?4<=coalesce(last_outbound_at,0) AND NOT ${review} THEN lease_owner END,
        lease_until=CASE WHEN ?4<=coalesce(last_outbound_at,0) AND NOT ${review} THEN lease_until END,
        tainted=max(tainted,?5),updated_at=unixepoch(),version=version+1 WHERE tenant_id=?1 AND id=?3 AND ${credential}`)
        .bind(...key,at,+m.tainted),
    );
  }
  statements.push(db.prepare(`SELECT status FROM outbound WHERE tenant_id=? AND thread_id=? AND ${inflightStatus}`).bind(tenant,thread));
  const results=await db.batch<{status:string}>(statements);
  if (!results[0].meta.changes) return null;
  return {thread_id:thread,...(transport?{outbound_id:target}:{message_id:target}),deduplicated:false,
    conflict:results.at(-1)?.results[0]?.status??null};
}

export const draftLifetimeSeconds=5*24*60*60;

type DraftRef={tenant_id:string;domain_id:string;thread_id:string;id:string};

export async function withdrawDraft(db:D1Database,p:Principal,input:{thread_id:string;outbound_id:string}) {
  const thread=await findThread(db,p,input.thread_id);
  if (!thread || !await cancelHeld(db,{tenant_id:p.tenantId,domain_id:thread.domain_id,thread_id:thread.id,id:input.outbound_id},p))
    throw new ToolError('NOT_FOUND');
  return {outbound_id:input.outbound_id,status:'cancelled',thread_state:'triaged'};
}

export async function expireHeld(db:D1Database,row:DraftRef) {
  return cancelHeld(db,row);
}

async function cancelHeld(db:D1Database,row:DraftRef,p?:Principal) {
  const receipt=id('aud');
  const actor=p ? 'agent:'+p.agent : 'system:cron';
  const [result]=await db.batch([
    db.prepare(`INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id,target_id)
      SELECT ?5,t.tenant_id,unixepoch(),?6,?7,t.domain_id,t.id,o.id FROM threads t
      JOIN outbound o ON o.tenant_id=t.tenant_id AND o.domain_id=t.domain_id AND o.thread_id=t.id
      WHERE t.tenant_id=?2 AND t.id=?1 AND t.domain_id=?4 AND t.state IN ('needs_approval','waiting_reply')
      AND o.id=?8 AND o.status='held'
      AND ${p ? threadGuard()+" AND o.created_by=?6" : "o.created_at<unixepoch()-?3"}`)
      .bind(row.thread_id,row.tenant_id,p ? threadKey(p,row.thread_id)[2] : draftLifetimeSeconds,row.domain_id,receipt,actor,
        p ? 'outbound.withdraw' : 'outbound.expire',row.id),
    db.prepare(`UPDATE outbound SET status='cancelled',version=version+1,updated_at=unixepoch(),
      decided_at=unixepoch(),decided_by=?4,decision_note=?5
      WHERE tenant_id=?1 AND id=?2 AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?1 AND id=?3)`)
      .bind(row.tenant_id,row.id,receipt,actor,p ? 'withdrawn' : 'expired'),
    db.prepare(`UPDATE threads SET state='triaged',version=version+1,updated_at=unixepoch(),last_actor=?4,
      lease_owner=NULL,lease_until=NULL WHERE tenant_id=?1 AND id=?2
      AND EXISTS(SELECT 1 FROM audit_log WHERE tenant_id=?1 AND id=?3)`)
      .bind(row.tenant_id,row.thread_id,receipt,actor),
    ready(db,row.tenant_id,row.domain_id,row.thread_id,'voided','audit_log',receipt),
  ]);
  return !!result.meta.changes;
}
