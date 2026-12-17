import {catalogLabel} from '../mcpCatalog';
import {assertMcpArgs,isObject} from '../mcpSchema';
import {AgentError,type TaskArgs,type TaskTool} from '../taskLoop';
import type {TaskAnswer} from './taskAgent';

export type Target={id:string;version:number;text:string;status:'open'|'covered'|'cancelled'|'blocked';refs?:string[]};

/** 修订按标识和版本原子提交。声明目标不会产生授权，旧版回执映射不能继承到新版。 */
export function reviseGoals(state:TaskState,next:unknown,changes?:unknown){
  if(next===undefined&&changes===undefined)return;
  const invalid=()=>new AgentError('arguments','请核对任务目标及版本');
  if(next!==undefined&&!Array.isArray(next)||changes!==undefined&&!Array.isArray(changes))throw invalid();
  const targets=state.targets.map(t=>({...t}));
  const touched=new Set<string>();
  const valid=(v:unknown):v is string=>typeof v==='string'&&!!v.trim()&&v.length<=120;
  for(const edit of changes??[]){
    if(!isObject(edit)||Object.keys(edit).some(k=>!['id','version','operation','text'].includes(k)))throw invalid();
    const target=targets.find(t=>t.id===edit.id);
    if(!target||target.status==='cancelled'||target.version!==edit.version||touched.has(target.id))throw invalid();
    if(edit.operation==='cancel'&&edit.text===undefined)target.status='cancelled';
    else if(edit.operation==='replace'&&valid(edit.text)){
      target.text=edit.text.trim();target.status='open';
    }else throw invalid();
    target.version++;delete target.refs;
    touched.add(target.id);
  }
  // 新增项逐个编号。描述相同的目标也可能分别依赖不同对象或不同回执。
  for(const value of next??[]){
    if(!valid(value))throw invalid();
    targets.push({id:'G'+(targets.length+1),version:1,text:value.trim(),status:'open'});
  }
  const goals=targets.filter(t=>t.status!=='cancelled').map(t=>t.text);
  if(goals.length>6||targets.length>30)throw invalid();
  if(touched.size||targets.length!==state.targets.length)delete state.coverage;
  state.targets=targets;
  state.goals=goals;
}

type Phase='planning'|'waiting'|'observed'|'partial'|'complete'|'cancelled';
type Outcome={source:string;status:string;ref?:string;dependsOn?:string[]};
type Conditions={tool:string;known:TaskArgs;missing:string[]};
export interface TaskState {
  id:string;
  revision:number;
  phase:Phase;
  goals:string[];
  targets:Target[];
  coverage?:string[][];
  outcomes:Outcome[];
  pending?:Conditions;
  parent?:string;
  replaces:string[];
}

// 仅在同一会话、核对同一请求后建立版本关系。不能通过文本、目录序号或模型声称的成功推断。
const identities=new WeakMap<Outcome,string>();
const history=new WeakMap<TaskState,Pick<TaskState,'id'|'outcomes'>>();
export function newState():TaskState{
  return {id:crypto.randomUUID(),revision:1,phase:'planning',goals:[],targets:[],outcomes:[],replaces:[]};
}
export function resumeState(state:TaskState,prior?:TaskState){
  if(!prior)return;
  state.parent=prior.id;
  state.revision=prior.revision+1;
  history.set(state,{id:prior.id,outcomes:prior.outcomes});
}
export function observeState(state:TaskState,step:Outcome,identity?:string){
  state.outcomes.push(step);
  state.phase='observed';
  if(!identity)return;
  identities.set(step,identity);
  const previous=history.get(state);
  if(!previous||step.status!=='received'&&step.status!=='empty')return;
  if(previous.outcomes.some(s=>identities.get(s)===identity&&!s.ref))
    state.replaces.push(previous.id);
}

export function requestIdentity(service:string,tool:string,args:TaskArgs){
  if(Object.values(args).some(v=>typeof v==='object'||typeof v==='string'&&(!v||catalogLabel(v,80)!==v)))return;
  return JSON.stringify([service,tool, Object.entries(args).sort(([a],[b])=>a.localeCompare(b))]);
}

/** 补问只记录当前已公开定义及原话中的条件。不能把候选值、推断值或旧权限升级为用户输入。 */
export function pendingConditions(tool:TaskTool|undefined,known:unknown,question:string):Conditions{
  const invalid=()=>new AgentError('arguments','请核对当前工具与待补的必要条件');
  const params=tool?.schema.function.parameters;
  if(!tool||!isObject(params)||!isObject(params.properties)||!Array.isArray(params.required)||!isObject(known))throw invalid();
  const properties=params.properties;
  const inputs:TaskArgs={};
  for(const [key,v] of Object.entries(known)){
    if(!Object.hasOwn(properties,key)||!['string','number','boolean'].includes(typeof v)
      ||!String(v)||catalogLabel(String(v),80)!==String(v)||!question.includes(String(v)))continue;
    if(typeof v==='number'&&!question.match(/[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/gu)?.includes(String(v)))continue;
    if(typeof v==='boolean'&&!question.split(/[^a-z0-9_]+/iu).includes(String(v)))continue;
    try{assertMcpArgs({...params,required:[]},{[key]:v});}catch{continue;}
    inputs[key]=v;
  }
  if(Object.keys(known).length&&!Object.keys(inputs).length)throw invalid();
  try{assertMcpArgs({...params,required:[]},inputs);}catch{throw invalid();}
  const missing=params.required.filter(k=>!Object.hasOwn(inputs,k));
  if(!missing.length)throw invalid();
  return {tool:tool.schema.function.name,known:inputs,missing};
}

// 只承认本轮确实收到并同意使用的完整证据。目标映射不赋予授权，也不能代替数值核验。
export function coverGoals(state:TaskState,groups:unknown){
  const receipts=new Set(state.outcomes.filter(o=>o.ref&&(o.status==='received'||o.status==='empty')).map(o=>o.ref));
  if(!state.goals.length||!Array.isArray(groups)||groups.length!==state.goals.length||
    groups.some(row=>!Array.isArray(row)||!row.length||row.length>receipts.size||new Set(row).size!==row.length||
      row.some(ref=>!receipts.has(ref))))
    throw new AgentError('evidence','目标与已核对的回执不一致');
  state.coverage=groups.map(row=>row.slice());
  state.targets.filter(t=>t.status!=='cancelled').forEach((t,i)=>{
    t.status='covered';t.refs=groups[i].slice();
  });
}

export function completeState(answer:TaskAnswer){
  const state=answer.state;
  if(!state)return answer;
  // 目录展示只结束本轮，既不产生业务回执，也不凭规划笔记强制继续。
  const open=state.targets.some(t=>t.status==='open'||t.status==='blocked');
  const draft=answer.proposal||answer.skillDraft;
  const display=answer.catalog&&!state.outcomes.length&&state.phase==='observed';
  if(open&&!display&&(state.outcomes.length||answer.catalog)&&
    !answer.clarify&&!answer.cancelled&&!draft)answer.partial=true;
  if(answer.partial&&!answer.clarify)
    for(const t of state.targets)if(t.status==='open')t.status='blocked';
  state.phase=answer.cancelled?'cancelled':answer.clarify?'waiting':
    answer.partial?'partial':display||draft&&answer.catalog&&open?'observed':'complete';
  return answer;
}
