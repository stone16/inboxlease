import { adminContext,tenantId } from './db';
import { addMember } from './member';
import { mailbox } from '../src/shared/safety';

export async function main(args:string[]) {
  const {db,values:[slug,email,...extra]}=adminContext(args);
  if (!/^[a-z0-9-]{3,32}$/.test(slug ?? '') || !mailbox(email ?? '') || extra.length) {
    throw new Error('Usage: bootstrap SLUG OWNER_EMAIL');
  }
  await db.prepare(`INSERT INTO tenants(id,slug,plan,created_at) VALUES ('ten_self',?,'self_hosted',unixepoch())
    ON CONFLICT(id) DO NOTHING`).bind(slug).run();
  const tenant=await tenantId(db,slug);
  if (tenant!=='ten_self') throw new Error('Bootstrap targets the self-hosted tenant.');
  await addMember(db,tenant,email,'owner');
}
