import { mailbox } from '../shared/safety';

export function validateName(name:string|null) {
  if (name!==null && /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) throw new Error('Invalid display_name');
}

export async function setProfile(db:D1Database,tenant:string,target:string,name:string|null,footer:string|null) {
  validateName(name);
  const address=target.includes('@') ? mailbox(target) : null;
  const domain=address ?? mailbox('mail@'+target);
  if (!domain) throw new Error('Invalid domain or mailbox');
  const host=domain.split('@')[1];
  const statement=address
    ? db.prepare(`INSERT INTO mailbox_profiles(tenant_id,domain_id,addr,display_name,footer_text,updated_at)
        SELECT tenant_id,id,?5,?3,?4,unixepoch() FROM domains WHERE tenant_id=?1 AND name=?2 AND status='active'
        ON CONFLICT(tenant_id,domain_id,addr) DO UPDATE SET display_name=excluded.display_name,
          footer_text=excluded.footer_text,updated_at=excluded.updated_at`).bind(tenant,host,name,footer,address)
    : db.prepare(`UPDATE domains SET display_name=?3,footer_text=?4,updated_at=unixepoch()
        WHERE tenant_id=?1 AND name=?2 AND status='active'`).bind(tenant,host,name,footer);
  if (!(await statement.run()).meta.changes) throw new Error('Active domain not found.');
}
