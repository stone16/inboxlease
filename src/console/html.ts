import { glyph } from './icons';
import { html,raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import type { Member } from '../auth/identity';

const css=`
:root{color-scheme:light dark;--il-bg:#F6F7F7;--il-ink:#14181B;--il-card:#FFF;--il-muted:#EEF1F2;--il-meta:#4E5860;--il-primary:#0B6B4D;--il-on-primary:#FFF;--il-risk:#B4231B;--il-risk-bg:#FCEDEC;--il-warning:#7A4E00;--il-warning-bg:#FDF4E2;--il-line:#D3D9DD;--il-input:#76828A}
@media(prefers-color-scheme:dark){:root{--il-bg:#101417;--il-ink:#E7ECEA;--il-card:#171C20;--il-muted:#1E252A;--il-meta:#A3AFAB;--il-primary:#62D6A4;--il-on-primary:#101417;--il-risk:#FF8D84;--il-risk-bg:#3A1714;--il-warning:#F0C060;--il-warning-bg:#33270D;--il-line:#2F3A41;--il-input:#6F7D86}}
*{box-sizing:border-box}
html{scroll-padding-block:16px}
:where(a,button,input,select,textarea,summary,#main,#review,#queue-list){scroll-margin-block:16px}
.skip{position:absolute;clip-path:inset(50%);z-index:1;background:var(--il-card);padding:6px 12px}
.skip:focus{clip-path:none;inset:8px auto auto 16px}
.session{margin-inline-start:auto}.session summary{margin:0}.session form{margin-top:8px}
body{margin:0;font:1rem/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC","Hiragino Sans","Noto Sans CJK SC",sans-serif;color:var(--il-ink);background:var(--il-bg);overflow-wrap:break-word}
header,nav,main{max-width:80rem;margin-inline:auto;padding:12px 24px}
header,nav{border-bottom:1px solid var(--il-line)}
header{display:flex;align-items:center;flex-wrap:wrap;gap:8px 24px}
.brand{display:inline-flex;align-items:center;gap:8px;font-weight:700}
.brand::before{content:"";width:8px;height:8px;background:var(--il-primary);transform:rotate(45deg)}
.workspace{color:var(--il-meta);font-size:.875rem}
nav{display:flex;flex-wrap:wrap;gap:4px 24px;padding-block:0}
nav a{border-block-end:2px solid transparent;padding-block:8px;text-decoration:none}
nav a:hover{text-decoration:underline}
nav a[aria-current]{border-block-end-color:var(--il-primary);font-weight:650}
a{color:inherit;text-underline-offset:3px;display:inline-block;min-height:24px;padding-block:2px}
a:hover{color:var(--il-primary)}
h1,h2,h3{font-weight:650;line-height:1.2;margin:0 0 12px;overflow-wrap:anywhere}
h1{font-size:1.5rem}h2{font-size:1.125rem}h3{font-size:1rem}
p{max-width:72ch;margin:8px 0}main{padding-block:16px}
main > .back{margin-bottom:8px}
.stack > * + *,main > .stack + *,main > .result-section + *{margin-block-start:24px}
.section-heading{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 16px;justify-content:space-between}
.section-heading h2{margin:0}
.section-heading{margin-block-end:8px}
.result-section{margin-block:24px}
.empty,.problem .recovery,.workspaces li{background:var(--il-card);border:1px solid var(--il-line);padding:12px 16px}
.empty{margin:0}
.workspaces{list-style:none;margin:0;padding:0;display:grid;gap:8px;max-width:44rem}
.workspaces li{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;justify-content:space-between}
.workspaces small{color:var(--il-meta)}
.auth-form,.agent-form,.manage{max-width:38rem}
.auth-form input,.agent-form :is(input:not([type=checkbox]),select),.manage input{width:100%}
.auth-form button,.agent-form button,.manage button{margin-top:8px}
.thread-facts{display:flex;gap:8px 24px;flex-wrap:wrap;align-items:start}
.thread-facts dl{margin:2px 0}
dl.followup{grid-template-columns:minmax(0,1fr);gap:8px 16px;margin:0}
.followup div{min-width:0;overflow-wrap:anywhere}
.followup dt{font-size:.875rem}
.followup dd{margin:0}
.followup-detail{background:var(--il-card);border-block:1px solid var(--il-line);padding:16px}
.followup-detail dl.followup{grid-template-columns:repeat(4,minmax(0,1fr))}
.followup-detail p{color:var(--il-meta);margin:0 0 12px}
.thread-table td[data-label=Subject]{width:32%}
.thread-table td[data-label=Follow-up]{width:30%}
.activity{padding:0;list-style:none;margin:0;background:var(--il-card)}
.activity li{padding:8px 12px;border-bottom:1px solid var(--il-line)}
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
.queue-list a:hover strong,.queue-list a:focus-visible strong{text-decoration:underline;text-underline-offset:3px}
.queue-list a:hover,.queue-list a[aria-current=true]{background:var(--il-muted)}
.queue-list a[aria-current=true]{border-inline-start-color:var(--il-primary)}
pre,code,.tab{font:.875rem/1.45 ui-monospace,"SF Mono",Menlo,Consolas,"Liberation Mono","Noto Sans Mono CJK SC",monospace;overflow-wrap:anywhere}pre{white-space:pre-wrap;margin:8px 0 0}
.envelope,.draft,.secret{max-width:72ch;margin:12px 0;padding:12px;border-radius:4px;background:var(--il-card);border:1px solid var(--il-input)}
.envelope{border:1px dashed var(--il-warning)}.secret{background:var(--il-warning-bg)}
.review-heading h2{overflow-wrap:anywhere}
.draft .tab{border:1px solid var(--il-input)}
.tab{display:inline-block;border-radius:4px;padding:2px 6px;font-size:11px;line-height:16px;font-weight:650;letter-spacing:.06em;text-transform:uppercase;background:var(--il-muted);color:var(--il-ink)}
.envelope-label{display:flex;justify-content:space-between;align-items:center;gap:4px 8px;flex-wrap:wrap}
.envelope .tab{background:var(--il-warning);color:var(--il-card)}
.stamp{display:inline-block;padding:2px 6px;border-radius:4px;margin-block:2px;font-size:12px;line-height:16px}
.stamp code{font-size:12px;line-height:16px}.neutral{color:var(--il-meta);background:var(--il-muted)}.risk{color:var(--il-risk);background:var(--il-risk-bg)}.attention{color:var(--il-warning);background:var(--il-warning-bg)}
.filter-panel{border-block-end:1px solid var(--il-line);padding-block-end:8px}
.filter-panel summary{font-weight:650;cursor:pointer}
.filter-selection{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--il-meta);font-size:.8125rem;font-weight:400;margin-inline-start:1.1em}
.filters{display:grid;grid-template-columns:repeat(5,minmax(0,1fr)) auto;gap:8px 12px;align-items:end;margin:8px 0}
.filter-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.filters label{margin:0}.filters input{width:100%;min-width:0}
td:is([data-label=Domain],[data-label=Subject]),.agents-table td[data-label=Agent]{overflow-wrap:anywhere}
label{display:block;margin:6px 0;font-size:.875rem}label:has(input[type=checkbox]){display:flex;align-items:center;gap:8px;min-height:32px}
input,select,button,textarea{font:inherit;color:inherit;background:var(--il-card);border:1px solid var(--il-input);border-radius:4px;max-width:100%}
input:not([type=checkbox],[type=hidden]),select,textarea{display:block;min-height:36px;padding:6px 8px;margin-top:4px}
input[type=checkbox]{flex:none;width:24px;height:24px;margin:0;accent-color:var(--il-primary)}
textarea{width:100%}button{min-height:36px;padding:6px 14px;cursor:pointer}
a.btn-secondary{font:inherit;color:inherit;background:var(--il-card);border:1px solid var(--il-input);border-radius:4px;min-height:36px;padding:6px 14px;text-decoration:none;text-align:center}
a.btn-secondary:hover,button:hover{background:var(--il-muted)}button.primary{background:var(--il-primary);color:var(--il-on-primary);border-color:var(--il-primary)}
button.primary:hover,button.primary:active{background:var(--il-ink);color:var(--il-bg)}
button:disabled{cursor:default;opacity:.65}
button.danger,.problem h1{color:var(--il-risk)}
:focus-visible{outline:2px solid var(--il-primary);outline-offset:2px}
:user-invalid{background:var(--il-risk-bg)}.decision{width:100%;max-width:72ch;border-top:1px solid var(--il-line);margin-top:12px;padding-block:8px}
.decision-actions{display:flex;flex-wrap:wrap;gap:8px;margin-block-start:8px}
.agents-table th,.agents-table .fixed-cell,.agents-table button{white-space:nowrap;overflow-wrap:normal}
.agents-table form{margin:0}
.scopes{margin:0;padding:0;list-style:none}
.scopes small{color:var(--il-meta)}
.agent-form fieldset{border:1px solid var(--il-input);border-radius:4px;margin:12px 0;padding:4px 12px}
.original{width:100%;max-width:72ch;background:var(--il-card);border:1px solid var(--il-input);border-radius:4px;padding:2px 8px}
.original>summary{margin-top:0}
summary{min-height:24px;cursor:pointer;margin-top:8px}
.copy{user-select:all;border:1px solid var(--il-line);padding:8px}.secret .copy{border:0;padding:0}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 12px}dt{color:var(--il-meta)}dd{margin:0;min-width:0}
@media(max-width:64rem){
  .filters{grid-template-columns:repeat(3,minmax(0,1fr))}
  .grid,.queue{grid-template-columns:minmax(0,1fr)}
  .followup-detail dl.followup{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media(max-width:47.99rem){
  header,nav,main{padding-inline:16px}
  header{padding-block:4px;column-gap:12px}
  nav{gap:2px 14px}nav a{display:flex;align-items:center;gap:4px;min-height:44px}
  main{padding-block:16px}
  h1{font-size:1.5rem;margin-bottom:8px}
  .session summary,main a:not(.skip),button,summary,label:has(input[type=checkbox]){min-height:44px}
  main a:not(.skip){align-content:center}
  .filters{grid-template-columns:minmax(0,1fr)}
  input,select,textarea{font-size:1rem}
  .review-meta,.followup-detail dl.followup{grid-template-columns:minmax(0,1fr)}
  .review-heading{row-gap:0}
  .queue .envelope,.queue .draft{margin-block:6px;padding:6px 8px}
  .queue .envelope pre,.queue .draft pre{margin-top:6px}
  .queue textarea{min-block-size:5rem;block-size:5rem;resize:vertical}
  .decision{margin-top:8px;padding-block:6px}
  .decision-actions{display:grid}
  .decision button,.decision a.btn-secondary,.decision input:not([type=checkbox],[type=hidden]){width:100%}
  table,tbody,tr,td{display:block}
  thead{position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%)}
  thead th{width:1px;max-width:1px;padding:0;overflow:hidden}
  table tr{padding:8px 0;border-bottom:1px solid var(--il-line)}
  table td{border:0;display:grid;grid-template-columns:minmax(5rem,1fr) minmax(0,2fr);gap:4px 8px;padding:4px 12px}
  table td::before{content:attr(data-label);color:var(--il-meta);font-size:.875rem}
  .thread-table td[data-label]{width:auto}
  .thread-table :is(td[data-label=Subject],td[data-label=Follow-up]),td[data-label=UTC]{grid-template-columns:minmax(0,1fr)}
  .thread-table td[data-label=Subject]::before{content:none}
  td .stamp{justify-self:start}
}
@media(forced-colors:active){
  .brand::before{border:1px solid CanvasText}
  nav a:not([aria-current]){border-block-end-style:none;padding-block-end:10px}
  nav a[aria-current]{border-block-end-color:Highlight}
  .queue-list a[aria-current=true]{border-inline-start-color:Highlight}
  .stamp,.tab{border:1px solid CanvasText}
  button.primary{border:2px solid ButtonText;font-weight:650}
  :focus-visible{outline-color:Highlight}
}
.mail-layout{display:grid;gap:16px}
.mail-layout>section,.mail-layout>aside{min-width:0;overflow-wrap:anywhere}
.mailboxes ul,.mail-rows{list-style:none;padding:0}
.mailboxes ul{margin-block:4px 10px}
.mailboxes h2{margin:12px 0 3px;font-size:.875rem}
.mailboxes a:not(.write-link){font-size:.875rem}
.mail-rows li{display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px;align-items:start;border-block-end:1px solid var(--il-line);padding:10px;background:var(--il-card)}
.mail-row-meta{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 8px;font-size:.8125rem;color:var(--il-meta)}
.mail-row-meta time{white-space:nowrap}
.glyph{display:inline-block;width:1em;height:1em;vertical-align:-.15em;flex:none}
.monogram{display:grid;place-items:center;flex:none;width:2rem;height:2rem;border:1px solid var(--il-line);border-radius:50%;
  color:var(--il-ink);background:var(--il-muted);font-size:.75rem;font-weight:700;letter-spacing:.02em}
.monogram.tone-1{background:color-mix(in srgb,var(--il-primary) 15%,var(--il-card))}
.monogram.tone-2{background:var(--il-warning-bg)}
.monogram.tone-3{background:color-mix(in srgb,var(--il-ink) 12%,var(--il-card))}
.reading-title{display:flex;align-items:flex-start;gap:12px}
.reading-title .monogram{width:2.6rem;height:2.6rem}
.reading-title h1{margin-bottom:4px}
.reading-title p{margin-block:0}
.thread-badges{display:flex;gap:2px 5px;flex-wrap:wrap}
.stamp.topic{color:var(--il-primary);background:color-mix(in srgb,var(--il-primary) 9%,var(--il-card))}
.mail-empty{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.mail-empty>div{flex:1 1 12rem}
.empty-art{width:7rem;flex:none;color:var(--il-primary)}
.art-fill{fill:var(--il-muted)}
.attachment-group{margin-top:14px}
.attachment-group h3{font-size:.9rem;margin-bottom:6px}
.attachment-grid{list-style:none;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));align-items:start;gap:8px;padding:0;margin:0}
.attachment-card{background:var(--il-bg);border:1px solid var(--il-line);border-radius:4px;padding:8px}
.attachment-meta{display:flex;gap:8px;align-items:start}
.attachment-meta>div{min-width:0;overflow-wrap:anywhere}
.attachment-meta>.glyph{margin-top:3px;color:var(--il-primary)}
.attachment-card small{display:block;color:var(--il-meta)}
.attachment-card details{margin-top:5px}
.attachment-card img{display:block;max-width:100%;max-height:10rem;width:auto;height:auto;object-fit:contain;margin-top:6px}
.blocked-images{color:var(--il-meta);font-size:.875rem}
@media(forced-colors:active){.monogram,.stamp.topic,.attachment-card{border-color:CanvasText}}
.mail-rows a{font-weight:650}
.mail-rows li:has([aria-current]){background:var(--il-muted);border-inline-start:3px solid var(--il-primary)}
.mail-layout [aria-current]{font-weight:700}
.mail-messages pre{font-family:inherit;white-space:pre-wrap;overflow-wrap:anywhere}
.mail-reading>details,.mail-reading>section{margin-block:16px}
.mail-reading h1{margin-top:0}
.mail-filters{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
.mail-filters select{width:100%}
.write-link{background:var(--il-primary);color:var(--il-on-primary);border:1px solid var(--il-primary);border-radius:4px;padding:8px 16px;text-decoration:none}
.write-link:hover{background:var(--il-ink);color:var(--il-bg)}

.mail-back{position:absolute;clip-path:inset(50%);background:var(--il-card);z-index:2}
.mail-back:focus{clip-path:none;inset:8px auto auto 16px}
.compact-write{display:none}
@media(min-width:768px){
  .mail-layout{grid-template-columns:minmax(300px,360px) minmax(0,1fr)}
  .mailboxes{grid-column:1/-1}
}
@media(min-width:1200px){
  .mail-layout{grid-template-columns:240px minmax(320px,400px) minmax(0,1fr)}
  .mailboxes{grid-column:auto}
  .mail-filters{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@supports selector(details::details-content){
  @media(min-width:1200px){
    .mailboxes>details::details-content{content-visibility:visible}
    .mailboxes>details>summary{display:none}
  }
}
@media(min-width:1200px) and (min-height:600px){
  body.mail-shell{display:grid;grid-template-rows:auto auto minmax(0,1fr);height:100dvh;overflow:hidden}
  .mail-shell>header,.mail-shell>nav,.mail-shell>main{width:100%;max-width:90rem}
  .mail-shell>main,.mail-layout{height:100%;min-height:0}
  .mail-layout>section,.mail-layout>aside{min-height:0;overflow:auto;scroll-padding:8px;padding-inline:4px}
}
@media(max-width:767px){
  .mailboxes,.mail-detail .mail-list,.mail-layout:not(.mail-detail) .mail-reading{display:none}
  .compact-write{display:block}
  .mail-back,.mail-back:focus{position:static;clip-path:none;display:block;padding:10px 16px}
  .mail-rows a,.write-link{min-height:44px}
  .mail-rows a{display:flex;align-items:center}
  .mail-filters select,.mail-filters input{min-height:44px}
}

.mailboxes a,.mail-rows a{text-decoration:none}
.mailboxes a:hover,.mail-rows a:hover,.mailboxes a:focus-visible,.mail-rows a:focus-visible{text-decoration:underline}
.mailboxes li>a{display:flex;justify-content:flex-start;gap:4px;align-items:center;padding-inline:6px;border-inline-start:2px solid transparent}
.mailboxes li>a[aria-current]{border-inline-start-color:var(--il-primary);background:var(--il-muted)}
.mailboxes a .stamp{margin-inline-start:auto}
.mail-rows li{border-inline-start:3px solid transparent;padding:6px 8px}
.mail-rows li:has([aria-current]){border-inline-start-color:var(--il-primary)}
.mail-rows .thread-badges:empty{display:none}
.row-signals,.quota-chips{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.stamp,.row-signals>span,.mailboxes li>a{position:relative}
.row-signals .glyph{vertical-align:middle}
.queue .decision:has(.decision-actions){padding-bottom:0}
.agent-form .token-fields{border:0;padding:0;margin:0;min-inline-size:0}
.token-id{color:var(--il-meta);font-size:.75rem}
.activity time{color:var(--il-meta);font-size:.8125rem}
.sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.muted,.message-header,.envelope-label,.queue-row-meta,.filter-selection{color:var(--il-meta);font-size:.8125rem}
.message-header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 8px}
.envelope pre,.draft pre,.mail-messages pre{font:1rem/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
.mail-layout h1{font-size:1.375rem}
.reading-title p code,.review-meta.recipient code{font:inherit}
.from-address{border:0;margin:4px 0;padding:0;min-inline-size:0}
.from-address legend{font-size:.875rem}
.from-address div{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:6px}
.from-address :is(input,select),.compose-form input:not([type=hidden],[type=checkbox]){width:100%}
.filter-controls{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:start;border-bottom:1px solid var(--il-line);margin-bottom:6px}
.filter-panel{flex:1;min-width:0;border:0;padding:0}
.filter-panel[open]{flex-basis:100%}
.filter-panel summary{margin:0;align-content:center;width:fit-content}
.filter-selection{flex-basis:100%;margin:0 0 6px;white-space:normal;overflow-wrap:anywhere}
.clear-filters,.queue-jump{font-size:.875rem}
@media(min-width:64.01rem){.review-heading .queue-jump{display:none}}
@media(forced-colors:active){.mail-rows li:has([aria-current]),.mailboxes li>a[aria-current]{border-inline-start-color:Highlight}}
.workspace-settings{min-width:0}
.workspace-settings summary{margin:0;min-height:44px;align-content:center}
.settings-links{display:flex;align-items:center;flex-wrap:wrap;gap:0 16px}
@supports selector(details::details-content){
  @media(min-width:768px){
    .workspace-settings{margin-inline-start:auto}
    .workspace-settings::details-content{content-visibility:visible}
    .workspace-settings>summary{display:none}
  }
}
.review-context,.review-message-actions{display:flex;align-items:center;flex-wrap:wrap;gap:0 12px}
.review-context .review-meta{margin:0;font-size:.8125rem}
.review-message-actions>:is(a,details){font-size:.8125rem}
.review-message-actions summary{margin:0;align-content:center}
.queue .envelope,.queue .draft{margin-block:4px 6px;padding:6px 8px}
.queue #review .decision,.queue .reject-panel{margin-block-start:6px}
.queue #review .decision{padding-block:4px}
.queue .decision-actions{margin-block-start:4px}
.queue .envelope pre,.queue .draft pre{margin-block-start:4px}
main:has(.queue){padding-block:8px}
main:has(.queue)>h1{margin-block-end:6px}
main:has(.agent-form){padding-block-start:14px}
@media(min-width:768px){main:has(.agent-form)>h1{margin-block-end:8px}}
.queue .review-heading h2{font-size:1.25rem}
.queue-list a{padding-block:6px}
.queue #review>details>summary{margin-top:4px}
.stack:has(.agent-form)>*+*{margin-block-start:12px}
main:has(.agent-form) h2{margin-block-end:6px}
main:has(.agent-form) table :is(th,td){padding-block:5px}
main:has(.agent-form) .agent-form label{margin-block:4px}
.agent-form button{margin-top:4px}
.mail-shell h1+ .mail-empty,.mail-empty h2{margin-block-end:4px}
.mail-reading .envelope{padding:8px}
.mail-reading>.thread-badges{margin-block:4px}
.mail-reading>section.mail-messages{margin-block:8px}
.mail-reading .envelope-label{gap:2px 8px}
.mail-reading .envelope pre{margin-block-start:6px}
.mail-reading .reading-title p{color:var(--il-meta);font-size:.8125rem}
.filter-selection{margin-block-end:2px}
.mail-rows{margin-block:6px}
.compose-form{margin-top:4px;padding-top:4px}
@media(max-width:767px){
  .workspace-settings[open]{display:contents}
  .workspace-settings[open]::details-content{flex-basis:100%}
  .settings-links{padding-inline-start:6px;border-inline-start:2px solid var(--il-line);gap:0 7px;font-size:.8125rem}
  .review-heading{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center}
  .review-heading .queue-jump{white-space:nowrap;font-size:.8125rem}
  .queue .decision-actions{display:flex}
  .queue .decision-actions>*{flex:1 1 auto;width:auto}
  .queue{gap:8px}
  main:has(.agent-form){padding-block-start:8px}
  main:has(.agent-form) .scopes small{display:block}
  .queue-list a{padding:4px 8px}
  .queue-list h2{margin-block-end:4px}
  .mail-rows li{padding-block:4px}
  .mail-rows .stamp{margin-block:0}
  .mail-empty{gap:10px}
  .empty-art{width:4rem}
  .agent-form h2{margin-block:0}
  .agents-table:has(td[data-label=Agent]) tr{display:grid;grid-template-columns:minmax(0,1fr) auto;padding-block:4px}
  .agents-table td:is([data-label=Agent],[data-label=Action]){display:block}
  .agents-table td:is([data-label=Agent],[data-label=Action])::before{content:none}
  .agents-table td[data-label=Scope]{grid-column:1/-1}
  .agents-table td[data-label=Expiry]{grid-column:1;grid-row:3}
  .agents-table td[data-label=Action]{grid-column:2;grid-row:1}
  .agents-table td{padding:2px 8px}
  main{padding-block:10px}
  main h1{font-size:1.375rem}
  .mail-layout h1{font-size:1.25rem}
  .mail-back,.mail-back:focus{padding:6px 16px;min-height:40px;align-content:center;color:var(--il-meta);font-size:.875rem;text-decoration:none;border-bottom:1px solid var(--il-line)}
  .mail-list:has(.compact-write a){position:relative}
  .mail-list:has(.compact-write a)>h1{min-height:44px;align-content:center;margin:0;padding-inline-end:7rem}
  .mail-list .compact-write{position:absolute;inset:0 0 auto auto}
  .mail-list .filter-panel summary{padding-inline:2px}
  .mail-list .clear-filters{padding-inline:4px}
  .mail-reading>section.mail-messages{margin-block:8px}
  .mail-reading .envelope,.mail-reading .draft{margin-block:8px;padding:8px}
}
@media(min-width:360px) and (max-width:767px){
  .mail-shell:has(>.mail-back){display:grid;grid-template-columns:auto minmax(0,1fr);align-content:start}
  .mail-shell:has(>.mail-back)>header{grid-area:1/1/2/3;width:100%}
  .mail-shell:has(>.mail-back)>nav{grid-area:2/2/3/3;width:100%;padding-inline:6px;gap:0 8px;font-size:.875rem}
  .mail-shell:has(>.mail-back)>main{grid-area:3/1/4/3;width:100%}
  .mail-shell>.mail-back,.mail-shell>.mail-back:focus{grid-area:2/1/3/2;padding-inline:12px;align-self:stretch}
}
`;
export {html};
export function jsonStrings(value:string):string[] {
  try {
    const parsed:unknown=JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item):item is string=>typeof item==='string') : [];
  } catch { return []; }
}
export const date=(seconds:number)=>new Date(seconds*1000).toISOString();
export function time(seconds:number) {
  const iso=date(seconds);
  return html`<time datetime="${iso}">${iso.slice(0,16).replace('T',' ')} UTC</time>`;
}
export function displayWord(value:string) {
  return value.charAt(0).toUpperCase()+value.slice(1).replaceAll('_',' ');
}
export const csrfField=(csrf:string)=>html`<input type="hidden" name="csrf" value="${csrf}">`;
export async function page(title:string,content:HtmlEscapedString|Promise<HtmlEscapedString>,csrf:string,member?:Member,magic=true,status=200,options:{area?:string;back?:string;heading?:string;session?:boolean;mail?:boolean;billing?:string;review?:number}={}) {
  const base=member ? '/t/'+member.slug+'/console' : '';
  const navLink=(area:string,label:string,icon?:'inbox'|'review')=>
    html`<a href="${base}/${area}" ${options.area===area ? html`aria-current="page"` : ""}>${icon ? glyph(icon) : ''}${icon ? ' ' : ''}${label}</a>`;
  return new Response(String(await html`<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · InboxLease</title>
  <style>${raw(css)}</style><body class="${options.mail ? 'mail-shell' : ''}">
  ${options.back ? html`<a class="mail-back" href="${options.back}">Back to mail</a>` : ''}<a class="skip" href="#main">Skip to content</a><header><strong class="brand">InboxLease</strong>
  ${member ? html`<span class="workspace"><code>${member.slug}</code> · ${displayWord(member.role)}</span>` : ""}
  ${magic && (member || options.session) ? html`<details class="session"><summary>Session</summary><form action="/auth/logout" method="post">${csrfField(csrf)}<button>Sign out</button>
    <button name="all" value="yes">Sign out all devices</button></form></details>` : ""}
  </header>${member ? html`<nav aria-label="Workspace">${navLink('threads','Mail','inbox')}${navLink('queue','Review'+(options.review===undefined ? '' : ' ('+options.review+')'),'review')}
  <details class="workspace-settings" ${
    ['domains','agents','webhooks','usage'].includes(options.area ?? '') ? html`open` : ''}>
  <summary>${glyph('settings')} Settings</summary><div class="settings-links">
  ${member.role==='owner' ? html`${navLink('domains','Domains')}${navLink('agents','API keys')}${navLink('webhooks','Webhooks')}` : ''}
  ${navLink('usage','Usage')}${options.billing ? html`<a href="${options.billing}">Billing</a>` : ''}</div></details></nav>` : ''}
  <main id="main" tabindex="-1" class="${status>=400 && !options.mail?"problem":""}">
  ${options.mail ? '' : html`<h1>${options.heading ?? title}</h1>`}${content}</main></body></html>`),{status,headers:{'Content-Type':'text/html; charset=utf-8'}});
}
export function redirect(path:string) {
  return new Response(null,{status:303,headers:{Location:path}});
}

export function envelope(body:string,details?:HtmlEscapedString|Promise<HtmlEscapedString>,metadata?:HtmlEscapedString|Promise<HtmlEscapedString>) {
  return html`<section class="envelope" aria-label="External email, untrusted">
    <div class="envelope-label"><span class="tab">External email · Untrusted</span>
    ${metadata ?? ''}</div><pre>${body}</pre>${details ?? ''}</section>`;
}

export function problem(status:number,title:string,copy:string,path='/',link='Go to start',csrf='',member?:Member,magic=true,code?:string,session=false) {
  return page(title,html`<div class="recovery"><p>${copy} ${code ? html`<code>${code}</code>` : ''}</p><a href="${path}">${link}</a></div>`,csrf,member,magic,status,{session});
}
