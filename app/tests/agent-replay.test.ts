import {expect,it,vi} from 'vitest';
import {createTrace,replayTrace} from '../src/core/agentTrace';
import {runTaskLoop,type TaskTool} from '../src/core/taskLoop';
import {externalList,receiptObject,receiptRows,selectObject} from '../src/core/repo/agentObjects';
import {coverGoals,newState} from '../src/core/repo/agentState';

// 回放材料只含合成输入。控制流与工具执行都离线，不能向真实接口补取响应。
const schema=(name:string)=>({type:'function',function:{name,description:'',parameters:{type:'object'}}});
const call=(name:string,id:string)=>({id,type:'function',function:{name,arguments:'{}'}});
async function replay(steps:string[][],status:string){
  const trace=createTrace();
  const run=vi.fn(async()=>({value:{status,ref:'E1',content:'不可留存的响应正文'}}));
  const tools:TaskTool[]=[
    {label:'第一步',schema:schema('source'),run},
    {label:'第二步',schema:schema('dependent'),requires:['E1'],run:async()=>({value:{status:'received',ref:'E2'}})}
  ];
  let i=0;
  const request=async()=>{
    const batch=steps[i++];
    return batch?{tool_calls:batch.map((name,index)=>call(name,i+'-'+index))}:{content:'完成'};
  };
  const task=runTaskLoop({trace,signal:new AbortController().signal,request,tools:()=>tools,check:async()=>{},messages:[]});
  const end=await task.catch(e=>e.kind);
  const saved=JSON.stringify(trace.events);
  expect(saved).not.toMatch(/正文|第一步|完成|source|dependent/);
  expect(replayTrace(JSON.parse(saved))).toEqual(trace.state);
  return {end,events:trace.events,executions:trace.state.executions};
}
it('同一夹具两次逐步回放一致，未完成的前置步骤不能解锁后续动作',async()=>{
  const steps=[['source'],['dependent']];
  const a=await replay(steps,'received');
  expect(a).toEqual(await replay(steps,'received'));
  expect(a.executions).toBe(2);
  expect((await replay([steps.flat()],'received')).executions).toBe(0);
  for(const status of ['partial','unavailable','empty']){
    expect(await replay(steps,status)).toMatchObject({end:'forbidden',executions:1});
  }
});
it('缺失事件或越过终态的回放必须失败，不得补造成功记录',async()=>{
  const {events}=await replay([['source']],'received');
  expect(()=>replayTrace(events.slice(0,-1))).toThrow();
  expect(()=>replayTrace([...events,events[0]])).toThrow();
});
it('打乱名称、属性顺序、服务顺序和展示顺序，不影响选中身份',()=>{
  for(let i=1;i<=32;i++){
    const key='key'+i,tag='tag'+(34-i),shared='共同'+i;
    const rows=['甲','乙','丙'].map((n,k)=>receiptObject('E'+(k+1),'source'+i,
      k%2?{[key]:n+i,[tag]:shared}:{[tag]:shared,[key]:n+i}));
    const indices=i%2?[1,2,0]:[2,0,1];
    const text=indices.map((k,j)=>(j+1)+'. '+rows[k].fields[key]+'（'+shared+'）').join('\n');
    const list=externalList(i%3?rows:rows.slice().reverse(),text)!;
    expect(selectObject([list],2)?.row.objectRef).toBe('E'+(indices[1]+1));
    expect(selectObject([list,list],2)).toBeUndefined();
    expect(selectObject([list,list],2,2)?.row.displayIndex).toBe(2);
    expect(selectObject([list],4)).toBeUndefined();
  }
});
it('同名、截断、重复和跨表歧义不生成伪身份',()=>{
  const rows=receiptRows('E1','s','[{"name":"同名"},{"name":"同名"}]');
  expect(externalList(rows,'1. 同名\n2. 同名')).toBeUndefined();
  expect(receiptRows('E1','s','[{"name":"片段"}')).toEqual([]);
  expect(receiptRows('E1','s','{"a":[{"k":"左"}],"b":[{"k":"右"}]}')).toEqual([]);
  expect(receiptObject('E1','s',{area:'@place',q:'@field1',secret:'code',id:123})).toMatchObject({fields:{}});
});
it('缺失、节选、失败及伪造的回执不能填充完整目标',()=>{
  const state=newState();state.goals=['A','B'];
  state.outcomes=[{source:'1',status:'received',ref:'E1'},{source:'2',status:'partial',ref:'E2'}];
  for(const groups of [[['E1']],[['E1'],[]],[['E1'],['E2']],[['E1'],['E3']],[['E1'],['E1','E1']]])
    expect(()=>coverGoals(state,groups)).toThrow();
  expect(state.coverage).toBeUndefined();
});

it('回放核验执行下标和观察顺序，不把未收到的结果当作成功',async()=>{
  const {events}=await replay([['source']],'received');
  expect(()=>replayTrace(events.map(e=>e.kind==='execute'?{...e,index:1}:e))).toThrow();
  expect(()=>replayTrace(events.filter(e=>e.kind!=='observe').map((e,i)=>({...e,seq:i+1})))).toThrow();
  expect(()=>replayTrace(events.map(e=>e.kind==='observe'?{...e,receipt:100}:e))).toThrow();
});
