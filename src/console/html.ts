import { html,raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import type { Member } from '../auth/identity';

const css=`
:root{color-scheme:light dark;--il-bg:#F6F7F7;--il-ink:#14181B;--il-card:#FFF;--il-muted:#EEF1F2;--il-meta:#4E5860;--il-primary:#0B6B4D;--il-on-primary:#FFF;--il-risk:#B4231B;--il-risk-bg:#FCEDEC;--il-warning:#7A4E00;--il-warning-bg:#FDF4E2;--il-line:#D3D9DD;--il-input:#76828A}
@media(prefers-color-scheme:dark){:root{--il-bg:#101417;--il-ink:#E7ECEA;--il-card:#171C20;--il-muted:#1E252A;--il-meta:#A3AFAB;--il-primary:#62D6A4;--il-on-primary:#06261A;--il-risk:#FF8D84;--il-risk-bg:#3A1714;--il-warning:#F0C060;--il-warning-bg:#33270D;--il-line:#2F3A41;--il-input:#6F7D86}}
*{box-sizing:border-box}
html{scroll-padding-block:16px}
:where(a,button,input,select,textarea,summary,#main,#review,#queue-list){scroll-margin-block:16px}
.skip{position:absolute;clip-path:inset(50%);z-index:1;background:var(--il-card);padding:6px 12px}
.skip:focus{clip-path:none;inset:8px auto auto 16px}
.session{margin-inline-start:auto}.session summary{margin:0}.session form{margin-top:8px}
body{margin:0;font:14px/20px system-ui,-apple-system,"Segoe UI","PingFang SC","Hiragino Sans","Noto Sans CJK SC",sans-serif;color:var(--il-ink);background:var(--il-bg);overflow-wrap:break-word}
header,nav,main{max-width:1280px;margin-inline:auto;padding:12px 16px}header,nav{border-bottom:1px solid var(--il-line)}
header{display:flex;align-items:center;flex-wrap:wrap;gap:8px 16px}header form{margin:0 auto 0 0}
nav{display:flex;flex-wrap:wrap;gap:8px 16px}a{color:inherit;text-underline-offset:3px;display:inline-block;min-height:24px;padding-block:2px}
h1{font-size:20px;line-height:28px}h2{font-size:16px;line-height:24px}h1,h2{font-weight:650;margin:0 0 12px}
p{max-width:72ch;margin:8px 0}main{padding-block:24px}
table{width:100%;border-collapse:collapse;text-align:left;background:var(--il-card)}th,td{padding:8px 12px;border-bottom:1px solid var(--il-line);vertical-align:top}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:24px}.grid>*{min-width:0}
.queue{grid-template-columns:minmax(0,3fr) minmax(320px,2fr)}
.queue:has(.queue-list:only-child){grid-template-columns:minmax(0,1fr)}
.review-heading{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;column-gap:12px}
.review-heading h2{min-width:0;margin-block-end:0}.review-heading a{color:var(--il-meta)}
.telemetry{margin-block:12px 6px;color:var(--il-meta)}
.review-meta{margin-block:6px 10px}.review-meta div{display:flex;gap:4px 8px;flex-wrap:wrap}
.review-meta.recipient{grid-template-columns:1fr}
.review-meta:not(.recipient),.review-meta:not(.recipient) code{font-size:12px}
.queue-list ul{list-style:none;padding:0;margin:0;background:var(--il-card)}
.queue-list a{display:block;padding:10px 12px;border-bottom:1px solid var(--il-line);border-inline-start:3px solid transparent;text-decoration:none}
.queue-list a strong{text-decoration:underline;text-underline-offset:3px}
.queue-list a:hover,.queue-list a[aria-current=true]{background:var(--il-muted)}
.queue-list a[aria-current=true]{border-inline-start-color:var(--il-primary)}
pre,code,.tab{font:13px/20px ui-monospace,"SF Mono",Menlo,Consolas,"Noto Sans Mono CJK SC",monospace;overflow-wrap:anywhere}pre{white-space:pre-wrap;margin:8px 0 0}
.envelope,.draft,.secret{max-width:72ch;margin:12px 0;padding:12px;border-radius:4px;background:var(--il-card);border:1px solid var(--il-input)}
.envelope{border:1px dashed var(--il-warning)}.secret{background:var(--il-warning-bg)}
.draft .tab{border:1px solid var(--il-input)}
.tab{display:inline-block;border-radius:4px;padding:2px 6px;font-size:11px;line-height:16px;font-weight:650;letter-spacing:.06em;text-transform:uppercase;background:var(--il-muted);color:var(--il-ink)}
.envelope-label{display:flex;justify-content:space-between;align-items:center;gap:4px 8px;flex-wrap:wrap}
.envelope .tab{background:var(--il-warning);color:var(--il-card)}
.stamp{display:inline-block;padding:2px 6px;border-radius:4px;margin-block:2px;font-size:12px;line-height:16px}
.stamp code{font-size:12px;line-height:16px}.neutral{color:var(--il-meta);background:var(--il-muted)}.risk{color:var(--il-risk);background:var(--il-risk-bg)}.attention{color:var(--il-warning);background:var(--il-warning-bg)}
.filters{display:grid;grid-template-columns:repeat(5,minmax(0,1fr)) auto;gap:8px 12px;align-items:end;margin-bottom:16px}
.filters label{margin:0}.filters input{width:100%;min-width:0}
td:is([data-label=Domain],[data-label=Subject]),.agents-table td[data-label=Agent]{overflow-wrap:anywhere}
label{display:block;margin:6px 0}label:has(input[type=checkbox]){min-height:24px}
input,select,button,textarea{font:inherit;color:inherit;background:var(--il-card);border:1px solid var(--il-input);border-radius:4px;max-width:100%}
input:not([type=checkbox],[type=hidden]),select,textarea{display:block;min-height:36px;padding:6px 8px;margin-top:4px}
input[type=checkbox]{width:24px;height:24px;vertical-align:middle;accent-color:var(--il-primary)}
textarea{width:100%;max-width:72ch}button{min-height:36px;padding:6px 14px;cursor:pointer}
a.btn-secondary{font:inherit;color:inherit;background:var(--il-card);border:1px solid var(--il-input);border-radius:4px;min-height:36px;padding:6px 14px;text-decoration:none;text-align:center}
a.btn-secondary:hover,button:hover{background:var(--il-muted)}button.primary{background:var(--il-primary);color:var(--il-on-primary);border-color:var(--il-primary)}
button.primary:hover,button.primary:active{background:var(--il-ink);color:var(--il-bg)}
button.danger,.problem h1{color:var(--il-risk)}
:focus-visible{outline:2px solid var(--il-primary);outline-offset:2px}
:user-invalid{background:var(--il-risk-bg)}.decision{border-top:1px solid var(--il-line);margin-top:12px;padding-block:8px}
.decision-actions{display:flex;flex-wrap:wrap;gap:8px;margin-block-start:8px}
.agents-table th,.agents-table .fixed-cell,.agents-table button{white-space:nowrap;overflow-wrap:normal}
.agents-table form{margin:0}
.original:not([open]){background:var(--il-card);border:1px solid var(--il-input);border-radius:4px;padding:2px 8px}
.original>summary{margin-top:0}
summary{min-height:24px;cursor:pointer;margin-top:8px}
.copy{user-select:all;border:1px solid var(--il-line);padding:8px}.secret .copy{border:0;padding:0}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 12px}dt{color:var(--il-meta)}dd{margin:0;min-width:0}
@media(max-width:1023px){.filters{grid-template-columns:repeat(3,minmax(0,1fr))}.grid,.queue{grid-template-columns:minmax(0,1fr)}.decision button,.decision .btn-secondary{min-height:44px}}
@media(max-width:639px){
  .filters{grid-template-columns:minmax(0,1fr)}
  header{padding-block:6px}nav{padding-block:0;gap:4px 14px}nav a{display:grid;align-items:center;min-height:44px}
  main{padding-block:12px}h1{margin-bottom:6px}
  input,select,textarea{font-size:16px}
  .review-meta{grid-template-columns:1fr}
  .review-heading{row-gap:2px}
  .queue .envelope,.queue .draft{margin-block:6px;padding:6px 8px}
  .queue .envelope pre,.queue .draft pre{line-height:17px;margin-top:6px}
  .decision{margin-top:8px;padding-block:6px}
  .decision-actions{display:grid}
  .decision button,.decision a.btn-secondary,.decision input:not([type=checkbox],[type=hidden]){width:100%}
  table,tbody,tr,td{display:block}thead{position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%)}
  table tr{padding:8px 0;border-bottom:1px solid var(--il-line)}
  table td{border:0;display:grid;grid-template-columns:minmax(5rem,1fr) minmax(0,2fr);gap:8px;padding:4px 8px}
  table td::before{content:attr(data-label);color:var(--il-meta)}
}
@media(forced-colors:active){.queue-list a[aria-current=true]{border-inline-start-color:Highlight}.stamp,.tab{border:1px solid CanvasText}button.primary{border:2px solid ButtonText;font-weight:650}:focus-visible{outline-color:Highlight}}
`;
export {html};
export function displayWord(value:string) {
  return value[0].toUpperCase()+value.slice(1).replaceAll('_',' ');
}
export const csrfField=(csrf:string)=>html`<input type="hidden" name="csrf" value="${csrf}">`;
export async function page(title:string,content:HtmlEscapedString|Promise<HtmlEscapedString>,csrf:string,member?:Member,magic=true,status=200) {
  const base=member ? '/t/'+member.slug+'/console' : '';
  return new Response(String(await html`<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · InboxLease</title>
  <style>${raw(css)}</style><a class="skip" href="#main">Skip to content</a><header><strong>InboxLease</strong> ${member ? html`<span>Workspace <code>${member.slug}</code></span>` : ''}
  ${member && magic ? html`<details class="session"><summary>Session</summary><form action="/auth/logout" method="post">${csrfField(csrf)}<button>Sign out</button>
    <button name="all" value="yes">Sign out all devices</button></form></details>` : ''}
  </header>${member ? html`<nav><a href="${base}/queue">Queue</a><a href="${base}/threads">Threads</a>
  ${member.role==='owner' ? html`<a href="${base}/agents">Agents</a><a href="${base}/domains">Domains</a>` : ''}</nav>` : ''}
  <main id="main" tabindex="-1" class="${status>=400?'problem':''}"><h1>${title}</h1>${content}</main></html>`),{status,headers:{'Content-Type':'text/html; charset=utf-8'}});
}
export function redirect(path:string) {
  return new Response(null,{status:303,headers:{Location:path}});
}

export function envelope(body:string,details?:HtmlEscapedString|Promise<HtmlEscapedString>,messageLink?:string) {
  return html`<section class="envelope" aria-label="External email, untrusted">
    <div class="envelope-label"><span class="tab">External email · Untrusted</span>
    ${messageLink ? html`<a href="${messageLink}">Latest inbound</a>` : ''}</div><pre>${body}</pre>${details ?? ''}</section>`;
}

export function problem(status:number,title:string,copy:string,path='/',link='Go to start',csrf='',member?:Member,magic=true,code?:string) {
  return page(title,html`<p>${copy} ${code ? html`<code>${code}</code>` : ''}</p><a href="${path}">${link}</a>`,csrf,member,magic,status);
}
