import { cron } from './engine/cron';
import { deliverDue } from './engine/events/deliver';
import { inbound } from './engine/inbound/handler';
import { mcp } from './engine/mcp/server';
import { a2a, agentCard, cardPath, rpcPath } from './engine/a2a/server';
import { control } from './console/routes';
import { agentDocs } from './agent-docs';
import { harden } from './auth/security';
import type { Env } from './shared/tenancy';

export default {
  async fetch(request,env,ctx) {
    const url=new URL(request.url);
    const host=request.headers.get('Host') ?? url.host;
    if (host!==url.host || !env.API_HOST || !env.APP_HOST || env.API_HOST===env.APP_HOST) return new Response(null,{status:404});
    if (host===env.API_HOST) {
      if (url.pathname==='/healthz' && request.method==='GET') return new Response('ok');
      if (url.pathname===cardPath && request.method==='GET') return agentCard(request,env.API_HOST);
      if ((url.pathname!=='/mcp' && url.pathname!==rpcPath) || request.method!=='POST') {
        return new Response(null,{status:404});
      }
      if (!env.WEBHOOK_MASTER_KEY) return new Response(null,{status:503});
      if (url.pathname===rpcPath) return a2a(request,env.DB);
      return mcp(request,env,ctx);
    }
    if (host!==env.APP_HOST) return new Response(null,{status:404});
    if (request.method==='GET') {
      const docs=await agentDocs(url,env.API_HOST);
      if (docs) return docs;
    }
    if (!env.WEBHOOK_MASTER_KEY) return harden(new Response(null,{status:503}));
    const mailImages=/^(?:\/t\/[a-z0-9-]+)?\/console\/(?:threads|messages)\/[a-zA-Z0-9_-]+$/.test(url.pathname);
    try {
      const response=await control(request,env,ctx,tenantId=>ctx.waitUntil(deliverDue(env,tenantId)));
      const loginChallenge=url.pathname==='/auth/login' && request.method==='GET' && response.ok && !!env.TURNSTILE_SITE_KEY;
      return harden(response,mailImages,loginChallenge);
    }
    catch { return harden(new Response('Request failed',{status:500})); }
  },
  email: inbound,
  scheduled(_event,env,ctx) { ctx.waitUntil(cron(env)); },
} satisfies ExportedHandler<Env>;
