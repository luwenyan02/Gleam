import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { secretStore } from '../src/core/secretStore';
import { setSetting } from '../src/core/repo/settingsRepo';
import { continueLifeChat } from '../src/core/repo/lifeAiRepo';
import { approveLifeLedgerReview, getLifeLedgerReview, type LifeLedgerReview } from '../src/core/repo/lifeLedgerContextRepo';
import { runToolAgent } from '../src/core/agentHarness';

const destination = { baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max' };
const text = '帮我分析一下我最近4个月的财务情况。';
let review:LifeLedgerReview;
const call = (name:string,args:unknown={},id='c1') => ({id,type:'function',function:{ name,arguments:JSON.stringify(args) }});
const tool = (name:string,args:unknown={},id='c1') => ({role:'assistant',content:null,tool_calls:[call(name,args,id)]});
const json = (message:unknown) => new Response(JSON.stringify({choices:[{message}]}),{headers:{'Content-Type':'application/json'}});
const confirm = () => approveLifeLedgerReview(review,destination,{agent:true});
const send = (ledgerGrant = confirm(),signal?:AbortSignal,onAgentStep = vi.fn()) => continueLifeChat({
  ledgerGrant,expectedDestination:destination,body:'', signal,onAgentStep,onDelta:vi.fn(),
  messages:[{role:'user',content:'上一次没有授权的消息'},{role:'user',content:text}],
});

beforeEach(async()=>{
  await db.delete(); await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl); await setSetting('ai.model',destination.model);
  await secretStore.set('ai.apiKey','synthetic-ledger-key');
  for (const month of [8,9,10,11,12]) await db.entries.add({id:month,type:'expense',occurredAt:new Date(2026,month-1,4).getTime(),
    createdAt:1,updatedAt:1,deletedAt:0,amount:month*100,note:'私人原始备注',reimburseStatus:'none'});
  review = await getLifeLedgerReview(text,{month:'2026-12',analysis:'window',period:'calendar',months:4,through:'2026-12-13',includeIncome:false});
});
afterEach(async()=>{vi.unstubAllGlobals(); vi.useRealTimers(); await secretStore.remove('ai.apiKey');});

it('千问按需先查逐月，再选一个月看分类，只有汇总可以离开本机',async()=>{
  const steps=vi.fn();
  const network=vi.fn()
    .mockResolvedValueOnce(json(tool('ledger_months')))
    .mockResolvedValueOnce(json(tool('ledger_categories',{month:'2026-11'},'c2')))
    .mockResolvedValueOnce(json({content:'11月的净支出为11元。'}));
  vi.stubGlobal('fetch',network);
  const grant=confirm();
  expect((await send(grant,undefined,steps)).reply).toContain('11元');
  expect(steps.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(network).toHaveBeenCalledTimes(3);
  const requests=network.mock.calls.map(([url,init])=>{
    expect(url).toBe(destination.baseUrl+'/chat/completions');
    expect(init.body).not.toMatch(/enable_search|web_search|上一次没有授权|私人原始备注|2026-08|accountId|商家名|synthetic-ledger-key/);
    return JSON.parse(init.body);
  });
  expect(requests[0].messages).toHaveLength(2);
  expect(requests[0].messages[1].content).not.toContain('expenseFen');
  expect(requests[1].messages.at(-1).tool_call_id).toBe('c1');
  expect(JSON.parse(requests[1].messages.at(-1).content).map((r:any)=>r.expenseFen)).toEqual([900,1000,1100,1200]);
  expect(requests[2].messages.at(-1).tool_call_id).toBe('c2');
  expect(JSON.parse(requests[2].messages.at(-1).content).categories[0].expenseFen).toBe(1100);
  await expect(send(grant)).rejects.toThrow(/重新确认/);
  expect(network).toHaveBeenCalledTimes(3);
});

it.each([tool('ledger_categories',{month:'2026-08'}),tool('ledger_categories',{month:'2026-12',rows:true}),
  tool('ledger_months',{includeIncome:true}),tool('read_notes'),tool('delete_bill'),tool('__proto__'),
  {tool_calls:[call('ledger_months'),call('ledger_months')]},
  {tool_calls:[{...call('ledger_months'),function:{name:'ledger_months',arguments:'bad'}}]},
])('拒绝未注册、重复、越权和格式错误的调用，不追发数据 %#', async message=>{
  const network=vi.fn().mockResolvedValueOnce(json(message));
  vi.stubGlobal('fetch',network);
  await expect(send()).rejects.toThrow(/工具|范围|参数|重复/);
  expect(network).toHaveBeenCalledOnce();
});

it.each(['账本','接口','关闭','停止'])('两次调用之间%s变化后立即停下',async reason=>{
  const controller = new AbortController();
  const network=vi.fn(async()=>{
    if(reason==='账本') await db.entries.update(9,{amount:666});
    if(reason==='接口') await setSetting('ai.model','other');
    if(reason==='关闭') await setSetting('life.aiEnabled',false);
    if(reason==='停止') controller.abort();
    return json(tool('ledger_months'));
  });
  vi.stubGlobal('fetch',network);
  await expect(send(confirm(),controller.signal)).rejects.toThrow();
  expect(network).toHaveBeenCalledOnce();
});

it('模型不调用时显示本机结果及原因，不采纳无依据的数字',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(json({content:'我没有数据，可能花费99万元'})));
  const {reply}=await send();
  expect(reply).toContain('未调用');
  expect(reply).not.toContain('99万');
  expect(reply).toContain('42.00');
});

it('工具循环超时即终止，不再请求下一轮',async()=>{
  vi.useFakeTimers();
  const request=vi.fn(async()=>new Promise<never>(()=>{}));
  const result=runToolAgent({messages:[],tools:[],request,check:async()=>{},timeoutMs:40});
  const rejected=expect(result).rejects.toThrow(/超时/);
  await vi.advanceTimersByTimeAsync(50);
  await rejected;
  expect(request).toHaveBeenCalledOnce();
});

it('不让模型反复消耗同一只读工具',async()=>{
  let n=0;
  const network=vi.fn(async()=>json(tool('ledger_months',{},'n'+(++n))));
  vi.stubGlobal('fetch',network);
  await expect(send()).rejects.toThrow(/重复/);
  expect(network).toHaveBeenCalledTimes(2);
});

it('一次任务的最后轮只要求回答，第五轮继续调用则终止', async()=>{
  let n=0;
  const request=vi.fn(async()=>tool('lookup',{month:String(++n)},String(n)));
  await expect(runToolAgent({request,messages:[],check:async()=>{},tools:[{name:'lookup',label:'查看',description:'按月查询',
    fields:{month:['1','2','3','4','5']},read:()=>1}]})).rejects.toThrow(/上限/);
  expect(request).toHaveBeenCalledTimes(5);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({tools:[]}));
});

it('六个调用是整次分析的上限，超限批次不执行', async()=>{
  const read=vi.fn(()=>1);
  const request=vi.fn(async()=>({tool_calls:[1,2,3,4,5,6,7].map(i=>call('lookup',{month:String(i)},String(i)))}));
  await expect(runToolAgent({request,messages:[],check:async()=>{},tools:[{name:'lookup',label:'查看',description:'按月查询',
    fields:{month:['1','2','3','4','5','6','7']},read}]})).rejects.toThrow(/上限/);
  expect(read).not.toHaveBeenCalled();
});

it('途中停止不会继续发送查询结果',async()=>{
  const stop=new AbortController();
  const request=vi.fn(async()=>json(tool('ledger_months')));
  vi.stubGlobal('fetch',request);
  await expect(send(confirm(),stop.signal,vi.fn(()=>stop.abort()))).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
});

it('没有本轮工具授权的预览不能单独启动模型调用',async()=>{
  const {analyzeWithTools}=await import('../src/core/repo/ledgerAgent');
  const network=vi.fn(async()=>json({content:'未授权'}));
  vi.stubGlobal('fetch',network);
  await expect(analyzeWithTools(review,destination,async()=>{})).rejects.toThrow(/授权|确认/);
  expect(network).not.toHaveBeenCalled();
});

it('接口未接受工具时本机展示金额，不重发也不显示服务端原文', async()=>{
  const network=vi.fn(async()=>new Response('服务端原文',{status:400}));
  vi.stubGlobal('fetch',network);
  const {reply}=await send();
  expect(reply).toContain('未接受');
  expect(reply).toContain('42.00');
  expect(reply).not.toContain('服务端原文');
  expect(network).toHaveBeenCalledOnce();
});
