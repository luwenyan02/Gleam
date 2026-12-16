import type {LifeChatMessage} from './types';
import {localOnly} from './outbound';

export const scopes = {
  report:'周期分析',lookup:'本机查账',ledger:'条件查账',records:'活动与费用',
  life:'生活检索',trial:'本机试算',search:'公开搜索',local:'仅在本机',
} as const;
export type Scope=keyof typeof scopes;
type State='chat'|'clarify'|'catalog'|'task'|'partial'|'proposal'|'pending';
/** 可持久化的关系不含原件、选择参数、收件人或许可。 */
export interface AgentTurn {v:1; id:string; parent?:string; state:State; scope?:Scope}
// v1 备份严格校验键集合。用带版本的轮次 ID 区分可重新核对的文字，不保存额外字段。
// 旧客户端把受保护的澄清视为 pending，避免当作普通聊天回传。ID 从不授予读取或发送许可。
export function newTurn(state:State,parent?:string,reviewable=false,protectedInput=false):AgentTurn{
  const waiting=state==='clarify'&&(reviewable||protectedInput);
  const namespace=waiting?(reviewable?'ask1-':'private1-'):reviewable?'text1-':'';
  return {v:1,id:namespace+crypto.randomUUID(),state:waiting?'pending':state,...(parent?{parent}:{})};
}
export function waitingForInput(t?:AgentTurn){
  return !!t&&(t.state==='clarify'||t.state==='pending'&&/^(ask1|private1)-/.test(t.id));
}
export function canReviewText(t?:AgentTurn){
  return !!t&&!t.scope&&['partial','pending','catalog','task'].includes(t.state)&&
    /^(text1|ask1)-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(t.id);
}
export function assertAgentTurn(value:unknown){
  if(value===undefined)return;
  const turn=value as AgentTurn;
  const id=(s:unknown)=>typeof s==='string'&&/^[a-z0-9-]{1,64}$/i.test(s);
  if(!turn||turn.v!==1||!id(turn.id)||(turn.parent!==undefined&&!id(turn.parent))||
    !['chat','clarify','catalog','task','partial','proposal','pending'].includes(turn.state)||
    (turn.scope!==undefined&&(typeof turn.scope!=='string'||!Object.hasOwn(scopes,turn.scope)))||
    Object.keys(turn).some(k=>!['v','id','parent','state','scope'].includes(k)))
    throw new Error('对话轮次标记无效');
}
export const isolated=(message:LifeChatMessage)=>!!message.agent&&(
  !!message.agent.scope||!['chat','clarify'].includes(message.agent.state));
/** 业务范围来自用户本次点选。文字只可否决外发，不能决定工具或授予权限。 */
export function turnScope(question:string,scope?:Scope,offline=globalThis.navigator?.onLine===false){
  if(scope==='trial'||scope==='lookup'||scope==='life')return scope;
  return offline||localOnly(question)?'local':scope??'agent';
}
