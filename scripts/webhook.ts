import { insertWebhook } from '../src/core/quota';
import type { EventType } from '../src/core/outbox';
import { id } from '../src/shared/safety';
import { createHmac } from 'node:crypto';
import { adminContext,tenantId } from './db';

export async function main(args:string[]) {
  const {db,values:[slug,url,domain,apiHost,appHost,...events]}=adminContext(args);
  const known:EventType[]=['thread.ready','approval.requested','otp.received'];
  const master=process.env.WEBHOOK_MASTER_KEY;
  if (!slug || !url || !domain || !apiHost || !appHost || !events.length ||
      events.some(event=>!known.includes(event as EventType)) || !master) {
    throw new Error('Usage: WEBHOOK_MASTER_KEY=… webhook SLUG URL DOMAIN_ID API_HOST APP_HOST EVENT…');
  }
  const hook=id('whk');
  await insertWebhook(db,await tenantId(db,slug),{id:hook,url,domains:[domain],events:events as EventType[]},[apiHost,appHost],process.env.WEBHOOK_DENY_HOSTS);
  console.log(hook+' whsec_'+createHmac('sha256',master).update(hook).digest('base64'));
}
