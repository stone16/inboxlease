import { raw } from 'hono/html';
import { loginScript } from '../auth/login-script';
import { accessEmail,authMode,members,sessionIdentity } from '../auth/identity';
import { consumeLink,inspectLink,logout,requestLink } from '../auth/magic';
import { checkedForm,cookie,csrfCookie,loginCookie,randomToken,setCookie,tokenPattern } from '../auth/security';
import { turnstileAction,turnstileOrigin,verifyLoginChallenge } from '../auth/turnstile';
import { decideOutbound,humanCompose,humanReply,labelThread,manageThread } from '../core/state';
import { dispatchOne } from '../engine/outbound/dispatch';
import { ToolError,type Env } from '../shared/tenancy';
import { agents,agentAction,webhooks } from './agents';
import { csrfField,displayWord,html,page,problem,redirect } from './html';
import { queue,workspaceUsage } from './queue';
import { topics } from './mail-signals';
import { message } from './threads';
import { billingPath,inactiveDomains,mail,mailFilters,query,type SendForm } from './mail';

const missing=(csrf='')=>problem(404,'Not found','This page does not exist or you cannot open it.','/','Go to start',csrf,undefined,true,undefined,!!csrf);
const unavailable=()=>problem(503,'Unavailable','Service unavailable.');
export async function control(request:Request,env:Env,ctx:Pick<ExecutionContext,'waitUntil'>,notify:(tenantId:string)=>void) {
  const url=new URL(request.url);
  const path=url.pathname;
  const route=/^(?:\/t\/([a-z0-9-]+))?\/console(?:\/(.*))?$/.exec(path);
  const mode=authMode(env);
  const magic=mode==='magic_link';
  if (!route && path!=='/' && !path.startsWith('/auth/')) return missing();
  if (!magic && mode!=='access') return unavailable();
  if (path.startsWith('/auth/') && !magic) return missing();
  if (magic && !env.SESSION_PEPPER) return unavailable();
  if (request.method!=='GET' && request.method!=='POST') return missing();
  const existing=cookie(request,csrfCookie);
  const csrf=existing && tokenPattern.test(existing) ? existing : randomToken();
  const form=request.method==='POST' ? await checkedForm(request,env) : null;
  if (request.method==='POST' && !form) return problem(403,'Forbidden','This form could not be verified. Reload the page and try again.');
  const show=async (result:Response|Promise<Response>)=>{
    const response=await result;
    if (existing!==csrf) response.headers.append('Set-Cookie',setCookie(csrfCookie,csrf,3600));
    return response;
  };
  if (path==='/auth/login') {
    const challenge=env.TURNSTILE_SITE_KEY!==undefined || env.TURNSTILE_SECRET_KEY!==undefined;
    if (challenge && (!env.TURNSTILE_SITE_KEY?.trim() || !env.TURNSTILE_SECRET_KEY?.trim())) return unavailable();
    if (form) {
      if (challenge && !await verifyLoginChallenge(env,form)) {
        return problem(403,'Forbidden','Verification failed. Reload the page and try again.','/auth/login','Back to sign in');
      }
      const prior=cookie(request,loginCookie);
      const binding=prior && tokenPattern.test(prior) ? prior : randomToken();
      await requestLink(env,ctx,form.get('email') ?? '',request.headers.get('CF-Connecting-IP') ?? '',binding);
      const response=await show(page('Check your inbox',html`<p>If your address is eligible, you will receive a sign-in link.</p>`,csrf));
      response.headers.append('Set-Cookie',setCookie(loginCookie,binding,900));
      return response;
    }
    return show(page('Sign in',html`<p>One-time link, valid 15 minutes in this browser.</p><form class="auth-form" action="/auth/login" method="post">${csrfField(csrf)}
      <label>Email address <input name="email" type="email" required maxlength="254" autocomplete="email"></label>
      ${challenge ? html`<div class="cf-turnstile" data-sitekey="${env.TURNSTILE_SITE_KEY}" data-action="${turnstileAction}"
        data-callback="loginVerified" data-error-callback="loginFailed" data-expired-callback="loginExpired" data-timeout-callback="loginExpired"></div>
        <p id="verification-status" role="status">Waiting for verification. If it does not load, enable JavaScript and reload.</p>` : ''}
      <button class="primary"${challenge ? ' disabled' : ''}>Send sign-in link</button></form>
      ${challenge ? html`<script>${raw(loginScript)}</script><script id="turnstile-api" src="${turnstileOrigin}/turnstile/v0/api.js" async defer></script>` : ''}`,csrf));
  }
  if (path==='/auth/verify') {
    const binding=cookie(request,loginCookie) ?? '';
    const token=form ? form.get('token') ?? '' : url.searchParams.get('t') ?? '';
    if (form) {
      const session=await consumeLink(env,token,binding);
      if (!session) return missing();
      const response=redirect('/');
      response.headers.append('Set-Cookie',session);
      response.headers.append('Set-Cookie',setCookie(loginCookie,'',0));
      response.headers.append('Set-Cookie',setCookie(csrfCookie,randomToken(),3600));
      return response;
    }
    const email=await inspectLink(env,token,binding);
    if (!email) return missing();
    const [local,domain]=email.split('@');
    return show(page('Confirm sign-in',html`<p>${local[0]}***@${domain}</p><form action="/auth/verify" method="post">
      ${csrfField(csrf)}<input type="hidden" name="token" value="${token}"><button class="primary">Confirm sign-in</button></form>`,csrf));
  }
  if (path==='/auth/logout' && form) {
    const response=redirect('/auth/login');
    response.headers.append('Set-Cookie',await logout(request,env,form.get('all')==='yes'));
    response.headers.append('Set-Cookie',setCookie(csrfCookie,'',0));
    return response;
  }
  if (path.startsWith('/auth/')) return missing();
  const email=magic ? (await sessionIdentity(request,env))?.email : await accessEmail(request,env);
  if (!email) return magic && !form ? redirect('/auth/login') : missing();
  const choices=await members(env.DB,email);
  const slug=route?.[1];
  if (!choices.length) return magic ? show(missing(csrf)) : missing();
  if ((!route || !slug) && choices.length>1) {
    if (form || route?.[2]) return missing();
    return show(page('Choose a workspace',html`<ul class="workspaces">${choices.map(choice=>html`<li><a href="/t/${choice.slug}/console/threads">${choice.slug}</a><small>${choice.role}</small></li>`)}</ul>${choices.length===100?html`<p>Up to 100 workspaces shown.</p>`:''}`,csrf,undefined,magic,200,{session:true}));
  }
  const member=slug ? choices.find(choice=>choice.slug===slug) : choices[0];
  if (!member) return missing();
  const base='/t/'+member.slug+'/console';
  const area=route?.[2] || 'threads';
  const fail=(status:number,title:string,copy:string,back:string,link:string,code?:string)=>
    show(problem(status,title,copy,back,link,csrf,member,magic,code));
  const ownerOnly=()=>fail(403,'Forbidden','Only workspace owners can open this page.',base+'/queue','Back to review');
  if ((!route || !route[2]) && !form) return redirect(base+'/threads');
  const review=await env.DB.prepare("SELECT count(*) AS total FROM outbound WHERE tenant_id=? AND status IN ('held','unknown')")
    .bind(member.tenant_id).first<number>('total');
  const render=(title:string,body:Parameters<typeof page>[1],status=200,back?:string)=>
    show(page(title,body,csrf,member,magic,status,{area:area.startsWith('messages/') || area==='compose'?'threads':area.split('/')[0],
      back,mail:area==='compose' || /^threads(?:\/|$)/.test(area),review:review ?? 0,billing:billingPath(env)}));
  const params=mailFilters(url);
  const suffix=query(params);
  const human={tenantId:member.tenant_id,userId:member.user_id};
  const renderMail=async (selection?:{thread:string}|{compose:true},input?:SendForm,status=200)=>{
    const body=await mail(env,member,base,url,csrf,selection,input);
    return body ? render(selection ? 'thread' in selection ? 'Thread' : 'Write' : 'Mail',body,status,
      selection ? base+'/threads'+suffix : undefined) : missing();
  };
  const send=async (threadId?:string)=>{
    if (member.role!=='owner') return ownerOnly();
    const selection=threadId ? {thread:threadId} : {compose:true} as const;
    if (!form) return renderMail(selection);
    const input:SendForm={key:form.get('idempotency_key') ?? '',body:form.get('body') ?? '',
      fromLocal:form.get('from_local') ?? '',domain:form.get('from_domain') ?? '',
      to:form.get('to') ?? '',subject:form.get('subject') ?? ''};
    const payload={idempotency_key:input.key,body_text:input.body,acknowledged:form.get('acknowledged')==='yes'};
    try {
      if (!tokenPattern.test(input.key)) throw new ToolError('INVALID_SEND');
      const version=Number(form.get('version'));
      if (threadId && (!form.get('version') || !Number.isSafeInteger(version) || version<0)) throw new ToolError('STALE_CONTEXT');
      const result=threadId ?
        await humanReply(env.DB,human,{...payload,thread_id:threadId,version},env.LOGIN_FROM) :
        await humanCompose(env.DB,human,{...payload,from_local:input.fromLocal!,from_domain:input.domain!,
          to:input.to!,subject:input.subject!},env.LOGIN_FROM);
      ctx.waitUntil(dispatchOne(env,member.tenant_id,result.outbound_id));
      return redirect(base+'/threads/'+result.thread_id+suffix);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      if (error.code==='NOT_FOUND') return missing();
      const conflict=['STALE_CONTEXT','LEASE_CONFLICT','OUTBOUND_IN_FLIGHT','IDEMPOTENCY_MISMATCH'].includes(error.code);
      return renderMail(selection,{...input,error},conflict ? 409 : 422);
    }
  };

  try {
    if (area==='queue' && form) {
      const action=form.get('decision');
      const decision=action==='edit' ? 'approve' : action;
      const version=Number(form.get('version'));
      if (!form.get('version') || !Number.isSafeInteger(version) || version<0 ||
          (decision!=='approve' && decision!=='reject' && decision!=='confirm_sent' && decision!=='retry' && decision!=='void')) {
        throw new ToolError('INVALID_DECISION');
      }
      const result=await decideOutbound(env.DB,{tenantId:member.tenant_id,userId:member.user_id},{
        id:form.get('id') ?? '',version,decision,body:action==='edit' ? form.get('body') ?? '' : undefined,
        note:form.get('note')?.slice(0,500),confirmedUnsent:form.get('unsent')==='yes',reviewedInbound:form.get('reviewed')==='yes',
      });
      if (result.status==='queued') ctx.waitUntil(dispatchOne(env,member.tenant_id,result.outbound_id));
      notify(member.tenant_id);
      return redirect(base+'/queue');
    }
    if (area==='agents' || area==='webhooks') {
      if (member.role!=='owner') return ownerOnly();
      const hooks=area==='webhooks';
      if (form) {
        if (hooks && !['register','disable'].includes(form.get('action') ?? '')) throw new ToolError('INVALID_WEBHOOK');
        const secret=await agentAction(env,member,form);
        if (!secret) return redirect(base+'/'+area);
        return hooks ? render('Webhooks',await webhooks(env,member,csrf,secret)) :
          render('API keys',await agents(env,member,csrf,secret));
      }
      return hooks ? render('Webhooks',await webhooks(env,member,csrf)) : render('API keys',await agents(env,member,csrf));
    }
    if (area==='compose') return await send();
    const thread=/^threads(?:\/([a-zA-Z0-9_-]+))?$/.exec(area);
    if (thread && form && thread[1]) {
      const action=form.get('action');
      if (action==='reply') return await send(thread[1]);
      const version=Number(form.get('version'));
      if (!form.get('version') || !Number.isSafeInteger(version) || version<0) throw new ToolError('INVALID_DECISION');
      if (action==='label') {
        const category=form.get('category');
        if (category!==null && category!=='primary' && category!=='updates') throw new ToolError('INVALID_DECISION');
        const tags=(key:string)=>form.get(key)?.slice(0,500).split(',').map(tag=>tag.trim().slice(0,48)).filter(Boolean);
        await labelThread(env.DB,human,{id:thread[1],version,category:category ?? undefined,tags_add:tags('tags_add'),tags_remove:tags('tags_remove')});
      } else if (action==='topic') {
        const topic=form.get('topic') ?? '';
        const mode=form.get('topic_mode');
        if (!Object.hasOwn(topics,topic) || (mode!=='add' && mode!=='hide' && mode!=='auto')) {
          throw new ToolError('INVALID_DECISION');
        }
        const showTopic='topic:'+topic;
        const hideTopic='hide-topic:'+topic;
        await labelThread(env.DB,human,{id:thread[1],version,
          tags_add:mode==='auto' ? [] : [mode==='add' ? showTopic : hideTopic],
          tags_remove:mode==='auto' ? [showTopic,hideTopic] : [mode==='add' ? hideTopic : showTopic],
          requireAllTags:true});
      } else {
        if (action!=='force_release' && action!=='close') throw new ToolError('INVALID_DECISION');
        await manageThread(env.DB,human,{id:thread[1],action,version,reason:form.get('reason')?.slice(0,500) ?? ''});
        notify(member.tenant_id);
      }
      return redirect(base+'/threads/'+thread[1]+suffix);
    }
    if (form) return missing();
    if (area==='queue') return render('Review',await queue(env,member,url,csrf));
    if (area==='usage') return render('Usage',await workspaceUsage(env.DB,member.tenant_id,base));
    if (thread) return await renderMail(thread[1] ? {thread:thread[1]} : undefined);
    const msg=/^messages\/([a-zA-Z0-9_-]+)(?:\/(raw|preview\/[0-9]))?$/.exec(area);
    if (msg) {
      const result=await message(env,member.tenant_id,base,msg[1],msg[2]);
      return !result ? missing() : result instanceof Response ? result : render('Message',result);
    }
    if (area==='domains') {
      if (member.role!=='owner') return ownerOnly();
      const [domains,active]=await Promise.all([
        env.DB.prepare(`SELECT name,status,auto_send FROM domains WHERE tenant_id=? ORDER BY name LIMIT 100`)
          .bind(member.tenant_id).all<{name:string;status:string;auto_send:number}>(),
        env.DB.prepare(`SELECT 1 FROM domains WHERE tenant_id=? AND status='active' LIMIT 1`).bind(member.tenant_id).first(),
      ]);
      return render('Domains',html`${domains.results.length ? html`<table role="table"><thead><tr role="row"><th role="columnheader">Domain</th><th role="columnheader">Status</th><th role="columnheader">Sending</th><th role="columnheader">Auto-send</th></tr></thead>
        <tbody>${domains.results.map(row=>html`<tr role="row"><td role="cell" data-label="Domain">${row.name}</td><td role="cell" data-label="Status"><span class="stamp neutral">${displayWord(row.status)}</span></td><td role="cell" data-label="Sending">${row.status==='active'?'Available':'Unavailable'}</td><td role="cell" data-label="Auto-send">${row.auto_send?'On':'Off'}</td></tr>`)}</tbody></table>` : ''}
        ${active ? html`<p>Requires SPF (<code>-all</code> if receive-only), DKIM and DMARC.</p>` : inactiveDomains(env,base,true,'domains')}`);
    }
  } catch (error) {
    if (!(error instanceof ToolError)) return fail(500,'Request failed','Reload Review and try again.',base+'/queue','Back to review');
    if (error.code==='NOT_FOUND') return missing();
    const thread=area.startsWith('threads/');
    const back=base+'/'+(thread || ['agents','webhooks'].includes(area) ? area : 'queue');
    const destination=thread?'thread':area==='agents'?'API keys':area==='webhooks'?'Webhooks':'review';
    const link='Back to '+destination;
    if (error.code==='STALE_CONTEXT') {
      return fail(409,'Action unavailable',`This action could not be applied. Reload the ${destination} to review its current state.`,back,link);
    }
    const metric=error.details.metric;
    const copy:Record<string,string>={
      REASON_REQUIRED:thread?'A reason is required.':'A note is required to reject or void.',
      CONFIRMATION_REQUIRED:'Retry needs confirmation that no send occurred.',
      NEW_INBOUND_REVIEW_REQUIRED:'Confirm you reviewed the new inbound message before approving.',
      INVALID_BODY:'The edited draft is empty or larger than 32,768 bytes (UTF-8).',
      INVALID_WEBHOOK_URL:'Check the webhook URL requirements.',
      INVALID_TOKEN:'Check the agent name and domain.',
      INVALID_WEBHOOK:'Check the webhook domains and events.',
      TAG_LIMIT:'Remove a thread tag before adding another topic rule.',
    };
    if (error.code==='QUOTA_EXCEEDED' && (metric==='tokens' || metric==='webhooks')) {
      copy.QUOTA_EXCEEDED=`This workspace has reached its active ${metric==='tokens'?'token':'webhook'} limit. Check the quotas on this page.`;
    }
    const detail=Object.hasOwn(copy,error.code) ? copy[error.code] : undefined;
    return fail(400,'Action unavailable',detail ?? 'The request could not be applied.',back,link,detail?undefined:error.code);
  }
  return missing();
}
