import 'fake-indexeddb/auto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import type { Entry, LifeChatMessage } from '../src/core/types';
import { ledgerRequest, parseQueries } from '../src/core/ledgerPlan';
import { setSetting } from '../src/core/repo/settingsRepo';
import { secretStore } from '../src/core/secretStore';
import { approveQuery, prepareQuery, finishQuery } from '../src/core/repo/ledgerPlanner';
import { evidencePreview, parseDecisions } from '../src/core/ledgerEvidence';
import { recentChatContext } from '../src/core/lifeChatContext';

const now='2026-11-30';
const target={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
const first='理发记录呢。';
const next='分析下这些数据里面，有不是理发的数据吧？';
const original:LifeChatMessage[]=[{role:'user',content:first,plannedLedger:true,ledgerAnalysis:true},
  {role:'assistant',content:'PRIVATE_PREVIOUS',plannedLedger:true,ledgerAnalysis:true}];
const ask=(question:string)=>ledgerRequest([...original,{role:'user',content:question}],now)!;
const initial={question:first,context:[],today:now};
const stamp={createdAt:4,updatedAt:4};
const plan={from:'all',to:now,types:['expense'],where:[{field:'any',op:'contains',values:['美发','沙龙','剪发']} ]};
const json=(message:unknown)=>new Response(JSON.stringify({choices:[{message}]}),{headers:{'Content-Type':'application/json'}});
const tool=(q:unknown)=>json({role:'assistant',tool_calls:[{id:'plan',type:'function',function:{
  name:'query_ledger',arguments:JSON.stringify({queries:[q]})}}]});
const entry=(id:number,patch:Partial<Entry>={}):Entry=>({
  ...stamp,id,type:'expense',accountId:2,categoryId:5,deletedAt:0,amount:1800,
  occurredAt:+new Date('2026-11-20T09:05:00')-id*86400000,reimburseStatus:'none',...patch,
});
const start=()=>prepareQuery(initial,target,new AbortController().signal);
const audit=async()=>{
  const previous=(await finishQuery(approveQuery(await start(),false),first,target)).queryResult;
  return prepareQuery(ask(next),target,new AbortController().signal,{previous});
};
const network=vi.fn();
function verdicts(groups:{key:string;snippet?:string}[]){
  return {items:groups.map(g=>({key:g.key,...(g.snippet?.includes('虾馆')?{verdict:'exclude',reason:'店名跨词命中，分类为餐饮'}:
    g.snippet?.includes('待定')?{verdict:'unsure',reason:'用途不明'}:{verdict:'keep'})}))};
}
beforeEach(async()=>{
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',target.baseUrl);await setSetting('ai.model',target.model);
  await secretStore.set('ai.apiKey','synthetic-only');
  await db.accounts.put({...stamp,id:2,name:'PRIVATE_CARD',balance:1000,group:'cash',countInNetWorth:true,sortOrder:1,hidden:false});
  await db.categories.bulkPut([{...stamp,id:5,name:'美发服务',kind:'expense',icon:'',sortOrder:0},
    {...stamp,id:6,name:'餐饮',kind:'expense',icon:'',sortOrder:1}]);
  await db.entries.bulkPut([
    ...Array.from({length:140},(_,i)=>entry(i+1,{note:'PRIVATE_UNMATCHED'})),
    entry(141,{note:'沙龙待定 13800001234；收付款人：PRIVATE_PERSON',categoryId:6}),
    entry(142,{note:'小长沙龙虾馆；收付款人：PRIVATE_PERSON',categoryId:6,amount:5500}),
    entry(143,{note:'小长沙龙虾馆；收付款人：PRIVATE_PERSON',categoryId:6,amount:7900}),
    entry(144,{note:'美发 PRIVATE_DELETED',deletedAt:1}),entry(145,{note:'PRIVATE_OUTSIDE',categoryId:6}),
  ]);
  network.mockReset().mockImplementation(async(_:unknown,init:RequestInit)=>{
    const data=JSON.parse(String(init.body));
    if(data.tools) return tool(plan);
    const content=JSON.parse(data.messages.at(-1).content);
    return json({content:content.groups?JSON.stringify(verdicts(content.groups)):'已按明细核对。'});
  });
  vi.stubGlobal('fetch',network);
});
afterEach(async()=>{vi.unstubAllGlobals();await secretStore.remove('ai.apiKey');});

it('简短记录问题和指代上一轮的语义复核承接账本，换话题不带出账本',()=>{
  expect(ledgerRequest([{role:'user',content:first}],now)?.question).toBe(first);
  for(const q of [next,'这里面有混进别的消费吗','刚才的结果有没有误匹配','哪些有可能不属于这类？','逐条核对这批结果']){
    expect(ask(q)?.context).toEqual([first]);
  }
  expect(ask('列一下这些记录的日期和商家')?.context).toEqual([first]);
  expect(ask('我不是很开心')).toBeUndefined();
  expect(ask('换个话题，查一下天气')).toBeUndefined();
  expect(ask('不用联网，别发送明细')).toBeUndefined();
  expect(recentChatContext([...original,{role:'user',content:'聊点别的'}])).toHaveLength(1);
});
it('规划器能建议复核和明细，未授权不会改变发送范围',async()=>{
  for(const analysis of ['audit','detail']){
    expect(parseQueries(JSON.stringify({queries:[{...plan,analysis}]}),now)[0].analysis).toBe(analysis);
  }
  expect(()=>parseQueries(JSON.stringify({queries:[{...plan,analysis:'dump'}]}),now)).toThrow();
  network.mockResolvedValueOnce(tool({...plan,analysis:'detail'}));
  const review=await start();
  expect(review.suggested).toBe('detail');
  await finishQuery(approveQuery(review,true),first,target);
  expect(network.mock.calls[1][1].body).not.toMatch(/虾馆|PRIVATE|snippet/);
});
it('原样继承 143 笔，末尾误匹配不漏，模型只看合并线索，手机试算且不改账',async()=>{
  const before=await db.entries.toArray();
  const review=await audit();
  expect(network).toHaveBeenCalledOnce();
  expect(review.suggested).toBe('audit');
  expect(review.results[0].rows).toHaveLength(143);
  const preview=evidencePreview(review,'audit');
  expect(preview.bodies).toHaveLength(1);
  const body=JSON.parse(preview.bodies[0]);
  expect(body.groups).toHaveLength(3);
  expect(body.groups.find((g:any)=>g.snippet?.includes('虾馆'))).toMatchObject({count:2,category:'餐饮',term:'沙龙'});
  expect(preview.bodies[0]).not.toMatch(/PRIVATE|13800001234|5500|7900|occurredAt|amountFen|accountId|merchantId|2026-11-20/);
  const answer=await finishQuery(approveQuery(review,true,'audit'),next,target);
  const sent=JSON.parse(network.mock.calls[1][1].body);
  expect(network.mock.calls[1][1].redirect).toBe('error');
  expect(sent.messages.at(-1).content).toEqual(preview.bodies[0]);
  expect(JSON.stringify(sent)).not.toMatch(/web_search|enable_search|PRIVATE|13800001234/);
  expect(answer.reply).toContain('2 笔');
  expect(answer.reply).toContain('134.00');
  expect(answer.reply).toContain('141 笔');
  expect(answer.reply).toContain('2,538.00');
  expect(answer.reply).toContain('1 笔待核实');
  expect(answer.reply).not.toContain('虾馆');
  expect(answer.queryResult.audit?.[0].rows[142].verdict).toBe('exclude');
  expect(await db.entries.toArray()).toEqual(before);
});

it('按明细分析只发本次核对的有限字段，预览与实际请求一致，不能重放',async()=>{
  const review=await start();
  const preview=evidencePreview(review,'detail');
  const content=JSON.parse(preview.bodies[0]);
  expect(content.queries[0].rows).toHaveLength(143);
  expect(content.queries[0].rows[142]).toMatchObject({amountFen:7900,category:'餐饮',snippet:'小长沙龙虾馆'});
  expect(preview.bodies[0]).not.toMatch(/PRIVATE|13800001234|accountId|createdAt|updatedAt|entryId|收付款人/);
  const grant=approveQuery(review,true,'detail');
  expect((await finishQuery(grant,first,target)).reply).toContain('按明细');
  expect(JSON.parse(network.mock.calls[1][1].body).messages.at(-1).content).toBe(preview.bodies[0]);
  await expect(finishQuery(grant,first,target)).rejects.toThrow();
});

it('只看本机、关闭、切换模型与复核前改动末页记录均不会上传',async()=>{
  const review=await audit();
  await finishQuery(approveQuery(review,false,'audit'),next,target);
  expect(network).toHaveBeenCalledOnce();
  const grant=approveQuery(await audit(),true,'audit');
  await db.entries.update(143,{note:'小长沙龙虾馆分店'});
  await expect(finishQuery(grant,next,target)).rejects.toThrow(/变化/);
  expect(network).toHaveBeenCalledTimes(2);
  const changed=approveQuery(await audit(),true,'detail');
  await setSetting('ai.model','changed');
  await expect(finishQuery(changed,next,target)).rejects.toThrow(/配置/);
  expect(network).toHaveBeenCalledTimes(3);
});
it('预览后伪造数据、未知编号、重复编号或非法结论都不能影响重算',async()=>{
  const review=await start();
  review.results[0].rows[0].clue.category='替换';
  expect(()=>approveQuery(review,true,'detail')).toThrow();
  const valid={key:'E1',verdict:'exclude',reason:'用途不同'};
  for(const items of [[valid,valid],[{...valid,key:'E0'}],[{...valid,verdict:'delete'}],[{...valid,amount:100}],[]]){
    expect(()=>parseDecisions(JSON.stringify({items}),['E1'])).toThrow();
  }
  expect(()=>parseDecisions(JSON.stringify({items:[valid]}),['E1','E2'])).toThrow();
});
it('分批复核不能遗漏或重复编号，按选中样本重算且关联退款一起抵扣',async()=>{
  await db.entries.update(1,{note:'小长沙龙虾馆',categoryId:6,amount:6000});
  await db.entries.bulkPut([entry(201,{refundFlag:true,refundOfEntryId:1,categoryId:6,amount:1500}),
    ...Array.from({length:60},(_,i)=>entry(i+220,{note:'剪发 '+String.fromCharCode(i+65)}))]);
  const review=await audit();
  const preview=evidencePreview(review,'audit');
  expect(preview.bodies.length).toBeGreaterThan(1);
  const answer=await finishQuery(approveQuery(review,true,'audit'),next,target);
  expect(answer.queryResult.audit?.[0].adjusted).toMatchObject({count:200,expenseFen:360000,refundFen:0});
  expect(network.mock.calls.slice(1).map(call=>JSON.parse(call[1].body).messages.at(-1).content)).toEqual(preview.bodies);
});
it('模型返回范围外的结果时不虚构排除结论',async()=>{
  const grant=approveQuery(await audit(),true,'audit');
  network.mockResolvedValueOnce(json({content:'{"items":[{"key":"other","verdict":"exclude","reason":"bad"}]}'}));
  const reply=await finishQuery(grant,next,target);
  expect(reply.queryResult.audit).toBeUndefined();
  expect(reply.queryResult.sentMode).toBe('audit');
  expect(reply.reply).toContain('未完成');
  expect(reply.reply).not.toContain('若排除');
});

it('反复切换分析方式仍保留最初问题，最多三句，不发历史答复',async()=>{
  const history=structuredClone(original);
  let previous=(await finishQuery(approveQuery(await start(),false),first,target)).queryResult;
  for(const question of [next,'列一下这些记录的日期和商家','复核刚才这些记录','逐条看看这些记录','复核这批结果']){
    const prompt:LifeChatMessage={role:'user',content:question};
    const request=ledgerRequest([...history,prompt],now)!;
    const review=await prepareQuery(request,target,new AbortController().signal,{previous});
    expect(review.reused).toBe(true);
    expect(review.request.context).toContain(first);
    expect(review.request.context.length).toBeLessThanOrEqual(3);
    expect(evidencePreview(review,'audit').bodies[0]).not.toContain('PRIVATE');
    previous=(await finishQuery(approveQuery(review,false),question,target)).queryResult;
    history.push({...prompt,ledgerAnalysis:true,plannedLedger:true},original[1]);
  }
  expect(network).toHaveBeenCalledOnce();
});
it('超出上限时不截断后发送，汇总与本机查看仍可用',async()=>{
  await db.entries.bulkPut(Array.from({length:58},(_,i)=>entry(220+i)));
  const medium=await start();
  expect(()=>evidencePreview(medium,'detail')).toThrow('200 条');
  expect(evidencePreview(medium,'audit').size).toBe(201);
  await db.entries.bulkPut(Array.from({length:100},(_,i)=>entry(400+i)));
  const review=await start();
  expect(review.results[0].rows).toHaveLength(300);
  expect(JSON.parse(evidencePreview(review,'summary').bodies[0]).queries[0].summary.count).toBe(301);
  expect(()=>evidencePreview(review,'audit')).toThrow('300 条');
  expect((await finishQuery(approveQuery(review,false,'audit'),first,target)).reply).toContain('301 笔');
  expect(network).toHaveBeenCalledTimes(2);
});
it('分批复核中途账目有变化，后续批次不再发送',async()=>{
  await db.entries.bulkPut(Array.from({length:60},(_,i)=>entry(i+220,{note:'剪发 '+String.fromCharCode(65+i)})));
  const review=await audit();
  expect(evidencePreview(review,'audit').bodies.length).toBeGreaterThan(1);
  network.mockImplementationOnce(async(_:unknown,init:RequestInit)=>{
    const body=JSON.parse(JSON.parse(String(init.body)).messages.at(-1).content);
    await db.entries.update(143,{amount:9900});
    return json({content:JSON.stringify(verdicts(body.groups))});
  });
  await expect(finishQuery(approveQuery(review,true,'audit'),next,target)).rejects.toThrow(/变化/);
  expect(network).toHaveBeenCalledTimes(2);
});
