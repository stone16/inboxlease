import { expect, it } from 'vitest';

import * as lib from '../src/lib';
import { control } from '../src/console/routes';

const sources=import.meta.glob<string>("../src/**/*.ts",{eager:true,query:"?raw",import:"default"});
const files=Object.keys(sources).map(path=>path.slice("../src/".length));

it('keeps engine and core dependencies within their boundaries',()=>{
  for (const file of files) {
    const source=sources["../src/"+file];
    expect(source).not.toMatch(/\.withSession\s*\(/);
    if (file!=='core/state.ts') expect(source).not.toMatch(/UPDATE\s+threads\b[^;]*?SET\s+state\s*=/i);
    if (file.startsWith('engine/')) expect(source).not.toMatch(/from\s+['"](?:[^'"]*console\/|hono|jose)/);
    if (file.startsWith('shared/')) expect(source).not.toMatch(/from\s+['"]\./);
    if (file.startsWith('console/')) {
      const engineImports=source.match(/^import .*from ['"][^'"]*engine\/[^'"]*['"];?$/gm) ?? [];
      for (const line of engineImports) expect(line).toBe("import { dispatchOne } from '../engine/outbound/dispatch';");
    }
    if (file.startsWith('core/')) expect(source).not.toMatch(/from\s+['"][^'"]*(?:console|engine)\//);
  }
});

it('freezes statement-level tenancy exemptions',()=>{
  const exemptions=files.flatMap(file=>[...sources["../src/"+file].matchAll(/\/\* tenancy: ([a-z-]+) \*\//g)]
    .map(match=>file+':'+match[1])).sort();
  expect(exemptions).toEqual([
    'auth/bearer.ts:auth-token','auth/identity.ts:auth-token',
    'auth/signup.ts:auth-signup','auth/signup.ts:auth-signup','auth/signup.ts:auth-signup',
    'engine/cron.ts:cron-global','engine/cron.ts:cron-global','engine/cron.ts:cron-global','engine/cron.ts:cron-global',
    'engine/cron.ts:cron-global',
    'engine/events/deliver.ts:cron-global','engine/inbound/handler.ts:inbound-resolve','engine/outbound/dispatch.ts:cron-global',
  ]);
});


const tenantTable = /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:domains|mailbox_profiles|memberships|thread_external_refs|threads|messages|outbound|tokens|otp_codes|webhooks|deliveries|audit_log)\b/i;
const preparedLiteral = /\.prepare\(\s*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\x60(?:\\.|[^\x60\\])*\x60)/g;
const scopePredicate = /\b(?:WHERE|ON|AND)\s+(?:\w+\.)?tenant_id\s*=\s*\?\d*/i;

function scoped(sql:string,guard='',leaseGuard='') {
  const expanded=sql.replace(/\$\{guard\}/g,guard).replace(/\$\{threadGuard\(\)\}/g,leaseGuard);
  const parts=expanded.split(/\bUNION(?:\s+ALL)?\b/i);
  return parts.every(part=>{
    if (!tenantTable.test(part)) return true;
    if (/\/\* tenancy: (?:cron-global|inbound-resolve|auth-token) \*\//.test(part) && /^\s*SELECT/i.test(part)) return true;
    if (/\/\* tenancy: auth-signup \*\//.test(part) && /^\s*(?:SELECT 1 FROM domains|INSERT INTO (?:tenants|memberships)\b)/i.test(part)) return true;
    if (scopePredicate.test(part)) return true;
    // Direct inserts carry an explicit tenant binding, while INSERT SELECT must scope its source.
    return /^\s*INSERT\s+INTO\s+\w+\s*\([^)]*\btenant_id\b[^)]*\)\s*VALUES\s*\(/is.test(part);
  });
}
it('rejects SQL that projects a tenant ID without filtering by it',()=>{
  for (const literal of ["'SELECT tenant_id FROM messages WHERE id=?'",'"SELECT tenant_id FROM messages WHERE id=?"',
    '\x60SELECT tenant_id FROM messages WHERE id=?\x60']) {
    const entries=[...('db.prepare('+literal+')').matchAll(preparedLiteral)];
    expect(entries).toHaveLength(1);
    expect(scoped(entries[0][1].slice(1,-1))).toBe(false);
  }
  expect(scoped('SELECT m.tenant_id FROM messages m JOIN threads t ON t.tenant_id=m.tenant_id WHERE m.id=?')).toBe(false);
  expect(scoped('SELECT id FROM messages WHERE tenant_id=? AND id=?')).toBe(true);
  expect(scoped('SELECT m.id FROM messages m JOIN threads t ON t.tenant_id=m.tenant_id WHERE m.tenant_id=?')).toBe(true);
});
it('requires tenant constraints in prepared SQL',()=>{
  const leaseGuard=sources['../src/core/lease.ts'].match(/return \x60([^\x60]+)\x60/)?.[1];
  for (const [file,source] of Object.entries(sources)) {
    const guard=source.match(/const guard = \x60([^\x60]+)\x60/)?.[1];
    for (const [,literal] of source.matchAll(preparedLiteral)) {
      expect(scoped(literal.slice(1,-1),guard,leaseGuard),file+'\n'+literal).toBe(true);
    }
  }
});

it('freezes the public runtime exports',()=>{
  expect(Object.keys(lib).sort()).toMatchInlineSnapshot(`
    [
      "checkedForm",
      "cookie",
      "csrfCookie",
      "decideOutbound",
      "effectivePlan",
      "harden",
      "manageThread",
      "members",
      "plans",
      "randomToken",
      "sessionCookie",
      "sessionIdentity",
      "setCookie",
      "tokenPattern",
      "worker",
    ]
  `);
});

it('leaves Cloud paths unclaimed on the app host',async()=>{
  const env={APP_HOST:'app.example',SESSION_PEPPER:'synthetic'} as lib.Env;
  for (const path of ['/billing','/billing/checkout','/pricing','/hosted.css','/api/webhooks/stripe','/api/engine/sign-in']) {
    for (const method of ['GET','POST']) {
      const response=await control(new Request('https://app.example'+path,{method}),env,{waitUntil(){}},()=>{});
      expect(response.status).toBe(404);
    }
  }
});
