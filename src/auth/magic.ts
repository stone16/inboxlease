import { isIP } from 'node:net';
import { mailbox, sha256 } from '../shared/safety';
import type { Env } from '../shared/tenancy';
import { members, sessionIdentity } from './identity';
import { randomToken, sessionCookie, setCookie, tokenPattern } from './security';

import { canSignIn, provision } from './signup';

const deliveryCodes=new Set(['E_RATE_LIMIT_EXCEEDED','E_DAILY_LIMIT_EXCEEDED','E_EMAIL_SENDING_NOT_READY']);
const sendTimeout=Symbol('login send timeout');
const sessionAge=14*86400;

function loginIp(ip:string) {
  const family=isIP(ip);
  if (family===4) return ip;
  if (family!==6 || ip.includes('%')) return null;
  const canonical=new URL('https://['+ip+']').hostname.slice(1,-1);
  const mapped=/^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical);
  if (mapped) {
    const high=parseInt(mapped[1],16);
    const low=parseInt(mapped[2],16);
    return [high>>8,high&255,low>>8,low&255].join('.');
  }
  const [left,right]=canonical.split('::');
  const prefix=left ? left.split(':') : [];
  if (right!==undefined) {
    const suffix=right ? right.split(':') : [];
    prefix.push(...Array<string>(8-prefix.length-suffix.length).fill('0'),...suffix);
  }
  return prefix.slice(0,4).join(':')+'::/64';
}

export async function requestLink(env:Env,ctx:Pick<ExecutionContext,'waitUntil'>,emailInput:string,ip:string,binding:string) {
  const email=mailbox(emailInput);
  const network=ip.length<=64 ? loginIp(ip) : null;
  const dailyLimit=Number(env.MAX_LOGIN_SENDS_PER_DAY ?? '100');
  if (!email || !network || !env.SESSION_PEPPER || !Number.isSafeInteger(dailyLimit) || dailyLimit<=0) return;
  const token=randomToken();
  const encoder=new TextEncoder();
  const key=await crypto.subtle.importKey('raw',encoder.encode(env.SESSION_PEPPER),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const ipHash=Buffer.from(await crypto.subtle.sign('HMAC',key,encoder.encode(network))).toString('hex');
  const tokenId=await sha256(token+binding);
  const {meta}=await env.DB.prepare(`INSERT INTO login_tokens(id,email,ip_hmac,expires_at,created_at,send_reserved)
    SELECT ?1,?2,?3,unixepoch()+900,unixepoch(),0
    WHERE (SELECT count(*) FROM login_tokens WHERE email=?2 AND created_at>unixepoch()-900)<3
      AND (SELECT count(*) FROM login_tokens WHERE ip_hmac=?3 AND created_at>unixepoch()-3600)<10`)
    .bind(tokenId,email,ipHash).run();
  if (!meta.changes) return;
  ctx.waitUntil((async()=>{
    if (!await canSignIn(env,email)) return;
    const reserved=await env.DB.prepare(`UPDATE login_tokens SET send_reserved=1
      WHERE id=? AND send_reserved=0 AND expires_at>unixepoch()
      AND created_at>=unixepoch('now','start of day')
      AND (SELECT count(*) FROM login_tokens WHERE send_reserved=1 AND created_at>=unixepoch('now','start of day'))<?`)
      .bind(tokenId,dailyLimit).run();
    if (!reserved.meta.changes) return;
    const link='https://'+env.APP_HOST+'/auth/verify?t='+token;
    let timer:ReturnType<typeof setTimeout>;
    const timeout=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(sendTimeout),30_000);
    });
    try {
      await Promise.race([timeout,
        env.EMAIL.send({from:env.LOGIN_FROM,to:email,subject:'Sign in to inboxlease',text:'Confirm sign-in: '+link}),
      ]);
    } finally {
      clearTimeout(timer!);
    }
  })().catch(error=>{
    const providerCode=error?.code;
    const code=error===sendTimeout ? 'timeout' : deliveryCodes.has(providerCode) ? providerCode : 'send_failed';
    console.warn({event:'login_link_send_failed',code});
  }));
}

export async function inspectLink(env:Env,token:string,binding:string) {
  if (!tokenPattern.test(token) || !tokenPattern.test(binding)) return null;
  const email=await env.DB.prepare(`SELECT email FROM login_tokens WHERE id=? AND send_reserved=1 AND consumed_at IS NULL AND expires_at>unixepoch()`)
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
