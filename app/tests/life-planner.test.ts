import 'fake-indexeddb/auto';
import { beforeEach,afterEach,expect,it,vi } from 'vitest';
import { db } from '../src/core/db';
import { lifeRequest } from '../src/core/lifeSearchPlan';
import { prepareLife,approveLife,finishLife } from '../src/core/repo/lifePlanner';
import { prepareQuery,approveQuery,finishQuery } from '../src/core/repo/ledgerPlanner';
import { setSetting } from '../src/core/repo/settingsRepo';
import { secretStore } from '../src/core/secretStore';

const today='2026-12-13';
const target={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
const question='帮我查一下今年写到石版画的日记';
const req=lifeRequest([{role:'user',content:question}],today)!;
const plan={from:'2026-01-01',to:today,sources:['diary'],terms:['石版画']};
const stamp={createdAt:1,updatedAt:1,occurredAt:new Date('2026-06-05T10:30:00').getTime(),deletedAt:0};
const signal=new AbortController().signal;
const mock=vi.fn();
const start=()=>prepareLife(req,target,signal);
const response=(message:unknown)=>new Response(JSON.stringify({choices:[{message}]}),{headers:{'Content-Type':'application/json'}});
const tool=(args:unknown=plan,name='query_life')=>response({role:'assistant',tool_calls:[{id:'t',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
beforeEach(async()=>{
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',target.baseUrl);await setSetting('ai.model',target.model);
  await secretStore.set('ai.apiKey','synthetic-test');
  await db.lifeNotes.bulkAdd([{...stamp,kind:'diary',id:9,body:'在小屋尝试了石版画',originalBody:'PRIVATE_ORIGINAL'},
    {...stamp,kind:'diary',id:2,body:'PRIVATE_OTHER'},{...stamp,kind:'diary',id:8,body:'石版画 PRIVATE_EXCLUDED',aiExcluded:true}]);
  mock.mockReset().mockImplementation(async()=>tool());
  vi.stubGlobal('fetch',mock);
});
afterEach(async()=>{vi.unstubAllGlobals();await secretStore.remove('ai.apiKey');});

it('本机模式只发送规划问题，明确同意仅发可见投影，不联网，不带排除和原文',async()=>{
  const local=await start();
  expect(local.result?.rows.map(row=>row.id)).toEqual([9]);
  const grant=approveLife(local,false);
  await finishLife(grant,question,target);
  expect(mock).toHaveBeenCalledOnce();
  expect(mock.mock.calls[0][1].body).not.toMatch(/小屋|PRIVATE/);
  await expect(finishLife(grant,question,target)).rejects.toThrow();
  const review=await start();
  mock.mockResolvedValueOnce(response({content:'匹配到一篇日记。'}));
  const answer=await finishLife(approveLife(review,true),question,target);
  expect(answer.reply).toContain('一篇');
  expect(JSON.parse(mock.mock.calls[2][1].body).messages.at(-1).content)
    .toEqual(JSON.stringify({question,...review.result!.model}));
  for(const [,init] of mock.mock.calls) expect(init.body).not.toMatch(/PRIVATE|web_search|enable_search|createdAt|originalBody/);
});
it('审阅后改动、换目标、伪造工具、排除日记均拒绝继续',async()=>{
  const bad=await start();
  bad.result!.model.summary='变更';
  expect(()=>approveLife(bad,true)).toThrow();
  await expect(finishLife(approveLife(await start(),true),question,{...target,model:'other'})).rejects.toThrow();
  mock.mockResolvedValueOnce(tool(plan,'query_ledger'));
  await expect(start()).rejects.toThrow();
  const grant=approveLife(await start(),true);
  await db.lifeNotes.update(9,{aiExcluded:true});
  await expect(finishLife(grant,question,target)).rejects.toThrow(/变化/);
  expect(mock).toHaveBeenCalledTimes(4);
});
it('追问复用同服务的计划，核对当下数据，不能夹带旧答案；分析失败显示本机结果',async()=>{
  const first=await finishLife(approveLife(await start(),false),question,target);
  const next={...req,question:'只看上半年呢',context:[question]};
  mock.mockResolvedValueOnce(tool({...plan,to:'2026-06-30'}));
  const review=await prepareLife(next,target,signal,{previous:first.lifeResult});
  const input=JSON.parse(mock.mock.calls[1][1].body).messages.at(-1).content;
  expect(JSON.parse(input).previousPlan).toEqual(plan);
  expect(input).not.toMatch(/小屋|PRIVATE|summary/);
  mock.mockRejectedValueOnce(new Error('PRIVATE_ERROR'));
  const answer=await finishLife(approveLife(review,true),next.question,target);
  expect(answer.reply).toContain('本机');
  expect(answer.reply).not.toContain('PRIVATE');
});
it('从账单追问对应日记只用本机行标识关联，不将它们发给模型，原账变化立即失效',async()=>{
  const ledger='帮我查一下6月版画的支出';
  await db.entries.add({...stamp,id:32,type:'expense',accountId:1,note:'版画',amount:4567,reimburseStatus:'none',lifeNoteId:9});
  mock.mockResolvedValueOnce(tool({queries:[{from:'2026-06-01',to:'2026-06-30',where:[],types:['expense']}]},'query_ledger'));
  const q=await prepareQuery({question:ledger,today,context:[]},target,signal);
  const {queryResult}=await finishQuery(approveQuery(q,false),ledger,target);
  const linked={...req,question:'这些账单关联了哪些日记',sources:['diary','ledger'] as ('diary'|'ledger')[],linkPrevious:true as const};
  const review=await prepareLife(linked,target,signal,{ledger:queryResult});
  expect(review.result?.rows.map(r=>r.id).sort()).toEqual([32,9]);
  expect(mock).toHaveBeenCalledOnce();
  await db.entries.update(32,{amount:123});
  await expect(prepareLife(linked,target,signal,{ledger:queryResult})).rejects.toThrow(/变化/);
});

it.each(['那家窗边能看见火车的店，谁推荐的？','上次那堂陶艺课，谁推荐的？','之前我提到的那本书叫什么？','我上次说的那个地方是哪里？','以前和你聊过的那件事还记得吗？'])('新会话可以按个人回忆线索查询，适用任意主题 %s',q=>{
  const request=lifeRequest([{role:'user',content:q}],today);
  expect(request?.sources).toEqual(['diary','memory','wish','ledger']);
});
it.each(['请推荐一本书','明天去看什么电影','他之前推荐了哪本书？','去年全国有几家店','如何查看上次的记录','现在去哪里吃饭','上次去打球花了多少'])('一般请求不展开个人生活资料 %s',q=>{
  expect(lifeRequest([{role:'user',content:q}],today)).toBeUndefined();
});
it('上轮多项命中必须由用户辨认，直接按原件核对账单，排除同日的其他消费及过时引用',async()=>{
  await db.lifeNotes.add({...stamp,kind:'diary',id:10,title:'第二篇石版画'});
  await db.entries.bulkAdd([9,10].map(id=>({...stamp,id,type:'expense' as const,accountId:1,amount:id*100,reimburseStatus:'none' as const,lifeNoteId:id})));
  const {lifeResult}=await finishLife(approveLife(await start(),false),question,target);
  const next=lifeRequest([{role:'user',content:question,ledgerAnalysis:true,plannedLife:true},
    {role:'assistant',content:'PRIVATE',ledgerAnalysis:true,plannedLife:true},{role:'user',content:'那晚花了多少'}],today)!;
  expect(next.focusPrevious).toBe(true);
  const choose=vi.fn(async()=>lifeResult.result!.rows.find(row=>row.id===10)!);
  const review=await prepareLife(next,target,signal,{previous:lifeResult,choose});
  expect(choose).toHaveBeenCalledOnce();
  expect(review.result?.rows.filter(row=>row.source==='ledger').map(row=>row.id)).toEqual([10]);
  expect((await finishLife(approveLife(review,false),next.question,target)).reply).toContain('10.00');
  expect(mock).toHaveBeenCalledOnce();
  await db.lifeNotes.update(10,{aiExcluded:true});
  await expect(prepareLife(next,target,signal,{previous:lifeResult,choose})).rejects.toThrow(/变化/);
  expect(choose).toHaveBeenCalledOnce();
});

it('从任意个人活动统计打开对应日记，即使没有账单也能延续条件，不另发旧材料',async()=>{
  const prior='分析我过去几个月的石版画数据';
  mock.mockResolvedValueOnce(tool({from:plan.from,to:today,terms:plan.terms},'query_records'));
  const q=await prepareQuery({question:prior,today,context:[],source:'records'},target,signal);
  const {queryResult}=await finishQuery(approveQuery(q,false),prior,target);
  const history=[{role:'user' as const,content:prior,ledgerAnalysis:true,plannedLedger:true},
    {role:'assistant' as const,content:'PRIVATE',ledgerAnalysis:true,plannedLedger:true}];
  for(const content of ['展开这些日记','看看这些日记具体怎么写的','只看日记呢？']){
    const next=lifeRequest([...history,{role:'user',content}],today)!;
    const review=await prepareLife(next,target,signal,{ledger:queryResult});
    expect(review.result?.plan).toEqual(plan);
    expect(review.result?.rows.map(r=>r.id)).toEqual([9]);
  }
  expect(mock).toHaveBeenCalledOnce();
});
it.each(['查往事，窗口有风铃的那个地方','帮我找找以前说过的那位老师','搜一下我之前提到过的一份礼物','回忆一下那个有露台的地方'])('未点明来源的个人往事由模型规划来源和关键词 %s',q=>{
  expect(lifeRequest([{role:'user',content:q}],today)?.sources).toEqual(['diary','memory','wish','ledger']);
});

it('相邻追问更换服务时，拒绝向新目标发送先前的检索问题或计划',async()=>{
  const first=await finishLife(approveLife(await start(),false),question,target);
  const next={...req,question:'那上个月呢',context:[question]};
  const other={...target,model:'other'};
  await setSetting('ai.model',other.model);
  await expect(prepareLife(next,other,signal,{previous:first.lifeResult})).rejects.toThrow(/变化/);
  expect(mock).toHaveBeenCalledOnce();
});

it('限定日期的列表展示本机标题，不把模型返回的工具协议当成回答',async()=>{
  const {browseText}=await import('../src/core/repo/lifeBrowse');
  await db.lifeNotes.update(9,{title:'小屋印版'});
  mock.mockResolvedValueOnce(tool({...plan,mode:'browse'}));
  const review=await start();
  mock.mockResolvedValueOnce(response({content:'ref1 来源 diary。omitted 123'}));
  const answer=await finishLife(approveLife(review,true),question,target);
  expect(answer.reply).not.toMatch(/ref1|diary|omitted|小屋印版/);
  expect(browseText(answer.lifeResult)).toContain('小屋印版');
  expect(mock.mock.calls[1][1].body).not.toContain('小屋印版');
});
