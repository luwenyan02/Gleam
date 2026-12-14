import 'fake-indexeddb/auto';
import {it,expect,vi,beforeEach} from 'vitest';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {saveSkill,saveService,getExtensions} from '../src/core/repo/extensionRepo';
import {runPersonalTask} from '../src/core/repo/taskAgent';
import {callMcpTool} from '../src/core/mcpClient';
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
  offer('mcp_1');mcp.mockRejectedValueOnce(new Error('连接失败')).mockResolvedValueOnce('成功');
  request.mockResolvedValueOnce('{"answer":"查到结果"}');
  const result=await run();
  expect(mcp).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(options.confirm.mock.calls)).toContain('重试');
  expect(result.sources[0].text).toBe('成功');
});
