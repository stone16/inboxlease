import { cleanHeader } from '../shared/safety';
import { csrfField,html } from './html';

export async function threads(db:D1Database,tenant:string,base:string,url:URL,csrf:string,threadId?:string) {
  const param=(name:string)=>url.searchParams.get(name)?.slice(0,254) || null;
  const q=param('q')?.slice(0,100) ?? null;
  const after=param('after') ? Date.parse(param('after')!)/1000 : null;
  const lower=after!==null && Number.isFinite(after) ? after : null;
  const bindings=[tenant,param('domain'),param('state'),param('agent'),q,lower] as const;
  const {results}=await db.prepare(`SELECT t.id,t.subject,t.state,t.last_actor,t.version,d.name,t.counterparty FROM threads t
    JOIN domains d ON d.tenant_id=t.tenant_id AND d.id=t.domain_id
    WHERE t.tenant_id=?1 AND (?2 IS NULL OR d.name=?2) AND (?3 IS NULL OR t.state=?3)
    AND (?4 IS NULL OR t.lease_owner=?4 OR t.last_actor='agent:'||?4 OR EXISTS(
      SELECT 1 FROM audit_log a WHERE a.tenant_id=?1 AND a.thread_id=t.id AND a.actor='agent:'||?4))
    AND (?5 IS NULL OR instr(lower(t.subject||' '||t.counterparty),lower(?5))>0)
    AND (?6 IS NULL OR t.updated_at>=?6) AND (?7 IS NULL OR t.id=?7)
    ORDER BY t.updated_at DESC,t.id DESC LIMIT 100`).bind(...bindings,threadId ?? null).all<Record<string,string>>();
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
  return html`<form method="get" action="${base}/threads">
    ${['domain','state','agent','q','after'].map((key)=>html`<label>${key} <input name="${key}" value="${param(key) ?? ''}" ${key==='after'?'type=date':''}></label>`)}
    <button>Search</button></form><div class="grid"><div class="scroll"><table><thead><tr><th>Subject</th><th>Domain</th><th>State</th><th>Agent</th></tr></thead>
    <tbody>${results.map(row=>html`<tr><td><a href="${base}/threads/${row.id}">${row.subject}</a><br><code>${row.counterparty}</code></td>
    <td>${row.name}</td><td>${row.state}</td><td>${row.last_actor}</td></tr>`)}</tbody></table>
    ${threadId ? html`<form method="post" action="${base}/threads/${threadId}">${csrfField(csrf)}
      <input type="hidden" name="version" value="${results[0].version}">
      <label>Reason <input name="reason" required maxlength="500"></label>
      ${results[0].state==='claimed' ? html`<button name="action" value="force_release">Force release</button>` : ""}
      <button name="action" value="close">Close thread</button></form>` : ""}
    ${activity ? html`<h2>Messages and sends</h2><ul>${activity.results.map(row=>html`<li>${new Date(row.at*1000).toISOString()} ·
    ${row.kind==='inbound' ? html`<a href="${base}/messages/${row.id}">${row.id}</a>` : html`<code>${row.id}</code> · ${row.kind}`}</li>`)}</ul>` : ''}
    </div><section class="scroll"><h2>Audit timeline</h2><table><thead><tr><th>UTC</th><th>Actor</th><th>Action</th></tr></thead>
    <tbody>${audit.results.map(row=>html`<tr><td>${new Date(Number(row.at)*1000).toISOString()}</td><td>${row.actor}</td><td>${row.action}
    ${row.thread_id ? html`<a href="${base}/threads/${row.thread_id}">Thread</a>` : ''}</td></tr>`)}</tbody></table></section></div>`;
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
  return html`<p><a href="${base}/threads/${row.thread_id}">Thread</a> · ${row.parse_status}</p>
    <dl><dt>From</dt><dd>${row.from_name} &lt;${row.from_addr}&gt;</dd><dt>Subject</dt><dd>${row.subject}</dd></dl>
    <pre>${row.body_text}</pre>${allowed ? html`<a href="${base}/messages/${row.id}/raw">Download .eml</a>` : ''}`;
}
