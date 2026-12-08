import { html } from 'hono/html';
import { glyph } from './icons';

export type MailEntities={
  attachments?:{name:string;content_type:string;size:number;inline?:boolean;preview?:boolean}[];
  counters?:{images_removed?:number;remote_images_removed?:number};
};
export function canReadRaw(tenant:string,row:{domain_id:string;raw_key:string|null;raw_purged:number;subject:string}) {
  return row.subject!=='[OTP]' && !row.raw_purged && !!row.raw_key?.startsWith('raw/in/'+tenant+'/'+row.domain_id+'/');
}

export const otpPlaceholder='[OTP available through get_otp]';

export function attachmentCards(entities:MailEntities,link:string,previewAllowed:boolean) {
  const attachments=entities.attachments;
  const count=entities.counters?.remote_images_removed ?? entities.counters?.images_removed ?? 0;
  return html`${attachments?.length ? html`<div class="attachment-group"><h3>Attachments</h3><ul class="attachment-grid">
    ${attachments.map((file,index)=>{
      const image=file.content_type.startsWith('image/');
      const kind=image ? file.inline ? 'Inline image' : 'Image' :
        file.content_type==='application/pdf' ? 'PDF' : 'File';
      return html`<li class="attachment-card">
        <div class="attachment-meta">${glyph(image ? 'image' : 'clip')}<div>
          <strong>${file.name || (image ? 'Unnamed image' : 'Unnamed file')}</strong>
          <small>${kind} · ${file.content_type} · ${file.size.toLocaleString('en-US')} bytes</small>
        </div></div>
        ${previewAllowed && file.preview ? html`<details><summary>Show image preview</summary>
          <img src="${link}/preview/${index}" alt="Preview of ${file.name || 'embedded image'}" loading="lazy" decoding="async">
          <p><a href="${link}/raw">Open original email</a></p></details>` : html`<small>Preview unavailable · kept in original email only when retained</small>`}
      </li>`;
    })}</ul></div>` : ''}
    ${count ? html`<p class="blocked-images">${glyph('image')} ${count} remote ${count===1?'image':'images'} blocked</p>` : ''}`;
}
