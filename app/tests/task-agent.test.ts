import 'fake-indexeddb/auto';
import {it,expect,vi,beforeEach} from 'vitest';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {saveSkill,saveService,getExtensions} from '../src/core/repo/extensionRepo';
import {runPersonalTask} from '../src/core/repo/taskAgent';
import {callMcpTool,McpError} from '../src/core/mcpClient';
import {requestAiChat} from '../src/core/repo/aiRepo';
vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn()}));
vi.mock('../src/core/mcpClient',async original=>({...await original<object>(),callMcpTool:vi.fn()}));
const destination={model:'test',baseUrl:'https://example.invalid/v1'};
const options={question:'帮我按空闲时间安排行程',today:'2026-12-14',signal:new AbortController().signal,destination,
  confirm:vi.fn(async()=>'yes' as const),origin:vi.fn(async()=>({place:'17,12',lat:12,lng:17})),check:async()=>{}};
const run=async()=>runPersonalTask({...options,assets:await getExtensions()});
const request=vi.mocked(requestAiChat),mcp=vi.mocked(callMcpTool);
const offer=(name:string,args:object={})=>request.mockResolvedValueOnce(JSON.stringify({name,args}));
beforeEach(async()=>{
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
it('模型直接猜答案时提醒查证，仍没有依据不把数字当结论',async()=>{
  request.mockResolvedValue('{"answer":"总计 99999 元"}');
  const result=await run();
  expect(request).toHaveBeenCalledTimes(2);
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
