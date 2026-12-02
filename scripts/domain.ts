import { id,mailbox } from '../src/shared/safety';
import { activateDomain } from '../src/core/quota';
import { adminContext,tenantId } from './db';

export async function main(args:string[]) {
  const {db,values:[action,slug,input,...extra]}=adminContext(args);
  const name=input?.toLowerCase() ?? '';
  if (!slug || !mailbox('mail@'+name) || extra.length || !['add','remove'].includes(action)) {
    throw new Error('Usage: domain add|remove SLUG DOMAIN');
  }
  const tenant=await tenantId(db,slug);
  if (action==='add') {
    const domain=id('dom');
    await activateDomain(db,tenant,domain,name,null);
    console.log(domain);
  } else {
    const {meta}=await db.prepare(`UPDATE domains SET status='disabled',updated_at=unixepoch() WHERE tenant_id=? AND name=? AND status='active'`)
      .bind(tenant,name).run();
    if (!meta.changes) throw new Error('Active domain not found.');
  }
}
