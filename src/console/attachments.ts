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

function sizeLabel(bytes:number) {
  if (bytes<1024) return bytes+' B';
  const mb=bytes>=1024**2;
  return (bytes/(mb ? 1024**2 : 1024)).toLocaleString('en-US',{maximumFractionDigits:1})+(mb ? ' MB' : ' KB');
}

export function attachmentCards(entities:MailEntities,link:string,previewAllowed:boolean) {
  const attachments=entities.attachments;
  const fileTypes:Record<string,string>={
    'image/png':'PNG','image/jpeg':'JPEG','image/gif':'GIF','image/webp':'WebP','image/svg+xml':'SVG','application/pdf':'PDF',
  };
  const remote=entities.counters?.remote_images_removed;
  const removed=entities.counters?.images_removed ?? 0;
  const note=remote===undefined ? removed>0 && (removed===1 ? '1 HTML image removed' : removed+' HTML images removed') :
    remote>0 && (remote===1 ? '1 remote image blocked' : remote+' remote images blocked');
  return html`${attachments?.length ? html`<div class="attachment-group"><h3>Attachments</h3><ul class="attachment-grid">
    ${attachments.map((file,index)=>{
      const image=file.content_type.startsWith('image/');
      const type=Object.hasOwn(fileTypes,file.content_type) ? fileTypes[file.content_type] : file.content_type;
      const kind=(image && file.inline ? 'Inline ' : '')+type;
      return html`<li class="attachment-card">
        <div class="attachment-meta">${glyph(image ? 'image' : 'clip')}<div>
          <strong>${file.name || (image ? 'Unnamed image' : 'Unnamed file')}</strong>
          <small>${kind} · ${sizeLabel(file.size)}</small>
        </div></div>
        ${previewAllowed && file.preview ? html`<details><summary>Show image preview</summary>
          <img src="${link}/preview/${index}" alt="Preview of ${file.name || 'embedded image'}" loading="lazy" decoding="async">
        </details>` : html`<small>Preview unavailable</small>`}
      </li>`;
    })}</ul></div>` : ''}
    ${note ? html`<p class="blocked-images">${glyph('image')} ${note}</p>` : ''}`;
}
