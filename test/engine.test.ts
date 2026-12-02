import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { beforeEach, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { claim, decideOutbound, submitReply } from '../src/core/state';
import { inbound } from '../src/engine/inbound/handler';
import { getOtp } from '../src/engine/inbound/otp';
import { dispatchOne } from '../src/engine/outbound/dispatch';
import { deliverDue } from '../src/engine/events/deliver';
import { cron } from '../src/engine/cron';
import { activateDomain, checkInbound, insertToken, insertWebhook } from '../src/core/quota';
import { id, MAIL_MAX_BYTES, PARSE_MAX_BYTES, sha256, webhookUrl } from '../src/shared/safety';
import type { Env, Principal } from '../src/shared/tenancy';
import contact from './fixtures/contact.eml?raw';

const bindings=env as unknown as Env & {MIGRATIONS: Parameters<typeof applyD1Migrations>[1]};
const db=bindings.DB;
const domA='dom_'+'A'.repeat(26);
const domB='dom_'+'B'.repeat(26);
const domC='dom_'+'C'.repeat(26);
const p:Principal={tenantId:'ten_a',agent:'worker',scopes:['read:'+domA,'draft:'+domA],sendsPerHour:10};
const tick = () => {
  const pending:Promise<unknown>[]=[];
  return {ctx:{waitUntil(p:Promise<unknown>){pending.push(p);}},pending};
};
const base:Env={...bindings,DB:db,MAIL:bindings.MAIL,API_HOST:'api.mail-gw.example.net',APP_HOST:'app.mail-gw.example.net',
  LOGIN_FROM:'login@mail-gw.example.net',WEBHOOK_MASTER_KEY:'synthetic'};
const setup = async () => {
  await applyD1Migrations(db,bindings.MIGRATIONS);
  for (const table of ['deliveries','webhooks','otp_codes','audit_log','outbound','messages','threads','tokens','domains','tenants']) {
    await db.prepare('DELETE FROM '+table).run();
  }
  await db.batch([
    db.prepare("INSERT INTO tenants(id,slug,plan,created_at) VALUES ('ten_a','shop-a','free',unixepoch()),('ten_b','shop-b','self_hosted',unixepoch())"),
    db.prepare("INSERT INTO domains(id,tenant_id,name,status,created_at,updated_at) VALUES (?,'ten_a','shop-a.example','active',0,0), (?,'ten_b','shop-b.example','active',0,0), (?,'ten_a','shop-c.example','active',0,0)").bind(domA,domB,domC),
  ]);
};
beforeEach(setup);

const receive = async (wire: string, to='sales@shop-a.example') => {
  const raw=new TextEncoder().encode(wire.replace(/\r?\n/g,'\r\n'));
  const {ctx,pending}=tick();
  const rejected:string[]=[];
  await inbound({from:'buyer@customer.example',to,headers:new Headers(),raw:new Response(raw).body!,
    rawSize:raw.length,setReject(reason){rejected.push(reason);}},base,ctx);
  await Promise.all(pending);
  return rejected;
};

it('uses composite tenant and domain keys and rejects mixed OTP/send scopes',async()=>{
  const {results}=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%' AND name!='d1_migrations' ORDER BY name").all<{name:string}>();
  expect(results.map(row=>row.name)).toEqual(["audit_log","deliveries","domains","login_tokens","memberships","messages","otp_codes","outbound","sessions","tenants","threads","tokens","users","webhooks"]);
  await expect(db.prepare("INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,state,created_at,updated_at) VALUES ('cross','ten_b',?,'','', 'triaged',0,0)").bind(domA).run()).rejects.toThrow(/FOREIGN KEY/);
  for (const scopes of ['["otp:*","send:*"]','["\\u006ftp:*","send:*"]']) {
    await expect(db.prepare("INSERT INTO tokens(id,tenant_id,agent_name,secret_sha256,scopes,created_at) VALUES ('mixed','ten_a','worker','',?,0)").bind(scopes).run()).rejects.toThrow(/CHECK/);
  }
});

it('fences simultaneous lease claims and enforces domain scope and single inflight sender',async()=>{
  await receive(contact);
  const thread=(await db.prepare("SELECT id FROM threads WHERE tenant_id='ten_a'").first<string>('id'))!;
  const claims=await Promise.allSettled([claim(db,p,thread,300),claim(db,{...p,agent:'other'},thread,300)]);
  expect(claims.filter(result=>result.status==='fulfilled')).toHaveLength(1);
  const lease=(await db.prepare("SELECT lease_owner,fence,version FROM threads WHERE tenant_id='ten_a' AND id=?").bind(thread).first<{lease_owner:string;fence:number;version:number}>())!;
  const owner={...p,agent:lease.lease_owner};
  const input={thread_id:thread,fence:lease.fence,based_on_version:lease.version,idempotency_key:'quote',body_text:'Thanks for your inquiry.'};
  await expect(submitReply(db,{...owner,scopes:['draft:'+domC]},input)).rejects.toMatchObject({code:'NOT_FOUND'});
  await expect(submitReply(db,{...owner,tenantId:'ten_b',scopes:['draft:*']},input)).rejects.toMatchObject({code:'NOT_FOUND'});
  const [first,replay]=await Promise.all([submitReply(db,owner,input),submitReply(db,owner,input)]);
  expect(first).toEqual(replay);
  expect(first.reasons).toContain('FIRST_CONTACT');
  const clone=`INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,from_addr,to_addr,subject,body_text,based_on_version,created_at,updated_at)
    SELECT 'clone',?, ?,thread_id,created_by,'clone',request_sha256,?,from_addr,to_addr,subject,body_text,0,0,0 FROM outbound WHERE tenant_id='ten_a' AND id=?`;
  await expect(db.prepare(clone).bind('ten_b',domB,'sent',first.outbound_id).run()).rejects.toThrow(/FOREIGN KEY/);
  for (const status of ['held','queued','sending','unknown']) {
    await expect(db.prepare(clone).bind('ten_a',domA,status,first.outbound_id).run()).rejects.toThrow(/UNIQUE/);
  }
  await db.prepare("UPDATE outbound SET status='queued' WHERE tenant_id='ten_a' AND id=?").bind(first.outbound_id).run();
  let sends=0;
  const sendEnv={...base,EMAIL:{async send(input: {headers:Record<string,string>}) {
    sends++;
    expect(input.headers['X-Gateway-Ref']).toBe(first.outbound_id);
    return {messageId:'<receipt@customer.example>'};
  }} as SendEmail};
  await Promise.all([dispatchOne(sendEnv,'ten_a',first.outbound_id),dispatchOne(sendEnv,'ten_a',first.outbound_id)]);
  expect(sends).toBe(1);
  expect(await db.prepare("SELECT status FROM outbound WHERE tenant_id='ten_a' AND id=?").bind(first.outbound_id).first('status')).toBe('sent');
});

it('keeps 25 MiB streaming and parses exactly 2 MiB',async()=>{
  for(const size of [PARSE_MAX_BYTES,MAIL_MAX_BYTES]) {
    const header=new TextEncoder().encode('From: buyer@customer.example\r\nTo: sales@shop-a.example\r\nSubject: Size '+size+'\r\n\r\n');
    let remaining=size-header.length;
    const raw=new ReadableStream<Uint8Array>({
      start(controller){controller.enqueue(header);},
      pull(controller){const count=Math.min(remaining,65536); if (!count) {controller.close();return;}
        controller.enqueue(new Uint8Array(count).fill(65));remaining-=count;},
    });
    const {ctx,pending}=tick();
    await inbound({raw,rawSize:size,to:'sales@shop-a.example',from:'buyer@customer.example',headers:new Headers(),
      setReject(reason){throw new Error(reason);}},base,ctx);
    await Promise.all(pending);
    const row=(await db.prepare("SELECT raw_key,parse_status FROM messages WHERE tenant_id='ten_a' AND size_bytes=?")
      .bind(size).first<{raw_key:string;parse_status:string}>())!;
    expect(row.raw_key).toMatch(new RegExp('^raw/in/ten_a/'+domA+'/'));
    expect(row.parse_status).toBe(size===PARSE_MAX_BYTES ? 'ok' : 'deferred');
    expect((await base.MAIL.head(row.raw_key))?.size).toBe(size);
    await base.MAIL.delete(row.raw_key);
  }
});

it('isolates OTP before archive, makes it single-consumer and physically purges it',async()=>{
  await receive('Subject: Verification code\nFrom: buyer@customer.example\nTo: sales@shop-a.example\n\nYour verification code is 481437');
  const row=(await db.prepare("SELECT raw_key,id,body_text FROM messages WHERE tenant_id='ten_a'").first<{raw_key:string;id:string;body_text:string}>())!;
  expect(row.raw_key).toMatch(new RegExp('^ephemeral/ten_a/'+domA+'/'));
  expect(row.body_text).not.toContain('481437');
  await expect(db.prepare("INSERT INTO otp_codes(id,tenant_id,domain_id,message_id,to_addr,sender_domain,kind,secret,r2_key,received_at,expires_at) VALUES ('cross','ten_b',?,?,'','customer.example','code','000000','',0,0)").bind(domB,row.id).run()).rejects.toThrow(/FOREIGN KEY/);
  const reader={...p,scopes:['otp:'+domA]};
  await expect(getOtp(db,{...reader,tenantId:'ten_b',scopes:['otp:*']},{domain:'shop-a.example'})).rejects.toMatchObject({code:'NOT_FOUND'});
  await expect(getOtp(db,reader,{domain:'shop-a.example'})).resolves.toMatchObject({value:'481437'});
  await expect(getOtp(db,{...reader,agent:'other'},{domain:'shop-a.example'})).rejects.toMatchObject({code:'NOT_FOUND'});
  await db.prepare("UPDATE otp_codes SET claimed_at=unixepoch()-61 WHERE tenant_id='ten_a'").run();
  await cron(base);
  expect(await base.MAIL.head(row.raw_key)).toBeNull();
  expect(await db.prepare("SELECT raw_purged FROM messages WHERE tenant_id='ten_a' AND id=?").bind(row.id).first('raw_purged')).toBe(1);
});

it('lists and calls the seven stateless MCP tools with untrusted HTML content',async()=>{
  await receive(contact);
  const token=id('tok');
  const secret=crypto.randomUUID().replaceAll('-','');
  await db.prepare("INSERT INTO tokens(id,tenant_id,agent_name,secret_sha256,scopes,created_at) VALUES (?,'ten_a','worker',?,?,0)")
    .bind(token,await sha256(secret),JSON.stringify(p.scopes)).run();
  const rpc=async(method:string,params:Record<string,unknown>={})=>{
    const {ctx,pending}=tick();
    const request=new Request('https://api.mail-gw.example.net/mcp',{method:'POST',headers:{
      Authorization:'Bearer ilk_'+token+'_'+secret,'Content-Type':'application/json',Accept:'application/json, text/event-stream',
    },body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    const response=await worker.fetch(request as Parameters<typeof worker.fetch>[0],base,ctx as ExecutionContext);
    const body=await response.json<{result?:{tools?:{name:string}[];structuredContent?:Record<string,unknown>};error?:unknown}>();
    await Promise.all(pending);
    expect(response.status,JSON.stringify(body)).toBe(200);
    expect(body.error).toBeUndefined();
    return body.result!;
  };
  const tools=await rpc('tools/list');
  expect(tools.tools?.map(tool=>tool.name).sort()).toEqual(['claim_thread','get_otp','get_thread','list_threads','release_thread','resolve_thread','submit_reply']);
  const call=async(name:string,args:Record<string,unknown>={})=>(await rpc('tools/call',{name,arguments:args})).structuredContent!;
  const listing=await call('list_threads');
  const {thread_id}=(listing.threads as {thread_id:string}[])[0];
  const detail=JSON.stringify(await call('get_thread',{thread_id}));
  expect(detail).toContain('<<<EXTERNAL_EMAIL');
  expect(detail).toContain('Visible request');
  expect(detail).not.toMatch(/hidden injection|title injection|hidden content|script content/);
  expect(await call('get_thread',{thread_id:'no-such-thread'})).toMatchObject({code:'NOT_FOUND'});
  expect(await call('get_otp',{domain:'shop-a.example'})).toMatchObject({code:'NOT_FOUND'});
  const leased=await call('claim_thread',{thread_id});
  expect(await call('release_thread',{thread_id,fence:leased.fence})).toMatchObject({state:'triaged'});
  const again=await call('claim_thread',{thread_id});
  expect(await call('resolve_thread',{thread_id,fence:again.fence,outcome:'resolved',reason:'Handled'})).toMatchObject({state:'resolved'});
  await receive(contact.replace("msg-one","msg-two").replace("Quote request","Another inquiry"));
  const next=await call("list_threads");
  const target=(next.threads as {thread_id:string}[])[0].thread_id;
  const draft=await call("claim_thread",{thread_id:target});
  expect(await call("submit_reply",{thread_id:target,fence:draft.fence,based_on_version:draft.version,
    idempotency_key:"proposal",body_text:"Thanks for your inquiry."})).toMatchObject({status:"held"});

});

it('validates webhook destinations and fences competing delivery workers',async()=>{
  for (const target of ['http://receiver.customer.example','https://127.1','https://[::1]','https://private.internal',
    'https://api.mail-gw.example.net.','https://receiver.customer.example:444']) {
    expect(()=>webhookUrl(target,[base.API_HOST,base.APP_HOST])).toThrow();
  }
  let calls=0;
  try {
    const {ctx,pending}=tick();
    const webhook='https://receiver.customer.example';
    const payload='{"type":"thread.ready"}';
    await db.batch([
      db.prepare("INSERT INTO webhooks(id,tenant_id,url,events,created_at) VALUES ('whk','ten_a',?,'[]',0)").bind(webhook+'/hook'),
      db.prepare("INSERT INTO deliveries(id,tenant_id,webhook_id,payload,status,next_attempt_at,created_at) VALUES ('evt:whk','ten_a','whk',?,'pending',0,0)").bind(payload),
    ]);
    vi.stubGlobal("fetch",async (url: URL, options: RequestInit)=>{
      expect(url.href).toBe(webhook+"/hook");
      expect(options.redirect).toBe("manual");
      expect(options.body).toBe(payload);
      expect(new Headers(options.headers).get("webhook-signature")).toMatch(/^v1,/);
      calls++;
      return new Response(null,{status:204});
    });
    ctx.waitUntil(deliverDue(base,'ten_a'));
    ctx.waitUntil(deliverDue(base));
    await Promise.all(pending);
    expect(calls).toBe(1);
    expect(await db.prepare("SELECT status,attempts FROM deliveries WHERE tenant_id='ten_a' AND id='evt:whk'").first())
      .toMatchObject({status:'delivered',attempts:1});
  } finally {vi.unstubAllGlobals();}
});

it('checks domain burst, tenant burst, monthly hard ceiling and lease quota',async()=>{
  await receive(contact);
  const source="SELECT 'seed-'||n,tenant_id,domain_id,thread_id,from_addr,to_addrs,unixepoch(),raw_key,'hash-'||n,1,'ok' FROM series CROSS JOIN messages WHERE id=? AND tenant_id='ten_a'";
  const seed=async(count:number)=>{await db.prepare(`WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n<?)
    INSERT INTO messages(id,tenant_id,domain_id,thread_id,from_addr,to_addrs,received_at,raw_key,raw_sha256,size_bytes,parse_status) ${source}`)
    .bind(count,await db.prepare("SELECT id FROM messages WHERE tenant_id='ten_a' LIMIT 1").first('id')).run();};
  await seed(99);
  await expect(checkInbound(db,'ten_a',domA,1)).rejects.toMatchObject({level:'domain'});
  await expect(checkInbound(db,'ten_a',domC,1)).rejects.toMatchObject({level:'tenant'});
  await db.prepare("DELETE FROM messages WHERE tenant_id='ten_a' AND id LIKE 'seed-%'").run();
  await seed(1499);
  await expect(receive(contact.replace('Quote request','Another request'))).resolves.toEqual(['mailbox quota exceeded']);
  await db.prepare("DELETE FROM messages WHERE tenant_id='ten_a' AND id LIKE 'seed-%'").run();
  await receive(contact.replace('Quote request','Second subject').replace('msg-one','msg-two'));
  await receive(contact.replace('Quote request','Third subject').replace('msg-one','msg-three'));
  const {results}=await db.prepare("SELECT id FROM threads WHERE tenant_id='ten_a' ORDER BY id").all<{id:string}>();
  await claim(db,p,results[0].id,300);
  await claim(db,p,results[1].id,300);
  await expect(claim(db,p,results[2].id,300)).rejects.toMatchObject({code:'QUOTA_EXCEEDED',details:{metric:'leases'}});
});

it('enforces domain, token and webhook quotas and checks scoped registration',async()=>{
  await expect(activateDomain(db,'ten_a',id('dom'),'extra.example',null)).rejects.toMatchObject({details:{metric:'domains'}});
  const token={id:id('tok'),agent:'worker',hash:await sha256('synthetic'),expiresAt:null,scopes:['draft:'+domB]};
  await expect(insertToken(db,'ten_a',token)).rejects.toMatchObject({code:'NOT_FOUND'});
  for (let index=0;index<3;index++) await insertToken(db,'ten_a',{...token,id:id('tok'),scopes:['draft:'+domA]});
  await expect(insertToken(db,'ten_a',{...token,scopes:['draft:'+domA]})).rejects.toMatchObject({details:{metric:'tokens'}});
  const hook={id:id('whk'),url:'https://receiver.customer.example/hook',domains:[domA],events:['thread.ready'] as const};
  const hosts=[base.API_HOST,base.APP_HOST];
  await insertWebhook(db,'ten_a',{...hook,events:[...hook.events]},hosts);
  await expect(insertWebhook(db,'ten_a',{...hook,id:id('whk'),events:[...hook.events]},hosts)).rejects.toMatchObject({details:{metric:'webhooks'}});
});

it('checks the tenant outbound day and month gates within the submission write',async()=>{
  await receive(contact);
  const thread=(await db.prepare("SELECT id FROM threads WHERE tenant_id='ten_a'").first<string>('id'))!;
  const lease=await claim(db,p,thread,300) as {fence:number;version:number};
  const input={thread_id:thread,fence:lease.fence,based_on_version:lease.version,idempotency_key:'limit',body_text:'Thanks.'};
  const seed=async (count:number)=>{
    const sql=`WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n<?1)
      INSERT INTO outbound(id,tenant_id,domain_id,thread_id,created_by,idempotency_key,request_sha256,status,
        from_addr,to_addr,subject,body_text,based_on_version,created_at,updated_at)
      SELECT 'seed-'||n,tenant_id,domain_id,id,'another-agent','key-'||n,'hash','sent',our_addr,counterparty,'','',0,unixepoch(),unixepoch()
      FROM threads CROSS JOIN series WHERE tenant_id='ten_a' AND id=?2`;
    await db.prepare(sql).bind(count,thread).run();
  };
  await seed(20);
  await expect(submitReply(db,p,input)).rejects.toMatchObject({details:{metric:'outbound_day'}});
  await db.prepare("DELETE FROM outbound WHERE tenant_id='ten_a'").run();
  await seed(100);
  await expect(submitReply(db,p,input)).rejects.toMatchObject({details:{metric:'outbound_month'}});
});

it('re-holds an approved reply when new mail lands and never retries unknown sends',async()=>{
  await receive(contact);
  const thread=(await db.prepare("SELECT id FROM threads WHERE tenant_id='ten_a'").first<string>('id'))!;
  const lease=await claim(db,p,thread,300) as {fence:number;version:number};
  const draft=await submitReply(db,p,{thread_id:thread,fence:lease.fence,based_on_version:lease.version,idempotency_key:'draft',body_text:'Thanks.'});
  const human={tenantId:'ten_a',userId:'usr_a'};
  await expect(decideOutbound(db,{...human,tenantId:'ten_b'},{id:draft.outbound_id,version:0,decision:'approve'})).rejects.toMatchObject({code:'NOT_FOUND'});
  await decideOutbound(db,human,{id:draft.outbound_id,version:0,decision:'approve'});
  await receive(contact.replace('msg-one','msg-two'));
  const row=await db.prepare("SELECT status,version,policy_reasons FROM outbound WHERE tenant_id='ten_a' AND id=?")
    .bind(draft.outbound_id).first<{status:string;version:number;policy_reasons:string}>();
  expect(row?.status).toBe('held');
  expect(row?.policy_reasons).toContain('NEW_INBOUND');
  await decideOutbound(db,human,{id:draft.outbound_id,version:row!.version,decision:'approve'});
  let sends=0;
  const sendEnv={...base,EMAIL:{async send() {sends++;throw new Error('Synthetic transport error');}} as SendEmail};
  await dispatchOne(sendEnv,'ten_a',draft.outbound_id);
  await cron(sendEnv);
  expect(sends).toBe(1);
  expect(await db.prepare("SELECT status FROM outbound WHERE tenant_id='ten_a' AND id=?").bind(draft.outbound_id).first('status')).toBe('unknown');
});

it('cancels the oversized source and skips D1 writes when the archive write fails',async()=>{
  let canceled=false;
  const raw=new ReadableStream<Uint8Array>({
    pull(controller) {controller.enqueue(new Uint8Array(65536));},
    cancel() {canceled=true;},
  });
  const broken={...base,MAIL:{async put() {throw new Error('Synthetic R2 failure');}} as unknown as R2Bucket};
  await expect(inbound({raw,rawSize:MAIL_MAX_BYTES,to:'sales@shop-a.example',from:'buyer@customer.example',
    headers:new Headers(),setReject(reason){throw new Error(reason);}},broken,tick().ctx)).rejects.toThrow('Synthetic R2 failure');
  await vi.waitFor(()=>expect(canceled).toBe(true));
  expect(await db.prepare("SELECT count(*) AS n FROM messages WHERE tenant_id='ten_a'").first('n')).toBe(0);
});
