import { id,mailbox } from '../src/shared/safety';
import { adminContext,tenantId } from './db';

export async function addMember(db:D1Database,tenant:string,input:string,role:string) {
  const email=mailbox(input);
  if (!email || !['owner','approver'].includes(role)) throw new Error('Expected an email and owner or approver role.');
  const banned=`NOT EXISTS (SELECT 1 FROM domains WHERE name=?2 AND status='active')`;
  const domain=email.split('@')[1];
  await db.prepare(`INSERT INTO users(id,email,created_at) SELECT ?3,?1,unixepoch()
    WHERE ${banned} ON CONFLICT(email) DO NOTHING`).bind(email,domain,id('usr')).run();
  const {meta}=await db.prepare(`INSERT INTO memberships(tenant_id,user_id,role,created_at)
    SELECT ?3,id,?4,unixepoch() FROM users WHERE email=?1 AND ${banned}
    ON CONFLICT(tenant_id,user_id) DO UPDATE SET role=excluded.role`).bind(email,domain,tenant,role).run();
  if (!meta.changes) throw new Error('Active hosted domains cannot be used for sign-in.');
}

export async function main(args:string[]) {
  const {db,values:[action,slug,emailInput,role,...extra]}=adminContext(args);
  const email=mailbox(emailInput ?? '');
  if (!email || !slug || extra.length || !['add','remove'].includes(action)) throw new Error('Usage: member add SLUG EMAIL ROLE | member remove SLUG EMAIL');
  const tenant=await tenantId(db,slug);
  if (action==='add') await addMember(db,tenant,email,role);
  else await db.prepare(`DELETE FROM memberships WHERE tenant_id=? AND user_id=(SELECT id FROM users WHERE email=?)`).bind(tenant,email).run();
}
