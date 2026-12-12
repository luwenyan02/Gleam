import 'fake-indexeddb/auto';
import { approveLifeLedgerReview, getLifeLedgerReview } from '../src/core/repo/lifeLedgerContextRepo';
import { ASK_WEATHER_CITY, chatLookup } from '../src/core/chatLookup';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { secretStore } from '../src/core/secretStore';
import { setSetting } from '../src/core/repo/settingsRepo';
import { continueLifeChat } from '../src/core/repo/lifeAiRepo';
import { newLifeChatDraft } from '../src/core/repo/lifeDraftRepo';
import { savePersonalMemory } from '../src/core/repo/personalMemoryRepo';
import { startChatReply } from '../src/features/life/lifeChatSession';
import { webSearchEndpoint } from '../src/core/chatWebSearch';
import { buildModelChoices } from '../src/core/aiModels';
import type { LifeChatMessage } from '../src/core/types';

const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const model = 'qwen4-max';
const weather = '先帮我查查今天的天气情况';
const city = '今天北京的天气怎么样？';
const user = (content: string): LifeChatMessage => ({role:'user',content});
const json = (data: unknown) => new Response(JSON.stringify(data), { headers:{ 'Content-Type':'application/json' } });
const searched = { usage:{x_tools:{search:{count:1}}}, choices:[{message:{content:'已查询模拟天气。'}}] };
const send = (messages: LifeChatMessage[]) => continueLifeChat({
  messages, body:'', expectedDestination:{baseUrl, model}, onDelta:vi.fn(),
});

beforeEach(async () => {
  await db.delete(); await db.open();
  await setSetting('life.aiEnabled',true); await setSetting('ai.baseUrl',baseUrl); await setSetting('ai.model',model);
  await secretStore.set('ai.apiKey','synthetic-search-key');
});
afterEach(async () => { vi.unstubAllGlobals(); await secretStore.remove('ai.apiKey'); });

it('百炼目录和工作空间端点支持 Qwen4-Max，不按名称信任代理', () => {
  expect(buildModelChoices(baseUrl,'',null).find(m=>m.value===model)?.note).toContain('图片／文本');
  const workspace='https://example.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  for (const base of [baseUrl,workspace]) expect(webSearchEndpoint(base+'/chat/completions',model)).toBe(base+'/responses');
  for (const url of ['https://example.invalid/v1', baseUrl+'?secret', baseUrl+'/other']) expect(webSearchEndpoint(url,model)).toBeUndefined();
});

it('复现原问，未提供地点先问城市，补充后仅发本次天气问题，之前的账本和记忆不跟随', async () => {
  const network = vi.fn(async (_url: string, _init: RequestInit) => json(searched));
  vi.stubGlobal('fetch',network);
  const chat = await newLifeChatDraft('chat:session:'+crypto.randomUUID());
  const saved = '我喜欢晴朗的天气。';
  await savePersonalMemory(saved);
  chat.messages.push({...user('本地消费明细'),ledgerAnalysis:true},{role:'assistant',content:'账本大额开支',ledgerAnalysis:true},user(weather));
  const opts = {captureAt:Date.now(),expectedDestination:{baseUrl,model}};
  await startChatReply(chat,2,false,opts).done;
  expect(network).not.toHaveBeenCalled();
  expect(chat.messages.at(-1)?.content).toContain('城市');
  chat.messages.push(user('北京'));
  await startChatReply(chat,4,false,opts).done;
  expect(network).toHaveBeenCalledOnce();
  const [url,init]=network.mock.calls[0];
  expect(url).toBe(baseUrl+'/chat/completions');
  const body=JSON.parse(String(init.body));
  expect(body).toMatchObject({model,enable_search:true,search_options:{forced_search:true},include_tool_usage:true,stream_options:{include_usage:true}});
  expect(body.tools).toBeUndefined();
  const sent = JSON.stringify(body.messages.slice(1));
  expect(sent).toContain('北京'); expect(sent).toContain('天气');
  expect(sent).not.toMatch(/本地消费明细|账本大额开支|晴朗/);
  expect(chat.messages.at(-1)?.search?.status).toBe('searched');
  expect(chat.messages.at(-1)?.memoryContext).toBeUndefined();
});

it.each(['帮我联网查下最新的高铁时刻表','帮我搜一下今天的新闻','上海明天会下雨吗？',city])('明确检索单独发送且请求搜索 %s',async question=>{
  const network=vi.fn(async (_url:string,_init:RequestInit)=>json(searched));
  vi.stubGlobal('fetch',network);
  const result=await send([user('前一轮私密原话'),{role:'assistant',content:'我没法联网。'},user(question)]);
  const payload=JSON.parse(String(network.mock.calls[0][1].body));
  expect(payload.search_options).toMatchObject({forced_search:true});
  expect(payload.messages.slice(1)).toEqual([user(question)]);
  expect(result.search?.status).toBe('searched');
});

it('流式结束标记后的搜索用量仍能读取，思考过程不进入回复，不额外请求', async () => {
  const events = [
    {choices:[{delta:{reasoning_content:'私有推理'}}]},
    {choices:[{delta:{content:'模拟预报。'}}]},
    {choices:[{delta:{},finish_reason:'stop'}]},
    {choices:[],usage:{x_tools:{search:{count:1}}}},
  ];
  const network=vi.fn(async()=>new Response(new ReadableStream({start(c){
    for(const item of events) c.enqueue(new TextEncoder().encode('data: '+JSON.stringify(item)+'\n\n'));
    c.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); c.close();
  }}),{headers:{'Content-Type':'text/event-stream'}}));
  vi.stubGlobal('fetch',network);
  const reply=await send([user(city)]);
  expect(reply.reply).toBe('模拟预报。');
  expect(reply.search).toEqual({status:'searched',sources:[]});
  expect(network).toHaveBeenCalledOnce();
});

it('普通问题使用 Responses，识别 Qwen4 的工具计数，失败事件不能被计数覆盖',async()=>{
  const network=vi.fn(async (_url:string,_init:RequestInit)=>json({status:'completed',tool_usage:{web_search:{num_requests:1}},
    output:[{type:'message',content:[{type:'output_text',text:'模拟回答'}]}]}));
  vi.stubGlobal('fetch',network);
  const answer=await send([user('天为什么是蓝色的？')]);
  expect(network.mock.calls[0][0]).toBe(baseUrl+'/responses');
  expect(JSON.parse(String(network.mock.calls[0][1].body))).toMatchObject({store:false,tools:[{type:'web_search'}],reasoning:{effort:'low'}});
  expect(answer.search?.status).toBe('searched');
  network.mockResolvedValueOnce(json({status:'completed',tool_usage:{web_search:{num_requests:1}},
    output:[{type:'web_search_call',status:'failed'},{type:'message',content:[{type:'output_text',text:'未核实'}]}]}));
  expect((await send([user('继续说吧')])).search?.status).toBe('failed');
});

it.each(['不要联网，今天北京的天气如何？','不用搜索，谈谈天气就好。'])('明确拒绝时不附加搜索工具 %s',async question=>{
  const network=vi.fn(async (_url:string,_init:RequestInit)=>json(searched));
  vi.stubGlobal('fetch',network);
  await send([user(question)]);
  const payload=JSON.parse(String(network.mock.calls[0][1].body));
  expect(payload.enable_search).toBeUndefined();
  expect(payload.tools).toBeUndefined();
});

it('接口拒绝时不泄露服务端正文，不静默再次发送',async()=>{
  const text=vi.fn();
  const network=vi.fn(async()=>({ok:false,status:500,text}));
  vi.stubGlobal('fetch',network);
  await expect(send([user(city)])).rejects.toThrow(/联网/);
  expect(text).not.toHaveBeenCalled();
  expect(network).toHaveBeenCalledOnce();
});


it.each(['查天气','你能帮我查一下今天的天气吗','今天会下雨吗？','先帮我查查今天的天气情况','今天要不要带伞','明天气温多少度'])('缺失城市时先在本机追问 %s', question => {
  expect(chatLookup([user(question)])).toEqual({kind:'city'});
});

it.each(['我好难过','先不查了','你叫什么名字','不想说','帮我写首诗','给你讲个故事','今天心情真好','我喜欢北京','我不舒服'])('不会把转移话题当成城市 %s', question => {
  expect(chatLookup([user(weather), {role:'assistant',content:ASK_WEATHER_CITY}, user(question)])?.kind).not.toBe('search');
});

it('仅沿用紧邻天气提问中显式的城市，不附带旧回答', () => {
  const last = user('再查一下明天天气。');
  const previous = user('今天贵阳天气怎么样？');
  const answer: LifeChatMessage = {role:'assistant',content:'旧的模拟回复',search:{status:'not-used',sources:[]}};
  expect(chatLookup([previous,answer,last])).toEqual({kind:'search',question:last.content+'\n查询地点：贵阳'});
  expect(chatLookup([previous,{...answer,ledgerAnalysis:true},last])).toEqual({kind:'city'});
});

it.each([0,undefined])('未确认搜索用量时不标为成功 %s',async count=>{
  vi.stubGlobal('fetch',vi.fn(async()=>json({...searched, usage:{x_tools:{search:{count}}}})));
  const result=await send([user(city)]);
  expect(result.search?.status).toBe(count===0?'not-used':'unknown');
  if (count===0) expect(result.reply).toContain('没有执行搜索');
});

it('在百炼用 Qwen4-Max 分析年度账本只发确认的汇总，不带搜索或历史', async () => {
  const text = '那你帮我分析下我这一年的消费情况吧。';
  await db.entries.put({ id:1, type:'expense', amount:12000, occurredAt:new Date(2026, 8, 10).getTime(),
    accountId:1, reimburseStatus:'none', deletedAt:0, createdAt:1, updatedAt:1, note:'虚构备注' });
  const review = await getLifeLedgerReview(text, { month:'2026-09', period:'calendar', analysis:'year', includeIncome:false });
  const destination = { baseUrl:baseUrl + '/responses', model };
  await setSetting('ai.baseUrl',destination.baseUrl);
  const ledgerGrant = approveLifeLedgerReview(review, destination);
  const network=vi.fn(async (_url:string,_init:RequestInit)=>json({choices:[{message:{content:'已记录支出120元。'}}]}));
  vi.stubGlobal('fetch',network);
  const reply = await continueLifeChat({ body:'', messages:[user('上轮贴出的私密内容'), user(text)], ledgerGrant, expectedDestination:destination, onDelta:vi.fn() });
  expect(network).toHaveBeenCalledOnce();
  const [url,init] = network.mock.calls[0];
  expect(url).toBe(baseUrl+'/chat/completions');
  const body=JSON.parse(String(init.body));
  expect(body.reasoning_effort).toBe('low');
  expect(body.enable_search).toBeUndefined();
  expect(body.tools).toBeUndefined();
  expect(body.messages).toHaveLength(2);
  expect(JSON.parse(body.messages[1].content)).toEqual(review);
  expect(body.messages[1].content).not.toMatch(/上轮贴出的私密内容|虚构备注/);
  expect(reply.search).toBeUndefined();
  expect(reply.reply).toContain('120元');
});

it.each(['我喜欢今天的天气','昨晚看了天气预报','今天天气很好，我去公园散步了','每次下雨我都会带伞','昨晚睡前查了天气'])('天气叙述仍走日常聊天和记忆流程 %s', text => {
  expect(chatLookup([user(text)])).toBeUndefined();
});

it('取消强制查询不采用迟到的回复，也不会重新发送请求', async () => {
  const controller = new AbortController();
  const onDelta = vi.fn(), onSearch = vi.fn();
  const network = vi.fn(async () => {
    controller.abort();
    return json(searched);
  });
  vi.stubGlobal('fetch',network);
  await expect(continueLifeChat({body:'', messages:[user(city)], expectedDestination:{baseUrl,model},
    signal:controller.signal, onDelta, onSearch})).rejects.toThrow(/取消/);
  expect(network).toHaveBeenCalledOnce();
  expect(onDelta).not.toHaveBeenCalled();
  expect(onSearch).not.toHaveBeenCalledWith(expect.objectContaining({status:'searched'}));
});
