import {setNativeTools} from '../src/core/aiChatOptions';
import 'fake-indexeddb/auto';
import {it,expect,vi,beforeEach} from 'vitest';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {saveService,getExtensions} from '../src/core/repo/extensionRepo';
import {runPersonalTask,type ReviewRequest} from '../src/core/repo/taskAgent';
import {callMcpTool,McpError} from '../src/core/mcpClient';
import {requestAiChat} from '../src/core/repo/aiRepo';
import {newState,reviseGoals,observeState,coverGoals} from '../src/core/repo/agentState';
import {replayTrace} from '../src/core/agentTrace';

vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn(),requestToolTurn:vi.fn(),AiConfigError:class extends Error{}}));
vi.mock('../src/core/mcpClient',async original=>({...await original<object>(),callMcpTool:vi.fn()}));
const destination={model:'offline',baseUrl:'https://example.invalid/v1'};
const request=vi.mocked(requestAiChat),service=vi.mocked(callMcpTool);
const offer=(name:string,args:object={})=>request.mockResolvedValueOnce(JSON.stringify({name,args}));
const reviews:ReviewRequest[]=[];
const run=async(question:string,deny?:(r:ReviewRequest)=>boolean)=>runPersonalTask({
  question,destination,today:'2026-12-15',auto:true,assets:await getExtensions(),
  check:async()=>{},origin:async()=>false,signal:new AbortController().signal,
  confirm:async info=>{reviews.push(info);return deny?.(info)?'no':'yes';}
});
beforeEach(async()=>{
  setNativeTools(destination,false); // 复用兼容协议的模拟回复
  vi.resetAllMocks();reviews.length=0;await db.delete();await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl);await setSetting('ai.model',destination.model);
  const tool={name:'sample',description:'按版本核实纸型',enabled:true,readOnlyHint:true as const,
    inputSchema:{type:'object',additionalProperties:false,properties:{edition:{type:'string'},size:{type:'integer'}},required:['edition','size']}};
  for(const name of ['西馆','南馆'])await saveService({id:crypto.randomUUID(),name,url:'https://example.invalid/'+encodeURIComponent(name),auth:'none',enabled:true,verified:true,tools:[tool]});
});
it('目标修订稳定标识，错误版本和非法组合不能部分提交',()=>{
  const s=newState();
  reviseGoals(s,['原件','备份']);observeState(s,{status:'received',source:'样本',ref:'E1'});
  coverGoals(s,[['E1'],['E1']]);
  reviseGoals(s,[],[{operation:'replace',id:'G2',version:1,text:'新版'}]);
  expect(s.targets).toMatchObject([{id:'G1',version:1,status:'covered'},{id:'G2',version:2,status:'open'}]);
  const before=structuredClone(s);
  expect(()=>reviseGoals(s,[],[{operation:'cancel',id:'G1',version:1},{operation:'cancel',id:'G2',version:1}])).toThrow();
  expect(s).toEqual(before);
  reviseGoals(s,[],[{operation:'cancel',id:'G2',version:2}]);
  expect(s.goals).toEqual(['原件']);
  expect(s.coverage).toBeUndefined();
});
it('澄清保留确有出处的输入，不把不确定的候选记为用户选择',async()=>{
  offer('discover',{mode:'plan',goals:['取纸型']});
  offer('clarify',{tool:'mcp_1',known:{size:12,edition:'待确认的版本'},question:'甲、乙两版要哪一个？'});
  const a=await run('尺寸12，可选甲、乙两版，还缺什么？');
  expect(a.reply).toContain('哪一个');
  expect(a.state?.pending).toEqual({tool:'mcp_1',known:{size:12},missing:['edition']});
  expect(a.state?.phase).toBe('waiting');
  expect(service).not.toHaveBeenCalled();
});
it('观察目录后还可以补问，不为介绍用途触发外部工具',async()=>{
  offer('discover',{mode:'observe',kind:'tool'});
  offer('clarify',{question:'还缺哪版，请选定。'});
  const a=await run('帮我核对所缺条件');
  expect(a.clarify).toBe(true);
  expect(reviews.some(r=>r.kind==='catalog')).toBe(true);
  expect(service).not.toHaveBeenCalled();
});
it('工具返回不自动覆盖多项目标，纯文与结构化答复均不允许空口宣告完成',async()=>{
  for(const body of ['已经办完','{"answer":"已经办完"}']){
    offer('discover',{mode:'plan',goals:['取版式','取纸型']});offer('mcp_1',{edition:'蓝',size:7});
    service.mockResolvedValueOnce('竖式');
    request.mockResolvedValueOnce(body);
    const a=await run('查询两项资料');
    expect(a.partial).toBe(true);
    expect(a.reply).not.toContain('已经办完');
    expect(a.state?.phase).toBe('partial');
    expect(replayTrace(a.trace!).phase).toBe('partial');
  }
});
it('重试批准前已展示核实的部分，拒绝不消除上游事实',async()=>{
  offer('discover',{mode:'plan',externalQueries:2});
  offer('mcp_1',{edition:'橙',size:9});offer('mcp_2',{edition:'橙',size:9});
  service.mockResolvedValueOnce('横排').mockRejectedValueOnce(new McpError('暂时不可用','busy'));
  request.mockResolvedValueOnce('横排，另一路未查到');
  const a=await run('分别核查两处',info=>info.title.includes('重试'));
  expect(reviews.find(r=>r.title.includes('重试'))?.summary).toContain('横排');
  expect(service).toHaveBeenCalledTimes(2);expect(a.partial).toBe(true);
  expect(replayTrace(a.trace!).phase).toBe('partial');
  expect(a.reply).toContain('横排');
});
it('无新回执时保留通过澄清动作给出的追问，拒绝后不绕行',async()=>{
  offer('discover',{mode:'plan'});offer('mcp_1',{edition:'青',size:7});
  request.mockResolvedValueOnce(JSON.stringify({clarify:'两份候选中要看哪一份？'}));
  const a=await run('核对选项',info=>info.kind==='service');
  expect(a.reply).toContain('哪一份');expect(a.clarify).toBe(true);
  expect(service).not.toHaveBeenCalled();
});


it('同一回执要有独立可见依据才可覆盖两项，格式不会改变结论',async()=>{
  for(const body of ['乙组：栗色；甲组：紫色',JSON.stringify({answer:'乙组：栗色；甲组：紫色',evidence:[['E1']]}),
    JSON.stringify({answer:'已核对完毕。',evidence:[['E1'],['E1']]})]){
    offer('discover',{mode:'plan',goals:['核对乙组','核对甲组']});offer('mcp_2',{edition:'紫',size:9});
    service.mockResolvedValueOnce(JSON.stringify({甲组:['紫色'],乙组:['栗色']}));
    request.mockResolvedValueOnce(body);
    const a=await run('核对两组的色彩');
    if(body.includes('完毕')){
      expect(a.partial).toBe(true);
      expect(a.reply).not.toContain('已核对完毕');
      expect(a.state?.coverage).toBeUndefined();
    }else{
      expect(a.state?.coverage).toEqual([['E1'],['E1']]);
      expect(a.reply).toBe('乙组：栗色；甲组：紫色');
      const trace=replayTrace(JSON.parse(JSON.stringify(a.trace)));
      expect(trace.task?.goals.map(g=>g.status)).toEqual(['covered','covered']);
      expect(trace.task?.id).toBe(a.state?.id);
      expect(JSON.stringify(a.trace)).not.toMatch(/紫色|栗色|核对|sample|example/);
    }
  }
});
it('只选来源时，运行时提供真实进度，不能声称遭拒或已读取',async()=>{
  offer('open_records',{sources:['wish'],goals:['查询个人资料']});
  request.mockResolvedValueOnce('资料读取遭拒，无法办理。');
  const a=await run('核对我保存的心愿');
  expect(a.reply).not.toContain('遭拒');
  expect(a.reply).toContain('尚未读取');
  expect(a.partial).toBe(true);
  expect(a.records).toHaveLength(0);
});
it('审批时更换目标、内容或用途均停止，禁止借用旧许可',async()=>{
  for(const key of ['target','content','description'] as const){
    offer('discover',{mode:'plan'});offer('mcp_2',{edition:'蓝',size:8});
    await expect(run('确认尺寸',info=>{
      if(info.kind==='service')info[key]+='发生替换';
      return false;
    })).rejects.toThrow(/变化/);
    expect(service).not.toHaveBeenCalled();
  }
});
it('单独重试总结使用新授权和独立终态，不重新执行工具',async()=>{
  offer('discover',{mode:'plan'});offer('mcp_1',{edition:'紫',size:9});
  service.mockResolvedValueOnce('{"形式":"对开"}');
  request.mockRejectedValueOnce(new Error('503'));
  const a=await run('查询形式');
  expect(replayTrace(a.trace!).phase).toBe('partial');
  request.mockResolvedValueOnce('对开');
  await expect(a.retrySummary!(new AbortController().signal)).resolves.toBe('对开');
  expect(replayTrace(a.trace!)).toMatchObject({phase:'finished',summaries:1});
  expect(reviews.at(-1)?.kind).toBe('summary');
  expect(service).toHaveBeenCalledOnce();
});


it('本机命中不代表取到事实，不储存工具无法证明的占位值',async()=>{
  offer('open_records',{sources:['wish'],goals:['确认缺失的规格']});
  offer('query_life',{sources:['wish'],mode:'browse',terms:[],from:'all',to:'2026-12-15'});
  offer('clarify',{question:'请补充实际规格。',tool:'query_life',known:{value:'待定'}});
  const a=await run('按已保存的心愿核对规格');
  expect(a.reply).toContain('请补充实际规格。');
  expect(a.state?.phase).toBe('waiting');
  expect(a.state?.pending).toBeUndefined();
  expect(service).not.toHaveBeenCalled();
});
it('许可绑定接收方、字段、对象和用途，变更或使用过后不能再次提交',async()=>{
  const {oneUsePermit}=await import('../src/core/outbound');
  const fields={recipient:'甲',object:31,field:'高度',purpose:'读取'};
  const once=oneUsePermit(()=>fields);
  expect(once()).toBe(true);expect(once()).toBe(false);
  for(const k of Object.keys(fields)){
    const snapshot={...fields};
    const permit=oneUsePermit(()=>snapshot);
    Object.assign(snapshot,{[k]:'替换'});
    expect(permit()).toBe(false);Object.assign(snapshot,fields);expect(permit()).toBe(false);
  }
});
it('不把没有实际匹配的数字子串当作用户给定的必要条件',async()=>{
  offer('discover',{mode:'plan'});
  offer('clarify',{question:'请补充版本。',tool:'mcp_1',known:{size:9}});
  await expect(run('尺寸为 19',r=>r.kind==='repair')).rejects.toMatchObject({kind:'arguments'});
  expect(service).not.toHaveBeenCalled();
});


it('完整空回执只能证明没有返回条目，不允许补成成功事实或伪造后续执行',async()=>{
  offer('discover',{mode:'plan',goals:['取得主件','核实对应附件']});
  offer('mcp_1',{edition:'蓝',size:5});
  service.mockResolvedValueOnce('[]');
  request.mockResolvedValueOnce(JSON.stringify({answer:'已取得特殊附件。',evidence:[['E1']]}));
  const a=await run('合成查询');
  expect(a.reply).toContain('未返回条目');
  expect(a.reply).not.toContain('特殊附件');
  expect(a.partial).toBe(true);
  expect(a.state?.targets.every(t=>t.status==='blocked')).toBe(true);
  expect(service).toHaveBeenCalledOnce();
});
it('异常类别进入可复算轨迹，不保留正文、参数或认证详情',async()=>{
  offer('discover',{mode:'plan'});offer('mcp_1',{edition:'蓝',size:19});
  service.mockRejectedValueOnce(new McpError('登录已过期','auth'));
  request.mockResolvedValueOnce('已完成');
  const a=await run('查询版次');
  const tape=JSON.stringify(a.trace);
  expect(tape).not.toMatch(/蓝|登录|sample|19号|西馆|版次|http/);
  expect(replayTrace(JSON.parse(tape)).failures).toEqual(['auth']);
  expect(a.reply).not.toContain('已完成');
});

it('只有命中标记时，不能把模型自述的行为当作用户确实参加的活动',async()=>{
  const today='2026-12-15';
  await db.lifeNotes.add({createdAt:1,updatedAt:1,kind:'diary',occurredAt:+new Date(today+'T10:00:00'),
    deletedAt:0,body:'展演的密码请保密。'});
  offer('open_records',{sources:['diary']});
  offer('query_life',{sources:['diary'],terms:['展演'],from:today,to:today});
  request.mockResolvedValueOnce('你确实参加了展演。');
  const a=await run('帮我查保存的记录');
  expect(a.records[0].payload).toMatchObject({items:[{matchOnly:true}]});
  expect(a.reply).not.toContain('确实参加');
  expect(a.reply).toContain('命中');
  expect(a.partial).toBe(true);
  expect(a.retrySummary).toBeUndefined();
});
it('空服务结果没有业务事实，不能由普通或结构化答复宣称已办妥',async()=>{
  for(const body of ['办理成功。','{"answer":"办理成功。"}']){
    offer('discover',{mode:'plan'});offer('mcp_2',{edition:'甲',size:4});
    service.mockResolvedValueOnce('[]');
    request.mockResolvedValueOnce(body);
    const a=await run('核对样本');
    expect(a.reply).not.toContain('办理成功');
    expect(a.reply).toContain('未返回条目');
    expect(a.state?.outcomes[0].status).toBe('empty');
  }
});

it('同文交付项按独立编号计数，改成同名或撤销其中一项都不影响另一项',()=>{
  const s=newState();
  reviseGoals(s,['核对','核对']);
  expect(s.targets.map(t=>t.id)).toEqual(['G1','G2']);
  observeState(s,{source:'来源一',status:'received',ref:'E1'});
  observeState(s,{source:'来源二',status:'received',ref:'E2'});
  expect(()=>coverGoals(s,[['E1']])).toThrow();
  coverGoals(s,[['E1'],['E2']]);
  reviseGoals(s,['附页'],[{operation:'cancel',id:'G1',version:1}]);
  reviseGoals(s,[],[{operation:'replace',id:'G3',version:1,text:'核对'}]);
  expect(s.goals).toEqual(['核对','核对']);
  expect(s.targets).toMatchObject([
    {id:'G1',status:'cancelled',version:2},
    {id:'G2',status:'covered',version:1,refs:['E2']},
    {id:'G3',status:'open',version:2},
  ]);
  const snapshot=structuredClone(s);
  expect(()=>reviseGoals(s,Array(5).fill('核对'))).toThrow();
  expect(s).toEqual(snapshot);
});

it('手动任务仅预先开放的候选工具不构成查询目标，本地展示不要求把目录再次发给模型',async()=>{
  offer('discover',{mode:'show',kind:'service'});
  const answer=await runPersonalTask({
    question:'查阅这份清单',destination,today:'2026-12-15',auto:false,assets:await getExtensions(),
    check:async()=>{},origin:async()=>false,signal:new AbortController().signal,
    confirm:async info=>{reviews.push(info);return info.kind==='task'?'yes':'no';}
  });
  expect(reviews.map(r=>r.kind)).toEqual(['task']);
  expect(request).toHaveBeenCalledTimes(1);
  expect(service).not.toHaveBeenCalled();
  expect(answer.reply).toContain('西馆');
  expect(answer.state?.phase).toBe('observed');
});
