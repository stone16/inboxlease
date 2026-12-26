import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { threadGuard, threadKey, threadStates, type Thread } from '../../core/lease';
import { setFollowup } from '../../core/followup';
import { claim, creatorActor, finishLease, inflightStatus, reconcileThread, submitReply, withdrawDraft } from '../../core/state';
import { externalBody, leadAdminUrl, truncate } from '../../shared/safety';
import { domainIds, ToolError, type Principal } from '../../shared/tenancy';
import { syncSchemas, recordExternal } from './sync';
import { getOtp } from '../inbound/otp';

const state = z.enum(threadStates);
const short = z.string().min(1).max(254);
const thread = z.object({thread_id:short});
const fence = z.number().int().nonnegative();
const tag = z.string().regex(/^[a-z0-9_-]{1,32}$/);
const followup = z.object({
  stage:z.string().max(120).nullable(),
  next_action:z.string().max(1000).nullable(),
  followup_due_at:z.number().int().min(0).max(253402300799).nullable(),
  lead_url:z.string().max(2048).nullable(),
});
const summary = z.object({
  thread_id:z.string(),domain:z.string(),our_addr:z.string(),counterparty:z.string(),state,tags:z.array(z.string()),
  priority:z.number(),tainted:z.boolean(),due_at:z.number().nullable(),
  lease:z.object({owner:z.string(),until:z.number()}).nullable(),message_count:z.number(),
  last_actor:z.string().nullable(),last_outbound_actor:z.string().nullable(),last_outbound_at:z.number().nullable(),
  has_inflight_outbound:z.boolean(),updated_at:z.number(),
  last_inbound_at:z.number().nullable(),version:z.number(),untrusted:followup.extend({subject:z.string()}),
});
const object = z.record(z.string(),z.unknown());
const finished=z.object({state,version:z.number()});
const schemas = {
  ...syncSchemas,
  list_threads: {name:'list_threads',inputSchema:z.strictObject({
    state:z.array(state).max(threadStates.length).default(['triaged']),domain:short.optional(),tag:tag.optional(),mine:z.boolean().optional(),
    updated_after:fence.optional(),q:z.string().max(100).optional(),limit:z.number().int().min(1).max(50).default(20),cursor:short.optional(),
  }),outputSchema:z.object({tenant_slug:z.string(),threads:z.array(summary),next_cursor:z.string().nullable()})},
  get_thread: {name:'get_thread',inputSchema:z.strictObject({
    ...thread.shape,last_n:z.number().int().min(1).max(20).default(5),
    max_chars_per_message:z.number().int().min(1).max(48*1024).default(4000),
  }),outputSchema:z.object({tenant_slug:z.string(),thread:summary,messages:z.array(object),outbound:z.array(object)})},
  set_followup: {name:'set_followup',inputSchema:z.strictObject({...thread.shape,...followup.partial().shape}),outputSchema:thread},
  claim_thread: {name:'claim_thread',inputSchema:z.strictObject({ ...thread.shape,fence:fence.optional(),
    lease_seconds:z.number().int().min(60).max(900).default(300)}),outputSchema:z.object({fence,lease_until:z.number(),version:z.number()})},
  release_thread: {name:'release_thread',inputSchema:z.strictObject({...thread.shape,fence,tags_add:z.array(tag).max(20).optional(),
    tags_remove:z.array(tag).max(20).optional(),priority:z.number().int().min(1).max(3).optional(),note:z.string().max(500).optional()}),outputSchema:finished},
  resolve_thread: {name:'resolve_thread',inputSchema:z.strictObject({...thread.shape,fence,outcome:z.enum(['resolved','ignored']),reason:z.string().trim().min(1).max(500)}),outputSchema:finished},
  withdraw_draft: {name:'withdraw_draft',inputSchema:z.strictObject({...thread.shape,outbound_id:short}),
    outputSchema:z.object({outbound_id:short,status:z.literal('cancelled'),thread_state:z.literal('triaged')})},
  submit_reply: {name:'submit_reply',inputSchema:z.strictObject({...thread.shape,fence,based_on_version:fence,idempotency_key:short,agent_note:z.string().trim().min(1).max(500).optional(),body_text:z.string().min(1).max(32768)}),outputSchema:z.object({outbound_id:z.string(),status:z.enum(['held','queued']),reasons:z.array(z.string()),thread_state:state})},
  get_otp: {name:'get_otp',inputSchema:z.strictObject({domain:short,to_addr:short.optional(),sender_domain:short.optional()}),outputSchema:z.object({otp_id:z.string(),kind:z.enum(['code','link']),value:z.string(),sender_domain:z.string(),received_at:z.number(),expires_at:z.number()})},
};

export function toolSchemas() {
  return Object.values(schemas).map(({name,inputSchema,outputSchema})=>({
    name,
    inputSchema:z.toJSONSchema(inputSchema,{io:'input'}),
    outputSchema:z.toJSONSchema(outputSchema,{io:'output'}),
  }));
}

const epoch = (value: number) => new Date(value * 1000).toISOString();

type SummaryRow=Thread & {message_count:number;has_inflight_outbound:number};
const summaryFields=`t.*,d.name AS domain,
  (SELECT count(*) FROM messages m WHERE m.tenant_id=t.tenant_id AND m.thread_id=t.id) AS message_count,
  EXISTS(SELECT 1 FROM outbound o WHERE o.tenant_id=t.tenant_id AND o.thread_id=t.id AND o.${inflightStatus}) AS has_inflight_outbound`;

function summarize(row:SummaryRow,leadPrefix?:string) {
  return {thread_id:row.id,domain:row.domain,our_addr:row.our_addr,counterparty:row.counterparty,state:row.state,
    tags:JSON.parse(row.tags),priority:row.priority,tainted:!!row.tainted,due_at:row.due_at,
    lease:row.lease_owner && row.lease_until ? {owner:row.lease_owner,until:row.lease_until} : null,
    last_actor:row.last_actor,last_outbound_actor:row.last_outbound_actor,last_outbound_at:row.last_outbound_at,
    updated_at:row.updated_at,has_inflight_outbound:!!row.has_inflight_outbound,message_count:row.message_count,last_inbound_at:row.last_inbound_at,version:row.version,
    untrusted:{subject:row.subject,stage:row.stage,next_action:row.next_action,
      followup_due_at:row.followup_due_at,lead_url:row.lead_url && leadAdminUrl(row.lead_url,leadPrefix)}};
}

export function registerTools(server: McpServer, db: D1Database, principal: Principal, appHost:string, notify: () => void,leadPrefix?:string) {
  async function tenantSlug() {
    const slug=await db.prepare('SELECT slug FROM tenants WHERE id=?').bind(principal.tenantId).first<string>('slug');
    if (!slug) throw new ToolError('NOT_FOUND');
    return slug;
  }
  function register<Shape extends z.ZodRawShape>(
    {name,inputSchema,outputSchema}: {name:string;inputSchema:z.ZodObject<Shape>;outputSchema:z.ZodObject},
    run: (input: z.output<z.ZodObject<Shape>>) => Promise<unknown>,
  ) {
    server.registerTool(name,{inputSchema,outputSchema},async input => {
      try {
        const output = await run(input) as Record<string,unknown>;
        return {structuredContent:output,content:[{type:'text',text:JSON.stringify(output)}]};
      } catch (error) {
        const known = error instanceof ToolError ? error : new ToolError('INTERNAL_ERROR',{},true);
        const output = {code:known.code,message:known.message,retryable:known.retryable,details:known.details};
        return {isError:true,structuredContent:output,content:[{type:'text',text:JSON.stringify(output)}]};
      }
    });
  }
  register(schemas.record_external_outbound,input=>recordExternal(db,principal,input));
  register(schemas.record_external_inbound,input=>recordExternal(db,principal,input));
  register(schemas.reconcile_thread_state,input=>reconcileThread(db,principal,input));
  register(schemas.list_threads,async input => {
    if (!principal.scopes.some(scope=>scope.startsWith('read:'))) throw new ToolError('SCOPE_DENIED');
    const domain=input.domain?.toLowerCase();
    if (domain && !await db.prepare(`SELECT 1 FROM domains WHERE tenant_id=?1 AND name=?2 AND status='active'
      AND EXISTS(SELECT 1 FROM json_each(?3) WHERE value IN ('*',domains.id))`)
      .bind(principal.tenantId,domain,domainIds(principal,'read')).first()) throw new ToolError('NOT_FOUND');
    const query = input.q ? '%'+input.q.replace(/[%_\\]/g,match=>'\\'+match)+'%' : null;
    const {results}=await db.prepare(`SELECT ${summaryFields} FROM threads t
      JOIN domains d ON d.tenant_id=t.tenant_id AND d.id=t.domain_id AND d.status='active'
      WHERE t.tenant_id=?1 AND EXISTS(SELECT 1 FROM json_each(?2) WHERE value IN ('*',t.domain_id))
      AND (?3 IS NULL OR d.name=?3) AND t.state IN (SELECT value FROM json_each(?4))
      AND (?5 IS NULL OR EXISTS(SELECT 1 FROM json_each(t.tags) WHERE value=?5))
      AND (?6 IS NULL OR t.lease_owner=?6)
      AND (?7 IS NULL OR t.subject LIKE ?7 ESCAPE '\\' OR t.counterparty LIKE ?7 ESCAPE '\\')
      AND (?10 IS NULL OR t.updated_at>?10) AND (?8 IS NULL OR t.id<?8) ORDER BY t.id DESC LIMIT ?9`)
      .bind(principal.tenantId,domainIds(principal,'read'),domain ?? null,JSON.stringify(input.state),input.tag ?? null,
        input.mine ? principal.agent : null,query,input.cursor ?? null,input.limit+1,input.updated_after ?? null).all<SummaryRow>();
    const page=results.slice(0,input.limit);
    return {tenant_slug:await tenantSlug(),threads:page.map(row=>summarize(row,leadPrefix)),
      next_cursor:results.length>input.limit ? page.at(-1)?.id : null};
  });
  register(schemas.get_thread,async input=>{
    const row=await db.prepare(`SELECT ${summaryFields} FROM threads t JOIN domains d
      ON d.tenant_id=t.tenant_id AND d.id=t.domain_id WHERE ${threadGuard()}`)
      .bind(...threadKey(principal,input.thread_id,'read')).first<SummaryRow>();
    if (!row) throw new ToolError('NOT_FOUND');
    const [incoming,outbound,sent]=await db.batch<Record<string,unknown>>([
      db.prepare(`SELECT id,received_at,from_addr,from_name,subject,body_text,body_truncated,parse_status,entities
        FROM messages WHERE tenant_id=? AND thread_id=? ORDER BY received_at DESC,id DESC LIMIT ?`).bind(row.tenant_id,row.id,input.last_n),
      db.prepare(`SELECT id AS outbound_id,status,policy_reasons,decision_note,${creatorActor} AS created_by,decided_by,transport,superseded_by
        FROM outbound WHERE tenant_id=? AND thread_id=? ORDER BY created_at DESC,id DESC LIMIT ?`).bind(row.tenant_id,row.id,20),
      db.prepare(`SELECT id,body_text,COALESCE(sent_at,updated_at) AS sent_at,${creatorActor} AS created_by,transport,provider_message_id FROM outbound WHERE tenant_id=? AND thread_id=? AND status='sent'
        ORDER BY COALESCE(sent_at,updated_at) DESC,id DESC LIMIT ?`).bind(row.tenant_id,row.id,input.last_n),
    ]);
    const messages=incoming.results.map(message=>{
      const {attachments=[],...entities}=JSON.parse(String(message.entities));
      const body=truncate(String(message.body_text ?? ''),input.max_chars_per_message);
      return {message_id:message.id,direction:'in',received_at:epoch(Number(message.received_at)),from:message.from_addr,
        ...entities,attachments:attachments.map(({content_type,size}:{content_type:string;size:number})=>({content_type,size})),
        parse_status:message.parse_status,...(message.parse_status!=='ok' ? {gateway_note:'Raw mail requires manual review.'}:{}),
        untrusted:{from_name:message.from_name,subject:message.subject,attachment_names:attachments.map((attachment:{name:string})=>attachment.name),
          body:body ? externalBody(body) : '',body_chars:body.length,truncated:!!message.body_truncated || body!==String(message.body_text ?? '')}};
    });
    const timeline=[...messages,...sent.results.map(o=>({message_id:o.id,direction:'out',sent_at:epoch(Number(o.sent_at)),
      actor:o.created_by,transport:o.transport,provider_message_id:o.provider_message_id,
      ...(o.transport==='worker_email' ? {ours:{body:truncate(String(o.body_text),input.max_chars_per_message)}}
        : {untrusted:{body:externalBody(truncate(String(o.body_text),input.max_chars_per_message))}})}))]
      .sort((a,b)=>('sent_at' in b ? b.sent_at : b.received_at).localeCompare('sent_at' in a ? a.sent_at : a.received_at))
      .slice(0,input.last_n);
    return {tenant_slug:await tenantSlug(),thread:summarize(row,leadPrefix),messages:timeline,outbound:outbound.results.map(o=>({
      created_by:o.created_by,decided_by:o.decided_by,transport:o.transport,superseded_by:o.superseded_by,
      outbound_id:o.outbound_id,status:o.status,reasons:JSON.parse(String(o.policy_reasons)),decision_note:o.decision_note,
    }))};
  });
  register(schemas.set_followup,({thread_id,...patch})=>{
      if (!Object.keys(patch).length || (typeof patch.lead_url==='string' && !leadAdminUrl(patch.lead_url,leadPrefix))) throw new ToolError('INVALID_FOLLOWUP');
      return setFollowup(db,principal,thread_id,patch);
    });
  register(schemas.claim_thread,input=>claim(db,principal,input.thread_id,input.lease_seconds,input.fence));
  register(schemas.release_thread,async input=>{const result=await finishLease(db,principal,input);notify();return result;});
  register(schemas.resolve_thread,input=>finishLease(db,principal,input));
  register(schemas.withdraw_draft,async input=>{const result=await withdrawDraft(db,principal,input);notify();return result;});
  register(schemas.submit_reply,async input=>{const result=await submitReply(db,principal,input,appHost);notify();return result;});
  register(schemas.get_otp,input=>getOtp(db,principal,input));
}
