import { createHmac } from 'node:crypto';
import { randomToken } from '../auth/security';
import type { Member } from '../auth/identity';
import { insertToken,insertWebhook } from '../core/quota';
import type { EventType } from '../core/outbox';
import { id,sha256,webhookUrl } from '../shared/safety';
import { ToolError,type Env } from '../shared/tenancy';
import { csrfField,html,jsonStrings } from './html';

const events:EventType[]=['thread.ready','approval.requested','otp.received'];
export function snippets(apiHost:string) {
  const entry={url:'https://'+apiHost+'/mcp',headers:{Authorization:'Bearer YOUR_TOKEN'}};
  return html`<h2>MCP configuration</h2><details><summary>Claude</summary><pre class="copy">${JSON.stringify({mcpServers:{inboxlease:{type:'http',...entry}}},null,2)}</pre>
    </details><details><summary>Cursor</summary><pre class="copy">${JSON.stringify({mcpServers:{inboxlease:entry}},null,2)}</pre>
    </details><details><summary>Codex (JSON)</summary><pre class="copy">${JSON.stringify({mcp_servers:{inboxlease:{url:entry.url,bearer_token_env_var:'INBOXLEASE_TOKEN'}}},null,2)}</pre>
    </details><details><summary>Codex (TOML)</summary><p>Set <code>INBOXLEASE_TOKEN</code> in your environment and put the values in <code>config.toml</code>.</p>
    <pre class="copy">${'[mcp_servers.inboxlease]\nurl = "'+entry.url+'"\nbearer_token_env_var = "INBOXLEASE_TOKEN"'}</pre></details>`;
}
export async function agentAction(env:Env,member:Member,form:URLSearchParams) {
  const tenant=member.tenant_id;
  const domains=[...new Set(form.getAll('domain'))];
  switch (form.get('action')) {
    case 'issue': {
      const agent=form.get('agent') ?? '';
      if (!/^[a-zA-Z0-9_-]{1,48}$/.test(agent) || !domains.length || domains.length>25) throw new ToolError('INVALID_TOKEN');
      const preset=form.get('preset');
      const explicit=[...new Set(form.getAll('scope'))];
      if (explicit.length>4) throw new ToolError('INVALID_SCOPE');
      const actions=preset==='reader' ? ['read']
        : explicit.length ? explicit : preset==='otp' ? ['otp'] : preset==='syncer' ? ['read','sync'] : preset==='worker' ? ['read','draft'] : [];
      const scopes=domains.flatMap(domain=>actions.map(action=>action+':'+domain));
      const token=id('tok');
      const secret=randomToken();
      const expires=await env.DB.prepare('SELECT unixepoch()+7776000 AS expiry').first<number>('expiry');
      await insertToken(env.DB,tenant,{id:token,agent,hash:await sha256(secret),scopes,expiresAt:expires});
      return {label:'agent token',value:'ilk_'+token+'_'+secret};
    }
    case 'revoke':
      if (!(await env.DB.prepare(`UPDATE tokens SET revoked_at=unixepoch() WHERE tenant_id=? AND id=? AND revoked_at IS NULL`)
        .bind(tenant,form.get('id')).run()).meta.changes) throw new ToolError('NOT_FOUND');
      return null;
    case 'register': {
      const subscribed=[...new Set(form.getAll('event'))];
      const url=form.get('url') ?? '';
      if (!domains.length || domains.length>25 || !subscribed.length ||
          subscribed.some(value=>!events.includes(value as EventType)) || url.length>2048) throw new ToolError('INVALID_WEBHOOK');
      const hosts=[env.API_HOST,env.APP_HOST];
      try { webhookUrl(url,hosts,env.WEBHOOK_DENY_HOSTS); } catch { throw new ToolError('INVALID_WEBHOOK_URL'); }
      const hook=id('whk');
      await insertWebhook(env.DB,tenant,{id:hook,url,domains,events:subscribed as EventType[]},hosts,env.WEBHOOK_DENY_HOSTS);
      return {label:'webhook signing secret',value:'whsec_'+createHmac('sha256',env.WEBHOOK_MASTER_KEY).update(hook).digest('base64')};
    }
    case 'disable':
      if (!(await env.DB.prepare(`UPDATE webhooks SET active=0 WHERE tenant_id=? AND id=? AND active=1`)
        .bind(tenant,form.get('id')).run()).meta.changes) throw new ToolError('NOT_FOUND');
      return null;
    default: throw new ToolError('INVALID_ACTION');
  }
}

export async function agents(env:Env,member:Member,csrf:string,secret?:{label:string;value:string}) {
  const tenant=member.tenant_id;
  const [tokens,domains]=await env.DB.batch<Record<string,string|number>>([
    env.DB.prepare(`SELECT id,agent_name,scopes,expires_at,revoked_at FROM tokens WHERE tenant_id=? ORDER BY created_at DESC LIMIT 100`).bind(tenant),
    env.DB.prepare(`SELECT id,name FROM domains WHERE tenant_id=? AND status='active' ORDER BY name LIMIT 100`).bind(tenant),
  ]);
  const base='/t/'+member.slug+'/console/agents';
  const domain=html`<label>Domain <select name="domain" required><option value="">Select</option>${domains.results.map(row=>html`<option value="${row.id}">${row.name}</option>`)}<option value="*">All domains</option></select></label>`;
  const action=(name:string,value:string)=>html`<form method="post" action="${base}">${csrfField(csrf)}
    <input type="hidden" name="id" value="${value}"><button name="action" value="${name}">${name==='revoke'?'Revoke':'Disable'}</button></form>`;
  const domainNames=new Map(domains.results.map(row=>[String(row.id),String(row.name)]));
  const scopeList=(scopes:string)=> (JSON.parse(scopes) as unknown[]).map(scope=>{
    const value=typeof scope==='string' ? scope : JSON.stringify(scope);
    const domainId=value.slice(value.indexOf(':')+1);
    const name=domainId==='*' ? 'All domains' : domainNames.get(domainId);
    return html`<li><code>${value}</code>${name ? html`<small> · ${name}</small>` : ''}</li>`;
  });
  return html`<div class="stack">${secret ? html`<section class="secret" role="status"><p>Copy this ${secret.label} now. It is shown once and cannot be retrieved.</p><pre class="copy">${secret.value}</pre><a href="${base}">Back to agent access</a></section>` : ''}
    <section><h2>Issue a scoped token</h2>
      ${domains.results.length===0 ? html`<p>No active mail domain. <a href="/t/${member.slug}/console/domains">Open Domains</a></p>` : ''}
      <form class="agent-form" method="post" action="${base}">${csrfField(csrf)}<fieldset class="token-fields" ${domains.results.length===0 ? html`disabled` : ''}><legend class="sr-only">Token settings</legend><label>Agent <input name="agent" pattern="[a-zA-Z0-9_\\-]{1,48}" required maxlength="48"></label>
      ${domain}<label>Preset <select name="preset"><option value="worker">Worker (read + draft)</option><option value="reader">Reader (read only)</option><option value="syncer">Syncer (read + sync)</option><option value="otp">OTP reader</option></select></label>
      <button class="primary" name="action" value="issue">Issue token</button></fieldset></form>
      <p>No direct-send scope. Agent replies require Review. OTP uses a separate preset.</p></section>
    <section><h2>Issued tokens</h2>
      ${tokens.results.length ? html`
        <table class="agents-table" role="table"><thead><tr role="row"><th role="columnheader">Agent</th><th role="columnheader">Scope</th><th role="columnheader">Expiry</th><th role="columnheader">Action</th></tr></thead>
        <tbody>${tokens.results.map(row=>html`<tr role="row"><td role="cell" data-label="Agent"><div>${row.agent_name}<br><code class="token-id">${row.id}</code></div></td>
          <td role="cell" data-label="Scope"><ul class="scopes">${scopeList(String(row.scopes))}</ul></td>
          <td role="cell" class="fixed-cell" data-label="Expiry">${row.expires_at ? new Date(Number(row.expires_at)*1000).toISOString().slice(0,10) : '—'}</td>
          <td role="cell" data-label="Action">${row.revoked_at ? 'Revoked' : action('revoke',String(row.id))}</td></tr>`)}</tbody></table>`
        : html`<p class="empty">No tokens issued.</p>`}</section>
    <section>${snippets(env.API_HOST)}</section></div>`;
}

export async function webhooks(env:Env,member:Member,csrf:string,secret?:{label:string;value:string}) {
  const tenant=member.tenant_id;
  const [hooks,domains]=await env.DB.batch<Record<string,string|number>>([
    env.DB.prepare(`SELECT w.id,w.url,w.active,w.events,(SELECT count(*) FROM deliveries d
      WHERE d.tenant_id=w.tenant_id AND d.webhook_id=w.id AND d.status='dead') dead
      FROM webhooks w WHERE w.tenant_id=? ORDER BY w.created_at DESC LIMIT 100`).bind(tenant),
    env.DB.prepare("SELECT id,name FROM domains WHERE tenant_id=? AND status='active' ORDER BY name LIMIT 100").bind(tenant),
  ]);
  const base='/t/'+member.slug+'/console/webhooks';
  const domain=html`<label>Domain <select name="domain" required><option value="">Select</option>${domains.results.map(row=>html`<option value="${row.id}">${row.name}</option>`)}<option value="*">All domains</option></select></label>`;
  const action=(name:string,value:string)=>html`<form method="post" action="${base}">${csrfField(csrf)}
    <input type="hidden" name="id" value="${value}"><button name="action" value="${name}">${name==='revoke'?'Revoke':'Disable'}</button></form>`;
  return html`<div class="stack">${secret ? html`<section class="secret" role="status"><p>Copy this ${secret.label} now. It is shown once and cannot be retrieved.</p><pre class="copy">${secret.value}</pre></section>` : ''}
    <section><h2>Register a webhook</h2><form class="agent-form" method="post" action="${base}">${csrfField(csrf)}
      <label>HTTPS endpoint <input name="url" type="url" required></label>${domain}
      <fieldset><legend>Events</legend>${events.map(event=>html`<label><input name="event" type="checkbox" value="${event}">${event}</label>`)}</fieldset>
      <button class="primary" name="action" value="register">Register webhook</button></form></section>
    <section><h2>Registered webhooks</h2>${hooks.results.length ? html`
        <table class="agents-table" role="table"><thead><tr role="row"><th role="columnheader">Endpoint</th><th role="columnheader">Events</th><th role="columnheader">Dead</th><th role="columnheader">Action</th></tr></thead>
        <tbody>${hooks.results.map(row=>html`<tr role="row"><td role="cell" data-label="Endpoint"><code>${row.url}</code></td><td role="cell" data-label="Events"><code>${jsonStrings(String(row.events)).join(', ')}</code></td><td role="cell" class="fixed-cell" data-label="Dead">${row.dead}</td>
        <td role="cell" data-label="Action">${row.active ? action('disable',String(row.id)) : 'Disabled'}</td></tr>`)}</tbody></table>`
        : html`<p class="empty">No webhooks registered.</p>`}</section></div>`;
}
