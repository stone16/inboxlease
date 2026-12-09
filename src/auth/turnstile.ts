import type { Env } from '../shared/tenancy';

export const turnstileOrigin='https://challenges.cloudflare.com';
export const turnstileAction='login';

export async function verifyLoginChallenge(env:Env,form:URLSearchParams) {
  const [token,...duplicates]=form.getAll('cf-turnstile-response');
  if (!token || token.length>2048 || duplicates.length) return false;
  try {
    const response=await fetch(turnstileOrigin+'/turnstile/v0/siteverify',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(5_000),
      body:new URLSearchParams({secret:env.TURNSTILE_SECRET_KEY!,response:token}),
    });
    if (!response.ok) return false;
    const result=await response.json<{success?:boolean;hostname?:string;action?:string}>();
    return result.success===true && result.hostname===new URL('https://'+env.APP_HOST).hostname &&
      result.action===turnstileAction;
  } catch {
    return false;
  }
}
