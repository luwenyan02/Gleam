import 'fake-indexeddb/auto';
import {beforeEach,expect,it} from 'vitest';
import {db} from '../src/core/db';
import type {Entry} from '../src/core/types';
import {readTaskData,type TaskData} from '../src/core/repo/taskData';
import {recordFacts,verifiedText} from '../src/core/repo/agentFacts';
import {contextTools} from '../src/core/repo/agentContext';
import {trialFor} from '../src/core/repo/ledgerRecheck';
import type {TaskAnswer} from '../src/core/repo/taskAgent';
import {setSetting} from '../src/core/repo/settingsRepo';
import {assertMcpArgs} from '../src/core/mcpSchema';
import {ledgerFields} from '../src/core/repo/ledgerAnchors';

const target={baseUrl:'https://example.invalid',model:'offline'};
const signal=new AbortController().signal;
const query={from:'2025-04-01',to:'2025-04-30',types:['expense'],order:'oldest',analysis:'detail',where:[]};
const read=(...queries:object[])=>readTaskData('query_ledger',{queries:queries.length?queries:[query]},
  {today:'2025-05-01',question:'核对支出',context:[]},target,signal);
const at=(d:number)=>+new Date(2025,3,d,12);
function item(id:number,d:number,amount:number,extra:Partial<Entry>={}):Entry{
  return {id,createdAt:1,updatedAt:1,deletedAt:0,occurredAt:at(d),amount,type:'expense',
    reimburseStatus:'none',accountId:1,merchantId:1,note:'不发送的私有信息',...extra};
}
beforeEach(async()=>{
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',target.baseUrl);
  await setSetting('ai.model',target.model);
  await db.merchants.bulkAdd(['方形','三角'].map((name,i)=>({id:i+1,name,useCount:1,createdAt:1,updatedAt:1})));
  await db.entries.bulkAdd([
    item(321,3,4589),item(322,4,636,{refundFlag:true,refundOfEntryId:321}),
    item(323,6,1800,{reimburseStatus:'pending',merchantId:2}),
    item(324,7,135,{refundFlag:true,refundOfEntryId:321}),
    item(325,8,3604,{reimburseStatus:'done',reimbursedAmount:2500,reimbursedAt:at(31),reimburseAccountId:2}),
    item(326,9,151,{refundFlag:true,refundOfEntryId:123456}),
  ]);
});
const render=(r:TaskData,text:string,partial=false)=>verifiedText(text,recordFacts('E1',r),[r],'',true,
  [{content:r.payload,source:r.label,partial}]);
it('逐笔净额只关联本范围内的原单与退款，不能套用其他商户、未关联退款或错误日期',async()=>{
  const r=await read();
  const [{rows}]=r.payload as any[];
  expect(rows[0]).toMatchObject({amountFen:4589,netFen:3818});
  expect(rows[1].refundFor).toBe(1);
  expect(rows[3].refundFor).toBe(1);
  expect(rows[5].refundFor).toBeUndefined();
  expect(rows[2].netFen).toBeUndefined();
  expect(JSON.stringify(r.payload)).not.toMatch(/refundOfEntryId|123456|reimburseStatus|私有|reimbursedAt|accountId/);
  expect(render(r,'4月3日付45.89元。4月4日收到退款6.36元，4月7日收到退款1.35元，净支出38.18元。')).toBeDefined();
  for(const s of ['4月6日净支出38.18元','第3笔38.18元','三角38.18元','方形18元','第1笔36.67元','4月9日收到退款6.36元'])
    expect(render(r,s),s).toBeUndefined();
  expect(render(r,'第1笔净支出38.18元',true)).toBeUndefined();
  const recent=await read({...query,to:'2025-04-06'});
  expect((recent.payload as any[])[0].rows[0].netFen).toBe(3953);
  expect(render(recent,'净支出38.18元')).toBeUndefined();
});
it('有明确报销范围时保留状态与冲抵口径，不外发越期到账明细，不把报销状态当成到账证据',async()=>{
  const plan={...query,types:['expense','reimbursement']};
  const r=await read(plan);
  const [{rows}]=r.payload as any[];
  expect(rows[2].reimburseStatus).toBe('待报销');
  expect(rows[4]).toMatchObject({netFen:1104,reimburseStatus:'已报销'});
  expect(JSON.stringify(r.payload)).not.toMatch(/2025-05-01|reimbursedAt|2500|reimburseAccountId/);
  expect(render(r,'第5笔已报销，第3笔待报销。')).toBeDefined();
  expect(render(r,'第3笔已报销，第5笔待报销。')).toBeUndefined();
  expect(render(r,'三角已报销。')).toBeUndefined();
  expect(render(r,'三角待报销。')).toBeDefined();
  expect(render(r,'方形待报销。')).toBeUndefined();
  expect(render(r,'第3笔支出18元，待报销。')).toBeDefined();
  expect(render(r,'第3笔支出18元，已报销。')).toBeUndefined();
  expect(render(r,'三角18元，已报销。')).toBeUndefined();
  expect(render(r,'第5笔原支出11.04元。')).toBeUndefined();
  expect(render(r,'第5笔原支出36.04元。')).toBeDefined();
  expect(render(r,'第5笔已报销并已退款。')).toBeUndefined();
  expect(render(r,'第1笔已退款。')).toBeDefined();
  expect(render(r,'第3笔已退款。')).toBeUndefined();
  expect(render(r,'第5笔净支出36.04元')).toBeUndefined();
  expect(render(r,'第5笔净支出11.04元')).toBeDefined();
  expect(render(r,'第5笔报销到账25元')).toBeUndefined();
  expect(render(r,'第5笔已报销，净支出11.04元。')).toBeDefined();
  await setSetting('reimburse.countAsIncome',true);
  await expect(r.verify()).rejects.toThrow();
  const income=await read(plan);
  expect((income.payload as any[])[0].rows[4].netFen).toBeUndefined();
  expect(render(income,'净支出11.04元')).toBeUndefined();
  expect(render(income,'第5笔已冲抵报销')).toBeUndefined();
  const summary=await read({...plan,analysis:'summary'});
  expect(JSON.stringify(summary.payload)).not.toMatch(/reimburseStatus|netFen|报销/);
});
it('无指定范围的否定结论不能由单日或截断结果推出',async()=>{
  const r=await read({...query,from:'2025-04-06',to:'2025-04-06'});
  expect(render(r,'4月6日没有退款。')).toBeDefined();
  expect(render(r,'没有退款。')).toBeUndefined();
  expect(render(r,'4月7日没有退款。')).toBeUndefined();
  expect(render(r,'4月没有退款。')).toBeUndefined();
  expect(render(r,'4月6日没有报销到账。')).toBeUndefined();
  const events=await read({...query,types:['reimbursement']});
  expect(render(events,'4月没有报销到账。')).toBeDefined();
  expect(render(events,'4月没有退款。')).toBeUndefined();
  const cut=await read({...query,limit:1});
  expect(render(cut,'4月没有退款。')).toBeUndefined();
});
function trial(records:TaskData[]){
  const result:TaskAnswer={reply:'',steps:[],sources:[],records:[]};
  const ctx=contextTools([{question:'查账',answer:{...result,records}}],undefined,'version',async()=>true,'model',result);
  const tool=ctx.tools.find(t=>t.schema.function.name==='trial')!;
  return {result,tool,run:(args:object)=>tool.run({...args},signal,()=>false)};
}
it('试算一次选择多个原编号，关联退款随原单移除，只接受本机派生的原文，可恢复且不改变原记录',async()=>{
  const pristine=await db.entries.toArray(),base=await read(), a=trial([base]);
  const args={op:'exclude',indices:[1,5]};
  assertMcpArgs(a.tool.schema.function.parameters,args);
  const response=await a.run(args);
  expect(response).toHaveProperty('stop');
  const edited=a.result.records[0],state=trialFor(edited.ledger!)!;
  expect(state.rows[0].map(x=>x.excluded)).toEqual([true,true,false,true,true,false]);
  expect(edited.ledger!.results[0].summary.expenseFen).toBe(1649);
  expect((edited.payload as any[])[0].rows.map((r:any)=>r.number)).toEqual([3,6]);
  expect(verifiedText(edited.local,[],[edited],'',true,[])).toContain('16.49');
  expect(verifiedText(edited.local+'，另有300元',[],[edited],'',true,[])).toBeUndefined();
  const b=trial([edited]);
  await b.run({...args,op:'restore'});
  expect(b.result.records[0].ledger!.results).toEqual(base.ledger!.results);
  expect(edited.ledger!.results[0].summary.expenseFen).toBe(1649);
  expect(await db.entries.toArray()).toEqual(pristine);
});
it('试算遇到越界、冲突、复用旧编号或混入未展示的组应整组拒绝',async()=>{
  const r=await read(query,{...query,analysis:'summary'});
  const t=trial([r]);
  for(const args of [{indices:[1,2]},{group:1,indices:[]},{group:1,indices:[2,2]},{group:1,indices:[1,99]},
    {group:1,index:1,indices:[2]},{group:2,indices:[1,2]},{group:1,indices:[1,1.5]}]){
    await expect(t.run({op:'exclude',...args})).rejects.toThrow();
    expect(t.result.records).toEqual([]);
  }
  await db.entries.update(322,{amount:1});
  await expect(t.run({op:'exclude',indices:[1,2],group:1})).rejects.toThrow();
  expect(t.result.records).toEqual([]);
});

it('同一投影可贡献多条独立金额，金额重述、零占位、未授权字段不增加覆盖',async()=>{
  const r=await read();
  const content=r.payload as unknown[];
  expect(ledgerFields(content,'第1笔45.89元，净支出38.18元').size).toBe(2);
  expect(ledgerFields(content,'第1笔45.89元、45.89元、转账0元、报销25元').size).toBe(1);
  expect(ledgerFields(content,'245.89元、38.18万元、45.89分').size).toBe(0);
});

it('未更改原件而替换了投影的关联指针或净额，也必须中止复用',async()=>{
  const record=await read();
  const [{rows}]=record.payload as any[];
  rows[1].refundFor=3;
  rows[0].netFen=4000;
  await expect(record.verify()).rejects.toThrow();
});

it('试算沿用原编号，退款和原单的关联编号不会转成压缩后的行号',async()=>{
  const base=await read(),t=trial([base]);
  await t.run({op:'exclude',index:3});
  const [{rows}]=t.result.records[0].payload as any[];
  expect(rows[2]).toMatchObject({number:4,refundFor:1,amountFen:135});
});
