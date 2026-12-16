import 'fake-indexeddb/auto';
import {beforeEach,expect,it} from 'vitest';
import {db} from '../src/core/db';
import type {LedgerPlan} from '../src/core/ledgerPlan';
import type {Entry} from '../src/core/types';
import {executeQueries} from '../src/core/repo/ledgerExecutor';
import {setSetting} from '../src/core/repo/settingsRepo';
import {readTaskData} from '../src/core/repo/taskData';

const day='2026-05-13';
const plan:LedgerPlan={from:day,to:day,types:['expense'],groupBy:'note',where:[],order:'newest'};
const entry=(id:number,note:string,amount:number,extra:Partial<Entry>={}):Entry=>({
  id,createdAt:1,updatedAt:1,deletedAt:0,accountId:1,occurredAt:+new Date(day+'T12:00:00'),
  type:'expense',reimburseStatus:'none',note,amount,...extra,
});
beforeEach(async()=>{await db.delete();await db.open();});

it('净支出中关联退款随选中原单的备注分组，独立退款和单查退款保留自己的备注',async()=>{
  await db.entries.bulkAdd([
    entry(1,'木工',2000),entry(2,'退料',500,{refundFlag:true,refundOfEntryId:1}),
    entry(3,'返款',120,{refundFlag:true}),entry(4,'木工',300),
  ]);
  const [expense,refund]=await executeQueries([plan,{...plan,types:['refund']}]);
  const groups=(r:typeof expense)=>Object.fromEntries(r.summary.groups!.map(g=>[r.labels[g.key],g]));
  expect(expense.summary).toMatchObject({expenseFen:1680,groupCount:2});
  expect(groups(expense)).toMatchObject({'木工':{expenseFen:1800,refundFen:500,count:2},'返款':{expenseFen:-120}});
  expect(groups(refund)).toMatchObject({'退料':{refundFen:500},'返款':{refundFen:120}});
  expect(JSON.stringify(expense.summary)).not.toMatch(/木工|退料|返款/);
  expect((await db.entries.get(2))?.note).toBe('退料');
});

it('空备注与占位文案同名的真实备注各自汇总，并在本机显示不同标签',async()=>{
  await db.entries.bulkAdd([entry(1,'',100),entry(2,'无备注',300),entry(3,'  ',50),entry(4,'「无备注」',200)]);
  const [result]=await executeQueries([plan]);
  expect(result.summary.groups?.map(g=>g.expenseFen)).toEqual([300,200,150]);
  expect(new Set(Object.values(result.labels)).size).toBe(3);
  expect(JSON.stringify(result.summary)).not.toContain('无备注');
});

it('未指定商家与同名商家不同组，普通引号名称按原文显示',async()=>{
  await db.merchants.bulkAdd(['未指定','「陶器」'].map((name,i)=>({id:i+1,name,createdAt:1,updatedAt:1,useCount:1})));
  await db.entries.bulkAdd([entry(1,'',100),entry(2,'',300,{merchantId:1}),entry(3,'',200,{merchantId:2})]);
  const [r]=await executeQueries([{...plan,groupBy:'merchant'}]);
  expect(r.summary.groupCount).toBe(3);
  expect(new Set(Object.values(r.labels)).size).toBe(3);
  expect(Object.values(r.labels)).toContain('「陶器」');
  expect(r.insights?.breakdown).toHaveLength(3);
});

it('本机汇总覆盖所有分组，超出展示上限的组数标在任务载荷中',async()=>{
  const dest={baseUrl:'https://example.invalid',model:'synthetic'};
  await setSetting('ai.baseUrl',dest.baseUrl);await setSetting('ai.model',dest.model);
  await db.entries.bulkAdd(Array.from({length:26},(_,i)=>entry(i+1,'项目'+i,i+1)));
  const request={today:day,question:'按备注汇总支出',context:[]};
  const {payload}=await readTaskData('query_ledger',{queries:[plan]},request,dest,new AbortController().signal);
  expect(payload).toMatchObject([{expenseFen:351,groupCount:26,omitted:2,groups:expect.any(Array)}]);
  expect(JSON.stringify(payload)).not.toContain('项目');
  await db.entries.bulkDelete([25,26]);
  const [complete]=await executeQueries([plan]);
  expect(complete.summary.groups).toHaveLength(24);
  expect(complete.summary).not.toHaveProperty('omitted');
});

it('跨月分组在模型未能总结时仍保留实际分项和区间',async()=>{
  const {briefResults}=await import('../src/core/repo/taskSummary');
  const dest={baseUrl:'https://example.invalid',model:'synthetic'};
  await setSetting('ai.baseUrl',dest.baseUrl);await setSetting('ai.model',dest.model);
  await db.entries.bulkAdd([entry(1,'分组甲',625),entry(2,'分组乙',1340,{occurredAt:+new Date('2026-04-30T12:00:00')})]);
  const request={today:day,question:'列出分月支出',context:[]};
  const record=await readTaskData('query_ledger',{queries:[{...plan,from:'2026-04-22',groupBy:'month'}]},request,dest,new AbortController().signal);
  const text=briefResults([{source:'账本',content:record.payload}],[record]);
  expect(text).toContain('2026-04-22');
  expect(text).toMatch(/2026-04 .*13\.40 元[\s\S]*2026-05 .*6\.25 元/);
  expect(text).not.toMatch(/分组甲|分组乙/);
});
