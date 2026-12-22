import { pngPreview,PREVIEW_PARTS,PREVIEW_SOURCE_BYTES } from '../../shared/png-preview';
import PostalMime from 'postal-mime';
import { recordInbound } from '../../core/state';
import { subjectKey } from '../../core/policy';
import { checkInbound } from '../../core/quota';
import { HEADER_BYTES, MAIL_MAX_BYTES, PARSE_MAX_BYTES, cleanSubject, cleanText, detectOtp, hex, id, mailbox, sha256, truncate } from '../../shared/safety';
import type { Env } from '../../shared/tenancy';
import { cleanBody } from './clean';
import { authentication, automated } from './entities';

import { matchThread, messageIds } from './thread';
import { deliverDue } from '../events/deliver';

async function streamArchive(bucket: R2Bucket, key: string, raw: ReadableStream<Uint8Array>, size: number) {
  const digest = new crypto.DigestStream('SHA-256');
  const writer = digest.getWriter();
  const fixed = new FixedLengthStream(size);
  const tap = new TransformStream<Uint8Array,Uint8Array>({
    async transform(chunk, controller) {
      await writer.write(chunk);
      controller.enqueue(chunk);
    },
    async flush() { await writer.close(); },
  });
  const controller = new AbortController();
  try {
    const [, , , hash] = await Promise.all([
      raw.pipeTo(tap.writable,{signal:controller.signal}),
      tap.readable.pipeTo(fixed.writable,{signal:controller.signal}),
      bucket.put(key,fixed.readable),
      digest.digest,
    ]);
    return hex(hash);
  } catch (error) {
    controller.abort(error);
    await writer.abort(error).catch(() => undefined);
    throw error;
  }
}

export async function inbound(message: Pick<ForwardableEmailMessage,'to'|'from'|'headers'|'raw'|'rawSize'|'setReject'>,env: Env,ctx: Pick<ExecutionContext,'waitUntil'>) {
  const to = mailbox(message.to);
  const fromHeader=message.headers.get('from') ?? '';
  const headerSender=mailbox(/<([^<>]+)>/.exec(fromHeader)?.[1] ?? fromHeader);
  const domain = to && await env.DB.prepare(`SELECT id,tenant_id,name,reply_sla_minutes,
    strftime('%Y/%m','now') AS archive_month FROM domains WHERE name=? AND status='active' /* tenancy: inbound-resolve */`)
    .bind(to.split('@')[1]).first<{id:string;tenant_id:string;name:string;reply_sla_minutes:number|null;archive_month:string}>();
  if (!to || !domain || message.rawSize > MAIL_MAX_BYTES ||
      (env.LOGIN_FROM && [message.from.toLowerCase(),headerSender].includes(env.LOGIN_FROM.toLowerCase()))) {
    message.setReject('mailbox unavailable');
    return;
  }
  const db = env.DB;
  const tenant = domain.tenant_id;
  if (!await checkInbound(db,tenant,domain.id,message.rawSize,env.INBOUND_BURST_TENANTS)) {
    message.setReject('mailbox quota exceeded');
    return;
  }
  const msgId = id('msg');
  const large = message.rawSize > PARSE_MAX_BYTES;
  let key = 'raw/in/'+tenant+'/'+domain.id+'/'+domain.archive_month+'/'+msgId+'.eml';
  let raw: ArrayBuffer | undefined;
  let hash: string;
  let parseStatus: 'ok' | 'deferred' | 'failed' = large ? 'deferred' : 'ok';
  if (large) hash = await streamArchive(env.MAIL,key,message.raw,message.rawSize);
  else {
    raw = await new Response(message.raw).arrayBuffer();
    hash = await sha256(raw);
  }
  const exists = await db.prepare('SELECT id FROM messages WHERE tenant_id=? AND domain_id=? AND raw_sha256=?')
    .bind(tenant,domain.id,hash).first();
  if (exists) {
    if (large) await env.MAIL.delete(key);
    return;
  }
  let parsed: Awaited<ReturnType<PostalMime['parse']>> | undefined;
  try {
    let input: ArrayBuffer | string = raw ?? '';
    if (large) {
      const part = await env.MAIL.get(key,{range:{offset:0,length:HEADER_BYTES}});
      if (!part) throw new Error('Archive missing');
      input = (await part.text()).split(/\r?\n\r?\n/,1)[0]+'\r\n\r\n';
    }
    parsed = await new PostalMime().parse(input);
  } catch {
    if (!large) parseStatus='failed';
  }
  if (env.LOGIN_FROM && mailbox(parsed?.from?.address ?? "")===env.LOGIN_FROM.toLowerCase()) {
    if (large) await env.MAIL.delete(key);
    message.setReject("mailbox unavailable");
    return;
  }
  const header = cleanSubject(parsed?.subject ?? message.headers.get('subject') ?? '');
  const body = await cleanBody(parsed?.text ?? '',parsed?.html ?? '');
  const otp = large ? null : detectOtp(header.value+'\n'+body.value);
  const sender = mailbox(parsed?.from?.address ?? message.from);
  const reply = mailbox(parsed?.replyTo?.[0]?.address ?? '');
  const mismatch = !!reply && reply.split('@')[1]!==sender?.split('@')[1];
  const counterparty = (!mismatch && reply) || sender || '';
  const auth = authentication(message.headers);
  const auto = automated(message.headers,message.from.toLowerCase()) || !counterparty;
  const contacted=await db.prepare("SELECT id FROM outbound WHERE tenant_id=? AND domain_id=? AND to_addr=? AND status='sent' LIMIT 1")
    .bind(tenant,domain.id,counterparty).first();
  const parts = otp ? [] : (parsed?.attachments ?? []).slice(0,50);
  const names = parts.map(item => cleanText(item.filename ?? ''));
  const flags = [
    ...(!contacted ? ['first_contact'] : []),
    ...(parsed?.attachments.length ? ['has_attachment'] : []),
    ...(auto ? ['automated_sender'] : []), ...(mismatch ? ['reply_to_mismatch'] : []),
    ...(auth.dmarc==='fail' ? ['spoof_suspect'] : []),
    ...(header.suspicious || body.suspicious || names.some(name => name.suspicious) || !sender ? ['suspected_injection'] : []),
    ...(large ? ['oversize'] : parseStatus==='failed' ? ['parse_failed'] : []),
  ];
  const tainted = flags.some(flag => ['reply_to_mismatch','spoof_suspect','suspected_injection'].includes(flag));
  if (otp) key='ephemeral/'+tenant+'/'+domain.id+'/'+msgId+'.eml';
  if (raw) await env.MAIL.put(key,raw);
  const refs = messageIds(parsed?.references ?? '');
  const irt = messageIds(parsed?.inReplyTo ?? '')[0] ?? null;
  const subject = otp ? '[OTP]' : header.value;
  const normalized = subjectKey(subject);
  const previousThread = otp ? null : await matchThread(db,tenant,domain.id,to,counterparty,normalized,
    [...refs,...(irt ? [irt] : [])]);
  const addresses = (items: {address?: string}[] | undefined) =>
    JSON.stringify((items ?? []).slice(0,50).map(item => mailbox(item.address ?? '')).filter(Boolean));
  const attachments = parts.map((item,index) => ({
    name:truncate(names[index].value,256),
    content_type:/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(item.mimeType) ? item.mimeType : 'application/octet-stream',
    size: typeof item.content==='string' ? item.content.length : item.content.byteLength,
    ...(item.related || item.disposition==='inline' ? {inline:true} : {}),
    ...(index<PREVIEW_PARTS && message.rawSize<=PREVIEW_SOURCE_BYTES && parseStatus==='ok' && !tainted &&
      item.mimeType==='image/png' && pngPreview(item.content) ? {preview:true} : {}),
  }));
  let recorded: boolean;
  try {
    recorded = await recordInbound(db,{
      tenant,domain:domain.id,msgId,key,hash,size:message.rawSize,thread:previousThread ?? id('thr'),fresh:!previousThread,
      subject,subjectKey:normalized,to,counterparty,sla:domain.reply_sla_minutes,noise:!!otp || auto,
      tainted,parseStatus,body:otp ? '[OTP available through get_otp]' : large ? null : body.value,
      truncated:body.truncated,from:sender ?? '',fromName:otp ? null : truncate(parsed?.from?.name ?? '',512),
      reply:otp ? null : reply, recipients:addresses(parsed?.to), cc:addresses(parsed?.cc),
      rfcId:messageIds(parsed?.messageId ?? '')[0] ?? null,irt,
      refs:(refs.length>11 ? [refs[0],...refs.slice(-10)] : refs).join(' '),
      entities:JSON.stringify({auth,flags,attachments,counters:body.counters}),otp,
    });
  } catch (error) {
    if (otp) await env.MAIL.delete(key);
    throw error;
  }
  if (!recorded) await env.MAIL.delete(key);
  else ctx.waitUntil(deliverDue(env,tenant));
}
