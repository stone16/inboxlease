import { adminContext, tenantId } from './db';
import { setProfile } from '../src/core/profile';
import { z } from 'zod';

const profile=z.strictObject({display_name:z.string().nullable(),footer_text:z.string().nullable()});

export async function main(args:string[]) {
  const {db,values:[slug,target,json,...extra]}=adminContext(args);
  if (!slug || !target || !json || extra.length) throw new Error('Usage: profile SLUG DOMAIN_OR_ADDRESS JSON');
  let value;
  try { value=profile.parse(JSON.parse(json)); }
  catch { throw new Error('Provide display_name and footer_text as JSON strings or null.'); }
  await setProfile(db,await tenantId(db,slug),target,value.display_name,value.footer_text);
}
