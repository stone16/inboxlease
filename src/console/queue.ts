import type { Member } from '../auth/identity';
import type { Env } from '../shared/tenancy';
import { tenantLimits } from '../core/quota';
import { csrfField,html } from './html';

export async function usage(db:D1Database,tenant:string) {
  const limits=await tenantLimits(db,tenant);
  const row=await db.prepare(`SELECT
    (SELECT count(*) FROM domains WHERE tenant_id=?1 AND status='active') domains,
    (SELECT count(*) FROM threads WHERE tenant_id=?1 AND state='claimed' AND lease_until>=unixepoch()) leases,
    (SELECT count(*) FROM outbound WHERE tenant_id=?1 AND created_at>=?2 AND status NOT IN ('rejected','cancelled')) outbound,
    (SELECT count(*) FROM messages WHERE tenant_id=?1 AND received_at>=?2) inbound,
    (SELECT count(*) FROM tokens WHERE tenant_id=?1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>unixepoch())) tokens,
    (SELECT count(*) FROM webhooks WHERE tenant_id=?1 AND active=1) webhooks`).bind(tenant,limits.month).first<Record<string,number>>();
  const cells=[['Domains',row?.domains,limits.domains],['Leases',row?.leases,limits.leases],['Outbound/month',row?.outbound,limits.outboundMonth],
    ['Inbound/month',row?.inbound,limits.inboundMonth],['Tokens',row?.tokens,limits.tokens],['Webhooks',row?.webhooks,limits.webhooks]];
  return html`<p><strong>${limits.plan}</strong> · ${cells.map(([name,count,max])=>html`<code>${name} ${count} / ${max ?? '∞'}</code> · `)}</p>`;
}

export async function queue(env:Env,m:Member,url:URL,csrf:string) {
  const tenant=m.tenant_id;
  const rows=await env.DB.prepare(`SELECT o.id,o.thread_id,o.status,o.version,o.subject,o.body_text,o.to_addr,o.policy_reasons,
      o.created_by,o.created_at,d.name,
      EXISTS(SELECT 1 FROM json_each(o.policy_reasons) WHERE value IN ('TAINTED','FIRST_CONTACT','CODE_LIKE')) risk
    FROM outbound o JOIN domains d ON d.tenant_id=o.tenant_id AND d.id=o.domain_id
    WHERE o.tenant_id=? AND o.status IN ('held','unknown')
    ORDER BY risk DESC, o.status='unknown' DESC,o.created_at,o.id LIMIT 100`).bind(tenant).all<Record<string,string|number>>();
  const stats=await env.DB.prepare(`SELECT
    (SELECT count(*) FROM outbound WHERE tenant_id=?1 AND status='held') held,
    (SELECT count(*) FROM outbound WHERE tenant_id=?1 AND status='unknown') unknown,
    (SELECT count(*) FROM outbound WHERE tenant_id=?1 AND status='failed') failed,
    (SELECT count(*) FROM messages WHERE tenant_id=?1 AND parse_status<>'ok') deferred,
    (SELECT count(*) FROM deliveries WHERE tenant_id=?1 AND status='dead') dead,
    (SELECT count(*) FROM audit_log WHERE tenant_id=?1 AND action='inbound.fuse' AND at>unixepoch()-600) fuse`).bind(tenant).first<Record<string,number>>();
  const open=url.searchParams.get('open');
  const selected=rows.results.find(row=>row.id===open) ?? rows.results[0];
  const recent=selected ? await env.DB.prepare(`SELECT id,body_text,entities FROM messages
    WHERE tenant_id=? AND thread_id=? ORDER BY received_at DESC,id DESC LIMIT 1`)
    .bind(tenant,selected.thread_id).first<{id:string;body_text:string;entities:string}>() : null;
  const action='/t/'+m.slug+'/console/queue';
  return html`${await usage(env.DB,tenant)}<p>Held ${stats?.held} · Unknown ${stats?.unknown} · Failed ${stats?.failed} · Parse degraded ${stats?.deferred} · Dead webhooks ${stats?.dead} · Inbound fuses ${stats?.fuse}</p>
    <div class="grid"><div class="scroll"><table><thead><tr><th>Status</th><th>Domain</th><th>Agent</th><th>Policy</th></tr></thead><tbody>
    ${rows.results.map(row=>html`<tr><td><a class="${row.risk || row.status==='unknown'?'risk':'held'}" href="?open=${row.id}">[${row.status}]</a></td>
    <td>${row.name}</td><td>${row.created_by}</td><td>${row.policy_reasons}</td></tr>`)}</tbody></table></div>
    ${selected ? html`<section><h2>${selected.subject}</h2><p>To <code>${selected.to_addr}</code> · ${selected.policy_reasons}</p>
    <p><code>X-Gateway-Ref: ${selected.id}</code></p>
    ${recent ? html`<a href="/t/${m.slug}/console/messages/${recent.id}">Latest inbound</a><pre>${recent.body_text}</pre><details><summary>Authentication and flags</summary><pre>${recent.entities}</pre></details>` : ''}
    <form method="post" action="${action}">${csrfField(csrf)}
    <input type="hidden" name="id" value="${selected.id}"><input type="hidden" name="version" value="${selected.version}">
    <label>Draft<textarea name="body" rows="7" ${selected.status==='unknown'?'readonly':''}>${selected.body_text}</textarea></label>
    <label>Reason <input name="note" maxlength="500"></label>
    ${selected.status==='unknown' ? html`<p>Match UTC time, recipient, subject and reference in the Cloudflare Activity log. Keep Unknown when the result is ambiguous.</p>
    <button name="decision" value="confirm_sent" accesskey="s">Confirmed sent</button>
    <label><input type="checkbox" name="unsent" value="yes"> I verified no send occurred</label>
    <button name="decision" value="retry" accesskey="d">Retry confirmed unsent</button>
    <button name="decision" value="void" accesskey="v">Void</button>` : html`
    ${(JSON.parse(String(selected.policy_reasons)) as string[]).includes('NEW_INBOUND') ? html`
    <p class="risk"><label><input type="checkbox" name="reviewed" value="yes" required> I reviewed the new inbound message</label></p>` : ''}
    <button name="decision" value="approve" accesskey="a">Approve</button>
    <button name="decision" value="edit" accesskey="e">Edit &amp; Approve</button>
    <button name="decision" value="reject" accesskey="r" formnovalidate>Reject</button>`}</form></section>` : ''}</div>`;
}
