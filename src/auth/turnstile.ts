import type { Env } from '../shared/tenancy';

export const turnstileOrigin='https://challenges.cloudflare.com';
export const turnstileAction='login';

const knownCodes=['missing-input-secret','invalid-input-secret','missing-input-response',
  'invalid-input-response','bad-request','timeout-or-duplicate','internal-error'];

type Failure='duplicate_token'|'missing_token'|'token_too_long'|'siteverify_http_error'|'siteverify_failed'|
  'hostname_mismatch'|'action_mismatch'|'timeout'|'exception';

function failed(reason:Failure,status:number|null=null,codes?:unknown) {
  const errorCodes=Array.isArray(codes) ? knownCodes.filter(code=>codes.includes(code)) : [];
  console.warn({reason,status,errorCodes});
  return false;
}

export async function verifyLoginChallenge(env:Env,form:URLSearchParams) {
  const [token,...duplicates]=form.getAll('cf-turnstile-response');
  if (duplicates.length) return failed('duplicate_token');
  if (!token) return failed('missing_token');
  if (token.length>2048) return failed('token_too_long');
  const signal=AbortSignal.timeout(5_000);
  let response:Response|undefined;
  try {
    // Workers reject redirect:'error' before sending, unless the compatibility date is 2026-12-22 or later.
    response=await fetch(turnstileOrigin+'/turnstile/v0/siteverify',{
      method:'POST',redirect:'manual',signal,
      body:new URLSearchParams({secret:env.TURNSTILE_SECRET_KEY!,response:token}),
    });
    const result=await response.json<{success?:boolean;hostname?:string;action?:string;'error-codes'?:unknown}>();
    const codes=result?.['error-codes'];
    if (!response.ok) return failed('siteverify_http_error',response.status,codes);
    if (result?.success!==true) return failed('siteverify_failed',response.status,codes);
    if (result.hostname!==new URL('https://'+env.APP_HOST).hostname) return failed('hostname_mismatch',response.status);
    if (result.action!==turnstileAction) return failed('action_mismatch',response.status);
    return true;
  } catch (error) {
    if (response && !response.ok) return failed('siteverify_http_error',response.status);
    const timeout=signal.aborted || (error instanceof DOMException && error.name==='TimeoutError');
    return failed(timeout ? 'timeout' : 'exception',response?.status);
  }
}
