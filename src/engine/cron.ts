import { draftLifetimeSeconds, expireHeld, recoverLease, settleSend, type SendingRow } from '../core/state';
import type { Env } from '../shared/tenancy';
import { deliverDue } from './events/deliver';
import { dispatchOne } from './outbound/dispatch';

export async function cron(env: Env) {
  const db=env.DB;
  await expireDrafts(db);
  const leases=await db.prepare(`SELECT id,tenant_id,domain_id,fence FROM threads WHERE state='claimed' AND lease_until<unixepoch()
    ORDER BY lease_until LIMIT 50 /* tenancy: cron-global */`).all<{id:string;tenant_id:string;domain_id:string;fence:number}>();
  for (const row of leases.results) await recoverLease(db,row);
  const stuck=await db.prepare(`SELECT * FROM outbound WHERE status='sending' AND updated_at<unixepoch()-300
    ORDER BY updated_at LIMIT 10 /* tenancy: cron-global */`).all<SendingRow>();
  for (const row of stuck.results) await settleSend(db,row,'unknown','SEND_TIMED_OUT');
  const due=await db.prepare(`SELECT id,tenant_id FROM outbound WHERE status='queued' AND COALESCE(next_attempt_at,0)<=unixepoch()
    ORDER BY (tenant_id=?) DESC,next_attempt_at LIMIT 10 /* tenancy: cron-global */`)
    .bind(Number(env.OUTBOUND_RESERVED_SENDS_PER_DAY)>0 ? env.OUTBOUND_RESERVED_TENANT?.trim() ?? '' : '')
    .all<{id:string;tenant_id:string}>();
  await Promise.all(due.results.map(row => dispatchOne(env,row.tenant_id,row.id)));
  const expired=await db.prepare(`SELECT id,tenant_id,domain_id,message_id,r2_key FROM otp_codes
    WHERE expires_at<=unixepoch() OR claimed_at<=unixepoch()-60 ORDER BY expires_at LIMIT 50 /* tenancy: cron-global */`)
    .all<{id:string;tenant_id:string;domain_id:string;message_id:string;r2_key:string}>();
  for (const row of expired.results) {
    if (!row.r2_key.startsWith('ephemeral/'+row.tenant_id+'/'+row.domain_id+'/')) continue;
    await env.MAIL.delete(row.r2_key);
    await db.batch([
      db.prepare(`UPDATE messages SET raw_purged=1 WHERE tenant_id=? AND domain_id=? AND id=?`).bind(row.tenant_id,row.domain_id,row.message_id),
      db.prepare(`DELETE FROM otp_codes WHERE tenant_id=? AND domain_id=? AND id=?`).bind(row.tenant_id,row.domain_id,row.id),
    ]);
  }
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at<=unixepoch() ORDER BY expires_at LIMIT 200)"),
    db.prepare("DELETE FROM login_tokens WHERE id IN (SELECT id FROM login_tokens WHERE created_at<unixepoch()-86400 ORDER BY created_at LIMIT 200)"),
  ]);
  await deliverDue(env);
}

export async function expireDrafts(db:D1Database) {
  const rows=await db.prepare(`SELECT id,tenant_id,domain_id,thread_id FROM outbound
    WHERE status='held' AND created_at<unixepoch()-? ORDER BY created_at LIMIT 50 /* tenancy: cron-global */`).bind(draftLifetimeSeconds)
    .all<{id:string;tenant_id:string;domain_id:string;thread_id:string}>();
  for (const row of rows.results) await expireHeld(db,row);
}
