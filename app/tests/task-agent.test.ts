import {setNativeTools} from '../src/core/aiChatOptions';
import 'fake-indexeddb/auto';
import {it,expect,vi,beforeEach} from 'vitest';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {saveSkill,saveService,getExtensions} from '../src/core/repo/extensionRepo';
import {runPersonalTask} from '../src/core/repo/taskAgent';
import {callMcpTool,McpError} from '../src/core/mcpClient';
import {requestAiChat,requestToolTurn} from '../src/core/repo/aiRepo';
vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn(),requestToolTurn:vi.fn(),AiConfigError:class extends Error{}}));
vi.mock('../src/core/mcpClient',async original=>({...await original<object>(),callMcpTool:vi.fn()}));
const destination={model:'test',baseUrl:'https://example.invalid/v1'};
const options={question:'帮我按空闲时间安排行程',today:'2026-12-14',signal:new AbortController().signal,destination,
  confirm:vi.fn(async()=>'yes' as const),origin:vi.fn(async()=>({place:'17,12',lat:12,lng:17})),check:async()=>{}};
const run=async()=>runPersonalTask({...options,assets:await getExtensions()});
const request=vi.mocked(requestAiChat),mcp=vi.mocked(callMcpTool);
const offer=(name:string,args:object={})=>request.mockResolvedValueOnce(JSON.stringify({name,args}));
beforeEach(async()=>{
  setNativeTools(destination,false); // 复用兼容协议的模拟回复
  vi.resetAllMocks();await db.delete();await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl);await setSetting('ai.model',destination.model);
  const tool={name:'availability',description:'空闲时间',inputSchema:{type:'object',properties:{where:{type:'string'}},additionalProperties:false},enabled:true};
  for(const name of ['日历','日程']) await saveService({id:crypto.randomUUID(),name,url:'https://example.org/'+name.length+Math.random(),auth:'none',enabled:true,verified:true,tools:[tool]});
  const {services}=await getExtensions();
  await saveSkill({name:'出行',description:'短途安排',instructions:'根据天气和日程',enabled:true,bindings:[{serviceId:services[1].id,toolName:'availability'}]});
  options.confirm.mockResolvedValue('yes');options.origin.mockResolvedValue({place:'17,12',lat:12,lng:17});
});
it('经批准加载技能，仅访问绑定服务，位置不交模型，返回来源',async()=>{
  offer('use_skill',{index:1});offer('get_origin');offer('mcp_2',{where:'@place'});
  mcp.mockResolvedValueOnce('示例的开放日');request.mockResolvedValueOnce('{"answer":"下周二"}');
  const result=await run();
  expect(mcp.mock.calls[0][0].name).toBe('日程');expect(mcp.mock.calls[0][2]).toEqual({where:'17,12'});
  expect(JSON.stringify(request.mock.calls)).not.toMatch(/17,12|example\.org/);
  expect(result.reply).toContain('下周二');expect(result.steps.join('')).toContain('日程');
});
it('拒绝发送时停止，先确认后才能请求服务',async()=>{
  offer('mcp_1');options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
  request.mockResolvedValueOnce('{"answer":"跳过"}');
  await run();expect(mcp).not.toHaveBeenCalled();
});
it('服务返回值只有再次同意才能交给模型',async()=>{
  offer('mcp_1');mcp.mockResolvedValueOnce('私有地址');
  options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
  const result=await run();
  expect(result.sources[0].text).toContain('私有地址');
  expect(JSON.stringify(request.mock.calls)).not.toContain('私有地址');
});
it('确认期间服务变更则停止',async()=>{
  offer('mcp_1');options.confirm.mockResolvedValueOnce('yes').mockImplementationOnce(async()=>{await db.settings.delete('life.extensions');return 'yes'});
  await expect(run()).rejects.toThrow(/变化/);expect(mcp).not.toHaveBeenCalled();
});
it('准备代办只返回可编辑草稿，不产生写入',async()=>{
  offer('prepare_action',{kind:'create',title:'阅读地质图集'});
  const result=await run();
  expect(result.proposal).toMatchObject({kind:'create',title:'阅读地质图集'});
  expect(result.reply).toContain('草稿');
  expect(await db.settings.get('life.wishes')).toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
});
it('同一批和后续轮次都不能在拒绝后换参数重复请求',async()=>{
  offer('mcp_1');offer('mcp_1',{where:'重试'});
  options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
  request.mockResolvedValueOnce('{"answer":"已查到"}');
  const result=await run();
  expect(options.confirm).toHaveBeenCalledTimes(2);
  expect(mcp).not.toHaveBeenCalled();
  expect(result.reply).not.toContain('已查到');
});
it('指定任务中的无依据金额不当成结论，也不强制重查',async()=>{
  request.mockResolvedValue('{"answer":"总计 99999 元"}');
  const result=await run();
  expect(request).toHaveBeenCalledOnce();
  expect(result.reply).not.toContain('99999');
});
it('上轮的指定对象在本次确认范围内，重查当前证据',async()=>{
  const verifyPrevious=vi.fn(async()=>{});
  offer('query_habits',{from:'all',to:options.today,terms:['雕版']});
  request.mockResolvedValueOnce('{"answer":"没有相应习惯"}');
  await runPersonalTask({...options,previous:'上次选中的雕版',verifyPrevious,assets:await getExtensions()});
  expect(JSON.stringify(options.confirm.mock.calls[0])).toContain('雕版');
  expect(JSON.stringify(request.mock.calls[0])).toContain('雕版');
  expect(verifyPrevious).toHaveBeenCalled();
});
it('单个服务失败后可仅重试该步骤，重新确认授权',async()=>{
  offer('mcp_1');mcp.mockRejectedValueOnce(new McpError('连接失败','network')).mockResolvedValueOnce('成功');
  request.mockResolvedValueOnce('{"answer":"查到结果"}');
  const result=await run();
  expect(mcp).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(options.confirm.mock.calls)).toContain('重试');
  expect(result.sources[0].text).toBe('成功');
});
it('重复请求交付可读结果，重新总结须再次授权且不会重跑工具',async()=>{
  offer('mcp_1');offer('mcp_1');
  mcp.mockResolvedValueOnce('{"开放日":["周二","周三"]}');
  const result=await run();
  expect(result.reply).toContain('重复');
  expect(result.reply).not.toContain('周二');
  expect(result.sources[0].text).toContain('周二、周三');
  expect(result.retrySummary).toBeTypeOf('function');
  const signal=new AbortController().signal;
  options.confirm.mockResolvedValueOnce('no' as never);
  expect(await result.retrySummary!(signal)).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce('周二、周三都开放。');
  expect(await result.retrySummary!(signal)).toContain('周二、周三都开放');
  const retry=JSON.stringify(request.mock.calls[2][0]);
  expect(retry).toContain(options.question);
  expect(retry).toContain('周三');
  expect(retry).not.toMatch(/tools|tool_calls|example.org|出行|mcp_1/);
  expect(mcp).toHaveBeenCalledOnce();
});
it('结构化答复不当成总结，重试确认期间变更服务即停止',async()=>{
  offer('mcp_1');mcp.mockResolvedValueOnce('周三');
  request.mockResolvedValueOnce(JSON.stringify({answer:'{"date":"private"}'}));
  const result=await run();
  expect(result.reply).toMatch(/格式|总结/);
  expect(result.reply).not.toContain('private');
  options.confirm.mockImplementationOnce(async()=>{await db.settings.delete('life.extensions');return 'yes'});
  await expect(result.retrySummary!(new AbortController().signal)).rejects.toThrow(/变化/);
  expect(request).toHaveBeenCalledTimes(2);
});
it('拒绝交给模型的资料不产生重试入口或写入答复',async()=>{
  offer('mcp_1');mcp.mockResolvedValueOnce('私有资料');
  options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
  const result=await run();
  expect(result.retrySummary).toBeUndefined();
  expect(result.reply).not.toContain('私有资料');
  expect(result.showResults).toBe(true);
  expect(request).toHaveBeenCalledOnce();
});
it('部分工具参数不合要求时照常总结已查内容，并明确漏查的来源',async()=>{
  offer('mcp_1');mcp.mockResolvedValueOnce('周二');
  offer('mcp_2',{missing:1});request.mockResolvedValueOnce('{"answer":"日历显示周二。"}');
  const result=await run();
  expect(result.reply).toContain('周二');
  expect(result.reply).toMatch(/日程.*参数/);
  expect(mcp).toHaveBeenCalledOnce();
});
it('模型服务中断与工具错误区分，重试失败也不泄露错误原文',async()=>{
  offer('mcp_1');mcp.mockResolvedValueOnce('周三');
  request.mockRejectedValueOnce(new Error('生活 AI 暂时不可用，请稍后重试'));
  const result=await run();
  expect(result.reply).toMatch(/模型.*暂时不可用/);
  expect(result.showResults).toBe(true);
  request.mockRejectedValueOnce(new Error('PRIVATE_TRACE'));
  await expect(result.retrySummary!(new AbortController().signal)).rejects.toThrow(/总结/);
  expect(mcp).toHaveBeenCalledOnce();
});

it('兼容模型在取得资料后可直接给出文字总结，不把文字当作工具指令',async()=>{
  offer('mcp_1');mcp.mockResolvedValueOnce('周四');
  request.mockResolvedValueOnce('日历仅在周四有空。');
  const answer=await run();
  expect(answer.reply).toContain('周四');
  expect(answer.retrySummary).toBeUndefined();
  expect(mcp).toHaveBeenCalledOnce();
});
it('认证失败不提示重试，其他工具部分结果仍然可读',async()=>{
  offer('mcp_1');mcp.mockResolvedValueOnce('周四');
  offer('mcp_2');mcp.mockRejectedValueOnce(new McpError('认证失败','auth'));
  request.mockResolvedValueOnce('{"answer":"已核对日历"}');
  const answer=await run();
  expect(answer.reply).toMatch(/已核对日历[\s\S]*日程.*认证失败/);
  expect(options.confirm).toHaveBeenCalledTimes(4);
  expect(mcp).toHaveBeenCalledTimes(2);
});
it('重新总结前复验本机记录，变更后不发请求',async()=>{
  offer('query_habits',{from:'all',to:options.today,terms:[]});
  request.mockRejectedValueOnce(new Error('请求超时'));
  const result=await run();
  expect(result.reply).toContain('超时');
  await db.habits.add({name:'散步',sortOrder:1,createdAt:1,updatedAt:1});
  await expect(result.retrySummary!(new AbortController().signal)).rejects.toThrow(/变化/);
  expect(request).toHaveBeenCalledTimes(2);
});
it('关闭结果授权弹窗时只在当前页显示已查内容，不重发',async()=>{
  offer('mcp_1');mcp.mockResolvedValueOnce('周三');
  options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('yes').mockResolvedValueOnce(false as never);
  const result=await run();
  expect(result.showResults).toBe(true);
  expect(result.retrySummary).toBeUndefined();
  expect(result.reply).not.toContain('周三');
  expect(request).toHaveBeenCalledOnce();
});
it('手动停止总结可交付已核对的内容，关闭页面或撤权则仍然中止',async()=>{
  for(const manual of [true,false]){
    const session=new AbortController(),stop=new AbortController();
    offer('mcp_1');mcp.mockResolvedValueOnce('周三');
    request.mockImplementationOnce(async()=>{(manual?stop:session).abort();throw new Error('已停止');});
    const task=runPersonalTask({...options,assets:await getExtensions(),signal:session.signal,stopSignal:stop.signal});
    if(!manual){await expect(task).rejects.toMatchObject({name:'AbortError'});continue;}
    const result=await task;
    expect(result.reply).toContain('已停止');
    expect(result.showResults).toBe(true);
    expect(result.retrySummary).toBeTypeOf('function');
  }
});
it('同一工具改用其他参数成功不能抹掉之前失败的请求',async()=>{
  offer('mcp_1',{bad:'甲'});offer('mcp_1',{where:'乙'});
  mcp.mockResolvedValueOnce('周三');request.mockResolvedValueOnce('{"answer":"周三开放"}');
  const result=await run();
  expect(result.reply).toMatch(/周三[\s\S]+参数/);
  expect(mcp).toHaveBeenCalledOnce();
});

const chat=async(question:string)=>runPersonalTask({...options,question,auto:true,assets:await getExtensions()});
it('普通回答和澄清直接交付，不为凑证据加载扩展或个人资料',async()=>{
  request.mockResolvedValueOnce('今天想从哪里开始？');
  expect((await chat('你好')).reply).toBe('今天想从哪里开始？');
  expect(request).toHaveBeenCalledOnce();expect(options.confirm).not.toHaveBeenCalled();
  expect(JSON.stringify(request.mock.calls[0])).not.toMatch(/出行|短途安排|availability|example\.org/);
  request.mockResolvedValueOnce('{"clarify":"请补充时间范围。"}');
  expect((await chat('继续')).clarify).toBe(true);
});
it('模型用统一目录查看所有资产，停用项可见但不能执行，整个目录留在本机',async()=>{
  await saveSkill({name:'植被观察',description:'归纳观察记录',instructions:'private procedure',enabled:false,bindings:[]});
  for(const question of ['我添加了哪些skill','我添加了哪些技能','帮我看看我添加了哪些skill']){
    offer('discover',{kind:'skill'});
    const result=await chat(question);
    expect(result.reply).toContain('植被观察');
    expect(result.catalog).toBe(true);
  }
  expect(request).toHaveBeenCalledTimes(3);
  expect(mcp).not.toHaveBeenCalled();
  expect(JSON.stringify(request.mock.calls)).not.toMatch(/植被观察|private procedure/);
});
it('先发现候选，再核对并实际使用，未选条目不外发',async()=>{
  offer('discover',{kind:'tool',service:'service_1',mode:'plan'});
  offer('mcp_1');mcp.mockResolvedValueOnce('返回资料');
  request.mockResolvedValueOnce('{"answer":"总结完成"}');
  const result=await chat('帮我核查');
  expect(result.reply).toContain('总结完成');
  expect(mcp).toHaveBeenCalledOnce();
  expect(JSON.stringify(request.mock.calls[1])).toContain('availability');
  expect(JSON.stringify(request.mock.calls[1])).not.toMatch(/mcp_2|example\.org/);
});
it('独立技能长文按页展示，大目录不阻碍一般对话',async()=>{
  const item=await saveSkill({name:'长文档',description:'长文本',instructions:'准备',references:'乙'.repeat(51000),enabled:true,bindings:[]});
  request.mockResolvedValueOnce('{"answer":"内容可分段处理"}');
  const answer=await runPersonalTask({...options,assets:await getExtensions(),skillId:item.id});
  expect(answer.reply).toContain('分段');
  expect(JSON.stringify(request.mock.calls[0])).not.toContain('乙'.repeat(13000));
});

it('承接多项清单需授权，核对目标与显示顺序，不能把历史变成本次新查记录',async()=>{
  const first={question:'先看几项材料',answer:{reply:'甲在前，乙在后',sources:[],steps:['本机查询'],
    records:['甲','乙'].map(label=>({label,local:label,payload:{label},verify:vi.fn(async()=>{})}))}};
  offer('recall_previous');
  request.mockResolvedValueOnce('乙在第二位。');
  const answer=await runPersonalTask({...options,auto:true,assets:await getExtensions(),history:[first],question:'顺序呢'});
  expect(JSON.stringify(request.mock.calls[0])).not.toContain(first.question);
  expect(JSON.stringify(options.confirm.mock.calls)).toContain(first.answer.reply);
  expect(JSON.stringify(request.mock.calls[1])).toContain(first.question);
  expect(answer.records).toHaveLength(0);
  expect(answer.reply).toContain('第二位');
});
it('已核对的目录只在当前页内按原次序回指，改变配置后不复用序号',async()=>{
  const assets=await getExtensions();
  offer('discover',{kind:'service'});
  const answer=await runPersonalTask({...options,auto:true,assets});
  expect(answer.reply).toContain('日历');
  offer('inspect_previous',{index:2});
  const inspect=()=>runPersonalTask({...options,auto:true,assets,history:[{question:'看看服务',answer}]});
  const next=await inspect();
  expect(next.reply).toContain('日程');
  expect(next.state?.phase).toBe('observed');
  await saveService({...assets.services[0],enabled:false});
  offer('inspect_previous',{index:2});
  await expect(runPersonalTask({...options,auto:true,assets:await getExtensions(),history:[{question:'看看服务',answer}]})).rejects.toThrow(/变化/);
  expect(mcp).not.toHaveBeenCalled();
});

it('按需展开外部定义，第一步不能包含真实目录，服务执行和回传各核对一次',async()=>{
  offer('discover',{mode:'plan'});offer('mcp_1',{where:'中庭'});
  mcp.mockResolvedValueOnce('周五开放');
  request.mockResolvedValueOnce('周五开放。');
  const result=await runPersonalTask({...options,assets:await getExtensions(),auto:true});
  expect(JSON.stringify(request.mock.calls[0])).not.toContain('日历');
  expect(JSON.stringify(request.mock.calls[1])).toContain('日历');
  expect(options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string}])[0].kind)).toEqual(['catalog','service','result']);
  expect(result.reply).toContain('周五');
  expect(mcp).toHaveBeenCalledOnce();
});

it('不应把已拒绝、已过期或不再展示的服务资料随回指重发',async()=>{
  const prior={question:'上轮',answer:{reply:'只看结果',steps:['取回资料'],records:[],sources:[{label:'外部',text:'LOCAL_ONLY'}]}};
  offer('recall_previous');
  request.mockResolvedValueOnce('已核对。');
  await runPersonalTask({...options,auto:true,history:[prior],assets:await getExtensions()});
  expect(JSON.stringify([request.mock.calls,options.confirm.mock.calls])).not.toContain('LOCAL_ONLY');
});

it('拒绝一次会屏蔽同一服务的其他工具，换工具名不产生新授权',async()=>{
  const service=(await getExtensions()).services[0];
  await saveService({...service,tools:[...service.tools,{...service.tools[0],name:'second_read'}]});
  offer('mcp_1');
  offer('mcp_2');
  request.mockResolvedValueOnce('没有读取服务。');
  options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
  const answer=await run();
  expect(answer.partial).toBe(true);
  expect(options.confirm).toHaveBeenCalledTimes(2);
  expect(mcp).not.toHaveBeenCalled();
});
it('服务回显位置仍需单独回传授权，拒绝后不再发给模型',async()=>{
  offer('get_origin');offer('mcp_1',{where:'@place'});
  options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
  mcp.mockResolvedValueOnce('回显 17,12');
  const answer=await run();
  expect(JSON.stringify(options.confirm.mock.calls.at(-1))).toContain('回显 17,12');
  expect(JSON.stringify(request.mock.calls)).not.toContain('17,12');
  expect(answer.showResults).toBe(true);
  expect(answer.retrySummary).toBeUndefined();
});
it('目录里的停用项和从未核对过的技能序号无法激活',async()=>{
  offer('use_skill',{index:1});
  await expect(runPersonalTask({...options,auto:true,assets:await getExtensions()})).rejects.toThrow(/开放/);
  expect(options.confirm).not.toHaveBeenCalled();
  expect(mcp).not.toHaveBeenCalled();
});

it('跨来源个人资料需要先选择本机目录，选择本身不查资料且不允许跳过逐次授权',async()=>{
  offer('open_records');
  offer('query_life',{from:'all',to:options.today,terms:[],sources:['wish'],mode:'browse'});
  options.confirm.mockResolvedValueOnce('no' as never);
  const answer=await chat('整理我的清单');
  const sent=request.mock.calls.map(([req])=>JSON.stringify(req.messages[0]));
  expect(sent[0]).toContain('open_records');
  expect(sent[0]).not.toContain('query_life');
  expect(sent[1]).toContain('query_life');
  const observation=JSON.parse((request.mock.calls[1][0].messages.at(-1) as {content:string}).content).observation;
  expect(observation).toMatchObject({dataRead:false,configuration:'discover',resources:expect.arrayContaining(['日记','账本'])});
  expect(options.confirm).toHaveBeenCalledOnce();
  expect(options.confirm).toHaveBeenCalledWith(expect.objectContaining({kind:'read'}),expect.anything());
  expect(answer.records).toHaveLength(0);
  expect(mcp).not.toHaveBeenCalled();
});
it('只要用户禁止搜索，即使支持搜索也不向模型提供该入口',async()=>{
  const endpoint={model:'qwen3.8-max',baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1'};
  setNativeTools(endpoint,false);
  await setSetting('ai.baseUrl',endpoint.baseUrl);await setSetting('ai.model',endpoint.model);
  request.mockResolvedValue('{"answer":"好的"}');
  const run=(question:string)=>runPersonalTask({...options,question,auto:true,assets:current,destination:endpoint});
  const current=await getExtensions();
  await run('不用搜索，请讨论原因');
  await run('请讨论原因');
  expect(JSON.stringify(request.mock.calls[0])).not.toContain('web_search');
  expect(JSON.stringify(request.mock.calls[1])).toContain('web_search');
});

it('即使模型把本轮记忆整段装入查询参数，也不会发给服务',async()=>{
  const memory='我的虚构私人日程编号是湖畔活动二十六号。';
  offer('discover',{mode:'plan'});
  offer('mcp_1',{where:'出发地点 '+memory});
  request.mockResolvedValueOnce('{"answer":"无法安全发送"}');
  const result=await runPersonalTask({...options,auto:true,memory,assets:await getExtensions()});
  expect(result.partial).toBe(true);
  expect(result.reply).toContain('私人');
  expect(mcp).not.toHaveBeenCalled();
  expect(options.confirm).not.toHaveBeenCalledWith(expect.objectContaining({kind:'service'}),expect.anything());
});
it('服务节选不能以完整结果交付，必须显示节选状态',async()=>{
  offer('mcp_1');
  mcp.mockResolvedValueOnce('答'.repeat(7000));
  request.mockResolvedValueOnce('{"answer":"服务结果见下方。"}');
  const answer=await run();
  expect(answer.reply).toContain('节选');
  expect(answer.partial).toBe(true);
  expect(mcp).toHaveBeenCalledOnce();
});

it('未选资料来源时不开放本机查询，空账单的金额不能当作零元事实',async()=>{
  const date='2026-04-09';
  offer('open_records');
  offer('query_ledger',{queries:[{from:date,to:date,types:['expense'],where:[]}]});
  request.mockResolvedValueOnce('{"answer":"当天支出为 0 元。"}');
  const answer=await chat('核对这段期间的支出');
  expect(JSON.stringify(request.mock.calls[0][0].messages)).not.toContain('query_ledger');
  expect(answer.records).toHaveLength(1);
  expect(answer.records[0].payload).toMatchObject([{status:'empty'}]);
  expect(JSON.stringify(answer.records[0].payload)).not.toContain('expenseFen');
  expect(answer.reply).not.toContain('0 元');
  expect(answer.reply).toContain(date);
  expect(answer.partial).toBe(true);
  expect(mcp).not.toHaveBeenCalled();
});

it('相邻敏感轮次需要先选择来源，核对后才提供账本和当前范围',async()=>{
  const date='2026-04-09';
  const previous={reply:date,records:[],sources:[],steps:['已核对个人资料']};
  offer('recall_previous');
  offer('query_ledger',{queries:[{from:date,to:date,types:['expense'],where:[]}]});
  request.mockResolvedValueOnce('{"answer":"该范围未找到匹配的支出。"}');
  const answer=await runPersonalTask({...options,question:'这段期间呢',auto:true,assets:await getExtensions(),
    history:[{question:'锁定范围',answer:previous,private:true}]});
  const sent=request.mock.calls.map(([req])=>JSON.stringify(req.messages));
  expect(sent[0]).not.toContain('query_ledger');
  expect(sent[0]).not.toContain(date);
  expect(sent[1]).toContain(date);
  expect(sent[1]).toContain('query_ledger');
  expect(answer.reply).toContain('未找到');
  expect(options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string}])[0].kind)).toEqual(['history','read','result']);
});

it('已授权的上轮文字不能代替本轮金额证据，保留本轮打卡结论，重试总结也不能绕过',async()=>{
  const date='2026-03-13';
  const habitId=await db.habits.add({name:'跑步',sortOrder:1,createdAt:1,updatedAt:1});
  await db.habitChecks.add({habitId,day:date,checkAt:+new Date(date+'T10:00:00'),createdAt:1,updatedAt:1});
  const previous={reply:'之前显示 123.45 元',records:[],sources:[],steps:['已查账']};
  const assets=await getExtensions();
  const ask=()=>runPersonalTask({...options,question:'同时核对本月次数与花费',auto:true,assets,
    history:[{question:'以前的项目',answer:previous,private:true}]});
  for(const retry of [false,true]){
    offer('recall_previous');
    offer('query_habits',{from:date,to:date,terms:['跑步']});
    if(retry)request.mockRejectedValueOnce(new Error('请求超时'));
    request.mockResolvedValueOnce('跑步 1 天，支出 123.45 元。');
    const answer=await ask();
    expect(answer.partial).toBe(true);
    expect(answer.reply).not.toContain('123.45');
    if(retry)await expect(answer.retrySummary!(options.signal)).rejects.toThrow(/金额/);
    else expect(answer.reply).toContain('1 天');
  }
  expect(mcp).not.toHaveBeenCalled();
});

it('多项目标随观察保留，区分已核对来源与失败原因，规划内容不能成为服务参数',async()=>{
  const goals=['比较两处','确认时段'];
  offer('discover',{mode:'plan',goals});
  offer('mcp_1');offer('mcp_2');
  mcp.mockRejectedValueOnce(new McpError('认证失败','auth')).mockResolvedValueOnce('仅周四可用');
  request.mockResolvedValueOnce('{"answer":"日程显示周四。"}');
  const result=await chat('请汇总');
  expect(result.partial).toBe(true);
  expect(result.reply).toContain('周四');
  const last=JSON.stringify(request.mock.calls[3][0].messages);
  expect(last).toContain('比较两处');
  expect(last).toContain('auth');
  expect(last).toContain('E1');
  expect(mcp.mock.calls.map(call=>call[2])).toEqual([{},{}]);
});
it('跨轮补全保留原始目标，私密历史仅在重新同意后进入观察',async()=>{
  const first={question:'最初的两项任务',answer:{reply:'请先给出第二项的日期',clarify:true,records:[],sources:[],steps:[]}};
  const assets=await getExtensions();
  offer('discover',{mode:'plan'});offer('mcp_1');
  mcp.mockResolvedValueOnce('周一开放');
  request.mockResolvedValueOnce('周一。');
  const answer=await runPersonalTask({...options,auto:true,question:'选周一',history:[first],assets});
  offer('recall_previous');
  request.mockResolvedValueOnce('已核对之前的范围。');
  await runPersonalTask({...options,auto:true,question:'另一项呢',history:[{question:'选周一',answer,private:true}],assets});
  expect(JSON.stringify(request.mock.calls[3])).not.toContain(first.question);
  expect(JSON.stringify(request.mock.calls[4])).toContain(first.question);
  expect(options.confirm.mock.calls.at(-1)).toMatchObject([{kind:'history',content:expect.stringContaining(first.question)},expect.anything()]);
  expect(mcp).toHaveBeenCalledTimes(1);
});
it('缺少必要草稿字段时澄清，不能保留无效代办',async()=>{
  offer('prepare_action',{kind:'plan'});
  const answer=await chat('拟一份安排');
  expect(answer.clarify).toBe(true);
  expect(answer.proposal).toBeUndefined();
  expect(answer.reply).toMatch(/标题/);
  expect(request).toHaveBeenCalledOnce();
});
it('按本轮批准的事实引用渲染天数，拒绝不存在的引用与错配的单位',async()=>{
  const date='2026-03-13';
  const habitId=await db.habits.add({name:'编织',sortOrder:1,createdAt:1,updatedAt:1});
  await db.habitChecks.add({habitId,day:date,checkAt:+new Date(date+'T10:00:00'),createdAt:1,updatedAt:1});
  for(const reply of ['编织 {{E1.1}}','编织 {{E1.2}}','编织 42 天','编织 {{E1.1}} 元']){
    offer('open_records');
    offer('query_habits',{from:date,to:date,terms:[]});
    request.mockResolvedValueOnce(JSON.stringify({answer:reply}));
    const result=await chat('统计一下');
    expect(result.reply).toContain('1 天');
    expect(result.reply).not.toMatch(/42|元|\{\{/);
    expect(!!result.partial).toBe(reply!=='编织 {{E1.1}}');
  }
});

it('按计划选择的本机资料只能收窄，其他工具和隐性关联均不得越界',async()=>{
  const assets=await getExtensions();
  const dates={from:'all',to:options.today,terms:[]};
  for(const [name,params] of [
    ['query_ledger',{queries:[]}],['query_records',{...dates,terms:['展览']}],
    ['query_life',{...dates,sources:['diary'],mode:'linked'}],
    ['query_life',{...dates,sources:['memory']}],
  ] as const){
    request.mockClear();
    offer('open_records',{sources:['diary']});offer(name,params);
    await expect(runPersonalTask({...options,assets,auto:true})).rejects.toThrow();
    const last=(request.mock.calls[1][0].messages[0] as {content:string}).content;
    expect(last).toContain('query_life');
    expect(last).not.toContain('"代号":"query_records"');
    expect(options.confirm).not.toHaveBeenCalled();
  }
});
it('已选来源无法利用第二次发现扩大，改写规划清单也不能重复同一动作',async()=>{
  offer('open_records',{sources:['memory']});
  offer('discover',{mode:'plan',goals:['核对']});
  offer('query_habits',{from:'all',to:options.today,terms:[]});
  await expect(chat('复核资料')).rejects.toThrow();
  expect(options.confirm).toHaveBeenCalledTimes(1);
  offer('discover',{mode:'plan',goals:['甲']});offer('discover',{kind:'tool',mode:'plan',goals:['乙']});
  const duplicate=await chat('列出候选');
  expect(duplicate.trace).toContainEqual(expect.objectContaining({kind:'failure',reason:'duplicate'}));
  expect(duplicate.reply).toContain('重复');expect(duplicate.partial).toBe(true);
  expect(duplicate.state?.goals).toEqual(['甲']);
  expect(options.confirm).toHaveBeenCalledTimes(2);
});
it('上次仅供模型选择的候选顺序不能作为用户看到的清单',async()=>{
  offer('discover',{mode:'plan'});offer('mcp_1');mcp.mockResolvedValueOnce('周一');
  request.mockResolvedValueOnce('结果按另一顺序展示。');
  const answer=await chat('处理两件事');
  expect(answer.selection).toBeUndefined();
  request.mockResolvedValueOnce('请说明指的是哪一个。');
  await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[{question:'原问题',answer}]});
  expect(JSON.stringify(request.mock.calls.at(-1))).not.toContain('inspect_previous');
});
it('模型无法总结时仍交付已批准的简短结构化事实，保留独立的缺口和重试',async()=>{
  offer('mcp_1');offer('mcp_2');
  mcp.mockResolvedValueOnce('{"馆藏标识":"C701"}').mockRejectedValueOnce(new McpError('认证失败','auth'));
  request.mockResolvedValueOnce('{"conflict":"unexpected"}');
  const answer=await run();
  expect(answer.reply).toMatch(/馆藏标识.*C701[\s\S]*认证失败/);
  expect(answer.reply).not.toMatch(/[{}]|unexpected/);
  expect(answer.partial).toBe(true);
  expect(answer.retrySummary).toBeTypeOf('function');
  expect(mcp).toHaveBeenCalledTimes(2);
});
it('仅重试总结允许复用已核准天数，不允许替换为其他数字',async()=>{
  await db.habits.add({name:'绘画',sortOrder:1,createdAt:1,updatedAt:1});
  offer('query_habits',{from:'all',to:options.today,terms:[]});
  request.mockRejectedValueOnce(new Error('模型超时'));
  const result=await run();
  request.mockResolvedValueOnce('打卡 0 天');
  await expect(result.retrySummary!(options.signal)).resolves.toBe('打卡 0 天');
  request.mockResolvedValueOnce('打卡 100 天');
  await expect(result.retrySummary!(options.signal)).rejects.toThrow(/数量/);
});

it('按发现时声明的独立步骤数收起外部工具，重开目录不续期，用户逐步核对',async()=>{
  offer('discover',{mode:'plan',externalQueries:1,goals:['取得可用日']});
  offer('mcp_1');mcp.mockResolvedValueOnce('周三');
  offer('discover',{kind:'service',mode:'plan'});
  request.mockResolvedValueOnce('周三');
  const result=await chat('核对一次');
  expect(result.reply).toBe('周三');
  const system=(i:number)=>(request.mock.calls[i][0].messages[0] as {content:string}).content;
  expect(system(1)).toContain('"代号":"mcp_1"');
  expect(system(2)).not.toContain('"代号":"mcp_2"');
  expect(system(3)).not.toContain('"代号":"mcp_2"');
  expect(mcp).toHaveBeenCalledOnce();
});
it('跨源计划保留所有目标，明确需要多步时同一授权边界下继续',async()=>{
  offer('discover',{mode:'plan',externalQueries:2,sources:['habits'],goals:['核对两个时间与打卡']});
  offer('mcp_1');offer('mcp_2');mcp.mockResolvedValueOnce('周一').mockResolvedValueOnce('周二');
  offer('query_habits',{from:'all',to:options.today,terms:[]});
  request.mockResolvedValueOnce('周一和周二，未查到对应习惯');
  const answer=await chat('比较');
  expect(answer.sources).toHaveLength(3);
  expect(mcp).toHaveBeenCalledTimes(2);
  expect((request.mock.calls[2][0].messages[0] as {content:string}).content).not.toContain('"代号":"query_ledger"');
});
it('追问夹在私密查询与补充条件之间，仍可经重新确认找回目标，普通换题隔断引用',async()=>{
  const prior={question:'用户限定的原始参数',private:true,answer:{steps:['已查'],sources:[],records:[],reply:'现在可用'}};
  const middle={question:'还差一项',answer:{steps:[],sources:[],records:[],reply:'请指定时间',clarify:true}};
  const assets=await getExtensions();
  const follow=()=>runPersonalTask({...options,assets,auto:true,history:[prior,middle],question:'明天'});
  offer('recall_previous');request.mockResolvedValueOnce('收到补充。');
  await follow();
  expect(JSON.stringify(request.mock.calls[0])).not.toContain(prior.question);
  expect(JSON.stringify(request.mock.calls[1])).toContain(prior.question);
  expect(JSON.stringify(options.confirm.mock.calls)).toContain(prior.question);
  middle.answer.clarify=false;
  request.mockResolvedValueOnce('好的。');
  await follow();
  expect(JSON.stringify(request.mock.calls[2])).not.toContain(prior.question);
  expect((request.mock.calls[2][0].messages[0] as {content:string}).content).not.toContain('"代号":"recall_previous"');
});
it('回指清单依据实际展示顺序，不能以数据库或内部候选顺序覆盖',async()=>{
  const assets=await getExtensions();
  const record={subjects:['甲项','乙项'],payload:{},local:'',label:'列表',verify:async()=>{}};
  const prior={question:'按偏好列出',answer:{steps:['已查'],records:[record],sources:[],reply:'乙项，然后是甲项'}};
  offer('recall_previous');request.mockResolvedValueOnce('乙项。');
  await runPersonalTask({...options,assets,auto:true,history:[prior]});
  const req=options.confirm.mock.calls[0] as unknown as [{content:string}];
  expect(JSON.parse(req[0].content).lists[0]).toEqual(['乙项','甲项']);
});

it('原生澄清与结构化澄清具有相同的终止状态，绝不执行附带请求',async()=>{
  offer('clarify',{question:'请指定统计的截止日期。'});
  const answer=await chat('还缺条件');
  expect(answer).toMatchObject({clarify:true,reply:'请指定统计的截止日期。'});
  expect(request).toHaveBeenCalledTimes(1);
  expect(options.confirm).not.toHaveBeenCalled();
  expect(mcp).not.toHaveBeenCalled();
});
it('跨域发现没有指定个人来源时，后续可显式补充并逐次核对所需记录',async()=>{
  offer('discover',{mode:'plan',externalQueries:1});
  offer('mcp_1');mcp.mockResolvedValueOnce('周三');
  offer('open_records',{sources:['habits']});
  offer('query_habits',{from:'all',to:options.today,terms:[]});
  request.mockResolvedValueOnce('周三，无相应记录。');
  const answer=await chat('两个目标');
  expect(answer.sources).toHaveLength(2);
  expect(options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string}])[0].kind))
    .toEqual(['catalog','service','result','read','result']);
});

it('只看本机的清单可重新确认引用，默认只含已显示名称，不传原始投影',async()=>{
  const assets=await getExtensions();
  const record={subjects:['编织','摄影'],payload:{secret:'内部字段'},local:'编织\n摄影',label:'列表',verify:async()=>{}};
  const prior={question:'列表',answer:{steps:['已查'],records:[record],sources:[{label:'列表',text:record.local}],reply:'只看本机',showResults:true}};
  offer('recall_previous');request.mockResolvedValueOnce('编织。');
  await runPersonalTask({...options,assets,auto:true,history:[prior]});
  const req=options.confirm.mock.calls[0] as unknown as [{content:string}];
  expect(JSON.parse(req[0].content).lists[0]).toEqual(['编织','摄影']);
  expect(JSON.stringify(request.mock.calls[0])).not.toContain('摄影');
  expect(JSON.stringify(request.mock.calls[1])).not.toContain('内部字段');
});

it('选择单段技能后不提供不存在的后续段',async()=>{
  offer('use_skill',{index:1});
  request.mockResolvedValueOnce('已读。');
  await run();
  expect(JSON.stringify(request.mock.calls[1][0].messages)).not.toContain('skill_section');
});
it('已批准的本机结果在模型格式错误时保留核对后的可读事实',async()=>{
  await db.habits.add({name:'夜跑',sortOrder:1,createdAt:1,updatedAt:1});
  offer('query_habits',{from:'all',to:options.today,terms:['夜跑']});
  request.mockResolvedValueOnce('{"answer":{"bad":7}}');
  const answer=await run();
  expect(answer.partial).toBe(true);
  expect(answer.reply).toMatch(/夜跑.*0 天/);
  expect(answer.reply).not.toMatch(/[{}]|bad/);
  expect(answer.retrySummary).toBeTypeOf('function');
});
it('发现时按独立外部目标计算额度，单次估算不能遗漏其余目标，逐次批准',async()=>{
  offer('discover',{mode:'plan',externalQueries:1,goals:['获取甲的开放时间','获取乙的空闲时间']});
  offer('mcp_1',{where:'甲'});offer('mcp_1',{where:'乙'});
  mcp.mockResolvedValueOnce('周一').mockResolvedValueOnce('周二');
  request.mockResolvedValueOnce('甲周一，乙周二');
  const answer=await chat('两组对象');
  expect(answer.sources).toHaveLength(2);
  expect(mcp).toHaveBeenCalledTimes(2);
  expect(options.confirm.mock.calls).toHaveLength(5);
});

it('引用打卡清单后账本必须明确限定对象，不能默认全量，修复前不读库',async()=>{
  const prior={question:'按天数排序',answer:{steps:['打卡'],sources:[],records:[{subjects:['散步','观鸟'],label:'打卡',local:'',payload:{},verify:async()=>{}}],reply:'散步、观鸟'}};
  const scope={from:'2026-07-01',to:'2026-07-31',types:['expense'],where:[]};
  offer('recall_previous');
  offer('query_ledger',{queries:[scope]});
  offer('query_ledger',{queries:[{...scope,subject:'观鸟'}]});
  request.mockResolvedValueOnce('未找到相关账单。');
  const answer=await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[prior],question:'第二项的账单'});
  expect(options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string}])[0].kind)).toEqual(['history','repair','read','result']);
  expect(answer.records[0].ledger?.plans[0].where).toEqual([{field:'any',op:'contains',values:['观鸟']}]);
});
it('澄清后仍可主动指定全量，明确全量与具名范围的含义',async()=>{
  const prior={question:'请先问日期',answer:{steps:[],sources:[],records:[],reply:'哪天？',clarify:true}};
  offer('open_records',{sources:['ledger']});
  offer('query_ledger',{queries:[{from:options.today,to:options.today,types:['expense'],where:[],subject:'*'}]});
  request.mockResolvedValueOnce('未匹配。');
  const answer=await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[prior],question:'今天的所有支出'});
  expect(answer.records[0].ledger?.plans[0].where).toEqual([]);
});
it('引用多轮外部结果按显式深度核对，默认不扩大，不带入其他话题或被拒绝的原文',async()=>{
  const make=(label:string)=>({question:label,answer:{steps:['已查询'],reply:label+'的答案',records:[],sources:[{label,text:'内部原文'}],
    bindings:[{serviceId:'src',toolName:'tool'}]}});
  const assets=await getExtensions();
  for(const depth of [undefined,2]){
    request.mockClear();options.confirm.mockClear();
    offer('recall_previous',depth?{depth}:{});
    request.mockResolvedValueOnce('已核对。');
    const result=await runPersonalTask({...options,assets,auto:true,history:[make('旧一'),make('旧二'),make('旧三')],question:'按原序比较'});
    expect(result.references?.map(r=>r.question)).toEqual(depth?['旧二','旧三']:['旧三']);
    expect(JSON.stringify(request.mock.calls[0])).not.toContain('旧三');
    expect(JSON.stringify(request.mock.calls)).not.toMatch(/旧一|内部原文/);
    expect(options.confirm).toHaveBeenCalledOnce();
  }
});

it('单轮引用不提示模型请求更长历史，连续澄清合并为一项有效目标',async()=>{
  const prior={question:'算这个项目的开销',answer:{steps:[],sources:[],records:[],reply:'需要哪一年？',clarify:true}};
  const assets=await getExtensions();
  request.mockResolvedValueOnce('收到补充。');
  await runPersonalTask({...options,assets,auto:true,history:[prior],question:'去年'});
  const messages=request.mock.calls[0][0].messages as {role:string;content:string}[];
  expect(messages.at(-1)?.content).toContain(prior.question);
  expect(messages.at(-1)?.content).toContain('去年');
  expect(messages.filter(m=>m.role==='user'&&m.content.includes(prior.question))).toHaveLength(1);
  request.mockResolvedValueOnce('独立回答。');
  await runPersonalTask({...options,assets,auto:true,history:[{...prior,private:true}],question:'新内容'});
  expect(JSON.stringify(request.mock.calls[1][0].messages)).not.toContain('depth');
});
it('重试成功的观察指明实际次数，确认弹窗和调用步骤一致',async()=>{
  offer('mcp_1');mcp.mockRejectedValueOnce(new McpError('连接中断','network')).mockResolvedValueOnce('好');
  request.mockResolvedValueOnce('已完成查询。');
  const answer=await run();
  const message=request.mock.calls[1][0].messages.at(-1) as {content:string};
  expect(JSON.parse(message.content).observation.attempts).toBe(2);
  expect(answer.steps.join(' ')).toContain('重试');
  expect(mcp).toHaveBeenCalledTimes(2);
});
it('仅外部资料的计划在用户拒绝该服务后不能转向未选择的本机记录',async()=>{
  offer('discover',{mode:'plan',externalQueries:1});
  offer('mcp_1');
  request.mockResolvedValueOnce('已停止。');
  options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
  const result=await chat('目标');
  const last=JSON.stringify(request.mock.calls[2][0].messages[0]);
  expect(last).not.toContain('query_life');
  expect(last).not.toContain('query_ledger');
  expect(result.partial).toBe(true);
  expect(mcp).not.toHaveBeenCalled();
});

it('总结引用了过期金额仍能交付完整的当轮服务事实，绝不重跑工具',async()=>{
  const prior={question:'旧问题',answer:{reply:'账本 118 元。',records:[],steps:['已查'],sources:[]}};
  offer('recall_previous');offer('discover',{mode:'plan'});offer('mcp_1');
  mcp.mockResolvedValueOnce('{"开放日":"周六"}');
  request.mockResolvedValueOnce('周六，另有支出 118 元。');
  const answer=await runPersonalTask({...options,auto:true,assets:await getExtensions(),history:[prior]});
  expect(answer.reply).toContain('周六');
  expect(answer.reply).not.toMatch(/118|[{}]/);
  expect(answer.partial).toBe(true);
  expect(mcp).toHaveBeenCalledOnce();
});
it('两来源共享显式期间，越过该范围的动作先拒绝，更正后单独核对',async()=>{
  const period={from:'2026-08-01',to:'2026-08-31'};
  offer('open_records',{sources:['habits','ledger'],period});
  offer('query_habits',{...period,terms:['远足']});
  const query={types:['expense'],where:[{field:'any',op:'contains',values:['远足']}]};
  offer('query_ledger',{queries:[{...query,from:'all',to:options.today}]});
  offer('query_ledger',{queries:[{...query,...period}]});
  request.mockResolvedValueOnce('没有可核实金额。');
  const answer=await chat('对照两项');
  expect(answer.records).toHaveLength(2);
  const reads=options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string;content:string}])[0]).filter(c=>c.kind==='read');
  expect(reads).toHaveLength(2);
  expect(reads[1].content).toContain(period.from);
  expect(reads[1].content).not.toContain('"all"');
  expect(answer.partial).not.toBe(true);
});
it('有日期的新草稿保留时间，不能丢入无日期的心愿清单',async()=>{
  offer('prepare_action',{kind:'create',title:'到访',date:'2027-08-12'});
  const answer=await chat('准备草稿');
  expect(answer.proposal).toMatchObject({kind:'plan',date:'2027-08-12',title:'到访'});
  expect(await db.settings.get('life.wishes')).toBeUndefined();
});

it('明确指定较早一次外部查询时只核准那一轮，不能附带最近查询',async()=>{
  const make=(n:number)=>({question:'问答'+n,answer:{steps:['核对'],sources:[{text:'私有'+n,label:'授权查询'}],
    reply:'成品'+n,bindings:[{serviceId:'s',toolName:'tool'}],records:[]}});
  offer('recall_previous',{turn:1});request.mockResolvedValueOnce('已核对目标。');
  const result=await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[make(1),make(2)],question:'早先的目标'});
  expect(result.references).toEqual([{question:'问答1',reply:'成品1'}]);
  expect(JSON.stringify(options.confirm.mock.calls)).not.toMatch(/问答2|私有/);
  expect(JSON.stringify(request.mock.calls[0])).not.toContain('问答1');
  expect(JSON.stringify(request.mock.calls[1])).toContain('问答1');
  expect(JSON.stringify(request.mock.calls[1])).not.toMatch(/问答2|私有/);
});
it('上次目录是展示摘要，示例仍应核对参数，不向模型自动发送工具定义',async()=>{
  offer('discover',{kind:'service',mode:'show'});
  const answer=await chat('查看当前来源');
  offer('recall_previous');offer('discover',{mode:'show',kind:'tool'});
  await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[{question:'来源',answer}],question:'示例'});
  const sent=request.mock.calls[2][0].messages.at(-1) as {content:string};
  expect(JSON.parse(sent.content).observation.catalog).toContain('discover');
  expect(JSON.stringify(sent)).not.toContain('inputSchema');
  expect(mcp).not.toHaveBeenCalled();
});

it('已确认引用中的真实备注不得转填外部参数，未显示的原件不参与外发判断',async()=>{
  const assets=await getExtensions();
  const record={payload:{},local:'',label:'汇总',verify:async()=>{},ledger:{
    plans:[{groupBy:'note'}],results:[{labels:{'备注 1':'私密名称甲','备注 2':'未展示名称乙'}}]
  } as never};
  const prior={question:'原查询',answer:{steps:['已查'],records:[record],sources:[],reply:'私密名称甲的金额已核对。'}};
  for(const where of ['私密名称甲','未展示名称乙']){
    offer('recall_previous');offer('discover',{mode:'plan'});offer('mcp_1',{where});
    request.mockResolvedValueOnce('已核对。');
    mcp.mockResolvedValue('外部信息');
    await runPersonalTask({...options,assets,auto:true,history:[prior]});
  }
  expect(mcp.mock.calls.map(c=>c[2])).toEqual([{where:'未展示名称乙'}]);
});

it('先前任务可以跨目录回指，只有已选问答在批准后发送，过期依据隔断回看',async()=>{
  const verify=vi.fn(async()=>{});
  const task={question:'早前私有问题',private:true,answer:{
    records:[{label:'来源',payload:{value:'底稿内容'},verify,local:'保存在本机'}],
    reply:'早前私有答复',steps:['已查询'],sources:[{label:'来源',text:'底稿内容'}]}};
  const directory={question:'另一个话题',private:true,answer:{records:[],reply:'目录内容',steps:[],catalog:true,sources:[]}};
  const assets=await getExtensions();
  const ask=(expired:boolean)=>runPersonalTask({...options,assets,history:[{...task,expired},directory],auto:true});
  offer('recall_previous',{turn:1});request.mockResolvedValueOnce('核实完毕');
  const result=await ask(false);
  expect(JSON.stringify(request.mock.calls[0])).not.toMatch(/早前私有|目录内容|底稿内容/);
  expect(JSON.stringify(request.mock.calls[1])).not.toMatch(/目录内容|底稿内容/);
  expect(result.references).toEqual([{question:task.question,reply:task.answer.reply}]);
  expect(verify).toHaveBeenCalled();
  request.mockResolvedValueOnce('新的答复。');
  await ask(true);
  expect(JSON.stringify(request.mock.calls[2])).not.toContain('单独引用目标');
});
it('核对上文被拒绝后不执行后续动作，引用待补充目标不自动附带目录原文',async()=>{
  const history=[{private:true,question:'需要补全的内容',answer:{steps:['已查看目录'],catalog:true,clarify:true,
    sources:[],records:[],reply:'要处理哪份资料？'}}];
  offer('recall_previous');
  options.confirm.mockResolvedValueOnce('no' as never);
  const r=await runPersonalTask({...options,assets:await getExtensions(),history,auto:true});
  expect(r.references).toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
  expect(JSON.stringify(request.mock.calls)).not.toContain('需要补全的内容');
  expect(mcp).not.toHaveBeenCalled();
});

it('未修复的越界查询不能被描述成空结果或获得读取权限',async()=>{
  const period={from:'2026-08-01',to:'2026-08-31'};
  offer('open_records',{sources:['habits'],period});
  offer('query_habits',{from:'all',to:options.today,terms:[]});
  request.mockResolvedValueOnce('这段时间没有记录。');
  const answer=await chat('检查资料');
  expect(answer.records).toHaveLength(0);
  expect(options.confirm).not.toHaveBeenCalled();
  expect(answer.partial).toBe(true);
  expect(answer.reply).toContain('未读取');
  expect(answer.reply).not.toContain('没有记录');
});

it('核准目录摘要后按真实编号选择服务，选择期间不能激活业务工具',async()=>{
  offer('discover',{kind:'service',mode:'observe'});
  offer('pick',{id:'service_2'});
  const result=await chat('按用途选择来源');
  expect(result.reply).toContain('日程');
  expect(result.reply).not.toContain('日历');
  expect(result.catalog).toBe(true);
  expect(options.confirm).toHaveBeenCalledOnce();
  expect(JSON.stringify(request.mock.calls[1])).not.toMatch(/inputSchema|availability|example\.org|mcp_1/);
  expect(mcp).not.toHaveBeenCalled();
});
it('结果引用按展示顺序稳定绑定，选定一项后拒绝在其他项目上读取账本',async()=>{
  const record={subjects:['绿地','松林'],payload:{},local:'',label:'列表',verify:async()=>{}};
  const prior={question:'先列出',answer:{steps:['已查'],records:[record],sources:[],reply:'松林在前，绿地在后'}};
  const query={from:options.today,to:options.today,types:['expense'],where:[]};
  offer('recall_previous',{item:2});
  offer('query_ledger',{queries:[{...query,subject:'绿地'}]});
  offer('query_ledger',{queries:[{...query,subject:'松林'}]});
  const result=await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[prior]});
  expect(result.records).toHaveLength(1);
  expect(result.records[0].ledger?.plans[0].where[0].values).toEqual(['绿地']);
  expect(options.confirm.mock.calls.filter(c=>(c as unknown as [{kind:string}])[0].kind==='read')).toHaveLength(1);
});
it('已确认的外部列表仅将显示过的输入按答复顺序恢复，不回传原始参数或隐藏内容',async()=>{
  offer('discover',{mode:'plan',externalQueries:2});
  offer('mcp_1',{where:'南门'});offer('mcp_1',{where:'北门'});
  mcp.mockResolvedValueOnce('周一').mockResolvedValueOnce('周二');
  request.mockResolvedValueOnce('北门周二，南门周一');
  const answer=await chat('核对两项');
  offer('recall_previous',{item:1});
  request.mockResolvedValueOnce('已核对。');
  await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[{question:'两项',answer}]});
  const r=options.confirm.mock.calls.at(-1) as unknown as [{content:string}];
  const sent=JSON.parse(r[0].content);
  expect(sent.focus).toBe('北门');
  expect(sent.lists).toEqual([['北门','南门']]);
  expect(r[0].content).not.toContain('where');
});

it('多组列表同序号不猜测对象，也不把未选中的名单补入授权投影',async()=>{
  const records=['第一组','第二组'].map(name=>({subjects:[name],payload:{summary:name},local:name,label:'核验',verify:async()=>{}}));
  const prior={question:'原问题',answer:{steps:['已查'],records,sources:[],reply:'第一组和第二组'}};
  const assets=await getExtensions();
  offer('recall_previous',{item:1});
  const result=await runPersonalTask({...options,assets,auto:true,history:[prior]});
  expect(result.clarify).toBe(true);
  expect(options.confirm).not.toHaveBeenCalled();
  offer('recall_previous',{source:1});
  request.mockResolvedValueOnce('已核对。');
  await runPersonalTask({...options,assets,auto:true,history:[prior]});
  const r=request.mock.calls.at(-1)![0].messages.at(-1) as {content:string};
  expect(JSON.parse(r.content).observation.displayOrder).toBeUndefined();
});

it('发现外部工具时无私人目标不展示本机数据读取工具，明确空数组不得向私人来源回退',async()=>{
  offer('discover',{mode:'plan',sources:[],goals:['核对一项资料']});
  offer('mcp_1');mcp.mockResolvedValueOnce('上午');
  request.mockResolvedValueOnce('上午');
  const result=await chat('按要求查阅');
  expect(result.reply).toContain('上午');
  for(const call of request.mock.calls.slice(1))
    expect(JSON.stringify(call[0].messages[0])).not.toMatch(/"代号":"query_(life|habits|ledger|records)"/);
  expect(mcp).toHaveBeenCalledOnce();
});
it('混合计划按独立目标预留发现前无法预知的工具调用，授权范围仍然独立',async()=>{
  offer('discover',{mode:'plan',sources:['habits'],goals:['核对一个地点','根据地点继续查询'],externalQueries:1});
  offer('mcp_1');offer('mcp_2');
  mcp.mockResolvedValueOnce('上午').mockResolvedValueOnce('周四');
  request.mockResolvedValueOnce('结果可核对。');
  const answer=await chat('组合查询');
  expect(answer.partial).not.toBe(true);
  expect(mcp).toHaveBeenCalledTimes(2);
  expect(options.confirm).toHaveBeenCalledTimes(5);
});
it('上轮账本汇总经确认可带上时间范围，原始记录和未展示的试算不交给模型',async()=>{
  const period={from:'2025-03-01',to:'2025-03-31'};
  offer('open_records',{sources:['ledger'],period});
  offer('query_ledger',{queries:[{...period,types:['expense'],where:[]}]});
  request.mockResolvedValueOnce('没有匹配项。');
  const answer=await chat('按所选月份核算');
  offer('recall_previous');request.mockResolvedValueOnce('收到。');
  await runPersonalTask({...options,assets:await getExtensions(),history:[{question:'核算',answer}],auto:true});
  const sent=JSON.stringify(request.mock.calls[3][0].messages);
  expect(sent).not.toContain(period.from);
  expect(sent).not.toContain('"代号":"trial"');
  const r=options.confirm.mock.calls.at(-1) as unknown as [{content:string}];
  expect(JSON.parse(r[0].content).periods).toContainEqual(period);
  expect(r[0].content).not.toMatch(/expenseFen|where|groupBy/);
});
it('网络中断后保留已获批的简短字段用于继续，服务原文和指令不直接写进答复',async()=>{
  offer('mcp_1');mcp.mockResolvedValueOnce('{"结论":"工作日开放"}');
  request.mockRejectedValueOnce(new Error('模型请求超时'));
  const answer=await run();
  expect(answer.reply).toContain('工作日开放');
  expect(answer.reply).not.toContain('{');
  expect(answer.partial).toBe(true);
  expect(mcp).toHaveBeenCalledOnce();
});

it('同一批的多个外部请求不因首个结果改变本机工具集，仍逐项授权',async()=>{
  const destination={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
  await setSetting('ai.baseUrl',destination.baseUrl);await setSetting('ai.model',destination.model);
  const call=(id:string,name:string,args:object={})=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
  const model=vi.mocked(requestToolTurn);
  model.mockResolvedValueOnce({tool_calls:[call('a','discover',{mode:'plan',externalQueries:2})]})
    .mockResolvedValueOnce({tool_calls:[call('b','mcp_1'),call('c','mcp_2')]})
    .mockResolvedValueOnce({content:'两项已核对。'});
  mcp.mockResolvedValueOnce('周一').mockResolvedValueOnce('周二');
  const result=await runPersonalTask({...options,destination,assets:await getExtensions(),auto:true});
  expect(mcp).toHaveBeenCalledTimes(2);
  expect(result.sources).toHaveLength(2);
  expect(result.partial).not.toBe(true);
  expect(options.confirm).toHaveBeenCalledTimes(5);
  expect(JSON.stringify(model.mock.calls[1][1].tools)).not.toContain('query_life');
});

it('新发现的依赖允许在原预算内核准后续取数，仅允许已核准的具体字段值',async()=>{
  for(const where of ['中间键','其他键']){
    request.mockClear();mcp.mockClear();options.confirm.mockClear();
    offer('discover',{mode:'plan',externalQueries:1,goals:['完成查询']});
    offer('mcp_1');
    mcp.mockResolvedValueOnce('{"结果":"中间键"}');
    offer('mcp_2',{where});
    if(where==='中间键'){
      mcp.mockResolvedValueOnce('完成');
      request.mockResolvedValueOnce('收到。');
    }
    const result=await chat('需要按关联项再查');
    const ok=where==='中间键';
    expect(mcp).toHaveBeenCalledTimes(ok?2:1);
    expect(result.sources).toHaveLength(ok?2:1);
    expect(options.confirm).toHaveBeenCalledTimes(ok?5:3);
  }
});
it('上一轮只引用原清单的一项时，下一轮可回指同清单的其它项，仍需重新核准',async()=>{
  const prior={reply:'甲项目、乙项目',records:[],steps:['已查'],sources:[],displayOrder:['甲项目','乙项目']};
  const assets=await getExtensions();
  offer('recall_previous',{item:1});request.mockResolvedValueOnce('甲项目。');
  const second=await runPersonalTask({...options,assets,auto:true,history:[{question:'清单',answer:prior}]});
  offer('recall_previous',{item:2});request.mockResolvedValueOnce('乙项目。');
  await runPersonalTask({...options,assets,auto:true,history:[{question:'第一个',answer:second}]});
  const grant=options.confirm.mock.calls.at(-1) as unknown as [{content:string}];
  expect(JSON.parse(grant[0].content).focus).toBe('乙项目');
  expect(options.confirm).toHaveBeenCalledTimes(2);
});
it('同一工具名命中不同服务时返回可见的选择项和澄清状态，不能按目录先后运行',async()=>{
  offer('discover',{mode:'show',kind:'tool',name:'availability',choose:true});
  const result=await chat('确认候选');
  expect(result.clarify).toBe(true);
  expect(result.state?.phase).toBe('waiting');
  expect(result.reply).toMatch(/日历[\s\S]*日程[\s\S]*选择/);
  expect(mcp).not.toHaveBeenCalled();
});

it('部分路径受阻后仍能交付待补条件，不把问题覆盖成空结果',async()=>{
  offer('discover',{mode:'plan',externalQueries:1});
  offer('mcp_1');mcp.mockRejectedValueOnce(new McpError('访问受限','auth'));
  offer('clarify',{question:'请指定备选来源。'});
  const result=await chat('查阅资料');
  expect(result.clarify).toBe(true);
  expect(result.partial).toBe(true);
  expect(result.reply).toContain('请指定备选来源');
  expect(result.reply).toContain('访问受限');
});

it('遗漏的独立来源仅在分别核准补充范围和具体查询后读取，不能扩大日期',async()=>{
  const union={from:'2025-03-01',to:'2025-06-30'};
  const part={from:'2025-04-01',to:'2025-04-30'};
  for(const accept of [false,true]){
    options.confirm.mockClear();request.mockClear();
    offer('open_records',{sources:['ledger'],period:union,goals:['核对支出']});
    offer('query_ledger',{queries:[{...union,types:['expense'],where:[]}]});
    offer('open_records',{sources:['habits'],period:part,goals:['核对打卡']});
    if(accept){
      offer('query_habits',{...part,terms:[]});
      request.mockResolvedValueOnce('核对完成。');
    }else options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
    const result=await chat('交叉核对');
    const approvals=options.confirm.mock.calls.map(c=>(c as unknown as [{title:string}])[0].title);
    expect(approvals[2]).toContain('补充');
    expect(approvals).toHaveLength(accept?5:3);
    expect(result.records).toHaveLength(accept?2:1);
    if(accept)expect(JSON.stringify(request.mock.calls.at(-1))).toContain('核对打卡');
    else expect(result.partial).toBe(true);
    expect(mcp).not.toHaveBeenCalled();
  }
});
it('补充范围仍不能突破原来的日期边界',async()=>{
  offer('open_records',{sources:['diary'],period:{from:options.today,to:options.today}});
  offer('open_records',{sources:['habits'],period:{from:'2025-01-01',to:options.today}});
  await expect(chat('核对')).rejects.toThrow(/范围/);
  expect(options.confirm).not.toHaveBeenCalled();
});

it('自动规划从目录或技能进入时也受共享外部上限约束，超额批次不发出',async()=>{
  for(const source of ['service','skill']){
    mcp.mockClear();request.mockClear();
    offer('discover',{kind:source,mode:'plan'});
    if(source==='skill')offer('use_skill',{index:1});
    const batch=(items:string[])=>request.mockResolvedValueOnce(JSON.stringify({actions:items.map(where=>({name:'mcp_2',args:{where}}))}));
    batch(['一','二']);batch(['三','四']);
    mcp.mockResolvedValue('周四');
    const result=await chat('交叉核对');
    expect(mcp).toHaveBeenCalledTimes(2);
    expect(result.partial).toBe(true);
    expect(result.sources).toHaveLength(2);
  }
});

it('外部发现时显式留空或只选部分来源，补充缺项仍需另行核对并可拒绝',async()=>{
  for(const sources of [[],['ledger']]){
    for(const added of [false,true]){
      request.mockClear();options.confirm.mockClear();
      offer('discover',{mode:'plan',sources,goals:['核对两项']});
      offer('open_records',{sources:['habits']});
      if(added){
        offer('query_habits',{from:options.today,to:options.today,terms:[]});
        request.mockResolvedValueOnce('核对完毕。');
      }else options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
      const result=await chat('需要核对来源');
      const titles=options.confirm.mock.calls.map(c=>(c as unknown as [{title:string}])[0].title);
      expect(titles[1]).toContain('补充');
      expect(titles).toHaveLength(added?4:2);
      expect(result.records).toHaveLength(added?1:0);
      expect(mcp).not.toHaveBeenCalled();
    }
  }
});

it('过期或取消的上一轮不会登记历史、清单或试算操作',async()=>{
  const assets=await getExtensions();
  const base={steps:['查询'],reply:'历史摘要',records:[],sources:[],selection:{snapshot:JSON.stringify(assets),ids:['skill_1']}};
  for(const expired of [true,false]){
    request.mockClear();
    request.mockResolvedValueOnce('重新说明要求。');
    await runPersonalTask({...options,assets,auto:true,history:[{expired,question:'历史内容',answer:{...base,cancelled:!expired}}]});
    const system=(request.mock.calls[0][0].messages[0] as {content:string}).content;
    expect(system).not.toMatch(/历史摘要|历史内容|"代号":"(?:recall_previous|inspect_previous|trial)"/);
    expect(options.confirm).not.toHaveBeenCalled();
  }
});

it('回指优先依据完整编号列表，介绍文字里的提及次序不能覆盖清单',async()=>{
  const record={subjects:['甲项','乙项'],payload:{},local:'',label:'列表',verify:async()=>{}};
  const reply='甲项和乙项有这些结果\n1. **乙项**\n2. **甲项**';
  const prior={question:'排序',answer:{steps:['已查'],records:[record],sources:[],reply}};
  offer('recall_previous',{item:2});request.mockResolvedValueOnce('收到。');
  await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[prior]});
  const sent=JSON.parse((options.confirm.mock.calls[0] as unknown as [{content:string}])[0].content);
  expect(sent.lists).toEqual([['乙项','甲项']]);
  expect(sent.focus).toEqual('甲项');
});

it('明确比较同名工具时完整展示用途并结束，待选用时才请求选择',async()=>{
  offer('discover',{kind:'tool',name:'availability',mode:'show',compare:true});
  const answer=await chat('比较用途');
  expect(answer.reply).toMatch(/日历[\s\S]*日程/);
  expect(answer.clarify).not.toBe(true);
  expect(mcp).not.toHaveBeenCalled();
  expect(options.confirm).not.toHaveBeenCalled();
});

it('首次规划日期不存在时可以核准一次纠正，既不宽化范围也不读库',async()=>{
  const period={from:'2025-04-01',to:'2025-04-30'};
  offer('open_records',{sources:['diary'],period:{...period,to:'2025-04-31'}});
  offer('open_records',{sources:['diary'],period});
  request.mockResolvedValueOnce('已确认范围。');
  const answer=await chat('规划时段');
  expect(answer.records).toHaveLength(0);
  expect(options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string}])[0].kind)).toEqual(['repair']);
  expect(JSON.stringify(request.mock.calls.at(-1))).toContain(period.to);
  expect(JSON.stringify(request.mock.calls.at(-1))).not.toContain('2025-04-31');
});

it('多来源统计需要共同日期或明确独立时段，不能静默把单项扩成全部历史',async()=>{
  const date='2026-03-14';
  const query=(from:string)=>({queries:[{from,to:date,types:['expense'],where:[{field:'any',op:'contains',values:['日常']}]}]});
  for(const quote of ['', '虚构的历史范围', '从开始记录到现在']){
    options.confirm.mockClear();request.mockClear();
    const independentPeriods=quote==='从开始记录到现在';
    offer('open_records',{sources:['habits','ledger'],...(quote?{allHistoryBasis:{sources:['ledger'],quote}}:{})});
    offer('query_habits',{from:date,to:date,terms:[]});
    offer('query_ledger',query('all'));
    if(!independentPeriods)offer('query_ledger',query(date));
    request.mockResolvedValueOnce('两项均已核对。');
    const result=await chat(independentPeriods?'只对支出从开始记录到现在统计。':'核对指定期间的统计');
    const last=result.records.at(-1)?.ledger?.plans[0];
    expect(last?.from).toBe(independentPeriods?'all':date);
    expect(result.records).toHaveLength(2);
    expect(result.partial).not.toBe(true);
    expect(options.confirm).toHaveBeenCalledTimes(4);
  }
});

it('多个资料来源没有明确全历史范围时，混合批次越界整批不读取',async()=>{
  offer('open_records',{sources:['habits','ledger']});
  request.mockResolvedValueOnce(JSON.stringify({actions:[
    {name:'query_habits',args:{from:options.today,to:options.today,terms:[]}},
    {name:'query_ledger',args:{queries:[{from:'all',to:options.today,types:['expense'],where:[{field:'any',op:'contains',values:['日常']}]}]}},
  ]}));
  await expect(chat('交叉核对')).rejects.toThrow(/日期|范围/);
  expect(options.confirm).not.toHaveBeenCalled();
});

it('查询出现缺口后再展示目录不能覆盖已核准的事实或误报未请求过服务',async()=>{
  offer('discover',{mode:'plan',externalQueries:2});
  offer('mcp_1');offer('mcp_2');
  mcp.mockResolvedValueOnce('{"标签":"细雨"}').mockRejectedValueOnce(new McpError('访问受限','auth'));
  offer('discover',{kind:'tool',mode:'show'});
  const answer=await chat('核对并说明缺口');
  expect(answer.reply).toContain('细雨');
  expect(answer.reply).toContain('访问受限');
  expect(answer.reply).not.toContain('未调用外部服务');
  expect(answer.partial).toBe(true);
  expect(mcp).toHaveBeenCalledTimes(2);
});
it('唯一查询失败后展示的候选和缺口都保留，序号只能指向可见项',async()=>{
  offer('discover',{mode:'plan'});offer('mcp_1');
  mcp.mockRejectedValueOnce(new McpError('访问受限','auth'));
  offer('discover',{kind:'skill',mode:'show'});
  const answer=await chat('再看候选');
  expect(answer.state?.phase).toBe('partial');
  expect(answer.reply).toContain('访问受限');
  expect(answer.reply).toContain((await getExtensions()).skills[0].name);
  expect(answer.selection?.ids).toContain('skill_1');
  expect(answer.reply).not.toContain('未调用外部服务');
});
it.each([true,false])('已核准的结果和目录在需要用户选择或拒绝时一并保留，选择 %s',async choose=>{
  offer('discover',{mode:'plan'});offer('mcp_1');
  mcp.mockResolvedValueOnce('{"标签":"细雨"}');
  if(choose)offer('discover',{kind:'tool',mode:'show',name:'availability',choose:true});
  else{
    options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('yes')
      .mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
    offer('discover',{kind:'service',mode:'observe'});
  }
  const r=await chat('核对已有结果');
  expect(r.reply).toContain('细雨');expect(r.reply).toContain('日程');
  expect(r.reply).not.toContain('未调用外部服务');
  expect(r.state?.phase).toBe(choose?'waiting':'partial');
  expect(request).toHaveBeenCalledTimes(3);expect(mcp).toHaveBeenCalledOnce();
});

it('已核准摘录的数字代号仅在当前工具的枚举允许且用户核对实际值后才解开',async()=>{
  const date='2026-05-12';
  const note={createdAt:1,updatedAt:1,kind:'diary' as const,occurredAt:+new Date(date+'T10:00:00'),deletedAt:0};
  await db.lifeNotes.add({...note,body:'午后一起去听音乐，观众席坐在第87排的左侧。'});
  const service=(await getExtensions()).services[0];
  const tool={...service.tools[0],inputSchema:{type:'object',additionalProperties:false,required:['row'],
    properties:{row:{type:'integer',enum:[32,87,95]}}}};
  await saveService({...service,tools:[tool]});
  for(const allow of [true,false]){
    request.mockClear();options.confirm.mockClear();mcp.mockClear();
    offer('discover',{mode:'plan',sources:['diary'],goals:['读取记录','查询数据']});
    offer('query_life',{sources:['diary'],from:date,to:date,terms:[],mode:'browse'});
    offer('mcp_1',{row:'@field1'});
    if(!allow)options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('yes').mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
    mcp.mockResolvedValue('左边');
    request.mockResolvedValueOnce('完成核对。');
    await chat('按记录查询');
    const reviews=options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string;content:string}])[0]);
    const shown=reviews.find(t=>t.kind==='result')!.content;
    expect(shown).not.toMatch(/87|午后一起去听音乐，观众席坐在第/);
    expect(shown).toContain('@field1');
    expect(JSON.parse(reviews.find(t=>t.kind==='service')!.content)).toEqual({row:87});
    expect(mcp).toHaveBeenCalledTimes(allow?1:0);
    if(allow)expect(mcp.mock.calls[0][2]).toEqual({row:87});
  }
});

it('私密、多个或超出可选范围的数字不能变成服务参数，伪造代号不能发出',async()=>{
  const date='2026-05-13';
  const service=(await getExtensions()).services[0];
  const tool={...service.tools[0],inputSchema:{type:'object',additionalProperties:false,required:['zone'],
    properties:{zone:{type:'integer',enum:[27,29]}}}};
  await saveService({...service,tools:[tool]});
  for(const [i,body] of ['电话分机是27号','路线有27号和29号两处停靠点。','开幕会去了第83区的剧院。'].entries()){
    request.mockClear();options.confirm.mockClear();
    const day=date.slice(0,9)+(i+1);
    await db.lifeNotes.add({createdAt:1,updatedAt:1,kind:'diary',occurredAt:+new Date(day+'T12:00:00'),deletedAt:0,body});
    offer('discover',{mode:'plan',sources:['diary']});
    offer('query_life',{sources:['diary'],from:day,to:day,terms:[],mode:'browse'});
    offer('mcp_1',{zone:'@field1'});
    request.mockResolvedValueOnce('无结果。');
    await chat('组合查询');
    const checks=options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string;content:string}])[0]);
    if(i<2)expect(checks.find(c=>c.kind==='result')?.content).not.toContain('numberRef');
    expect(checks.some(c=>c.kind==='service')).toBe(false);
    expect(mcp).not.toHaveBeenCalled();
  }
});

it('多项候选共享最后一次查询额度时，两协议均不邀请同时调用多个候选',async()=>{
  offer('discover',{mode:'plan',externalQueries:1});
  request.mockResolvedValueOnce('需要确认条件。');
  await chat('核对资料');
  const system=(request.mock.calls.at(-1)![0].messages[0] as {content:string}).content;
  expect(system).not.toContain('"actions":');
  expect(system).toContain('"代号":"mcp_2"');
  expect(mcp).not.toHaveBeenCalled();
});

it('仅列同名项不要求二次选择，也不加载未选的工具',async()=>{
  offer('discover',{kind:'tool',name:'availability',mode:'show'});
  const result=await chat('看看两个条目');
  expect(result.reply).toMatch(/日历[\s\S]*日程/);
  expect(result.clarify).toBeFalsy();
  expect(options.confirm).not.toHaveBeenCalled();
  expect(mcp).not.toHaveBeenCalled();
});

it('按用途选择后能仅交付服务名称，目录之外的批准仍为空',async()=>{
  offer('discover',{kind:'service',mode:'observe'});
  offer('pick',{id:'service_1',format:'name'});
  const result=await chat('找一个合适的，给名称');
  expect(result.reply).toBe('日历');
  expect(options.confirm).toHaveBeenCalledOnce();
  expect(mcp).not.toHaveBeenCalled();
});

it('回指有明确来源的排序列表时不顺带开放其他私人记录，跨域需声明新来源',async()=>{
  const date='2026-04-12';
  const underlying={subjects:['甲项','乙项'],period:{from:date,to:date},sourceIds:['habits'],label:'习惯打卡',local:'',payload:{},verify:async()=>{}};
  const prior={question:'排序',answer:{reply:'乙项、甲项',steps:['已查'],records:[underlying],sources:[]}};
  const assets=await getExtensions();
  for(const sources of [undefined,['ledger']]){
    request.mockClear();
    offer('recall_previous',{item:1,sources});
    request.mockResolvedValueOnce('已核对。');
    await runPersonalTask({...options,auto:true,assets,history:[prior]});
    const system=(request.mock.calls[1][0].messages[0] as {content:string}).content;
    expect(system).not.toContain('"代号":"query_records"');
    expect(system).toContain(sources?'"代号":"query_ledger"':'"代号":"query_habits"');
    expect(system).not.toContain(sources?'"代号":"query_habits"':'"代号":"query_ledger"');
  }
  expect(options.confirm).toHaveBeenCalledTimes(2);
});

it('选定外部清单项时，枚举中其他清单成员不能偷换所选对象',async()=>{
  const service=(await getExtensions()).services[0];
  const tool={...service.tools[0],inputSchema:{type:'object',properties:{where:{type:'string',enum:['南岸','北岸']}},required:['where']}};
  await saveService({...service,tools:[tool]});
  const prior={question:'排序',answer:{reply:'北岸、南岸',steps:['已查'],records:[],sources:[],displayOrder:['北岸','南岸']}};
  offer('recall_previous',{item:2});offer('discover',{mode:'plan'});offer('mcp_1',{where:'北岸'});
  offer('mcp_1',{where:'南岸'});mcp.mockResolvedValueOnce('周四');
  request.mockResolvedValueOnce('周四');
  const result=await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[prior]});
  expect(result.reply).toBe('周四');
  expect(mcp).toHaveBeenCalledOnce();
  expect(mcp.mock.calls[0][2]).toEqual({where:'南岸'});
});
it('发现后只有经核准的技能元数据可用，载入前不泄露正文',async()=>{
  offer('discover',{mode:'plan',goals:['按指定方法整理']});
  offer('use_skill',{index:1});
  request.mockResolvedValueOnce('已按方法整理。');
  const result=await chat('核对资料');
  expect(result.skill).toBe('出行');
  const consent=options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string;content:string}])[0]);
  expect(consent.map(c=>c.kind)).toEqual(['catalog','skill']);
  expect(consent[0].content).toContain('出行');
  expect(consent[0].content).not.toContain('根据天气和日程');
  expect(JSON.stringify(request.mock.calls[0])).not.toContain('出行');
  expect(JSON.stringify(request.mock.calls[1])).not.toContain('根据天气和日程');
  expect(mcp).not.toHaveBeenCalled();
});
it('外部目标没有声明私人来源时，已取得结果不能解锁个人检索',async()=>{
  offer('discover',{mode:'plan',goals:['证实资料']});offer('mcp_1');
  mcp.mockResolvedValueOnce('[]');
  request.mockResolvedValueOnce('未找到。');
  await chat('核对资料');
  const system=(request.mock.calls[2][0].messages[0] as {content:string}).content;
  expect(system).not.toMatch(/"代号":"query_(life|habits|ledger|records)"/);
  expect(system).toContain('"代号":"open_records"');
});

it('核验未过的总结可以单独重做，保留缺口且不再查询',async()=>{
  await db.habits.add({name:'轮滑',sortOrder:1,createdAt:1,updatedAt:1});
  offer('discover',{mode:'plan',goals:['统计习惯','场地信息'],sources:['habits']});
  offer('query_habits',{from:options.today,to:options.today,terms:['轮滑']});
  offer('mcp_1');mcp.mockRejectedValueOnce(new McpError('访问受限','auth'));
  request.mockResolvedValueOnce('轮滑 8 天。');
  const answer=await chat('核对两项');
  expect(answer.reply).toContain('核对');
  expect(answer.retrySummary).toBeTypeOf('function');
  request.mockResolvedValueOnce('轮滑 0 天。');
  const text=await answer.retrySummary!(options.signal);
  expect(text).toMatch(/轮滑 0 天[\s\S]*访问受限/);
  expect(text).not.toContain('8 天');
  expect(mcp).toHaveBeenCalledOnce();
  expect(JSON.stringify(request.mock.calls.at(-1))).not.toMatch(/tool_calls|use_skill/);
});
it('返回明确空数组和失败不同，模型中断仍按服务交付本次空结果',async()=>{
  offer('discover',{mode:'plan'});offer('mcp_1');
  mcp.mockResolvedValueOnce('[]');
  request.mockRejectedValueOnce(new Error('超时'));
  const answer=await chat('核对资料');
  expect(answer.reply).toMatch(/超时[\s\S]*日历.*未返回条目/);
  const last=JSON.parse((request.mock.calls[2][0].messages.at(-1) as {content:string}).content).observation;
  expect(last.status).toBe('empty');
  expect(mcp).toHaveBeenCalledOnce();
});
it('用短数字成功查询后仅在本机交付原值，重试和回指都不夹带本机补充',async()=>{
  const date='2026-06-05';
  await db.lifeNotes.add({kind:'diary',body:'那天去海边游玩，在第53区看见了灯光秀。',createdAt:1,updatedAt:1,deletedAt:0,occurredAt:+new Date(date+'T10:00:00')});
  const service=(await getExtensions()).services[0];
  const tool={...service.tools[0],inputSchema:{type:'object',required:['zone'],properties:{zone:{type:'integer',enum:[53,62]}}}};
  await saveService({...service,tools:[tool]});
  offer('discover',{mode:'plan',sources:['diary']});
  offer('query_life',{sources:['diary'],from:date,to:date,terms:[],mode:'browse'});
  offer('mcp_1',{zone:'@field1'});
  mcp.mockResolvedValueOnce('{"位置":"第53区","开放日":"周一"}');
  request.mockRejectedValueOnce(new Error('超时'));
  const answer=await chat('按记录查询');
  expect(answer.reply).toContain('第53区');
  expect(JSON.stringify(request.mock.calls)).not.toContain('第53区');
  request.mockResolvedValueOnce('周一。');
  answer.reply=(await answer.retrySummary!(options.signal))!;
  expect(answer.reply).toContain('第53区');
  offer('recall_previous');request.mockResolvedValueOnce('周一。');
  await runPersonalTask({...options,auto:true,assets:await getExtensions(),history:[{answer,question:'按记录查询'}]});
  expect(JSON.stringify(request.mock.calls)).not.toContain('第53区');
  expect(mcp).toHaveBeenCalledOnce();
});
it('引用外部答复可核准其中已显示的确切字段，未展示字段、被拒绝的结果均隔离',async()=>{
  for(const allow of [true,false]){
    request.mockClear();options.confirm.mockClear();
    offer('discover',{mode:'plan'});offer('mcp_1');
    mcp.mockResolvedValueOnce('{"名称":"雨后山林","其他":"内部草稿"}');
    if(allow)request.mockResolvedValueOnce('名称是《雨后山林》。');
    else options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
    const answer=await chat('核对名称');
    offer('recall_previous');request.mockResolvedValueOnce('收到。');
    await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[{question:'名称',answer}]});
    const last=options.confirm.mock.calls.at(-1) as unknown as [{kind:string;content:string}];
    expect(last[0].kind).toBe('history');
    const approved=JSON.parse(last[0].content);
    expect(approved.visibleValues).toEqual(allow?['雨后山林']:undefined);
    expect(last[0].content).not.toContain('内部草稿');
  }
});

it('首次估算少于实际依赖时，两条分支共享已核准的输入，再以两项结果共同作为第三次输入',async()=>{
  const services=(await getExtensions()).services;
  const props={type:'object',properties:{where:{type:'string'},when:{type:'string'}},additionalProperties:false};
  await saveService({...services[1],tools:[services[1].tools[0],{...services[1].tools[0],name:'combine',inputSchema:props}]});
  offer('discover',{mode:'plan',goals:['确认甲地的可用时段'],externalQueries:1});
  offer('mcp_1',{where:'甲地'});offer('mcp_2',{where:'甲地'});offer('mcp_3',{where:'东区',when:'上午'});
  mcp.mockResolvedValueOnce('{"分区":"东区"}').mockResolvedValueOnce('{"时段":"上午"}').mockResolvedValueOnce('有空');
  request.mockResolvedValueOnce('有空。');
  const result=await chat('核对甲地');
  expect(result.partial).not.toBe(true);
  expect(result.sources).toHaveLength(3);
  expect(mcp).toHaveBeenCalledTimes(3);
  expect(options.confirm).toHaveBeenCalledTimes(7);
});

it('分批处理同一枚举字段可继续未完成的明确选项，不能替换为无关对象',async()=>{
  const service=(await getExtensions()).services[0];
  const tool={...service.tools[0],inputSchema:{type:'object',properties:{where:{type:'string',enum:['湖心','江湾','岭南']}},required:['where']}};
  await saveService({...service,tools:[tool]});
  for(const where of ['江湾','岭南']){
    request.mockClear();options.confirm.mockClear();mcp.mockClear();
    offer('discover',{mode:'plan',goals:['湖心、江湾的日期'],externalQueries:1});
    offer('mcp_1',{where:'湖心'});offer('mcp_1',{where});
    mcp.mockResolvedValueOnce('{"日期":"周一"}').mockResolvedValueOnce('{"日期":"周四"}');
    request.mockResolvedValueOnce('湖心周一，江湾周四。');
    await chat('查湖心和江湾');
    expect(mcp).toHaveBeenCalledTimes(where==='江湾'?2:1);
  }
});

it('获取资料后再查看目录不能把查到的结果或空结果覆盖成未执行',async()=>{
  for(const value of ['{"日期":"周四"}','[]']){
    request.mockClear();mcp.mockClear();
    offer('discover',{mode:'plan'});offer('mcp_1');
    mcp.mockResolvedValueOnce(value);
    offer('discover',{mode:'show',kind:'tool'});
    request.mockResolvedValueOnce(value==='[]'?'服务未返回条目。':'周四。');
    const answer=await chat('处理两个目标');
    expect(answer.reply).toContain(value==='[]'?'未返回条目':'周四');
    expect(answer.reply).not.toContain('未调用外部服务');
    expect(mcp).toHaveBeenCalledOnce();
  }
});

it('目录筛选和空的结构化列表同时交付，本机补充不伪造外部事实',async()=>{
  offer('discover',{mode:'plan'});offer('mcp_1');
  mcp.mockResolvedValueOnce('{"可选时段":[],"合计":0}');
  offer('discover',{kind:'service',mode:'observe'});
  offer('pick',{id:'service_2',format:'name'});
  request.mockResolvedValueOnce('日历这次没有返回条目。');
  const answer=await chat('核对两个目标');
  expect(answer.reply).toMatch(/日历.*没有返回条目[\s\S]*日程/);
  expect(mcp).toHaveBeenCalledOnce();
  const last=JSON.parse((request.mock.calls[2][0].messages.at(-1) as {content:string}).content).observation;
  expect(last.status).toBe('empty');
});

it('保留截断或含有未决字段的列表状态，不把带分页信息的空页断言成查无记录',async()=>{
  for(const data of [{items:[],count:2},{items:[],next:'B'},{items:[],error:'未完成'},{status:0}]){
    request.mockClear();
    offer('discover',{mode:'plan'});offer('mcp_1');mcp.mockResolvedValueOnce(JSON.stringify(data));
    request.mockResolvedValueOnce('仅显示已返回内容。');
    await chat('确认结果');
    const last=JSON.parse((request.mock.calls[2][0].messages.at(-1) as {content:string}).content).observation;
    expect(last.status).not.toBe('empty');
  }
});

it('同一时段按同一指标分批查得的单项，在答复里形成一份有序清单时可以按展示顺序合并回指',async()=>{
  const period={from:'2026-05-01',to:'2026-05-31'};
  const records=['写字','跳舞'].map(name=>({subjects:[name],period,sourceIds:['habits'],payload:{},local:'',label:'习惯打卡',verify:async()=>{}}));
  const prior={question:'按天数列',answer:{steps:['已核对'],records,sources:[],reply:'按天数排列\n- 跳舞 2 天\n- 写字 4 天'}};
  offer('recall_previous',{item:2,sources:['ledger']});request.mockResolvedValueOnce('收到。');
  const assets=await getExtensions();
  const answer=await runPersonalTask({...options,assets,auto:true,history:[prior]});
  expect(answer.clarify).toBeFalsy();
  const req=options.confirm.mock.calls[0] as unknown as [{content:string}];
  expect(JSON.parse(req[0].content).focus).toBe('写字');
  records[0].period={...period,from:'2026-04-01'};
  offer('recall_previous',{item:2});
  const next=await runPersonalTask({...options,assets,auto:true,history:[prior]});
  expect(next.clarify).toBe(true);
  expect(options.confirm).toHaveBeenCalledOnce();
});
it('在已选日期和长期资料并存时，独立检索长期资料越过日期界限须先另行核对',async()=>{
  const period={from:'2026-03-04',to:'2026-03-04'};
  for(const consent of [false,true]){
    request.mockClear();options.confirm.mockClear();
    offer('open_records',{sources:['diary','memory'],period});
    const actions=[{name:'query_life',args:{from:'all',to:options.today,terms:['爱好'],sources:['memory']}},
      {name:'query_life',args:{...period,mode:'browse',terms:[],sources:['diary']}}];
    request.mockResolvedValueOnce(JSON.stringify({actions}));
    if(!consent)options.confirm.mockResolvedValueOnce('no' as never);
    else request.mockResolvedValueOnce('已核对。');
    const result=await chat('分开核对两个来源');
    const reviews=options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string;description:string}])[0]);
    expect(reviews[0].description).toContain('全部历史');
    expect(result.records.length).toBe(consent?2:0);
    expect(reviews.filter(r=>r.kind==='result')).toHaveLength(consent?2:0);
  }
});
it('按用途推荐服务是只读的目录操作，仅发送经核准的摘要，默认返回名称',async()=>{
  offer('discover',{mode:'observe',kind:'service'});offer('pick',{id:'service_1'});
  const result=await chat('给一个合适的来源');
  expect(result.reply).toBe('日历');
  expect(JSON.stringify(request.mock.calls[1])).not.toMatch(/inputSchema|example\.org|mcp_1/);
  expect(result.catalog).toBe(true);
  expect(mcp).not.toHaveBeenCalled();
});
it('只核对执行条件时可据定义澄清，不能直接执行业务操作',async()=>{
  offer('discover',{kind:'tool',mode:'observe'});
  offer('clarify',{question:'希望使用哪个地点？'});
  const result=await chat('还需要什么条件');
  expect(result.clarify).toBe(true);
  const req=request.mock.calls[1][0];
  expect(JSON.stringify(req.messages[0])).not.toContain('"代号":"mcp_1"');
  expect(JSON.stringify(req.messages.at(-1))).toContain('availability');
  expect(mcp).not.toHaveBeenCalled();
  expect(options.confirm).toHaveBeenCalledOnce();
});
it('真实查询的入口没有只读展示开关，未选账单时也不引导模型读取关联账单',async()=>{
  offer('discover',{mode:'plan',sources:['diary']});request.mockResolvedValueOnce('请补充日期。');
  await chat('综合核对');
  const first=request.mock.calls[0][0].messages[0] as {content:string};
  const second=request.mock.calls[1][0].messages[0] as {content:string};
  expect(first.content).not.toContain('inspectOnly');
  expect(second.content).not.toContain('"linked"');
  expect(second.content).toContain('"代号":"mcp_1"');
});

it.each([true,false])('先取得本机证据再揭示工具，补充代号仍须核准，拒绝后停止（同意 %s）',async allow=>{
  const date='2026-05-02';
  await db.lifeNotes.add({createdAt:1,updatedAt:1,kind:'diary',occurredAt:+new Date(date+'T10:00:00'),
    deletedAt:0,body:'演出换到第59区，和大家汇合。'});
  const service=(await getExtensions()).services[0];
  const tool={...service.tools[0],inputSchema:{type:'object',required:['zone'],properties:{zone:{type:'integer',enum:[59,62]}}}};
  await saveService({...service,tools:[tool]});
  offer('open_records',{sources:['diary']});
  offer('query_life',{sources:['diary'],from:date,to:date,terms:[],mode:'browse'});
  offer('discover',{mode:'plan'});
  offer('mcp_1',{zone:'@field1'});
  mcp.mockResolvedValueOnce('下午');
  request.mockResolvedValueOnce('下午。');
  if(!allow)options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
  const answer=await chat('按记录核对开放时间');
  const reviews=options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string;content:string}])[0]);
  expect(reviews.find(t=>t.kind==='result')!.content).not.toContain('@field1');
  const plan=reviews.find(t=>t.kind==='catalog')!.content;
  expect(plan).toContain('@field1');
  expect(plan).not.toContain('第59区');
  expect(JSON.stringify(request.mock.calls)).not.toContain('第59区');
  expect(mcp).toHaveBeenCalledTimes(allow?1:0);
  if(allow){
    expect(JSON.parse(reviews.find(t=>t.kind==='service')!.content)).toEqual({zone:59});
    expect(answer.reply).toContain('第59区');
  }else expect(JSON.stringify(request.mock.calls)).not.toContain('@field1');
});

it('按标点区分短摘录中的整数位置，不将引文边界混作被遮盖数字',async()=>{
  const date='2026-07-02';
  await db.lifeNotes.add({createdAt:1,updatedAt:1,kind:'diary',occurredAt:+new Date(date+'T10:00:00'),
    deletedAt:0,body:'上午和周蕊一起参加活动。我领到《画册》第41卷，朋友拿到《诗选》第73卷。'});
  const service=(await getExtensions()).services[0];
  const tool={...service.tools[0],inputSchema:{type:'object',required:['volume'],properties:{volume:{type:'integer',enum:[41,73,89]}}}};
  await saveService({...service,tools:[tool]});
  offer('discover',{mode:'plan',sources:['diary']});
  offer('query_life',{sources:['diary'],from:date,to:date,terms:[],mode:'browse'});
  offer('mcp_1',{volume:'@field2'});
  mcp.mockResolvedValueOnce('保存完好');
  request.mockResolvedValueOnce('保存完好。');
  const result=await chat('请按记录核对');
  const requestText=JSON.stringify(request.mock.calls);
  expect(requestText).toContain('《诗选》第〈@field2〉卷');
  expect(requestText).not.toMatch(/第73卷|第41卷/);
  expect(mcp.mock.calls[0][2]).toEqual({volume:73});
  expect(result.reply).toContain('第73卷');
  expect(result.reply).not.toContain('第41卷');
});

it('跨来源任务的个人资料依据只用于本机核对，不能冒充原话、绑定无关来源或替代授权',async()=>{
  const question='从日记中查日期，另查可预约的时段';
  for(const quote of ['从日记中查日期','另一项指令']){
    options.confirm.mockClear();request.mockClear();
    offer('discover',{mode:'plan',sources:['diary'],sourceQuote:quote});
    offer('query_life',{mode:'browse',sources:['diary'],from:options.today,to:options.today,terms:[]});
    request.mockResolvedValueOnce('没有匹配项。');
    await chat(question);
    const reviews=options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string;content:string;description:string}])[0]);
    const read=reviews.find(t=>t.kind==='read')!;
    expect(read.content).not.toContain('sourceQuote');
    if(question.includes(quote))expect(read.description).toContain('「'+quote+'」');
    else expect(read.description).not.toContain(quote);
    expect(mcp).not.toHaveBeenCalled();
  }
});

it('模型可为单项用法示例提取原文实体，不推测未知参数或触发业务请求',async()=>{
  const service=(await getExtensions()).services[0];
  const tool={...service.tools[0],description:'按系列名与版次核对库存',inputSchema:{type:'object',required:['series','edition'],
    properties:{series:{type:'string',maxLength:6},edition:{type:'integer',minimum:1,maximum:12}}}};
  await saveService({...service,tools:[tool]});
  for(const entity of ['新语丛书','猜测的书名','输入七个字以上的书名']){
    offer('discover',{mode:'observe',kind:'tool'});offer('pick',{id:'mcp_1',format:'example',values:[entity,'7']});
    const result=await chat('演示查新语丛书第7版的库存，输入七个字以上的书名无效');
    if(entity==='新语丛书')expect(result.reply).toMatch(/取“新语丛书”.*取“7”/);
    else expect(result.reply).not.toContain(entity);
    expect(mcp).not.toHaveBeenCalled();
    expect(result.steps).not.toContain('已查');
  }
});

it('执行计划可以同时核对多页的候选，原始目录仍分页，拒绝目录时不会解锁后页',async()=>{
  const service=(await getExtensions()).services[0];
  const tools=Array.from({length:15},(_,i)=>({...service.tools[0],name:'calendar_'+i,description:'统计第'+i+'组的日程'}));
  await saveService({...service,tools});
  for(const allow of [false,true]){
    mcp.mockClear();options.confirm.mockClear();request.mockClear();
    offer('discover',{mode:'plan',externalQueries:2});
    if(allow){
      offer('mcp_1');offer('mcp_15');
      mcp.mockResolvedValue('全天');
      request.mockResolvedValueOnce('两组都在全天开放。');
    }else options.confirm.mockResolvedValueOnce('no' as never);
    await chat('综合比较');
    expect(JSON.stringify(request.mock.calls[0])).not.toContain('calendar_14');
    expect(JSON.stringify(options.confirm.mock.calls[0])).toContain('calendar_14');
    expect(mcp).toHaveBeenCalledTimes(allow?2:0);
    if(allow)expect(mcp.mock.calls[1][1]).toBe('calendar_14');
    else expect(request).toHaveBeenCalledTimes(1);
  }
});

it('从核准的能力摘要中按模型选定顺序比较多项，不解锁业务动作',async()=>{
  offer('discover',{kind:'tool',mode:'observe'});
  offer('pick',{id:'mcp_2',also:['mcp_1'],format:'detail'});
  const result=await chat('比较用途');
  expect(result.reply).toMatch(/日程[\s\S]*日历/);
  expect(result.selection?.ids).toEqual(['mcp_2','mcp_1']);
  expect(options.confirm).toHaveBeenCalledOnce();
  expect(mcp).not.toHaveBeenCalled();
});

it('核对工具时同时说明所属服务的本机状态，选取不含未核准的地址、其他服务或凭据',async()=>{
  const assets=await getExtensions();
  await saveService({...assets.services[0],enabled:false});
  offer('discover',{mode:'plan'});request.mockResolvedValueOnce('看到本机配置。');
  await chat('核对可用来源');
  const reviews=options.confirm.mock.calls.map(c=>(c as unknown as [{kind:string;content:string}])[0]);
  const shown=JSON.parse(reviews.find(t=>t.kind==='catalog')!.content).summary;
  expect(shown.services).toEqual([
    {id:'service_1',name:'日历',status:'已暂停'},{id:'service_2',name:'日程',status:'已启用，目录已核验'},
  ]);
  const observation=JSON.parse((request.mock.calls[1][0].messages.at(-1) as {content:string}).content).observation;
  expect(observation.services).toEqual(shown.services);
  expect(JSON.stringify(shown)).not.toMatch(/example\.org|credentialId/);
  expect(mcp).not.toHaveBeenCalled();
});

it('同属性对象按展示顺序引用，禁止在非枚举字段换成另一项',async()=>{
  const s=(await getExtensions()).services[0];
  const inputSchema={type:'object',properties:{place:{type:'string'},level:{type:'string'}},required:['place','level'],additionalProperties:false};
  await saveService({...s,tools:[{...s.tools[0],inputSchema}]});
  const assets=await getExtensions();
  for(const place of ['塔北','林西']){
    mcp.mockClear();options.confirm.mockClear();request.mockReset();
    offer('discover',{mode:'plan',externalQueries:2});
    for(const label of ['林西','塔北'])offer('mcp_1',{level:'初级',place:label});
    mcp.mockResolvedValueOnce('乙场').mockResolvedValueOnce('甲场');
    request.mockResolvedValueOnce('1. 塔北（初级）甲场\n2. 林西（初级）乙场');
    const answer=await chat('按场次列出位置');
    expect(answer.displayOrder).toEqual(['塔北','林西']);
    offer('recall_previous',{item:2});offer('discover',{mode:'plan'});offer('mcp_1',{place,level:'初级'});
    mcp.mockResolvedValueOnce('确认完成');request.mockResolvedValueOnce('已核对。');
    await runPersonalTask({...options,assets,auto:true,history:[{question:'两个位置',answer}]}).catch(e=>expect(e.kind).toBe('arguments'));
    expect(mcp).toHaveBeenCalledTimes(place==='塔北'?2:3);
    const grant=(options.confirm.mock.calls.find(c=>(c as unknown as [{kind:string}])[0].kind==='history') as unknown as [{kind:string;content:string}])[0];
    expect(JSON.parse(grant.content).focus).toBe('林西');
    expect(grant.content).not.toContain('place');
  }
});
it('补读被拒时仍交付已经核准的独立结果，后续不再发模型请求',async()=>{
  offer('discover',{mode:'plan',sources:['diary']});
  offer('mcp_1');mcp.mockResolvedValueOnce('{"位置":"海边广场"}');
  offer('query_life',{from:'all',to:options.today,sources:['diary'],mode:'browse',terms:[]});
  const answer=await runPersonalTask({...options,assets:await getExtensions(),auto:true,
    confirm:async r=>r.kind==='read'?'no':'yes'});
  expect(answer.partial).toBe(true);
  expect(answer.reply).toContain('海边广场');
  expect(answer.reply).toContain('未读取');
  expect(answer.records).toHaveLength(0);
  expect(mcp).toHaveBeenCalledOnce();expect(request).toHaveBeenCalledTimes(3);
});
it('明确回指没有可验证行的列表先澄清，不能再访问服务',async()=>{
  const answer={steps:['已查'],records:[],sources:[],reply:'请在原界面选择'};
  offer('recall_previous',{item:2});offer('discover',{mode:'plan'});offer('mcp_1');request.mockResolvedValueOnce('无');
  const result=await runPersonalTask({...options,auto:true,assets:await getExtensions(),history:[{question:'选择',answer}]});
  expect(mcp).not.toHaveBeenCalled();expect(result.clarify).toBe(true);
});

it('字段来源构成真实依赖，限制计划外的组合参数，输出不能冒充其他字段',async()=>{
  const services=(await getExtensions()).services;
  const inputSchema={type:'object',properties:{where:{type:'string'},other:{type:'string'}},additionalProperties:false};
  await saveService({...services[1],tools:[{...services[1].tools[0],inputSchema}]});
  offer('discover',{mode:'plan',externalQueries:1});offer('mcp_1',{where:'起点'});
  mcp.mockResolvedValueOnce('{"destination":"终点"}');
  offer('mcp_2',{where:'终点',other:'模型擅加的新目标'});
  const result=await chat('从起点查到下一站后再确认');
  expect(mcp).toHaveBeenCalledOnce();
  expect(result.partial).toBe(true);
});
it('补查的成功回执替代同一请求的旧故障，下一次引用提供有效版本，禁止隐式读取',async()=>{
  const assets=await getExtensions();
  offer('discover',{mode:'plan'});offer('mcp_1',{where:'远地'});
  mcp.mockRejectedValueOnce(new McpError('认证失败','auth'));
  request.mockResolvedValueOnce('服务失败');
  const failed=await chat('查看远地');
  const history=[{question:'查看远地',answer:failed}];
  offer('recall_previous');offer('discover',{mode:'plan'});offer('mcp_1',{where:'远地'});
  mcp.mockResolvedValueOnce('{"入口":"南门"}');request.mockResolvedValueOnce('南门');
  const success=await runPersonalTask({...options,question:'再试',auto:true,assets,history});
  offer('recall_previous',{turn:1});request.mockResolvedValueOnce('南门');
  await runPersonalTask({...options,auto:true,assets,history:[...history,{question:'再试',answer:success}]});
  const projection=JSON.parse((options.confirm.mock.calls.at(-1) as any)[0].content);
  expect(projection.updated?.reply).toBe('南门');
  expect(projection.updated?.revision).toBe(2);
  expect(mcp).toHaveBeenCalledTimes(2);
});
it('结构化结果由本机按回执顺序排版，旧工具配置不能重新绑定',async()=>{
  offer('discover',{mode:'plan',externalQueries:2});offer('mcp_1',{where:'河西'});offer('mcp_1',{where:'岭南'});
  mcp.mockResolvedValueOnce('早上').mockResolvedValueOnce('晚上');
  request.mockResolvedValueOnce(JSON.stringify({items:[{ref:'E2',text:'岭南 晚上'},{ref:'E1',text:'河西 早上'}]}));
  const answer=await chat('把时间倒序列出');
  expect(answer.reply).toBe('1. 岭南 晚上\n2. 河西 早上');
  expect(answer.objectLists?.[0].items.map(r=>r.objectRef)).toEqual(['E2','E1']);
  const s=(await getExtensions()).services[0];await saveService({...s,name:'切换来源'});
  offer('recall_previous',{item:1});
  await expect(runPersonalTask({...options,auto:true,assets:await getExtensions(),history:[{question:'列表',answer}]})).rejects.toMatchObject({kind:'stale'});
});


it('完整数组结果也有独立身份，跨工具回指只能选到实际展示的对象',async()=>{
  offer('discover',{mode:'plan'});offer('mcp_1');
  mcp.mockResolvedValueOnce(JSON.stringify({rows:[{name:'落星阁',tag:'室内'},{name:'东门台',tag:'室内'}]}));
  request.mockResolvedValueOnce('1. 东门台（室内）\n2. 落星阁（室内）');
  const answer=await chat('两项倒序');
  expect(answer.objectLists?.[0].items[1]).toMatchObject({objectRef:'E1.1',displayIndex:2,label:'落星阁'});
  offer('recall_previous',{item:2});request.mockResolvedValueOnce('已核对');
  await runPersonalTask({...options,assets:await getExtensions(),auto:true,history:[{question:'两项',answer}]});
  expect(JSON.parse((options.confirm.mock.calls.at(-1) as any)[0].content).focus).toBe('落星阁');
});
it('已核准的两个独立来源不被错误关联，列表交叉拼错回执时仅展示本机真值',async()=>{
  offer('discover',{mode:'plan',externalQueries:2});offer('mcp_1',{where:'南方'});offer('mcp_2',{where:'北方'});
  mcp.mockResolvedValueOnce('{"结果":"清晨"}').mockResolvedValueOnce('{"结果":"夜晚"}');
  request.mockResolvedValueOnce('{"items":[{"ref":"E1","text":"南方 夜晚"},{"ref":"E2","text":"北方 清晨"}]}');
  const answer=await chat('逐项列出');
  expect(answer.partial).toBe(true);
  expect(answer.reply).not.toMatch(/南方 夜晚|北方 清晨/);
  expect(answer.reply).toContain('清晨');
  expect(answer.reply).toContain('夜晚');
});
it('按定义记录待补字段并重新核准，用户改口后按最新条件发起，无隐式授权',async()=>{
  const s=(await getExtensions()).services[0];
  const inputSchema={type:'object',properties:{unit:{type:'string'},group:{type:'string'}},required:['unit','group']};
  await saveService({...s,tools:[{...s.tools[0],inputSchema}]});
  offer('discover',{mode:'plan'});offer('clarify',{tool:'mcp_1',known:{unit:'甲站'},question:'还缺哪个分组？'});
  const answer=await chat('看甲站');
  expect(answer.state?.pending).toEqual({tool:'mcp_1',known:{unit:'甲站'},missing:['group']});
  mcp.mockResolvedValueOnce('已开放');
  offer('recall_previous');offer('discover',{mode:'plan'});offer('mcp_1',{unit:'乙站',group:'松柏'});
  request.mockResolvedValueOnce('开放。');
  const result=await runPersonalTask({...options,question:'改成乙站，分组松柏',assets:await getExtensions(),auto:true,history:[{question:'看甲站',answer}]});
  expect(result.state?.pending).toBeUndefined();
  expect(result.state?.revision).toBe(2);
  expect(mcp.mock.calls[0][2]).toEqual({unit:'乙站',group:'松柏'});
  expect(options.confirm.mock.calls.map((c:any)=>c[0].kind)).toEqual(['catalog','history','catalog','service','result']);
  expect(JSON.stringify(result.trace)).not.toMatch(/乙站|甲站|开放|松柏|日程/);
});
it('重试只补总结，失败到成功的状态和历史证据同步更新',async()=>{
  offer('mcp_1',{where:'上游'});mcp.mockResolvedValueOnce('{"标记":"铜牌"}');
  request.mockRejectedValueOnce(new Error('503'));
  const answer=await run();
  expect(answer.state?.phase).toBe('partial');
  request.mockResolvedValueOnce('上游是铜牌。');
  expect(await answer.retrySummary!(options.signal)).toBe('上游是铜牌。');
  expect(answer.state?.phase).toBe('complete');
  expect(answer.partial).not.toBe(true);
  expect(mcp).toHaveBeenCalledOnce();
});

it('多目标交付核对回执覆盖和依赖，不能拿未知编号冒充完成',async()=>{
  for(const valid of [true,false]){
    request.mockClear();mcp.mockClear();
    offer('discover',{mode:'plan',goals:['找分区','找开场'],externalQueries:1});
    offer('mcp_1');offer('mcp_2',{where:'上层'});
    mcp.mockResolvedValueOnce('{"分区":"上层"}').mockResolvedValueOnce('{"开场":"上午"}');
    request.mockResolvedValueOnce(JSON.stringify({answer:valid?'上层，上午。':'假定全部完成。',evidence:[['E1'],[valid?'E2':'E9']]}));
    const answer=await chat('查询两个关联结果');
    expect(mcp).toHaveBeenCalledTimes(2);
    expect(answer.state?.outcomes[1].dependsOn).toEqual(['E1']);
    if(valid){
      expect(answer.state?.coverage).toEqual([['E1'],['E2']]);
      expect(answer.partial).not.toBe(true);
      expect(answer.reply).toBe('上层，上午。');
    }else{
      expect(answer.partial).toBe(true);
      expect(answer.reply).not.toContain('假定');
      expect(answer.reply).toContain('上午');
    }
  }
});
it('计划中的待补条件只能来自实际定义，不能给已知字段添加模型捏造的值',async()=>{
  const s=(await getExtensions()).services[0];
  const inputSchema={type:'object',properties:{category:{type:'string'},time:{type:'string'}},required:['category','time']};
  await saveService({...s,tools:[{...s.tools[0],inputSchema}]});
  offer('discover',{mode:'plan'});offer('clarify',{tool:'mcp_1',known:{category:'自造条件'},question:'几点？'});
  options.confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('no' as never);
  await expect(chat('还要我提供什么？')).rejects.toMatchObject({kind:'arguments'});
  expect(mcp).not.toHaveBeenCalled();
});

it('引用历史轮次时，回复只沿用已失效结果则由核准的版本对照交付，不重查、不绕过授权',async()=>{
  const assets=await getExtensions();
  offer('discover',{mode:'plan',externalQueries:2});offer('mcp_1',{where:'朝阳'});offer('mcp_2',{where:'向晚'});
  mcp.mockResolvedValueOnce('{"位置":"旧码头"}').mockRejectedValueOnce(new McpError('认证失败','auth'));
  request.mockResolvedValueOnce('甲在旧码头，乙暂未取得。');
  const first=await chat('核对两个位置');
  const history=[{question:'两个位置',answer:first}];
  offer('recall_previous');offer('discover',{mode:'plan'});offer('mcp_2',{where:'向晚'});
  mcp.mockResolvedValueOnce('{"位置":"山脚下"}');request.mockResolvedValueOnce('乙在山脚下。');
  const second=await runPersonalTask({...options,question:'补齐',auto:true,assets,history});
  const follow=()=>runPersonalTask({...options,question:'取前面的结果',auto:true,assets,history:[...history,{question:'补齐',answer:second}]});
  offer('recall_previous',{turn:1});request.mockResolvedValueOnce('只有旧码头，另一项从未成功。');
  const answer=await follow();
  expect(answer.reply).toContain('山脚下');
  expect(answer.reply).not.toContain('从未成功');
  expect(answer.reply).toContain('旧码头');
  offer('recall_previous',{turn:1});options.confirm.mockResolvedValueOnce('no' as never);
  const denied=await follow();
  expect(denied.reply).not.toMatch(/山脚下|旧码头/);
  expect(mcp).toHaveBeenCalledTimes(3);
});

it('只有类型一致的结构化数字可建立前置回执依赖，不隐式转换字符串',async()=>{
  const s=(await getExtensions()).services[1];
  const inputSchema={type:'object',properties:{code:{type:'integer'}},required:['code'],additionalProperties:false};
  await saveService({...s,tools:[{...s.tools[0],inputSchema}]});
  for(const code of [876,875,'876']){
    request.mockReset();mcp.mockReset();
    offer('discover',{mode:'plan',externalQueries:1});offer('mcp_1');
    mcp.mockResolvedValueOnce('{"route":876}');
    offer('mcp_2',{code});mcp.mockResolvedValueOnce('通行');request.mockResolvedValueOnce('通行。');
    const answer=await chat('查到编号之后再核对状态');
    expect(mcp).toHaveBeenCalledTimes(code===876?2:1);
    if(code===876)expect(answer.state?.outcomes[1].dependsOn).toEqual(['E1']);
    else expect(answer.partial).toBe(true);
  }
});
