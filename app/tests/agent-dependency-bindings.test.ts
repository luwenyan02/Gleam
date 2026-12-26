import 'fake-indexeddb/auto';
import {expect,it,vi} from 'vitest';
import {setNativeTools} from '../src/core/aiChatOptions';
import {db} from '../src/core/db';
import {callMcpTool,McpError} from '../src/core/mcpClient';
import {requestToolTurn} from '../src/core/repo/aiRepo';
import {getExtensions,saveService} from '../src/core/repo/extensionRepo';
import {setSetting} from '../src/core/repo/settingsRepo';
import {runPersonalTask,type ReviewRequest} from '../src/core/repo/taskAgent';
import {createPlan} from '../src/core/repo/agentPlan';
import {type DependencyReceipt} from '../src/core/repo/agentDependencies';
import {fieldReferences} from '../src/core/repo/agentFields';
import {assertMcpArgs} from '../src/core/mcpSchema';
import {runTaskLoop,type TaskTool,type TaskArgs} from '../src/core/taskLoop';

vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn(),requestToolTurn:vi.fn(),AiConfigError:class extends Error{}}));
vi.mock('../src/core/mcpClient',async original=>({...await original<object>(),callMcpTool:vi.fn()}));

const today='2027-06-29',signal=new AbortController().signal;
const tool=(props:TaskArgs,name='finish'):TaskTool=>({
  label:name,schema:{type:'function',function:{name,description:name,parameters:{
    type:'object',properties:props,required:Object.keys(props),additionalProperties:false,
  }}},run:vi.fn(async()=>({value:{}})),
});
const shape={n:{type:'integer',minimum:0,maximum:20}};
const receipt=(fields:Partial<DependencyReceipt>={}):DependencyReceipt=>({
  name:'source',ref:'E1',args:{},text:'{"result":{"value":0}}',...fields,
});
const refs=(t:TaskTool,key='n'):string[]=>(t.schema.function.parameters as any).properties.__from?.properties?.[key]?.enum??[];
const prepare=(r:DependencyReceipt,props:TaskArgs=shape)=>{
  const p=createPlan(today,'请用核对过的字段查询');
  p.considerDependency([r]);
  const original=tool(props);
  const bound=p.withDependencies(original);
  return {p,original,bound,id:refs(bound)[0]};
};

it('嵌套字段和值只选代号，原约束和实参检查在本机完成，审批与真实调用不含代号',async()=>{
  const p=createPlan(today,'选一个输入');
  p.considerDependency([receipt({text:'{"sheet":[{"flag":false,"qty":0}]}',version:5})]);
  const base=tool({z:{type:'boolean'},a:shape.n});
  const approval=vi.fn();
  base.run=vi.fn(async args=>{
    p.assertDependencies(args);
    approval(p.dependencyApproval(args));
    return {value:p.dependencies('finish',base.schema.function.parameters,args)};
  });
  const wrapped=p.withDependencies(base);
  const z=refs(wrapped,'z')[0],a=refs(wrapped,'a')[0];
  expect(z).toMatch(/^@src/);
  expect(a).not.toBe(z);
  const args={__from:{z,a}};
  assertMcpArgs(wrapped.schema.function.parameters,args);
  expect(wrapped.identity!(args)).toEqual(['finish',{a:0,z:false}]);
  wrapped.validate!(args,false);
  expect(()=>wrapped.validate!(args,true)).toThrow();
  expect(approval).not.toHaveBeenCalled();
  expect(await wrapped.run(args,signal,()=>false)).toEqual({value:['E1']});
  expect(base.run).toHaveBeenCalledWith({z:false,a:0},signal,expect.any(Function));
  const label=approval.mock.calls[0][0];
  expect(label).toMatch(/a ← E1.*v5.*\/sheet\/0\/qty/);
  expect(label).not.toContain('@src');
  const mask=fieldReferences();
  expect(mask.unresolved({v:a})).toBe(true);
  expect(mask.forDisplay('已使用 '+z)).not.toContain(z);
});

it('同值来源需区分路径。不得改写、重复复用、切换来源或把未解析的标记当普通入参',async()=>{
  const {p,bound,original}=prepare(receipt({text:'{"rows":[{"x":0},{"x":0}]}'}));
  const ids=refs(bound);
  expect(new Set(ids).size).toBe(2);
  expect(()=>bound.validate!({n:0},false)).toThrow();
  for(const args of [{n:0,__from:{n:ids[0]}},{__from:{n:'@src00000000.1'}},{__from:{other:ids[1]}},{__from:{}}])
    await expect(bound.run(args,signal,()=>false)).rejects.toThrow();
  const both=p.withDependencies(tool({...shape,m:shape.n}));
  expect(()=>both.validate!({__from:{n:ids[0],m:ids[0]}},false)).toThrow();
  expect(()=>both.validate!({__from:{n:ids[0],m:ids[1]}},false)).toThrow();
  expect(original.run).not.toHaveBeenCalled();
  const manual=createPlan(today,'下一轮',true).withDependencies(tool({label:{type:'string'}}));
  await expect(manual.run({label:ids[0]},signal,()=>false)).rejects.toThrow();
});

it('绑定与执行之间修改来源、版本或任务修订号时不能执行，授权检查也会拒绝',async()=>{
  for(const key of ['version','text','status','revision']){
    const r=receipt({version:7});
    const {bound,id,p,original}=prepare(r);
    const args={__from:{n:id}};
    bound.validate!(args,false);
    if(key==='revision')p.state.revision++;
    if(key==='version')r.version=8;
    if(key==='text')r.text='{"result":{"value":1}}';
    if(key==='status')r.status='declined';
    expect(refs(p.withDependencies(original))).toEqual([]);
    await expect(bound.run(args,signal,()=>false)).rejects.toThrow();
    expect(original.run).not.toHaveBeenCalled();
  }
  const r=receipt();
  const {bound,original,p,id}=prepare(r);
  original.run=vi.fn(async args=>{
    r.partial=true;
    p.assertDependencies(args);
    return {value:'未授权'};
  });
  await expect(bound.run({__from:{n:id}},signal,()=>false)).rejects.toMatchObject({kind:'stale'});
});

it('动态更换服务、字段、版本和对象，选项与输入顺序无关，完整值不得扩散到模型工具定义',async()=>{
  for(let i=0;i<12;i++){
    const salt=crypto.randomUUID().slice(0,8),name='srv'+salt,key='val'+salt,v='测试内容'+salt;
    const p=createPlan(today,'核对资料'+i);
    const make=(version:number)=>receipt({name,version,text:JSON.stringify({nested:{[key]:v}})});
    p.considerDependency([make(i+1)]);
    const original=tool({[key]:{type:'string'}},'dest'+salt);
    const t=p.withDependencies(original),id=refs(t,key)[0];
    expect(id).toBeTruthy();
    expect(refs(p.withDependencies(original),key)).toEqual([id]);
    expect(JSON.stringify(t.schema)).not.toContain(v);
    const next=createPlan(today,'核对资料'+i);
    next.considerDependency([make(i+2)]);
    expect(()=>next.withDependencies(original).validate!({__from:{[key]:id}},false)).toThrow();
    await t.run({__from:{[key]:id}},signal,()=>false);
    expect(original.run).toHaveBeenCalledWith({[key]:v},signal,expect.any(Function));
  }
});

it('过期、截断、已撤回、不完整和保密字段不得生成代号。目标必须符合类型、范围、单位、对象与期间',()=>{
  const period={from:'2027-02-04',to:'2027-02-10'};
  const target={type:'integer','x-unit':'cm','x-object':'group','x-period':period};
  const data=receipt({text:JSON.stringify({stats:{unit:'cm',subject:'group',period,value:4}})});
  expect(refs(prepare(data,{n:target}).bound)).toHaveLength(1);
  for(const patch of [{type:'string'},{minimum:10},{'x-unit':'m'},{'x-object':'other'},
    {'x-period':{from:today,to:today}},{'x-mcp-header':'x-demo'}]){
    expect(refs(prepare(data,{n:{...target,...patch}}).bound)).toEqual([]);
  }
  for(const patch of [{text:'{"expired":true,"n":2}'},{text:'{"a":{"omitted":2,"k":0}}'},
    {text:'{"partial":true,"qty":0}'},{text:'{"password":2}'},{text:'{"n":null}'},{text:'{"n":1,"n":2}'},
    {text:'{"n":2}',partial:true},{status:'declined'}])
    expect(refs(prepare(receipt(patch)).bound)).toEqual([]);
  expect(refs(prepare(receipt(),{...shape,__from:{type:'string'}}).bound)).toEqual([]);
});

it('代号与真实参数使用同一去重键，两次选择不会触发重复调用',async()=>{
  const {id,bound,original}=prepare(receipt({text:'{"n":0}'}));
  expect(id).toBeDefined();
  const call=(id:string,args:TaskArgs)=>({tool_calls:[{id,type:'function',function:{
    name:'finish',arguments:JSON.stringify(args),
  }}]});
  const request=vi.fn().mockResolvedValueOnce(call('a',{__from:{n:id}})).mockResolvedValueOnce(call('b',{n:0}));
  await expect(runTaskLoop({signal,check:async()=>{},request,messages:[],tools:()=>[bound]})).rejects.toMatchObject({kind:'duplicate'});
  expect(original.run).toHaveBeenCalledOnce();
});

it.each(['首次拒绝','重试拒绝','核准重试'])('原生调用用实际目录选择来源，跨服务仅按本次明确授权传递参数 · %s',async decision=>{
  await db.delete();await db.open();
  const destination={baseUrl:'https://offline.invalid/v1',model:'stub'};
  setNativeTools(destination,true);
  await setSetting('ai.model',destination.model);
  await setSetting('ai.baseUrl',destination.baseUrl);
  const salt=crypto.randomUUID().slice(0,8),src='source'+salt,key='field'+salt,dest='dest'+salt;
  const names=[src,dest];
  for(const name of Math.random()<.5?names:names.reverse()){
    const inputSchema=tool(name===src?{}:{[key]:shape.n}).schema.function.parameters;
    const item={name,description:name,enabled:true,readOnlyHint:true as const,inputSchema:inputSchema as Record<string,unknown>};
    await saveService({id:crypto.randomUUID(),name,url:'https://'+name+'.invalid',auth:'none',verified:true,enabled:true,tools:[item]});
  }
  const model=vi.mocked(requestToolTurn).mockReset(),rpc=vi.mocked(callMcpTool).mockReset();
  let source='';
  model.mockImplementation(async(_d,input)=>{
    const step=model.mock.calls.length-1;
    if(!step)return {tool_calls:[{id:'open',type:'function',function:{name:'discover',arguments:JSON.stringify({mode:'plan',externalQueries:1})}}]};
    if(step>2)return {content:'已核对。'};
    const tools=input.tools as Array<{function:{name:string;description:string;parameters:unknown}}>;
    const action=tools.find(t=>t.function.description.includes(step===1?src:dest))!;
    const {name,parameters}=action.function;
    let args:TaskArgs={};
    if(step===1)source=name;
    if(step===2){
      const offered=(parameters as any).properties.__from;
      const alias=offered.properties[key].enum.find((id:string)=>offered.description.includes(id+' ← E1 /row/'+key));
      args={__from:{[key]:alias}};
    }
    return {tool_calls:[{id:String(step),type:'function',function:{name,arguments:JSON.stringify(args)}}]};
  });
  rpc.mockImplementation(async(_service,name,_args,_active,verify)=>{
    await verify!();
    if(name===src)return JSON.stringify({row:{other:0,[key]:0}});
    if(rpc.mock.calls.length===2)throw new McpError('离线故障','network');
    return '完成';
  });
  const reviews:ReviewRequest[]=[];
  const answer=await runPersonalTask({auto:true,question:'验证'+salt,today,signal,destination,assets:await getExtensions(),
    check:async()=>{},origin:async()=>false,confirm:async review=>{
      if(review.kind==='service'){
        reviews.push(review);
        if(reviews.length===2&&decision==='首次拒绝'||reviews.length===3&&decision==='重试拒绝')return 'no';
      }
      return 'yes';
    }});
  expect(reviews).toHaveLength(decision==='首次拒绝'?2:3);
  for(const review of reviews.slice(1)){
    expect(review.description).toContain(key+' ← E1 · '+source+' v1 结果/row/'+key);
    expect(review.target).toContain(dest);
    expect(JSON.parse(review.content)).toEqual({[key]:0});
    expect(JSON.stringify(review)).not.toContain('@src');
  }
  const sent=decision==='首次拒绝'?0:decision==='重试拒绝'?1:2;
  expect(rpc.mock.calls.map(([,name,args])=>[name,args])).toEqual([[src,{}],...Array(sent).fill([dest,{[key]:0}])]);
  if(sent===2)expect(answer.state?.outcomes.at(-1)?.dependsOn).toEqual(['E1']);
});
