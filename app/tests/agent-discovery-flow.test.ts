import {setNativeTools} from '../src/core/aiChatOptions';
import 'fake-indexeddb/auto';
import {beforeEach,expect,it,vi} from 'vitest';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {getExtensions,saveService,saveSkill} from '../src/core/repo/extensionRepo';
import {runPersonalTask,type ReviewRequest} from '../src/core/repo/taskAgent';
import {requestAiChat,requestToolTurn} from '../src/core/repo/aiRepo';
import {callMcpTool} from '../src/core/mcpClient';
vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn(),requestToolTurn:vi.fn(),AiConfigError:class extends Error{}}));
vi.mock('../src/core/mcpClient',async original=>({...await original<object>(),callMcpTool:vi.fn()}));
const model=vi.mocked(requestAiChat),remote=vi.mocked(callMcpTool);
const destination={baseUrl:'https://example.invalid/v1',model:'offline'};
const offer=(name:string,args:object)=>model.mockResolvedValueOnce(JSON.stringify({name,args}));
const token=()=>crypto.randomUUID().slice(0,8);
const confirm=vi.fn(async(_r:ReviewRequest):Promise<'yes'|'no'>=>'yes');
const run=async(auto=true,target=destination)=>runPersonalTask({question:token(),auto,assets:await getExtensions(),today:'2026-11-11',
  signal:new AbortController().signal,destination:target,confirm,origin:async()=>false,check:async()=>{}});
const actions=(i:number)=>(model.mock.calls[i][0].messages[0] as {content:string}).content;
const approvals=()=>confirm.mock.calls.map(([r])=>r.kind);
beforeEach(async()=>{
  setNativeTools(destination,false); // 复用兼容协议的模拟回复
  vi.resetAllMocks();confirm.mockResolvedValue('yes');await db.delete();await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl);await setSetting('ai.model',destination.model);
  for(let i=0;i<2;i++){
    const serviceId=crypto.randomUUID(),toolName='f_'+token();
    const inputSchema={type:'object',properties:{['v_'+token()]:{type:'string'}},additionalProperties:false};
    await saveService({id:serviceId,name:token(),url:'https://isolated.invalid/'+token(),auth:'none',enabled:true,verified:true,
      tools:[{name:toolName,description:token(),inputSchema,enabled:true,readOnlyHint:true}]});
    await saveSkill({name:token(),description:token(),instructions:'private-'+token(),enabled:true,bindings:[{serviceId,toolName}]});
  }
});
it('查看目录即交付，附带目标不触发二次申请，也不暴露用户资产',async()=>{
  offer('discover',{mode:'show',kind:'skill',goals:['A']});
  const r=await run();
  expect(r.reply).toContain((await getExtensions()).skills[0].name);
  expect(r.state).toMatchObject({phase:'observed',outcomes:[],targets:[{status:'open'}]});
  expect(r.reply).toMatch(/未加载.*技能|未使用.*技能/);
  expect(r.trace?.at(-1)).toMatchObject({kind:'finish',phase:'finished'});
  expect(r.partial).toBeFalsy();expect(model).toHaveBeenCalledTimes(1);
  expect(actions(0)).toContain('"代号":"discover"');
  expect(actions(0)).not.toMatch(/find_tools|recommend|private-|isolated.invalid/);
  expect(confirm).not.toHaveBeenCalled();expect(remote).not.toHaveBeenCalled();
});
it.each([0,1])('核准唯一候选后能直接加载技能 %i，按实际绑定收窄工具',async i=>{
  const {skills,services}=await getExtensions(),chosen=skills[i];
  offer('discover',{mode:'observe',kind:'skill',name:chosen.name});
  offer('use_skill',{index:i+1});model.mockResolvedValueOnce('已收到做法。');
  const r=await run();
  expect(approvals()).toEqual(['catalog','skill']);expect(r.skill).toBe(chosen.name);
  expect(actions(1)).toContain('"代号":"use_skill"');
  expect(JSON.stringify(model.mock.calls.slice(0,2))).not.toMatch(/private-|isolated.invalid/);
  expect(JSON.stringify(model.mock.calls[1])).not.toContain(skills[1-i].name);
  const owner=services.findIndex(s=>s.id===chosen.bindings[0].serviceId);
  expect(actions(2)).toContain('"代号":"mcp_'+(owner+1)+'"');
  expect(actions(2)).not.toContain('"代号":"mcp_'+(2-owner)+'"');
  expect(remote).not.toHaveBeenCalled();
});
it('目录声明不能充当执行回执，普通文本不能触发操作',async()=>{
  offer('discover',{mode:'observe',kind:'skill'});
  model.mockResolvedValueOnce('已经按照技能办理完成，远端操作成功。');
  const r=await run();
  expect(r.reply).not.toContain('办理完成');expect(r.reply).toContain((await getExtensions()).skills[0].name);
  expect(r.reply).toContain('尚未');expect(approvals()).toEqual(['catalog']);expect(remote).not.toHaveBeenCalled();
});
it('按已核准条目继续需要再核对定义和实际参数，拒绝后不再提供该服务',async()=>{
  offer('discover',{mode:'observe',kind:'tool'});
  offer('pick',{id:'mcp_2',format:'use'});offer('mcp_2',{});
  confirm.mockImplementation(async r=>r.kind==='service'?'no':'yes');
  model.mockResolvedValueOnce('结束。');
  const r=await run();
  expect(approvals()).toEqual(['catalog','catalog','service']);
  expect(actions(1)).not.toContain('"代号":"mcp_2"');
  expect(actions(2)).toContain('"代号":"mcp_2"');expect(actions(2)).not.toContain('"代号":"mcp_1"');
  expect(actions(3)).not.toContain('"代号":"mcp_2"');
  expect(r.partial).toBe(true);expect(remote).not.toHaveBeenCalled();
});
it('改变筛选字段仍返回原候选时，停止重复核对',async()=>{
  const {skills}=await getExtensions();
  offer('discover',{mode:'observe',kind:'skill',name:skills[0].name});
  offer('discover',{mode:'observe',id:'skill_1',goals:[token()]});
  const r=await run();
  expect(r.trace).toContainEqual(expect.objectContaining({kind:'failure',reason:'duplicate'}));
  expect(r.state).toMatchObject({phase:'partial',targets:[]});
  expect(r.reply).toContain(skills[0].name);expect(r.reply).toContain('重复');
  expect(approvals()).toEqual(['catalog']);expect(remote).not.toHaveBeenCalled();
});
it('重复声明同一已核准候选的目标不再追加，同名的两个原目标仍各自保留',async()=>{
  const goals=[token()];goals.push(goals[0]);
  offer('discover',{mode:'observe',kind:'skill',goals});
  offer('discover',{mode:'show',id:'skill_1',goals});
  const r=await run();
  expect(r.state?.targets.map(t=>t.id)).toEqual(['G1','G2']);
  expect(r.state?.phase).toBe('observed');expect(approvals()).toEqual(['catalog']);
});
it('调整未命中类别的排列不会再次弹出相同摘要授权',async()=>{
  const query=token();
  offer('discover',{mode:'observe',kinds:['tool','skill'],query});
  offer('discover',{mode:'observe',kinds:['skill','tool'],query});
  model.mockResolvedValueOnce('没有结果。');
  const r=await run();
  expect(approvals()).toEqual(['catalog']);
  expect(r.trace).toContainEqual(expect.objectContaining({kind:'failure',reason:'duplicate'}));
});
it('没有目标笔记时拒绝加载技能也需保留未执行状态',async()=>{
  offer('discover',{mode:'observe',kind:'skill'});
  offer('use_skill',{index:1});
  confirm.mockResolvedValueOnce('yes').mockResolvedValueOnce('no');
  const r=await run();
  expect(r.state?.phase).toBe('partial');
  expect(approvals()).toEqual(['catalog','skill']);
  expect(model).toHaveBeenCalledTimes(2);expect(remote).not.toHaveBeenCalled();
});
it('同名比较可以本机交付，执行时同一组候选必须等用户选择',async()=>{
  const skills=(await getExtensions()).skills;
  await saveSkill({...skills[0],name:skills[1].name});
  const find={kind:'skill',name:skills[1].name};
  offer('discover',{mode:'show',...find,compare:true});
  const compared=await run();
  expect(compared.state?.phase).toBe('observed');
  expect(compared.selection?.ids).toHaveLength(2);
  offer('discover',{mode:'plan',...find});
  const choose=await run();
  expect(choose.state?.phase).toBe('waiting');expect(choose.reply).toContain('选择');
  expect(confirm).not.toHaveBeenCalled();expect(remote).not.toHaveBeenCalled();
});
it.each([true,false])('仅开放本机范围不能充当技能回执，自动模式 %s',async auto=>{
  if(auto)offer('open_records',{sources:['diary']});
  offer('discover',{mode:'observe',kind:'skill'});
  model.mockResolvedValueOnce('已经按技能处理完成。');
  const r=await run(auto);
  expect(r.reply).not.toContain('处理完成');expect(r.reply).toContain('尚未');
  expect(approvals()).not.toContain('skill');expect(remote).not.toHaveBeenCalled();
});
it.each([{sources:[]},{sources:['diary']}])('拒绝外部服务后，切换目录不能恢复已关闭的本机查询范围 %j',async ({sources})=>{
  offer('discover',{mode:'plan'});offer('mcp_1',{});
  confirm.mockImplementation(async r=>r.kind==='service'?'no':'yes');
  offer('discover',{mode:'plan',kind:'service',sources});
  model.mockResolvedValueOnce('结束。');
  const r=await run();
  expect(r.partial).toBe(true);expect(approvals()).toEqual(['catalog','service']);
  expect(model).toHaveBeenCalledTimes(3);expect(remote).not.toHaveBeenCalled();
});
it('计划带筛选条件时不额外发送未命中的技能',async()=>{
  offer('discover',{mode:'plan',state:'disabled'});
  model.mockResolvedValueOnce('没有匹配项。');
  await run();
  for(const item of (await getExtensions()).skills)
    expect(JSON.stringify([confirm.mock.calls,model.mock.calls])).not.toContain(item.name);
  expect(remote).not.toHaveBeenCalled();
});
it('本机显示空目录不发送摘要、不请求下一轮，保留缺项说明',async()=>{
  offer('discover',{mode:'show',name:'missing-'+token()});
  const r=await run();
  expect(r.reply).toMatch(/没有|未找到|未匹配/);
  expect(model).toHaveBeenCalledTimes(1);expect(confirm).not.toHaveBeenCalled();expect(remote).not.toHaveBeenCalled();
});
it('选择观察空匹配时只核准空集，可更换范围后直接选择，未获准的候选不可用',async()=>{
  const {skills}=await getExtensions();
  offer('discover',{mode:'observe',kind:'skill',name:'missing-'+token()});
  offer('discover',{mode:'observe',kind:'skill',name:skills[1].name});
  offer('pick',{id:'skill_2',format:'name'});
  const r=await run();
  expect(approvals()).toEqual(['catalog','catalog']);
  expect(JSON.parse(confirm.mock.calls[0][0].content)).toMatchObject({items:[],total:0,coverage:{status:'empty'}});
  expect(actions(1)).not.toMatch(/"代号":"(?:pick|use_skill)"/);
  expect(JSON.stringify(model.mock.calls)).not.toContain(skills[0].name);
  expect(r.reply).toBe(skills[1].name);
  expect(r.state).toMatchObject({phase:'observed',outcomes:[]});
  expect(remote).not.toHaveBeenCalled();
});
it.each(['plan','observe'])('拒绝 %s 只交付本机展示，带目标时保留受阻状态',async mode=>{
  offer('discover',{mode,kind:'skill',goals:[token()]});
  confirm.mockResolvedValueOnce('no');
  const r=await run();
  expect(r.state).toMatchObject({phase:'partial',outcomes:[],targets:[{status:'blocked'}]});
  expect(r.reply).toContain((await getExtensions()).skills[0].name);
  expect(approvals()).toEqual(['catalog']);expect(model).toHaveBeenCalledTimes(1);
  expect(remote).not.toHaveBeenCalled();
});
it('仅加载技能未取得目标依据，不能当作已完成的业务',async()=>{
  offer('discover',{mode:'observe',kind:'skill',goals:[token()]});
  offer('use_skill',{index:1});model.mockResolvedValueOnce('已收到做法。');
  const r=await run();
  expect(r.state?.phase).not.toBe('complete');
  expect(r.reply).toContain('尚未');
  expect(approvals()).toEqual(['catalog','skill']);expect(remote).not.toHaveBeenCalled();
});
it('已明确不选择私人来源，拒绝服务后不能借规划补开',async()=>{
  offer('discover',{mode:'plan',sources:[]});offer('mcp_1',{});
  confirm.mockImplementation(async r=>r.kind==='service'?'no':'yes');
  offer('discover',{mode:'plan',kind:'service',sources:['diary']});
  model.mockResolvedValueOnce('结束。');
  await run();
  expect(approvals()).toEqual(['catalog','service']);expect(remote).not.toHaveBeenCalled();
});
it('已核准目录后回复截断，仍交付可用事实和明确缺口',async()=>{
  offer('discover',{mode:'observe',kind:'skill'});
  model.mockRejectedValueOnce(Object.assign(new Error('raw_fault'),{kind:'truncated'}));
  const r=await run();
  expect(r.partial).toBe(true);expect(r.reply).toContain('截断');
  expect(r.reply).toContain((await getExtensions()).skills[0].name);
  expect(r.reply).not.toContain('raw_fault');expect(remote).not.toHaveBeenCalled();
});
it('原生动作中附带的空文本不会覆盖本机选定的名称',async()=>{
  const target={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
  await setSetting('ai.baseUrl',target.baseUrl);await setSetting('ai.model',target.model);
  const call=(name:string,args:object)=>vi.mocked(requestToolTurn).mockResolvedValueOnce({
    content:'',tool_calls:[{id:token(),type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  call('discover',{mode:'observe',kind:'service'});call('pick',{id:'service_2'});
  const r=await run(true,target);
  expect(r.reply).toBe((await getExtensions()).services[1].name);
  expect(approvals()).toEqual(['catalog']);expect(remote).not.toHaveBeenCalled();
});
