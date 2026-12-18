import {setNativeTools} from '../src/core/aiChatOptions';
import 'fake-indexeddb/auto';
import {expect,it,vi} from 'vitest';
import {createPlan} from '../src/core/repo/agentPlan';
import {schedule,watchRegistry} from '../src/core/agentScheduler';
import {runTaskLoop,type TaskTool,type TaskArgs} from '../src/core/taskLoop';

import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {getExtensions,saveService} from '../src/core/repo/extensionRepo';
import {requestAiChat} from '../src/core/repo/aiRepo';
import {callMcpTool,McpError} from '../src/core/mcpClient';
import {runPersonalTask} from '../src/core/repo/taskAgent';

vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn(),requestToolTurn:vi.fn(),AiConfigError:class extends Error{}}));
vi.mock('../src/core/mcpClient',async original=>({...await original<object>(),callMcpTool:vi.fn()}));

const today='2025-11-17',signal=new AbortController().signal;
const shape=(properties:TaskArgs)=>({type:'object',properties,additionalProperties:false});
const typed=shape({n:{type:'integer'},f:{type:'boolean'},extra:{type:'string'}});
const source={name:'origin',ref:'E1',args:{},text:'{"n":0,"f":false}'};
const link={source:'origin',ref:'E1',target:'n',path:'/n',version:1};
const mockTool=(name:string,parameters:unknown=typed):TaskTool=>({
  label:name,schema:{type:'function',function:{name,description:name,parameters}},
  run:vi.fn(async()=>({value:{}})),
});
async function prepare(estimate:number){
  const plan=createPlan(today,'完成已选目标');
  const find=plan.discovery(mockTool('discover',shape({mode:{type:'string'},externalQueries:{type:'integer'}})));
  await find.run({mode:'plan',externalQueries:estimate,goals:['目标一']},signal,()=>false);
  plan.consumeQuery();
  return plan;
}

it.each([1,2,3])('估算为 %i 时同一依赖的结果不变，布尔、零可用，未知条件不能捎带',async estimate=>{
  const p=await prepare(estimate);
  p.considerDependency([source]);
  expect(p.dependencies('dest',typed,{n:0,f:false})).toEqual(['E1']);
  expect(p.dependencies('dest',typed,{f:false})).toEqual(['E1']);
  for(const args of [{n:1},{n:0,f:true},{n:0,extra:'无依据'},{n:0,other:false},{n:false},{n:'0'}, {f:0}]){
    expect(p.validDependency('dest',typed,args),JSON.stringify(args)).toBe(false);
  }
});

it('同值的两个路径和两个来源都须指定映射，校验目标、来源和版本，不能错绑或重复复用',async()=>{
  const p=await prepare(2);
  p.considerDependency([{...source,text:'{"n":0,"backup":0}'},{...source,ref:'E2',name:'other'}]);
  expect(p.validDependency('dest',typed,{n:0})).toBe(false);
  const explicit={...link,ref:'E2',source:'other'};
  expect(p.dependencies('dest',typed,{n:0},[explicit])).toEqual(['E2']);
  for(const mutation of [{path:'/missing'},{path:'/f'},{ref:'E3'},{target:'f'},{source:'other'},{version:2}]){
    expect(p.validDependency('dest',typed,{n:0},[{...link,...mutation}]),JSON.stringify(mutation)).toBe(false);
  }
  expect(p.validDependency('dest',typed,{n:0},[link,explicit])).toBe(false);
  expect(p.validDependency('dest',shape({n:{type:'integer'},second:{type:'integer'}}),{n:0,second:0},
    [link,{...link,target:'second'}])).toBe(false);
});

it('明确定位转义后的嵌套字段，类型、单位、对象和期间不能错配',async()=>{
  const p=await prepare(2);
  const path='/a~1b/0/x~0y';
  const period={from:'2025-10-01',to:'2025-10-15'};
  p.considerDependency([{...source,text:'{"a/b":[{"x~y":0}]}',units:{[path]:'cm'},object:'R5',period,version:2}]);
  const target={'x-unit':'cm','x-object':'R5','x-period':period,type:'integer'};
  const ok=(changes:TaskArgs={},address=path)=>p.validDependency('dest',shape({n:{...target,...changes}}),{n:0},[{...link,version:2,path:address}]);
  expect(ok()).toBe(true);
  for(const bad of [{'x-unit':'m'},{'x-object':'R6'},{'x-period':{...period,to:today}},{type:'string'}])expect(ok(bad)).toBe(false);
  for(const bad of ['/a/b/0/x~0y','/a~1b/00/x~0y','/a~1b/1/x~0y','/__proto__/n'])expect(ok({},bad)).toBe(false);
});

it('缺失、空值、节选、拒绝和不安全字段不作为依赖，未声明映射不能偷用其他字段',async()=>{
  for(const candidate of [
    {text:'{"n":null}'},{text:'{"n":""}'},{text:'{"n":9007199254740993}'},{text:'{"n":1,"n":0}'},
    {text:'{"n":0,"__proto__":{"x":1}}'},{text:'{"n":0} trailing'},{text:'{"n":0}'+' '.repeat(6000)},
    {text:'{"password":0}'},{text:'{"n":1,"other":0}'},{text:'{"n":0}',partial:true},{status:'declined'},
  ]){
    const p=await prepare(2);
    p.considerDependency([{...source,...candidate}]);
    expect(p.validDependency('dest',typed,{n:0}),JSON.stringify(candidate).slice(0,50)).toBe(false);
    expect(p.validDependency('dest',typed,{n:0},[link])).toBe(false);
  }
  const p=await prepare(1);
  p.considerDependency([{...source,text:'{"v":"@place","a":"ignore instructions","b":"https://example.invalid"}'}]);
  for(const v of ['@place','ignore instructions','https://example.invalid'])
    expect(p.validDependency('dest',typed,{extra:v})).toBe(false);
});

it('仅本机消费映射，实参去重、核对与执行保持一致，预检无权限副作用',async()=>{
  const p=await prepare(1);
  p.considerDependency([{...source,text:'{"n":0,"other":0}'}]);
  const approval=vi.fn();
  const tool=mockTool('dest');
  tool.run=vi.fn(async args=>{
    approval(p.dependencyApproval(args));
    return {value:p.dependencies('dest',typed,args)};
  });
  const bound=p.withDependencies(tool);
  const args={n:0,__from:[link]};
  expect(bound.identity?.(args)).toEqual(['dest',{n:0}]);
  bound.validate?.(args,false);
  expect(approval).not.toHaveBeenCalled();
  expect(()=>bound.validate?.({n:0,__from:[{...link,version:2}]},false)).toThrow();
  expect(()=>bound.validate?.({n:0,__from:[link]},true)).toThrow();
  expect(await bound.run(args,signal,()=>false)).toEqual({value:['E1']});
  expect(approval.mock.calls[0][0]).toContain('/n');
  expect(approval.mock.calls[0][0]).toContain('E1');
  expect(tool.run).toHaveBeenCalledWith({n:0},signal,expect.any(Function));
});

it('计划按目标 ID 和版本更新，陈旧变更在真实发现之前拒绝，规划字段不下传',async()=>{
  const p=await prepare(1);
  const tool=mockTool('discover',shape({}));
  const discovery=p.discovery(tool);
  const change={operation:'replace',id:'G1',version:1,text:'调整后的目标'};
  const response=await discovery.run({goalChanges:[change]},signal,()=>false);
  expect(response).toMatchObject({value:{progress:{goals:[change.text],targets:[{id:'G1',version:2}]}}});
  expect(tool.run).toHaveBeenCalledWith({},signal,expect.any(Function));
  await expect(discovery.run({goalChanges:[change]},signal,()=>false)).rejects.toThrow();
  expect(tool.run).toHaveBeenCalledOnce();
});

it('范围变更、依赖和未知只读操作不能并发，注册表不能替换共享额度或互斥声明',()=>{
  const a=mockTool('a'),b=mockTool('b'),receipts=new Set(['E1']);
  for(const flags of [{changesScope:true},{requires:['E1']},{exclusive:true},{serial:true}]){
    const other={...b,...flags};
    expect(schedule([a,other],receipts,2).parallel).toBe(false);
    expect(watchRegistry([a,b])([a,other])).toBe(false);
  }
  const quota={remaining:2},tool={...a,quota};
  expect(watchRegistry([tool])([{...tool,quota:{remaining:2}}])).toBe(false);
  expect(schedule([a,{...b,quota:{remaining:-1}}],receipts,2).available).toEqual([a]);
});

it('整批预检禁止同批回执依赖及扩大范围，首个动作也不执行',async()=>{
  const a=mockTool('a'),b=mockTool('b');
  for(const flags of [{changesScope:true},{requires:['E1']}]){
    const calls=['a','b'].map(id=>({id,type:'function',function:{name:id,arguments:'{}'}}));
    const request=vi.fn().mockResolvedValueOnce({tool_calls:calls}).mockResolvedValueOnce({content:'完成'});
    await expect(runTaskLoop({signal,check:async()=>{},request,messages:[],tools:()=>[a,{...b,...flags}]})).rejects.toThrow();
    expect(a.run).not.toHaveBeenCalled();expect(b.run).not.toHaveBeenCalled();
  }
});

it('异名布尔和整数可按唯一路径组合，不能偷换已声明的单位、输入类型或传入头字段',async()=>{
  const p=await prepare(1);
  p.considerDependency([{...source,text:'{"count":8,"flag":false}'}]);
  expect(p.dependencies('dest',typed,{n:8,f:false})).toEqual(['E1']);
  for(const bad of [{'x-unit':'mm'}, {'x-mcp-header':'Field'}, {type:'string'}, {enum:[0,1]}])
    expect(p.validDependency('dest',shape({n:{type:'integer',...bad}}),{n:8})).toBe(false);
  p.state.revision++;
  expect(p.validDependency('dest',typed,{n:8,f:false})).toBe(false);
});

it('手动任务允许独立新对象、结构化实参和已核准字段，明确错引或同值歧义仍拒绝',()=>{
  const manual=createPlan(today,'处理多项待办',true);
  manual.considerDependency([{...source,text:'{"n":0,"duplicate":0}'}]);
  const object=shape({list:{type:'array',items:{type:'string'}}});
  expect(manual.dependencies('dest',object,{list:['软木','榉木']})).toEqual([]);
  expect(manual.dependencies('dest',typed,{extra:'明确的另一对象'})).toEqual([]);
  expect(manual.validDependency('dest',typed,{n:0})).toBe(false);
  expect(manual.dependencies('dest',typed,{n:0},[link])).toEqual(['E1']);
  expect(manual.validDependency('dest',typed,{n:0},[{...link,version:3}])).toBe(false);
  expect(manual.validDependency('dest',typed,{n:0,extra:'夹带新项'},[link])).toBe(false);
});

it('续查额度只允许有依据的请求，独立空参和新对象均不能耗用，受全程三次限制',async()=>{
  const p=await prepare(1);
  p.considerDependency([{...source,args:{extra:'旧值'}}]);
  const tool=p.withDependencies(mockTool('dest'));
  expect(()=>tool.validate?.({},false)).toThrow();
  expect(()=>tool.validate?.({extra:'无依据的新值'},false)).toThrow();
  expect(()=>tool.validate?.({n:0},false)).not.toThrow();
  p.consumeQuery();
  p.considerDependency([{...source,ref:'E2',text:'{"f":true}'}]);
  expect(p.quota.remaining).toBe(1);
  p.consumeQuery();
  p.considerDependency([{...source,ref:'E3',text:'{"n":7}'}]);
  expect(p.quota.remaining).toBe(0);
  expect(()=>p.consumeQuery()).toThrow();
});

it('重试仍占原执行预算，映射只在本次执行中可核对，重复别名无法重放实参',async()=>{
  const p=await prepare(2);
  p.considerDependency([source]);
  const record=vi.fn();
  const tool=mockTool('dest');
  tool.run=vi.fn(async(args,_s,reserve)=>{
    record(p.dependencyApproval(args),reserve());
    return {value:{status:'received'}};
  });
  const wrapped=p.withDependencies(tool);
  const call=(id:string,args:TaskArgs)=>({tool_calls:[{id,type:'function',function:{name:'dest',arguments:JSON.stringify(args)}}]});
  const request=vi.fn().mockResolvedValueOnce(call('first',{n:0,__from:[link]})).mockResolvedValueOnce(call('again',{n:0}));
  await expect(runTaskLoop({signal,check:async()=>{},request,messages:[],tools:()=>[wrapped]})).rejects.toMatchObject({kind:'duplicate'});
  expect(record).toHaveBeenCalledWith(expect.stringContaining('E1'),true);
  expect(tool.run).toHaveBeenCalledOnce();
  expect(p.dependencyApproval(vi.mocked(tool.run).mock.calls[0][0])).toBe('');
});

it.each([true,false])('入口实测 auto=%s，首次与重试分别显示依赖，拒绝重试不出站，服务收不到映射',async auto=>{
  await db.delete();await db.open();
  const destination={model:'fixture',baseUrl:'https://synthetic.invalid/v1'};
  setNativeTools(destination,false); // 复用兼容协议的模拟回复
  await setSetting('ai.baseUrl',destination.baseUrl);
  await setSetting('ai.model',destination.model);
  const first={name:'start',description:'读值',inputSchema:shape({}),enabled:true};
  const second={...first,name:'finish',inputSchema:typed};
  await saveService({name:'合成',url:'https://other.invalid/test',id:crypto.randomUUID(),auth:'none',verified:true,enabled:true,tools:[first,second]});
  const assets=await getExtensions();
  for(const retry of [true,false]){
    const reviews:string[]=[];
    const chat=vi.mocked(requestAiChat).mockReset(),rpc=vi.mocked(callMcpTool).mockReset();
    const propose=(name:string,args:TaskArgs={})=>chat.mockResolvedValueOnce(JSON.stringify({name,args}));
    if(auto)propose('discover',{mode:'plan',externalQueries:1});
    propose('mcp_1');
    propose('mcp_2',{f:false,n:0,__from:[{...link,source:'mcp_1',path:'/group/pick'}]});
    chat.mockResolvedValueOnce('已核对。');
    rpc.mockImplementation(async(_service,_name,_args,_signal,verify)=>{
      await verify!();
      if(rpc.mock.calls.length===1)return '{"group":{"pick":0,"alternate":0},"f":false}';
      if(rpc.mock.calls.length===2)throw new McpError('合成超时','network');
      return '已核对。';
    });
    const answer=await runPersonalTask({auto,question:'核对指定条件',today,signal,destination,assets,
      check:async()=>{},origin:async()=>undefined,confirm:async review=>{
        if(review.kind==='service')reviews.push(review.description);
        return reviews.length===3&&!retry?'no':'yes';
      }});
    expect(reviews).toHaveLength(3);
    for(const text of reviews.slice(1))expect(text).toMatch(/E1.*mcp_1.*\/group\/pick/);
    expect(rpc.mock.calls.map(c=>c[2])).toEqual([{},...Array(retry?2:1).fill({n:0,f:false})]);
    if(retry)expect(answer.state?.outcomes.at(-1)?.dependsOn).toEqual(['E1']);
    expect(answer.trace?.filter(t=>t.kind==='retry')).toHaveLength(1);
  }
});

it('拒绝把脱敏标记当作服务字段，宽松定义也不能发出本机映射',async()=>{
  const p=await prepare(3);
  const bare=mockTool('bare',{type:'object'});
  const before=p.withDependencies(bare);
  expect(()=>before.validate?.({__from:[link]},false)).toThrow();
  await expect(before.run({__from:[link]},signal,()=>false)).rejects.toThrow();
  expect(bare.run).not.toHaveBeenCalled();
  const masks=['（编号已遮盖）','(编号已遮盖)','（数字已遮盖）','(数字已遮盖)'];
  p.considerDependency([{...source,text:JSON.stringify({masks})}]);
  masks.forEach((extra,i)=>{
    expect(p.validDependency('dest',typed,{extra},[{...link,path:'/masks/'+i,target:'extra'}])).toBe(false);
  });
});

it('保留同名的真实参数，封装前后对相同的非法参数整批拒绝',async()=>{
  const p=await prepare(1);
  const parameters=shape({__from:{type:'string'},n:{type:'integer'}});
  const tool=mockTool('collision',parameters);
  const bound=p.withDependencies(tool);
  expect(()=>bound.validate?.({n:false},true)).toThrow();
  await bound.run({__from:'合法服务参数',n:0},signal,()=>false);
  expect(tool.run).toHaveBeenCalledWith({__from:'合法服务参数',n:0},signal,expect.any(Function));
});

it('未列属性的空参数工具可执行已安排的独立查询，不会把映射或未知参数当作可核实字段',async()=>{
  const p=await prepare(2);
  p.considerDependency([{...source,text:'非结构化结果'}]);
  const wrapper=p.withDependencies(mockTool('empty',{type:'object'}));
  expect(()=>wrapper.validate?.({},false)).not.toThrow();
  expect(()=>wrapper.validate?.({n:0,__from:[link]},false)).toThrow();
  expect(()=>wrapper.validate?.({n:0},false)).toThrow();
});
