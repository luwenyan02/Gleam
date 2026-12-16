import {expect,it,vi} from 'vitest';
import { runTaskLoop, type TaskTool } from '../src/core/taskLoop';

const call=(name:string,args={},id='a')=>({type:'function',id,function:{name,arguments:JSON.stringify(args)}});
const check=vi.fn(async()=>{});
const read=vi.fn(async (args:unknown)=>({value:args}));
const tools:TaskTool[]=[{label:'检索记录',schema:{type:'function',function:{name:'read',description:'查询',parameters:{}}},run:read}];
const base={tools:()=>tools,check,messages:[],signal:new AbortController().signal};
it('用上一步的返回值决定后续工具，丢弃未确认的中间文字',async()=>{
  const request=vi.fn().mockResolvedValueOnce({content:'secret',tool_calls:[call('read',{terms:['雕版']})]})
    .mockResolvedValueOnce({tool_calls:[call('read',{terms:['印刷']},'b')]})
    .mockResolvedValueOnce({content:'已核对'});
  expect(await runTaskLoop({...base,request})).toBe('已核对');
  expect(JSON.stringify(request.mock.calls[2])).not.toContain('secret');
  expect(request.mock.calls[2][0].messages.filter((m:any)=>m.role==='tool')).toHaveLength(2);
});
it('同一批未授权、重复以及非对象参数均在调用前拒绝',async()=>{
  for(const second of [call('other',{},'b'),call('read',{},'b'),call('read',[],'b')]){
    read.mockClear();
    await expect(runTaskLoop({...base,request:async()=>({tool_calls:[call('read'),second]})})).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  }
});
it('用户只看本机结果时停止追问模型',async()=>{
  const request=vi.fn(async()=>({tool_calls:[call('read')]}));
  expect(await runTaskLoop({...base,request,tools:()=>[{...tools[0],run:async()=>({stop:'仅本机'})}]})).toBe('仅本机');
  expect(request).toHaveBeenCalledOnce();
});
it('中止挂起请求，不调用工具',async()=>{
  const c=new AbortController();
  const task=runTaskLoop({...base,signal:c.signal,request:()=>new Promise(()=>{})});
  setTimeout(()=>c.abort(),1);
  await expect(task).rejects.toThrow();
});
it('第五轮撤回工具',async()=>{
  const request=vi.fn(async({tools})=>tools.length?{tool_calls:[call('read',{n:request.mock.calls.length},String(request.mock.calls.length))]}:{content:'结束'});
  expect(await runTaskLoop({...base,request})).toBe('结束');
  expect(request).toHaveBeenCalledTimes(5);
});
it('缺少条件时直接澄清，不强制多请求一轮',async()=>{
  const request=vi.fn(async()=>({content:'请问要查哪个时间段？'}));
  expect(await runTaskLoop({...base,request})).toContain('时间段');
  expect(request).toHaveBeenCalledOnce();
});
it('工具结果可单独放入上下文时撤回大目录，保留最后一次总结机会',async()=>{
  const request=vi.fn().mockResolvedValueOnce({tool_calls:[call('read')]})
    .mockResolvedValueOnce({content:'已整理'});
  const wide={...tools[0],schema:{type:'function',function:{name:'read',description:'字'.repeat(40000),parameters:{}}},
    run:async()=>({value:'数据'.repeat(12000)})};
  expect(await runTaskLoop({...base,tools:()=>[wide],request})).toBe('已整理');
  expect(request.mock.calls[1][0].tools).toEqual([]);
});
it('允许直接作答，澄清使用显式标志，和文字标点无关',async()=>{
  const onClarify=vi.fn();
  const request=vi.fn().mockResolvedValueOnce({content:'这是一句回答。'})
    .mockResolvedValueOnce({clarify:'我还需要一个具体日期。'});
  expect(await runTaskLoop({...base,request,onClarify})).toBe('这是一句回答。');
  expect(onClarify).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
  expect(await runTaskLoop({...base,request,onClarify})).toBe('我还需要一个具体日期。');
  expect(onClarify).toHaveBeenCalledWith('我还需要一个具体日期。');
});

it('选择或切换权限范围的操作只可单独提交，整个批次执行前检查所有参数',async()=>{
  for(const extra of [{exclusive:true},{validate:()=>{throw new Error('参数未通过检查')}}]){
    const other={...tools[0],...extra,schema:{type:'function',function:{name:'activate',description:'切换范围',parameters:{}}}};
    const request=vi.fn(async()=>({tool_calls:[call('read'),call('activate',{},'b')]}));
    read.mockClear();
    await expect(runTaskLoop({...base,tools:()=>[...tools,other],request})).rejects.toThrow(/单独|参数/);
    expect(read).not.toHaveBeenCalled();
  }
});

it('同一批执行后续调用前复核当前目录，撤权时停在上一步',async()=>{
  let enabled=true;
  const use=vi.fn(async()=>({value:1}));
  const first={...tools[0],run:async()=>{enabled=false;return {value:'已跳过'}}};
  const other={...tools[0],schema:{type:'function',function:{name:'another',description:'同一个服务',parameters:{}}},run:use};
  const request=vi.fn(async()=>({tool_calls:[call('read'),call('another',{},'b')]}));
  await expect(runTaskLoop({...base,tools:()=>enabled?[first,other]:[first],request})).rejects.toThrow(/变化|授权/);
  expect(use).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
});

it('在进度通知时取消，不能再运行该工具',async()=>{
  const controller=new AbortController();
  read.mockClear();
  const request=vi.fn(async()=>({tool_calls:[call('read')]}));
  await expect(runTaskLoop({...base,request,stopSignal:controller.signal,onStep:()=>controller.abort()})).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it('返回本机结果前也复核调用时已变化的来源',async()=>{
  let changed=false;
  const current={...tools[0],run:async()=>{changed=true;return {stop:'旧来源'}}};
  const request=vi.fn(async()=>({tool_calls:[call('read')]}));
  await expect(runTaskLoop({...base,tools:()=>[current],request,check:async()=>{if(changed)throw new Error('来源已变化')}}))
    .rejects.toThrow('来源已变化');
});

it('超时与用户停止中断检查和模型调用，不再进入工具',async()=>{
  const request=vi.fn(async()=>({tool_calls:[call('read')]}));
  await expect(runTaskLoop({...base,request,check:()=>new Promise(()=>{}),timeoutMs:10})).rejects.toMatchObject({kind:'timeout'});
  expect(request).not.toHaveBeenCalled();
});

it('同参数只执行一次，工具重试也消耗总额',async()=>{
  const saves:boolean[]=[];
  const a={...tools[0],run:async(_args:unknown,_signal:unknown,retry:()=>boolean)=>{
    saves.push(retry(),retry());return {value:0};
  }};
  const calls=[1,2,3,4,5].map(index=>call('read',{index},String(index)));
  const request=vi.fn().mockResolvedValueOnce({tool_calls:calls}).mockResolvedValueOnce({content:'结束'});
  await runTaskLoop({...base,request,tools:()=>[a]});
  expect(saves.filter(Boolean)).toHaveLength(1);
  expect(request.mock.calls[1][0].tools).toEqual([]);
});

it('无论属性顺序，相同工具参数都去重，拒绝超出可表示范围的数值',async()=>{
  read.mockClear();
  const duplicate={tool_calls:[call('read',{a:1,b:2}),call('read',{b:2,a:1},'b')]};
  const overflow={tool_calls:[{...call('read'),function:{name:'read',arguments:'{"sum":1e309}'}}]};
  for(const response of [duplicate,overflow]){
    await expect(runTaskLoop({...base,request:async()=>response})).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  }
});

it('无自定义检查器时也按输入定义提前核对整批参数',async()=>{
  const schema={type:'function',function:{name:'typed',description:'示例',parameters:{
    type:'object',required:['count'],properties:{count:{type:'integer',minimum:1}},additionalProperties:false,
  }}};
  read.mockClear();
  for(const args of [{count:0},{count:1,extra:true},{count:'1'}]){
    const request=async()=>({tool_calls:[call('typed',{count:1}),call('typed',args,'b')]});
    await expect(runTaskLoop({...base,tools:()=>[{...tools[0],schema}],request})).rejects.toMatchObject({kind:'arguments'});
  }
  expect(read).not.toHaveBeenCalled();
});

it('可修复单个动作的参数结构，错误批次零执行，纠正消耗同一任务预算',async()=>{
  const exec=vi.fn(async()=>({value:'ok'}));
  const strict={...tools[0],run:exec,schema:{...tools[0].schema,function:{...tools[0].schema.function,
    parameters:{type:'object',required:['term'],properties:{term:{type:'string'}},additionalProperties:false}}}};
  const request=vi.fn().mockResolvedValueOnce({tool_calls:[call('read',{term:2})]})
    .mockResolvedValueOnce({tool_calls:[call('read',{term:'更正'})]}).mockResolvedValueOnce({content:'好了'});
  const confirmRepair=vi.fn(async()=>true);
  await expect(runTaskLoop({...base,tools:()=>[strict],request,confirmRepair})).resolves.toBe('好了');
  expect(confirmRepair).toHaveBeenCalledOnce();
  expect(exec).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(request.mock.calls[1][0].messages)).not.toContain('"term":2');
});

it('整批按共享计划额度预检，超过上限零执行，额度内逐项执行',async()=>{
  const quota={remaining:1};
  const run=vi.fn(async()=>{quota.remaining--;return {value:'ok'};});
  const two=['left','right'].map(name=>({...tools[0],schema:{type:'function',function:{name,description:'只读',parameters:{}}},quota,run}));
  const request=()=>vi.fn().mockResolvedValueOnce({tool_calls:[call('left',{},'l'),call('right',{},'r')]}).mockResolvedValueOnce({content:'两项完成'});
  await expect(runTaskLoop({...base,request:request(),tools:()=>two})).rejects.toMatchObject({kind:'budget'});
  expect(run).not.toHaveBeenCalled();
  quota.remaining=2;
  expect(await runTaskLoop({...base,request:request(),tools:()=>two})).toBe('两项完成');
  expect(quota.remaining).toBe(0);
  expect(run).toHaveBeenCalledTimes(2);
});

it('外部额度恰好耗尽不干扰同一批后续的本机查询，其他变化仍停止',async()=>{
  for(const changed of [true,false]){
    const quota={remaining:1};
    const run=vi.fn(async()=>{quota.remaining--;return {value:1};});
    const remote={...tools[0],quota,run};
    const local={...tools[0],schema:{type:'function',function:{name:'local',description:'本机',parameters:{}}},run:vi.fn(async()=>({value:2}))};
    const available=()=>quota.remaining?[remote,local]:[changed?{...local,schema:{...local.schema,function:{...local.schema.function,parameters:{required:['field']}}}}:local];
    const request=vi.fn().mockResolvedValueOnce({tool_calls:[call('read'),call('local',{},'b')]}).mockResolvedValueOnce({content:'已核对'});
    const answer=runTaskLoop({...base,tools:available,request});
    if(changed){
      await expect(answer).rejects.toMatchObject({kind:'stale'});
      expect(local.run).not.toHaveBeenCalled();
    }else{
      await expect(answer).resolves.toBe('已核对');
      expect(local.run).toHaveBeenCalledOnce();
    }
  }
});

it('依赖就绪后才开放工具，互斥动作不建议与查询并用，无效批次可在确认后重新决策',async()=>{
  const {createTrace,replayTrace}=await import('../src/core/agentTrace');
  read.mockClear();
  const trace=createTrace();
  let ready=false;
  const expose={...tools[0],exclusive:true,schema:{...tools[0].schema,function:{...tools[0].schema.function,name:'prepare'}},
    run:vi.fn(async()=>{ready=true;return {value:{status:'received',ref:'E1'}}})};
  const next={...tools[0],requires:['E1']};
  const another={...tools[0],schema:{...tools[0].schema,function:{...tools[0].schema.function,name:'extra'}}};
  const request=vi.fn().mockResolvedValueOnce({tool_calls:[call('prepare',{},'a'),call('extra',{secret:'HIDDEN'},'b')]})
    .mockResolvedValueOnce({tool_calls:[call('prepare',{},'a')]})
    .mockResolvedValueOnce({tool_calls:[call('read',{},'c')]})
    .mockResolvedValueOnce({content:'好了'});
  const repair=vi.fn(async()=>true);
  await runTaskLoop({...base,trace,request,confirmRepair:repair,tools:()=>[expose,next,another]});
  expect(request.mock.calls[0][0].tools.map((t:any)=>t.function.name)).toEqual(['prepare','extra']);
  expect(ready).toBe(true);expect(repair).toHaveBeenCalledOnce();
  expect(expose.run).toHaveBeenCalledOnce();expect(read).toHaveBeenCalledOnce();
  const saved=JSON.stringify(trace.events);
  expect(saved).not.toMatch(/HIDDEN|secret|好了/);
  expect(replayTrace(JSON.parse(saved))).toEqual(trace.state);
  expect(trace.state).toMatchObject({rounds:4,executions:2,repairs:1,phase:'finished'});
  expect(()=>replayTrace(trace.events.slice(1))).toThrow();
});

it('互斥工具在批末导致整批退回时，先前预检的工具仍可使用相同标识独立重试一次',async()=>{
  read.mockClear();
  const solo={...tools[0],exclusive:true,schema:{...tools[0].schema,function:{...tools[0].schema.function,name:'solo'}},
    run:vi.fn(async()=>({value:1}))};
  const request=vi.fn().mockResolvedValueOnce({tool_calls:[call('read'),call('solo',{},'b')]})
    .mockResolvedValueOnce({tool_calls:[call('read')]})
    .mockResolvedValueOnce({content:'已完成'});
  const confirmRepair=vi.fn(async()=>{expect(read).not.toHaveBeenCalled();return true;});
  await expect(runTaskLoop({...base,tools:()=>[...tools,solo],request,confirmRepair})).resolves.toBe('已完成');
  expect(confirmRepair).toHaveBeenCalledOnce();
  expect(solo.run).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
});
