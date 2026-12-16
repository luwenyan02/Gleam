/** 可回放的控制流。只保存运行时创建的代号、计数和枚举，拒绝记录正文、参数、地址和令牌。 */
export const MAX_ROUNDS=5;
export const MAX_CALLS=6;
type Review='catalog'|'read'|'task'|'service'|'result'|'summary'|'skill'|'search'|'history'|'repair';
type End='finished'|'clarify'|'partial'|'cancelled'|'failed';
type Goal={id:string;version:number;status:'open'|'covered'|'cancelled'|'blocked';refs?:string[]};
const failures=new Set(['evidence','combination','format','arguments','forbidden','duplicate','budget','timeout',
  'stale','refusal','truncated','protocol','auth','config','busy','network','execution','limit','empty',
  'privacy','declined','unavailable','unknown']);
type Event=
  |{kind:'failure';reason:string}
  |{kind:'task';id:string;revision:number;parent?:string;replaces:string[];goals:Goal[]}
  |{kind:'resume'}
  |{kind:'permit';scope:Review;status:'used'|'stale'}
  |{kind:'request';available:number;parallel:boolean}
  |{kind:'review';scope:Review;allow:boolean}
  |{kind:'repair'|'retry'}
  |{kind:'batch';size:number}
  |{kind:'execute';index:number}
  |{kind:'observe';status:'received'|'empty'|'partial'|'unavailable'|'stop'|'progress';receipt?:number}
  |{kind:'finish';phase:End};
export type TraceEvent=Event&{seq:number};
function initial(){
  return {phase:'start' as End|'start'|'deciding'|'executing'|'observed',rounds:0,executions:0,repairs:0,retries:0,
    approvals:0,declines:0,failures:[] as string[],uses:0,invalidations:0,summaries:0,task:undefined as Extract<Event,{kind:'task'}>|undefined,pending:0,available:0,receipts:[] as number[]};
}
type State=ReturnType<typeof initial>;
function apply(state:State,event:Event){
  const invalid=()=>{throw new Error('执行轨迹不完整或顺序无效');};
  if(['finished','clarify','partial','cancelled','failed'].includes(state.phase)&&event.kind!=='resume')invalid();
  switch(event.kind){
    case 'task':{
      const {id,revision,parent,replaces,goals}=event;
      const validId=(v:string)=>/^[\da-f-]{36}$/i.test(v);
      const old=state.task;
      if(!validId(id)||parent&&!validId(parent)||replaces.some(v=>!validId(v))||
        !Number.isSafeInteger(revision)||revision<1||old&&(id!==old.id||revision<old.revision||goals.length<old.goals.length)||
        goals.some((g,i)=>g.id!=='G'+(i+1)||!Number.isSafeInteger(g.version)||g.version<(old?.goals[i]?.version??1)||
          !['open','covered','cancelled','blocked'].includes(g.status)||
          g.status==='covered'!==!!g.refs?.length||g.refs?.some(r=>!/^E[1-6]$/.test(r)||!state.receipts.includes(Number(r.slice(1))))))invalid();
      state.task={kind:'task',id,revision,parent,replaces,goals};break;
    }
    case 'failure':
      if(!failures.has(event.reason))invalid();
      state.failures.push(event.reason);break;
    case 'resume':
      if(state.phase!=='partial'&&!(state.phase==='finished'&&state.summaries))invalid();
      state.summaries++;state.phase='observed';break;
    case 'permit':
      if(event.status==='used')state.uses++;else state.invalidations++;
      break;
    case 'request':
      if(state.pending||state.phase==='executing'||++state.rounds>MAX_ROUNDS||
        !Number.isSafeInteger(event.available)||event.available<0)invalid();
      state.available=event.available;
      state.phase='deciding';break;
    case 'repair':
      if(state.phase!=='deciding'||++state.repairs>1)invalid();
      break;
    case 'review':
      if(event.allow)state.approvals++;else state.declines++;
      break;
    case 'batch':
      if(state.phase!=='deciding'||state.pending||!Number.isSafeInteger(event.size)||event.size<1)invalid();
      state.pending=event.size;break;
    case 'execute':
      if(!state.pending||state.phase==='executing'||!Number.isSafeInteger(event.index)||
        event.index<0||event.index>=state.available)invalid();
      state.pending--;state.executions++;state.phase='executing';break;
    case 'retry':
      if(state.phase!=='executing')invalid();
      state.retries++;break;
    case 'observe':
      if(state.phase!=='executing')invalid();
      if(event.receipt!==undefined){
        if(!Number.isSafeInteger(event.receipt)||event.receipt<1||event.receipt>MAX_CALLS)invalid();
        state.receipts.push(event.receipt);
      }
      state.phase='observed';break;
    case 'finish':
      if(!['finished','clarify','partial','cancelled','failed'].includes(event.phase))invalid();
      if((event.phase==='finished'||event.phase==='clarify')&&
        (state.phase==='start'||state.phase==='executing'||state.phase==='deciding'&&state.pending))invalid();
      state.pending=0;state.phase=event.phase;break;
    default:invalid();
  }
  if(state.executions+state.retries+state.pending>MAX_CALLS)invalid();
}
export function replayTrace(events:readonly TraceEvent[]){
  const state=initial();
  events.forEach((event,i)=>{
    if(event.seq!==i+1)throw new Error('执行轨迹已错序');
    apply(state,event);
  });
  if(events.at(-1)?.kind!=='finish')throw new Error('执行轨迹缺少结束状态');
  return state;
}
export function createTrace(){
  const events:TraceEvent[]=[],state=initial();
  return {events,state,failure(reason:unknown){
    this.record({kind:'failure',reason:typeof reason==='string'&&failures.has(reason)?reason:'unknown'});
  },project(task:{id:string;revision:number;parent?:string;replaces:string[];targets:Goal[]}){
    const {id,revision,parent}=task;
    const event={kind:'task' as const,id,revision,parent,replaces:task.replaces.slice(),
      goals:task.targets.map(({id,version,status,refs})=>({id,version,status,refs:refs?.slice()}))};
    if(JSON.stringify(event)!==JSON.stringify(state.task))this.record(event);
  },record(event:Event){
    apply(state,event);
    events.push({...event,seq:events.length+1});
  }};
}
export type AgentTrace=ReturnType<typeof createTrace>;
