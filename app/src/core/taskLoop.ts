import {isBatchable,schedule,watchRegistry} from './agentScheduler';
import {createTrace,MAX_ROUNDS,MAX_CALLS,type AgentTrace} from './agentTrace';
import { isStructuredReply } from './taskPresentation';
import { assertMcpArgs, isObject } from './mcpSchema';

export interface ToolRequest {
  messages: unknown[];
  tools: unknown[];
  batchable?:string[];
  parallel?:boolean;
  signal: AbortSignal;
  /** 凭据加载等异步操作后，发送前复核本轮授权（可重复安全调用）。 */
  check?: () => Promise<void>;
  /** 真正进入网络发射前的一次性出站校验（如 oneUsePermit），只执行一次。 */
  beforeSubmit?: () => void | Promise<void>;
  /** 即将提交网络请求时通知调用方，用于区分「尚未发送」与「已尝试发送」。 */
  onSubmitting?: () => void;
}

export type TaskArgs = Record<string,unknown>;
export interface TaskTool {
  schema:{type:string;function:{name:string;description:string;parameters:unknown}};
  label:string;
  /** 改变授权范围、工具集合或结束任务的动作不能与其他动作打包。 */
  exclusive?:boolean;
  serial?:boolean;
  changesScope?:boolean;
  requires?:readonly string[];
  /** 共享额度只用于限制执行，不能授予权限。未声明时仍受循环总预算限制。 */
  quota?:{readonly remaining:number|undefined};
  identity?:(args:TaskArgs)=>[string,TaskArgs];
  /** 同一批次所有校验先于任何执行。校验不能发起请求或改变状态。 */
  validate?:(args:TaskArgs,batched:boolean)=>void;
  run(args:TaskArgs,signal:AbortSignal,reserveRetry:()=>boolean):Promise<{value:unknown}|{stop:string}>;
}

interface TaskOptions {
  trace?:AgentTrace;
  deferFinish?:boolean;
  messages:unknown[];
  tools:()=>TaskTool[];
  request:(request:ToolRequest)=>Promise<unknown>;
  check:()=>Promise<void>;
  signal:AbortSignal;
  stopSignal?:AbortSignal;
  onStep?:(label:string)=>void;
  onBatchComplete?:()=>void;
  onClarify?:(question:string)=>void;
  confirmRepair?:(signal:AbortSignal)=>Promise<boolean>;
  timeoutMs?:number;
  contextLimit?:number;
  argumentLimit?:number;
}

type FailureKind='evidence'|'combination'|'format'|'arguments'|'forbidden'|'duplicate'|'budget'|'timeout'|'stale'|'refusal'|'truncated'|'protocol';
export class AgentError extends Error {
  constructor(readonly kind:FailureKind, message:string){super(message);}
}

export {MAX_ROUNDS};

/** 仅校验完整的结构化动作。拒绝 JSON.parse 会静默覆盖的重复字段，稳定排序用于参数去重。 */
export function parseTaskObject(raw:string):TaskArgs {
  const invalid=new AgentError('format','任务格式无效');
  let keys=0;
  function stable(value:unknown,depth=0):unknown {
    if(depth>14 || typeof value==='number'&&!Number.isFinite(value))throw invalid;
    if(Array.isArray(value))return value.map(item=>stable(item,depth+1));
    if(!isObject(value))return value;
    const names=Object.keys(value).sort();
    if(names.some(key=>['__proto__','constructor','prototype'].includes(key)))throw invalid;
    keys+=names.length;
    return Object.fromEntries(names.map(key=>[key,stable(value[key],depth+1)]));
  }
  let value:unknown;
  try {value=JSON.parse(raw);}catch {throw invalid;}
  if(!isObject(value))throw invalid;
  const result=stable(value) as TaskArgs;
  // 上方已验证 JSON 语法。去掉字符串后，每个冒号对应一个对象字段。
  if(keys!==(raw.replace(/"(?:\\.|[^"\\])*"/g,'').match(/:/g)?.length??0))throw invalid;
  return result;
}

export function taskAnswer(content:unknown){
  if(typeof content!=='string'||!content.trim()||content.length>10000)throw new AgentError('format','任务回答不完整');
  if(isStructuredReply(content))throw new AgentError('format','任务回答格式无效');
  return content.trim();
}

/** 本轮只接受明确提供的工具。整个批次解码、校验并去重后才可执行。 */
function decodeBatch(calls:unknown[],registry:Map<string,TaskTool>,ids:Set<string>,seen:Set<string>,maxArgs:number){
  const reserved=new Map<NonNullable<TaskTool['quota']>,number>();
  // 整批通过后才登记去重键。后续互斥动作被拒绝时，前面未执行的动作仍可重新规划。
  const keys=new Set<string>(),batchIds=new Set<string>();
  const decoded=calls.map(raw=>{
    const f=isObject(raw)&&isObject(raw.function)?raw.function:undefined;
    const tool=typeof f?.name==='string'?registry.get(f.name):undefined;
    if(!tool||!f||!isObject(raw)||raw.type!=='function'||typeof raw.id!=='string'||!/^[a-zA-Z0-9_.:-]{1,128}$/.test(raw.id)
      ||typeof f.arguments!=='string'||f.arguments.length>maxArgs)throw new AgentError('forbidden','本次没有开放这个工具或参数无效');
    if(!isBatchable(tool)&&calls.length>1)throw new AgentError('combination','这项操作必须单独执行');
    const quota=tool.quota;
    if(quota?.remaining!==undefined){
      const requested=(reserved.get(quota)??0)+1;
      if(requested>quota.remaining)throw new AgentError('budget','本批操作超出本次计划的查询上限');
      reserved.set(quota,requested);
    }
    let args:TaskArgs;
    try{args=parseTaskObject(f.arguments);}catch{throw new AgentError('arguments','工具参数格式无效');}
    const name=tool.schema.function.name, encoded=JSON.stringify(args),key=JSON.stringify(tool.identity?.(args)??[name,args]);
    if(seen.has(key)||ids.has(raw.id)||keys.has(key)||batchIds.has(raw.id))throw new AgentError('duplicate','相同请求已执行，未重复调用');
    if(tool.validate)tool.validate(args,calls.length>1);
    else {
      const parameters=tool.schema.function.parameters;
      if(isObject(parameters)&&parameters.type==='object'){
        try{assertMcpArgs(parameters,args);}catch{throw new AgentError('arguments','工具参数与定义不符');}
      }
    }
    keys.add(key);batchIds.add(raw.id);
    return {args,tool,call:{id:raw.id,type:'function',function:{name,arguments:encoded}}};
  });
  keys.forEach(key=>seen.add(key));
  batchIds.forEach(id=>ids.add(id));
  return decoded;
}

export async function runTaskLoop(options:TaskOptions):Promise<string> {
  const trace=options.trace??createTrace();
  const receipts=new Set<string>();
  let end:'finished'|'failed'|'clarify'|'cancelled'='failed';
  const finish=(text:string,phase:'finished'|'clarify'='finished')=>{end=phase;return text;};
  const controller=new AbortController();
  const {signal}=controller;
  const stop=()=>controller.abort(options.signal.reason);
  const stopTask=()=>controller.abort();
  options.signal.throwIfAborted();
  options.stopSignal?.throwIfAborted();
  options.stopSignal?.addEventListener('abort',stopTask,{once:true});
  options.signal.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(()=>controller.abort(new AgentError('timeout','任务超时，已停止后续调用')),
    Math.min(120000,options.timeoutMs??120000));
  const stopped=new Promise<never>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  stopped.catch(()=>{});
  const wait=<T>(p:Promise<T>)=>Promise.race([p,stopped]);
  const check=async()=>{
    signal.throwIfAborted();
    await wait(options.check());
    signal.throwIfAborted();
  };
  const messages=[...options.messages];
  const ids=new Set<string>(),seen=new Set<string>();
  let retries=0,repaired=false;
  let correction:string|undefined;
  const reserveRetry=()=>{
    if(signal.aborted||ids.size+retries>=MAX_CALLS)return false;
    trace.record({kind:'retry'});
    retries++;
    return true;
  };
  const limit=Math.min(60000,options.contextLimit??60000);
  try{
    for(let round=0;round<MAX_ROUNDS;round++){
      await check();
      const capacity=MAX_CALLS-ids.size-retries;
      const {available,batchable,parallel}=schedule(round===MAX_ROUNDS-1||!capacity?[]:options.tools(),receipts,capacity);
      const registry=new Map(available.map(tool=>[tool.schema.function.name,tool]));
      if(registry.size!==available.length)throw new AgentError('forbidden','工具登记冲突');
      const unchanged=watchRegistry(available);
      let tools=available.map(tool=>tool.schema);
      // 纠错说明只在紧接着的一次可选动作中有效。末轮和撤下目录后不携带这条临时指令。
      const decision=correction&&tools.length?[...messages,{role:'user',content:correction}]:messages;
      correction=undefined;
      // 上下文紧张时只保留已核对的结果，撤回整个目录。不能删减输入约束。
      if(JSON.stringify([decision,tools]).length>limit){
        if(!ids.size||JSON.stringify([messages,[]]).length>limit)throw new AgentError('budget','任务内容过长，请缩小范围');
        tools=[];
      }
      if(ids.size)options.onStep?.('整理任务结果');
      signal.throwIfAborted();
      let actions:ReturnType<typeof decodeBatch>;
      let validating=false;
      try {
        trace.record({kind:'request',available:tools.length,parallel:!!tools.length&&parallel});
        const output=await wait(options.request({messages:(tools.length?decision:messages).slice(),tools,signal,check,
          batchable:tools.length?batchable:[],parallel:!!tools.length&&parallel}));
        await check();
        if(!isObject(output))throw new AgentError('format','模型回复格式无效');
        const calls=output.tool_calls;
        if('clarify' in output){
          if(calls!=null||output.content!=null)throw new AgentError('format','任务回复包含冲突操作');
          const question=taskAnswer(output.clarify);
          options.onClarify?.(question);
          return finish(question,'clarify');
        }
        if(calls==null||Array.isArray(calls)&&!calls.length)return finish(taskAnswer(output.content));
        if(!Array.isArray(calls))throw new AgentError('format','模型工具调用格式无效');
        if(!tools.length||ids.size+retries+calls.length>MAX_CALLS)throw new AgentError('budget','任务已达工具上限');
        validating=calls.length===1;
        actions=decodeBatch(calls,registry,ids,seen,Math.min(8192,options.argumentLimit??8192));
      } catch(error) {
        // 纠正也消耗一个模型轮次，不重复发送错误原文，也不试跑有歧义的指令。
        if(!tools.length||!(error instanceof AgentError)||(error.kind!=='combination'&&error.kind!=='format'&&!(validating&&error.kind==='arguments'))||repaired||!options.confirmRepair)throw error;
        await check();
        if(!await wait(options.confirmRepair(signal)))throw error;
        trace.record({kind:'repair'});
        repaired=true;
        correction=validating
          ?'上个动作的参数不满足定义，未执行。请依据当前定义更正类型与必填字段。缺少必要条件时澄清，不猜测。'
          :'上次回复的格式无效，整轮未执行动作。请按协议仅输出一个动作，不要组合请求。';
        continue;
      }
      trace.record({kind:'batch',size:actions.length});
      messages.push({role:'assistant',content:'',tool_calls:actions.map(a=>a.call)});
      const unlock:string[]=[];
      for(const {args,tool,call} of actions){
        await check();
        if(tool.quota?.remaining===0||!unchanged(schedule(options.tools(),receipts,capacity).available))throw new AgentError('stale','工具或授权范围已变化，已停止');
        options.onStep?.(tool.label);
        signal.throwIfAborted();
        trace.record({kind:'execute',index:available.indexOf(tool)});
        const response=await wait(tool.run(args,signal,reserveRetry));
        await check();
        if('stop' in response){
          trace.record({kind:'observe',status:'stop'});
          return finish(response.stop,call.function.name==='clarify'?'clarify':'finished');
        }
        const data=isObject(response.value)?response.value:{};
        const status=data.status;
        const ref=typeof data.ref==='string'&&/^E[1-6]$/.test(data.ref)?data.ref:undefined;
        if(ref&&status==='received')unlock.push(ref);
        trace.record({kind:'observe',status:status==='received'||status==='empty'||status==='partial'||status==='unavailable'?status:'progress',
          ...(ref?{receipt:Number(ref.slice(1))}:{})});
        messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(response.value)});
      }
      for(const ref of unlock)receipts.add(ref);
      options.onBatchComplete?.();
    }
    throw new AgentError('budget','本次任务已到上限');
  }finally{
    if(!options.deferFinish)trace.record({kind:'finish',phase:signal.aborted&&!(signal.reason instanceof AgentError)?'cancelled':end});
    options.signal.removeEventListener('abort',stop);
    options.stopSignal?.removeEventListener('abort',stopTask);
    clearTimeout(timer);
  }
}
