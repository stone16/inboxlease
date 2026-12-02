import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import type { Member } from '../auth/identity';

const css=`
:root{color-scheme:light dark;--line:#858585;--risk:#ac182a;--warn:#765000}
@media(prefers-color-scheme:dark){:root{--risk:#ff929e;--warn:#ffd27a}}
body{margin:0;font:13px/20px system-ui,sans-serif;color:CanvasText;background:Canvas}
header,nav,main{padding:8px 16px}header,nav{border-bottom:1px solid var(--line)}
nav a{margin-right:16px}a{color:LinkText}h1,h2{margin:8px 0;font-size:16px}
table{width:100%;border-collapse:collapse;text-align:left}th,td{padding:4px 8px;border-bottom:1px solid var(--line);vertical-align:top}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}.grid>*{min-width:0}
.scroll{overflow:auto}.risk{color:var(--risk);font-weight:700}.held{color:var(--warn)}
pre,code{font-family:ui-monospace,monospace;overflow-wrap:anywhere}pre{white-space:pre-wrap}
textarea{width:100%;box-sizing:border-box}input,select,button,textarea{font:inherit;margin:2px}
form{margin:4px 0}.inline{display:inline}.copy{user-select:all;border:1px solid var(--line);padding:8px}
@media(max-width:760px){.grid{grid-template-columns:1fr}}
`;
export {html};
export const csrfField=(csrf:string)=>html`<input type="hidden" name="csrf" value="${csrf}">`;
export async function page(title:string,content:HtmlEscapedString|Promise<HtmlEscapedString>,csrf:string,member?:Member,magic=true) {
  const base=member ? '/t/'+member.slug+'/console' : '';
  return new Response(String(await html`<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · inboxlease</title>
  <style>${css}</style><header><strong>inboxlease</strong> ${member?.slug ?? ''}
  ${member && magic ? html`<form class="inline" action="/auth/logout" method="post">${csrfField(csrf)}<button>Sign out</button>
    <button name="all" value="yes">Sign out all devices</button></form>` : ''}
  </header>${member ? html`<nav><a href="${base}/queue">Queue</a><a href="${base}/threads">Threads</a>
  ${member.role==='owner' ? html`<a href="${base}/agents">Agents</a><a href="${base}/domains">Domains</a>` : ''}</nav>` : ''}
  <main><h1>${title}</h1>${content}</main></html>`),{headers:{'Content-Type':'text/html; charset=utf-8'}});
}
export function redirect(path:string) {
  return new Response(null,{status:303,headers:{Location:path}});
}
