import 'fake-indexeddb/auto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {db} from '../src/core/db';
import {formatModelDestination} from '../src/core/aiModels';
import {setNativeTools} from '../src/core/aiChatOptions';
import {fieldReferences,localQuantity,stripFieldRefs} from '../src/core/repo/agentFields';
import {searchLife,taskLifeProjection,type LifePlan} from '../src/core/repo/lifeEvidence';
import {enrichLifeTaskPayload,readTaskData,type TaskData,widensLifeSearch} from '../src/core/repo/taskData';
import {createWish} from '../src/core/repo/wishRepo';
import {saveService,getExtensions} from '../src/core/repo/extensionRepo';
import {setSetting} from '../src/core/repo/settingsRepo';
import {runPersonalTask,type ReviewRequest} from '../src/core/repo/taskAgent';
import {requestAiChat} from '../src/core/repo/aiRepo';
import {callMcpTool} from '../src/core/mcpClient';
import type {TaskTool} from '../src/core/taskLoop';

vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn(),requestToolTurn:vi.fn(),AiConfigError:class extends Error{}}));
vi.mock('../src/core/mcpClient',async original=>({...await original<object>(),callMcpTool:vi.fn()}));
const today='2026-03-02',stamp=+new Date(today+'T12:00:00');
const destination={baseUrl:'https://model.invalid/v1',model:'synthetic'};
const signal=new AbortController().signal;
const request=vi.mocked(requestAiChat),service=vi.mocked(callMcpTool);
const offer=(name:string,args:object)=>request.mockResolvedValueOnce(JSON.stringify({name,args}));
const plan:LifePlan={from:today,to:today,mode:'browse',terms:[],sources:['diary']};
const narrow:LifePlan={from:'all',to:today,terms:['竹篮'],sources:['wish']};
const note=(body:string)=>db.lifeNotes.add({kind:'diary',body,occurredAt:stamp,createdAt:1,updatedAt:1,deletedAt:0});
const wish=(title:string,note='')=>createWish({title,category:'其他',who:'',note});
const params={type:'object',required:['sample'],properties:{sample:{type:'string'}}};
const tool=(run:TaskTool['run']=async()=>({stop:''}),rule:object=params):TaskTool=>({label:'验证',
  schema:{type:'function',function:{name:'inventory',description:'查询',parameters:rule}},run});
async function recordFor(input=plan):Promise<TaskData>{
  const result=await searchLife(input);
  return {local:'',label:'记录',verify:async()=>{},payload:taskLifeProjection(result),
    life:{result,request:{question:'核对',today,sources:input.sources,context:[]},destination}};
}
beforeEach(async()=>{
  setNativeTools(destination,false); // 复用兼容协议的模拟回复
  vi.resetAllMocks();
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(stamp);
  await db.delete();await db.open();
});
afterEach(()=>vi.useRealTimers());

it('只给可见位置建立编号引用，区分角色，选中的字段可核对且回执不回显原值',async()=>{
  await note('先展示了Q83，随后我领用N54。');
  const record=await recordFor(),before=structuredClone(record.payload);
  const fields=fieldReferences();
  const source=tool(async args=>{
    expect(args).toEqual({sample:'N54'});
    expect(fields.redacted(args)).toEqual({});
    expect(fields.approval(args)).toContain('我领用N54');
    expect(fields.approval(args)).not.toContain('Q83');
    for(const text of ['{"key":"N54"}','{"key":"N\\u0035\\u0034"}','Ｎ５４','n54']){
      expect(fields.sanitize(args,text)).not.toBe(text);
    }
    fields.confirmed(args);
    return {value:{status:'received'}};
  });
  fields.project(record,[source]);
  expect(fields.available).toBe(false);
  expect(JSON.stringify(record.payload)).toContain('展示了〈@code1〉，随后我领用〈@code2〉');
  expect(JSON.stringify(record.payload)).not.toMatch(/Q83|N54/);
  fields.activate();
  const action=fields.bind(source);
  expect(JSON.stringify(action.schema)).not.toMatch(/Q83|N54/);
  await action.run({sample:'@code2'},signal,()=>false);
  expect(fields.localText()).toContain('N54');
  expect(fields.localText()).not.toContain('Q83');
  expect(stripFieldRefs(record.payload)).toEqual(before);
  await expect(action.run({sample:'@code4'},signal,()=>false)).rejects.toThrow();
});

it('编号不随实际值选择工具，单值、嵌套和请求头不能经引用发送',async()=>{
  await note('校样选了TX8，已完成核对。');
  const record=await recordFor(),fields=fieldReferences();
  const source=tool(undefined,{...params,properties:{sample:{type:'string',enum:['ZZ1','ZZ2']}}});
  fields.project(record,[source]);fields.activate();
  expect(JSON.stringify(record.payload)).toContain('@code1');
  await expect(fields.bind(source).run({sample:'@code1'},signal,()=>false)).rejects.toThrow();
  for(const rule of [{enum:['TX8']},{'x-mcp-header':'x-private'},{const:'TX8'}]){
    const restricted=tool(undefined,{...params,properties:{sample:{type:'string',...rule}}});
    expect(fields.bind(restricted)).toBe(restricted);
  }
  await expect(fields.bind(tool()).run({sample:{hidden:'@code1'}},signal,()=>false)).rejects.toThrow();
});

it.each(['口令放在这里Q83。','订单编号是Q83。','第一份Q83与N54同时选中。','记录写成Q 83，无法核实。'])(
  '不能从敏感或无法定位的片段恢复编号 %s',async body=>{
    await note(body);
    const record=await recordFor(),fields=fieldReferences();
    fields.project(record,[tool()]);fields.activate();
    expect(JSON.stringify(record.payload)).not.toMatch(/Q83|N54|codeRef/);
    expect(fields.available).toBe(false);
  });

it('无可安全展示的字段明确标为仅命中，不能把它当作已经取到摘录',async()=>{
  await note('工具的密码请保密。');
  expect((await recordFor({...plan,terms:['工具']})).payload).toMatchObject({items:[{matchOnly:true}]});
  expect((await recordFor()).payload).toMatchObject({items:[{matchOnly:true}]});
});

it.each([['竹篮要装34件','',34,'件'],['竹篮','计划宽83厘米',83,'厘米']])(
  '单个心愿的数量要等结果批准才能本机核算，不能用于发给服务或历史 %s',async(title,detail,value,unit)=>{
    await wish(title,detail);
    const record=await recordFor(narrow),fields=fieldReferences(),before=structuredClone(record.payload);
    fields.project(record,[tool()]);
    expect(record.payload).toMatchObject({items:[{quantities:[{ref:'@quantity1',unit}]}]});
    expect(JSON.stringify(record.payload)).not.toContain(String(value));
    expect(localQuantity(record,'@quantity1')).toBeUndefined();
    fields.activate();
    expect(localQuantity(record,'@quantity1')).toEqual({value,unit});
    expect(localQuantity({...record},'@quantity1')).toBeUndefined();
    expect(stripFieldRefs(record.payload)).toEqual(before);
    expect(JSON.stringify(fields.bind(tool()).schema)).not.toContain('@quantity');
    record.life!.result!.rows[0].updatedAt++;
    expect(localQuantity(record,'@quantity1')).toBeUndefined();
  });

it.each(['竹篮花费88元','竹篮密码是76个','竹篮长76.5厘米','竹篮装12或76件','竹篮需要1 2枚'])(
  '金额、敏感字段、歧义或截断的数值不能当成本机数量 %s',async title=>{
    await wish(title);
    const record=await recordFor(narrow),fields=fieldReferences();
    fields.project(record,[]);fields.activate();
    expect(JSON.stringify(record.payload)).not.toContain('@quantity');
    expect(localQuantity(record,'@quantity1')).toBeUndefined();
  });

it('已按主题限定的来源不能退化成无条件浏览、扩大并集或移除排除词',async()=>{
  await wish('竹篮要装34件');
  const initial={...narrow,exclude:['备用']},records=[await recordFor(initial)];
  for(const change of [{terms:[]},{terms:['心愿'],mode:'browse'},{terms:['竹']},{terms:['竹篮','其他']},{exclude:[]}]){
    expect(widensLifeSearch({...initial,...change},today,records)).toBe(true);
  }
  expect(widensLifeSearch({...initial,terms:['竹篮要装']},today,records)).toBe(false);
  expect(widensLifeSearch({...plan},today,records)).toBe(false);
  expect(widensLifeSearch({...narrow,terms:[]},today,[])).toBe(false);
});

async function run(reviews:ReviewRequest[],deny?:ReviewRequest['kind']){
  await setSetting('ai.baseUrl',destination.baseUrl);await setSetting('ai.model',destination.model);
  await saveService({id:crypto.randomUUID(),name:'合成库',url:'https://service.invalid',auth:'none',enabled:true,verified:true,
    tools:[{name:'lookup',description:'按标记查询',inputSchema:params,enabled:true}]});
  return runPersonalTask({question:'核实本机记录',today,destination,signal,auto:true,assets:await getExtensions(),
    confirm:async r=>{reviews.push(r);return r.kind===deny?'no':'yes';},origin:async()=>false,check:async()=>{}});
}
it('缩小范围后服务或模型提议清空过滤条件，不得读出或发送同源无关标题',async()=>{
  await wish('竹篮要装34件');await wish('秘密礼物给合成同事');
  offer('discover',{mode:'plan',sources:['wish']});
  offer('query_life',narrow);
  offer('query_life',{...narrow,mode:'browse',terms:[]});
  request.mockResolvedValueOnce('请核对结果。');
  const reviews:ReviewRequest[]=[],answer=await run(reviews);
  expect(answer.records).toHaveLength(1);
  expect(reviews.filter(t=>t.kind==='result')).toHaveLength(1);
  expect(JSON.stringify([request.mock.calls,answer.trace,reviews,service.mock.calls])).not.toMatch(/秘密礼物|34件/);
  expect(service).not.toHaveBeenCalled();
});
it.each(['read','result','service',undefined] as const)('实际调用逐次经过独立审批，拒绝 %s 后不会泄露编号',async deny=>{
  await note('先展示了Q83，随后我领用N54。');
  offer('discover',{mode:'plan',sources:['diary']});
  offer('query_life',plan);
  offer('mcp_1',{sample:'@code2'});
  request.mockResolvedValueOnce('资料齐全。');
  service.mockResolvedValueOnce('{"已核对":"N54","类别":"圆形"}');
  const reviews:ReviewRequest[]=[],answer=await run(reviews,deny);
  expect(reviews.some(r=>r.kind==='read')).toBe(true);
  expect(JSON.stringify([request.mock.calls,answer.trace,answer.state])).not.toMatch(/Q83|N54/);
  expect(service).toHaveBeenCalledTimes(deny?0:1);
  if(!deny){
    expect(service.mock.calls[0][2]).toEqual({sample:'N54'});
    expect(answer.localAppendix).toContain('N54');
  }
});

it('相同工具内未选中的字段类型不能占用下次生成的代号，旧引用不改绑',async()=>{
  await note('不相关的货架标记为X43。');
  await note('当天听演出的位置是第35排。');
  const fields=fieldReferences();
  const first=await recordFor(), numeric=tool(undefined,{...params,properties:{sample:{type:'integer',minimum:10,maximum:55}}});
  fields.project(first,[numeric]);fields.activate();
  const original=JSON.stringify(first.payload).match(/@field\d+/)![0];
  const second=await recordFor({...plan,terms:['演出']});
  fields.project(second,[numeric]);fields.activate();
  const later=JSON.stringify(second.payload).match(/@field\d+/)![0];
  expect(later).not.toBe(original);
  expect(fields.bind(numeric).identity!({sample:original})[1].sample).toBe(35);
});
it('本机按核准数量和服务单位计算，服务与模型均不接收本机数值',async()=>{
  await wish('竹篮要装34件');
  offer('discover',{mode:'plan',sources:['wish']});
  offer('query_life',narrow);
  offer('mcp_1',{sample:'public-stock'});
  service.mockResolvedValueOnce('{"每盒":8,"单位":"件"}');
  offer('calculate',{op:'divide',actual:'E1.@quantity1',bound:{ref:'E2',path:['每盒']}});
  const reviews:ReviewRequest[]=[],answer=await run(reviews);
  expect(service.mock.calls[0][2]).toEqual({sample:'public-stock'});
  expect(answer.localAppendix).toMatch(/34 件.*5 盒.*6 件/s);
  expect(JSON.stringify([request.mock.calls,answer.trace,reviews,service.mock.calls])).not.toMatch(/34 ?件/);
});

it('服务返回结构化编号回显时，只遮盖敏感字段并保留其他字段的类型和路径',async()=>{
  await note('晨间取的标记为K81，已核对完毕。');
  const record=await recordFor(),fields=fieldReferences();
  const source=tool(async args=>{
    const text='{"source":{"code":"K\\u0038\\u0031","weight":45,"flag":false},"echo":["k81",2]}';
    const clean=fields.sanitize(args,text);
    expect(JSON.parse(clean)).toEqual({source:{code:null,weight:45,flag:false},echo:[null,2]});
    const exact='{"code":"K81","raw":12.399999999999999999,"weight":8.00}';
    expect(fields.sanitize(args,exact)).toBe(exact.replace('"K81"','null'));
    expect(fields.sanitize(args,'{"K81":"k81","weight":45}')).not.toMatch(/K81/i);
    expect(fields.sanitize(args,'{"source":"%4B%38%31","ok":true}')).not.toContain('%4B%38%31');
    return {stop:''};
  });
  fields.project(record,[source]);fields.activate();
  await fields.bind(source).run({sample:'@code1'},signal,()=>false);
});

it.each(['竹篮第23件','竹篮计划23个月以后','竹篮准备约23件','竹篮还差负23厘米','竹篮取23个小时完成'])(
  '无法证明为准确数量的序数、时长和修饰值均不纳入引用 %s',async title=>{
    await wish(title);
    const record=await recordFor(narrow),fields=fieldReferences();
    fields.project(record,[]);fields.activate();
    expect(localQuantity(record,'@quantity1')).toBeUndefined();
  });

it('已限主题后空泛主题或无效日期均不能产生放宽许可',async()=>{
  const records=[await recordFor(narrow)];
  expect(widensLifeSearch({...narrow,terms:['心愿']},today,records)).toBe(true);
  expect(widensLifeSearch({...narrow,to:'无效'},today,records)).toBe(true);
});

it('只重试总结和跨轮回看都不把已在本机解开的编号送给模型，也不重查服务',async()=>{
  await note('样本先比对Y62，自己核对B74。');
  offer('discover',{mode:'plan',sources:['diary']});
  offer('query_life',plan);
  offer('mcp_1',{sample:'@code2'});
  service.mockResolvedValueOnce('{"标记":"Ｂ７４","状态":"已收录"}');
  request.mockRejectedValueOnce(new Error('超时'));
  const reviews:ReviewRequest[]=[],answer=await run(reviews);
  expect(answer.localAppendix).toContain('B74');
  request.mockResolvedValueOnce('已收录。');
  expect(await answer.retrySummary!(signal)).toContain('B74');
  offer('recall_previous',{});
  request.mockResolvedValueOnce('已核对。');
  await runPersonalTask({question:'继续核对',today,destination,signal,auto:true,assets:await getExtensions(),
    history:[{answer,question:'核实本机记录'}],confirm:async r=>{reviews.push(r);return 'yes';},
    origin:async()=>false,check:async()=>{}});
  expect(service).toHaveBeenCalledOnce();
  const shown=reviews.filter(r=>r.kind==='history'||r.kind==='summary');
  expect(shown.map(r=>r.kind)).toEqual(['summary','history']);
  expect(JSON.stringify([request.mock.calls,shown,answer.trace]).normalize('NFKC')).not.toMatch(/Y62|B74/);
});

it('formatModelDestination 展示平台名称与模型名，自定义地址回退自定义',()=>{
  expect(formatModelDestination({baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'})).toBe('阿里百炼 · qwen4-max');
  expect(formatModelDestination({baseUrl:'https://custom.invalid/v1',model:'test-model'})).toBe('自定义 · test-model');
});

it('旧版路径支持从心愿列表续查 mode=linked 关联账单并带出脱敏备注与 linkedTotals',async()=>{
  await setSetting('life.aiEnabled',true);
  await setSetting('ai.baseUrl',destination.baseUrl);
  await setSetting('ai.model',destination.model);
  await db.accounts.put({id:1,name:'1-招行卡',group:'debit',balance:0,countInNetWorth:true,hidden:false,sortOrder:1,createdAt:1,updatedAt:1});
  await db.categories.put({id:2,name:'娱乐',kind:'expense',icon:'film',sortOrder:2,createdAt:1,updatedAt:1});
  await db.entries.bulkAdd([
    {id:6101,createdAt:6101,updatedAt:6101,deletedAt:0,occurredAt:+new Date('2026-02-10T12:00:00'),amount:5299,type:'expense',reimburseStatus:'none',accountId:1,categoryId:2,note:'小象超市买螃蟹；收付款人：自己'},
    {id:6102,createdAt:6102,updatedAt:6102,deletedAt:0,occurredAt:+new Date('2026-03-01T12:00:00'),amount:7700,type:'income',reimburseStatus:'none',accountId:1,categoryId:2,note:'返现'},
  ]);
  await db.settings.put({key:'life.wishes',updatedAt:stamp,value:[{
    id:'00000000-0000-4000-8000-000000006100',title:'雪中悍刀行',category:'追剧',who:'',note:'',
    createdAt:stamp,updatedAt:stamp,planned:true,archived:false,
    bills:[{id:6101,createdAt:6101},{id:6102,createdAt:6102}],visits:[],
  }]});

  const browseRecord=await readTaskData('query_life',{from:'all',to:today,terms:[],mode:'browse',sources:['wish']},
    {question:'心愿清单',today,context:[]},destination,signal);
  const browseEnriched=await enrichLifeTaskPayload(browseRecord.life!.result!,browseRecord.payload as Record<string,unknown>);
  expect(browseEnriched).toMatchObject({
    items:[{source:'wish',title:'雪中悍刀行',linkedBillCount:2}],
  });
  expect(browseEnriched.linkedBillsNote).toContain('linkedBillCount');

  expect(widensLifeSearch({from:'all',to:today,terms:[],mode:'linked',sources:['wish','ledger']},today,[browseRecord])).toBe(false);
  expect(widensLifeSearch({from:'all',to:today,terms:['雪中悍刀行'],mode:'linked',sources:['wish','ledger']},today,[browseRecord])).toBe(false);
  expect(widensLifeSearch({from:'all',to:today,terms:['雪中悍刀行'],sources:['wish','ledger']},today,[browseRecord])).toBe(true);

  const linkedAll=await readTaskData('query_life',{from:'all',to:today,terms:[],mode:'linked',sources:['wish','ledger']},
    {question:'关联了哪些账单',today,context:[]},destination,signal);
  const linkedAllEnriched=await enrichLifeTaskPayload(linkedAll.life!.result!,linkedAll.payload as Record<string,unknown>);
  expect(linkedAllEnriched).toMatchObject({linkedTotals:{expenseFen:5299,incomeFen:7700}});
  expect(JSON.stringify(linkedAllEnriched)).toContain('小象超市买螃蟹');
  expect(JSON.stringify(linkedAllEnriched)).not.toContain('收付款人');

  const linkedPartial=await readTaskData('query_life',{from:'2026-03-01',to:today,terms:['雪中悍刀行'],mode:'linked',sources:['wish','ledger']},
    {question:'三月关联了哪些账单',today,context:[]},destination,signal);
  const linkedPartialEnriched=await enrichLifeTaskPayload(linkedPartial.life!.result!,linkedPartial.payload as Record<string,unknown>);
  expect(linkedPartialEnriched.linkedBillsNote).toContain('from 设为 "all"');
});

it('旧版任务限定 allowedSources 后仅暴露所选来源工具、拦截越权查询并统一格式化目的地',async()=>{
  await db.categories.put({id:2,name:'娱乐',kind:'expense',icon:'film',sortOrder:2,createdAt:1,updatedAt:1});
  await wish('雪中悍刀行');
  const dashDest={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
  await setSetting('life.aiEnabled',true);
  await setSetting('ai.baseUrl',dashDest.baseUrl);await setSetting('ai.model',dashDest.model);
  setNativeTools(dashDest,false);
  offer('query_life',{from:'all',to:today,terms:[],mode:'browse',sources:['wish']});
  request.mockResolvedValueOnce('已找到心愿「雪中悍刀行」。');
  const reviews:ReviewRequest[]=[];
  const answer=await runPersonalTask({
    question:'看心愿',today,destination:dashDest,signal,auto:true,allowedSources:['wish','ledger'],
    assets:await getExtensions(),confirm:async r=>{reviews.push(r);return 'yes';},origin:async()=>false,check:async()=>{},
  });
  expect(answer.reply).toContain('雪中悍刀行');
  const firstSystem=String((request.mock.calls[0][0].messages[0] as {content?:unknown}|undefined)?.content??'');
  expect(firstSystem).toContain('"代号":"query_ledger"');
  expect(firstSystem).toContain('"代号":"query_life"');
  expect(firstSystem).not.toContain('"代号":"query_habits"');
  expect(firstSystem).not.toContain('"代号":"query_records"');
  expect(firstSystem).not.toContain('"代号":"open_records"');
  const resReview=reviews.find(r=>r.kind==='result')!;
  expect(resReview.target).toBe('阿里百炼 · qwen4-max');
  expect(resReview.content).toContain('linkedBillsNote');
});
