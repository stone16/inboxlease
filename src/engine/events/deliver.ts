import { webhookUrl } from '../../shared/safety';
import type { Env } from '../../shared/tenancy';

const delays = [30,120,600,1800,7200,21600];
const encoder = new TextEncoder();

async function hmac(secret: BufferSource, message: string) {
  const key = await crypto.subtle.importKey('raw',secret,{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return crypto.subtle.sign('HMAC',key,encoder.encode(message));
}

type Delivery = {id:string;tenant_id:string;webhook_id:string;payload:string;attempts:number;stamp:number;locked_until:number};

export async function deliverDue(env: Env,tenantId?: string) {
  if (!env.WEBHOOK_MASTER_KEY) return;
  const db = env.DB;
  const candidates = tenantId
    ? db.prepare(`SELECT id,tenant_id FROM deliveries WHERE tenant_id=? AND status='pending' AND next_attempt_at<=unixepoch()
        AND COALESCE(locked_until,0)<=unixepoch() ORDER BY next_attempt_at LIMIT 20`).bind(tenantId)
    : db.prepare(`SELECT id,tenant_id FROM deliveries WHERE status='pending' AND next_attempt_at<=unixepoch()
        AND COALESCE(locked_until,0)<=unixepoch() ORDER BY next_attempt_at LIMIT 20 /* tenancy: cron-global */`);
  const {results} = await candidates.all<{id:string;tenant_id:string}>();
  await Promise.all(results.map(async candidate => {
    const row = await db.prepare(`UPDATE deliveries SET locked_until=unixepoch()+30,attempts=attempts+1
      WHERE tenant_id=? AND id=? AND status='pending' AND next_attempt_at<=unixepoch()
      AND COALESCE(locked_until,0)<=unixepoch() RETURNING *,unixepoch() AS stamp`)
      .bind(candidate.tenant_id,candidate.id).first<Delivery>();
    if (!row) return;
    const destination = await db.prepare(`SELECT url FROM webhooks WHERE tenant_id=? AND id=? AND active=1`)
      .bind(row.tenant_id,row.webhook_id).first<string>('url');
    let error: string | null = 'WEBHOOK_DISABLED';
    if (destination) {
      try {
        const url = webhookUrl(destination,[env.API_HOST,env.APP_HOST],env.WEBHOOK_DENY_HOSTS);
        const secret = await hmac(encoder.encode(env.WEBHOOK_MASTER_KEY),row.webhook_id);
        const signature = await hmac(secret,row.id+'.'+row.stamp+'.'+row.payload);
        const response = await fetch(url,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(10_000),body:row.payload,
          headers:{'Content-Type':'application/json','webhook-id':row.id,'webhook-timestamp':String(row.stamp),
            'webhook-signature':'v1,'+btoa(String.fromCharCode(...new Uint8Array(signature)))}});
        error=response.ok ? null : 'HTTP_'+response.status;
        await response.body?.cancel().catch(() => undefined);
      } catch {
        error='WEBHOOK_REQUEST_FAILED';
      }
    }
    const status = !error ? 'delivered' : !destination || row.attempts>=delays.length ? 'dead' : 'pending';
    await db.prepare(`UPDATE deliveries SET status=?,last_error=?,next_attempt_at=unixepoch()+?,locked_until=NULL
      WHERE tenant_id=? AND id=? AND status='pending' AND locked_until=? AND attempts=?`)
      .bind(status,error,delays[row.attempts-1] ?? 0,row.tenant_id,row.id,row.locked_until,row.attempts).run();
  }));
}
