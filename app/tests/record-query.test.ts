import 'fake-indexeddb/auto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import type { LifeChatMessage } from '../src/core/types';
import { ledgerRequest } from '../src/core/ledgerPlan';
import { setSetting } from '../src/core/repo/settingsRepo';
import { secretStore } from '../src/core/secretStore';
import { prepareQuery, approveQuery, finishQuery } from '../src/core/repo/ledgerPlanner';

const target={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
const today='2026-12-13';
const first='帮我分析一下我最近6个月的打球数据';
const correction='在拾光APP中的记录啊';
const user=(content:string):LifeChatMessage=>({role:'user',content});
const ask=(question=first,prior:LifeChatMessage[]=[])=>ledgerRequest([...prior,user(question)],today)!;
const start=(question=first,prior:LifeChatMessage[]=[])=>prepareQuery(ask(question,prior),target,new AbortController().signal);
const response=(message:unknown)=>new Response(JSON.stringify({choices:[{message}]}),{headers:{'Content-Type':'application/json'}});
const tool=(spec:unknown,name='query_records')=>response({role:'assistant',tool_calls:[{id:'r',type:'function',function:{name,arguments:JSON.stringify(spec)}}]});
const plan={from:'2026-06-13',to:today,terms:['打球','羽毛球','网球','球馆']};
const time=(date:string)=>new Date(date+'T12:00:00').getTime();
const stamp={createdAt:1,updatedAt:1};
const mock=vi.fn();

beforeEach(async()=>{
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',target.baseUrl);await setSetting('ai.model',target.model);
  await secretStore.set('ai.apiKey','synthetic-test');
  await db.accounts.add({...stamp,id:1,name:'PRIVATE_CARD',balance:2000,group:'cash',sortOrder:1,hidden:false,countInNetWorth:true});
  await db.categories.add({...stamp,id:1,name:'羽毛球',kind:'expense',icon:'',sortOrder:1});
  await db.merchants.add({...stamp,id:1,name:'星河球馆 PRIVATE_MERCHANT',useCount:1});
  const entry=(id:number,date:string)=>({...stamp,id,occurredAt:time(date),accountId:1,type:'expense' as const,
    amount:3000,deletedAt:0,reimburseStatus:'none' as const});
  await db.entries.bulkPut([
    {...entry(1,'2026-07-01'),categoryId:1},{...entry(2,'2026-07-01'),merchantId:1},
    {...entry(3,'2026-12-13'),note:'去打球 PRIVATE_BILL'}, {...entry(4,'2026-06-30'),categoryId:1},
    {...entry(5,'2026-12-14'),note:'打球'}, {...entry(6,'2026-07-05'),note:'羽毛球',deletedAt:1},
    {...entry(7,'2026-07-03'),refundFlag:true,refundOfEntryId:1,amount:1000},
    {...entry(8,'2026-10-01'),note:'游泳'}, {...entry(9,'2026-08-01'),note:'自定义活动甲'},
  ]);
  await db.habits.bulkPut([{...stamp,id:1,name:'打球 PRIVATE_HABIT',sortOrder:1},{...stamp,id:2,name:'游泳',sortOrder:2}]);
  for(const [habitId,day] of [[1,'2026-07-01'],[1,'2026-07-04'],[1,'2026-06-28'],[2,'2026-10-01']] as const){
    await db.habitChecks.add({...stamp,habitId,day,checkAt:time(day)});
  }
  const diary={...stamp,kind:'diary' as const,occurredAt:time('2026-07-01'),deletedAt:0};
  await db.lifeNotes.bulkAdd([
    {...diary,id:1,body:'约好去打球 PRIVATE_DIARY',photoRefs:[22]},
    {...diary,id:2,title:'羽毛球游记'},
    {...diary,id:3,occurredAt:time('2026-08-05'),tags:['网球']},
    {...diary,id:4,occurredAt:time('2026-09-16'),body:'打球',aiExcluded:true},
    {...diary,id:5,occurredAt:time('2026-09-17'),body:'打球',deletedAt:7},
    {...diary,id:6,occurredAt:time('2026-09-18'),originalBody:'打球',conversation:[user('打球')]},
    {...diary,id:7,occurredAt:time('2026-10-01'),body:'给朋友买了花'},
  ]);
  mock.mockReset().mockImplementation(async (_:unknown,init:RequestInit)=>{
    const data=JSON.parse(String(init.body));
    if(!data.tools) return response({content:'找到 3 笔相关账单，覆盖 2 个记账日。'});
    return tool(plan);
  });
  vi.stubGlobal('fetch',mock);
});
afterEach(async()=>{vi.unstubAllGlobals();await secretStore.remove('ai.apiKey');});

it('活动工具按本地六个自然月查三种来源，先做计划，原文不外发，不能将笔数等同场次',async()=>{
  const review=await start();
  const req=JSON.parse(mock.mock.calls[0][1].body);
  expect(req.tools.map((t:any)=>t.function.name)).toEqual(['query_records']);
  expect(mock).toHaveBeenCalledOnce();
  expect(review.plans[0]).toMatchObject({from:'2026-07-01',to:today,groupBy:'month'});
  const result=review.results[0];
  expect(result.summary).toMatchObject({count:3,expenseFen:8000,refundFen:1000,recordDays:{ledger:2,habit:2,diary:2}});
  expect(result.summary.groups?.map(g=>g.key)).toEqual(['2026-07','2026-08','2026-09','2026-10','2026-11','2026-12']);
  expect(result.summary.groups?.[0]).toMatchObject({recordDays:{ledger:1,habit:2,diary:1},expenseFen:5000});
  expect(result.summary.groups?.[2]).toMatchObject({recordDays:{ledger:0,habit:0,diary:0}});
  expect(result.rows.map(h=>h.id)).toEqual([3,7,2,1]);
  expect(review.projection).not.toMatch(/PRIVATE|checkAt|photoRefs|originalBody|noteId|conversation|habitId/);
  const answer=await finishQuery(approveQuery(review,true),first,target);
  expect(answer.reply).toContain('2 个记账日');
  const analysis=JSON.parse(mock.mock.calls[1][1].body);
  expect(analysis.messages.at(-1).content).toBe(review.projection);
  expect(analysis.messages[0].content).toContain('实际活动次数');
  for(const [,init] of mock.mock.calls) expect(init.body).not.toMatch(/PRIVATE|web_search|enable_search/);
});

it('相同工具支持另一种活动和新造的项目名称，只看本机不发送统计',async()=>{
  for(const [topic,amount] of [['游泳',3000],['自定义活动甲',3000],['买了花',0]] as const){
    const question='帮我看看我最近六个月的'+topic+'数据';
    mock.mockResolvedValueOnce(tool({...plan,terms:[topic]}));
    const review=await start(question);
    const answer=await finishQuery(approveQuery(review,false),question,target);
    expect(review.results[0].summary.expenseFen).toBe(amount);
    expect(answer.reply).toContain(topic==='买了花'?'日记提及 1 天':'1 个记账日');
    expect(answer.reply).not.toMatch(/没有找到|导出|上传/);
  }
  expect(mock).toHaveBeenCalledTimes(3);
});

it('来源纠正不自动重发拒答，用户重新发起后仅使用同一受限计划',async()=>{
  const prior=[user(first),{role:'assistant' as const,content:'只有联网搜索 PRIVATE'}];
  mock.mockResolvedValueOnce(response({content:'PRIVATE 我无法查询'})).mockResolvedValueOnce(response({content:JSON.stringify(plan)}));
  const refused=await start(correction,prior);
  expect(refused.plans).toEqual([]);
  expect(mock).toHaveBeenCalledOnce();
  const review=await start(correction,prior);
  expect(review.request.context).toEqual([first]);
  expect(review.plans[0].from).toBe('2026-07-01');
  expect(mock).toHaveBeenCalledTimes(2);
  for(const [,init] of mock.mock.calls){
    expect(init.body).toContain(first);
    expect(init.body).not.toMatch(/PRIVATE|web_search|enable_search/);
  }
});
it('只有日记提及时也能经本轮同意分析，删除或排除后阻止发送',async()=>{
  const question='看看我今年买了花的次数';
  mock.mockResolvedValueOnce(tool({...plan,terms:['买了花']}));
  const review=await start(question);
  expect(review.results[0].summary).toMatchObject({count:0,recordDays:{ledger:0,habit:0,diary:1}});
  const grant=approveQuery(review,true);
  await db.lifeNotes.update(7,{aiExcluded:true});
  await expect(finishQuery(grant,question,target)).rejects.toThrow(/变化/);
  expect(mock).toHaveBeenCalledOnce();
});
it('明确查账时不读生活记录，模型不能要求读取新的数据源或无条件扫描',async()=>{
  mock.mockResolvedValueOnce(tool({queries:[{from:'2026-07-01',to:today,types:['expense'],where:[{field:'any',op:'contains',values:['羽毛球']}]}]},'query_ledger'));
  const ledger=await start('查账，最近6个月的羽毛球花费是多少');
  expect(ledger.projection).not.toContain('recordDays');
  for(const bad of [{...plan,terms:[]},{...plan,terms:[' ']},{...plan,sources:['conversation']},{...plan,terms:['a']},{...plan,sql:'select * from settings'}]){
    mock.mockResolvedValueOnce(tool(bad));
    await expect(start()).rejects.toThrow();
  }
  mock.mockResolvedValueOnce(tool(plan,'query_diary'));
  await expect(start()).rejects.toThrow();
});
it('查不到或信息不足会解释本次范围，不引导用户导出账本',async()=>{
  mock.mockResolvedValueOnce(tool({...plan,terms:['虚构项目乙']}));
  const noData=await finishQuery(approveQuery(await start(),true),first,target);
  expect(noData.reply).toContain('没有找到');
  expect(noData.reply).toContain('打卡');
  mock.mockResolvedValueOnce(response({content:'{"clarify":true}'}));
  const askMore=await finishQuery(approveQuery(await start(),true),first,target);
  expect(askMore.reply).toContain('拾光');
  expect(askMore.reply).not.toMatch(/上传|导出|银行/);
  expect(mock).toHaveBeenCalledTimes(2);
});

it('连续换主题沿用上次的明确范围，即便模型误给全历史，也不会把结果扩大',async()=>{
  const original=await finishQuery(approveQuery(await start(),false),first,target);
  const next='那游泳呢？';
  const prior:LifeChatMessage[]=[{...user(first),plannedLedger:true,ledgerAnalysis:true},
    {role:'assistant',ledgerAnalysis:true,plannedLedger:true,content:original.reply}];
  mock.mockResolvedValueOnce(tool({...plan,from:'all',terms:['游泳'],exclude:[]}));
  const review=await prepareQuery(ask(next,prior),target,new AbortController().signal,{previous:original.queryResult});
  expect(review.plans[0]).toMatchObject({from:'2026-07-01',to:today});
  expect(review.results[0].summary.expenseFen).toBe(3000);
  expect(JSON.parse(mock.mock.calls[1][1].body).messages.at(-1).content).not.toContain('8000');
  mock.mockResolvedValueOnce(tool({...plan,from:'2025-01-01',to:'2025-12-31',terms:['游泳']}));
  const other=await prepareQuery(ask('换成去年的游泳呢',prior),target,new AbortController().signal,{previous:original.queryResult});
  expect(other.plans[0]).toMatchObject({from:'2025-01-01',to:'2025-12-31'});
});
it.each([['帮我看看最近6个完整月的游泳数据','2026-06-01','2026-11-30'],['统计我今年的打球数据','2026-01-01',today],
  ['帮我看看我最近2个月的打球数据','2026-11-01',today]])('记录范围和周期报表按同一自然月口径 %s',async(question,from,to)=>{
  expect((await start(question)).plans[0]).toMatchObject({from,to});
});

it('只说明来源时在本机澄清，下一句只有项目名也继续用同一工具',async()=>{
  const review=await start(correction);
  const result=await finishQuery(approveQuery(review,false),correction,target);
  expect(mock).not.toHaveBeenCalled();
  expect(result.reply).toContain('拾光');
  const prior:LifeChatMessage[]=[{...user(correction),plannedLedger:true,ledgerAnalysis:true},
    {role:'assistant',ledgerAnalysis:true,plannedLedger:true,content:result.reply}];
  mock.mockResolvedValueOnce(tool({...plan,terms:['自定义活动甲']}));
  const next=await start('自定义活动甲',prior);
  expect(next.results[0].summary.expenseFen).toBe(3000);
});

it('多次仅说新主题，越过三轮上下文后仍继承同一来源和期间，显式查账则收窄权限',async()=>{
  const history:LifeChatMessage[]=[];
  let previous;
  for(const question of [first,'那游泳呢','陶艺呢','那咖啡呢','那自定义活动甲呢','看展呢']){
    mock.mockResolvedValueOnce(tool({...plan,from:'all',terms:[question===first?'打球':question.replace(/那|呢/g,'')]}));
    const review=await prepareQuery(ask(question,history),target,new AbortController().signal,{previous});
    expect(review.plans[0]).toMatchObject({from:'2026-07-01',to:today,records:true});
    expect(review.request.context.length).toBeLessThanOrEqual(3);
    previous=(await finishQuery(approveQuery(review,false),question,target)).queryResult;
    history.push({...user(question),plannedLedger:true,ledgerAnalysis:true},
      {role:'assistant',content:'PRIVATE_OLD',plannedLedger:true,ledgerAnalysis:true});
  }
  mock.mockResolvedValueOnce(tool({queries:[{from:'2026-07-01',to:today,types:['expense'],where:[{field:'any',op:'contains',values:['游泳']}]}]},'query_ledger'));
  const q=await prepareQuery(ask('那只查账单，游泳支出呢？',history),target,new AbortController().signal,{previous});
  expect(q.plans[0].records).toBeUndefined();
  expect(q.projection).not.toMatch(/PRIVATE|recordDays/);
});
