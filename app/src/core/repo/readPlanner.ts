import {restoreToolMode} from '../aiChatOptions';
import {assertModelSend} from '../outbound';
import { requestAiChat, requestToolTurn, ToolSupportError } from './aiRepo';
import { allowsLedgerTools } from './ledgerAgent';
import { getSetting } from './settingsRepo';
import { QueryPlanError } from '../ledgerPlan';

export interface Destination {baseUrl:string;model:string}
export type Guard=()=>Promise<void>;

export async function guard(destination:Destination,signal?:AbortSignal,check?:Guard){
  signal?.throwIfAborted();
  await check?.();
  const [enabled,url,model]=await Promise.all([getSetting('life.aiEnabled'),getSetting('ai.baseUrl'),getSetting('ai.model')]);
  if(!enabled || url.trim()!==destination.baseUrl || model.trim()!==destination.model) throw new Error('AI 配置已变化，请重新查询');
  signal?.throwIfAborted();
}

// 财务、活动和生活检索共用同一协议。每轮只暴露选中的只读工具，解析不通过即停止。
export async function requestPlans<T>(options:{
  tool:{function:{name:string;parameters:unknown}};prompt:string;input:unknown;
  parse:(raw:string)=>T[];maxPlans:number;destination:Destination;signal:AbortSignal;check?:Guard;
}):Promise<T[]>{
  const {tool,prompt,input,parse,maxPlans,destination,signal,check}=options;
  const scope=input as {question?:string;context?:string[]};
  if(scope.question)assertModelSend(scope.question);
  for(const item of scope.context??[])assertModelSend(item);
  const user={role:'user',content:JSON.stringify(input)};
  const read=(raw:string)=>/^\s*\{\s*"clarify"\s*:\s*true\s*\}\s*$/.test(raw)?[]:parse(raw);
  await restoreToolMode(destination);
  if(allowsLedgerTools(destination)){
    try {
      const reply=await requestToolTurn(destination,{signal,check:()=>guard(destination,signal,check),tools:[tool],
        messages:[{role:'system',content:prompt},user]}) as {tool_calls?:unknown;content?:unknown};
      if(reply.tool_calls!=null && !(Array.isArray(reply.tool_calls) && !reply.tool_calls.length)){
        if(!Array.isArray(reply.tool_calls)||reply.tool_calls.length>maxPlans) throw new QueryPlanError();
        const ids=new Set<string>();
        const plans=reply.tool_calls.flatMap(call=>{
          if(call?.type!=='function'||call.function?.name!==tool.function.name || typeof call.id!=='string'
            || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(call.id) || ids.has(call.id)) throw new QueryPlanError();
          ids.add(call.id);
          return parse(call.function.arguments);
        });
        if(plans.length>maxPlans) throw new QueryPlanError();
        return plans;
      }
      // 只读取当前响应中的完整计划，格式错误时不重发。
      if(typeof reply.content==='string' && /^\s*(?:[\[{]|```)/.test(reply.content))return read(reply.content);
      return [];
    } catch (error) {
      if (!(error instanceof ToolSupportError && error.unsupported)) throw error;
    }
  }
  const raw=await requestAiChat({privateContent:true,beforeSend:()=>guard(destination,signal,check),expectedDestination:destination,signal,messages:[
    {role:'system',content:prompt+'\n只输出符合以下 JSON Schema 的一个 JSON 对象。\n'+JSON.stringify(tool.function.parameters)},user,
  ]});
  if(!/^\s*(?:[\[{]|```)/.test(raw)) return [];
  return read(raw);
}
