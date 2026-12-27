import { threadStates } from '../core/lease';
import type { Member } from '../auth/identity';
import { randomToken } from '../auth/security';
import { leadAdminUrl,mailbox } from '../shared/safety';
import type { Env,ToolError } from '../shared/tenancy';
import { attachmentCards,canReadRaw,otpPlaceholder,type MailEntities } from './attachments';
import { emptyArt,glyph,monogram } from './icons';
import { attributeProjection,attributes,topicProjection,topics } from './mail-signals';
import { csrfField,displayWord,html,envelope,date,time,jsonStrings } from './html';

export type SendForm = {key:string;body:string;fromLocal?:string;domain?:string;to?:string;subject?:string;error?:ToolError};
const keys=['mailbox','category','tag','state','q','domain','agent','after','topic','flag'];
const filterLabels:Record<string,string>={mailbox:'Mailbox',category:'Category',tag:'Tag',state:'State',q:'Search',
  domain:'Domain',agent:'Agent',after:'After',topic:'Topic',flag:'Message signal'};
const categories=['primary','updates'];
const identityProjection=`COALESCE((SELECT NULLIF(m.from_addr,'') FROM messages m WHERE m.tenant_id=t.tenant_id AND m.thread_id=t.id
        ORDER BY m.received_at DESC,m.id DESC LIMIT 1),t.counterparty) AS identity`;
export function mailFilters(url:URL) {
  const params=new URLSearchParams();
  for (const key of keys) {
    const value=url.searchParams.get(key)?.slice(0,key==='q'?100:254);
    if (value) params.set(key,value);
  }
  return params;
}
export const query=(params:URLSearchParams)=>params.size ? '?'+params.toString() : '';
export function billingPath(env:Env) {
  return /^\/[a-z0-9][a-z0-9/_-]*$/i.test(env.BILLING_PATH ?? '') ? env.BILLING_PATH : undefined;
}
export function inactiveDomains(env:Env,base:string,owner:boolean,surface:'mail'|'domains'='mail') {
  const support=mailbox(env.SUPPORT_EMAIL ?? '');
  return html`<section class="empty mail-empty">${emptyArt('domain')}<div><h2>No active mail domain</h2>
    <p>${surface==='domains' ? 'Ask an administrator to activate a domain. Configure SPF (-all if receive-only), DKIM and DMARC.' :
      owner ? html`<a href="${base}/domains">Check DNS in Domains</a>, then ask an administrator to activate your domain.` :
      'Ask your workspace owner to activate a mail domain.'}</p>
    ${support ? html`<a href="mailto:${support}">Contact support</a>` : ''}</div></section>`;
}
const options=(values:string[],selected:string|null,words=false)=>values.map(value=>html`<option value="${value}"
  ${value===selected ? html`selected` : ''}>${words ? displayWord(value) : value}</option>`);
function sendFields(csrf:string,form?:SendForm,tainted=false,reply=false,blocked=false) {
  return html`${csrfField(csrf)}<input type="hidden" name="idempotency_key"
    value="${form?.error?.code==='IDEMPOTENCY_MISMATCH' ? randomToken() : form?.key || randomToken()}">
    <label><span class="${reply ? 'sr-only' : ''}">${reply ? 'Reply message' : 'Message'}</span><textarea name="body" rows="${blocked ? 2 : reply ? 3 : 5}" ${blocked ? html`disabled` : ''} required>${form?.body ?? ''}</textarea></label>
    ${tainted || form?.error?.code==='CONFIRMATION_REQUIRED' ? html`<label>
      <input name="acknowledged" type="checkbox" value="yes"> I reviewed the sending warnings</label>` : ''}`;
}
function feedback(env:Env,base:string,error?:ToolError) {
  if (!error) return '';
  const copy:Record<string,string>={
    INVALID_ADDRESS:'Use valid addresses. The sender must differ from the recipient and the sign-in address.',
    INVALID_SUBJECT:'Enter a subject of 1–300 characters.',
    INVALID_BODY:'Enter a message body of up to 32,768 bytes.',
    INVALID_SEND:'Reload the form to get a fresh send key.',
    CONFIRMATION_REQUIRED:'Review the warnings and confirm before sending.',
    QUOTA_EXCEEDED:'This workspace has reached a daily or monthly sending limit.',
    STALE_CONTEXT:'This thread changed. Review the conversation before sending.',
    LEASE_CONFLICT:'An agent has an active lease. Use Force release in Details to end it.',
    IDEMPOTENCY_MISMATCH:'This send key was already used with different content. Review the message before sending again.',
    OUTBOUND_IN_FLIGHT:'This thread already has an outbound message in progress.',
  };
  const outbound=typeof error.details.outbound_id==='string' ? '?open='+encodeURIComponent(error.details.outbound_id) : '';
  return html`<p class="stamp risk" role="alert">${copy[error.code] ?? 'The message could not be queued.'} <code>${error.code}</code>
    ${error.code==='OUTBOUND_IN_FLIGHT' ? html` <a href="${base}/queue${outbound}">Open Review</a>` : ''}
    ${error.code==='QUOTA_EXCEEDED' && billingPath(env) ? html` <a href="${billingPath(env)}">Billing</a>` : ''}</p>
    ${Array.isArray(error.details.reasons) ? html`<p>${error.details.reasons.join(' · ')}</p>` : ''}`;
}

export async function mail(env:Env,member:Member,base:string,url:URL,csrf:string,selection?:{thread:string}|{compose:true},form?:SendForm) {
  const params=mailFilters(url);
  const tenant=member.tenant_id;
  const db=env.DB;
  const owner=member.role==='owner';
  const list=base+'/threads';
  const threadId=selection && 'thread' in selection ? selection.thread : undefined;
  const [domains,addresses,tags]=await Promise.all([
    db.prepare("SELECT name FROM domains WHERE tenant_id=? AND status='active' ORDER BY name LIMIT 100")
      .bind(tenant).all<{name:string}>(),
    db.prepare(`SELECT d.name,t.our_addr,COUNT(CASE WHEN t.state='triaged' THEN 1 END) AS pending
      FROM threads t JOIN domains d ON d.tenant_id=t.tenant_id AND d.id=t.domain_id
      WHERE t.tenant_id=? AND d.status='active' AND t.channel='email' GROUP BY d.name,t.our_addr ORDER BY d.name,t.our_addr LIMIT 100`)
      .bind(tenant).all<{name:string;our_addr:string;pending:number}>(),
    db.prepare(`SELECT j.value AS tag FROM threads t,json_each(t.tags) j
      WHERE t.tenant_id=? AND j.type='text' AND j.value NOT GLOB 'topic:*' AND j.value NOT GLOB 'hide-topic:*' GROUP BY j.value ORDER BY count(*) DESC,j.value LIMIT 20`)
      .bind(tenant).all<{tag:string}>(),
  ]);
  const lower=Date.parse(params.get('after') ?? '')/1000;
  const {results}=await db.prepare(`SELECT t.id,t.subject,t.state,t.our_addr,t.counterparty,t.tags,t.tainted,t.updated_at,${identityProjection},
      ${topicProjection} AS topic_list,${attributeProjection} AS attribute_list
    FROM threads t JOIN domains d ON d.tenant_id=t.tenant_id AND d.id=t.domain_id
    WHERE t.tenant_id=?1 AND (?2 IS NULL OR (t.our_addr=?2 AND d.status='active' AND t.channel='email'))
    AND (?3 IS NULL OR t.category=?3) AND (?4 IS NULL OR EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value=?4))
    AND (?5 IS NULL OR t.state=?5) AND (?6 IS NULL OR instr(lower(t.subject||' '||t.counterparty),lower(?6))>0)
    AND (?7 IS NULL OR d.name=?7) AND (?8 IS NULL OR t.lease_owner=?8 OR t.last_actor='agent:'||?8 OR EXISTS(
      SELECT 1 FROM audit_log a WHERE a.tenant_id=?1 AND a.thread_id=t.id AND a.actor='agent:'||?8))
    AND (?9 IS NULL OR t.updated_at>=?9)
    AND (?10 IS NULL OR ?10 IN (SELECT value FROM json_each(topic_list)))
    AND (?11 IS NULL OR ?11 IN (SELECT value FROM json_each(attribute_list)))
    ORDER BY t.updated_at DESC,t.id DESC LIMIT 100`)
    .bind(tenant,...keys.slice(0,7).map(key=>params.get(key)),Number.isFinite(lower) ? lower : null,
      params.get('topic'),params.get('flag'))
    .all<Signals & {id:string;subject:string;identity:string;updated_at:number}>();
  if (!domains.results.length && !threadId && (selection || (!results.length && !params.size))) {
    return html`<h1>${selection ? 'Write' : 'Mail'}</h1>${inactiveDomains(env,base,owner)}`;
  }
  const filterLink=(key:string,value?:string)=>{
    const next=new URLSearchParams(params);
    if (value) next.set(key,value);
    else next.delete(key);
    return list+query(next);
  };
  const current=(key:string,value:string|null)=>params.get(key)===value ? html`aria-current="true"` : '';
  const write=owner && domains.results.length ? html`<a class="primary write-link" href="${base}/compose${query(params)}">${glyph('write')} Write</a>` : '';
  const tagNames=tags.results.map(item=>item.tag);
  const addressNames=addresses.results.map(item=>item.our_addr);
  const withSelection=(items:string[],key:string)=>{
    const selected=params.get(key);
    return selected && !items.includes(selected) ? [...items,selected] : items;
  };
  const filtered=params.size>0;
  const summary=[...params].map(([name,value])=>{
    const choices:Record<string,string>|null=name==='topic' ? topics : name==='flag' ? attributes : null;
    const label=choices && Object.hasOwn(choices,value) ? choices[value] :
      name==='state' ? stateWord(value) : name==='category' ? displayWord(value) : undefined;
    return filterLabels[name]+': '+(label ?? value);
  }).join(' · ');
  const senderDomains=domains.results.map(domain=>domain.name);
  if (selection && 'compose' in selection && senderDomains.length===100) {
    const remaining=await db.prepare("SELECT name FROM domains WHERE tenant_id=? AND status='active' AND name>? ORDER BY name")
      .bind(tenant,senderDomains.at(-1)).all<{name:string}>();
    for (const domain of remaining.results) senderDomains.push(domain.name);
  }
  const read=threadId ? await reader(env,member,base,csrf,params,threadId,form) :
    selection ? composer(env,base,csrf,params,senderDomains,form) : results.length ? html`<p class="muted">Select a thread</p>` : '';
  if (read===null) return null;
  return html`<div class="mail-layout ${selection ? 'mail-detail' : ''}">
    <aside class="mailboxes" aria-label="Mailboxes" tabindex="0"><details><summary>Mailboxes and categories</summary>
      ${write}<ul><li><a href="${filterLink('mailbox')}" ${current('mailbox',null)}>${glyph('inbox')} All mail</a></li></ul>
      ${domains.results.map(domain=>{
        const group=addresses.results.filter(address=>address.name===domain.name);
        return html`${group.length!==1 ? html`<h2>${domain.name}</h2>` : ''}${group.length ? html`<ul>${group.map(item=>html`
          <li><a href="${filterLink('mailbox',item.our_addr)}" ${current('mailbox',item.our_addr)}><span>${glyph('mail')} ${item.our_addr}</span>
          ${item.pending ? html`<span class="stamp neutral">${item.pending}<span class="sr-only"> triaged</span></span>` : ''}</a></li>`)}</ul>` :
          html`<p class="muted">No mailboxes yet</p>`}`;
      })}
      <h2>Categories</h2><ul>${categories.map(category=>html`<li><a href="${filterLink('category',category)}"
        ${current('category',category)}>${glyph('layers')} ${displayWord(category)}</a></li>`)}</ul>
      <details class="rail-group" ${params.has('topic') ? html`open` : ''}><summary>Topics</summary><ul>${Object.entries(topics).map(([key,label])=>html`<li><a href="${filterLink('topic',key)}"
        ${current('topic',key)}>${glyph('tag')} ${label}</a></li>`)}</ul>
      </details><details class="rail-group" ${params.has('flag') ? html`open` : ''}><summary>Signals</summary><ul>${Object.entries(attributes).map(([key,label])=>html`<li><a href="${filterLink('flag',key)}"
        ${current('flag',key)}>${glyph(signalIcon[key as keyof typeof attributes])} ${label}</a></li>`)}</ul>
      </details>${tagNames.length ? html`<details class="rail-group" ${params.has('tag') ? html`open` : ''}><summary>Tags</summary><ul>${tagNames.map(tag=>html`<li><a href="${filterLink('tag',tag)}"
        ${current('tag',tag)}>${tag}</a></li>`)}</ul></details>` : ''}</details></aside>
    <section class="mail-list" aria-label="Thread list">${selection ? html`<h2>Mail</h2>` : html`<h1>Mail</h1>`}
      <div class="compact-write">${write}</div>
      ${results.length || filtered ? html`<div class="filter-controls">
        <details class="filter-panel"><summary>Filters</summary>
      <form class="filters mail-filters" method="get" action="${list}">
        <label>Mailbox <select name="mailbox"><option value="">All mail</option>${options(withSelection(addressNames,'mailbox'),params.get('mailbox'))}</select></label>
        <label>Category <select name="category"><option value="">All categories</option>${options(categories,params.get('category'),true)}</select></label>
        <label>Tag <select name="tag"><option value="">All tags</option>${options(withSelection(tagNames,'tag'),params.get('tag'))}</select></label>
        <label>State <select name="state"><option value="">All states</option>${signalOptions(Object.fromEntries(threadStates.map(state=>[state,stateWord(state)])),params.get('state'))}</select></label>
        <label>Topic <select name="topic"><option value="">All topics</option>${signalOptions(topics,params.get('topic'))}</select></label>
        <label>Message signal <select name="flag"><option value="">Any signal</option>${signalOptions(attributes,params.get('flag'))}</select></label>
        <label>Search <input name="q" maxlength="100" value="${params.get('q') ?? ''}"></label>
        ${['domain','agent','after'].map(key=>params.has(key) ? html`<input type="hidden" name="${key}" value="${params.get(key)}">` : '')}
        <div class="filter-actions"><button class="primary">Apply</button></div>
      </form></details>
      ${filtered ? html`<a class="clear-filters" href="${list}">Clear filters</a><p class="filter-selection">${summary}</p>` : ''}</div>` : ''}
      ${results.length ? html`<ul class="mail-rows">${results.map(item=>html`<li>
        ${monogram(item.identity)}<div class="mail-row-body">
          <div class="mail-row-meta"><span>${item.identity}</span><div class="row-signals">${signalBadges(item)}<time datetime="${date(item.updated_at)}">${relativeTime(item.updated_at)}</time></div></div>
          <a href="${list}/${item.id}${query(params)}" ${threadId===item.id ? html`aria-current="page"` : ''}>${item.subject || 'No subject'}</a>
          <div class="thread-badges">${badges(item,true)}</div></div></li>`)}</ul>` :
        filtered ? html`<p class="empty">No threads match these filters.</p>` : domains.results.length ?
          html`<div class="empty mail-empty">${emptyArt('inbox')}<div><strong>No threads yet.</strong>
            <p>Incoming mail will appear here.</p></div></div>` : ''}
      ${results.length===100 ? html`<p>Up to 100 threads shown.</p>` : ''}</section>
    <section class="mail-reading" aria-label="Reading pane">${read}</section></div>`;
}
function relativeTime(seconds:number) {
  const elapsed=Math.max(0,Math.floor(Date.now()/1000)-seconds);
  if (elapsed<60) return 'Just now';
  if (elapsed<3600) return Math.floor(elapsed/60)+'m ago';
  if (elapsed<86400) return Math.floor(elapsed/3600)+'h ago';
  if (elapsed<604800) return Math.floor(elapsed/86400)+'d ago';
  return date(seconds).slice(0,10);
}
type Signals={state:string;tainted:number;tags:string;topic_list:string;attribute_list:string};
const signalIcon={attached:'clip',replied:'reply',pending:'review'} as const;
const signalOptions=(values:Record<string,string>,selected:string|null)=>Object.entries(values)
  .map(([key,label])=>html`<option value="${key}" ${selected===key ? html`selected` : ''}>${label}</option>`);
const stateWord=(state:string)=>state==='needs_approval' ? 'Needs review' : displayWord(state);
function signalBadges(row:Signals) {
  return jsonStrings(row.attribute_list).filter(flag=>flag==='attached' || flag==='replied').map(flag=>
    html`<span>${glyph(signalIcon[flag])}<span class="sr-only">${attributes[flag]}</span></span>`);
}
function badges(row:Signals,list=false) {
  const flags=jsonStrings(row.attribute_list).filter((flag):flag is keyof typeof attributes=>Object.hasOwn(attributes,flag));
  const labels=jsonStrings(row.topic_list).filter((label):label is keyof typeof topics=>Object.hasOwn(topics,label));
  const tags=jsonStrings(row.tags).filter(tag=>!tag.startsWith('topic:') && !tag.startsWith('hide-topic:') &&
    (!list || !labels.some(label=>topics[label].toLowerCase().split(/\\W+/).includes(tag.toLowerCase()))));
  const state=row.state==='needs_approval' && flags.includes('pending') ? '' : stateWord(row.state);
  const items=[
    ...(row.tainted ? [html`<span class="stamp risk">Tainted</span>`] : []),
    ...flags.filter(flag=>!list || flag==='pending').map(flag=>html`<span class="stamp signal ${flag==='pending' ? 'attention' : 'neutral'}">${glyph(signalIcon[flag])} ${attributes[flag]}</span>`),
    ...(state && (!list || ['claimed','needs_approval'].includes(row.state)) ? [html`<span class="stamp neutral">${state}</span>`] : []),
    ...labels.map(label=>html`<span class="stamp topic">${topics[label]}</span>`),
    ...(list ? tags : tags.slice(0,20)).map(tag=>html`<span class="stamp neutral">${tag}</span>`),
  ];
  if (!list) return html`${items}${tags.length>20 ? html`<span class="stamp neutral">+${tags.length-20} tags</span>` : ''}`;
  return html`${items.slice(0,2)}${items.length>2 ? html`<span class="stamp neutral">+${items.length-2}<span class="sr-only"> more labels</span></span>` : ''}`;
}
function composer(env:Env,base:string,csrf:string,params:URLSearchParams,names:string[],form?:SendForm) {
  const address=mailbox(params.get('mailbox') ?? '')?.split('@');
  return html`<h1>Write</h1>${names.length ? html`${feedback(env,base,form?.error)}
    <form class="decision compose-form" method="post" action="${base}/compose${query(params)}">
    <fieldset class="from-address"><legend>From</legend><div>
      <input aria-label="From user" name="from_local" required maxlength="254" value="${form?.fromLocal ?? address?.[0] ?? ''}">
      <span aria-hidden="true">@</span><select aria-label="From domain" name="from_domain" required>${options(names,form?.domain ?? address?.[1] ?? '')}</select>
    </div></fieldset>
    <label>To <input name="to" type="email" required maxlength="254" value="${form?.to ?? ''}"></label>
    <label>Subject <input name="subject" required maxlength="300" value="${form?.subject ?? ''}"></label>
    ${sendFields(csrf,form)}<button class="primary">${glyph('send')} Send</button></form>` : inactiveDomains(env,base,true)}`;
}

type Entry = {
  id:string;at:number;kind:string;body_text:string|null;status:string;entities:string|null;body_truncated:number;
  raw_key:string|null;raw_purged:number;domain_id:string;error:string|null;address:string;subject:string;
};
function entryCard(tenant:string,base:string,row:Entry) {
  if (row.kind==='outbound') {
    return html`<section class="draft" aria-label="Outbound message"><div class="message-header"><span class="tab">${glyph('send')} Outbound · ${displayWord(row.status)}</span>
      <span class="message-identity">${row.address} · ${time(row.at)}</span></div><pre>${row.body_text}</pre>
      ${row.error ? html`<code>${row.error}</code>` : ''}
      ${['held','unknown'].includes(row.status) ? html`<p><a href="${base}/queue?open=${row.id}">Open Review</a></p>` : ''}</section>`;
  }
  const entities=JSON.parse(row.entities ?? '{}') as MailEntities;
  const link=base+'/messages/'+row.id;
  const rawAllowed=canReadRaw(tenant,row);
  return envelope(row.subject==='[OTP]' ? otpPlaceholder : row.body_text || (row.status==='ok' ? 'No text body.' : 'Text preview unavailable ('+row.status+').'),html`
    ${row.body_truncated ? html`<p>Body truncated (<code>body_truncated</code>).</p>` : ''}
    ${row.subject==='[OTP]' ? '' : attachmentCards(entities,link,rawAllowed)}
    <p><a href="${link}">Message details</a>${rawAllowed ? html` · <a href="${link}/raw">Download .eml</a>` : ''}</p>`,html`<span class="message-identity">${row.address} · ${time(row.at)}</span>`);
}

export async function auditTimeline(db:D1Database,tenant:string,base:string,threadId?:string) {
  const audit=await db.prepare(`SELECT at,actor,action,thread_id FROM audit_log WHERE tenant_id=?1
    AND (?2 IS NULL OR thread_id=?2) ORDER BY at DESC,id DESC LIMIT 100`).bind(tenant,threadId ?? null)
    .all<{at:number;actor:string;action:string;thread_id:string|null}>();
  return html`<h2>Audit timeline</h2>${audit.results.length ? html`<ul class="activity">${audit.results.map(row=>html`<li>
    ${time(row.at)} · ${row.actor} · ${row.action}
    ${!threadId && row.thread_id ? html` · <a href="${base}/threads/${row.thread_id}">Thread</a>` : ''}</li>`)}</ul>` : html`<p>No audit entries.</p>`}`;
}

async function reader(env:Env,member:Member,base:string,csrf:string,params:URLSearchParams,id:string,form?:SendForm) {
  const tenant=member.tenant_id;
  const path=base+'/threads/'+id+query(params);
  const row=await env.DB.prepare(`SELECT t.subject,t.our_addr,t.counterparty,t.category,t.state,t.tags,t.tainted,t.version,
      t.channel,d.status AS domain_status,(t.state='claimed' AND t.lease_until>=unixepoch()) AS active_lease,
      t.stage,t.next_action,t.followup_due_at,t.lead_url,${identityProjection},
      ${topicProjection} AS topic_list,${attributeProjection} AS attribute_list
      FROM threads t JOIN domains d ON d.tenant_id=t.tenant_id AND d.id=t.domain_id WHERE t.tenant_id=? AND t.id=?`)
    .bind(tenant,id).first<Signals & {subject:string;our_addr:string;counterparty:string;category:string;identity:string;
      version:number;channel:string;domain_status:string;active_lease:number;stage:string|null;
      next_action:string|null;followup_due_at:number|null;lead_url:string|null}>();
  if (!row) return null;
  const [activity,audit]=await Promise.all([
    env.DB.prepare(`SELECT id,received_at AS at,'inbound' AS kind,body_text,parse_status AS status,entities,body_truncated,
      raw_key,raw_purged,domain_id,NULL AS error,from_addr AS address,subject FROM messages WHERE tenant_id=?1 AND thread_id=?2
      UNION ALL SELECT id,created_at,'outbound',body_text,status,NULL,0,NULL,0,domain_id,error,to_addr,subject
      FROM outbound WHERE tenant_id=?1 AND thread_id=?2 ORDER BY at DESC,kind DESC,id DESC LIMIT 100`)
      .bind(tenant,id).all<Entry>(),
    auditTimeline(env.DB,tenant,base,id),
  ]);
  const entries=activity.results.filter(item=>!['rejected','cancelled'].includes(item.status)).reverse();
  const hidden=activity.results.filter(item=>['rejected','cancelled'].includes(item.status));
  const inflight=entries.find(item=>item.kind==='outbound' && ['held','queued','sending','unknown'].includes(item.status));
  const revision=html`<input type="hidden" name="version" value="${row.version}">`;
  const lead=row.lead_url && leadAdminUrl(row.lead_url,env.LEAD_URL_PREFIX);
  return html`<div class="reading-title">${monogram(row.identity)}<div><h1>${row.subject || 'No subject'}</h1>
      <p>${row.our_addr} <span aria-hidden="true">→</span><span class="sr-only"> and </span> ${row.counterparty}</p></div></div>
    <p class="thread-badges"><span class="stamp neutral">${displayWord(row.category)}</span> ${badges(row)}</p>
    <section class="stack mail-messages" aria-label="Conversation">
    ${entries.map((item,index)=>index===entries.length-1 ? entryCard(tenant,base,item) :
      html`<details><summary class="turn-summary">${item.kind==='outbound' ? 'Outbound ('+displayWord(item.status)+')' : item.address} · ${time(item.at)}</summary>
        ${entryCard(tenant,base,item)}</details>`)}
    ${hidden.length ? html`<details><summary>Activity</summary><ul>${hidden.map(item=>html`<li>${time(item.at)} · Outbound · ${item.status}</li>`)}</ul></details>` : ''}
    </section>
    ${member.role==='owner' && row.channel==='email' && row.domain_status==='active' ? html`<section><h2>${glyph('reply')} Reply</h2>
      ${feedback(env,base,form?.error)}
      ${row.active_lease ? html`<p>Agent lease active. Force release in Details.</p>` : ''}
      ${inflight ? html`<p>Draft in progress. ${inflight!==entries.at(-1) && ['held','unknown'].includes(inflight.status) ? html`<a href="${base}/queue?open=${inflight.id}">Open Review</a>` : ''}</p>` : ''}
      <form class="decision" method="post" action="${path}">${revision}<input type="hidden" name="action" value="reply">
        ${sendFields(csrf,form,!!row.tainted,true,!!(row.active_lease || inflight))}<button class="primary" ${row.active_lease || inflight ? html`disabled` : ''}>${glyph('send')} Send</button></form></section>` : ''}
    <details><summary>Details</summary>
      <section><h2>Labels</h2><form class="decision" method="post" action="${path}">${csrfField(csrf)}${revision}
        <label>Category <select name="category">${options(categories,row.category,true)}</select></label>
        <label>Add tags <input name="tags_add" maxlength="500"></label><label>Remove tags <input name="tags_remove" maxlength="500"></label>
        <small class="muted">Comma-separated</small><button name="action" value="label">Save labels</button></form>
      <form class="decision" method="post" action="${path}">${csrfField(csrf)}${revision}
        <label>Topic <select name="topic">${signalOptions(topics,null)}</select></label>
        <label>Rule override <select name="topic_mode"><option value="add">Always show</option>
          <option value="hide">Always hide</option><option value="auto">Use automatic rule</option></select></label>
        <button name="action" value="topic">Save topic rule</button></form></section>
      <section><h2>Follow-up</h2>${row.stage || row.next_action || row.followup_due_at || lead ? html`
        <dl><dt>Stage</dt><dd>${row.stage ?? '—'}</dd><dt>Next action</dt><dd>${row.next_action ?? '—'}</dd>
        <dt>Follow-up due (UTC)</dt><dd>${row.followup_due_at ? time(row.followup_due_at) : '—'}</dd>
        <dt>Lead</dt><dd>${lead ? html`<a href="${lead}">Open lead</a>` : '—'}</dd></dl>` : html`<p>No follow-up recorded.</p>`}</section>
      <section>${audit}</section>
      ${!['resolved','ignored'].includes(row.state) ? html`<section><h2>${glyph('manage')} Manage thread</h2>
        <form class="decision" method="post" action="${path}">${csrfField(csrf)}${revision}
          <label>Reason <input name="reason" required maxlength="500"></label>
          ${row.state==='claimed' ? html`<button name="action" value="force_release">Force release</button>` : ''}
          <p>Close works only when no draft is in progress.</p>
          <button class="danger" name="action" value="close">Close thread</button></form></section>` : ''}
    </details>`;
}
