import type { Followup } from '../core/lease';
import { cleanHeader,leadAdminUrl } from '../shared/safety';
import { csrfField,displayWord,envelope,html } from './html';

function followup(row:Followup) {
  const link=row.lead_url && leadAdminUrl(row.lead_url);
  if (row.stage===null && row.next_action===null && row.followup_due_at===null && !link) return null;
  return html`<dl class="followup">
    <div><dt>Stage</dt><dd>${row.stage ?? '—'}</dd></div>
    <div><dt>Next action</dt><dd>${row.next_action ?? '—'}</dd></div>
    <div><dt>Follow-up due (UTC)</dt><dd><code>${row.followup_due_at===null ? '—' : new Date(row.followup_due_at*1000).toISOString()}</code></dd></div>
    <div><dt>Lead</dt><dd>${link ? html`<a href="${link}">Open lead</a>` : '—'}</dd></div></dl>`;
}

export async function threads(db:D1Database,tenant:string,base:string,url:URL,csrf:string,threadId?:string) {
  const param=(name:string)=>url.searchParams.get(name)?.slice(0,254) || null;
  const q=param('q')?.slice(0,100) ?? null;
  const after=param('after') ? Date.parse(param('after')!)/1000 : null;
  const lower=after!==null && Number.isFinite(after) ? after : null;
  const bindings=[tenant,param('domain'),param('state'),param('agent'),q,lower] as const;
  const {results}=await db.prepare(`SELECT t.id,t.subject,t.state,t.last_actor,t.version,d.name,t.counterparty,
    t.stage,t.next_action,t.followup_due_at,t.lead_url FROM threads t
    JOIN domains d ON d.tenant_id=t.tenant_id AND d.id=t.domain_id
    WHERE t.tenant_id=?1 AND (?2 IS NULL OR d.name=?2) AND (?3 IS NULL OR t.state=?3)
    AND (?4 IS NULL OR t.lease_owner=?4 OR t.last_actor='agent:'||?4 OR EXISTS(
      SELECT 1 FROM audit_log a WHERE a.tenant_id=?1 AND a.thread_id=t.id AND a.actor='agent:'||?4))
    AND (?5 IS NULL OR instr(lower(t.subject||' '||t.counterparty),lower(?5))>0)
    AND (?6 IS NULL OR t.updated_at>=?6) AND (?7 IS NULL OR t.id=?7)
    ORDER BY t.updated_at DESC,t.id DESC LIMIT 100`).bind(...bindings,threadId ?? null)
    .all<Followup & {id:string;subject:string;state:string;last_actor:string;version:number;name:string;counterparty:string}>();
  if (threadId && !results.length) return null;
  const audit=await db.prepare(`SELECT a.at,a.actor,a.action,a.thread_id,a.target_id FROM audit_log a
    LEFT JOIN domains d ON d.tenant_id=a.tenant_id AND d.id=a.domain_id
    LEFT JOIN threads t ON t.tenant_id=a.tenant_id AND t.id=a.thread_id
    WHERE a.tenant_id=?1 AND (?2 IS NULL OR d.name=?2) AND (?3 IS NULL OR t.state=?3)
    AND (?4 IS NULL OR a.actor='agent:'||?4)
    AND (?5 IS NULL OR instr(lower(a.action||' '||a.actor||' '||coalesce(t.subject,'')),lower(?5))>0)
    AND (?6 IS NULL OR a.at>=?6) AND (?7 IS NULL OR a.thread_id=?7)
    ORDER BY a.at DESC,a.id DESC LIMIT 100`).bind(...bindings,threadId ?? null).all<Record<string,string>>();
  const activity=threadId ? await db.prepare(`SELECT id,received_at AS at,'inbound' AS kind FROM messages WHERE tenant_id=?1 AND thread_id=?2
    UNION ALL SELECT id,created_at,status FROM outbound WHERE tenant_id=?1 AND thread_id=?2 ORDER BY at DESC LIMIT 100`)
    .bind(tenant,threadId).all<{id:string;at:number;kind:string}>() : null;
  const [detail]=results;
  const labels=[['domain','Domain'],['state','State'],['agent','Agent'],['q','Search terms'],['after','Updated on or after']];
  const filtered=labels.some(([key])=>param(key)!==null);
  const body=html`<div class="stack">${threadId ? html`
    <section class="thread-facts">
      <span class="stamp neutral">${displayWord(detail.state)}</span>
      <dl><dt>Domain</dt><dd>${detail.name}</dd><dt>Counterparty</dt><dd><code>${detail.counterparty}</code></dd>
      <dt>Last actor</dt><dd><code>${detail.last_actor}</code></dd></dl></section>
    <section class="followup-detail" aria-labelledby="followup"><h2 id="followup">Follow-up · Read only</h2>
      <p>Updated by an agent through MCP.</p>${followup(detail) ?? html`<p>No follow-up recorded.</p>`}</section>
    <section><h2>Messages and sends</h2>${activity?.results.length ? html`<ul class="activity">${activity.results.map(row=>html`<li><code>${new Date(row.at*1000).toISOString()}</code> ·
        ${row.kind==='inbound' ? html`<a href="${base}/messages/${row.id}">${row.id}</a>` : html`<code>${row.id}</code> · ${row.kind}`}</li>`)}</ul>`
      : html`<p class="empty">No messages or sends.</p>`}</section>`
    : html`<details class="filter-panel" ${filtered ? html`open` : ''}><summary>Filters</summary>
      <form class="filters" method="get" action="${base}/threads">
      ${labels.map(([key,label])=>html`<label>${label} <input name="${key}" value="${param(key) ?? ''}" type="${key==='after'?'date':'text'}"></label>`)}
      <div class="filter-actions"><button class="primary">Search</button>${filtered ? html`<a href="${base}/threads">Clear filters</a>` : ''}</div></form></details>
    <section aria-label="Thread results">
      <div class="section-heading"><h2>Thread list</h2><a href="#audit">Audit timeline</a></div>
      ${results.length ? html`<table class="thread-table" role="table"><thead><tr role="row"><th role="columnheader">Subject</th><th role="columnheader">State</th><th role="columnheader">Domain</th><th role="columnheader">Agent</th><th role="columnheader">Follow-up</th></tr></thead>
        <tbody>${results.map(row=>html`<tr role="row"><td role="cell" data-label="Subject"><div><a href="${base}/threads/${row.id}">${row.subject || 'No subject'}</a><br><code>${row.counterparty}</code></div></td>
          <td role="cell" data-label="State"><span class="stamp neutral">${displayWord(row.state)}</span></td><td role="cell" data-label="Domain">${row.name}</td>
          <td role="cell" data-label="Agent"><code>${row.last_actor}</code></td><td role="cell" data-label="Follow-up">${followup(row) ?? '—'}</td></tr>`)}</tbody></table>
        ${results.length===100 ? html`<p>Up to 100 threads shown.</p>` : ''}`
        : html`<p class="empty">${filtered ? 'No threads match these filters.' : 'No threads yet. Incoming mail will appear here.'}</p>`}</section>`}
    <section aria-labelledby="audit"><h2 id="audit" tabindex="-1">Audit timeline</h2>
    ${audit.results.length ? html`<table role="table"><thead><tr role="row"><th role="columnheader">UTC</th><th role="columnheader">Actor</th><th role="columnheader">Action</th></tr></thead>
      <tbody>${audit.results.map(row=>html`<tr role="row"><td role="cell" data-label="UTC"><code>${new Date(Number(row.at)*1000).toISOString()}</code></td>
      <td role="cell" data-label="Actor"><code>${row.actor}</code></td><td role="cell" data-label="Action"><div>${row.action}
      ${row.thread_id ? html`<a href="${base}/threads/${row.thread_id}">Thread</a>` : ''}</div></td></tr>`)}</tbody></table>
      ${audit.results.length===100 ? html`<p>Up to 100 audit entries shown.</p>` : ''}` : html`<p>No audit entries.</p>`}
    </section>
    ${threadId && !['resolved','ignored'].includes(detail.state) ? html`<section class="manage">
      <h2>Manage thread</h2>
      <form class="decision" method="post" action="${base}/threads/${threadId}">${csrfField(csrf)}
        <input type="hidden" name="version" value="${detail.version}">
        <label>Reason (required) <input name="reason" required maxlength="500"></label>
        ${detail.state==='claimed' ? html`<p>Ends the current lease.</p><button name="action" value="force_release">Force release</button>` : ''}
        <p>Close works only when no draft for this thread is held, queued, sending or unknown.</p>
        <button class="danger" name="action" value="close">Close thread</button>
      </form></section>` : ''}</div>`;
  return {title:threadId ? (detail.subject || 'No subject') : 'Threads',body};
}

export async function message(env:{DB:D1Database;MAIL:R2Bucket},tenant:string,base:string,id:string,raw:boolean) {
  const row=await env.DB.prepare(`SELECT id,domain_id,thread_id,raw_key,raw_purged,subject,from_addr,from_name,body_text,parse_status,received_at
    FROM messages WHERE tenant_id=? AND id=?`).bind(tenant,id).first<Record<string,string|number>>();
  if (!row) return null;
  const prefix='raw/in/'+tenant+'/'+row.domain_id+'/';
  const allowed=Number(row.raw_purged)===0 && String(row.raw_key).startsWith(prefix);
  if (raw) {
    if (!allowed) return null;
    const object=await env.MAIL.get(String(row.raw_key));
    if (!object) return null;
    const filename=(cleanHeader(String(row.subject)).replace(/[\x00-\x1f\x7f/\\]/g,'_').slice(0,120).replace(/[\uD800-\uDFFF]/gu,'_') || 'message')+'.eml';
    const encoded=encodeURIComponent(filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
    return new Response(object.body,{headers:{'Content-Type':'application/octet-stream',
      'Content-Disposition':"attachment; filename=\"message.eml\"; filename*=UTF-8''"+encoded}});
  }
  return html`<p><a href="${base}/threads/${row.thread_id}">Back to thread</a></p>
    <dl><dt>From</dt><dd>${row.from_name} &lt;${row.from_addr}&gt;</dd><dt>Subject</dt><dd>${row.subject}</dd><dt>Parsing</dt><dd><span class="stamp ${row.parse_status==='ok'?'neutral':'attention'}">${row.parse_status==='ok'?'Parsed':row.parse_status}</span></dd></dl>
    ${row.body_text ? envelope(String(row.body_text)) : html`<p>No text body.</p>`}${allowed ? html`<a href="${base}/messages/${row.id}/raw">Download .eml</a>` : ''}`;
}
