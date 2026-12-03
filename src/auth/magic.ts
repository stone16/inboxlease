import { mailbox, sha256 } from '../shared/safety';
import type { Env } from '../shared/tenancy';
import { members, sessionIdentity } from './identity';
import { randomToken, sessionCookie, setCookie, tokenPattern } from './security';

import { canSignIn, provision } from './signup';

const sessionAge=14*86400;

export async function requestLink(env:Env,ctx:Pick<ExecutionContext,'waitUntil'>,emailInput:string,ip:string,binding:string) {
  const email=mailbox(emailInput);
  if (!email || !ip || ip.length>64 || !env.SESSION_PEPPER) return;
  const token=randomToken();
  const encoder=new TextEncoder();
  const key=await crypto.subtle.importKey('raw',encoder.encode(env.SESSION_PEPPER),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const ipHash=Buffer.from(await crypto.subtle.sign('HMAC',key,encoder.encode(ip))).toString('hex');
  const {meta}=await env.DB.prepare(`INSERT INTO login_tokens(id,email,ip_hmac,expires_at,created_at)
    SELECT ?1,?2,?3,unixepoch()+900,unixepoch()
    WHERE (SELECT count(*) FROM login_tokens WHERE email=?2 AND created_at>unixepoch()-900)<3
      AND (SELECT count(*) FROM login_tokens WHERE ip_hmac=?3 AND created_at>unixepoch()-3600)<10`)
    .bind(await sha256(token+binding),email,ipHash).run();
  if (!meta.changes) return;
  ctx.waitUntil((async()=>{
    if (!await canSignIn(env,email)) return;
    const link='https://'+env.APP_HOST+'/auth/verify?t='+token;
    await env.EMAIL.send({from:env.LOGIN_FROM,to:email,subject:'Sign in to inboxlease',text:'Confirm sign-in: '+link});
  })().catch(()=>undefined));
}

export async function inspectLink(env:Env,token:string,binding:string) {
  if (!tokenPattern.test(token) || !tokenPattern.test(binding)) return null;
  const email=await env.DB.prepare(`SELECT email FROM login_tokens WHERE id=? AND consumed_at IS NULL AND expires_at>unixepoch()`)
    .bind(await sha256(token+binding)).first<string>('email');
  if (!email || !await canSignIn(env,email)) return null;
  return email;
}

export async function consumeLink(env:Env,token:string,binding:string) {
  const email=await inspectLink(env,token,binding);
  if (!email) return null;
  const used=await env.DB.prepare(`UPDATE login_tokens SET consumed_at=unixepoch()
    WHERE id=? AND consumed_at IS NULL AND expires_at>unixepoch() RETURNING email`).bind(await sha256(token+binding)).first();
  if (!used) return null;
  await provision(env,email);
  const member=(await members(env.DB,email))[0];
  if (!member) return null;
  const session=randomToken();
  await env.DB.prepare(`INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES (?,?,unixepoch()+?,unixepoch())`)
    .bind(await sha256(session),member.user_id,sessionAge).run();
  return setCookie(sessionCookie,session,sessionAge);
}

export async function logout(request:Request,env:Env,all:boolean) {
  const identity=await sessionIdentity(request,env);
  if (identity) {
    if (all) await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(identity.id).run();
    else await env.DB.prepare('DELETE FROM sessions WHERE id=?').bind(identity.hash).run();
  }
  return setCookie(sessionCookie,'',0);
}
