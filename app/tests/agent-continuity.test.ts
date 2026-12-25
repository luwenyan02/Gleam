import {setNativeTools} from '../src/core/aiChatOptions';
import 'fake-indexeddb/auto';
import {it,expect,vi,beforeEach} from 'vitest';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {saveService,getExtensions} from '../src/core/repo/extensionRepo';
import {runPersonalTask,type AgentOptions,type ReviewRequest} from '../src/core/repo/taskAgent';
import {callMcpTool} from '../src/core/mcpClient';
import {requestAiChat} from '../src/core/repo/aiRepo';
import {briefResults} from '../src/core/repo/taskSummary';
import {completeState,newState,reviseGoals,observeState} from '../src/core/repo/agentState';

vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn(),requestToolTurn:vi.fn(),AiConfigError:class extends Error{}}));
vi.mock('../src/core/mcpClient',async orig=>({...await orig<object>(),callMcpTool:vi.fn()}));
const destination={model:'offline',baseUrl:'https://example.invalid/v1'};
const send=vi.mocked(requestAiChat),provider=vi.mocked(callMcpTool);
const signal=new AbortController().signal;
const propose=(name:string,args:object={})=>send.mockResolvedValueOnce(JSON.stringify({name,args}));
const reviews:ReviewRequest[]=[];
const run=async(params:Partial<AgentOptions>={})=>runPersonalTask({
  auto:true,question:'核对可用尺寸',destination,today:'2026-10-27',signal,check:async()=>{},origin:async()=>false,
  assets:await getExtensions(),confirm:async info=>{reviews.push(info);return 'yes';},...params,
});
beforeEach(async()=>{
  setNativeTools(destination,false); // 复用兼容协议的模拟回复
  vi.resetAllMocks();reviews.length=0;await db.delete();await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl);await setSetting('ai.model',destination.model);
  const tool={name:'sizes',description:'清单',enabled:true,readOnlyHint:true as const,
    inputSchema:{type:'object',additionalProperties:false,properties:{}}};
  await saveService({id:crypto.randomUUID(),name:'衣料',url:'https://example.invalid/catalog',auth:'none',enabled:true,verified:true,tools:[tool]});
});
const memory='偏好细绒，边缘不压线';
function interrupted(){
  propose('discover',{mode:'plan',goals:['列出可用尺寸']});propose('mcp_1');
  provider.mockResolvedValueOnce('{"规格":"窄幅","用料":"细绒"}');
  send.mockRejectedValueOnce(new Error('503'));
}
it.each([true,false])('重新总结单独核准有效的手选偏好，自动召回不续用 %s',async manual=>{
  interrupted();
  const answer=await run({memory,manualMemory:manual});
  expect(answer.reply).toMatch(/窄幅[\s\S]*尚未结合.*记忆.*判断/);
  expect(answer.reply).not.toContain(memory);
  send.mockResolvedValueOnce('窄幅有细绒。');
  await answer.retrySummary!(signal);
  const approval=reviews.at(-1)!;
  expect(approval.kind).toBe('summary');
  expect(approval.content.includes(memory)).toBe(manual);
  expect(approval.summary?.includes(memory)).toBe(manual);
  expect((send.mock.calls.at(-1)![0].messages.at(-1) as {content:string}).content).toBe(approval.content);
  expect(answer.summaryMemoryUsed).toBe(manual);
  expect(send.mock.calls.at(-1)![0]).not.toHaveProperty('tools');
  expect(provider).toHaveBeenCalledTimes(1);
  expect(answer.state?.phase).toBe(manual?'complete':'partial');
});
it('取消新授权和审批时撤回的偏好都不发出，不修改已有内容',async()=>{
  let stale=false,deny=true;
  interrupted();
  const answer=await run({memory,manualMemory:true,check:async()=>{if(stale)throw new Error('资料已变化');},
    confirm:async info=>{if(info.kind==='summary'){if(deny)return 'no';stale=true;}return 'yes';}});
  const initial=answer.reply;
  expect(await answer.retrySummary!(signal)).toBeUndefined();
  deny=false;
  await expect(answer.retrySummary!(signal)).rejects.toThrow(/变化/);
  expect(send).toHaveBeenCalledTimes(3);
  expect(answer.reply).toEqual(initial);
  expect(answer.state?.phase).toBe('partial');
});
it('临时无完整证据时按未覆盖目标保留缺口，未取消的已有目标仍可核对',()=>{
  const state=newState();
  reviseGoals(state,['材质','交期']);
  observeState(state,{status:'received',source:'样品',ref:'E1'});
  state.targets[0].status='covered';state.targets[0].refs=['E1'];
  const answer=completeState({reply:'亚麻',sources:[],records:[],steps:[],state});
  expect(answer.partial).toBe(true);
  expect(state.phase).toBe('partial');
  expect(state.targets.map(t=>t.status)).toEqual(['covered','blocked']);
});
it('本机短结果同时呈现数据区间和真正的起止记录，零次不编造日期',()=>{
  const payload={items:[{name:'速写',days:2,first:'2026-04-09',latest:'2026-04-27'},{name:'水墨',days:0}]};
  const text=briefResults([{source:'活动',content:payload}],[{label:'活动',payload,local:'',subjects:['速写','水墨'],
    period:{from:'2026-04-01',to:'2026-04-30'},verify:async()=>{}}]);
  expect(text).toMatch(/速写.*2 天.*2026-04-09.*2026-04-27/);
  expect(text).not.toMatch(/水墨.*首次/);
});

async function previous(){
  const time=new Date(2026,9,21,12).getTime();
  await db.lifeNotes.add({kind:'diary',body:'红盒放在顶层。备份在第二格。',occurredAt:time,createdAt:1,updatedAt:1,deletedAt:0});
  propose('open_records',{sources:['diary']});
  propose('query_life',{sources:['diary'],terms:['红盒'],from:'2026-10-21',to:'2026-10-21'});
  send.mockResolvedValueOnce('红盒放在顶层。');
  const answer=await run();
  expect(answer.records.length).toBe(1);
  return {question:'找一下红盒',answer};
}
it('原件没改动也不能替换回执中的期间、字段或本地显示来源',async()=>{
  const {answer}=await previous();
  const record=answer.records[0];
  await record.verify();
  for(const change of [{period:{from:'all',to:'2026-10-21'}},{payload:{}},{sourceIds:['habits']}]){
    const prior={period:record.period,payload:record.payload,sourceIds:record.sourceIds};
    Object.assign(record,change);
    await expect(record.verify()).rejects.toThrow(/变化/);
    Object.assign(record,prior);
  }
});
it('新增查询越界时仅保留上轮已获准、仍可核对且可见的事实，不把模型新说法当成证据',async()=>{
  const prior=await previous();
  propose('recall_previous');
  propose('query_life',{sources:['diary'],terms:['红盒'],from:'2026-10-21',to:'2026-10-26'});
  send.mockResolvedValueOnce('新位置在后门柜。');
  const answer=await run({history:[prior]});
  expect(answer.partial).toBe(true);
  expect(answer.reply).toContain('顶层');
  expect(answer.reply).not.toMatch(/后门柜|第二格/);
  expect(answer.reply).toContain('范围');
  expect(answer.records.length).toBe(0);
});
it('只在本次引用核准后向新的总结申请转交事实片段，不包含隐藏原文或无关历史',async()=>{
  const prior=await previous();
  propose('recall_previous');interrupted();
  const answer=await run({history:[prior]});
  send.mockResolvedValueOnce('窄幅可用');
  await answer.retrySummary!(signal);
  expect(reviews.at(-1)?.content).toContain('顶层');
  expect(reviews.at(-1)?.content).not.toMatch(/第二格|找一下红盒/);
  expect(provider).toHaveBeenCalledTimes(1);
});
it.each(['reply','sources','state'] as const)('原任务 %s 已变化时不允许拿旧快照重新总结',async field=>{
  interrupted();
  const answer=await run();
  if(field==='sources')answer.sources[0].text='变更';
  if(field==='reply')answer.reply='变更';
  if(field==='state')answer.state!.revision++;
  send.mockResolvedValueOnce('窄幅有细绒。');
  await expect(answer.retrySummary!(signal)).rejects.toThrow(/变化/);
  expect(send).toHaveBeenCalledTimes(3);
});
it('部分完成后可续用完整回执的可见片段，丢弃未核准或有其他用途的字段',async()=>{
  const {rememberExcerpts,quotedExcerpts}=await import('../src/core/repo/agentHistoryCards');
  const answer={reply:'供货地：南港',partial:true,records:[],steps:[],sources:[{label:'材料',text:'供货地：南港'}]};
  const receipts=[{source:'材料',content:'供货地：南港'}];
  rememberExcerpts(answer,receipts);
  expect(quotedExcerpts([answer])).toEqual(['供货地：南港']);
  answer.sources[0].text='其他';
  expect(quotedExcerpts([answer])).toEqual([]);
  answer.sources[0].text='供货地：南港';
  rememberExcerpts(answer,[{...receipts[0],partial:true}]);
  expect(quotedExcerpts([answer])).toEqual([]);
});
it('引用只保留已授权且在同一行显示的原文片段，不能从否定句拆出心愿或扩展到隐藏内容',async()=>{
  const {rememberExcerpts,quotedExcerpts}=await import('../src/core/repo/agentHistoryCards');
  const payload={items:[{source:'diary',excerpt:'正文 · 放到浅绿色瓷罐，里面没有干花。秘密内容。'},
    {source:'wish',title:'登山',kind:'待完成心愿'}]};
  const answer={reply:'浅绿色瓷罐（里面没有干花）。最近不登山。',records:[{label:'生活记录',life:{},payload,local:'',verify:async()=>{}}],
    steps:[],sources:[]} as unknown as import('../src/core/repo/taskAgent').TaskAnswer;
  rememberExcerpts(answer,[{source:'生活记录',content:payload}]);
  const excerpt=quotedExcerpts([answer]).join('');
  expect(excerpt).toContain('里面没有干花');
  expect(excerpt).not.toMatch(/登山|秘密/);
});
it.each(['diary','habits','ledger'])('真正查空的 %s 只交付查询范围，不能宣称找到了对象',async source=>{
  propose('open_records',{sources:[source],goals:['寻找这份记录']});
  const dates={from:'2026-10-20',to:'2026-10-21'};
  if(source==='ledger')propose('query_ledger',{queries:[{...dates,where:[],types:['expense']}]});
  if(source==='diary')propose('query_life',{...dates,sources:[source],terms:['讲座']});
  if(source==='habits')propose('query_habits',{...dates,terms:[]});
  send.mockResolvedValueOnce('已查到，参加了花草讲座。');
  const answer=await run();
  expect(answer.reply).not.toContain('花草讲座');
  expect(answer.reply).toMatch(/未找到|没有返回条目/);
  expect(answer.state?.outcomes[0]?.status).toBe('empty');
});
it.each([true,false])('两个独立目标受阻时只为有可见依据且明确引用的目标保留完成状态 %s',async explicit=>{
  const one=(await getExtensions()).services[0];
  await saveService({...one,id:crypto.randomUUID(),name:'印染',url:'https://example.invalid/ink'});
  propose('discover',{mode:'plan',goals:['幅宽','色号'],externalQueries:2});
  propose('mcp_1');propose('mcp_2');
  provider.mockResolvedValueOnce('窄幅').mockRejectedValueOnce(new Error('中断'));
  send.mockResolvedValueOnce(JSON.stringify({answer:'窄幅，色号未核实。',evidence:[explicit?['E1']:['E3'],[]]}));
  const a=await run();
  expect(a.reply).toContain('窄幅');
  expect(a.state?.phase).toBe('partial');
  expect(a.state?.targets.map(t=>t.status)).toEqual([explicit?'covered':'blocked','blocked']);
  expect(a.state?.targets[0].refs).toEqual(explicit?['E1']:undefined);
  expect(a.state?.coverage).toBeUndefined();
});
