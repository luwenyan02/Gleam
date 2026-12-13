import 'fake-indexeddb/auto';
import { it,expect,vi,afterEach } from 'vitest';
import { db } from '../src/core/db';
import { ledgerRequest } from '../src/core/ledgerPlan';
import { setSetting } from '../src/core/repo/settingsRepo';
import { getLifeLedgerReview } from '../src/core/repo/lifeLedgerContextRepo';
import { secretStore } from '../src/core/secretStore';
import { prepareQuery } from '../src/core/repo/ledgerPlanner';
const target={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
afterEach(async()=>{vi.unstubAllGlobals();await secretStore.remove('ai.apiKey');});
it('周期报表追问按用户实际选定而非原话中的范围继续，完整月对比可排除任意类别',async()=>{
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',target.baseUrl);await setSetting('ai.model',target.model);
  await secretStore.set('ai.apiKey','synthetic-test');
  const stamp={createdAt:1,updatedAt:1};
  await db.categories.bulkPut(['其他','旅行'].map((name,i)=>({...stamp,id:i+1,kind:'expense' as const,name,sortOrder:1,icon:''})));
  const data=[[3000,200],[3200,400],[3000,2100],[1300,150]];
  await db.entries.bulkAdd(data.flatMap((month,m)=>month.map((value,j)=>({...stamp,id:2*m+j+1,amount:value*100,
    type:'expense' as const,accountId:1,reimburseStatus:'none' as const,deletedAt:0,categoryId:j+1,
    occurredAt:+new Date(2026,m+8,4,12)}))));
  const original='帮我分析一下我最近六个月的财务情况',today='2026-12-13';
  const review=await getLifeLedgerReview(original,{month:'2026-12',period:'calendar',includeIncome:false,analysis:'window',months:4,through:today});
  const request=ledgerRequest([{role:'user',content:original,ledgerAnalysis:true},{role:'assistant',content:'PRIVATE_OLD',ledgerAnalysis:true},
    {role:'user',content:'剔除旅行还涨吗？'}],today)!;
  const mock=vi.fn().mockImplementation(async()=>new Response(JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[
    {id:'turn',type:'function',function:{name:'query_ledger',arguments:JSON.stringify({queries:[{inherit:1,andWhere:[{field:'category',op:'excludes',values:['旅行']}]}]})}},
  ]}}]}),{headers:{'Content-Type':'application/json'}}));
  vi.stubGlobal('fetch',mock);
  const next=await prepareQuery(request,target,new AbortController().signal,{report:{review,destination:target}});
  expect(next.plans[0]).toMatchObject({from:'2026-09-01',to:today,types:['expense'],groupBy:'month'});
  expect(next.results[0].summary.comparison).toMatchObject({previous:320000,current:300000,delta:-20000});
  const body=JSON.parse(mock.mock.calls[0][1].body);
  expect(body.messages.at(-1).content).not.toMatch(/PRIVATE_OLD|210000|300000|categories/);
  await expect(prepareQuery(request,target,new AbortController().signal,{report:{review,destination:{...target,model:'other'}}})).rejects.toThrow();
});
