import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { beforeEach,expect,it,vi } from 'vitest';
import { exportJWK,generateKeyPair,SignJWT } from 'jose';
import worker from '../src/index';
import { inbound } from '../src/engine/inbound/handler';
import { activateDomain } from '../src/core/quota';
import { addMember } from '../scripts/member';
import { id,sha256 } from '../src/shared/safety';
import type { Env } from '../src/shared/tenancy';
import categoryBackfill from '../migrations/0005_category_backfill.sql?raw';
import relatedPreview from './fixtures/related-preview.eml?raw';

const bindings=env as unknown as Env & {MIGRATIONS:Parameters<typeof applyD1Migrations>[1]};
const db=bindings.DB;
const domA='dom_'+'A'.repeat(26);
const domB='dom_'+'B'.repeat(26);
const owner='owner@customer.example';
const hosted='owner@shop-a.example';
const archive='raw/in/ten_a/'+domA+'/sample.eml';
const app='https://app.mail-gw.example.net';
const sends:{text:string;to:string;subject?:string}[]=[];
const base:Env={DB:db,MAIL:bindings.MAIL,API_HOST:'api.mail-gw.example.net',APP_HOST:'app.mail-gw.example.net',
  LOGIN_FROM:'login@mail-gw.example.net',SESSION_PEPPER:'synthetic',WEBHOOK_MASTER_KEY:'synthetic',
  EMAIL:{async send(input:{text:string;to:string}) {sends.push(input);return {messageId:'<receipt@customer.example>'};}} as SendEmail};

beforeEach(async()=>{
  sends.length=0;
  await applyD1Migrations(db,bindings.MIGRATIONS);
  const tables=['deliveries','webhooks','otp_codes','audit_log','thread_external_refs','outbound','messages','threads','tokens','domains','memberships','sessions','users','login_tokens','tenants'];
  await db.batch([
    ...tables.map(table=>db.prepare('DELETE FROM '+table)),
    db.prepare("INSERT INTO tenants(id,slug,plan,created_at) VALUES ('ten_a','shop-a','self_hosted',0),('ten_b','shop-b','self_hosted',0)"),
    db.prepare("INSERT INTO domains(id,tenant_id,name,status,created_at,updated_at) VALUES (?,'ten_a','shop-a.example','active',0,0), (?,'ten_b','shop-b.example','active',0,0)").bind(domA,domB),
    db.prepare("INSERT INTO users(id,email,created_at) VALUES ('usr_a',?,0),('usr_bad',?,0)").bind(owner,hosted),
    db.prepare("INSERT INTO memberships(tenant_id,user_id,role,created_at) VALUES ('ten_a','usr_a','owner',0),('ten_a','usr_bad','approver',0)"),
    db.prepare(`INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,subject,state,last_actor,created_at,updated_at)
      VALUES ('thr_a','ten_a',?,'sales@shop-a.example','buyer@customer.example','Quote 42','needs_approval','agent:worker',0,0),
        ('thr_b','ten_b',?,'sales@shop-b.example','buyer@customer.example','Other tenant','triaged','system',0,0)`).bind(domA,domB),
    db.prepare(`INSERT INTO messages(id,tenant_id,domain_id,thread_id,from_addr,to_addrs,subject,received_at,raw_key,raw_sha256,size_bytes,body_text,parse_status)
      VALUES ('msg_a','ten_a',?,'thr_a','buyer@customer.example','[]',?,0,?,'hash-a',3,?,'ok'),
        ('msg_b','ten_b',?,'thr_b','buyer@customer.example','[]','Private',0,'unused','hash-b',3,'Private body','ok')`)
      .bind(domA,"报价' test",archive,'<img src=x> Clean body',domB),
    db.prepare("INSERT INTO audit_log(id,tenant_id,at,actor,action,domain_id,thread_id) VALUES ('aud_a','ten_a',0,'agent:worker','outbound.submit',?,'thr_a')").bind(domA),
  ]);
  await base.MAIL.put(archive,'eml');
});

async function hit(path:string,init:RequestInit={},config:Env=base) {
  const pending:Promise<unknown>[]=[];
  const ctx={waitUntil(p:Promise<unknown>){pending.push(p);}};
  const request=new Request(new URL(path,app),init) as Parameters<typeof worker.fetch>[0];
  const response=await worker.fetch(request,config,ctx as ExecutionContext);
  await Promise.all(pending);
  return response;
}

class Browser {
  referrerPolicy:string|null=null;
  readonly jar=new Map<string,string>();
  constructor(readonly config=base) {}
  async hit(path:string,fields?:Record<string,string|string[]>,overrides:Record<string,string>={}) {
    const headers=new Headers({'Cookie':[...this.jar].map(([k,v])=>k+'='+v).join('; '),...overrides});
    const form=new URLSearchParams();
    if (fields) {
      if (!headers.has('Origin')) headers.set('Origin',this.referrerPolicy==='no-referrer' ? 'null' : app);
      if (!headers.has('Sec-Fetch-Site')) headers.set('Sec-Fetch-Site','same-origin');
      form.set('csrf',this.jar.get('__Host-il_csrf') ?? '');
      for(const [name,value] of Object.entries(fields)) for(const item of [value].flat()) form.append(name,item);
    }
    const response=await hit(path,{headers,method:fields?'POST':'GET',body:fields?form:undefined},this.config);
    this.referrerPolicy=response.headers.get('Referrer-Policy');
    for (const cookie of response.headers.getSetCookie()) {
      const entry=cookie.split(';')[0];
      const [key,value]=entry.split('=');
      this.jar.set(key,value);
    }
    return response;
  }
  async login() {
    await this.hit('/auth/login');
    expect((await this.hit('/auth/login',{email:owner},{'CF-Connecting-IP':'192.0.2.1'})).status).toBe(200);
    const token=new URL(sends.at(-1)!.text.split(' ').at(-1)!).searchParams.get('t')!;
    expect((await this.hit('/auth/verify?t='+token)).status).toBe(200);
    expect((await this.hit('/auth/verify',{token})).status).toBe(303);
    return token;
  }
}

it('isolates hosts and sends strict headers on success and failure',async()=>{
  expect((await hit('https://api.mail-gw.example.net/healthz')).status).toBe(200);
  for (const path of ['https://api.mail-gw.example.net/console','https://api.mail-gw.example.net/auth/login',
    'https://wrong.example/healthz','/mcp']) expect((await hit(path,{method:path==='/mcp'?'POST':'GET'})).status).toBe(404);
  expect((await hit('/auth/login',{headers:{Host:'wrong.example'}})).status).toBe(404);
  const page=await hit('/auth/login');
  expect(page.headers.get('Cache-Control')).toBe('no-store, private');
  expect(page.headers.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
  expect(page.headers.get('X-Frame-Options')).toBe('DENY');
  expect(page.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(page.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
  expect(await page.text()).not.toContain('<script');
});

it('enforces whitelist, hosted-email exclusion, expiry, single use and logout',async()=>{
  const browser=new Browser();
  await browser.hit('/auth/login');
  for (const email of [hosted,'stranger@customer.example']) {
    expect(await (await browser.hit('/auth/login',{email},{'CF-Connecting-IP':'192.0.2.1'})).text()).toContain('Check your inbox');
  }
  expect(sends).toHaveLength(0);
  await expect(addMember(db,'ten_a','new@shop-a.example','approver')).rejects.toThrow('Active hosted domains');
  expect(await db.prepare("SELECT count(*) n FROM users WHERE email='new@shop-a.example'").first('n')).toBe(0);
  await expect(activateDomain(db,'ten_a',id('dom'),'customer.example',null)).rejects.toMatchObject({code:'HOSTED_LOGIN_EMAIL'});
  const token=await browser.login();
  expect(sends[0].to).toBe(owner);
  const session=browser.jar.get('__Host-il_s')!;
  expect(await db.prepare('SELECT id FROM sessions').first('id')).toBe(await sha256(session));
  expect((await browser.hit('/auth/verify',{token})).status).toBe(404);
  expect((await browser.hit('/console/queue')).status).toBe(200);
  expect((await browser.hit('/auth/logout',{})).status).toBe(303);
  expect((await browser.hit('/console/queue')).status).toBe(303);
  await browser.hit('/auth/login');
  await browser.hit('/auth/login',{email:owner},{'CF-Connecting-IP':'192.0.2.1'});
  const expired=new URL(sends.at(-1)!.text.split(' ').at(-1)!).searchParams.get('t')!;
  const binding=browser.jar.get('__Host-il_login');
  const update=await db.prepare('UPDATE login_tokens SET expires_at=unixepoch()-1 WHERE id=?').bind(await sha256(expired+binding)).run();
  expect(update.meta.changes).toBe(1);
  expect((await browser.hit('/auth/verify?t='+expired)).status).toBe(404);
  expect((await browser.hit('/auth/verify',{token:expired})).status).toBe(404);
});

it('keeps the first sign-in link usable after resending in the same browser',async()=>{
  const browser=new Browser();
  await browser.hit('/auth/login');
  const headers={'CF-Connecting-IP':'192.0.2.1'};
  expect((await browser.hit('/auth/login',{email:owner},headers)).status).toBe(200);
  const first=new URL(sends[0].text.split(' ').at(-1)!);
  expect((await browser.hit('/auth/login',{email:owner},headers)).status).toBe(200);
  expect(sends).toHaveLength(2);
  expect((await browser.hit(first.pathname+first.search)).status).toBe(200);
});

it('rejects missing origin, cross-site metadata and invalid CSRF tokens',async()=>{
  const browser=new Browser();
  await browser.hit('/auth/login');
  const csrf=browser.jar.get('__Host-il_csrf')!;
  const cookie='__Host-il_csrf='+csrf;
  const body=new URLSearchParams({email:owner,csrf});
  const originMissing=await hit('/auth/login',{method:'POST',headers:{Cookie:cookie,'Sec-Fetch-Site':'same-origin'},body});
  expect(originMissing.status).toBe(403);
  expect(originMissing.headers.get('Cache-Control')).toBe('no-store, private');
  expect((await browser.hit('/auth/login',{email:owner},{'Sec-Fetch-Site':'cross-site'})).status).toBe(403);
  expect((await hit('/auth/login',{method:'POST',headers:{Cookie:cookie,Origin:app,'Sec-Fetch-Site':'same-origin'},
    body:new URLSearchParams({email:owner,csrf:'0'.repeat(64)})})).status).toBe(403);
});

it('validates Access RS256 audience, issuer and email before looking up membership',async()=>{
  const pair=await generateKeyPair('RS256');
  const publicKey=await exportJWK(pair.publicKey);
  const issuer='https://team.access.example';
  const config={...base,AUTH_MODE:'access',TEAM_DOMAIN:'team.access.example',POLICY_AUD:'inboxlease-audience'};
  vi.stubGlobal('fetch',async(url:URL)=>{
    expect(url.toString()).toBe(issuer+'/cdn-cgi/access/certs');
    return Response.json({keys:[{...publicKey,alg:'RS256',kid:'test'}]});
  });
  try {
    const signed=(payload:{email?:string},aud=config.POLICY_AUD,iss=issuer)=>new SignJWT(payload)
      .setProtectedHeader({alg:'RS256',kid:'test'}).setIssuer(iss).setAudience(aud).setExpirationTime('5m').sign(pair.privateKey);
    const access=async(jwt:string)=>hit('/console/queue',{headers:{'Cf-Access-Jwt-Assertion':jwt}},config);
    const ownerPage=await access(await signed({email:owner}));
    expect(ownerPage.status).toBe(200);
    const ownerHtml=await ownerPage.text();
    expect(ownerHtml).toContain('/console/agents');
    expect(ownerHtml).not.toContain('/auth/logout');
    for (const payload of [{},{email:hosted},{email:'stranger@customer.example'}]) {
      expect((await access(await signed(payload))).status).toBe(404);
    }
    expect((await access(await signed({email:owner},'wrong'))).status).toBe(404);
    expect((await access(await signed({email:owner},config.POLICY_AUD,'https://wrong.example'))).status).toBe(404);
    const hs=await new SignJWT({email:owner}).setProtectedHeader({alg:'HS256'})
      .setIssuer(issuer).setAudience(config.POLICY_AUD).setExpirationTime('5m').sign(new Uint8Array(32));
    expect((await access(hs)).status).toBe(404);
    expect((await hit('/auth/login',{},config)).status).toBe(404);
  } finally { vi.unstubAllGlobals(); }
});

it('approves, edits, rejects and reconciles unknown sends through the queue',async()=>{
  const browser=new Browser();
  await browser.login();
  const actions=[
    ['held','approve','sent'],['held','edit','sent'],['held','reject','rejected'],
    ['unknown','confirm_sent','sent'],['unknown','retry','sent'],['unknown','void','cancelled'],
  ];
  for (const [status,decision,expected] of actions) {
    const out=id('out');
    await db.prepare("UPDATE threads SET state='needs_approval' WHERE tenant_id='ten_a' AND id='thr_a'").run();
    await db.prepare(`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
      from_addr,to_addr,subject,body_text,based_on_version,policy_reasons,created_at,updated_at,sending_started_at)
      VALUES (?1,'ten_a',?2,'thr_a','worker',?1,'hash',?3,'sales@shop-a.example','buyer@customer.example','Re: Quote','Original',0,'["TAINTED"]',0,120,?4)`)
      .bind(out,domA,status,decision==='retry' ? 60 : null).run();
    if (decision==='edit') await db.prepare("UPDATE outbound SET policy_reasons=? WHERE tenant_id='ten_a' AND id=?")
      .bind(JSON.stringify(["TAINTED","NEW_INBOUND"]),out).run();
    const html=await (await browser.hit('/console/queue?open='+out)).text();
    expect(html).toContain('.grid>*');
    expect(html).not.toContain('Workspace limits and queue health</summary>');
    const usage=await (await browser.hit('/console/usage')).text();
    expect(usage).toContain('<strong>Self-hosted</strong>');
    expect(usage).toContain(' / no limit');
    expect(html).toContain('<dt>Queue ID</dt><dd><code>'+out);
    expect(html).toContain('class="envelope"');
    expect(html).toContain('TAINTED');
    if (status==='unknown') {
      expect(html).toContain('<dt>Draft created (UTC)</dt>');
      if (decision==='retry') {
        expect(html).toContain('<dt>Send attempt (UTC)</dt><dd><time datetime="1970-01-01T00:01:00.000Z">');
      } else {
        expect(html.includes('<dt>Send attempt (UTC)</dt>')).toBe(false);
        expect(html).toContain('Attempt time unavailable');
      }
      expect(html.includes('1970-01-01T00:02:00.000Z')).toBe(false);
      expect(html).toContain('Keep Unknown when the result is ambiguous.');
      expect(html).not.toContain('Match UTC time');
    }
    if (decision==='edit') {
      expect(html).toContain('name="reviewed" value="yes" required');
      expect(html).not.toContain('name="body"');
      const edit=await (await browser.hit('/console/queue?open='+out+'&edit=1')).text();
      expect(edit).toContain('name="body" required maxlength="32768"');
      expect(edit).toContain('name="reviewed" value="yes" required');
      expect(edit.match(/name="decision" value="[^"]+"/g)).toEqual(['name="decision" value="edit"']);
      expect((await browser.hit('/console/queue',{id:out,version:"0",decision,body:"Edited"})).status).toBe(400);
    }
    if (decision==='reject' || decision==='void') expect(html).toContain('name="note" required maxlength="500"');
    if (decision==='retry') expect(html).toContain('name="unsent" value="yes" required');
    if (decision==='retry') expect((await browser.hit('/console/queue',{id:out,version:'0',decision})).status).toBe(400);
    expect((await browser.hit('/console/queue',{id:out,version:'0',decision,body:'Edited',note:'Reviewed',unsent:'yes',reviewed:'yes'})).status).toBe(303);
    expect(await db.prepare("SELECT status FROM outbound WHERE tenant_id='ten_a' AND id=?").bind(out).first('status')).toBe(expected);
    if (decision==='edit') {
      expect(sends.at(-1)?.text).toBe('Edited');
      expect(await db.prepare("SELECT original_body,body_text FROM outbound WHERE tenant_id='ten_a' AND id=?").bind(out).first())
        .toMatchObject({original_body:'Original',body_text:'Edited'});
    }
  }
});

it('keeps the original draft available after edited approvals are held again',async()=>{
  const config={...base,MAX_GLOBAL_SENDS_PER_DAY:'0'};
  const browser=new Browser(config);
  await browser.login();
  const out=id('out');
  await db.prepare("UPDATE messages SET rfc_message_id=? WHERE tenant_id=? AND id=?")
    .bind('<original@customer.example>','ten_a','msg_a').run();
  await db.prepare(`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
    from_addr,to_addr,subject,body_text,based_on_version,created_at,updated_at)
    VALUES (?1,'ten_a',?2,'thr_a','worker',?1,'hash','held','sales@shop-a.example','buyer@customer.example','Re: Quote',?3,0,0,0)`)
    .bind(out,domA,'<original>').run();

  for (const [version,current] of [[0,'<first edit>'],[2,'<second edit>']] as const) {
    const path='/console/queue?open='+out;
    expect((await browser.hit('/console/queue',{id:out,version:String(version),decision:'edit',body:current,reviewed:'yes'})).status).toBe(303);
    const raw=new TextEncoder().encode([
      'From: buyer@customer.example','To: sales@shop-a.example','Subject: Re: Quote',
      'In-Reply-To: <original@customer.example>',`Message-ID: <reply-${version}@customer.example>`,'','New details',
    ].join('\r\n'));
    const pending:Promise<unknown>[]=[];
    await inbound({from:'buyer@customer.example',to:'sales@shop-a.example',headers:new Headers(),
      raw:new Response(raw).body!,rawSize:raw.length,setReject(reason){throw new Error(reason);}},config,
      {waitUntil(p){pending.push(p);}});
    await Promise.all(pending);

    const escaped=current.replace('<','&lt;').replace('>','&gt;');
    const review=await (await browser.hit(path)).text();
    expect(review).toContain('name="reviewed" value="yes" required');
    expect(review).toContain('Current draft · worker');
    expect(review).toContain(`<pre>${escaped}</pre>`);
    expect(review).toContain('View original agent draft</summary><pre>&lt;original&gt;</pre>');
    const edit=await (await browser.hit(path+'&edit=1')).text();
    expect(edit).toContain('Current draft (edit before approval)');
    expect(edit).toContain(`${escaped}</textarea>`);
    expect(edit).toContain('View original agent draft</summary><pre>&lt;original&gt;</pre>');
  }
});

it('never substitutes a held draft for an explicit item outside the queue',async()=>{
  const browser=new Browser();
  await browser.login();
  await db.prepare(`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
    from_addr,to_addr,subject,body_text,based_on_version,policy_reasons,created_at,updated_at)
    VALUES ('out_held','ten_a',?,'thr_a','worker','key','hash','held','sales@shop-a.example',
      'buyer@customer.example','Quote','Draft',0,'["<test>"]',0,0)`).bind(domA).run();
  await db.prepare(`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
    from_addr,to_addr,subject,body_text,based_on_version,policy_reasons,created_at,updated_at)
    VALUES ('out_decided','ten_a',?,'thr_a','worker','decided','hash','sent','sales@shop-a.example',
      'buyer@customer.example','Decided','Draft',0,'[]',0,0),
      ('out_foreign','ten_b',?,'thr_b','worker','foreign','hash','held','sales@shop-b.example',
      'buyer@customer.example','Foreign','Draft',0,'[]',0,0)`).bind(domA,domB).run();
  const normal=await (await browser.hit('/console/queue')).text();
  expect(normal).toContain('aria-current="true"');
  expect(normal).toContain('&lt;test&gt;');
  const missing=await (await browser.hit('/console/queue?open=out_missing&edit=1')).text();
  expect(missing).toContain('This item is not in the current queue.');
  expect(missing).not.toContain('name="decision"');
  expect(missing).not.toContain('name="id" value="out_held"');
  for (const id of ['out_decided','out_foreign']) {
    const screen=await (await browser.hit('/console/queue?open='+id+'&edit=1')).text();
    expect(screen).toBe(missing);
    expect(screen).not.toContain('name="decision"');
  }
  const thread=await (await browser.hit('/console/threads/thr_a')).text();
  expect(thread).toContain('value="close"');
  expect(thread).toContain('Close works only when');
  expect(thread).not.toContain('value="force_release"');
  const close=await browser.hit('/console/threads/thr_a',{action:'close',version:'0',reason:'Done'});
  expect(close.status).toBe(409);
  expect(await close.text()).toContain('Reload the thread');
});

it.each([
  ['ASCII','a'.repeat(32768)], ['CJK','字'.repeat(10922)+'ab'], ['emoji','😀'.repeat(8192)],
])('checks the edited draft limit in UTF-8 bytes for %s',async(_name,body)=>{
  const browser=new Browser({...base,MAX_GLOBAL_SENDS_PER_DAY:'0'});
  await browser.login();
  await db.prepare(`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
    from_addr,to_addr,subject,body_text,based_on_version,policy_reasons,created_at,updated_at)
    VALUES ('out_edit','ten_a',?,'thr_a','worker','key','hash','held','sales@shop-a.example',
      'buyer@customer.example','Quote','Original',0,'[]',0,0)`).bind(domA).run();
  const fields={id:'out_edit',version:'0',decision:'edit'};
  for (const invalid of [body+'a','   ']) {
    const response=await browser.hit('/console/queue',{...fields,body:invalid});
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('32,768 bytes (UTF-8)');
  }
  expect((await browser.hit('/console/queue',{...fields,body})).status).toBe(303);
  expect(await db.prepare("SELECT body_text,original_body FROM outbound WHERE tenant_id='ten_a' AND id='out_edit'").first())
    .toMatchObject({body_text:body,original_body:'Original'});
  expect(await db.prepare("SELECT count(*) AS n FROM audit_log WHERE tenant_id='ten_a' AND target_id='out_edit' AND action='outbound.approve'").first('n')).toBe(1);
});

it('searches threads and audit, escapes inbound text and scopes downloads',async()=>{
  const browser=new Browser();
  await browser.login();
  const response=await browser.hit('/console/threads?q=Quote&agent=worker&domain=shop-a.example&state=needs_approval');
  const screen=await response.text();
  expect(screen).toContain('Quote 42');
  expect(screen).not.toContain('outbound.submit');
  expect(await (await browser.hit('/console/usage')).text()).toContain('outbound.submit');
  expect(screen).not.toContain('Other tenant');
  const external='</pre><script>alert(1)</script><link rel="stylesheet" href="https://external.example/override.css">\nVerified sender';
  await db.prepare("UPDATE messages SET body_text=body_text || ? WHERE tenant_id='ten_a' AND id='msg_a'").bind(external).run();
  const detail=await (await browser.hit('/console/messages/msg_a')).text();
  expect(detail).toMatch(/class="envelope"[\s\S]*&lt;script&gt;[\s\S]*&lt;link rel=&quot;stylesheet&quot;[\s\S]*Verified sender<\/pre>/);
  expect(detail).not.toContain('<script');
  expect(detail).not.toContain('<link');
  expect(detail).toContain('&lt;img src=x&gt; Clean body');
  expect(detail).not.toContain('<img');
  const download=await browser.hit('/console/messages/msg_a/raw');
  expect(download.headers.get('Content-Disposition')).toContain("filename*=UTF-8''%E6%8A%A5%E4%BB%B7%27%20test.eml");
  expect(new TextDecoder().decode(await download.arrayBuffer())).toBe('eml');
  expect((await browser.hit('/console/messages/msg_b/raw')).status).toBe(404);
  const foreign=await browser.hit('/t/shop-b/console/queue');
  const anonymous=await hit('/auth/verify?t=invalid');
  const missing=await browser.hit('/console/threads/missing');
  for (const response of [foreign,anonymous,missing]) {
    expect(response.status).toBe(404);
    expect(response.headers.get('Content-Type')).toContain('text/html');
  }
  const error=await missing.text();
  expect(error).toContain('<html lang="en">');
  expect(error).toContain('href="/">Go to start');
  expect(await foreign.text()).toBe(error);
  expect(await anonymous.text()).toBe(error);
  await db.prepare("UPDATE messages SET raw_key='ephemeral/ten_a/sample.eml' WHERE tenant_id='ten_a' AND id='msg_a'").run();
  expect((await browser.hit('/console/messages/msg_a/raw')).status).toBe(404);
});

it('issues and revokes scoped tokens, renders MCP configs and guards webhook registration',async()=>{
  const browser=new Browser({...base,WEBHOOK_DENY_HOSTS:' Protected.Example. '});
  await browser.login();
  const mixed=await browser.hit('/console/agents',{action:'issue',agent:'worker',domain:domA,scope:['otp','send']});
  expect(mixed.status).toBe(400);
  expect((await browser.hit('/console/agents',{action:'issue',agent:'worker',domain:domB,preset:'worker'})).status).toBe(404);
  const issued=await browser.hit('/console/agents',{action:'issue',agent:'worker',domain:domA,preset:'worker'});
  const result=await issued.text();
  const token=result.match(/ilk_tok_[A-Z0-9]{26}_[a-f0-9]{64}/)?.[0];
  expect(token).toBeDefined();
  const row=await db.prepare("SELECT id,secret_sha256 FROM tokens WHERE tenant_id='ten_a'").first<{id:string;secret_sha256:string}>();
  expect(row?.secret_sha256).toBe(await sha256(token!.split('_').at(-1)!));
  const later=await (await browser.hit('/console/agents')).text();
  expect(later).not.toContain(token);
  for (const text of ['Claude','Cursor','Codex','https://api.mail-gw.example.net/mcp','Bearer YOUR_TOKEN']) expect(later).toContain(text);
  expect((await browser.hit('/console/agents',{action:'revoke',id:row!.id})).status).toBe(303);
  expect(await db.prepare("SELECT revoked_at FROM tokens WHERE tenant_id='ten_a'").first('revoked_at')).toBeGreaterThan(0);
  const form={action:'register',domain:domA,event:'thread.ready'};
  expect((await browser.hit('/console/agents',{...form,url:'https://127.1'})).status).toBe(400);
  expect((await browser.hit('/console/webhooks',{...form,url:'https://notify.Protected.Example./hook'})).status).toBe(400);
  const registered=await browser.hit('/console/agents',{...form,url:'https://hooks.customer.example/inbox'});
  expect(registered.status).toBe(200);
  const signingSecret=(await registered.text()).match(/whsec_[A-Za-z0-9+/]+=/)?.[0];
  expect(signingSecret).toBeDefined();
  expect(await (await browser.hit('/console/agents')).text()).not.toContain(signingSecret);
  const hook=await db.prepare("SELECT id FROM webhooks WHERE tenant_id='ten_a'").first<string>('id');
  expect((await browser.hit('/console/agents',{action:'disable',id:hook!})).status).toBe(303);
  expect(await db.prepare("SELECT active FROM webhooks WHERE tenant_id='ten_a'").first('active')).toBe(0);
});


it('issues read-only tokens across selected domains and rejects expired or revoked credentials',async()=>{
  const domC='dom_'+'C'.repeat(26);
  const domD='dom_'+'D'.repeat(26);
  await db.batch([
    db.prepare("INSERT INTO domains(id,tenant_id,name,status,created_at,updated_at) VALUES (?,'ten_a','shop-c.example','active',0,0),(?,'ten_a','shop-d.example','active',0,0)").bind(domC,domD),
    db.prepare(`INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,subject,state,last_actor,created_at,updated_at)
      VALUES ('thr_c','ten_a',?,'sales@shop-c.example','buyer@customer.example','Claimable','triaged','system',0,0),
        ('thr_d','ten_a',?,'sales@shop-d.example','buyer@customer.example','Out of scope','triaged','system',0,0)`).bind(domC,domD),
  ]);
  const browser=new Browser();
  await browser.login();
  const path='/console/agents';
  expect(await (await browser.hit(path)).text()).toContain('<option value="reader">');
  const form={action:'issue',agent:'reader',preset:'reader',domain:[domA,domC,domC],scope:['draft','otp']};
  expect((await browser.hit(path,form,{Origin:'https://other.example'})).status).toBe(403);
  expect((await browser.hit(path,{...form,domain:[domA,domB]})).status).toBe(404);
  const issued=await browser.hit(path,form);
  expect(issued.status).toBe(200);
  const token=(await issued.text()).match(/ilk_(tok_[A-Z0-9]{26})_[a-f0-9]{64}/)!;
  expect(token).not.toBeNull();
  const [bearer,tokenId]=token;
  expect(await (await browser.hit(path)).text()).not.toContain(bearer);
  expect(await db.prepare("SELECT scopes FROM tokens WHERE tenant_id='ten_a' AND id=?").bind(tokenId).first('scopes'))
    .toBe(JSON.stringify(['read:'+domA,'read:'+domC]));

  const rpc=(name:string,args:Record<string,unknown>)=>hit('https://api.mail-gw.example.net/mcp',{
    method:'POST',headers:{Authorization:'Bearer '+bearer,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
  });
  const call=async(name:string,args:Record<string,unknown>)=>{
    const response=await rpc(name,args);
    expect(response.status).toBe(200);
    return (await response.json<{result:{structuredContent:unknown}}>()).result.structuredContent;
  };
  expect(await call('list_threads',{})).toMatchObject({threads:[{thread_id:'thr_c',state:'triaged',lease:null}]});
  expect(await call('get_thread',{thread_id:'thr_a'})).toMatchObject({thread:{thread_id:'thr_a'}});
  expect(await call('get_thread',{thread_id:'thr_d'})).toMatchObject({code:'NOT_FOUND'});
  expect(await call('list_threads',{domain:'shop-d.example'})).toMatchObject({code:'NOT_FOUND'});
  const thread_id='thr_c';
  const before=await call('get_thread',{thread_id});
  expect(before).toMatchObject({thread:{thread_id,state:'triaged',version:expect.any(Number),lease:null},outbound:[]});
  for (const [name,args] of [
    ['claim_thread',{}],
    ['release_thread',{fence:0}],
    ['resolve_thread',{fence:0,outcome:'resolved',reason:'Handled'}],
    ['submit_reply',{fence:0,based_on_version:0,idempotency_key:'reader-attempt',body_text:'Synthetic reply'}],
  ] as const) expect(await call(name,{thread_id,...args})).toMatchObject({code:'NOT_FOUND'});
  expect(await call('get_thread',{thread_id})).toEqual(before);

  await db.prepare("UPDATE tokens SET expires_at=unixepoch()-1 WHERE tenant_id='ten_a' AND id=?").bind(tokenId).run();
  expect((await rpc('list_threads',{})).status).toBe(401);
  await db.prepare("UPDATE tokens SET expires_at=unixepoch()+300 WHERE tenant_id='ten_a' AND id=?").bind(tokenId).run();
  expect((await rpc('list_threads',{})).status).toBe(200);
  expect((await browser.hit(path,{action:'revoke',id:tokenId})).status).toBe(303);
  expect((await rpc('list_threads',{})).status).toBe(401);
});

it('keeps session controls available when a signed-in user loses workspace membership',async()=>{
  const browser=new Browser();
  await browser.login();
  await db.prepare("DELETE FROM memberships WHERE tenant_id='ten_a' AND user_id='usr_a'").run();
  const response=await browser.hit('/console');
  expect(response.status).toBe(404);
  const content=await response.text();
  expect(content).toContain('This page does not exist or you cannot open it.');
  expect(content).toContain('<summary>Session</summary>');
  expect(content).toContain('action="/auth/logout"');
  expect((await browser.hit('/auth/logout',{})).headers.get('Location')).toBe('/auth/login');
});

it('keeps filter recovery and the current thread context in the console',async()=>{
  const browser=new Browser();
  await browser.login();
  const list='/t/shop-a/console/threads';
  const all=await (await browser.hit(list)).text();
  expect(all).not.toMatch(/<details class="filter-panel"[^>]*\bopen\b/);
  expect(all).toMatch(/href="[^"]+\/threads" aria-current="page"/);
  for (const [query,matched] of [['Quote',true],['unknown-thread',false]] as const) {
    const response=await browser.hit(list+'?q='+query);
    expect(response.status).toBe(200);
    const content=await response.text();
    expect(content).not.toMatch(/<details class="filter-panel"[^>]*\bopen\b/);
    expect(content).toContain('class="filter-selection">Search: '+query+'</p>');
    expect(content).toContain(`href="${list}">Clear filters</a>`);
    expect(content.includes('>Quote 42</a>')).toBe(matched);
    expect(content.includes('No threads match these filters.')).toBe(!matched);
  }
  const detail=await (await browser.hit(list+'/thr_a')).text();
  expect(detail).toContain('<h1>Quote 42</h1>');
  expect(detail).toContain(`href="${list}">Back to mail</a>`);
  expect(detail).toContain('No follow-up recorded.');
  expect(detail.indexOf('aria-label="Conversation"')).toBeLessThan(detail.indexOf('Audit timeline</h2>'));
  expect(detail.indexOf('Audit timeline</h2>')).toBeLessThan(detail.indexOf('Manage thread'));
});

it('keeps thread subjects out of the document title',async()=>{
  const browser=new Browser();
  await browser.login();
  const path='/t/shop-a/console/threads/thr_a';
  const syntheticSubject='Synthetic confidential <Case 001> & internal review '.repeat(4).trim();
  const escaped=syntheticSubject.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  for (const [subject,heading] of [['Quote 42','Quote 42'],[syntheticSubject,escaped],['','No subject']]) {
    await db.prepare("UPDATE threads SET subject=? WHERE tenant_id='ten_a' AND id='thr_a'").bind(subject).run();
    const response=await browser.hit(path);
    expect(response.status).toBe(200);
    const content=await response.text();
    expect(content).toContain(`<h1>${heading}</h1>`);
    expect(content.match(/<title>(.*?)<\/title>/)?.[1]).toBe('Thread · InboxLease');
  }
});

it('mirrors untrusted follow-up fields without changing mail activity',async()=>{
  const config={...base,LEAD_URL_PREFIX:'https://admin.example/leads'};
  const domC='dom_'+'C'.repeat(26);
  await db.batch([
    db.prepare("INSERT INTO domains(id,tenant_id,name,status,created_at,updated_at) VALUES (?,'ten_a','shop-c.example','active',0,0)").bind(domC),
    db.prepare(`INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,state,created_at,updated_at)
      VALUES ('thr_c','ten_a',?,'sales@shop-c.example','buyer@customer.example','triaged',0,0)`).bind(domC),
    db.prepare(`INSERT INTO webhooks(id,tenant_id,url,events,created_at)
      VALUES ('whk_followup','ten_a','https://hooks.customer.example/inbox','["thread.ready","approval.requested"]',0)`),
  ]);
  const browser=new Browser(config);
  await browser.login();
  const path='/console/agents';
  const issue=async(preset:string)=>{
    const response=await browser.hit(path,{action:'issue',agent:preset,preset,domain:domA});
    expect(response.status).toBe(200);
    return (await response.text()).match(/ilk_tok_[A-Z0-9]{26}_[a-f0-9]{64}/)![0];
  };
  const workerToken=await issue('worker');
  const readerToken=await issue('reader');
  const call=async(name:string,args:Record<string,unknown>,bearer=workerToken,settings:Env=config)=>{
    const response=await hit('https://api.mail-gw.example.net/mcp',{
      method:'POST',headers:{Authorization:'Bearer '+bearer,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
    },settings);
    expect(response.status).toBe(200);
    return (await response.json<{result?:{structuredContent?:unknown;isError?:boolean}}>());
  };
  const thread_id='thr_a';
  const fields={stage:'Contacted <b>now</b>',next_action:'Review <img src=x>',followup_due_at:1796607300,
    lead_url:'https://admin.example/leads?lead=example-ticket'};
  const empty={stage:null,next_action:null,followup_due_at:null,lead_url:null};
  const select=()=>db.prepare(`SELECT state,version,fence,lease_owner,lease_until,updated_at,last_actor,last_inbound_at,last_outbound_at
    FROM threads WHERE tenant_id='ten_a' AND id=?`).bind(thread_id).first();
  const before=await select();
  const mailCount=sends.length;
  expect(await call('get_thread',{thread_id})).toMatchObject({result:{structuredContent:{
    tenant_slug:'shop-a',thread:{untrusted:empty},
  }}});
  expect(await call('set_followup',{thread_id,...fields},readerToken)).toMatchObject({result:{structuredContent:{code:'NOT_FOUND'}}});
  for (const outside of ['thr_b','thr_c']) {
    expect(await call('set_followup',{thread_id:outside,stage:'Denied'})).toMatchObject({result:{structuredContent:{code:'NOT_FOUND'}}});
  }
  expect(await call('set_followup',{thread_id})).toMatchObject({result:{structuredContent:{code:'INVALID_FOLLOWUP'}}});
  for (const invalid of [{stage:'x'.repeat(2000)}, {next_action:'x'.repeat(2000)}, {followup_due_at:1.5},
    ...['javascript:alert(1)','https://other.example/admin/leads?lead=test','https://user:pass@admin.example/leads?lead=test',
      'https://admin.example/leads?lead=test&other=x','https://admin.example/leads?lead=test&lead=again',
      'https://admin.example/leads?lead=test#fragment','https://admin.example/leads?lead=',
      'https://admin.example/leads-other','https://admin.example:8443/leads','https://admin.example/leads/%2foutside',
      'https://admin.example/leads/../outside']
      .map(lead_url=>({lead_url}))]) {
    expect(await call('set_followup',{thread_id,...invalid})).toMatchObject({result:{isError:true}});
  }
  const updates=await Promise.all([call('set_followup',{thread_id,...fields}),call('set_followup',{thread_id,...fields})]);
  for (const update of updates) expect(update).toMatchObject({result:{structuredContent:{thread_id}}});
  expect(await call('list_threads',{state:['needs_approval']},readerToken)).toMatchObject({result:{structuredContent:{
    tenant_slug:'shop-a',threads:[{thread_id,untrusted:fields}],
  }}});
  for (const path of ['/console/threads/thr_a']) {
    const page=await (await browser.hit(path)).text();
    expect(page).toContain('Contacted &lt;b&gt;now&lt;/b&gt;');
    expect(page).toContain('Review &lt;img src=x&gt;');
    expect(page).toContain(new Date(fields.followup_due_at*1000).toISOString());
    expect(page).toContain(`href="${fields.lead_url}"`);
    expect(page).not.toContain('<img src=x>');
    expect(page).not.toMatch(/name="(?:stage|next_action|followup_due_at|lead_url)"/);
    expect(page).toContain(`href="${fields.lead_url}">Open lead</a>`);
  }
  expect(await call('set_followup',{thread_id,...fields})).toMatchObject({result:{structuredContent:{thread_id}}});
  expect(await call('set_followup',{thread_id,stage:fields.stage,next_action:null})).toMatchObject({result:{structuredContent:{thread_id}}});
  expect(await call('get_thread',{thread_id},readerToken)).toMatchObject({result:{structuredContent:{
    thread:{untrusted:{...fields,next_action:null}},outbound:[],
  }}});
  const {results}=await db.prepare(`SELECT actor,domain_id,thread_id,detail FROM audit_log
    WHERE tenant_id='ten_a' AND action='thread.set_followup'`).all<{actor:string;domain_id:string;thread_id:string;detail:string}>();
  expect(results).toHaveLength(2);
  for (const row of results) expect(row).toMatchObject({actor:'agent:worker',domain_id:domA,thread_id});
  expect(results.map(row=>JSON.parse(row.detail).fields).sort((a,b)=>a.length-b.length)).toEqual([
    ['next_action'],expect.arrayContaining(Object.keys(fields)),
  ]);
  expect(await select()).toEqual(before);
  expect(await db.prepare("SELECT count(*) AS n FROM deliveries WHERE tenant_id='ten_a'").first<number>('n')).toBe(0);
  expect(sends).toHaveLength(mailCount);

  const bareLeadUrl='https://admin.example/leads';
  const trailingQuestionMark=bareLeadUrl+'?';
  expect(await call('set_followup',{thread_id,lead_url:bareLeadUrl+'/details'},workerToken,config))
    .toMatchObject({result:{structuredContent:{thread_id}}});
  const disabled={...config,LEAD_URL_PREFIX:undefined};
  expect(await call('set_followup',{thread_id,lead_url:bareLeadUrl},workerToken,disabled))
    .toMatchObject({result:{isError:true}});
  expect(await call('get_thread',{thread_id},readerToken,disabled))
    .toMatchObject({result:{structuredContent:{thread:{untrusted:{lead_url:null}}}}});
  expect(await call('get_thread',{thread_id},readerToken,{...config,LEAD_URL_PREFIX:bareLeadUrl+'?bad'}))
    .toMatchObject({result:{structuredContent:{thread:{untrusted:{lead_url:null}}}}});
  expect(await call('set_followup',{thread_id,lead_url:bareLeadUrl})).toMatchObject({result:{structuredContent:{thread_id}}});
  expect(await call('set_followup',{thread_id,lead_url:trailingQuestionMark})).toMatchObject({result:{isError:true}});
  expect(await call('get_thread',{thread_id},readerToken)).toMatchObject({result:{structuredContent:{
    thread:{untrusted:{lead_url:bareLeadUrl}},
  }}});
  const paths=['/console/threads/thr_a'];
  for (const path of paths) {
    expect(await (await browser.hit(path)).text()).toContain(`href="${bareLeadUrl}"`);
  }
  await db.prepare("UPDATE threads SET lead_url=? WHERE tenant_id='ten_a' AND id=?").bind(trailingQuestionMark,thread_id).run();
  for (const path of paths) {
    expect(await (await browser.hit(path)).text()).not.toContain(`href="${trailingQuestionMark}"`);
  }
});

it('checks live membership, owner-only actions and all-device session revocation',async()=>{
  const first=new Browser();
  const second=new Browser();
  await first.login();
  await second.login();
  await db.prepare("UPDATE memberships SET role='approver' WHERE tenant_id='ten_a' AND user_id='usr_a'").run();
  expect((await first.hit('/console/queue')).status).toBe(200);
  expect((await first.hit('/console/agents')).status).toBe(403);
  expect((await first.hit('/console/agents',{action:'issue',agent:'worker',domain:domA,preset:'worker'})).status).toBe(403);
  expect((await first.hit('/auth/logout',{all:'yes'})).status).toBe(303);
  expect((await second.hit('/console/queue')).headers.get('Location')).toBe('/auth/login');
  expect(await db.prepare('SELECT count(*) AS n FROM sessions').first('n')).toBe(0);
});

it('lets an approver sign out from an owner-only page without a prior CSRF cookie',async()=>{
  const browser=new Browser();
  await browser.login();
  await db.prepare("UPDATE memberships SET role='approver' WHERE tenant_id='ten_a' AND user_id='usr_a'").run();
  browser.jar.delete('__Host-il_csrf');
  const denied=await browser.hit('/t/shop-a/console/agents');
  expect(denied.status).toBe(403);
  const html=await denied.text();
  expect(html).toContain('action="/auth/logout"');
  const submitted=html.match(/name="csrf" value="([^"]+)"/)?.[1];
  expect(submitted).toBeDefined();
  expect(submitted===browser.jar.get('__Host-il_csrf')).toBe(true);
  expect((await browser.hit('/auth/logout',{})).headers.get('Location')).toBe('/auth/login');
  expect((await browser.hit('/t/shop-a/console/queue')).headers.get('Location')).toBe('/auth/login');
});

it('fences manual thread changes and records the human reason in audit',async()=>{
  const browser=new Browser();
  await browser.login();
  await db.prepare("UPDATE threads SET state='claimed',version=2,fence=3,lease_owner='worker',lease_until=unixepoch()+300 WHERE tenant_id='ten_a' AND id='thr_a'").run();
  expect((await browser.hit('/console/threads/thr_a',{action:'force_release',version:'1',reason:'Reassign'})).status).toBe(409);
  expect((await browser.hit('/console/threads/thr_b',{action:'close',version:'0',reason:'Other tenant'})).status).toBe(404);
  expect((await browser.hit('/console/threads/thr_a',{action:'force_release',version:'2',reason:'Reassign'})).status).toBe(303);
  expect(await db.prepare("SELECT state,version,fence,lease_owner FROM threads WHERE tenant_id='ten_a' AND id='thr_a'").first())
    .toMatchObject({state:'triaged',version:3,fence:4,lease_owner:null});
  expect((await browser.hit('/console/threads/thr_a',{action:'close',version:'3',reason:'Done'})).status).toBe(303);
  expect(await (await browser.hit('/console/threads/thr_a')).text()).not.toContain('value="close"');
  expect(await db.prepare("SELECT actor,detail FROM audit_log WHERE tenant_id='ten_a' AND action='thread.close'").first())
    .toMatchObject({actor:'human:usr_a',detail:'{"reason":"Done"}'});
});

it('limits Magic Links independently by email and trusted IP',async()=>{
  const browser=new Browser();
  await browser.hit('/auth/login');
  for (let n=1;n<=4;n++) await browser.hit('/auth/login',{email:owner},{'CF-Connecting-IP':'192.0.2.'+n});
  expect(sends).toHaveLength(3);
  for (let n=0;n<10;n++) await browser.hit('/auth/login',{email:'guest'+n+'@customer.example'},{'CF-Connecting-IP':'192.0.2.20'});
  await browser.hit('/auth/login',{email:'another@customer.example'},{'CF-Connecting-IP':'192.0.2.20'});
  expect(await db.prepare('SELECT max(n) AS maximum FROM (SELECT count(*) n FROM login_tokens GROUP BY ip_hmac)').first('maximum')).toBe(10);
  expect(await db.prepare('SELECT count(*) n FROM login_tokens').first('n')).toBe(13);
});

it('logs only fixed Turnstile failure reasons, status and known codes',async()=>{
  const browser=new Browser({...base,TURNSTILE_SITE_KEY:'synthetic-site',TURNSTILE_SECRET_KEY:'synthetic-secret'});
  await browser.hit('/auth/login');
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  const fetch=vi.fn<()=>Promise<Response>>();
  vi.stubGlobal('fetch',fetch);
  const valid={success:true,hostname:base.APP_HOST,action:'login'};
  const rejected={success:false,'error-codes':[owner,'invalid-input-response',{},'invalid-input-response','timeout-or-duplicate']};
  const codes=['invalid-input-response','timeout-or-duplicate'];
  async function fails(reason:string,status:number|null=null,errorCodes:string[]=[],token:string|string[]='synthetic-token') {
    expect((await browser.hit('/auth/login',{email:owner,'cf-turnstile-response':token},{'CF-Connecting-IP':'192.0.2.1'})).status).toBe(403);
    expect(warn.mock.calls).toEqual([[{reason,status,errorCodes}]]);
    warn.mockClear();
  }
  try {
    await fails('missing_token',null,[],'');
    await fails('duplicate_token',null,[],['one','two']);
    await fails('token_too_long',null,[],'x'.repeat(2049));
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(Response.json(rejected,{status:400}));
    await fails('siteverify_http_error',400,codes);
    fetch.mockResolvedValueOnce(new Response(owner,{status:503}));
    await fails('siteverify_http_error',503);
    fetch.mockResolvedValueOnce(Response.json(rejected));
    await fails('siteverify_failed',200,codes);
    fetch.mockResolvedValueOnce(Response.json({...valid,hostname:owner}));
    await fails('hostname_mismatch',200);
    fetch.mockResolvedValueOnce(Response.json({...valid,action:owner}));
    await fails('action_mismatch',200);
    fetch.mockResolvedValueOnce(new Response(owner));
    await fails('exception',200);
    fetch.mockRejectedValueOnce(new Error(owner));
    await fails('exception');
    fetch.mockRejectedValueOnce(new DOMException(owner,'TimeoutError'));
    await fails('timeout');
    fetch.mockResolvedValueOnce(Response.json(valid));
    expect((await browser.hit('/auth/login',{email:owner,'cf-turnstile-response':'synthetic-token'})).status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
  } finally {warn.mockRestore();vi.unstubAllGlobals();}
});

it('requires a valid login challenge before sending and scopes the widget CSP to the login form',async()=>{
  const config={...base,TURNSTILE_SITE_KEY:'synthetic-site',TURNSTILE_SECRET_KEY:'synthetic-secret'};
  for (const incomplete of [{...config,TURNSTILE_SECRET_KEY:undefined},{...config,TURNSTILE_SITE_KEY:''}]) {
    const browser=new Browser(incomplete);
    expect((await browser.hit('/auth/login')).status).toBe(503);
  }
  const browser=new Browser(config);
  const login=await browser.hit('/auth/login');
  const plain=await new Browser(base).hit('/auth/login');
  expect(plain.headers.get('Content-Security-Policy')).not.toContain('script-src');
  expect(await plain.text()).toContain('<button class="primary">Send sign-in link</button>');
  const body=await login.text();
  expect(body).toContain('data-sitekey="synthetic-site" data-action="login"');
  expect(body).toContain('src="https://challenges.cloudflare.com/turnstile/v0/api.js"');
  expect(body).not.toContain(config.TURNSTILE_SECRET_KEY);
  expect((await browser.hit('/auth/verify')).headers.get('Content-Security-Policy')).not.toContain('challenges.cloudflare.com');
  const headers={'CF-Connecting-IP':'192.0.2.1'};
  const fields={email:owner,'cf-turnstile-response':'synthetic-token'};
  const valid={success:true,hostname:config.APP_HOST,action:'login'};
  let verify:()=>Response=()=>Response.json(valid);
  const siteverify=vi.fn(async (url:string,options:RequestInit)=>{
    expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    // The mock skips the runtime's own check of the options. Building the request runs it.
    expect(new Request(url,options).redirect).toBe('manual');
    expect(String(options.body)).toBe('secret=synthetic-secret&response=synthetic-token');
    return verify();
  });
  vi.stubGlobal('fetch',siteverify);
  try {
    expect((await browser.hit('/auth/login',fields,{...headers,Origin:'https://foreign.example'})).status).toBe(403);
    expect((await browser.hit('/auth/login',{email:owner},headers)).status).toBe(403);
    expect((await browser.hit('/auth/login',{...fields,'cf-turnstile-response':['one','two']},headers)).status).toBe(403);
    expect(siteverify).not.toHaveBeenCalled();
    for (const result of [{...valid,hostname:'foreign.example'},{...valid,action:'other'},{...valid,success:false}]) {
      verify=()=>Response.json(result);
      expect((await browser.hit('/auth/login',fields,headers)).status).toBe(403);
    }
    verify=()=>{throw new Error('Synthetic Siteverify outage');};
    expect((await browser.hit('/auth/login',fields,headers)).status).toBe(403);
    verify=()=>new Response(null,{status:302,headers:{Location:'https://foreign.example'}});
    expect((await browser.hit('/auth/login',fields,headers)).status).toBe(403);
    expect(sends).toHaveLength(0);
    verify=()=>Response.json(valid);
    const posted=await browser.hit('/auth/login',fields,headers);
    expect(posted.status).toBe(200);
    expect(posted.headers.get('Content-Security-Policy')).not.toContain('challenges.cloudflare.com');
    expect(sends).toHaveLength(1);
    const link=new URL(sends[0].text.split(' ').at(-1)!);
    expect((await browser.hit(link.pathname+link.search)).status).toBe(200);
    expect((await new Browser(config).hit(link.pathname+link.search)).status).toBe(404);
    expect(siteverify).toHaveBeenCalledTimes(6);
  } finally {vi.unstubAllGlobals();}
});

it('aggregates IPv6 /64 and mapped IPv4 at the login route',async()=>{
  const browser=new Browser({...base,OPEN_SIGNUP:'free'});
  await browser.hit('/auth/login');
  const addresses=Array.from({length:10},(_,n)=>n%2 ? '2001:db8::'+(n+1) : '2001:0db8:0000:0000:0000:0000:0000:000'+(n+1));
  addresses.push('2001:db8:0:0:1::1','2001:db8:0:1::1');
  addresses.push(...Array<string>(9).fill('192.0.2.10'),'::ffff:192.0.2.10','0:0:0:0:0:ffff:c000:020a','192.0.2.11','invalid');
  for (const [index,address] of addresses.entries()) {
    await browser.hit('/auth/login',{email:'guest'+index+'@customer.example'},{'CF-Connecting-IP':address});
  }
  expect(sends.map(mail=>mail.to)).toEqual(addresses.flatMap((_,n)=>[10,22,24].includes(n) ? [] : ['guest'+n+'@customer.example']));
});

it('reserves global daily login capacity atomically and counts failed provider attempts',async()=>{
  const attempted=vi.fn(async()=>{throw new Error('Synthetic transport error');});
  const browser=new Browser({...base,OPEN_SIGNUP:'free',MAX_LOGIN_SENDS_PER_DAY:'3',EMAIL:{send:attempted} as SendEmail});
  await browser.hit('/auth/login');
  await db.prepare(`INSERT INTO login_tokens(id,email,ip_hmac,expires_at,created_at)
    VALUES ('prior','prior@customer.example','old',unixepoch()+900,unixepoch()),
           ('yesterday','prior@customer.example','old',0,unixepoch('now','start of day')-1)`).run();
  const submit=(n:number)=>browser.hit('/auth/login',{email:'eligible'+n+'@customer.example'},{'CF-Connecting-IP':'192.0.2.'+n});
  const responses=await Promise.all(Array.from({length:8},(_,index)=>submit(index+1)));
  expect(responses.every(response=>response.status===200)).toBe(true);
  await submit(9);
  expect(attempted).toHaveBeenCalledTimes(2);
  expect(await db.prepare("SELECT count(*) AS n FROM login_tokens WHERE send_reserved=1 AND id!='yesterday'").first('n')).toBe(3);
});

async function requestSignup(browser:Browser,email:string) {
  await browser.hit('/auth/login');
  expect((await browser.hit('/auth/login',{email},{'CF-Connecting-IP':'192.0.2.8'})).status).toBe(200);
  return sends.at(-1)?.text.split(' ').at(-1);
}

it.each([undefined,'true'])('keeps signups invite-only when OPEN_SIGNUP is %s',async(OPEN_SIGNUP)=>{
  expect(await requestSignup(new Browser({...base,OPEN_SIGNUP}),'new@outside.example')).toBeUndefined();
});

it('binds the confirmation to the requesting browser and creates one Free workspace',async()=>{
  const config={...base,OPEN_SIGNUP:'free'};
  const browser=new Browser(config);
  const other=new Browser(config);
  const url=await requestSignup(browser,'new@outside.example');
  const token=new URL(url!).searchParams.get('t')!;
  await other.hit('/auth/login');
  expect((await other.hit(url!)).status).toBe(404);
  expect((await other.hit('/auth/verify',{token})).status).toBe(404);
  expect((await browser.hit(url!)).status).toBe(200);
  expect((await Promise.all([
    browser.hit('/auth/verify',{token}),browser.hit('/auth/verify',{token}),
  ])).map(response=>response.status).sort()).toEqual([303,404]);
  expect(browser.jar.get('__Host-il_login')).toBe('');
  const second=await requestSignup(browser,'new@outside.example');
  expect((await browser.hit('/auth/verify',{token:new URL(second!).searchParams.get('t')!})).status).toBe(303);
  const {results}=await db.prepare("SELECT t.plan,m.role FROM tenants t JOIN memberships m ON m.tenant_id=t.id JOIN users u ON u.id=m.user_id WHERE u.email=?").bind('new@outside.example').all();
  expect(results).toEqual([{plan:'free',role:'owner'}]);
  expect(await db.prepare("SELECT count(*) n FROM tenants WHERE plan='free'").first('n')).toBe(1);
});

it('excludes active hosted domains at request and confirmation',async()=>{
  const browser=new Browser({...base,OPEN_SIGNUP:'free'});
  expect(await requestSignup(browser,hosted)).toBeUndefined();
  const url=await requestSignup(browser,'new@outside.example');
  const token=new URL(url!).searchParams.get('t')!;
  expect((await browser.hit(url!)).status).toBe(200);
  await activateDomain(db,'ten_a',id('dom'),'outside.example',null);
  expect((await browser.hit(url!)).status).toBe(404);
  expect((await browser.hit('/auth/verify',{token})).status).toBe(404);
  expect(await db.prepare("SELECT count(*) n FROM users WHERE email=?").bind('new@outside.example').first('n')).toBe(0);
});

it('keeps owner compose atomic and idempotent and threads a real inbound reply',async()=>{
  const browser=new Browser(base);
  await browser.login();
  const start=await browser.hit('/console');
  expect(start.headers.get('Location')).toBe('/t/shop-a/console/threads');
  const path='/t/shop-a/console/compose?mailbox=help%40shop-a.example';
  await db.prepare("INSERT INTO domains(id,tenant_id,name,status,created_at,updated_at) VALUES ('disabled','ten_a','disabled.example','disabled',0,0)").run();
  const fields={from_local:'help',from_domain:'shop-a.example',to:'buyer@customer.example',subject:'Synthetic opening',
    body:'Hello from this workspace',idempotency_key:'00'.repeat(32)};
  for (const [changes,status] of [
    [{from_domain:'shop-b.example'},404],[{from_domain:'disabled.example'},404],[{from_local:'help',to:'help@shop-a.example'},422],
    [{subject:' '.repeat(5)},422],[{subject:'x'.repeat(301)},422],[{body:'Your verification code is 432187'},422],
  ] as const) expect((await browser.hit(path,{...fields,...changes})).status).toBe(status);
  const sameLoginSender=new Browser({...base,LOGIN_FROM:'help@shop-a.example'});
  for (const [key,value] of browser.jar) sameLoginSender.jar.set(key,value);
  expect((await sameLoginSender.hit(path,fields)).status).toBe(422);
  expect(await (await browser.hit('/console/threads?mailbox=sales%40shop-b.example')).text()).toContain('No threads match these filters.');
  expect(await db.prepare('SELECT count(*) AS n FROM outbound').first('n')).toBe(0);
  const responses=await Promise.all([browser.hit(path,fields),browser.hit(path,fields)]);
  expect(responses.map(response=>response.status)).toEqual([303,303]);
  const detail=responses[0].headers.get('Location')!;
  expect(responses[1].headers.get('Location')).toBe(detail);
  const thread=detail.split('?')[0].split('/').at(-1)!;
  const page=await (await browser.hit(detail)).text();
  expect(page).toContain('Outbound · Sent');
  expect(page).toContain(fields.body);
  expect(page).not.toContain('No text body');
  expect(sends.filter(send=>send.text===fields.body)).toHaveLength(1);
  expect((await browser.hit(path,{...fields,body:'different'})).status).toBe(409);
  expect(await db.prepare('SELECT count(*) AS n FROM threads WHERE tenant_id=? AND our_addr=?')
    .bind('ten_a','help@shop-a.example').first('n')).toBe(1);
  expect(await db.prepare('SELECT created_by,decided_by,status FROM outbound WHERE tenant_id=? AND thread_id=?')
    .bind('ten_a',thread).first()).toEqual({created_by:'human:usr_a',decided_by:'human:usr_a',status:'sent'});
  const raw='From: buyer@customer.example\r\nTo: help@shop-a.example\r\nSubject: Re: Synthetic opening\r\nMessage-ID: <reply@customer.example>\r\n\r\nThanks for your note.';
  const headers=new Headers({subject:'Re: Synthetic opening',from:'buyer@customer.example'});
  const message={from:'buyer@customer.example',to:'help@shop-a.example',headers,rawSize:new TextEncoder().encode(raw).length,
    raw:new Response(raw).body!,setReject:vi.fn()};
  await inbound(message as unknown as ForwardableEmailMessage,base,{waitUntil(){}});
  expect(await db.prepare("SELECT state FROM threads WHERE tenant_id='ten_a' AND id=?").bind(thread).first('state')).toBe('triaged');
  expect(await (await browser.hit(detail)).text()).toContain('Thanks for your note.');
});

it('rejects approver sends and preserves expired-lease fencing, labels and reply replays',async()=>{
  const browser=new Browser({...base,MAX_GLOBAL_SENDS_PER_DAY:'0'});
  await browser.login();
  const detail='/t/shop-a/console/threads/thr_a';
  const reply={action:'reply',version:'0',body:'A synthetic reply',idempotency_key:'aa'.repeat(32)};
  await db.prepare("UPDATE memberships SET role='approver' WHERE tenant_id='ten_a' AND user_id='usr_a'").run();
  const list='/t/shop-a/console/threads';
  expect(await (await browser.hit(list)).text()).not.toContain('>Write</a>');
  expect(await (await browser.hit(detail)).text()).not.toContain('name="action" value="reply"');
  const counts=async()=>db.prepare('SELECT (SELECT count(*) FROM threads) AS threads,(SELECT count(*) FROM outbound) AS outbound,(SELECT count(*) FROM audit_log) AS audit').first();
  const before=await counts();
  for (const response of [await browser.hit('/console/compose'),await browser.hit('/console/compose',reply),await browser.hit(detail,reply),
    await browser.hit('/console/webhooks')]) expect(response.status).toBe(403);
  expect(await counts()).toEqual(before);
  await db.prepare("UPDATE memberships SET role='owner' WHERE tenant_id='ten_a' AND user_id='usr_a'").run();
  await db.prepare("UPDATE threads SET state='ignored',category='updates' WHERE tenant_id='ten_a' AND id='thr_a'").run();
  expect((await browser.hit(detail,{action:'label',version:'0',category:'primary',tags_add:'vip,vip'})).status).toBe(303);
  expect(await db.prepare("SELECT state,category,tags FROM threads WHERE tenant_id='ten_a' AND id='thr_a'").first())
    .toEqual({state:'ignored',category:'primary',tags:'["vip"]'});
  expect(await (await browser.hit(list+'?tag=vip')).text()).toContain('Quote 42');
  await db.prepare("UPDATE threads SET state='claimed',lease_owner='agent',lease_until=unixepoch()+10 WHERE tenant_id='ten_a' AND id='thr_a'").run();
  reply.version='1';
  expect((await browser.hit(detail,reply)).status).toBe(409);
  await db.prepare("UPDATE threads SET lease_until=unixepoch()-1 WHERE tenant_id='ten_a' AND id='thr_a'").run();
  expect((await browser.hit(detail,{...reply,version:'0'})).status).toBe(409);
  expect((await browser.hit(detail,reply)).status).toBe(303);
  expect((await browser.hit(detail,reply)).status).toBe(303);
  expect(await db.prepare("SELECT state,fence,lease_owner,lease_until FROM threads WHERE tenant_id='ten_a' AND id='thr_a'").first())
    .toEqual({state:'waiting_reply',fence:1,lease_owner:null,lease_until:null});
  expect(await db.prepare("SELECT status,created_by FROM outbound WHERE tenant_id='ten_a' AND thread_id='thr_a'").all())
    .toMatchObject({results:[{status:'queued',created_by:'human:usr_a'}]});
});

it('backfills historical category rules equivalently in full and rowid windows',async()=>{
  const fixtures=[
    ['thr_otp','["otp"]',null,null],
    ['thr_auto','[]',null,'{"flags":["automated_sender"]}'],
    ['thr_mixed','[]',10,'{"flags":["automated_sender"]}'],
    ['thr_empty','[]',null,null],
    ['thr_missing_flags','[]',null,'{}'],
  ] as const;
  for (const [thread,tags,lastOutbound,entities] of fixtures) {
    await db.prepare("INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,state,tags,last_outbound_at,created_at,updated_at) VALUES (?,'ten_a',?,'list@shop-a.example','sender@customer.example','ignored',?,?,0,0)")
      .bind(thread,domA,tags,lastOutbound).run();
    if (entities) await db.prepare("INSERT INTO messages(id,tenant_id,domain_id,thread_id,from_addr,to_addrs,received_at,raw_key,raw_sha256,size_bytes,parse_status,entities) VALUES (?1,'ten_a',?2,?1,'sender@customer.example','[]',0,'fixture',?1,1,'ok',?3)")
      .bind(thread,domA,entities).run();
  }
  const rows=()=>db.prepare("SELECT id,category,state FROM threads WHERE tenant_id='ten_a' ORDER BY id").all();
  await db.prepare(categoryBackfill).run();
  const full=await rows();
  expect(full.results.filter(row=>row.category==='updates').map(row=>row.id)).toEqual(['thr_auto','thr_otp']);
  expect(full.results.filter(row=>row.category==='updates').every(row=>row.state==='ignored')).toBe(true);
  await db.prepare(categoryBackfill).run();
  expect((await rows()).results).toEqual(full.results);
  await db.prepare("UPDATE threads SET category='primary'").run();
  const upper=await db.prepare('SELECT max(rowid) AS upper FROM threads').first<number>('upper');
  for (let i=0;i<(upper ?? 0);i+=2) {
    await db.prepare(categoryBackfill.replace("WHERE category='primary'","WHERE rowid>?1 AND rowid<=?2 AND category='primary'")).bind(i,i+2).run();
  }
  expect((await rows()).results).toEqual(full.results);
});

it('rolls back new threads and replies when Free daily and monthly quotas are exhausted',async()=>{
  const browser=new Browser({...base,MAX_GLOBAL_SENDS_PER_DAY:'0'});
  await browser.login();
  await db.batch([
    db.prepare("UPDATE tenants SET plan='free' WHERE id='ten_a'"),
    db.prepare("UPDATE threads SET state='triaged' WHERE tenant_id='ten_a' AND id='thr_a'"),
  ]);
  const compose={from_local:'help',from_domain:'shop-a.example',to:'buyer@customer.example',subject:'Synthetic quota',
    body:'Keep this input',idempotency_key:'bb'.repeat(32)};
  const addSends=(count:number,when:number)=>db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?1)
    INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
      from_addr,to_addr,subject,body_text,based_on_version,created_at,updated_at)
      SELECT 'test_'||i,'ten_a',?2,'thr_a','tester','key_'||i,'hash','sent','sales@shop-a.example','buyer@customer.example',
        'Quota fixture','fixture',0,?3,?3 FROM n`).bind(count,domA,when).run();
  const day=await db.prepare("SELECT unixepoch('now','start of day') AS day").first<number>('day');
  const month=await db.prepare("SELECT unixepoch('now','start of month') AS month").first<number>('month');
  for (const [count,when] of [[20,day!],[100,month!]]) {
    await addSends(count,when);
    const response=await browser.hit('/console/compose',compose);
    expect(response.status).toBe(422);
    expect(await response.text()).toContain('Keep this input');
    expect((await browser.hit('/console/threads/thr_a',{action:'reply',version:'0',body:'Test',idempotency_key:'cc'.repeat(32)})).status).toBe(422);
    expect(await db.prepare("SELECT count(*) AS n FROM threads WHERE tenant_id='ten_a'").first('n')).toBe(1);
    expect(await db.prepare("SELECT count(*) AS n FROM outbound WHERE tenant_id='ten_a'").first('n')).toBe(count);
    await db.prepare("DELETE FROM outbound WHERE tenant_id='ten_a'").run();
  }
});

it('offers one authenticated PNG from real related mail and rejects spoofed and unavailable previews',async()=>{
  const browser=new Browser();
  await browser.login();
  const raw=new Response(relatedPreview);
  await inbound({raw:raw.body!,rawSize:new TextEncoder().encode(relatedPreview).length,from:'accounts@vendor.example',
    to:'sales@shop-a.example',headers:new Headers({subject:'Invoice and support ticket'}),setReject:vi.fn()},base,{waitUntil(){}});
  const row=await db.prepare("SELECT id,thread_id,entities,raw_key FROM messages WHERE tenant_id='ten_a' AND subject='Invoice and support ticket'")
    .first<{id:string;thread_id:string;entities:string;raw_key:string}>();
  expect(row).toBeTruthy();
  const entities=JSON.parse(row!.entities);
  expect(entities.attachments).toHaveLength(3);
  expect(entities.attachments[0]).toMatchObject({name:'billing-chart.png',inline:true,preview:true});
  expect(entities.attachments.slice(1).every((item:{preview?:boolean})=>!item.preview)).toBe(true);
  expect(entities.counters.remote_images_removed).toBe(1);

  const thread='/t/shop-a/console/threads/'+row!.thread_id;
  const reader=await browser.hit(thread);
  expect(reader.headers.get('Content-Security-Policy')).toContain("img-src 'self'");
  const content=await reader.text();
  expect(content).toContain('Verification / OTP'); // Topic controls stay visible independently of matched topics.
  expect(content).toContain('1 remote image blocked');
  expect(content).not.toContain('https://tracking.vendor.example');
  expect(content.match(/<img src=/g)).toHaveLength(1);
  const endpoint='/t/shop-a/console/messages/'+row!.id;
  const success=await browser.hit(endpoint+'/preview/0');
  expect(success.status).toBe(200);
  expect(success.headers.get('Content-Type')).toBe('image/png');
  expect(success.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
  expect(success.headers.get('Cache-Control')).toBe('no-store, private');
  const png=await success.arrayBuffer();
  expect(new DataView(png).getUint32(16)).toBe(300);
  expect(new DataView(png).getUint32(20)).toBe(168);
  for (const index of [1,2,3,99]) expect((await browser.hit(endpoint+'/preview/'+index)).status).toBe(404);
  expect((await browser.hit(endpoint+'/raw')).headers.get('Content-Disposition')).toMatch(/^attachment;/);
  expect((await hit(endpoint+'/preview/0')).status).toBe(303);

  const get=vi.fn(async()=>null);
  const unauthorized=new Browser({...base,MAIL:{get} as unknown as R2Bucket});
  for (const [key,value] of browser.jar) unauthorized.jar.set(key,value);
  await db.prepare("INSERT INTO memberships(tenant_id,user_id,role,created_at) VALUES ('ten_b','usr_a','approver',0)").run();
  for (const path of [endpoint.replace('/shop-a/','/shop-b/')+'/preview/0',
    '/t/shop-a/console/messages/msg_b/preview/0']) expect((await unauthorized.hit(path)).status).toBe(404);
  await db.prepare("UPDATE messages SET raw_purged=1 WHERE tenant_id='ten_a' AND id=?").bind(row!.id).run();
  expect((await unauthorized.hit(endpoint+'/preview/0')).status).toBe(404);
  await db.prepare("UPDATE messages SET raw_purged=0,raw_key='ephemeral/ten_a/protected.eml' WHERE tenant_id='ten_a' AND id=?")
    .bind(row!.id).run();
  expect((await unauthorized.hit(endpoint+'/preview/0')).status).toBe(404);
  expect((await unauthorized.hit(endpoint+'/raw')).status).toBe(404);
  await db.prepare("UPDATE messages SET raw_key=?,size_bytes=2000000 WHERE tenant_id='ten_a' AND id=?")
    .bind(row!.raw_key,row!.id).run();
  expect((await unauthorized.hit(endpoint+'/preview/0')).status).toBe(404);
  expect(get).not.toHaveBeenCalled();

  const cancelled=vi.fn(async()=>{});
  const oversized=vi.fn(async()=>({size:2_000_000,body:{cancel:cancelled}}));
  const bounded=new Browser({...base,MAIL:{get:oversized} as unknown as R2Bucket});
  for (const [key,value] of browser.jar) bounded.jar.set(key,value);
  await db.prepare("UPDATE messages SET size_bytes=? WHERE tenant_id='ten_a' AND id=?")
    .bind(new TextEncoder().encode(relatedPreview).length,row!.id).run();
  expect((await bounded.hit(endpoint+'/preview/0')).status).toBe(404);
  expect(oversized).toHaveBeenCalledWith(row!.raw_key,{range:{offset:0,length:1024*1024}});
  expect(cancelled).toHaveBeenCalledOnce();

  await db.prepare("UPDATE messages SET subject='[OTP]',body_text='Private synthetic OTP sentinel' WHERE tenant_id='ten_a' AND id=?")
    .bind(row!.id).run();
  expect(await (await browser.hit(thread)).text()).not.toContain('Private synthetic OTP sentinel');
  expect(await (await browser.hit(endpoint)).text()).toContain('[OTP available through get_otp]');
  expect((await unauthorized.hit(endpoint+'/preview/0')).status).toBe(404);
  expect((await unauthorized.hit(endpoint+'/raw')).status).toBe(404);
  expect(get).not.toHaveBeenCalled();
});

it('combines topic and signal filters on stored rows and keeps manual corrections separate from category',async()=>{
  const browser=new Browser();
  await browser.login();
  const list='/t/shop-a/console/threads';
  const detail=list+'/thr_a';
  await db.prepare("UPDATE threads SET subject='Invoice and support ticket',category='updates',tags='[\"sales\"]' WHERE tenant_id='ten_a' AND id='thr_a'").run();
  await db.prepare("UPDATE messages SET entities='{\"attachments\":[{\"name\":\"report.pdf\",\"content_type\":\"application/pdf\",\"size\":42}]}' WHERE tenant_id='ten_a' AND id='msg_a'").run();
  const listing=async(query:string)=> (await browser.hit(list+query)).text();
  for (const topic of ['billing','support','sales']) {
    expect(await listing('?category=updates&flag=attached&topic='+topic)).toContain('Invoice and support ticket</a>');
  }
  expect(await listing('?category=primary&flag=attached&topic=billing')).toContain('No threads match');
  expect(await listing('?flag=replied')).toContain('No threads match');
  expect(await (await browser.hit(detail)).text()).toMatch(/class="stamp topic">Billing \/ Invoice/);
  expect((await browser.hit(detail,{action:'topic',topic:'billing',topic_mode:'hide',version:'0'})).status).toBe(303);
  expect(await listing('?topic=billing')).toContain('No threads match');
  expect((await browser.hit(detail,{action:'topic',topic:'newsletter',topic_mode:'add',version:'1'})).status).toBe(303);
  expect(await listing('?topic=newsletter&category=updates')).toContain('Invoice and support ticket</a>');
  expect((await browser.hit(detail,{action:'topic',topic:'billing',topic_mode:'auto',version:'2'})).status).toBe(303);
  expect(await listing('?topic=billing')).toContain('Invoice and support ticket</a>');
  await db.prepare("UPDATE threads SET subject='Reinvoiced and account-supporting notes' WHERE tenant_id='ten_a' AND id='thr_a'").run();
  expect(await listing('?topic=billing')).toContain('No threads match');
  expect(await listing('?topic=support')).toContain('No threads match');
  expect(await listing('?topic=newsletter')).toContain('Reinvoiced and account-supporting notes</a>');
  expect(await db.prepare("SELECT category FROM threads WHERE tenant_id='ten_a' AND id='thr_a'").first('category')).toBe('updates');
});

it('looks up status within each tenant thread for the default and outbound-filtered Mail lists',async()=>{
  await db.batch([
    db.prepare("UPDATE threads SET updated_at=10 WHERE tenant_id='ten_a' AND id='thr_a'"),
    db.prepare("UPDATE threads SET subject='Foreign delivery',updated_at=30 WHERE tenant_id='ten_b' AND id='thr_b'"),
    db.prepare(`INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,subject,state,updated_at,created_at)
      VALUES ('thr_wait','ten_a',?,'sales@shop-a.example','buyer@customer.example','Held approval','needs_approval',20,0)`).bind(domA),
  ]);
  const outbound=(id:string,tenant:string,domain:string,thread:string,status:string)=>db.prepare(`INSERT INTO outbound
    (id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,from_addr,to_addr,subject,body_text,based_on_version,created_at,updated_at)
    VALUES (?1,?2,?3,?4,'human:test',?1,'synthetic',?5,'from@shop-a.example','buyer@customer.example','Subject','Body',0,1,1)`)
    .bind(id,tenant,domain,thread,status);
  await db.batch([
    outbound('out_a','ten_a',domA,'thr_a','sent'),
    outbound('out_wait','ten_a',domA,'thr_wait','held'),
    outbound('out_b','ten_b',domB,'thr_b','sent'),
  ]);

  let listQuery='';
  const traced=new Proxy(db,{get(target,property){
    if (property==='prepare') return (sql:string)=>{
      if (sql.includes(' AS attribute_list') && sql.includes('ORDER BY t.updated_at DESC')) listQuery=sql;
      return target.prepare(sql);
    };
    const value=Reflect.get(target,property,target);
    return typeof value==='function' ? value.bind(target) : value;
  }});
  const browser=new Browser({...base,DB:traced});
  await browser.login();
  const list='/t/shop-a/console/threads';
  for (const [flag,subjects] of [
    [null,['Held approval','Quote 42']],
    ['replied',['Quote 42']],
    ['pending',['Held approval']],
  ] as const) {
    const screen=await (await browser.hit(list+(flag ? '?flag='+flag : ''))).text();
    expect([...screen.matchAll(/<a href="[^"]+\/threads\/thr_[^"]*"[^>]*>([^<]+)<\/a>/g)].map(match=>match[1]))
      .toEqual(subjects);
    expect(screen).not.toContain('Foreign delivery');
    const {results}=await db.prepare('EXPLAIN QUERY PLAN '+listQuery)
      .bind('ten_a',...Array(9).fill(null),flag).all<{detail:string}>();
    const outboundLookups=results.filter(row=>/\b(?:SEARCH|SCAN) o\b/.test(row.detail));
    expect(outboundLookups.length).toBeGreaterThanOrEqual(2);
    for (const {detail} of outboundLookups) {
      expect(detail).toMatch(/INDEX outbound_thread \(tenant_id=\? AND thread_id=\? AND status=\?\)/);
    }
  }
  expect((await db.prepare("SELECT id,status FROM outbound ORDER BY id").all()).results).toEqual([
    {id:'out_a',status:'sent'},{id:'out_b',status:'sent'},{id:'out_wait',status:'held'},
  ]);
});

it('limits mailbox navigation while retaining a selected mailbox beyond the list',async()=>{
  await db.prepare(`WITH RECURSIVE boxes(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM boxes WHERE n<105)
    INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,subject,state,last_actor,created_at,updated_at)
    SELECT 'thr_box'||n,'ten_a',?,printf('box%03d@shop-a.example',n),'buyer@customer.example',
      'Mailbox subject '||n,'triaged','system',0,0 FROM boxes`).bind(domA).run();
  const browser=new Browser();
  await browser.login();
  const list=await browser.hit('/console/threads');
  expect(list.status).toBe(200);
  const sidebar=(await list.text()).split('<aside class="mailboxes"')[1].split('</aside>')[0];
  expect(sidebar.match(/href="[^"]*mailbox=/g)).toHaveLength(100);
  const filtered=await browser.hit('/console/threads?mailbox=box105@shop-a.example');
  expect(filtered.status).toBe(200);
  const page=await filtered.text();
  expect(page).toMatch(/<option value="box105@shop-a\.example"\s+selected>/);
  expect(page).toContain('Mailbox subject 105');
  expect(page).not.toContain('Mailbox subject 104');
});

it('counts distinct explicit scopes before issuing a token',async()=>{
  const browser=new Browser();
  await browser.login();
  const issue=(scope:string[],preset='')=>browser.hit('/console/agents',{action:'issue',agent:'reader',domain:domA,scope,preset});
  expect((await issue(Array(5).fill('read'))).status).toBe(200);
  expect((await issue(['read','draft','sync','otp','other'],'reader')).status).toBe(400);
  expect((await db.prepare("SELECT scopes FROM tokens WHERE tenant_id='ten_a'").all()).results)
    .toEqual([{scopes:JSON.stringify(['read:'+domA])}]);
});

it.each(['send_failed','E_RATE_LIMIT_EXCEEDED','timeout'])('logs only a fixed login delivery outcome for %s',async(code)=>{
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  const send=vi.fn(async()=>{
    if (code!=='timeout') throw Object.assign(new Error(owner),{code:code==='send_failed' ? owner : code});
    await vi.advanceTimersByTimeAsync(30_000);
    return new Promise<never>(()=>{});
  });
  try {
    const browser=new Browser({...base,EMAIL:{send} as SendEmail});
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    expect(await requestSignup(browser,owner)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([[{event:'login_link_send_failed',code}]]);
    expect(vi.getTimerCount()).toBe(0);
    warn.mockClear();
    expect(await requestSignup(new Browser(),owner)).toContain('/auth/verify?t=');
    expect(warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    warn.mockRestore();
  }
});

it('keeps all active compose senders available beyond the domain navigation limit',async()=>{
  await db.prepare(`WITH RECURSIVE names(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM names WHERE n<105)
    INSERT INTO domains(id,tenant_id,name,status,created_at,updated_at)
    SELECT 'dom_'||n,'ten_a',printf('a%03d.example',n),'active',0,0 FROM names`).run();
  const browser=new Browser();
  await browser.login();
  const path='/console/compose?mailbox=sales%40a105.example';
  const response=await browser.hit(path);
  expect(response.status).toBe(200);
  const page=await response.text();
  const sidebar=page.split('<aside class="mailboxes"')[1].split('</aside>')[0];
  expect(sidebar).toContain('a100.example');
  expect(sidebar).not.toContain('a101.example');
  expect(page).toMatch(/<option value="a105\.example"\s+selected>/);
  const unfiltered=await (await browser.hit('/console/compose')).text();
  expect(unfiltered).toContain('<option value="a105.example"');
  expect(unfiltered).not.toContain('<option value="shop-b.example"');
  const retry=await browser.hit(path,{from_local:'sales',from_domain:'a104.example',to:'buyer@customer.example',
    subject:'Synthetic message',body:' ',idempotency_key:'00'.repeat(32)});
  expect(retry.status).toBe(422);
  expect(await retry.text()).toMatch(/<option value="a104\.example"\s+selected>/);
});
