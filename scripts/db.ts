import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

export function adminContext(args:string[]) {
  const values=[...args];
  const configPosition=values.indexOf('--config');
  const config=configPosition<0 ? 'wrangler.jsonc' : values[configPosition+1];
  if (!config || config.startsWith('--')) throw new Error('Expected a config file.');
  if (configPosition>=0) values.splice(configPosition,2);
  const remoteIndex=values.indexOf('--remote');
  if (remoteIndex>=0) values.splice(remoteIndex,1);
  if (values.some(value=>value.startsWith('--'))) throw new Error('Unknown option.');
  function statement(sql:string,bindings:unknown[]) {
    let position=0;
    const rendered=sql.replace(/\?(\d+)?/g,(_,index:string|undefined)=>{
      const value=bindings[index ? Number(index)-1 : position++];
      if (value===null) return 'NULL';
      if (typeof value==='number' && Number.isFinite(value)) return String(value);
      if (typeof value!=='string' || value.includes('\0')) throw new Error('Unsupported SQL parameter.');
      return "'"+value.replaceAll("'","''")+"'";
    });
    let output:string;
    try {
      output=execFileSync(resolve('node_modules/.bin/wrangler'),['d1','execute','DB',remoteIndex>=0?'--remote':'--local',
        '--config',config,'--json','--command',rendered],{encoding:'utf8',env:{...process.env,WRANGLER_SEND_METRICS:'false'},
        timeout:60_000,stdio:['ignore','pipe','pipe']});
    } catch { throw new Error('Wrangler D1 execution failed. Check the config, database binding and migration.'); }
    const [result]=JSON.parse(output);
    if (!result?.success) throw new Error('D1 execution failed.');
    return result;
  }
  const db={prepare(sql:string) {
    let bindings:unknown[]=[];
    const prepared={
      bind(...params:unknown[]) {bindings=params;return prepared;},
      async first(column?:string) {
        const row=statement(sql,bindings).results[0];
        return column ? row?.[column] ?? null : row ?? null;
      },
      async run() {
        const result=statement(sql+" RETURNING 1 AS affected",bindings);
        return {...result,meta:{...result.meta,changes:result.results.length}};
      },
    };
    return prepared;
  }} as unknown as D1Database;
  return {db,values,config};
}

export async function tenantId(db:D1Database,slug:string) {
  const id=await db.prepare('SELECT id FROM tenants WHERE slug=?').bind(slug).first<string>('id');
  if (!id) throw new Error('Tenant not found.');
  return id;
}
