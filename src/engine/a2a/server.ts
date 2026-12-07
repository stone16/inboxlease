import { z } from 'zod';
import { version } from '../../../package.json';
import { authenticate } from '../../auth/bearer';
import { threadGuard, threadKey } from '../../core/lease';
import { sha256 } from '../../shared/safety';

export const cardPath='/.well-known/agent-card.json';
export const rpcPath='/a2a';
const protocolVersion='1.0';
const json='application/json';
const skill={
  id:'thread_status_lookup',name:'Look up thread status',
  description:'Send one JSON data part containing a known threadId. The reply reports its visible status.',
  tags:['email','thread-status'],
};
const threadInput=z.strictObject({threadId:z.string().min(1).max(254)});
const threadOutput=z.discriminatedUnion('found',[
  z.strictObject({found:z.literal(false)}),
  z.strictObject({found:z.literal(true),threadId:threadInput.shape.threadId,
    state:z.enum(['triaged','claimed','needs_approval','waiting_reply','resolved','ignored'])}),
]);

export function a2aReference(apiHost:string) {
  return {version,protocolVersion,endpoint:'https://'+apiHost+rpcPath,agentCard:'https://'+apiHost+cardPath,
    wireSchema:'https://github.com/a2aproject/A2A/blob/v1.0.1/specification/a2a.proto',
    skill:{id:skill.id,method:'SendMessage',mediaType:json,inputSchema:z.toJSONSchema(threadInput),
      outputSchema:z.toJSONSchema(threadOutput)}};
}

export async function agentCard(request:Request,apiHost:string) {
  const body=JSON.stringify({
    name:'InboxLease',description:'Read the status of a known email thread.',version,
    supportedInterfaces:[{url:'https://'+apiHost+rpcPath,protocolBinding:'JSONRPC',protocolVersion}],
    capabilities:{streaming:false,pushNotifications:false,extendedAgentCard:false},
    securitySchemes:{bearerAuth:{httpAuthSecurityScheme:{scheme:'Bearer'}}},
    securityRequirements:[{schemes:{bearerAuth:{list:[]}}}],
    defaultInputModes:[json],defaultOutputModes:[json],skills:[skill],
  });
  const etag='"'+await sha256(body)+'"';
  const headers={'Cache-Control':'public, max-age=300','Content-Type':json,ETag:etag};
  const validators=request.headers.get('If-None-Match')?.split(',').map(value=>value.trim().replace(/^W\//,''));
  if (validators?.some(value=>value==='*' || value===etag)) return new Response(null,{status:304,headers});
  return new Response(body,{headers});
}

const object=z.record(z.string(),z.unknown());
const optionalString=z.string().nullish();
const historyLength=z.number().int().min(0).max(2147483647).nullish();
const messageParams=z.object({
  message:z.object({
    messageId:z.string().min(1),role:z.union([z.literal('ROLE_USER'),z.literal(1)]),
    parts:z.array(object).length(1),contextId:optionalString,taskId:optionalString,
  }),
  configuration:z.object({
    acceptedOutputModes:z.array(z.string()).nullish(),historyLength,
    returnImmediately:z.boolean().nullish(),taskPushNotificationConfig:object.nullish(),
  }).nullish(),
});
const getTaskParams=z.object({id:z.string().min(1),historyLength});
const cancelTaskParams=z.object({id:z.string().min(1)});
const listParams=z.object({
  contextId:optionalString,pageToken:z.literal('').nullish(),historyLength,
  pageSize:z.number().int().min(1).max(100).nullish(),includeArtifacts:z.boolean().nullish(),
  status:z.union([z.number().int().min(0).max(8),z.enum([
    'TASK_STATE_UNSPECIFIED','TASK_STATE_SUBMITTED','TASK_STATE_WORKING','TASK_STATE_COMPLETED',
    'TASK_STATE_FAILED','TASK_STATE_CANCELED','TASK_STATE_INPUT_REQUIRED','TASK_STATE_REJECTED','TASK_STATE_AUTH_REQUIRED',
  ])]).nullish(),
  statusTimestampAfter:z.iso.datetime().nullish(),
});
const requestSchema=z.object({
  jsonrpc:z.literal('2.0'),method:z.string(),id:z.union([z.string(),z.number(),z.null()]).optional(),params:z.unknown().optional(),
});
const errors={
  [-32700]:['Parse error','PARSE_ERROR'],
  [-32600]:['Invalid request','INVALID_REQUEST'],
  [-32601]:['Method not found','METHOD_NOT_FOUND'],
  [-32602]:['Invalid parameters','INVALID_PARAMS'],
  [-32603]:['Internal error','INTERNAL_ERROR'],
  [-32001]:['Task not found','TASK_NOT_FOUND'],
  [-32003]:['Push notifications are not supported','PUSH_NOTIFICATION_NOT_SUPPORTED'],
  [-32004]:['Unsupported operation','UNSUPPORTED_OPERATION'],
  [-32005]:['Content type not supported','CONTENT_TYPE_NOT_SUPPORTED'],
  [-32009]:['Version not supported','VERSION_NOT_SUPPORTED'],
} as const;
type Id=string|number|null;
function rpcError(id:Id,code:keyof typeof errors) {
  const [message,reason]=errors[code];
  const data=[{'@type':'type.googleapis.com/google.rpc.ErrorInfo',reason,domain:'a2a-protocol.org'}];
  return Response.json({jsonrpc:'2.0',id,error:{code,message,data}},{headers:{'Cache-Control':'no-store'}});
}
function rpcResult(id:Id,result:unknown) {
  return Response.json({jsonrpc:'2.0',id,result},{headers:{'Cache-Control':'no-store'}});
}

async function readBody(request:Request) {
  const limit=64*1024;
  if (Number(request.headers.get('Content-Length'))>limit) return null;
  if (!request.body) return '';
  const reader=request.body.getReader();
  const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:false});
  let bytes=0;
  let body='';
  while (true) {
    const {done,value}=await reader.read();
    if (done) return body+decoder.decode();
    bytes+=value.length;
    if (bytes>limit) { await reader.cancel(); return null; }
    body+=decoder.decode(value,{stream:true});
  }
}

export async function a2a(request:Request,db:D1Database) {
  let id:Id=null;
  try {
    const principal=await authenticate(request,db);
    if (!principal) return new Response(null,{status:401,headers:{'WWW-Authenticate':'Bearer','Cache-Control':'no-store'}});
    if (!principal.scopes.some(scope=>scope.startsWith('read:'))) {
      return new Response(null,{status:403,headers:{'Cache-Control':'no-store'}});
    }
    const mediaType=request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    const supportedMedia=mediaType===json || mediaType==='application/a2a+json';
    let body:unknown;
    try {
      const text=await readBody(request);
      if (text===null) return new Response(null,{status:413,headers:{'Cache-Control':'no-store'}});
      body=JSON.parse(text);
    } catch { return rpcError(null,supportedMedia ? -32700 : -32005); }
    const envelope=requestSchema.safeParse(body);
    if (!envelope.success) return rpcError(null,-32600);
    if (envelope.data.id===undefined) return new Response(null,{status:204});
    id=envelope.data.id;
    if (!supportedMedia) return rpcError(id,-32005);
    if (request.headers.get('A2A-Version')!==protocolVersion) return rpcError(id,-32009);
    const {method,params={}}=envelope.data;
    const parameters=object.safeParse(params);
    if (!parameters.success || !z.literal('').nullish().safeParse(parameters.data.tenant).success) return rpcError(id,-32602);

    switch (method) {
      case 'SendMessage': {
        const input=messageParams.safeParse(params);
        if (!input.success) return rpcError(id,-32602);
        const {message,configuration}=input.data;
        if (message.taskId) return rpcError(id,-32001);
        if (configuration?.taskPushNotificationConfig) return rpcError(id,-32003);
        const part=message.parts[0];
        const content=['data','text','raw','url'].filter(key=>Object.hasOwn(part,key));
        if (content.length!==1) return rpcError(id,-32602);
        if (content[0]!=='data' || (part.mediaType!=null && part.mediaType!=='' && part.mediaType!==json)
          || (configuration?.acceptedOutputModes?.length && !configuration.acceptedOutputModes.includes(json))) {
          return rpcError(id,-32005);
        }
        const data=threadInput.safeParse(part.data);
        if (!data.success) return rpcError(id,-32602);
        const row=await db.prepare(`SELECT t.id,t.state FROM threads t WHERE ${threadGuard('read')}`)
          .bind(...threadKey(principal,data.data.threadId,'read')).first<{id:string;state:string}>();
        const status=row ? {found:true,threadId:row.id,state:row.state} : {found:false};
        return rpcResult(id,{message:{messageId:crypto.randomUUID(),contextId:message.contextId || crypto.randomUUID(),
          role:'ROLE_AGENT',parts:[{data:status,mediaType:json}]}});
      }
      case 'GetTask':
        return rpcError(id,getTaskParams.safeParse(params).success ? -32001 : -32602);
      case 'CancelTask':
        return rpcError(id,cancelTaskParams.safeParse(params).success ? -32001 : -32602);
      case 'ListTasks': {
        const input=listParams.safeParse(params);
        if (!input.success) return rpcError(id,-32602);
        return rpcResult(id,{tasks:[],pageSize:input.data.pageSize ?? 50,totalSize:0,nextPageToken:''});
      }
      case 'SendStreamingMessage':
      case 'SubscribeToTask':
      case 'GetExtendedAgentCard':
        return rpcError(id,-32004);
      case 'CreateTaskPushNotificationConfig':
      case 'GetTaskPushNotificationConfig':
      case 'ListTaskPushNotificationConfigs':
      case 'DeleteTaskPushNotificationConfig':
        return rpcError(id,-32003);
      default:
        return rpcError(id,-32601);
    }
  } catch { return rpcError(id,-32603); }
}
