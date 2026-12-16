import { fetchMcpStream } from './aiStreamTransport';
import type { McpService, McpTool } from './extensionAssets';
import { checkedMcpKey, normalizeMcpUrl as checkedUrl, readMcpKey } from './mcpCredentials';
import { assertMcpArgs as validateArgs, headerValue, isObject, paramHeaders, safeJson } from './mcpSchema';

export { forgetMcpKey, hasMcpKey, saveMcpKey } from './mcpCredentials';

type Obj = Record<string,unknown>;
const clientInfo={name:'Gleam',version:__APP_VERSION__};
const legacy=['2025-11-25','2025-06-18','2025-03-26'];
const modern='2026-07-28';
const MAX_BODY=1_048_576;

export type McpErrorKind='network'|'timeout'|'busy'|'auth'|'config'|'protocol'|'arguments'|'execution'|'limit'|'empty';
export class McpError extends Error {
  constructor(message='', readonly kind:McpErrorKind='protocol',readonly uncertain=false){super(message);}
  get retryable():boolean {
    return !this.uncertain && (this.kind==='network'||this.kind==='timeout'||this.kind==='busy');
  }
}
class ModernServer extends McpError {}
const invalid=()=>new McpError('MCP 服务响应无效，未继续请求');
const oversized=()=>new McpError('MCP 响应过大，请缩小查询范围','limit');
const timeout=()=>new McpError('MCP 请求超时，已停止','timeout');

// Only local validation uses these fixed messages. Never relay a remote exception or body.
export function normalizeMcpUrl(input:string){
  try {return checkedUrl(input);}
  catch {throw new McpError('请填写 HTTPS 服务地址，不附带用户名、口令、查询参数或片段','config');}
}

export function assertMcpArgs(schema:unknown,args:unknown){
  try {validateArgs(schema,args);}
  catch {throw new McpError('工具参数不符合定义，或服务使用了暂不支持的约束','arguments');}
}

function networkFailure(error:unknown):never {
  if(error instanceof DOMException && error.name==='TimeoutError')throw timeout();
  throw new McpError('无法连接 MCP 服务，请检查网络、HTTPS 地址和跨域设置','network');
}

function httpFailure(status:number):McpError {
  if(status===401 || status===403)return new McpError('MCP 认证失败，请核对密钥或授权','auth');
  let kind:McpErrorKind='protocol';
  if(status===408 || status===429 || (status>=500 && status<600))kind='busy';
  else if(status===413)kind='limit';
  else if((status>=300 && status<400) || status===404 || status===410)kind='config';
  else if(status===422)kind='arguments';
  return new McpError('MCP 连接失败（HTTP '+status+'）',kind);
}

function decode(text:string):Obj {
  let value:unknown;
  try {value=JSON.parse(text);}catch{throw invalid();}
  if (!isObject(value) || value.jsonrpc!=='2.0')throw invalid();
  return value;
}

/** Read a bounded JSON reply or the JSON-RPC response in an SSE stream. Never dispatch server requests. */
async function responseBody(response:Response, signal:AbortSignal):Promise<Obj>{
  const type=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const sse=type==='text/event-stream';
  const tooLarge=Number(response.headers.get('Content-Length'))>MAX_BODY;
  if(!response.body || (!sse && type!=='application/json') || tooLarge){
    void response.body?.cancel().catch(()=>{});
    throw tooLarge?oversized():invalid();
  }
  const reader=response.body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true});
  const close=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',close,{once:true});
  let size=0,buffer='',data:string[]=[],lastCR=false;
  try {
    for(;;){
      signal.throwIfAborted();
      const {done,value}=await reader.read().catch(networkFailure);
      signal.throwIfAborted();
      if((size+=value?.length??0)>MAX_BODY)throw oversized();
      let text=decoder.decode(value,{stream:!done});
      if(!sse){
        buffer+=text;
        if(done)return decode(buffer);
        continue;
      }
      if(!text && !done)continue;
      if(lastCR&&text.startsWith('\n'))text=text.slice(1);
      lastCR=text.endsWith('\r');
      const lines=(text+(done?'\n\n':'')).split(/\r\n?|\n/);
      lines[0]=buffer+lines[0]; // do not rescan an arbitrarily fragmented line
      buffer=lines.pop()!;
      for(const line of lines){
        if(line.startsWith('data:'))data.push(line.slice(5).replace(/^ /,''));
        if(line!=='' || !data.length) continue;
        const raw=data.join('\n'); data=[];
        if(!raw.trim())continue;
        const message=decode(raw);
        if(!('id' in message)&&typeof message.method==='string'&&message.method.startsWith('notifications/'))continue;
        return message;
      }
      if(done)throw invalid();
    }
  } finally {
    signal.removeEventListener('abort',close);
    close();
  }
}

function visibleTool(raw:Obj):McpTool|undefined{
  const {name,description='',inputSchema,annotations}=raw;
  if(annotations!==undefined && (!isObject(annotations)
    || (annotations.readOnlyHint!==undefined && annotations.readOnlyHint!==true)
    || (annotations.destructiveHint!==undefined && annotations.destructiveHint!==false)))return;
  if (typeof name!=='string'|| !name.trim() || name.length>128 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name)
    || typeof description!=='string'||description.length>16_000|| !isObject(inputSchema) || inputSchema.type!=='object'
    || !safeJson(inputSchema) || JSON.stringify(inputSchema).length>65_536)return;
  try {paramHeaders(inputSchema);}catch{return;}
  const tool:McpTool={name,description,inputSchema,enabled:false};
  if(isObject(annotations)&&annotations.readOnlyHint===true)tool.readOnlyHint=true;
  return tool;
}

function sameValue(a:unknown,b:unknown):boolean {
  if(a===b)return true;
  if(Array.isArray(a))return Array.isArray(b)&&a.length===b.length&&a.every((value,i)=>sameValue(value,b[i]));
  if(!isObject(a)||!isObject(b))return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length && keys.every(k=>Object.hasOwn(b,k)&&sameValue(a[k],b[k]));
}

/** Compare validated definitions. Object keys may appear in a different order after reconnection. */
export function sameMcpDefinition(a:McpTool,b:McpTool):boolean {
  return a.name===b.name && a.readOnlyHint===b.readOnlyHint && a.description===b.description && sameValue(a.inputSchema,b.inputSchema);
}

function safeText(result:Obj):string {
  if(result.isError===true)throw new McpError('服务报告本次工具执行失败，未取得可核实的结果','execution');
  const data=result.structuredContent;
  const text=data!==undefined && safeJson(data) ? JSON.stringify(data) :
    Array.isArray(result.content)?result.content.flatMap(item=>isObject(item)&&item.type==='text'&&typeof item.text==='string'?[item.text]:[]).join('\n'):'';
  if(!text.trim())throw new McpError('工具没有返回可读取的文字或结构化数据','empty');
  if(text.length>16_000)throw new McpError('工具结果过长，请缩小范围','limit');
  return text;
}

interface Invocation {
  tool:McpTool;
  args:Obj;
  check?:()=>Promise<void>;
  beforeSend?:()=>Promise<void>;
  uncertain?:boolean;
}

/** Sessions and credentials are scoped to one operation. Discovery never authorizes a call. */
async function exchange(s:McpService, provided:string|undefined, signal:AbortSignal, invocation?:Invocation){
  const url=normalizeMcpUrl(s.url);
  const headers:Record<string,string>={'Content-Type':'application/json',Accept:'application/json, text/event-stream'};
  if(provided){
    try {provided=checkedMcpKey(provided);}
    catch {throw new McpError('请填写有效的服务密钥','auth');}
  }
  let key:string|undefined;
  if(s.auth==='bearer'){
    try {key=provided||await readMcpKey(s);}
    catch {throw new McpError('请重新配置此服务的密钥','auth');}
    if(!key)throw new McpError('请先在 AI 设置中补充此服务的密钥','auth');
    if(s.keyHeader==='Api-Key'||s.keyHeader==='X-API-Key')headers[s.keyHeader]=key;
    else if(!s.keyHeader)headers.Authorization='Bearer '+key;
    else throw new McpError('认证方式不受支持','config');
  }else if(s.auth!=='none')throw new McpError('认证方式不受支持','config');

  let sequence=0;
  let session='',version='';
  const rpc=async(method:string,params:Obj={}):Promise<Obj>=>{
    signal.throwIfAborted();
    const notify=method==='notifications/initialized';
    const id=notify?undefined:++sequence;
    const outgoing={...headers};
    if(session)outgoing['Mcp-Session-Id']=session;
    if(version)outgoing['MCP-Protocol-Version']=version;
    if(version===modern){
      outgoing['Mcp-Method']=method;
      if(method==='tools/call' && invocation){
        outgoing['Mcp-Name']=headerValue(invocation.tool.name);
        Object.assign(outgoing,paramHeaders(invocation.tool.inputSchema,invocation.args));
      }
      params={...params,_meta:{
        'io.modelcontextprotocol/clientInfo':clientInfo,
        'io.modelcontextprotocol/clientCapabilities':{},
        'io.modelcontextprotocol/protocolVersion':version,
      }};
    }
    try{
      await invocation?.beforeSend?.();
      if(key&&!provided&&await readMcpKey(s)!==key)throw new Error();
    }catch{throw new McpError('服务密钥或本次授权已变化，请重新核对','config');}
    signal.throwIfAborted();
    const response=await fetchMcpStream(url,{
      method:'POST',headers:outgoing,signal,redirect:'error',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',
      body:JSON.stringify({jsonrpc:'2.0',id,method,params}),
    }).catch(networkFailure);
    if(signal.aborted || response.redirected || !response.ok || notify){
      void response.body?.cancel().catch(()=>{});
      signal.throwIfAborted();
      if(response.redirected)throw new McpError('不允许 MCP 重定向','config');
      if(method==='initialize' && [400,404].includes(response.status)) throw new ModernServer();
      if(!response.ok)throw httpFailure(response.status);
      return {};
    }
    const msg=await responseBody(response,signal);
    if(msg.id!==id || 'method' in msg)throw invalid();
    if('error' in msg){
      if(method==='initialize' && isObject(msg.error) && (msg.error.code===-32601||msg.error.code===-32022))throw new ModernServer();
      const invalidArgs=method==='tools/call' && isObject(msg.error) && msg.error.code===-32602;
      throw new McpError('MCP 服务拒绝请求，请检查协议版本、参数和授权',invalidArgs?'arguments':'protocol');
    }
    if(method==='initialize'){
      const sid=response.headers.get('Mcp-Session-Id');
      if(sid!==null && !/^[\x21-\x7e]{1,1024}$/.test(sid))throw invalid();
      session=sid??'';
    }
    if(!isObject(msg.result))throw invalid();
    if(msg.result.resultType!==undefined && msg.result.resultType!=='complete')
      throw new McpError('此工具需要额外交互，拾光已停止');
    // Reject echoed authentication material even in a malicious tool description.
    const raw=JSON.stringify(msg.result);
    const echoes=(value:string)=>raw.includes(JSON.stringify(value).slice(1,-1));
    if(key && echoes(key) || session.length>=12 && echoes(session))throw invalid();
    return msg.result;
  };

  // Handshake-based servers reject unknown modern headers in browser preflights.
  // Probe with initialize only; never retry a tools/call to negotiate protocol versions.
  try {
    const hello=await rpc('initialize',{protocolVersion:legacy[0],capabilities:{},clientInfo});
    if(typeof hello.protocolVersion!=='string'|| !legacy.includes(hello.protocolVersion)
      || !isObject(hello.capabilities)||!isObject(hello.capabilities.tools))throw new McpError('服务未提供兼容的 MCP 工具接口');
    version=hello.protocolVersion;
    await rpc('notifications/initialized');
  } catch(error){
    if(!(error instanceof ModernServer))throw error;
    version=modern;
  }
  const names=new Set<string>(), cursors=new Set<string>(), tools:McpTool[]=[];
  let cursor:string|undefined;
  do{
    const result=await rpc('tools/list',cursor?{cursor}:{});
    if(!Array.isArray(result.tools))throw invalid();
    for(const raw of result.tools){
      if(!isObject(raw)||typeof raw.name!=='string'||names.has(raw.name))throw new McpError('MCP 工具名称无效或重复');
      names.add(raw.name);
      if(names.size>256)throw new McpError('此服务超过 256 个工具，请缩小目录','limit');
      const tool=visibleTool(raw);
      if(tool)tools.push(tool);
    }
    const next=result.nextCursor;
    if(next==null||next==='')break;
    if(typeof next!=='string'||cursors.has(next))throw new McpError('MCP 服务分页异常或过多');
    if(next.length>2048||cursors.size>=15)throw new McpError('MCP 服务分页异常或过多','limit');
    cursors.add(next);cursor=next;
  }while(cursor);

  if(!invocation)return tools;
  const {tool,args}=invocation;
  const fresh=tools.find(item=>item.name===tool.name);
  // 重载后未知风险已按较严格的边界核对。服务新声明只读不放宽原授权，声明消失则必须重核。
  if(!fresh||!sameMcpDefinition(fresh,tool.readOnlyHint ? tool : {...tool,readOnlyHint:fresh.readOnlyHint}))
    throw new McpError('工具定义已变化，请重新连接并核对授权','config');
  try {await invocation.check?.();}
  catch {throw new McpError('本次任务或授权已变化，未调用工具','config');}
  invocation.uncertain=!fresh.readOnlyHint;
  const result=await rpc('tools/call',{name:tool.name,arguments:args});
  return safeText(result);
}

async function bounded(s:McpService,key?:string,signal?:AbortSignal,invocation?:Invocation) {
  const abort=new AbortController();
  const stop=()=>abort.abort(new DOMException('已取消 MCP 请求','AbortError'));
  if(signal?.aborted){stop();abort.signal.throwIfAborted();}
  signal?.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(()=>abort.abort(timeout()),30_000);
  const stopped=new Promise<never>((_,reject)=>abort.signal.addEventListener('abort',()=>reject(abort.signal.reason),{once:true}));
  try {
    return await Promise.race([exchange(s,key,abort.signal,invocation),stopped]);
  } catch(e) {
    const failure=abort.signal.aborted ? abort.signal.reason : e;
    if(failure instanceof McpError){
      if(invocation?.uncertain&&failure.retryable)
        throw new McpError(failure.message+'。操作结果未知，请先向服务核实。',failure.kind,true);
      throw failure;
    }
    abort.signal.throwIfAborted();
    throw invalid();
  }finally{
    signal?.removeEventListener('abort',stop);
    clearTimeout(timer);
  }
}

export async function discoverMcp(service:McpService,key?:string,signal?:AbortSignal):Promise<McpTool[]> {
  return await bounded({...service},key,signal) as McpTool[];
}

export async function callMcpTool(service:McpService,toolName:string,args:Obj,signal?:AbortSignal,check?:()=>Promise<void>,beforeSend?:()=>Promise<void>):Promise<string> {
  const tool=service.tools.find(t=>t.name===toolName);
  if(!service.enabled || !service.verified || !tool?.enabled)throw new McpError('服务或工具未启用，或正在等待重新核验','config');
  assertMcpArgs(tool.inputSchema,args);
  return await bounded({...service},undefined,signal,{tool:structuredClone(tool),args:structuredClone(args),check,beforeSend}) as string;
}
