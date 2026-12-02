import { expect, it } from 'vitest';

const sources=import.meta.glob<string>("../src/**/*.ts",{eager:true,query:"?raw",import:"default"});
const files=Object.keys(sources).map(path=>path.slice("../src/".length));

it('keeps engine and core dependencies within their boundaries',()=>{
  for (const file of files) {
    const source=sources["../src/"+file];
    expect(source).not.toMatch(/\.withSession\s*\(/);
    if (file!=='core/state.ts') expect(source).not.toMatch(/UPDATE\s+threads\b[^;]*?SET\s+state\s*=/i);
    if (file.startsWith('engine/')) expect(source).not.toMatch(/from\s+['"](?:[^'"]*console\/|hono|jose)/);
    if (file.startsWith('core/')) expect(source).not.toMatch(/from\s+['"][^'"]*(?:console|engine)\//);
  }
});

it('freezes statement-level tenancy exemptions',()=>{
  const exemptions=files.flatMap(file=>[...sources["../src/"+file].matchAll(/\/\* tenancy: ([a-z-]+) \*\//g)]
    .map(match=>file+':'+match[1])).sort();
  expect(exemptions).toEqual([
    'auth/identity.ts:login-domain',
    'engine/cron.ts:cron-global','engine/cron.ts:cron-global','engine/cron.ts:cron-global','engine/cron.ts:cron-global',
    'engine/events/deliver.ts:cron-global','engine/inbound/handler.ts:inbound-resolve','engine/mcp/server.ts:auth-token',
  ]);
});

it("requires a tenant predicate or a narrow exemption on tenant-table statements",()=>{
  const tenantTable = /\b(?:domains|memberships|threads|messages|outbound|tokens|otp_codes|webhooks|deliveries|audit_log)\b/i;
  for (const [file,source] of Object.entries(sources)) {
    for (const [,sql] of source.matchAll(/\.prepare\(\s*`([^`]*)`/g)) {
      if (!tenantTable.test(sql)) continue;
      expect(sql,file).toMatch(/\btenant_id\b|\$\{threadGuard\(|\/\* tenancy: (?:cron-global|inbound-resolve|auth-token) \*\//);
    }
  }
});
