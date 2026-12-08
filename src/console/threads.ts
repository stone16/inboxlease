import PostalMime from 'postal-mime';
import { PREVIEW_PARTS,PREVIEW_SOURCE_BYTES,pngPreview } from '../shared/png-preview';
import { cleanHeader } from '../shared/safety';
import { attachmentCards,canReadRaw,otpPlaceholder,type MailEntities } from './attachments';
import { envelope,html } from './html';

type Message = {
  domain_id:string;thread_id:string;raw_key:string;raw_purged:number;subject:string;from_addr:string;
  from_name:string|null;body_text:string|null;parse_status:string;size_bytes:number;entities:string;
};

async function preview(mail:R2Bucket,row:Message,index:number) {
  if (index>=PREVIEW_PARTS || row.size_bytes>PREVIEW_SOURCE_BYTES || row.parse_status!=='ok') return null;
  const metadata=(JSON.parse(row.entities) as MailEntities).attachments?.[index];
  if (!metadata?.preview || metadata.content_type!=='image/png') return null;
  const object=await mail.get(row.raw_key,{range:{offset:0,length:PREVIEW_SOURCE_BYTES}});
  if (!object) return null;
  if (object.size!==row.size_bytes || object.size>PREVIEW_SOURCE_BYTES) {
    await object.body.cancel();
    return null;
  }
  try {
    const email=await PostalMime.parse(await object.arrayBuffer(),{maxNestingDepth:16,maxHeadersSize:64*1024});
    const part=email.attachments[index];
    const frame=part?.mimeType==='image/png' && pngPreview(part.content);
    if (!frame) return null;
    return new Response(frame.bytes,{headers:{
      'Content-Type':'image/png','Cross-Origin-Resource-Policy':'same-origin',
    }});
  } catch {
    return null;
  }
}

export async function message(env:{DB:D1Database;MAIL:R2Bucket},tenant:string,base:string,id:string,action?:string) {
  const row=await env.DB.prepare(`SELECT domain_id,thread_id,raw_key,raw_purged,subject,from_addr,from_name,body_text,
      parse_status,size_bytes,entities
    FROM messages WHERE tenant_id=? AND id=?`).bind(tenant,id).first<Message>();
  if (!row) return null;
  const allowed=canReadRaw(tenant,row);
  if (action) {
    if (!allowed) return null;
    if (action!=='raw') return preview(env.MAIL,row,Number(action.slice('preview/'.length)));
    const object=await env.MAIL.get(row.raw_key);
    if (!object) return null;
    const filename=(cleanHeader(row.subject).replace(/[\x00-\x1f\x7f/\\]/g,'_').slice(0,120).replace(/[\uD800-\uDFFF]/gu,'_') || 'message')+'.eml';
    const encoded=encodeURIComponent(filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
    return new Response(object.body,{headers:{'Content-Type':'application/octet-stream',
      'Content-Disposition':"attachment; filename=\"message.eml\"; filename*=UTF-8''"+encoded}});
  }
  const link=base+'/messages/'+id;
  return html`<p><a href="${base}/threads/${row.thread_id}">Back to thread</a></p>
    <dl><dt>From</dt><dd>${row.from_name} &lt;${row.from_addr}&gt;</dd><dt>Subject</dt><dd>${row.subject}</dd><dt>Parsing</dt><dd><span class="stamp ${row.parse_status==='ok'?'neutral':'attention'}">${row.parse_status==='ok'?'Parsed':row.parse_status}</span></dd></dl>
    ${row.subject==='[OTP]' ? envelope(otpPlaceholder) : row.body_text ? envelope(row.body_text) : html`<p>No text body.</p>`}
    ${row.subject==='[OTP]' ? '' : attachmentCards(JSON.parse(row.entities) as MailEntities,link,allowed)}
    ${allowed ? html`<a href="${link}/raw">Download .eml</a>` : ''}`;
}
