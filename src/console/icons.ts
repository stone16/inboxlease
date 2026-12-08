import { html } from 'hono/html';

const paths={
  inbox:'M3 5h18v14H3z M3 13h5l2 3h4l2-3h5',
  mail:'M3 5h18v14H3z M3 6l9 7 9-7',
  review:'M5 4h14v16H5z M8 12l3 3 5-6',
  layers:'M4 6h16v4H4z M4 14h16v4H4z',
  tag:'M3 4h9l9 9-8 8-10-10z M7 8h.1',
  write:'M13 5H4v15h15v-9 M10 15l1-4 8-8 3 3-8 8z',
  reply:'M9 5l-6 6 6 6 M3 11h10a7 7 0 0 1 7 7',
  send:'M3 4l18 8-18 8 3-8z M6 12h15',
  manage:'M4 5h16v4H4z M5 9v11h14V9 M10 13h4',
  settings:'M4 6h16 M4 12h16 M4 18h16 M8 4v4 M16 10v4 M11 16v4',
  clip:'M8 13l7-7a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7l9-9 M8 13a1.5 1.5 0 0 0 2 2l7-7',
  image:'M3 4h18v16H3z M3 16l6-6 5 5 3-3 4 4 M16 8h.1',
} as const;
export function glyph(name:keyof typeof paths) {
  return html`<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false"
    fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"
    stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}

export function monogram(identity:string) {
  const address=identity.toLowerCase();
  const local=address.split('@')[0];
  const words=local.match(/[\p{L}\p{N}]+/gu) ?? [];
  const first=Array.from(words[0] ?? '')[0] ?? '?';
  const second=words.length>1 ? Array.from(words[1])[0] : Array.from(words[0] ?? '')[1];
  const tone=[...address].reduce((hash,char)=>(hash*31+(char.codePointAt(0) ?? 0))|0,0)>>>0;
  return html`<span class="monogram tone-${tone%4}" aria-hidden="true">${(first+(second ?? '')).toUpperCase()}</span>`;
}

export function emptyArt(kind:'domain'|'inbox') {
  return html`<svg class="empty-art" viewBox="0 0 144 74" aria-hidden="true" focusable="false"
    stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
    ${kind==='domain' ? html`<path class="art-fill" d="M12 14h51v45H12z M97 18h35v34H97z"/>
      <path fill="none" d="M12 23h51 M19 19h2 M25 19h2 M31 19h2 M21 33h30 M21 40h24 M21 47h18
        M63 36h34 M79 31l5 5-5 5 M104 33h21v11h-21z M104 33l10 7 11-7"/>` :
      html`<path class="art-fill" d="M27 42l12-22h66l12 22v18H27z"/>
      <path fill="none" d="M27 42h27l5 8h26l5-8h27 M54 15l-4-7 M72 12V5 M90 15l4-7 M17 61h7 M120 61h7"/>`}
  </svg>`;
}
