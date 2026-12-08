import { cleanHeader } from '../shared/safety';
import { envelope,html } from './html';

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
