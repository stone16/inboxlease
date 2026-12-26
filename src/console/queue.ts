import type { Member } from '../auth/identity';
import type { Env } from '../shared/tenancy';
import { outboundCount, tenantLimits } from '../core/quota';
import { auditTimeline } from './mail';
import { csrfField,displayWord,envelope,html,time,jsonStrings } from './html';

export async function usage(db:D1Database,tenant:string) {
  const limits=await tenantLimits(db,tenant);
  const row=await db.prepare(`SELECT
    (SELECT count(*) FROM domains WHERE tenant_id=?1 AND status='active') domains,
    (SELECT count(*) FROM threads WHERE tenant_id=?1 AND state='claimed' AND lease_until>=unixepoch()) leases,
    ${outboundCount('?1','?2')} outbound,
    (SELECT count(*) FROM messages WHERE tenant_id=?1 AND source='cf_inbound' AND received_at>=?2) inbound,
    (SELECT count(*) FROM tokens WHERE tenant_id=?1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>unixepoch())) tokens,
    (SELECT count(*) FROM webhooks WHERE tenant_id=?1 AND active=1) webhooks`).bind(tenant,limits.month).first<Record<string,number>>();
  const cells=[['Domains',row?.domains,limits.domains],['Leases',row?.leases,limits.leases],['Outbound/month',row?.outbound,limits.outboundMonth],
    ['Inbound/month',row?.inbound,limits.inboundMonth],['Tokens',row?.tokens,limits.tokens],['Webhooks',row?.webhooks,limits.webhooks]];
  return html`<p class="quota-chips"><strong>${limits.plan==='self_hosted'?'Self-hosted':displayWord(limits.plan)}</strong>${cells.map(([name,count,max])=>html`<span class="stamp neutral">${name} ${count} / ${max ?? 'no limit'}</span>`)}</p>`;
}

// Risk tones also govern queue order in the SQL below.
const policy:Record<string,[string,string]> = {
  FIRST_CONTACT:['risk','First contact'],
  TAINTED:['risk','Tainted'],
  CODE_LIKE:['risk','Code or link'],
  NEW_INBOUND:['attention','New inbound'],
  AUTOMATED_SENDER:['attention','Automated'],
  AUTO_SEND_OFF:['neutral','Auto-send off'],
};
const reasons=(value:string|number)=>jsonStrings(String(value));
const stamps=(value:string|number,list=false)=>{
  const codes=reasons(value);
  return codes.filter(code=>code!=='AUTO_SEND_OFF' || (!list && codes.length===1)).map(code=>{
    const [tone,label]=Object.hasOwn(policy,code) ? policy[code] : ['attention','Review required'];
    return html`<span class="stamp ${tone}" data-reason="${code}">${label}</span> `;
  });
};
const unknownStatus=html`<span class="stamp risk">Unknown send</span>`;

export async function queue(env:Env,m:Member,url:URL,csrf:string) {
  const tenant=m.tenant_id;
  const rows=await env.DB.prepare(`SELECT o.id,o.thread_id,o.status,o.version,o.subject,o.body_text,o.original_body,o.to_addr,o.policy_reasons,
      o.created_by,o.created_at,o.sending_started_at,o.provider_message_id,o.from_addr,o.from_name,o.agent_note,d.name,
      EXISTS(SELECT 1 FROM json_each(o.policy_reasons) WHERE value IN ('TAINTED','FIRST_CONTACT','CODE_LIKE')) risk
    FROM outbound o JOIN domains d ON d.tenant_id=o.tenant_id AND d.id=o.domain_id
    WHERE o.tenant_id=? AND o.status IN ('held','unknown')
    ORDER BY risk DESC, o.status='unknown' DESC,o.created_at,o.id LIMIT 100`).bind(tenant).all<Record<string,string|number>>();
  const open=url.searchParams.get('open');
  const selected=open===null ? rows.results[0] : rows.results.find(row=>row.id===open);
  const recent=selected ? await env.DB.prepare(`SELECT id,body_text,entities FROM messages
    WHERE tenant_id=? AND thread_id=? ORDER BY received_at DESC,id DESC LIMIT 1`)
    .bind(tenant,selected.thread_id).first<{id:string;body_text:string;entities:string}>() : null;
  const action='/t/'+m.slug+'/console/queue';
  const itemLink=(id:string|number)=>action+'?open='+encodeURIComponent(String(id));
  let review=html``;
  if (selected) {
    const unknown=selected.status==='unknown';
    const edit=!unknown && url.searchParams.get('edit')==='1';
    const fields=html`${csrfField(csrf)}<input type="hidden" name="id" value="${selected.id}">
      <input type="hidden" name="version" value="${selected.version}">`;
    const note=html`<label>Note (optional) <input name="note" maxlength="500"></label>`;
    const optionalNote=html`<details><summary>Add note</summary>${note}</details>`;
    const requiredNote=html`<label>Note (required) <input name="note" required maxlength="500"></label>`;
    const reviewed=reasons(selected.policy_reasons).includes('NEW_INBOUND')
      ? html`<label><input type="checkbox" name="reviewed" value="yes" required> I reviewed the new inbound message</label>` : '';
    const hasOriginal=selected.original_body!=null;
    const draftLabel=hasOriginal ? 'Current draft' : 'Agent draft';
    const draft=html`<section class="draft" aria-label="${draftLabel}"><span class="tab">${draftLabel} · ${selected.created_by}</span><pre>${selected.body_text}</pre></section>`;
    const original=html`<details class="original"><summary>View original agent draft</summary><pre>${selected.original_body ?? selected.body_text}</pre></details>`;
    const deliveryMeta=html`<dl class="review-meta">
      <div><dt>Draft created (UTC)</dt><dd>${time(Number(selected.created_at))}</dd></div>
      ${unknown ? html`<div>${selected.sending_started_at==null
        ? html`<dt>Timing</dt><dd>Attempt time unavailable</dd>`
        : html`<dt>Send attempt (UTC)</dt><dd>${time(Number(selected.sending_started_at))}</dd>`}</div>
      <div><dt>Sender</dt><dd>${selected.from_name} <code>${selected.from_addr}</code></dd></div>` : ''}
      ${selected.provider_message_id ? html`<div><dt>Provider message ID</dt><dd><code>${selected.provider_message_id}</code></dd></div>` : ''}
      <div><dt>Queue ID</dt><dd><code>${selected.id}</code></dd></div></dl>`;
    review=html`<section id="review" tabindex="-1"><div class="review-heading"><h2>${selected.subject}</h2>
      <a class="queue-jump" href="#queue-list">Queue list (${rows.results.length})</a></div>
      <div class="review-context">
        <dl class="review-meta recipient"><div><dt>Recipient</dt><dd><code>${selected.to_addr}</code></dd></div></dl>
        <div>${unknown ? unknownStatus : ''} ${stamps(selected.policy_reasons)}</div>
      </div>
      ${unknown ? deliveryMeta : html`<dl class="review-meta"><div><dt>Sender</dt><dd>${selected.from_name} <code>${selected.from_addr}</code></dd></div></dl>`}
      ${selected.agent_note ? html`<details><summary>Agent note (unverified)</summary><pre>${selected.agent_note}</pre></details>` : ''}
      ${recent ? envelope(recent.body_text,html`<div class="review-message-actions">
        <a href="${'/t/'+m.slug+'/console/messages/'+recent.id}">Latest inbound</a>
        <details><summary>Authentication and flags</summary><pre>${recent.entities}</pre></details></div>`) : ''}
      ${edit ? '' : html`${draft}${hasOriginal ? original : ''}`}
      ${unknown ? html`<p>Match the provider message ID if available. Otherwise check the sender, recipient and subject in the Cloudflare Activity log, using the attempt time when recorded. For older attempts, the queue ID may appear in a custom header on the delivered message. Keep Unknown when the result is ambiguous.</p>
        <form class="decision" method="post" action="${action}">${fields}${optionalNote}
          <button name="decision" value="confirm_sent" accesskey="s">Confirmed sent</button></form>
        <form class="decision" method="post" action="${action}">${fields}
          <label><input type="checkbox" name="unsent" value="yes" required> I verified no send occurred</label>${optionalNote}
          <button name="decision" value="retry" accesskey="d">Retry confirmed unsent</button></form>
        <details class="reject-panel"><summary>Void item…</summary><form class="decision" method="post" action="${action}">${fields}${requiredNote}
          <button class="danger" name="decision" value="void" accesskey="v">Void</button></form></details>` : html`
        <form class="decision" method="post" action="${action}">${fields}
          ${edit ? html`<label>${hasOriginal ? 'Current draft (edit before approval)' : 'Edited draft (required)'}<textarea name="body" required maxlength="32768" rows="4">
${selected.body_text}</textarea></label>${original}` : ''}
          ${reviewed}${optionalNote}
          <div class="decision-actions"><button class="primary" name="decision" value="${edit?'edit':'approve'}" accesskey="${edit?'e':'a'}">${edit?'Approve edited draft':'Approve for sending'}</button>
          ${edit ? html`<a class="btn-secondary" href="${itemLink(selected.id)}#review">Cancel</a>`
            : html`<a class="btn-secondary" href="${itemLink(selected.id)}&edit=1#review">Edit draft</a>`}</div></form>
        ${!edit ? html`<details class="reject-panel"><summary>Reject draft…</summary><form class="decision" method="post" action="${action}">${fields}${requiredNote}
          <button class="danger" name="decision" value="reject" accesskey="r">Reject draft</button></form></details>` : ''}<details><summary>Delivery details</summary>${deliveryMeta}</details>`}
    </section>`;
  } else if (open!==null) {
    review=html`<section id="review" tabindex="-1"><h2>Item unavailable</h2>
      <p class="empty">This item is not in the current queue.</p><a href="${action}">Back to the queue</a></section>`;
  }
  return html`<div class="grid queue">${review}<section class="queue-list" id="queue-list" tabindex="-1"><h2>Waiting for review</h2>
    ${rows.results.length ? html`<ul>${rows.results.map(row=>html`<li><a href="${itemLink(row.id)}#review" ${row===selected?html`aria-current="true"`:''}>
      ${row.status==='unknown' ? unknownStatus : ''} <strong>${row.subject}</strong>
      <div class="queue-row-meta">${row.to_addr} · ${String(row.created_by).replace(/^agent:/,'')}</div>${stamps(row.policy_reasons,true)}</a></li>`)}</ul>
      ${rows.results.length===100 ? html`<p>Up to 100 drafts shown.</p>` : ''}`
      : html`<p class="empty">Nothing is waiting for approval.</p>`}</section></div>`;
}

export async function workspaceUsage(db:D1Database,tenant:string,base:string) {
  const stats=await db.prepare(`SELECT
    (SELECT count(*) FROM outbound WHERE tenant_id=?1 AND status='held') held,
    (SELECT count(*) FROM outbound WHERE tenant_id=?1 AND status='unknown') unknown,
    (SELECT count(*) FROM outbound WHERE tenant_id=?1 AND status='failed') failed,
    (SELECT count(*) FROM messages WHERE tenant_id=?1 AND parse_status<>'ok') deferred,
    (SELECT count(*) FROM deliveries WHERE tenant_id=?1 AND status='dead') dead,
    (SELECT count(*) FROM audit_log WHERE tenant_id=?1 AND action='inbound.fuse' AND at>unixepoch()-600) fuse`).bind(tenant).first<Record<string,number>>();
  const health=[['Held',stats?.held],['Unknown',stats?.unknown],['Failed',stats?.failed],
    ['Parse degraded',stats?.deferred],['Dead webhooks',stats?.dead],['Inbound fuses',stats?.fuse]] as const;
  return html`<h2>Workspace limits</h2>${await usage(db,tenant)}<h2>Queue health</h2>
    <p class="quota-chips">${health.map(([label,count])=>html`<span class="stamp ${count && label!=='Held' ? 'attention' : 'neutral'}">${label} ${count}</span>`)}</p>${await auditTimeline(db,tenant,base)}`;
}
