import 'fake-indexeddb/auto';
import { beforeEach,afterEach,it,expect,vi } from 'vitest';
import { db } from '../src/core/db';
import { setSetting } from '../src/core/repo/settingsRepo';
import { secretStore } from '../src/core/secretStore';
import { nativeToolEndpoint, setNativeTools } from '../src/core/aiChatOptions';
import { detectModelTools } from '../src/core/repo/aiRepo';
import { requestPlans } from '../src/core/repo/readPlanner';
import { agentTransport } from '../src/core/repo/agentTransport';
import { runTaskLoop } from '../src/core/taskLoop';

const custom={baseUrl:'https://synthetic.invalid/v1',model:'synthetic-model'};
const native={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
const messages=[{role:'system',content:'任务说明'},{role:'user',content:'上一轮的问题'},
  {role:'assistant',content:'上一轮的回答'},{role:'user',content:'这次问题'}];
const network=vi.fn();
const run=vi.fn(async(args:unknown)=>({value:{items:[args]}}));
const schema={type:'function',function:{name:'look',description:'查看',parameters:{
  type:'object',properties:{key:{type:'string'}},additionalProperties:false}}};
const tools=()=>[{schema,label:'查看',run}];
const base={messages,tools,signal:new AbortController().signal,check:async()=>{}};
const config=async(destination:typeof custom)=>{
  await setSetting('ai.model',destination.model);
  await setSetting('ai.baseUrl',destination.baseUrl);
};
const json=(content:string,reason='stop')=>new Response(JSON.stringify({choices:[{message:{content},finish_reason:reason}]}));
const sse=(parts:string[],reason='stop')=>new Response([...parts.map(content=>({delta:{content}})),{finish_reason:reason,delta:{}}]
  .map(choice=>'data: '+JSON.stringify({choices:[choice]})+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}});
const body=(index:number)=>JSON.parse(network.mock.calls[index][1].body);
const setup=(onDelta?:(text:string)=>void)=>({...base,request:agentTransport(custom,onDelta)});
beforeEach(async()=>{
  await db.delete();await db.open();
  await config(custom);
  setNativeTools(custom,false);
  setNativeTools(native,true);
  await secretStore.set('ai.apiKey','synthetic-test');
  vi.stubGlobal('fetch',network);
});
afterEach(async()=>{
  await secretStore.remove('ai.apiKey');
  vi.unstubAllGlobals();vi.resetAllMocks();
});

it('安全模型地址默认优先使用工具，不按厂商或型号分流',()=>{
  const other='https://new.example.net/v1';
  expect(nativeToolEndpoint(other,'other')).toBe(other+'/chat/completions');
  expect(nativeToolEndpoint(native.baseUrl,'another')).toBe(native.baseUrl+'/chat/completions');
  expect(nativeToolEndpoint(other+'/responses','another')).toBe(other+'/chat/completions');
  for(const baseUrl of [other+'?wrong=1',other+'#','http://example.net','https://user@host.invalid']){
    expect(nativeToolEndpoint(baseUrl,'other')).toBeUndefined();
  }
  expect(nativeToolEndpoint(other,' ')).toBeUndefined();
});

it('明确不支持工具时仅切换一次，同一模型后续直接使用兼容请求',async()=>{
  const endpoint={...custom,model:'declines-tools'};
  await config(endpoint);
  network.mockResolvedValueOnce(new Response(JSON.stringify({error:{code:'unsupported_parameter',param:'tools'}}),{status:400}))
    .mockResolvedValueOnce(json('{"answer":"可以继续"}')).mockResolvedValueOnce(json('{"answer":"第二轮"}'));
  for(const text of ['可以继续','第二轮'])expect(await runTaskLoop({...base,request:agentTransport(endpoint)})).toBe(text);
  expect(body(0).tools).toEqual([schema]);
  expect(body(1).tools).toBeUndefined();
  expect(body(2).tools).toBeUndefined();
  expect(nativeToolEndpoint(endpoint.baseUrl,endpoint.model)).toBeUndefined();
  expect(nativeToolEndpoint(endpoint.baseUrl,'other')).toBeTruthy();
  expect(network).toHaveBeenCalledTimes(3);
  expect(run).not.toHaveBeenCalled();
});

it('已有工具执行时不重跑本轮或转发结果',async()=>{
  const endpoint={...custom,model:'late-rejection'};
  await config(endpoint);
  const tool_calls=[{id:'first',type:'function',function:{name:'look',arguments:'{}'}}];
  network.mockResolvedValueOnce(new Response(JSON.stringify({choices:[{message:{tool_calls},finish_reason:'tool_calls'}]})))
    .mockResolvedValueOnce(new Response(JSON.stringify({error:{param:'tools',code:'unsupported_parameter'}}),{status:400}));
  await expect(runTaskLoop({...base,request:agentTransport(endpoint)})).rejects.toThrow();
  expect(run).toHaveBeenCalledOnce();
  expect(network).toHaveBeenCalledTimes(2);
});

it('普通对话保留角色与历史，首轮可直接流式文字答复',async()=>{
  network.mockResolvedValueOnce(sse(['普通','回答']));
  const onDelta=vi.fn();
  expect(await runTaskLoop(setup(onDelta))).toBe('普通回答');
  expect(body(0).messages.slice(1)).toEqual(messages.slice(1));
  expect(body(0).messages[0].content).toContain(JSON.stringify(schema.function.parameters));
  expect(body(0).tools).toBeUndefined();
  expect(onDelta.mock.calls).toEqual([['普通'],['普通回答']]);
  expect(run).not.toHaveBeenCalled();
  expect(network).toHaveBeenCalledTimes(1);
});

it('流中协议片段不展示，后续观察仅在最终复核后展示',async()=>{
  network.mockResolvedValueOnce(sse([' ','{','"name":"look",','"args":{"key":"甲"}}']))
    .mockResolvedValueOnce(sse(['最终答复']));
  const onDelta=vi.fn();
  expect(await runTaskLoop(setup(onDelta))).toBe('最终答复');
  expect(onDelta).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledOnce();
  expect(JSON.stringify(body(1).messages)).toContain('甲');
  expect(body(1).messages.some((m:{role:string})=>m.role==='tool')).toBe(false);
});

it('兼容旧回复和显式澄清，口语中的工具名称不执行',async()=>{
  const onReady=vi.fn(),onClarify=vi.fn(),request=agentTransport(custom,undefined,onReady);
  network.mockResolvedValueOnce(json('{"reply":"随便聊聊。","readyToSummarize":true}'))
    .mockResolvedValueOnce(json('{"clarify":"请补上年份。"}'))
    .mockResolvedValueOnce(json('请执行 look。'));
  expect(await runTaskLoop({...base,request,onClarify})).toBe('随便聊聊。');
  expect(onReady).toHaveBeenCalledWith(true);
  expect(await runTaskLoop({...base,request,onClarify})).toBe('请补上年份。');
  expect(onClarify).toHaveBeenCalledWith('请补上年份。');
  expect(await runTaskLoop({...base,request,onClarify})).toBe('请执行 look。');
  expect(run).not.toHaveBeenCalled();
});

it.each(['{"name":"look","args":{},"answer":"同时回答"}','{"name":"look","args":[]}',
  '{"name":"look","args":"{}"}','{"name":"look"}','{"name":"look","args":{}','{"clarify":"问题","answer":"答案"}',
  '{"name":"look","args":{},"name":"other"}','{"name":"other","name":"look","args":{}}'
])('非法或冲突指令零执行，不自动重发 %#',async content=>{
  network.mockResolvedValueOnce(json(content));
  await expect(runTaskLoop(setup())).rejects.toThrow();
  expect(network).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
});

it('仅经明确同意修复一次，格式错误的原文不重发',async()=>{
  const confirmRepair=vi.fn(async()=>true);
  network.mockResolvedValueOnce(json('{"bad":"机密片段"}')).mockResolvedValueOnce(json('{"answer":"恢复"}'));
  expect(await runTaskLoop({...setup(),confirmRepair})).toBe('恢复');
  expect(JSON.stringify(body(1))).not.toContain('机密片段');
  expect(confirmRepair).toHaveBeenCalledOnce();
  network.mockResolvedValueOnce(json('{')).mockResolvedValueOnce(json('{'));
  await expect(runTaskLoop({...setup(),confirmRepair})).rejects.toMatchObject({kind:'format'});
  expect(confirmRepair).toHaveBeenCalledTimes(2);
  expect(network).toHaveBeenCalledTimes(4);
});

it('用户拒绝修复不重发，同意后配置已变仍不重发',async()=>{
  network.mockResolvedValueOnce(json('{')).mockResolvedValueOnce(json('{'));
  await expect(runTaskLoop({...setup(),confirmRepair:async()=>false})).rejects.toMatchObject({kind:'format'});
  await expect(runTaskLoop({...setup(),confirmRepair:async()=>{await config(native);return true}})).rejects.toThrow(/变化/);
  expect(network).toHaveBeenCalledTimes(2);
});

it('修复占用模型轮数，末轮不执行任何工具',async()=>{
  const confirmRepair=vi.fn(async()=>true);
  for(let i=0;i<3;i++)network.mockResolvedValueOnce(json(JSON.stringify({name:'look',args:{key:String(i)}})));
  network.mockResolvedValueOnce(json('{')).mockResolvedValueOnce(json('{"name":"look","args":{}}'));
  await expect(runTaskLoop({...setup(),confirmRepair})).rejects.toThrow(/上限|工具/);
  expect(confirmRepair).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledTimes(3);
  expect(network).toHaveBeenCalledTimes(5);
});

it.each(['length','content_filter','tool_calls'])('不采纳截断或拒绝的输出，不尝试重发 %s',async reason=>{
  const confirmRepair=vi.fn(async()=>true);
  for (const response of [json('{"name":"look","args":{}}',reason),sse(['{"name":"look","args":{}}'],reason)]){
    network.mockResolvedValueOnce(response);
    await expect(runTaskLoop({...setup(()=>{}),confirmRepair})).rejects.toThrow();
  }
  expect(confirmRepair).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(network).toHaveBeenCalledTimes(2);
});

it.each([400,404,422,401,403,429,500,503])('无法证明工具不兼容的错误 %i 不重发或降级',async status=>{
  await config(native);
  network.mockResolvedValueOnce(new Response('服务端原文',{status}));
  const request=runTaskLoop({...base,request:agentTransport(native)});
  if ([400,404,422].includes(status)) await expect(request).rejects.toMatchObject({status});
  else await expect(request).rejects.toThrow();
  expect(network).toHaveBeenCalledOnce();
  expect(body(0).tools).toEqual([schema]);
  expect(nativeToolEndpoint(native.baseUrl,native.model)).toBeTruthy();
});

it.each([401,403,429,500,503])('连接后的工具检测遇到 %i 保留原有能力判断',async status=>{
  await config(native);
  network.mockResolvedValueOnce(new Response('tools not supported',{status}));
  await detectModelTools(native);
  expect(nativeToolEndpoint(native.baseUrl,native.model)).toBeTruthy();
  expect(network).toHaveBeenCalledOnce();
});

it('模型不接受具体参数时，不改变整个模型的能力判断',async()=>{
  await config(native);
  const error={param:'tools[0].function.parameters',message:'Unsupported field in tools[0].function.parameters'};
  network.mockResolvedValueOnce(new Response(JSON.stringify({error}),{status:400}));
  await expect(runTaskLoop({...base,request:agentTransport(native)})).rejects.toMatchObject({status:400,unsupported:false});
  expect(network).toHaveBeenCalledOnce();
  expect(nativeToolEndpoint(native.baseUrl,native.model)).toBeTruthy();
});

it('超出错误正文读取上限的内容不影响模型能力判断',async()=>{
  await config(native);
  network.mockResolvedValueOnce(new Response(' '.repeat(8192)+'Tools are not supported',{status:400}));
  await expect(runTaskLoop({...base,request:agentTransport(native)})).rejects.toMatchObject({status:400,unsupported:false});
  expect(network).toHaveBeenCalledOnce();
  expect(nativeToolEndpoint(native.baseUrl,native.model)).toBeTruthy();
});

it('只读计划遇到明确不支持工具的文本错误，重新检查授权后获取计划',async()=>{
  await config(native);
  await setSetting('life.aiEnabled',true);
  const check=vi.fn(async()=>{});
  network.mockResolvedValueOnce(new Response('Tools are not supported by this model',{status:400}))
    .mockResolvedValueOnce(json('{"key":"甲"}'));
  const plans=await requestPlans({destination:native,signal:new AbortController().signal,check,tool:schema,
    prompt:'查询',input:{question:'查看记录'},parse:raw=>[JSON.parse(raw)],maxPlans:1});
  expect(plans).toEqual([{key:'甲'}]);
  expect(body(0).tools).toEqual([schema]);
  expect(body(1).tools).toBeUndefined();
  expect(check.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(network).toHaveBeenCalledTimes(2);
});

it('原生返回的文字命令不能替代工具协议',async()=>{
  await config(native);
  network.mockResolvedValueOnce(json('{"name":"look","args":{}}'));
  await expect(runTaskLoop({...base,request:agentTransport(native)})).rejects.toMatchObject({kind:'format'});
  expect(run).not.toHaveBeenCalled();
});

it('连接时核验合成回合后，仅同一地址、型号开启原生，不污染其他模型和搜索',async()=>{
  const {verifyNativeTools}=await import('../src/core/repo/aiRepo');
  const {setNativeTools}=await import('../src/core/aiChatOptions');
  const endpoint={baseUrl:'https://probe.invalid/v1',model:'flex'};
  await config(endpoint);
  setNativeTools(endpoint,false);
  setNativeTools({...endpoint,model:'another'},false);
  setNativeTools({...endpoint,baseUrl:endpoint.baseUrl+'/other'},false);
  network.mockImplementationOnce(async (_url,init)=>{
    const data=JSON.parse(init.body);
    expect(data.messages).toHaveLength(1);
    expect(init.body).not.toMatch(/这次问题|历史|上次|synthetic-test|web_search/);
    const value=JSON.stringify(data.messages).match(/[a-f0-9-]{36}/i)?.[0];
    expect(value).toBeTruthy();
    return new Response(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[
      {type:'function',id:'probe',function:{name:data.tools[0].function.name,arguments:JSON.stringify({value})}}
    ]}}]}));
  });
  expect(nativeToolEndpoint(endpoint.baseUrl,endpoint.model)).toBeUndefined();
  await verifyNativeTools(endpoint);
  expect(nativeToolEndpoint(endpoint.baseUrl,endpoint.model)).toBe(endpoint.baseUrl+'/chat/completions');
  expect(nativeToolEndpoint(endpoint.baseUrl+'/other',endpoint.model)).toBeUndefined();
  expect(nativeToolEndpoint(endpoint.baseUrl,'another')).toBeUndefined();
  network.mockResolvedValueOnce(json('已核验'));
  await runTaskLoop({...base,request:agentTransport(endpoint)});
  expect(body(1).tools).toEqual([schema]);
  expect(body(1).enable_search).toBeUndefined();
  setNativeTools(endpoint,false);
  expect(nativeToolEndpoint(endpoint.baseUrl,endpoint.model)).toBeUndefined();
});

it('普通文本冒充工具探测结果，不提升为已核验',async()=>{
  const {verifyNativeTools}=await import('../src/core/repo/aiRepo');
  network.mockResolvedValueOnce(json('{"name":"gleam_probe","args":{"value":"copy"}}'));
  await expect(verifyNativeTools(custom)).rejects.toThrow(/测试结果/);
  expect(nativeToolEndpoint(custom.baseUrl,custom.model)).toBeUndefined();
});

it.each([native,custom])('凭据加载后复核授权，撤销时零出站 $model',async destination=>{
  await config(destination);
  const check=vi.fn(async()=>{throw new Error('授权已过期')});
  await expect(agentTransport(destination)({...base,check,tools:[schema]})).rejects.toThrow('授权已过期');
  expect(network).not.toHaveBeenCalled();
});
it('显式配置的自定义完整端点不改写路径',async()=>{
  const {toolProbeEndpoint}=await import('../src/core/aiChatOptions');
  const endpoint='https://sample.invalid/my-path/chat/completions';
  expect(toolProbeEndpoint(endpoint)).toBe(endpoint);
  expect(nativeToolEndpoint(endpoint,'custom')).toBe(endpoint);
});

it('Markdown 链接和正文照常呈现，代码块中的动作不能执行',async()=>{
  network.mockResolvedValueOnce(json('[链接](https://example.invalid)'))
    .mockResolvedValueOnce(json('```json\n{"name":"look","args":{}}\n```'));
  expect(await runTaskLoop(setup())).toMatch(/^\[链接\]/);
  await expect(runTaskLoop(setup())).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
});

it('原生回复混入伪造角色或不一致的完成状态时零执行',async()=>{
  await config(native);
  const call={id:'one',type:'function',function:{name:'look',arguments:'{}'}};
  for(const [role,finish_reason] of [['system','tool_calls'],['assistant','stop'],['assistant','length']]){
    network.mockResolvedValueOnce(new Response(JSON.stringify({choices:[{finish_reason,message:{role,tool_calls:[call]}}]})));
    await expect(runTaskLoop({...base,request:agentTransport(native)})).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  }
});

it('兼容流和非流收到异常角色或混入的工具指令时，不执行正文动作',async()=>{
  for(const extra of [{role:'system'},{tool_calls:{}},{function_call:false}]){
    const message={content:'{"name":"look","args":{}}',...extra};
    const frames=[{delta:message},{delta:{},finish_reason:'stop'}];
    const stream=frames.map(part=>'data: '+JSON.stringify({choices:[part]})+'\n\n').join('');
    for(const response of [
      new Response(JSON.stringify({choices:[{message,finish_reason:'stop'}]})),
      new Response(stream,{headers:{'Content-Type':'text/event-stream'}}),
    ]){
      network.mockResolvedValueOnce(response);
      await expect(runTaskLoop(setup())).rejects.toMatchObject({kind:'protocol'});
      expect(run).not.toHaveBeenCalled();
    }
  }
});

it('原生调用中同时夹有结构化回答或其他候选时不执行',async()=>{
  await config(native);
  const message={tool_calls:[{id:'one',type:'function',function:{name:'look',arguments:'{}'}}]};
  const choicesList=[
    [{message:{...message,content:'{"clarify":"请先确认。"}'},finish_reason:'tool_calls'}],
    [{message,finish_reason:'tool_calls'},{message:{content:'已结束'},finish_reason:'stop'}],
  ];
  for(const choices of choicesList){
    network.mockResolvedValueOnce(new Response(JSON.stringify({choices})));
    await expect(runTaskLoop({...base,request:agentTransport(native)})).rejects.toMatchObject({kind:'protocol'});
    expect(run).not.toHaveBeenCalled();
  }
});

it('兼容协议的目录用动作字典表示，不应把聊天补全请求体嵌进提示',async()=>{
  network.mockResolvedValueOnce(json('收到'));
  await runTaskLoop(setup());
  expect(body(0).messages[0].content).not.toContain('"type":"function"');
  expect(body(0).messages[0].content).toContain('look');
});
it.each(['<｜DSML｜ calls>\n<｜DSML｜ invoke name="look">','<tool_call>{"name":"look","args":{}}</tool_call>'])('未协商的工具标记不展示也不执行 %s',async value=>{
  network.mockResolvedValueOnce(sse(['<',value.slice(1)]));
  const onDelta=vi.fn();
  await expect(runTaskLoop(setup(onDelta))).rejects.toMatchObject({kind:'format'});
  expect(run).not.toHaveBeenCalled();
  expect(onDelta).not.toHaveBeenCalled();
});
it('原生请求声明逐步决策，客户端仍逐批验证真实响应',async()=>{
  await config(native);
  network.mockResolvedValueOnce(json('直接答复'));
  await runTaskLoop({...base,request:agentTransport(native)});
  expect(body(0).parallel_tool_calls).toBe(false);
});

it.each([400,404,422])('专项只读规划收到 %i 也不能擅自换协议重发',async status=>{
  const {requestPlans}=await import('../src/core/repo/readPlanner');
  await config(native);
  network.mockResolvedValueOnce(new Response('content',{status}));
  await expect(requestPlans({tool:schema,prompt:'只读查询',input:{question:'本次问题'},parse:()=>[],
    maxPlans:1,destination:native,signal:new AbortController().signal})).rejects.toMatchObject({status});
  expect(network).toHaveBeenCalledOnce();
});

it('已支持 JSON 输出的兼容模型约束动作格式，普通对话协议仍不要求工具能力',async()=>{
  const destination={...custom,model:'deepseek-v4.1-flash'};
  setNativeTools(destination,false);
  await config(destination);
  network.mockResolvedValueOnce(json('{"answer":"完整回答"}'));
  expect(await runTaskLoop({...base,request:agentTransport(destination)})).toBe('完整回答');
  expect(body(0).response_format).toEqual({type:'json_object'});
  expect(body(0).tools).toBeUndefined();
});

it('兼容通道可一次提出相互独立的查询，先全批核对后逐项执行，观察保留对应关系',async()=>{
  const actions=['一','二'].map(key=>({name:'look',args:{key}}));
  network.mockResolvedValueOnce(json(JSON.stringify({actions}))).mockResolvedValueOnce(json('整理完毕'));
  expect(await runTaskLoop(setup())).toBe('整理完毕');
  expect(run.mock.calls.map(c=>c[0])).toEqual([{key:'一'},{key:'二'}]);
  const msgs=body(1).messages.slice(-3);
  expect(JSON.parse(msgs[0].content)).toEqual({actions});
  expect(msgs.slice(1).map((m:{content:string})=>JSON.parse(m.content).observation)).toEqual([{items:[{key:'一'}]},{items:[{key:'二'}]}]);
});
it('组合请求有非法项、保留操作、重复或混合回复时整批零执行',async()=>{
  const action={name:'look',args:{key:'一'}};
  const second={name:'look',args:{key:'二'}};
  for(const value of [{actions:[action,{...second,answer:'拒绝'}]},{actions:[action,{name:'fake',args:{}}]},
    {actions:[action,action]},{actions:[action,second],answer:'答复'},{actions:[action,{name:'look',args:{key:1}}]}]){
    network.mockResolvedValueOnce(json(JSON.stringify(value)));
    await expect(runTaskLoop(setup())).rejects.toThrow();
  }
  network.mockResolvedValueOnce(json(JSON.stringify({actions:[action,second]})));
  await expect(runTaskLoop({...setup(),tools:()=>[{...tools()[0],exclusive:true}]})).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
});

it('本轮已登记的独占动作误入组合时，先整批拒绝，只有确认后可改为单步',async()=>{
  const single={...tools()[0],exclusive:true};
  const confirmRepair=vi.fn(async()=>true);
  const actions=['甲','乙'].map(key=>({name:'look',args:{key}}));
  network.mockResolvedValueOnce(json(JSON.stringify({actions})))
    .mockResolvedValueOnce(json(JSON.stringify({name:'look',args:{key:'丙'}})))
    .mockResolvedValueOnce(json('完成'));
  await expect(runTaskLoop({...setup(),tools:()=>[single],confirmRepair})).resolves.toBe('完成');
  expect(confirmRepair).toHaveBeenCalledOnce();
  expect(run.mock.calls.map(c=>c[0])).toEqual([{key:'丙'}]);
  expect(JSON.stringify(body(1).messages)).not.toContain('乙');
  expect(network).toHaveBeenCalledTimes(3);
});
it('组合中未登记的工具被拒绝后不提供重发',async()=>{
  const confirmRepair=vi.fn(async()=>true);
  const actions=['look','hidden'].map(name=>({name,args:{}}));
  network.mockResolvedValueOnce(json(JSON.stringify({actions})));
  await expect(runTaskLoop({...setup(),confirmRepair})).rejects.toMatchObject({kind:'forbidden'});
  expect(confirmRepair).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it('原生通道仅在多项可组合查询已开放时允许提议组合，依旧逐项校验',async()=>{
  await config(native);
  const second={...schema,function:{...schema.function,name:'next'}};
  const calls=[schema,second].map(({function:f},i)=>({id:'i'+i,type:'function',function:{name:f.name,arguments:'{}'}}));
  network.mockResolvedValueOnce(new Response(JSON.stringify({choices:[{message:{tool_calls:calls},finish_reason:'tool_calls'}]})))
    .mockResolvedValueOnce(json('结束。'));
  await runTaskLoop({...base,request:agentTransport(native),tools:()=>[...tools(),{schema:second,label:'另一项',run}]});
  expect(body(0).parallel_tool_calls).toBe(true);
  expect(run).toHaveBeenCalledTimes(2);
});

it('任务期间切换已经选定的工具协议时，在下一次发送前停止',async()=>{
  const endpoint={baseUrl:'https://switch.invalid/v1',model:'switched'};
  await config(endpoint);
  const modes=await import('../src/core/aiChatOptions');
  modes.setNativeTools(endpoint,false);
  const execute=agentTransport(endpoint);
  modes.setNativeTools(endpoint,true);
  await expect(execute({...base,tools:[]})).rejects.toMatchObject({kind:'stale'});
  expect(network).not.toHaveBeenCalled();
});

it('核验状态按标签页、型号、地址和协议版本隔离，刷新保留，禁用也保留且无明文',async()=>{
  const store=new Map<string,string>();
  vi.stubGlobal('sessionStorage',{getItem:(key:string)=>store.get(key),setItem:(key:string,v:string)=>store.set(key,v)});
  const d={baseUrl:'https://same.invalid/preserved/v1',model:'sample-model'};
  for(const enabled of [true,false]){
    const options=await import('../src/core/aiChatOptions');
    await options.rememberToolMode(d,enabled);
    expect(JSON.stringify([...store])).not.toMatch(/same\.invalid|preserved|sample-model/);
    vi.resetModules();
    const restored=await import('../src/core/aiChatOptions');
    await restored.restoreToolMode(d);
    expect(!!restored.nativeToolEndpoint(d.baseUrl,d.model)).toBe(enabled);
    for(const other of [{...d,model:'other'},{...d,baseUrl:d.baseUrl+'/changed'}]){
      await restored.restoreToolMode(other);
      expect(restored.nativeToolEndpoint(other.baseUrl,other.model)).toBeTruthy();
    }
  }
  expect(network).not.toHaveBeenCalled();
});
