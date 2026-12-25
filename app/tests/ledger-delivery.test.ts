import 'fake-indexeddb/auto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { setSetting } from '../src/core/repo/settingsRepo';
import { setActiveAiKey } from '../src/core/repo/aiProviderRepo';
import { setNativeTools } from '../src/core/aiChatOptions';
import { getExtensions } from '../src/core/repo/extensionRepo';
import { runPersonalTask, type ReviewRequest } from '../src/core/repo/taskAgent';
import { approveQuery, finishQuery, prepareQuery, type QueryReview } from '../src/core/repo/ledgerPlanner';
import { type DeliveryRecord, deliveryOnStop, formatDeliveryStatus, formatTurnDeliverySummary, ledgerDelivery } from '../src/core/deliveryState';
import { queryResultsHtml } from '../src/features/life/ledgerQueryView';
import { recheck } from '../src/core/repo/ledgerRecheck';
import { createLiteTools, createToolsContext } from '../src/core/agentLite/tools';
import type { LiteReviewPackage } from '../src/core/agentLite/loop';
import { queryEvidence } from '../src/features/life/lifeChatSession';

const destination = { baseUrl: 'https://delivery.example.invalid/v1', model: 'test' };
const request = { question: '查看账单', today: '2026-04-10', context: [] };
const stamp = { createdAt: 2, updatedAt: 2 };
const entry = (id:number,day:number) => ({
  ...stamp,id,accountId:1,categoryId:2,amount:1000+id,note:'样本'+id,
  type:'expense' as const,occurredAt:+new Date(2026,3,day,12),deletedAt:0,reimburseStatus:'none' as const,
});
const plan = (day:number,analysis='detail') => ({
  from:'2026-04-0'+day,to:'2026-04-0'+day,types:['expense'],where:[],groupBy:'none',analysis,
});
const ok = (content:string) => Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]});
const ask = (...queries:object[]) => ok(JSON.stringify({name:'query_ledger',args:{queries}}));
const network = vi.fn();
const task = async (signal:AbortSignal,confirm=async(_info:ReviewRequest)=> 'yes' as 'yes'|'no') => runPersonalTask({
  ...request, destination, signal, assets:await getExtensions(), auto:false,
  origin:async()=>false, check:async()=>{}, confirm,
});
const card = (review:QueryReview) => {
  const message = {role:'assistant' as const,content:'结果'};
  queryEvidence.set(message,review);
  return Array.from(queryResultsHtml(message,0,false,true).matchAll(/data-delivery-status>([^<]+)/g),m=>m[1]);
};

beforeEach(async()=>{
  network.mockReset();
  vi.stubGlobal('fetch',network);
  await db.delete(); await db.open();
  await setSetting('life.aiEnabled',true);
  await setSetting('ai.baseUrl',destination.baseUrl);
  await setSetting('ai.model',destination.model);
  await setActiveAiKey('fictional-test-token');
  setNativeTools(destination,false);
  await db.accounts.add({...stamp,id:1,name:'日常',balance:0,group:'cash',sortOrder:1,hidden:false,countInNetWorth:true});
  await db.categories.add({...stamp,id:2,name:'购物',kind:'expense',icon:'',sortOrder:1});
  await db.entries.bulkAdd([entry(1,1),entry(2,2),entry(3,2)]);
});
afterEach(()=>{vi.unstubAllGlobals();});

it('按实际投影区分纯文字、逐笔和因超限回退的汇总，不保留任何原文',()=>{
  const record = ledgerDelivery('账单','目标',{groups:[
    {rows:[{merchant:'商户甲'}]},{rows:[{amountFen:0},{amountFen:-100}]},{summary:{matched:51}},
  ]});
  expect(record).toMatchObject({level:'detail',detailCount:2,phase:'confirmed'});
  expect(JSON.stringify(record)).not.toContain('商户甲');
  record.phase='delivered';
  expect(formatDeliveryStatus(record,0)).toBe('已发送匹配线索');
  expect(formatDeliveryStatus(record,1)).toBe('已发送 2 笔明细');
  expect(formatDeliveryStatus(record,2)).toBe('已发送汇总，未发送逐笔明细');
});

it('综合任务同次混合查询按组呈现真实数量、线索和空结果',async()=>{
  network.mockResolvedValueOnce(ask(plan(2),plan(1,'audit'),plan(3))).mockResolvedValueOnce(ok('完成。'));
  const answer = await task(new AbortController().signal);
  const review = answer.records[0].ledger!;
  expect(review.sentMode).toBe('detail');
  expect(card(review)).toEqual(['已发送 2 笔明细','已发送匹配线索','已发送空结果，未发送逐笔明细']);
});

it('同轮后续查询仅本机时保留早先外发状态',async()=>{
  network.mockResolvedValueOnce(ask(plan(1))).mockResolvedValueOnce(ask(plan(2)));
  let results=0;
  const answer=await task(new AbortController().signal,async info=>info.kind==='result'&&++results===2?'no':'yes');
  expect(network).toHaveBeenCalledTimes(2);
  expect(formatTurnDeliverySummary(answer.deliveryRecords!)).toMatch(/已发送 1 笔明细.*仅在本机/);
});

it('兼容协议收到服务错误后保持已尝试，停止提示不含用户资料',async()=>{
  network.mockResolvedValueOnce(ask(plan(2))).mockResolvedValueOnce(new Response('',{status:503}));
  const {signal}=new AbortController();
  const answer=await task(signal);
  const review=answer.records[0].ledger!;
  expect(review.sentMode).toBeUndefined();
  expect(card(review)).toEqual(['已尝试发送，送达情况未知']);
  expect(deliveryOnStop(signal)).toContain('送达情况未知');
  expect(deliveryOnStop(new AbortController().signal)).toBe('');
});

it('条件查账逐笔数量按组独立记录，空组不借用其他组的发送数量',async()=>{
  network.mockResolvedValueOnce(ok(JSON.stringify({queries:[plan(1),plan(2),plan(3)]}))).mockResolvedValueOnce(ok('完成。'));
  const {signal}=new AbortController();
  const review=await prepareQuery(request,destination,signal);
  const result=await finishQuery(approveQuery(review,true,'detail'),request.question,destination,signal);
  expect(card(result.queryResult)).toEqual(['已发送 1 笔明细','已发送 2 笔明细','已发送空结果，未发送逐笔明细']);
});

it('复核线索分批发送，第二批中断不覆盖先前成功或未尝试批次',async()=>{
  const rows=Array.from({length:105},(_,i)=>({...entry(i+10,3),merchantId:i+1}));
  await db.merchants.bulkAdd(rows.map(({merchantId:id})=>({...stamp,id,name:'商店'+id,useCount:1})));
  await db.entries.bulkAdd(rows);
  network.mockResolvedValueOnce(ok(JSON.stringify({queries:[plan(3,'audit')]})))
    .mockImplementationOnce(async(_,init)=>{
      const {groups}=JSON.parse(JSON.parse(init.body).messages.at(-1).content);
      return ok(JSON.stringify({items:groups.map(({key}:{key:string})=>({key,verdict:'keep'}))}));
    }).mockRejectedValueOnce(new TypeError('interrupted'));
  const {signal}=new AbortController();
  const review=await prepareQuery(request,destination,signal);
  const result=await finishQuery(approveQuery(review,true,'audit'),request.question,destination,signal);
  expect(result.queryResult.sentMode).toBeUndefined();
  expect(card(result.queryResult)[0]).toMatch(/已发送 50 组.*50 组.*送达情况未知.*5 组.*未发送/);
  expect(network).toHaveBeenCalledTimes(3);
});

it('同轮多次试算各自沿用本组最近的状态，保留其他组原回执',async()=>{
  network.mockResolvedValueOnce(ok(JSON.stringify({queries:[plan(1),plan(2),plan(3)]}))).mockResolvedValueOnce(ok('完成。'));
  const {signal}=new AbortController();
  const review=await prepareQuery(request,destination,signal);
  const {queryResult}=await finishQuery(approveQuery(review,true,'detail'),request.question,destination,signal);
  const earlier=await recheck(queryResult);
  earlier.delivery={label:'试算一',groupIndex:0,level:'local',phase:'local-only'};
  const later=await recheck(earlier);
  later.delivery={label:'试算二',groupIndex:1,level:'detail',phase:'attempted',detailCount:2};
  expect(card(later)).toEqual(['本次结果仅在本机查看','已尝试发送，送达情况未知','已发送空结果，未发送逐笔明细']);
  expect(card(queryResult)[0]).toBe('已发送 1 笔明细');
});

const diary={id:5,...stamp,deletedAt:0,kind:'diary' as const,title:'花市散步随想笔记',body:'虚构的清早',occurredAt:+new Date(2026,3,2,9)};
const linked={from:'all',to:request.today,mode:'linked',sources:['diary','ledger'],terms:['花市']};
it('生活检索里，精简结果含日记和关联金额时如实提示',async()=>{
  await db.lifeNotes.add(diary);
  await db.entries.update(1,{lifeNoteId:5});
  const deliveries:DeliveryRecord[]=[];
  const ctx=createToolsContext({...request,destination,onDelivery:d=>deliveries.push(d)});
  const life=createLiteTools(ctx).find(t=>t.schema.function.name==='query_life')!;
  const pkg=await life.run(linked,new AbortController().signal) as LiteReviewPackage;
  const option=pkg.options[0];
  expect(JSON.stringify(option.payload)).toContain('"amountFen":1001');
  expect(option.fieldSummary).toContain('日记摘录、1 笔账单金额');
  pkg.onApproved!(option);
  expect(formatDeliveryStatus({...deliveries[0],phase:'delivered'})).toBe('已发送所选资料，含日记摘录、1 笔账单金额');
});

it.each([true,false])('综合任务多步工具历史不重发已单独核准的日记和详细金额，原生协议 %s',async native=>{
  setNativeTools(destination,native);
  await db.lifeNotes.add(diary);
  await db.entries.update(1,{lifeNoteId:5});
  const offer=(id:string,name:string,args:object)=>native
    ?Response.json({choices:[{message:{role:'assistant',tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'}]})
    :ok(JSON.stringify({name,args}));
  network.mockResolvedValueOnce(offer('a','query_life',linked))
    .mockResolvedValueOnce(offer('b','query_ledger',{queries:[plan(2)]}))
    .mockResolvedValueOnce(offer('c','query_habits',{from:'all',to:request.today,terms:[]}))
    .mockResolvedValueOnce(ok('完成。'));
  const answer=await task(new AbortController().signal);
  const observations=network.mock.calls.map(([,init])=>JSON.parse(init.body).messages.slice(2).map((m:{content:string})=>m.content).join(' '));
  expect(observations).toHaveLength(4);
  expect(observations[1]).toContain('花市散步');
  expect(observations[1]).toContain('"amountFen":1001');
  expect(observations[2]).not.toMatch(/花市散步|"amountFen":1001/);
  expect(observations[2]).toContain('"amountFen":1003');
  expect(observations[3]).not.toMatch(/花市散步|amountFen|10\.01|10\.03/);
  expect(observations[3]).toContain('withheld');
  expect(formatTurnDeliverySummary(answer.deliveryRecords!)).toContain('日记摘录、1 笔账单金额');
});
