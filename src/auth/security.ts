import { createHash,timingSafeEqual } from 'node:crypto';
import type { Env } from '../shared/tenancy';
import { loginScript } from './login-script';
import { turnstileOrigin } from './turnstile';

export const sessionCookie='__Host-il_s';
export const loginCookie='__Host-il_login';
export const csrfCookie='__Host-il_csrf';
export const tokenPattern=/^[a-f0-9]{64}$/;
export function randomToken() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
}
export function cookie(request:Request,name:string) {
  return request.headers.get('Cookie')?.split(';').map(value=>value.trim())
    .find(value=>value.startsWith(name+'='))?.slice(name.length+1);
}
export function setCookie(name:string,value:string,age:number) {
  return name+'='+value+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+age;
}
export async function checkedForm(request:Request,env:Env) {
  if (request.headers.get('Origin')!=='https://'+env.APP_HOST ||
      request.headers.get('Sec-Fetch-Site')!=='same-origin' ||
      request.headers.get('Content-Type')?.split(';')[0]!=='application/x-www-form-urlencoded' ||
      Number(request.headers.get('Content-Length'))>180_000 || !request.body) return null;
  const reader=request.body.getReader();
  const decoder=new TextDecoder();
  let bytes=0;
  let body='';
  while (true) {
    const chunk=await reader.read();
    if (chunk.done) break;
    bytes+=chunk.value.length;
    if (bytes>180_000) { await reader.cancel(); return null; }
    body+=decoder.decode(chunk.value,{stream:true});
  }
  const form=new URLSearchParams(body+decoder.decode());
  const expected=cookie(request,csrfCookie) ?? '';
  const supplied=form.get('csrf') ?? '';
  return tokenPattern.test(expected) && tokenPattern.test(supplied) &&
    timingSafeEqual(Buffer.from(expected),Buffer.from(supplied)) ? form : null;
}

const loginHash=createHash('sha256').update(loginScript).digest('base64');
export function harden(response:Response,mailImages=false,loginChallenge=false) {
  const headers=new Headers(response.headers);
  headers.set('Cache-Control','no-store, private');
  headers.set('X-Frame-Options','DENY');
  headers.set('X-Content-Type-Options','nosniff');
  headers.set('Referrer-Policy','strict-origin');
  headers.set('Strict-Transport-Security','max-age=31536000; includeSubDomains');
  headers.set('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"+
    (mailImages ? "; img-src 'self'" : "")+(loginChallenge ? `; script-src ${turnstileOrigin} 'sha256-${loginHash}'; frame-src ${turnstileOrigin}` : ''));
  return new Response(response.body,{status:response.status,headers});
}
