import { settleSend, type SendingRow } from '../../core/state';
import { cleanHeader } from '../../shared/safety';
import type { Env } from '../../shared/tenancy';

const retry = [60,300,1800,7200];
const transient = new Set(['E_RATE_LIMIT_EXCEEDED','E_DAILY_LIMIT_EXCEEDED','E_EMAIL_SENDING_NOT_READY']);
const permanent = new Set(['E_VALIDATION_ERROR','E_RECIPIENT_SUPPRESSED','E_CONTENT_TOO_LARGE','E_RECIPIENT_PLAN_RESTRICTED']);

export async function dispatchOne(env: Env,tenant: string,outboundId: string) {
  const globalLimit = Number(env.MAX_GLOBAL_SENDS_PER_DAY ?? '100');
  if (!Number.isSafeInteger(globalLimit) || globalLimit<=0) return;
  const row = await env.DB.prepare(`UPDATE outbound SET status='sending',attempts=attempts+1,version=version+1,updated_at=unixepoch()
    WHERE tenant_id=? AND id=? AND status='queued' AND COALESCE(next_attempt_at,0)<=unixepoch()
    AND (SELECT count(*) FROM outbound /* tenancy: cron-global */ WHERE status IN ('sending','sent','unknown') AND updated_at>=unixepoch('now','start of day'))<?
    RETURNING *`).bind(tenant,outboundId,globalLimit).first<SendingRow>();
  if (!row) return;
  const headers: Record<string,string> = {'X-Gateway-Ref':row.id};
  if (row.in_reply_to) headers['In-Reply-To']=cleanHeader(row.in_reply_to);
  if (row.references_hdr) headers.References=cleanHeader(row.references_hdr);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let receipt: {messageId:string};
  try {
    receipt = await Promise.race([
      env.EMAIL.send({from:row.from_addr,to:row.to_addr,subject:cleanHeader(row.subject),text:row.body_text,headers}),
      new Promise<never>((_,reject) => { timer=setTimeout(() => reject(new Error('timeout')),30_000); }),
    ]);
  } catch (error) {
    const code = typeof error==='object' && error!==null && 'code' in error && typeof error.code==='string' ? error.code : '';
    if (transient.has(code)) {
      const delay = retry[row.attempts-1];
      await settleSend(env.DB,row,delay ? 'queued' : 'failed',code,null,delay ?? null);
    } else if (permanent.has(code) || /^E_HEADER_[A-Z_]+$/.test(code)) {
      await settleSend(env.DB,row,'failed',code);
    } else {
      await settleSend(env.DB,row,'unknown','PROVIDER_OUTCOME_UNKNOWN');
    }
    return;
  } finally {
    clearTimeout(timer);
  }
  if (!receipt?.messageId) await settleSend(env.DB,row,'unknown','PROVIDER_OUTCOME_UNKNOWN');
  else await settleSend(env.DB,row,'sent',null,receipt.messageId);
}
