import { insertToken } from '../src/core/quota';
import { id,sha256 } from '../src/shared/safety';
import { randomToken } from '../src/auth/security';
import { adminContext,tenantId } from './db';

export async function main(args:string[]) {
  const {db,values:[slug,agent,preset,domain,...extra]}=adminContext(args);
  if (!slug || !/^[a-zA-Z0-9_-]{1,48}$/.test(agent ?? '') || !['worker','reader','syncer','otp'].includes(preset) || !domain || extra.length) {
    throw new Error('Usage: token SLUG AGENT worker|reader|syncer|otp DOMAIN_ID');
  }
  const token=id('tok');
  const secret=randomToken();
  const actions=preset==='reader' ? ['read'] : preset==='syncer' ? ['read','sync'] : preset==='otp' ? ['otp'] : ['read','draft'];
  const scopes=actions.map(action=>action+':'+domain);
  await insertToken(db,await tenantId(db,slug),{id:token,agent,hash:await sha256(secret),scopes,
    expiresAt:await db.prepare('SELECT unixepoch()+7776000 AS expiry').first<number>('expiry')});
  console.log('ilk_'+token+'_'+secret);
}
