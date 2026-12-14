import { isStructuredReply } from './taskPresentation';
import type { ToolRequest } from './agentHarness';

export type TaskArgs = Record<string,unknown>;
export interface TaskTool {
  schema:{type:string;function:{name:string;description:string;parameters:unknown}};
  label:string;
  run(args:TaskArgs,signal:AbortSignal,reserveRetry:()=>boolean):Promise<{value:unknown}|{stop:string}>;
}

interface TaskOptions {
  requireEvidence?:()=>boolean;
  messages:unknown[];
  tools:()=>TaskTool[];
  request:(request:ToolRequest)=>Promise<unknown>;
  check:()=>Promise<void>;
  signal:AbortSignal;
  stopSignal?:AbortSignal;
  onStep?:(label:string)=>void;
}

function stable(value:unknown,depth=0):unknown {
  if(depth>14) throw new Error('工具参数层级过多');
  if(Array.isArray(value)) return value.map(item=>stable(item,depth+1));
  if(!value||typeof value!=='object') return value;
  const entries=Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0);
  if(entries.some(([key])=>['__proto__','constructor','prototype'].includes(key))) throw new Error('无效的参数名');
  return Object.fromEntries(entries.map(([k,v])=>[k,stable(v,depth+1)]));
}

export const isClarification=(text:string)=>/^[^。！？!?]{1,90}[？?]$/.test(text.trim());

export function taskAnswer(content:unknown){
  if(typeof content!=='string'||!content.trim()||content.length>10000)throw new Error('任务回答不完整');
  if(isStructuredReply(content))throw new Error('任务回答格式无效');
  return content.trim();
}

/** 工具集可以在技能核验后变化。每轮只接受本轮明确提供的函数，工具负责各自的数据校验与单次授权。 */
export async function runTaskLoop(options:TaskOptions):Promise<string> {
  const controller=new AbortController();
  const {signal}=controller;
  const stop=()=>controller.abort(options.signal.reason);
  const stopTask=()=>controller.abort();
  options.signal.throwIfAborted();
  options.stopSignal?.throwIfAborted();
  options.stopSignal?.addEventListener('abort',stopTask,{once:true});
  options.signal.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(()=>controller.abort(new Error('任务已达两分钟，已停止后续调用')),120000);
  const stopped=new Promise<never>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  const wait=<T>(p:Promise<T>)=>Promise.race([p,stopped]);
  const messages=[...options.messages];
  const ids=new Set<string>(),seen=new Set<string>();
  let retries=0;
  const reserveRetry=()=>{if(ids.size+retries>=6)return false;retries++;return true;};
  try {
    for(let round=0;round<5;round++){
      await wait(options.check());
      signal.throwIfAborted();
      const available=round===4 || ids.size+retries===6 ? [] : options.tools();
      const registry=new Map(available.map(tool=>[tool.schema.function.name,tool]));
      if(registry.size!==available.length) throw new Error('工具登记冲突');
      let tools=available.map(tool=>tool.schema);
      // 结果仍能放下时优先保留结果。此轮不再接收任何工具指令。
      if(JSON.stringify([messages,tools]).length>60000){
        if(!ids.size||JSON.stringify([messages,[]]).length>60000)throw new Error('任务内容过长，请减少服务或缩小范围');
        tools=[];
      }
      if(ids.size)options.onStep?.('整理任务结果');
      const output=await wait(options.request({messages:messages.slice(),tools,signal})) as {content?:unknown;tool_calls?:unknown};
      signal.throwIfAborted();
      const calls=output?.tool_calls;
      if(calls==null || Array.isArray(calls)&&!calls.length){
        const answer=taskAnswer(output?.content);
        await wait(options.check());
        if(round===0 && !isClarification(answer) && options.requireEvidence?.()){
          messages.push({role:'user',content:'当前没有查询依据。需要事实依据且条件齐全时才查证，缺少必要条件时只问一个澄清问题。'});
          continue;
        }
        return answer;
      }
      if(!tools.length || !Array.isArray(calls) || ids.size+retries+calls.length>6) throw new Error('任务已达工具上限');
      const actions=calls.map(raw=>{
        const f=raw?.function,tool=registry.get(f?.name);
        if(!tool || raw?.type!=='function'||typeof raw.id!=='string'||!/^[a-zA-Z0-9_.:-]{1,128}$/.test(raw.id)
          ||typeof f.arguments!=='string'||f.arguments.length>8192) throw new Error('本次没有开放这个工具或参数无效');
        let args:TaskArgs;
        try{args=stable(JSON.parse(f.arguments)) as TaskArgs;}catch{throw new Error('工具参数格式无效');}
        if(!args||Array.isArray(args)||typeof args!=='object') throw new Error('工具需要对象参数');
        const key=f.name+JSON.stringify(args);
        if(seen.has(key)||ids.has(raw.id)) throw new Error('相同请求已执行，未重复调用');
        seen.add(key);ids.add(raw.id);
        return {args,tool,call:{id:raw.id,type:'function',function:{name:f.name,arguments:JSON.stringify(args)}}};
      });
      messages.push({role:'assistant',content:'',tool_calls:actions.map(a=>a.call)});
      for(const {args,tool,call} of actions){
        await wait(options.check());
        signal.throwIfAborted();
        options.onStep?.(tool.label);
        const response=await wait(tool.run(args,signal,reserveRetry));
        signal.throwIfAborted();
        if('stop' in response) return response.stop;
        messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(response.value)});
      }
    }
    throw new Error('本次任务已到上限');
  } finally{
    options.signal.removeEventListener('abort',stop);
    options.stopSignal?.removeEventListener('abort',stopTask);
    clearTimeout(timer);
  }
}
