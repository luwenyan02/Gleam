import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../src/core/db';
import type { Entry } from '../src/core/types';
import type { LedgerPlan } from '../src/core/ledgerPlan';
import { executeQueries } from '../src/core/repo/ledgerExecutor';
import { checkEvidence, type QueryReview } from '../src/core/repo/ledgerPlanner';
import { recheck, trialFor, recheckIntent, trialSummary, originalEntry } from '../src/core/repo/ledgerRecheck';
import { setSetting } from '../src/core/repo/settingsRepo';
import { setKeepsakeFlag } from '../src/core/repo/keepsakeRepo';

const stamp={createdAt:123,updatedAt:456};
const entry=(id:number,date:string,amount:number,extra:Partial<Entry>={}):Entry=>({
  ...stamp,id,amount,occurredAt:+new Date(date+'T18:00:00'),deletedAt:0,reimburseStatus:'none',
  type:'expense',categoryId:1,accountId:1,...extra,
});
const plan=(extra:Partial<LedgerPlan>={}):LedgerPlan=>({
  from:'2026-09-01',to:'2026-11-30',types:['expense'],where:[],groupBy:'month',order:'newest',...extra,
});
async function review(plans=[plan()]):Promise<QueryReview>{
  return {request:{question:'查账',today:'2026-12-13',context:[]},plans,results:await executeQueries(plans),
    destination:{baseUrl:'https://example.invalid',model:'synthetic'},suggested:'summary',projection:'',reused:false};
}
beforeEach(async()=>{
  await db.delete();await db.open();
  await db.categories.add({...stamp,id:1,name:'手作',kind:'expense',icon:'',sortOrder:1});
  await db.merchants.add({...stamp,id:1,name:'山河木铺',useCount:1});
  await db.entries.bulkPut([
    entry(1,'2026-09-06',9001),entry(2,'2026-10-18',12000),entry(3,'2026-10-19',2000,{refundFlag:true,refundOfEntryId:2}),
    entry(4,'2026-11-15',9000),entry(5,'2026-11-20',16800,{note:'代付'}),
    entry(6,'2026-11-27',6000,{merchantId:1,categoryId:undefined}),
  ]);
});

it('按原编号连同关联退款一起排除，重算明细、分组与图表，保留之前的试算和原账',async()=>{
  const before=await db.entries.toArray();
  const base=await review();
  const first=await recheck(base,{op:'exclude',index:0});
  const second=await recheck(first,{op:'exclude',index:1});
  expect(second.results[0].summary.expenseFen).toBe(28001);
  expect(second.results[0].insights!.trend.map(t=>t.value)).toEqual([9001,10000,9000]);
  const third=await recheck(second,{op:'exclude',index:4});
  expect(third.results[0].summary).toMatchObject({count:2,expenseFen:18001,refundFen:0});
  expect(third.results[0].summary.groups?.map(t=>t.expenseFen)).toEqual([9001,9000]);
  expect(third.results[0].insights!.breakdown[0].value).toBe(18001);
  expect(trialFor(third)?.rows[0].map(r=>r.excluded)).toEqual([true,true,false,true,true,false]);
  await expect(checkEvidence(third,0,0)).resolves.toBe(4);
  await expect(originalEntry(third,0,0)).resolves.toBe(6);
  const restored=await recheck(third,{op:'restore',index:3});
  expect(restored.results[0].summary.expenseFen).toBe(28001);
  expect((await recheck(restored,{op:'reset'})).results[0].summary).toEqual(base.results[0].summary);
  expect(second.results[0].summary.expenseFen).toBe(28001);
  expect(await db.entries.toArray()).toEqual(before);
});

it('超出线索上限的原件也能复核，已排除原件被编辑时停止，不能把新账单当成旧依据',async()=>{
  await db.entries.bulkPut(Array.from({length:300},(_,i)=>entry(100+i,'2026-11-28',1)));
  const base=await review();
  const edited=await recheck(base,{op:'exclude',index:304});
  expect(edited.results[0].summary.expenseFen).toBe(base.results[0].summary.expenseFen-10000);
  expect(trialFor(edited)!.rows[0]).toHaveLength(306);
  await db.entries.update(2,{updatedAt:999});
  await expect(recheck(edited,{op:'reset'})).rejects.toThrow(/变化/);
  await expect(originalEntry(edited,0,304)).rejects.toThrow(/变化/);
  await expect(checkEvidence(edited,0,0)).rejects.toThrow(/变化/);
});

it('主题复核单列仅命中商户的疑点、相同日同金额、代付，打卡与提及互不冒充，也不把缴费当作参与',async()=>{
  await db.entries.add(entry(7,'2026-11-15',9000));
  await db.habits.add({...stamp,id:1,name:'手作',sortOrder:1});
  await db.habitChecks.add({...stamp,habitId:1,day:'2026-11-15',checkAt:1});
  await db.lifeNotes.bulkPut([1,2].map(id=>({...stamp,id,occurredAt:+new Date(2026,10,15+id),kind:'diary' as const,body:'手作',deletedAt:0})));
  await setKeepsakeFlag(['diary:2:123'],'hidden',true);
  const base=await review([plan({records:true,types:['expense','income','transfer','loan'],where:[{field:'any',op:'contains',values:['手作','木铺']}]})]);
  const edited=await recheck(base,{op:'exclude',index:2});
  const result=edited.results[0], rows=trialFor(edited)!.rows[0];
  expect(result.summary.recordDays).toMatchObject({habit:1,diary:1});
  expect(result.insights?.trend.map(t=>t.value)).toEqual([9001,10000,31800]);
  expect(rows[0].reason).toContain('商家');
  expect(rows[1].reason).toContain('代付');
  expect(rows[2].reason).toContain('同日');
  expect(trialSummary(edited,0)).toContain('打卡 1 天');
  expect(trialSummary(edited,0)).toContain('日记提及 1 天');
  expect(trialSummary(edited,0)).toContain('付款');
});

it('按原账身份合并跨组冲回、报销，保留取样顺序，不补位',async()=>{
  await db.entries.update(2,{reimburseStatus:'done',reimbursedAmount:2500,reimburseAccountId:1,reimbursedAt:+new Date(2026,10,4)});
  const first=await review([plan({order:'largest',limit:2})]);
  expect(first.results[0].summary.expenseFen).toBe(16800+7500);
  const one=await recheck(first,{op:'exclude',index:1});
  expect(one.results[0].summary.expenseFen).toBe(16800);
  await setSetting('reimburse.countAsIncome',true);
  const groups=await review([plan({to:'2026-10-31'}),plan({from:'2026-11-01',types:['income']})]);
  const adjusted=await recheck(groups,{op:'exclude',group:0,index:1});
  expect(adjusted.results[0].summary.expenseFen).toBe(9001);
  expect(adjusted.results[1].summary.incomeFen).toBe(0);
});

it('复核追问绑定编号，遇见歧义不猜测，不截获语义分析和新查询',async()=>{
  expect(recheckIntent('这些里面有没有算错的？')).toEqual({op:'inspect'});
  expect(recheckIntent('把第2笔排除，再算一遍')).toMatchObject({op:'exclude',index:1});
  expect(recheckIntent('恢复第十二笔')).toMatchObject({op:'restore',index:11});
  expect(recheckIntent('第一组第3笔不算')).toMatchObject({op:'exclude',group:0,index:2});
  expect(recheckIntent('复核刚才这些记录，哪些可能和原本要查的项目无关？')).toBeUndefined();
  expect(recheckIntent('这份数学作业有没有算错')).toBeUndefined();
  expect(recheckIntent('不要排除第二笔')).toBeUndefined();
  expect(recheckIntent('这笔不算')).toEqual({op:'inspect'});
  const base=await review();
  await expect(recheck(base,{op:'exclude',index:99})).rejects.toThrow(/编号/);
  const c=new AbortController();c.abort();
  await expect(recheck(base,{op:'inspect'},c.signal)).rejects.toThrow();
});

it('复核本机查找严格跟随已核对的命中及顺序，不能扩大到整月',async()=>{
  const {lookupLedgerEntries}=await import('../src/core/repo/ledgerLookup');
  const {fromLookup}=await import('../src/core/repo/ledgerRecheck');
  const lookup=await lookupLedgerEntries({keyword:'手作',from:+new Date(2026,9,1),to:+new Date(2026,11,1),type:'expense'});
  const check=await recheck(await fromLookup(lookup));
  expect(trialFor(check)!.rows[0].map(r=>r.id)).toEqual(lookup.hits.map(h=>h.id));
  expect(check.results[0].summary.expenseFen).toBe(35800);
  await db.entries.update(5,{categoryId:undefined});
  await expect(recheck(check,{op:'reset'})).rejects.toThrow(/变化/);
});

it('用户改选过的报表按实际确认的期间复核，原账变化后不重新猜选范围',async()=>{
  const {getLifeLedgerReview}=await import('../src/core/repo/lifeLedgerContextRepo');
  const {fromReport}=await import('../src/core/repo/ledgerRecheck');
  const source={review:await getLifeLedgerReview('看我的消费',{month:'2026-10',period:'calendar',includeIncome:false}),
    destination:{model:'synthetic',baseUrl:'https://example.invalid'}};
  const result=await recheck(await fromReport(source));
  expect(result.results[0].summary.expenseFen).toBe(10000);
  await db.entries.update(3,{amount:1});
  await expect(fromReport(source)).rejects.toThrow(/变化/);
});

it('活动复核把打卡与有日期的相关心愿体验按天去重，排除消费不删体验，隐藏后不再使用',async()=>{
  const visitId='8c221e6b-d824-4ad0-bbda-bbc320cc8633',wishId='576c4276-22de-4e02-b7e9-4b3952155126';
  const wish={id:wishId,...stamp,title:'学手作',category:'其他',who:'',note:'',planned:false,archived:false,bills:[],
    visits:[{id:visitId,markedAt:100,date:'2026-10-18',text:'上课',free:false,bills:[{id:2,createdAt:123}]}]};
  await db.settings.put({key:'life.wishes',updatedAt:456,value:[wish]});
  await db.habits.add({...stamp,id:1,name:'手作',sortOrder:1});
  for(const day of ['2026-09-06','2026-10-18']){
    await db.habitChecks.add({...stamp,habitId:1,day,checkAt:1});
  }
  const base=await review([plan({records:true,where:[{field:'any',op:'contains',values:['手作']}]})]);
  const edited=await recheck(base,{op:'exclude',index:3});
  expect(trialFor(edited)!.rows[0][3].evidence).toContain('心愿');
  expect(trialSummary(edited,0)).toContain('去重后 2 天');
  expect(trialSummary(edited,0)).toContain('分布在 2 个月');
  await setKeepsakeFlag(['wish:'+wishId+':123:'+visitId],'hidden',true);
  const fresh=await recheck(base);
  expect(trialFor(fresh)!.rows[0][3].evidence??'').not.toContain('心愿');
});

it('「这笔不算」只绑定刚核对过的当前卡片原件，不跨卡继承、过期或凭空猜编号',async()=>{
  const {focusTrialEntry,focusedEdit}=await import('../src/core/repo/ledgerRecheck');
  const base=await review(), trial=await recheck(base);
  expect(focusedEdit(trial,'这笔不算')).toBeUndefined();
  focusTrialEntry(trial,3,1000);
  expect(focusedEdit(trial,'这笔不算',2000)).toEqual({op:'exclude',group:0,index:3});
  expect(focusedEdit(trial,'这笔不算',151000)).toBeUndefined();
  expect(focusedEdit(base,'这笔不算',2000)).toBeUndefined();
  expect(focusedEdit(trial,'这笔算错了',2000)).toBeUndefined();
});

it('单查退款时原支出未命中，独立排除每笔部分退款',async()=>{
  await db.entries.add(entry(7,'2026-11-24',500,{refundFlag:true,refundOfEntryId:2}));
  const base=await review([plan({types:['refund']})]);
  expect((await recheck(base,{op:'exclude',index:0})).results[0].summary.refundFen).toBe(2000);
});

it('复核后转查关联生活记录，只传给本机仍在试算范围的原件，模型不符时拒绝',async()=>{
  const {readTaskLedger,verifiedBillScope}=await import('../src/core/repo/ledgerPlanner');
  const {secretStore}=await import('../src/core/secretStore');
  const source=await review();
  await setSetting('ai.baseUrl',source.destination.baseUrl);await setSetting('ai.model',source.destination.model);
  await secretStore.set('ai.apiKey','synthetic-only');
  try{
    const signal = new AbortController().signal;
    const {queryResult}=await readTaskLedger(source.request,JSON.stringify({queries:source.plans}),source.destination,signal);
    const edited=await recheck(queryResult,{op:'exclude',index:3});
    const context=await verifiedBillScope(edited,source.destination,signal);
    expect(context.ids.sort()).toEqual([1,4,5,6]);
    await expect(verifiedBillScope(edited,{...source.destination,model:'changed'},signal)).rejects.toThrow();
  }finally{await secretStore.remove('ai.apiKey');}
});

it('只有消费没有体验或打卡，明确说明无法确认是否参加，不能把付款日当做参与日',async()=>{
  const base=await review([plan({records:true,where:[{field:'any',op:'contains',values:['手作']}]})]);
  const edited=await recheck(base);
  expect(trialSummary(edited,0)).toContain('无法确认是否参加');
});
