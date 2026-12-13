import 'fake-indexeddb/auto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import type { Entry, LifeChatMessage } from '../src/core/types';
import { setSetting } from '../src/core/repo/settingsRepo';
import { secretStore } from '../src/core/secretStore';
import { ledgerRequest, parseQueries, plainLedgerReport } from '../src/core/ledgerPlan';
import { executeQueries } from '../src/core/repo/ledgerExecutor';
import { prepareQuery, approveQuery, finishQuery, checkEvidence } from '../src/core/repo/ledgerPlanner';
import { recentChatContext } from '../src/core/lifeChatContext';

const user=(content:string):LifeChatMessage=>({role:'user',content});
const last: LifeChatMessage={role:'assistant',content:'查不到你的历史，PRIVATE_AI'};
const first='在帮我看看有没有理发的记录';
const second='在拾光的记账数据中找找看';
const messages=[user('我的日记里有PRIVATE_NOTE'),last,user(first),last,user(second)];
const today='2026-12-13';
const destination={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
const sample={from:'2026-01-01',to:today,types:['expense'],where:[{field:'any',op:'contains',values:['剪头发','剪发','理发','美发']}],groupBy:'month'};
const plan=(...queries:unknown[])=>JSON.stringify({queries});
const tool=(data:string)=>({role:'assistant',content:null,tool_calls:[{id:'x',type:'function',function:{name:'query_ledger',arguments:data}}]});
const json=(message:unknown)=>new Response(JSON.stringify({choices:[{message}]}),{headers:{'Content-Type':'application/json'}});
const stamp={createdAt:1,updatedAt:1};
const e=(id:number,date:string,note:string,amount=3000,extra:Partial<Entry>={}):Entry=>({
  ...stamp,id,type:'expense',occurredAt:new Date(date+'T17:15:00').getTime(),deletedAt:0,accountId:1,
  note,amount,reimburseStatus:'none',...extra,
});
const request=()=>ledgerRequest(messages,today)!;
const start=()=>prepareQuery(request(),destination,new AbortController().signal);
beforeEach(async()=>{
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl); await setSetting('ai.model',destination.model);
  await secretStore.set('ai.apiKey','synthetic-only');
  await db.accounts.put({...stamp,id:1,name:'PRIVATE_ACCOUNT',balance:10000000,group:'cash',sortOrder:1,hidden:false});
  await db.categories.put({...stamp,id:2,name:'剪发',kind:'expense',icon:'',sortOrder:0});
  await db.merchants.put({...stamp,id:1,name:'山谷美发 PRIVATE_SHOP',useCount:3});
  await db.tags.put({...stamp,id:1,name:'理发'});
  await db.entries.bulkPut([
    e(1,'2026-01-01','PRIVATE_NOTE 剪头发',1500),e(2,'2026-02-01','第二次',2000,{categoryId:2}),
    e(3,'2026-03-01','店铺',3000,{merchantId:1}),e(4,'2026-04-01','PRIVATE_TAG',4500),
    e(5,'2026-04-01','理发',5000,{deletedAt:123}),e(6,'2026-03-01','理发',1000,{type:'income'}),
    e(7,'2026-02-28','退款',500,{refundFlag:true,refundOfEntryId:2}),e(8,'2026-12-14','理发',6200),
    e(9,'2025-12-25','理发',1200),e(10,'2026-12-01','理发',9000,{type:'transfer'}),
    e(11,'2026-12-02','理发',6500,{type:'loan',loanKind:'lend'}),
  ]);
  await db.entryTags.add({entryId:4,tagId:1});
});
afterEach(async()=>{vi.unstubAllGlobals();await secretStore.remove('ai.apiKey');});

it('两段式纠正只取紧邻的问题，不采用旧助手文字或日记',()=>{
  expect(request()).toEqual({question:second,context:[first],today});
  expect(ledgerRequest([user('我和家人去看电影'),last,user(second)],today)?.context).toEqual([]);
  expect(ledgerRequest([user('上月有没有交物业费'),{...last,ledgerAnalysis:true,localLedger:true},user(first)],today)).toBeTruthy();
  expect(ledgerRequest([{...user(first),unanswered:true},last,user(second)],today)?.context).toEqual([]);
});
it.each(['查账：宠物除螨和寄养分别花了多少，排除退款','在我的流水中帮我找找过去两年给球拍穿线的记录',
  '帮我看看有没有烘焙课的记录','拾光的记账数据里，最贵的五笔都在哪儿？','从我的账单里看看，我平均多久换一次滤芯',
  '按商家对比过去两个季度消费，排除差旅','我上次给自行车换内胎花了多少钱？','把今年打车的支出按月分组',
  '能查下我的账本里停车超过50元的有几次吗？','搜索账单：所有转给旅行卡的转账','查账：按日期从早到晚排，按金额筛选',
])('不依赖行业词表 %s',q=>expect(ledgerRequest([user(q)],today)?.question).toBe(q));

it.each(['查一下今天的天气','不看我的账本，给个例子','翻译“帮我查一下记账数据”','昨天我在写日记','帮我查询我的日记记录',
  '我这个月花了不少钱，好烦','帮我开发一个查询账单的功能','别查账，聊一下旅行','我今天没收入，有点难过',
  '查一下朋友的账单记录','删除我上月的账单','先不发送，离线查我的账本','不要联网，帮我查账','我的账单怎么导出？',
])('无权把这些问题交给查账模型 %s',q=>expect(ledgerRequest([user(q)],today)).toBeUndefined());

it('继承有界的上一轮查询，话题切换即中断，私人分析不进入普通上下文',()=>{
  const done={...last,ledgerAnalysis:true,plannedLedger:true};
  const old=[{...user(first),ledgerAnalysis:true,plannedLedger:true},done];
  for(const s of ['只看去年的','那平均间隔几天？','去掉最高的那次呢','把最贵的三次列出来','换成宠物洗澡呢？']){
    expect(ledgerRequest([...old,user(s)],today)?.context).toEqual([first]);
  }
  expect(ledgerRequest([...old,user('查一下明天的天气')],today)).toBeUndefined();
  expect(recentChatContext([...old,user('换个话题')])).toEqual([user('换个话题')]);
});

it.each(['DROP TABLE entries','[]','null','{"sql":"update entries"}',plan(),plan(sample,sample,sample,sample),
  plan({...sample,raw:'select'}),plan({...sample,from:'2026-02-30'}),plan({...sample,to:'2026-12-14'}),
  plan({...sample,to:'2024-01-01'}),plan({...sample,types:['settings']}),plan({...sample,groupBy:'note'}),
  plan({...sample,where:[{field:'merchant',op:'regex',values:['.*']}]}),plan({...sample,minFen:0.5}),
  plan({...sample,minFen:120,maxFen:1}),plan({...sample,limit:500000}),plan({...sample,limit:-1}),
  plan({...sample,where:[{field:'any',op:'contains',values:['']}]}),plan({...sample,order:'delete'}),
  plan({...sample,where:[{field:'lifeNotes',op:'equals',values:['foo']}]}),
  '{"queries":[{"__proto__":{},"types":["expense"]}]}',
])('拒绝未授权计划 %#',text=>expect(()=>parseQueries(text,today)).toThrow());

it('字段关联、同义词去重、平均间隔、净支出、月份和对比均在本机计算',async()=>{
  const before=await db.entries.toArray();
  const result=await executeQueries(parseQueries(plan(sample,{...sample,from:'2025-01-01',to:'2025-12-31'}),today));
  expect(result[0].summary).toMatchObject({count:4,expenseFen:10500,refundFen:500,averageGapDays:30,latest:'2026-04-01'});
  expect(result[0].summary.groups?.map(g=>g.key)).toEqual(['2026-01','2026-02','2026-03','2026-04']);
  expect(result[1].summary).toMatchObject({count:1,expenseFen:1200,averageGapDays:null});
  expect(result[0].rows.map(e=>e.id)).toEqual([4,3,7,2,1]);
  expect(JSON.stringify(result.map(r=>r.summary))).not.toMatch(/PRIVATE|merchantId|accountId|createdAt/);
  expect(await db.entries.toArray()).toEqual(before);
});

it('组合过滤、限定金额、排除词、按金额排行、转账借贷与收入各用独立口径',async()=>{
  const queries=parseQueries(plan({...sample,minFen:2000,maxFen:4500,limit:1,order:'largest',
    where:[...sample.where,{field:'account',op:'contains',values:['PRIVATE']},{field:'note',op:'excludes',values:['TAG']}]},
    {...sample,types:['loan','transfer','income']},{...sample,types:['refund'],where:[]}),today);
  const [first,mixed,refund]=await executeQueries(queries);
  expect(first.rows.map(e=>e.id)).toEqual([3]);
  expect(first.summary).toMatchObject({count:1,matched:2,expenseFen:3000});
  expect(mixed.summary).toMatchObject({expenseFen:0,incomeFen:1000,transferFen:9000,loanCount:1});
  expect(refund.summary.refundFen).toBe(500);
});

it('千问先收到字段定义和相邻用户问题，逐次同意后只发本机汇总，证据可以复核',async()=>{
  const network=vi.fn().mockResolvedValueOnce(json(tool(plan(sample)))).mockResolvedValueOnce(json({content:'平均间隔约 30 天。'}));
  vi.stubGlobal('fetch',network);
  const review=await start();
  expect(network).toHaveBeenCalledOnce();
  const body=JSON.parse(network.mock.calls[0][1].body);
  expect(body.tools[0].function.name).toBe('query_ledger');
  expect(JSON.stringify(body)).toContain(first);
  expect(JSON.stringify(body)).not.toMatch(/PRIVATE|10500|web_search|enable_search/);
  expect(body.tools[0].function.parameters.properties.queries.items.properties.where).toBeDefined();
  const grant=approveQuery(review,true);
  const answer=await finishQuery(grant,second,destination);
  expect(answer.reply).toContain('30 天');
  expect(network).toHaveBeenCalledTimes(2);
  const analysis=network.mock.calls[1][1].body;
  expect(analysis).toContain('10500');
  expect(analysis).not.toMatch(/PRIVATE|accountId|merchantId|web_search|enable_search|refundOfEntryId/);
  await expect(finishQuery(grant,second,destination)).rejects.toThrow();
  await checkEvidence(review,0,0);
  await db.entries.update(4,{amount:5000});
  await expect(checkEvidence(review,0,0)).rejects.toThrow(/变化/);
});

it('只看结果不发第二次请求，更改账单后拒绝回传，无法解析的工具不会执行',async()=>{
  const network=vi.fn().mockImplementation(async()=>json(tool(plan(sample))));
  vi.stubGlobal('fetch',network);
  const local=await finishQuery(approveQuery(await start(),false),second,destination);
  expect(local.reply).toContain('105.00');
  expect(network).toHaveBeenCalledOnce();
  const grant=approveQuery(await start(),true);
  await db.entries.update(1,{deletedAt:1});
  await expect(finishQuery(grant,second,destination)).rejects.toThrow(/变化/);
  expect(network).toHaveBeenCalledTimes(2);
  network.mockResolvedValueOnce(json(tool('{"sql":"SELECT * FROM entries"}')));
  await expect(start()).rejects.toThrow();
  expect(network).toHaveBeenCalledTimes(3);
});

it('本机核对卡标明命中来源，别名分组不把商家和备注发给模型',async()=>{
  const [result]=await executeQueries(parseQueries(plan({...sample,groupBy:'merchant'}),today));
  expect(result.rows.map(e=>e.label)).toEqual(['理发','山谷美发 PRIVATE_SHOP','关联原支出','剪发','PRIVATE_NOTE 剪头发']);
  expect(Object.values(result.labels)).toContain('山谷美发 PRIVATE_SHOP');
  expect(JSON.stringify(result.summary)).not.toMatch(/PRIVATE|山谷美发/);
});

it('按金额排除最高一笔、仅看周末、限制时间段都由查询参数决定',async()=>{
  const [exclude,weekends,nights]=await executeQueries(parseQueries(plan(
    {...sample,order:'largest',offset:1},{...sample,weekdays:[6,7]},{...sample,startHour:18,endHour:24}),today));
  expect(exclude.summary).toMatchObject({count:3,expenseFen:6000,matched:4});
  expect(weekends.summary).toMatchObject({count:2,expenseFen:4500});
  expect(nights.summary.matched).toBe(0);
  for(const args of [{weekdays:[0]},{startHour:20,endHour:6},{offset:100000},{endHour:25}]){
    expect(()=>parseQueries(plan({...sample,...args}),today)).toThrow();
  }
});

it('报销到账按实际日期统计，不用原支出日期，回收站和本期外到账不计入',async()=>{
  const extra={reimburseStatus:'done' as const,reimbursedAmount:1150,reimbursedAt:+new Date('2026-03-21T12:00:00'),reimburseAccountId:1};
  await db.entries.update(9,extra);
  await db.entries.update(5,extra);
  await setSetting('reimburse.countAsIncome',true);
  const [income,expense]=await executeQueries(parseQueries(plan({...sample,types:['income']},
    {...sample,from:'2025-01-01',to:'2025-12-31'}),today));
  expect(income.summary).toMatchObject({count:2,incomeFen:2150,reimbursementFen:1150});
  expect(expense.summary.expenseFen).toBe(1200);
  await setSetting('reimburse.countAsIncome',false);
  const [offset,refund]=await executeQueries(parseQueries(plan({...sample,from:'2025-01-01',to:'2025-12-31'},
    {...sample,types:['reimbursement']}),today));
  expect(offset.summary.expenseFen).toBe(50);
  expect(refund.summary).toMatchObject({count:1,incomeFen:0,reimbursementFen:1150});
});

it('接口切换、计划被改、停止操作时都不得外发汇总',async()=>{
  const network=vi.fn().mockImplementation(async()=>json(tool(plan(sample))));
  vi.stubGlobal('fetch',network);
  const review=await start();
  review.projection='替换';
  expect(()=>approveQuery(review,true)).toThrow();
  const stopped=approveQuery(await start(),true);
  const controller=new AbortController();controller.abort();
  await expect(finishQuery(stopped,second,destination,controller.signal)).rejects.toThrow();
  const changed=approveQuery(await start(),true);
  await setSetting('ai.model','different');
  await expect(finishQuery(changed,second,destination)).rejects.toThrow(/配置/);
  expect(network).toHaveBeenCalledTimes(3);
});

it('支持多条独立工具调用，同一轮统一校验再执行，混入其他工具时整轮拒绝',async()=>{
  const one=tool(plan(sample)).tool_calls[0], two={...tool(plan({...sample,from:'2025-01-01',to:'2025-12-31'})).tool_calls[0],id:'y'};
  const network=vi.fn().mockResolvedValueOnce(json({tool_calls:[one,two]}))
    .mockResolvedValueOnce(json({tool_calls:[one,{...two,function:{name:'query_diary',arguments:'{}'}}]}));
  vi.stubGlobal('fetch',network);
  expect((await start()).results.map(r=>r.summary.expenseFen)).toEqual([10500,1200]);
  await expect(start()).rejects.toThrow();
  expect(network).toHaveBeenCalledTimes(2);
});

it('规划器仅返回澄清时本机追问，不执行空范围，也不丢掉前一句',async()=>{
  const network=vi.fn().mockResolvedValueOnce(json({content:'{"clarify":true}'}));
  vi.stubGlobal('fetch',network);
  const review=await start();
  expect(review.results).toEqual([]);
  const answer=await finishQuery(approveQuery(review,true),second,destination);
  expect(answer.reply).toMatch(/查账/);
  expect(network).toHaveBeenCalledOnce();
});

it('模型只给普通拒答时，再用字段契约规划一次，不回传拒答或任何账单内容',async()=>{
  const network=vi.fn().mockResolvedValueOnce(json({content:'PRIVATE_DENIAL 我没有查看账单的接口。'}))
    .mockResolvedValueOnce(json({content:plan(sample)}));
  vi.stubGlobal('fetch',network);
  const review=await start();
  expect(review.results[0].summary.expenseFen).toBe(10500);
  expect(network).toHaveBeenCalledTimes(2);
  expect(network.mock.calls[1][1].body).not.toMatch(/PRIVATE|10500|web_search|enable_search/);
});

it('更正数据源可承接缺少账务词的提问，但不能把前一条陈述、记忆或照片送去规划',()=>{
  const original='我上次去剪头发是什么时候？';
  expect(ledgerRequest([user(original),last,user(second)],today)?.context).toEqual([original]);
  expect(ledgerRequest([user(original),{...last,memoryContext:true},user(second)],today)?.context).toEqual([]);
  expect(ledgerRequest([{...user(original),photoRefs:[1]},last,user(second)],today)?.context).toEqual([]);
  expect(ledgerRequest([user('我准备出门了'),last,user(second)],today)?.context).toEqual([]);
});

it.each(['查账：列出两次穿线之间的间隔','从拾光记账数据里把周六下午的高额交易筛出来','查账：周末的前五笔，排除出差'])('显式入口接受开放式指令 %s',q=>{
  expect(ledgerRequest([user(q)],today)?.question).toBe(q);
});
it.each(['帮我查2026年全国消费水平','我今天查了下账单，心情很差','查一下朋友的流水','这个耳机多少钱？','帮我看看怎么查我的账单'])('仅明确的私人请求允许查账 %s',q=>{
  expect(ledgerRequest([user(q)],today)).toBeUndefined();
});

it('同一次会话只继承上一轮生成的查询条件，不继承原始明细和结果',async()=>{
  const network=vi.fn().mockImplementation(async()=>json(tool(plan(sample))));
  vi.stubGlobal('fetch',network);
  const initial=await start();
  const previous=(await finishQuery(approveQuery(initial,false),second,destination)).queryResult;
  await prepareQuery({question:'去掉最高一笔呢？',context:[second],today},destination,new AbortController().signal,
    {previous});
  const payload=network.mock.calls[1][1].body;
  expect(JSON.parse(JSON.parse(payload).messages.at(-1).content).previousPlan[0].where).toEqual(sample.where);
  expect(payload).not.toMatch(/PRIVATE|10500|averageGapDays|refundOfEntryId/);
  await prepareQuery({question:'查账：看看健身花了多少',context:[],today},destination,new AbortController().signal,
    {previous});
  expect(JSON.parse(JSON.parse(network.mock.calls[2][1].body).messages.at(-1).content).previousPlan).toBeUndefined();
});

it('导入的负数退费参与冲减，不计作第二次消费',async()=>{
  await db.entries.put(e(30,'2026-04-05','理发',-250,{sourceAdjustment:{source:'wacai',rowNo:2}}));
  const [expenses,refunds]=await executeQueries(parseQueries(plan(sample,{...sample,types:['refund'],where:[]}),today));
  expect(expenses.summary).toMatchObject({count:4,expenseFen:10250,refundFen:750,averageGapDays:30});
  expect(refunds.summary).toMatchObject({count:2,expenseFen:0,refundFen:750});
});

it('整体收支图保留报表确认，带类别的图仍需规划',()=>{
  for(const chart of ['柱状图','折线图']) {
    expect(plainLedgerReport(`把我最近六个月收支画成${chart}`)).toBe(true);
    const filtered=`把我最近六个月餐饮支出画成${chart}`;
    expect(plainLedgerReport(filtered)).toBe(false);
    expect(ledgerRequest([user(filtered)],today)).toBeDefined();
  }
});
