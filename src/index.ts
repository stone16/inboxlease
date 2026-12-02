import { cron } from './engine/cron';
import { inbound } from './engine/inbound/handler';
import { mcp } from './engine/mcp/server';
import type { Env } from './shared/tenancy';

export default {
  fetch(request,env,ctx) {
    const url=new URL(request.url);
    if (url.hostname!==env.API_HOST || url.pathname!=='/mcp' || request.method!=='POST') return new Response(null,{status:404});
    if (!env.WEBHOOK_MASTER_KEY) return new Response(null,{status:503});
    return mcp(request,env,ctx);
  },
  email: inbound,
  scheduled(_event,env,ctx) { ctx.waitUntil(cron(env)); },
} satisfies ExportedHandler<Env>;
