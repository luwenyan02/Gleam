import {setNativeTools} from '../src/core/aiChatOptions';
import 'fake-indexeddb/auto';
import {beforeEach,expect,it,vi} from 'vitest';
import {db} from '../src/core/db';
import {assertAgentTurn,canReviewText,newTurn,waitingForInput,isolated} from '../src/core/agentTurn';
import type {LifeDraft} from '../src/core/types';
import {readableResult} from '../src/core/taskPresentation';
import {contextTools,type PriorTurn} from '../src/core/repo/agentContext';
import {bindObject,objectIndex,selectObject} from '../src/core/repo/agentObjects';
import {newState} from '../src/core/repo/agentState';
import {getLifeDraft,putLifeDraft} from '../src/core/repo/lifeDraftRepo';
import {getExtensions} from '../src/core/repo/extensionRepo';
import {setSetting} from '../src/core/repo/settingsRepo';
import {requestAiChat} from '../src/core/repo/aiRepo';
import {runPersonalTask,type TaskAnswer,type ReviewRequest} from '../src/core/repo/taskAgent';
import {startChatReply} from '../src/features/life/lifeChatSession';

vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn(),requestToolTurn:vi.fn(),AiConfigError:class extends Error{}}));
const request=vi.mocked(requestAiChat);
const destination={baseUrl:'https://example.invalid/v1',model:'offline'};
const settings={today:'2026-01-03',auto:true,confirm:vi.fn(async(_r:ReviewRequest)=>'yes' as const),origin:async()=>false as const};
const signal=new AbortController().signal;
const call=(args:object={})=>request.mockResolvedValueOnce(JSON.stringify({name:'recall_previous',args}));
const answer=(reply='',patch:Partial<TaskAnswer>={}):TaskAnswer=>({reply,steps:['已查'],sources:[],records:[],...patch});
const grant=vi.fn(async(_r:ReviewRequest)=>true);
const run=(history:PriorTurn[],result=answer())=>{
  const context=contextTools(history,undefined,'v1',grant,'m',result);
  const tool=context.tools.find(t=>t.schema.function.name==='recall_previous');
  return {context,result,recall:(args:object={})=>tool!.run({...args},signal,()=>false)};
};
function receipt(data:unknown,reply:string,patch:Partial<TaskAnswer>={}){
  const content=JSON.stringify(data);
  const result=answer(reply,{sources:[{label:'源甲',text:readableResult(content)}],
    bindings:[{serviceId:'srv',toolName:'f'}],objectSnapshot:'v1',...patch});
  const index=objectIndex(result,[{source:'源甲',content}],'v1');
  index.add('E1','tool_a',{},content);
  index.display(reply);
  return {result,index};
}
beforeEach(async()=>{
  setNativeTools(destination,false); // 复用兼容协议的模拟回复
  vi.clearAllMocks();
  request.mockReset();
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl);await setSetting('ai.model',destination.model);
});

it('跨轮按来源分别核准，一次引用不关闭其它来源或默许附带的原文',async()=>{
  const verify=vi.fn(async()=>{});
  const history=[
    {question:'公开条件',answer:answer('风向标',{bindings:[{serviceId:'a',toolName:'f'}]})},
    {question:'独立记录',answer:answer('手工作品',{records:[{verify,label:'甲',local:'密件甲',payload:{text:'密件乙'}}]})}
  ];
  call(); call({turn:1}); request.mockResolvedValueOnce('已核对');
  const result=await runPersonalTask({...settings,destination,history,signal,assets:await getExtensions(),question:'合并比较',check:async()=>{}});
  const sent=request.mock.calls.map(([r])=>JSON.stringify(r.messages));
  expect(sent[0]).not.toMatch(/风向标|手工作品|密件/);
  expect(sent[1]).toContain('手工作品');
  expect(sent[1]).not.toMatch(/风向标|密件/);
  expect(sent[2]).toContain('风向标');
  expect(sent[2]).not.toMatch(/密件/);
  expect(settings.confirm.mock.calls.map(([r])=>r.kind)).toEqual(['history','history']);
  expect(settings.confirm.mock.calls[1][0].content).not.toContain('手工作品');
  expect(result.references?.map(x=>x.question)).toEqual(['独立记录','公开条件']);
  expect(result.cited).toHaveLength(1);
});
it('早轮单组只能取得本组选中的投影，拒绝后其它组和文字仍不得外发',async()=>{
  const records=['朱雀','白虎'].map(text=>({verify:vi.fn(async()=>{}),label:text,local:text,payload:{text}}));
  const prior={question:'旧提问',answer:answer('朱雀和白虎',{records})};
  const {recall,context,result}=run([prior,{question:'新提问',answer:answer('青龙')}]);
  await recall({turn:1,source:2});
  expect(grant.mock.calls[0][0].content).toContain('白虎');
  expect(grant.mock.calls[0][0].content).not.toMatch(/朱雀|青龙/);
  expect(context.canRecall).toBe(true);
  grant.mockResolvedValueOnce(false);
  expect(await recall({turn:1,source:1})).toHaveProperty('stop');
  expect(result.cited).toEqual([records[1]]);
  expect(context.canRecall).toBe(false);
});
it('只投影完整获准且仍可见的历史数值或布尔事实，拒绝后不产生可用证据',async()=>{
  const {result}=receipt({value:'48.30 米',left:0,included:false,token:'隐藏字段',detail:'其他私文'},'只有简答');
  const history=[{question:'前轮',answer:result}];
  const first=run(history);
  expect(first.context.historyFacts).toEqual([]);
  expect(JSON.stringify(first.context.tools)).not.toMatch(/48\.30|隐藏字段/);
  grant.mockResolvedValueOnce(false);
  await first.recall();
  expect(first.context.historyFacts).toEqual([]);
  const next=run(history);
  const response=await next.recall();
  const payload=grant.mock.calls.at(-1)![0].content;
  expect(payload).toContain('48.30 米');
  expect(payload).not.toMatch(/其他私文|隐藏字段/);
  expect(JSON.stringify(response)).toContain('H1');
  expect(next.context.historyFacts[0].source).toContain('历史');
  expect(JSON.parse(String(next.context.historyFacts[0].content))).toEqual({value:'48.30 米',left:0,included:false});
  expect(next.result.records).toEqual([]);
  expect(next.result.sources).toEqual([]);
});
it('失效、未核准、被遮盖的卡片或本机附录不转为历史证据',async()=>{
  const {result}=receipt({measure:142},'简答');
  result.sources[0].text='已变更';
  const prior=run([{question:'前轮',answer:result}]);
  await prior.recall();
  expect(prior.context.historyFacts).toEqual([]);
  const localAppendix='原件私文';
  const local=answer('安全文字'+localAppendix,{localAppendix,sources:[{label:'源',text:'原始卡片'}]});
  const second=run([{question:'前轮',answer:local}]);
  await second.recall();
  expect(JSON.stringify(grant.mock.calls)).not.toMatch(/原件私文|原始卡片|142/);
  expect(second.result.references?.[0].reply).toBe('安全文字');
  expect(run([{question:'上次',answer:{...local,usedOrigin:true}}]).context.tools).toEqual([]);
});
it('审批中原件失效或终止不得登记引用和上轮权限',async()=>{
  let removed=false;
  const verify=vi.fn(async()=>{if(removed)throw Error('变化');});
  const prior={question:'记录',answer:answer('本机',{records:[{verify,label:'单项',local:'摘录',payload:{}}]})};
  const {recall,result}=run([prior]);
  grant.mockImplementationOnce(async()=>{removed=true;return true;});
  await expect(recall()).rejects.toThrow('变化');
  expect(result.cited).toBeUndefined();
  expect(result.references).toBeUndefined();
});
it('多数组分别绑定，字符串与对象使用展示时的组号、行号，重新排序维持身份',async()=>{
  const {result,index}=receipt({a:['红杉','云松'],b:[{code:'羽一',name:'西峰'},{code:'羽二',name:'东峰'}]},
    '山岭\n1. 东峰 羽二\n2. 西峰 羽一\n树林\n1. 云松\n2. 红杉');
  const groups=result.objectLists!;
  expect(groups).toHaveLength(2);
  expect(groups[0].items[0]).toMatchObject({sourceRef:'tool_a',fields:{code:'羽二',name:'东峰'},displayIndex:1});
  expect(groups[1].items.map(o=>o.label)).toEqual(['云松','红杉']);
  expect(selectObject(groups,1)).toBeUndefined();
  const before=selectObject(groups,2,2)!;
  expect(before.row.label).toBe('红杉');
  index.refresh('树林\n1. 红杉\n2. 云松\n山岭\n1. 西峰 羽一\n2. 东峰 羽二');
  const after=selectObject(result.objectLists!,1,1)!;
  expect(after.row.objectRef).toBe(before.row.objectRef);
  expect(after.selected.listRef).toBe(before.selected.listRef);
  expect(after.selected.revision).toBe(before.selected.revision+1);
  const {recall,context}=run([{question:'清单',answer:result}]);
  await recall({item:1,list:1});
  expect(context.selectedObject?.row.label).toBe('红杉');
  expect(JSON.stringify(grant.mock.calls)).not.toContain('tool_a');
});
it('卡片直接显示的多组清单保留原次序，含重复标签或混合行时禁止猜测',()=>{
  const card=receipt({a:['银杉','南柳'],b:['丹枫','桦木']},'已展示结果',{showResults:true});
  expect(card.result.objectLists?.map(g=>g.items.map(r=>r.label))).toEqual([['银杉','南柳'],['丹枫','桦木']]);
  for(const {result} of [
    receipt(['同名','同名'],'1. 同名\n2. 同名'),
    receipt({a:['一甲','一乙'],b:['二甲','二乙']},'1. 一甲 二甲\n2. 一乙 二乙'),
    receipt([{k:'旧屋',coord:'天西'},{k:'新楼',coord:'地南'}],'1. 旧屋 地南\n2. 新楼 天西')
  ])expect(result.objectLists).toEqual([]);
});
it('多行共享的值不能独立充当下游对象，唯一字段与已选项必须一致',async()=>{
  const {result}=receipt([{x:'白石',tag:'同组'},{x:'朱木',tag:'同组'}],'1. 朱木 同组\n2. 白石 同组');
  const {recall,context}=run([{question:'清单',answer:result}]);
  await recall();
  const tool={label:'x',schema:{type:'function',function:{name:'f',description:'',parameters:{
    type:'object',properties:{x:{type:'string'},tag:{type:'string'}}}}},run:async()=>({value:{}})};
  const plain=bindObject(tool,context.selectedObject,context.candidates);
  expect(()=>plain.validate!({tag:'同组'},false)).toThrow();
  expect(()=>plain.validate!({x:'朱木',tag:'同组'},false)).not.toThrow();
  const fixed=bindObject(tool,selectObject(result.objectLists!,2),context.candidates);
  expect(()=>fixed.validate!({x:'朱木',tag:'同组'},false)).toThrow();
  expect(()=>fixed.validate!({x:'白石',tag:'同组'},false)).not.toThrow();
});

const session=(key:string):LifeDraft=>({key,title:'',body:'',aiExcluded:false,occurredAt:1,photos:[],existingPhotoRefs:[],messages:[]});
const ask=async(draft:LifeDraft,content:string)=>{
  draft.messages.push({role:'user',content,unanswered:true});
  const reply=startChatReply(draft,draft.messages.length-1,false,{expectedDestination:destination,agent:settings});
  await reply.done;
  return reply;
};
it('刷新后需重新确认仍可见的文字，未恢复对象、回执、位置或试算权限',async()=>{
  const draft=session('chat:fixture');
  request.mockResolvedValueOnce(JSON.stringify({name:'discover',args:{mode:'show',kind:'tool'}}));
  const first=await ask(draft,'合成标识 GX29');
  expect(first.error).toBeUndefined();
  const restored=(await getLifeDraft(draft.key))!;
  expect(canReviewText(restored.messages[0].agent)).toBe(true);
  expect(canReviewText(restored.messages[1].agent)).toBe(true);
  request.mockClear();call();request.mockResolvedValueOnce('已核实旧文字。');
  const second=await ask(restored,'沿用');
  expect(second.error).toBeUndefined();
  const sent=request.mock.calls.map(([r])=>JSON.stringify(r.messages));
  expect(sent[0]).not.toMatch(/GX29|代号":"(?:trial|inspect_previous)"/);
  expect(sent[1]).toContain('GX29');
  const approval=settings.confirm.mock.calls.at(-1)![0];
  expect(approval.kind).toBe('history');
  expect(JSON.parse(approval.content)).toMatchObject({historical:true,live:false,lists:[]});
});
it('新标记保守校验，旧数据仍可往返，无标记或带隐私标记的旧问题均不得回读',async()=>{
  const basic={v:1 as const,id:'old',state:'task' as const};
  expect(()=>assertAgentTurn({...basic,historicalText:true})).toThrow();
  for(const allow of [true,false]){
    const turn=newTurn('clarify',undefined,allow,true);
    expect(Object.keys(turn).sort()).toEqual(['id','state','v']);
    expect(turn.state).toBe('pending');
    expect(waitingForInput(turn)).toBe(true);
    expect(isolated({role:'assistant',content:'受限',agent:turn})).toBe(true);
    expect(canReviewText(turn)).toBe(allow);
    expect(()=>assertAgentTurn(turn)).not.toThrow();
  }
  for(const extra of [{historicalText:1},{historicalText:false},{scope:'local',historicalText:true},{grant:true}])
    expect(()=>assertAgentTurn({...basic,...extra})).toThrow();
  for(const flags of [{},{memoryContext:true},{ledgerAnalysis:true}]){
    const draft=session('chat:old');
    const agent=Object.keys(flags).length?newTurn('task',undefined,true):basic;
    draft.messages=[{role:'user',content:'不可引用问题',agent},{role:'assistant',content:'不可引用答复',agent,...flags}];
    await putLifeDraft(draft);
    const restored=(await getLifeDraft(draft.key))!;
    expect(restored.messages).toEqual(draft.messages);
    request.mockResolvedValueOnce('收到。');
    await ask(restored,'新话题');
    expect(JSON.stringify(request.mock.calls.at(-1))).not.toMatch(/不可引用|代号":"recall_previous"/);
  }
});
it('实际失败只保留可确认的用户问题，用户停止或未发送的消息不成为任务',async()=>{
  const draft=session('chat:failed');
  request.mockRejectedValueOnce(new Error('合成失败'));
  const first=await ask(draft,'问题 ZL2');
  expect(first.error).toBeDefined();
  expect(draft.messages[0].agent).toMatchObject({state:'pending'});
  expect(canReviewText(draft.messages[0].agent)).toBe(true);
  const restored=(await getLifeDraft(draft.key))!;
  request.mockClear();call();request.mockResolvedValueOnce('收到。');
  const second=await ask(restored,'改为首项');
  expect(second.error).toBeUndefined();
  expect(JSON.stringify(request.mock.calls[0])).not.toContain('ZL2');
  expect(JSON.stringify(request.mock.calls[1])).toContain('ZL2');
  const details=JSON.parse(settings.confirm.mock.calls.at(-1)![0].content);
  expect(details).toMatchObject({unanswered:true,references:[{question:'问题 ZL2',reply:''}]});
  const stopped=session('chat:stopped');
  request.mockRejectedValueOnce(new DOMException('已停止','AbortError'));
  await ask(stopped,'停止 Z99');
  expect(canReviewText(stopped.messages[0].agent)).toBe(false);
  request.mockResolvedValueOnce('收到。');
  await ask(stopped,'新话题');
  expect(JSON.stringify(request.mock.calls.at(-1))).not.toContain('Z99');
});
it('有效澄清状态不被已查步骤覆盖',async()=>{
  const draft=session('chat:waiting');
  request.mockResolvedValueOnce(JSON.stringify({name:'discover',args:{mode:'show',kind:'tool'}}));
  await ask(draft,'条件');
  call();request.mockResolvedValueOnce(JSON.stringify({clarify:'请补充缺项'}));
  const reply=await ask(draft,'待定');
  expect(reply.error).toBeUndefined();
  const last=draft.messages.at(-1)!;
  expect(last.content).toBe('请补充缺项');
  expect(waitingForInput(last.agent)).toBe(true);
  expect(isolated(last)).toBe(true);
  const persisted=(await getLifeDraft(draft.key))!.messages.at(-1)!;
  expect(waitingForInput(persisted.agent)).toBe(true);
  expect(isolated(persisted)).toBe(true);
  const {context}=run([{question:'待补',answer:answer('请补充缺项',{state:{...newState(),phase:'waiting'}})}]);
  expect(context.pending).toBe(true);
});
it('历史投影保留计算约束及嵌套路径，错单位、期间、对象和失效不得变成无约束数值',async()=>{
  const {proveCalculation}=await import('../src/core/repo/agentFacts');
  const period={from:'2026-01-01',to:'2026-01-03'};
  const local={label:'甲',local:'甲',verify:async()=>{},period,subjects:['甲'],payload:{items:[{name:'甲',days:2}]}};
  const values=[{source:local.label,content:local.payload}];
  const calc={op:'compare',actual:'{{E1.1}}',bound:{ref:'H1',path:['point','value']}};
  const point={value:4,unit:'天',subject:'甲',period,merge:false};
  for(const patch of [{},{unit:'次'},{subject:'乙'},{period:{...period,to:'2026-01-04'}},{expired:true},{partial:true}]){
    const {result}=receipt({point:{...point,...patch}},'无附带数字');
    const {context,recall}=run([{question:'旧条件',answer:result}]);
    await recall();
    const text=proveCalculation(calc,values,[local],context.historyFacts);
    if(Object.keys(patch).length)expect(text).toBeUndefined();
    else expect(text).toContain('不足 2 天');
  }
});
it('历史审批期间卡片失效或显式停止，不保留历史事实',async()=>{
  const {result}=receipt({value:'28.17元'},'已核对');
  const prior=run([{question:'旧条件',answer:result}]);
  grant.mockImplementationOnce(async()=>{result.sources[0].text='已撤销';return true;});
  await expect(prior.recall()).rejects.toMatchObject({kind:'stale'});
  expect(prior.context.historyFacts).toEqual([]);
  const abort=new AbortController();
  const next=run([{question:'旧条件',answer:answer('已核对')}]);
  grant.mockImplementationOnce(async()=>{abort.abort();return true;});
  await expect(next.context.tools[0].run({},abort.signal,()=>false)).rejects.toMatchObject({name:'AbortError'});
  expect(next.result.references).toBeUndefined();
});
it('未选定清单且可见属性全部重复时不允许直接调用，也不允许通过嵌套参数偷换已选择的对象',async()=>{
  const tool={label:'x',schema:{type:'function',function:{name:'x',description:'',parameters:{type:'object',properties:{params:{type:'object'}}}}},run:async()=>({value:{}})};
  const shared=receipt(['同色','同色'],'1. 同色\n2. 同色');
  const ambiguous=run([{question:'清单',answer:shared.result}]);
  await ambiguous.recall();
  const unbound=bindObject(tool,undefined,ambiguous.context.candidates);
  expect(()=>unbound.validate?.({params:{key:'同色'}},false)).toThrow();
  const {result}=receipt(['金桔','红樱'],'1. 红樱\n2. 金桔');
  const selected=run([{question:'清单',answer:result}]);
  await selected.recall({item:1});
  const bound=bindObject(tool,selected.context.selectedObject,selected.context.candidates);
  expect(()=>bound.validate?.({params:{key:'金桔'}},false)).toThrow();
  expect(()=>bound.validate?.({params:{key:'红樱'}},false)).not.toThrow();
});
it('只选择一组的行时，核准内容与模型可见投影一致，排除另一组的原话、候选和私文',async()=>{
  const {result}=receipt({alpha:['高舟','雪岩'],beta:['木塔','沙湾']},'甲\n1. 高舟\n2. 雪岩\n乙\n1. 木塔\n2. 沙湾');
  const prior=run([{question:'核对高舟等资料',answer:result}]);
  const response=await prior.recall({list:2,item:1});
  const content=grant.mock.calls[0][0].content;
  expect(content).not.toMatch(/高舟|雪岩/);
  expect(JSON.parse(content).selectedItem).toMatchObject({position:1,name:'木塔',group:2});
  expect('value' in response&&JSON.stringify(response.value)).toBe(content);
});
it('不接受显示顺序或版本已发生变化的绑定，即便旧序号仍在范围内',async()=>{
  const {result}=receipt(['卡甲','卡乙'],'1. 卡乙\n2. 卡甲');
  const group=result.objectLists![0];
  expect(selectObject([{...group,items:[...group.items].reverse()}],1)).toBeUndefined();
  const prior=run([{question:'核对',answer:result}]);
  grant.mockImplementationOnce(async()=>{group.revision++;return true;});
  await expect(prior.recall({item:1})).rejects.toMatchObject({kind:'stale'});
  expect(prior.result.referencedList).toBeUndefined();
});
