import 'fake-indexeddb/auto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {setNativeTools} from '../src/core/aiChatOptions';
import {db} from '../src/core/db';
import {agentTransport} from '../src/core/repo/agentTransport';
import {setSetting} from '../src/core/repo/settingsRepo';
import {secretStore} from '../src/core/secretStore';
import {runTaskLoop} from '../src/core/taskLoop';

const destination={baseUrl:'https://synthetic.invalid/v1',model:'deepseek-v4-flash'};
const wire=vi.fn();
const body=(n:number)=>JSON.parse(wire.mock.calls[n][1].body);
const signal=new AbortController().signal;
const messages=[{role:'system',content:'依据本次授权结果回答。'},{role:'user',content:'核对已有记录。'}];
const check=async()=>{};
const name='read_'+crypto.randomUUID().slice(0,8);
const schema={type:'function',function:{name,description:'需要明确授权的测试读取',parameters:{
  type:'object',additionalProperties:false,properties:{row:{type:'integer'}}}}};
const run=vi.fn(async({row}:{row?:unknown})=>({value:{status:'received',ref:'E'+row,content:'授权摘录'+row}}));
const tool={schema,run,label:'本机读取'};
const answer=(content:string)=>new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{content}}]}));
const call=(native:boolean,row:number)=>{
  if(!native)return answer(JSON.stringify({name,args:{row}}));
  const item={id:'id-'+row,type:'function',function:{name,arguments:JSON.stringify({row})}};
  return new Response(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[item]}}]}));
};
function onlyAnswer(n:number){
  const data=body(n);
  expect(data.tools).toBeUndefined();
  expect(data.tool_choice).toBeUndefined();
  expect(data.parallel_tool_calls).toBeUndefined();
  expect(data.response_format).toBeUndefined();
  expect(data.messages[0].content).toContain(messages[0].content);
  expect(data.messages[0].content).not.toMatch(/原生工具|动作代号|参数约束|每次只选|本轮可选择|\[\]|执行顺序/);
  expect(JSON.stringify(data)).not.toMatch(/请按协议仅输出一个动作|需要明确授权的测试读取|上个动作的参数/);
}

beforeEach(async()=>{
  vi.stubGlobal('fetch',wire);
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl);
  await setSetting('ai.model',destination.model);
  await secretStore.set('ai.apiKey','synthetic-only');
});
afterEach(async()=>{
  await secretStore.remove('ai.apiKey');
  vi.unstubAllGlobals();vi.resetAllMocks();
});

it.each([true,false])('末轮保留已授权的观察和核验，撤下动作协议与过期纠错指令，原生 %s',async native=>{
  setNativeTools(destination,native);
  const confirmRepair=vi.fn(async()=>true),verify=vi.fn();
  for(let i=1;i<=3;i++)wire.mockResolvedValueOnce(call(native,i));
  wire.mockResolvedValueOnce(answer('{')).mockResolvedValueOnce(answer('{"answer":"已核对","evidence":[["E2"]]}'));
  const request=agentTransport(destination,undefined,undefined,undefined,verify);
  expect(await runTaskLoop({signal,messages,check,confirmRepair,request,tools:()=>[tool]})).toBe('已核对');
  expect(verify).toHaveBeenCalledWith([['E2']]);
  expect(confirmRepair).toHaveBeenCalledOnce();
  expect(wire).toHaveBeenCalledTimes(5);
  expect(run).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(body(0))).toContain(schema.function.description);
  for(let i=1;i<=3;i++)expect(JSON.stringify(body(4))).toContain('授权摘录'+i);
  onlyAnswer(4);
});

it.each([true,false])('在轮数耗尽前撤下全部工具也只收正文，历史事实不丢失，原生 %s',async native=>{
  setNativeTools(destination,native);
  wire.mockResolvedValueOnce(call(native,1)).mockResolvedValueOnce(answer('依据授权摘录1。'));
  let active=true;
  const request=agentTransport(destination);
  const task={signal,messages,check,request,tools:()=>active?[tool]:[],onBatchComplete:()=>{active=false;}};
  await expect(runTaskLoop(task)).resolves.toBe('依据授权摘录1。');
  expect(wire).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledOnce();
  expect(JSON.stringify(body(1))).toContain('授权摘录1');
  onlyAnswer(1);
});

it.each([true,false])('仅答复时收到动作、非协议标记或错误格式都不执行，也不再发起修复，原生 %s',async native=>{
  setNativeTools(destination,native);
  const confirmRepair=vi.fn(async()=>true);
  const invalid=[call(native,1),answer('<tool_call>隐藏指令</tool_call>'),answer('{')];
  for(const response of invalid){
    wire.mockResolvedValueOnce(response);
    const request=agentTransport(destination);
    await expect(runTaskLoop({signal,messages,check,request,confirmRepair,tools:()=>[{...tool,requires:['E6']}]})).rejects.toThrow();
    expect(confirmRepair).not.toHaveBeenCalled();
  }
  expect(wire).toHaveBeenCalledTimes(invalid.length);
  expect(run).not.toHaveBeenCalled();
});

it.each([true,false])('内容预算只容纳回执时撤下完整工具约束，不能按原目录继续调用，原生 %s',async native=>{
  setNativeTools(destination,native);
  const wide={...tool,schema:{...schema,function:{...schema.function,description:'完整定义'.repeat(160)}}};
  const content='授权回执'.repeat(150);
  run.mockResolvedValueOnce({value:{status:'received',ref:'E1',content}});
  wire.mockResolvedValueOnce(call(native,1)).mockResolvedValueOnce(call(native,2));
  const request=agentTransport(destination);
  await expect(runTaskLoop({signal,messages,check,request,tools:()=>[wide],contextLimit:1100})).rejects.toMatchObject({kind:'forbidden'});
  expect(run).toHaveBeenCalledOnce();
  expect(wire).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(body(0))).toContain(wide.schema.function.description);
  expect(JSON.stringify(body(1))).not.toContain(wide.schema.function.description);
  expect(JSON.stringify(body(1))).toContain(content);
  onlyAnswer(1);
});

it('纠错只在用户同意后的下次提议生效，恢复正常后不再干扰答复',async()=>{
  setNativeTools(destination,true);
  wire.mockResolvedValueOnce(answer('{')).mockResolvedValueOnce(call(true,1)).mockResolvedValueOnce(answer('完成'));
  const request=agentTransport(destination);
  await runTaskLoop({signal,messages,check,request,tools:()=>[tool],confirmRepair:async()=>true});
  expect(JSON.stringify(body(1))).toContain('上次回复的格式无效');
  expect(JSON.stringify(body(2))).not.toContain('上次回复的格式无效');
  expect(JSON.stringify(body(2))).toContain('授权摘录1');
  expect(run).toHaveBeenCalledOnce();
  expect(wire).toHaveBeenCalledTimes(3);
});
