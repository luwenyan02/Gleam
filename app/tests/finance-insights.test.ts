import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../src/core/db';
import type { Entry } from '../src/core/types';
import type { LedgerPlan } from '../src/core/ledgerPlan';
import { executeQueries } from '../src/core/repo/ledgerExecutor';
import { checkEvidence, type QueryReview } from '../src/core/repo/ledgerPlanner';
import { setSetting } from '../src/core/repo/settingsRepo';

const stamp={createdAt:123,updatedAt:456};
const entry=(id:number,date:string,amount:number,extra:Partial<Entry>={}):Entry=>({
  ...stamp,id,amount,occurredAt:+new Date(date+'T18:00:00'),deletedAt:0,reimburseStatus:'none',
  type:'expense',categoryId:1,accountId:1,note:'PRIVATE_NOTE',...extra,
});
const plan=(extra:Partial<LedgerPlan>={}):LedgerPlan=>({
  from:'2026-10-01',to:'2026-11-30',types:['expense'],where:[],groupBy:'none',order:'newest',...extra,
});
const oct=plan({to:'2026-10-31'}),nov=plan({from:'2026-11-01'});
const seed=()=>db.entries.bulkPut([
  ...Array.from({length:5},(_,i)=>entry(i+1,'2026-10-08',1000)),
  ...Array.from({length:5},(_,i)=>entry(i+6,'2026-11-09',800)),
  entry(11,'2026-11-11',20000,{categoryId:2}),
]);

beforeEach(async()=>{
  await db.delete();
  await db.open();
  await db.categories.bulkPut(['PRIVATE_A','PRIVATE_B'].map((name,i)=>({
    ...stamp,id:i+1,name,kind:'expense' as const,icon:'',sortOrder:i,
  })));
  await db.accounts.put({...stamp,id:1,name:'PRIVATE_ACCOUNT',balance:10000000,group:'cash',sortOrder:1,hidden:false,countInNetWorth:true});
  await setSetting('reimburse.countAsIncome',false);
});

it('未指定分组时自动按月份和分类分析，差额来自两期原账，汇总不增加本地明细或名称',async()=>{
  await seed();
  const [r]=await executeQueries([plan()]);
  const a=r.insights!;
  expect(a).toMatchObject({metric:'净支出',unit:'fen',period:'month',dimension:'分类'});
  expect(a.trend.map(g=>[g.label,g.value])).toEqual([['2026-10',5000],['2026-11',24000]]);
  expect(a.breakdown.map(g=>[g.label,g.value])).toEqual([['PRIVATE_B',20000],['PRIVATE_A',9000]]);
  const change=a.comparison!;
  expect(change).toMatchObject({previousQuery:0,previous:{label:'2026-10',value:5000},current:{label:'2026-11',value:24000},delta:19000});
  expect(change.contributions.map(g=>[g.label,g.value,g.rows.length,g.previousRows.length]))
    .toEqual([['PRIVATE_B',20000,1,0],['PRIVATE_A',-1000,5,5]]);
  expect(change.contributions.reduce((sum,g)=>sum+g.value,0)).toBe(change.delta);
  expect(a.anomalies).toHaveLength(2);
  expect(a.anomalies.some(g=>g.reason.includes('中位数')&&g.value===20000&&a.rows[g.rows[0]].id===11)).toBe(true);
  expect(a.anomalies.some(g=>g.reason.includes('上期')&&g.value===24000&&g.rows.length===6)).toBe(true);
  expect(r.summary.comparison).toMatchObject({metric:'净支出',previous:5000,current:24000,delta:19000});
  expect(JSON.stringify(r.summary)).not.toMatch(/PRIVATE|rows|createdAt|updatedAt|anomalies|contributions|note|accountId/);
});

it('查询顺序颠倒、排除同一分类后仍按时间递增比较，明细指向正确的查询组',async()=>{
  await seed();
  const where:LedgerPlan['where']=[{field:'category',op:'excludes',values:['PRIVATE_B']}];
  const [current,previous]=await executeQueries([{...nov,where},{...oct,where}]);
  const change=current.insights!.comparison!;
  expect(change).toMatchObject({previousQuery:1,current:{value:4000},previous:{value:5000},delta:-1000});
  expect(change.contributions[0].previousRows.map(i=>previous.insights!.rows[i].id)).toEqual([5,4,3,2,1]);
  expect(previous.insights!.comparison).toBeUndefined();
  expect(current.insights!.anomalies).toEqual([]);
});

it('完整样本独立于核对证据和已展示分组上限，第 301 笔可下钻并参与大额提示',async()=>{
  await db.entries.bulkPut([entry(1,'2026-10-01',100003,{categoryId:2}),
    ...Array.from({length:300},(_,i)=>entry(i+2,'2026-11-'+String(i%30+1).padStart(2,'0'),101))]);
  const plans=[plan({groupBy:'day'})];
  const [r]=await executeQueries(plans);
  expect(r.rows).toHaveLength(300);
  expect(r.summary.groups).toHaveLength(24);
  const a=r.insights!;
  expect(a.rows).toHaveLength(301);
  expect(a.rows[300]).toMatchObject({id:1,date:'2026-10-01',amount:100003,createdAt:123,updatedAt:456,kind:'支出'});
  expect(a.trend[0]).toMatchObject({label:'2026-10-01',value:100003,rows:[300]});
  expect(a.trend.reduce((sum,g)=>sum+g.value,0)).toBe(130303);
  expect(a.breakdown.find(g=>g.label==='PRIVATE_B')?.rows).toEqual([300]);
  expect(a.anomalies[0]).toMatchObject({value:100003,rows:[300]});
  expect(JSON.stringify(a)).not.toContain('PRIVATE_NOTE');
  const review:QueryReview={request:{question:'查支出',today:plans[0].to,context:[]},plans,results:[r],
    destination:{baseUrl:'https://example.invalid',model:'synthetic'},suggested:'summary',projection:'',reused:false};
  await expect(checkEvidence(review,0,300)).resolves.toBe(1);
  await expect(checkEvidence(review,0,301)).rejects.toThrow(/变化/);
  await db.entries.update(1,{updatedAt:777});
  await expect(checkEvidence(review,0,300)).rejects.toThrow(/变化/);
});

it('月内截至日只和上月同期比较，跨夏令时仍按本地自然日，不用整月代替同期',async()=>{
  await db.entries.bulkPut([entry(1,'2026-10-13',500),entry(2,'2026-10-14',5000),entry(3,'2026-11-13',600)]);
  const [r]=await executeQueries([plan({to:'2026-11-13'})]);
  const a=r.insights!;
  expect(a.trend.map(t=>t.value)).toEqual([5500,600]);
  expect(a.comparison).toMatchObject({previous:{value:500,rows:[2]},current:{value:600,rows:[0]},delta:100});
  expect(a.comparison!.previous.label).toContain('10-13');
  expect(a.comparison!.current.label).toContain('11-13');
  expect(a.anomalies).toEqual([]);
});

it.each([
  {minFen:10},{weekdays:[1,3,4]},{endHour:19},{limit:3},{offset:1},{types:['income']},
  {where:[{field:'category',op:'excludes',values:['PRIVATE_B']}]},
  {to:'2026-11-13'},{from:'2026-10-10'},
] as Partial<LedgerPlan>[])('不同范围、筛选条件或取样口径不作涨跌判断 %#',async(extra)=>{
  await seed();
  const results=await executeQueries([oct,{...nov,...extra}]);
  for(const r of results) expect(r.insights?.comparison).toBeUndefined();
});

it('报销冲抵和退款按账本净额分组，大额提示不把全额退款当成净支出',async()=>{
  await db.entries.bulkPut([
    ...Array.from({length:5},(_,i)=>entry(i+1,'2026-10-01',103)),
    entry(6,'2026-10-02',10000),entry(7,'2026-10-03',10000,{refundFlag:true,refundOfEntryId:6}),
    entry(8,'2026-10-04',12000,{reimburseStatus:'done',reimbursedAmount:11999,
      reimbursedAt:+new Date('2026-11-05T10:00:00'),reimburseAccountId:1}),
    entry(9,'2026-10-05',-11,{sourceAdjustment:{source:'wacai',rowNo:99}}),
  ]);
  const [offset,refund,paid]=await executeQueries([oct,plan({types:['refund']}),plan({types:['reimbursement']})]);
  expect(offset.insights!.breakdown[0].value).toBe(505);
  expect(offset.insights!.trend.find(t=>t.label==='2026-10-03')?.value).toBe(-10000);
  expect(offset.insights!.anomalies).toEqual([]);
  expect(refund.insights).toMatchObject({metric:'退款',breakdown:[{value:10011}]});
  expect(paid.insights).toMatchObject({metric:'报销到账',breakdown:[{value:11999}],rows:[{date:'2026-11-05',id:8}]});
  await setSetting('reimburse.countAsIncome',true);
  const [expense,income]=await executeQueries([oct,plan({types:['income']})]);
  expect(expense.insights!.breakdown[0].value).toBe(12504);
  expect(income.insights!.breakdown[0].value).toBe(11999);
  expect(income.insights!.rows[0].date).toBe('2026-11-05');
});

it('转账、借贷各自计金额，混合查询只数笔数，指定维度沿用本地名称，少样本谨慎提示',async()=>{
  await db.entries.bulkPut([entry(1,'2026-10-13',1000,{type:'transfer'}),
    entry(2,'2026-10-14',2000,{type:'loan',loanKind:'lend'}),entry(3,'2026-11-13',600)]);
  const [transfer,loan,mixed]=await executeQueries([plan({types:['transfer']}),plan({types:['loan']}),
    plan({types:['transfer','loan','expense'],groupBy:'account'})]);
  expect(transfer.insights).toMatchObject({metric:'转账',breakdown:[{value:1000}]});
  expect(loan.insights).toMatchObject({metric:'借贷',breakdown:[{value:2000}]});
  expect(mixed.insights).toMatchObject({unit:'count',dimension:'账户',breakdown:[{label:'PRIVATE_ACCOUNT',value:3}],anomalies:[]});
});

it('只有记录查询或空查询时不附财务明细',async()=>{
  const [empty]=await executeQueries([plan()]);
  expect(empty.insights).toBeUndefined();
  await seed();
  const [records]=await executeQueries([plan({records:true,where:[{field:'any',op:'contains',values:['PRIVATE']}],groupBy:'month'})]);
  expect(records.insights).toBeUndefined();
});

it('同口径既有去年同期也有上一月时，以最近一组为准，改变展示顺序不影响基准',async()=>{
  await seed();
  await db.entries.put(entry(91,'2025-11-20',99999));
  const lastYear=plan({from:'2025-11-01',to:'2025-11-30'});
  for(const plans of [[lastYear,oct,nov],[oct,lastYear,nov]]){
    const [,,result]=await executeQueries(plans);
    expect(result.insights?.comparison?.previousQuery).toBe(plans.indexOf(oct));
    expect(result.summary.comparison?.delta).toBe(19000);
  }
});

it('未要求逐日分组时，自动对比不能额外外发单笔日期与金额',async()=>{
  await db.entries.bulkPut([entry(1,'2026-10-01',555),entry(2,'2026-10-30',999),entry(3,'2026-10-31',1000)]);
  const [r]=await executeQueries([oct]);
  expect(r.insights?.comparison?.delta).toBe(1);
  expect(r.summary.comparison).toBeUndefined();
  expect(JSON.stringify(r.summary)).not.toContain('2026-10-30');
  const [explicit]=await executeQueries([{...oct,groupBy:'day'}]);
  expect(explicit.summary.comparison?.delta).toBe(1);
});

it('临时截至日限定前期，原账及对应退款一起核对，取样后不推算异常和涨跌',async()=>{
  await seed();
  await db.entries.bulkPut([
    entry(12,'2026-11-15',2000,{refundFlag:true,refundOfEntryId:11,categoryId:2}),
    entry(13,'2026-10-13',500),
  ]);
  const [r]=await executeQueries([plan({groupBy:'month',to:'2026-11-10'})]);
  expect(r.insights!.comparison?.previous.value).toBe(5000);
  const [all]=await executeQueries([plan()]);
  const anomaly=all.insights!.anomalies.find(a=>a.reason.includes('中位数'))!;
  expect(anomaly.value).toBe(18000);
  expect(anomaly.rows.map(i=>all.insights!.rows[i].id)).toEqual([12,11]);
  const [limited]=await executeQueries([plan({limit:8,order:'largest'})]);
  expect(limited.insights!.anomalies).toHaveLength(0);
  expect(limited.insights!.comparison).toBeUndefined();
  expect(limited.insights!.trend.reduce((sum,g)=>sum+g.value,0)).toBe(limited.summary.expenseFen);
});

it('年度对比按年初至同一天计算，缺失的闰日不越界至三月',async()=>{
  await db.entries.bulkPut([entry(1,'2023-02-12',500),entry(2,'2023-03-01',501),entry(3,'2024-02-12',700)]);
  const year=plan({groupBy:'year',from:'2023-01-01',to:'2024-02-28'});
  const [valid]=await executeQueries([year]);
  const [leap]=await executeQueries([{...year,to:'2024-02-29'}]);
  expect(valid.insights?.comparison?.delta).toBe(200);
  expect(leap.insights?.comparison).toBeUndefined();
});

it('近四个月单列尚未结束的月份，排除一个分类后仍比较相邻完整月',async()=>{
  await db.entries.bulkPut([
    entry(1,'2026-09-01',300000),entry(2,'2026-09-14',20000,{categoryId:2}),
    entry(3,'2026-10-03',320000),entry(4,'2026-10-12',40000,{categoryId:2}),
    entry(5,'2026-11-02',300000),entry(6,'2026-11-17',210000,{categoryId:2}),
    entry(7,'2026-12-02',130000),entry(8,'2026-12-13',15000,{categoryId:2}),
  ]);
  const q=plan({groupBy:'month',from:'2026-09-01',to:'2026-12-13'});
  const [all]=await executeQueries([q]);
  const [reduced]=await executeQueries([{...q,where:[{field:'category',op:'excludes',values:['PRIVATE_B']}]}]);
  expect(all.insights!.trend.map(g=>g.value)).toEqual([320000,360000,510000,145000]);
  expect(reduced.insights!.trend.map(g=>g.value)).toEqual([300000,320000,300000,130000]);
  expect(all.insights!.trend.at(-1)!.label).toMatch(/2026-12.*至13日/);
  expect(all.summary.comparison).toMatchObject({previousPeriod:'2026-10',currentPeriod:'2026-11',delta:150000});
  expect(reduced.summary.comparison).toMatchObject({previous:320000,current:300000,delta:-20000});
  expect(all.insights!.comparison!.contributions.map(g=>g.value)).toEqual([170000,-20000]);
  expect(reduced.insights!.comparison!.contributions[0].rows.map(i=>reduced.insights!.rows[i].id)).toEqual([5]);
});

it('原支出被明确排除后，缺少分类的关联退款不能独自冲减其他支出',async()=>{
  await db.entries.bulkPut([
    entry(1,'2026-10-10',5000),entry(2,'2026-10-14',6000,{categoryId:2,note:'OTHER'}),
    entry(3,'2026-11-04',1000,{categoryId:undefined,refundFlag:true,refundOfEntryId:2}),
    entry(4,'2026-11-05',4000),entry(5,'2026-11-08',-101,{sourceAdjustment:{source:'wacai',rowNo:9}}),
  ]);
  const where:LedgerPlan['where']=[{field:'category',op:'excludes',values:['PRIVATE_B']}];
  const [full,excluded,notes]=await executeQueries([plan(),plan({where}),
    plan({where:[{field:'note',op:'excludes',values:['OTHER']}]})]);
  expect(full.summary).toMatchObject({count:3,expenseFen:13899,refundFen:1101});
  for(const r of [excluded,notes]){
    expect(r.summary).toMatchObject({count:2,expenseFen:8899,refundFen:101});
    expect(r.insights!.trend.map(g=>g.value)).toEqual([5000,3899]);
    expect(r.insights!.rows.map(e=>e.id)).toEqual([5,4,1]);
  }
  const [prior,otherMonth,refunds]=await executeQueries([{...oct,where},{...nov,where},plan({types:['refund'],where})]);
  expect(prior.summary.expenseFen).toBe(5000);
  expect(otherMonth.summary.expenseFen).toBe(2899);
  expect(refunds.summary.refundFen).toBe(1101);
});
