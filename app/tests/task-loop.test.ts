import {expect,it,vi} from 'vitest';
import { runTaskLoop, type TaskTool } from '../src/core/taskLoop';

const call=(name:string,args={},id='a')=>({type:'function',id,function:{name,arguments:JSON.stringify(args)}});
const check=vi.fn(async()=>{});
const read=vi.fn(async (args:unknown)=>({value:args}));
const tools:TaskTool[]=[{label:'检索记录',schema:{type:'function',function:{name:'read',description:'查询',parameters:{}}},run:read}];
const base={tools:()=>tools,check,messages:[],signal:new AbortController().signal};
it('用上一步的返回值决定后续工具，丢弃未确认的中间文字',async()=>{
  const request=vi.fn().mockResolvedValueOnce({content:'secret',tool_calls:[call('read',{terms:['雕版']})]})
    .mockResolvedValueOnce({tool_calls:[call('read',{terms:['印刷']},'b')]})
    .mockResolvedValueOnce({content:'已核对'});
  expect(await runTaskLoop({...base,request})).toBe('已核对');
  expect(JSON.stringify(request.mock.calls[2])).not.toContain('secret');
  expect(request.mock.calls[2][0].messages.filter((m:any)=>m.role==='tool')).toHaveLength(2);
});
it('同一批未授权、重复以及非对象参数均在调用前拒绝',async()=>{
  for(const second of [call('other',{},'b'),call('read',{},'b'),call('read',[],'b')]){
    read.mockClear();
    await expect(runTaskLoop({...base,request:async()=>({tool_calls:[call('read'),second]})})).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  }
});
it('用户只看本机结果时停止追问模型',async()=>{
  const request=vi.fn(async()=>({tool_calls:[call('read')]}));
  expect(await runTaskLoop({...base,request,tools:()=>[{...tools[0],run:async()=>({stop:'仅本机'})}]})).toBe('仅本机');
  expect(request).toHaveBeenCalledOnce();
});
it('中止挂起请求，不调用工具',async()=>{
  const c=new AbortController();
  const task=runTaskLoop({...base,signal:c.signal,request:()=>new Promise(()=>{})});
  setTimeout(()=>c.abort(),1);
  await expect(task).rejects.toThrow();
});
it('第五轮撤回工具',async()=>{
  const request=vi.fn(async({tools})=>tools.length?{tool_calls:[call('read',{n:request.mock.calls.length},String(request.mock.calls.length))]}:{content:'结束'});
  expect(await runTaskLoop({...base,request})).toBe('结束');
  expect(request).toHaveBeenCalledTimes(5);
});
it('缺少条件时直接澄清，不强制多请求一轮',async()=>{
  const request=vi.fn(async()=>({content:'请问要查哪个时间段？'}));
  expect(await runTaskLoop({...base,request,requireEvidence:()=>true})).toContain('时间段');
  expect(request).toHaveBeenCalledOnce();
});
it('工具结果可单独放入上下文时撤回大目录，保留最后一次总结机会',async()=>{
  const request=vi.fn().mockResolvedValueOnce({tool_calls:[call('read')]})
    .mockResolvedValueOnce({content:'已整理'});
  const wide={...tools[0],schema:{type:'function',function:{name:'read',description:'字'.repeat(40000),parameters:{}}},
    run:async()=>({value:'数据'.repeat(12000)})};
  expect(await runTaskLoop({...base,tools:()=>[wide],request})).toBe('已整理');
  expect(request.mock.calls[1][0].tools).toEqual([]);
});
