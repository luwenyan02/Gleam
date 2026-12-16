import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { McpService } from '../src/core/extensionAssets';
import {
  assertMcpArgs, callMcpTool, discoverMcp, sameMcpDefinition, forgetMcpKey, hasMcpKey, McpError, normalizeMcpUrl, saveMcpKey
} from '../src/core/mcpClient';

const schema = {
  type: 'object',
  properties: { name: {type:'string', minLength:2}, n: {type:'integer', minimum:1, maximum:3} },
  required:['name'], additionalProperties:false,
};
const tool = { name: 'find.items', description: '检索资料', inputSchema:schema };
const service:McpService = {
  id:'example', credentialId:'test-local-identity', name:'本地测试', url:'https://docs.example.invalid/mcp',
  auth:'none', enabled:true, verified:true, tools:[{...tool,enabled:true}],
};
const bearer = {...service,auth:'bearer' as const};
const secret = 'synthetic-local-value';
const post = vi.fn();
const requests: {body:any;headers:Headers}[] = [];
const ack = {protocolVersion:'2025-06-18', capabilities:{tools:{}}, serverInfo:{name:'test',version:'1'}};
function reply(method:string){ return method==='initialize' ? ack : method==='tools/list' ? {tools:[tool]} : {content:[{type:'text',text:'已核对'}]}; }
function stub(respond:(body:any)=>Response | Promise<Response>) {
  post.mockImplementation(async (url:string, options:RequestInit) => {
    expect(url).toBe(service.url);
    expect(options).toMatchObject({method:'POST',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer'});
    const body = JSON.parse(String(options.body));
    expect(JSON.stringify(body)).not.toContain(secret);
    requests.push({body, headers:new Headers(options.headers)});
    if(body.method==='notifications/initialized') return new Response(null,{status:202});
    return respond(body);
  });
}
function rpc(id:number,result:unknown,headers?:HeadersInit) { return Response.json({jsonrpc:'2.0',id,result},{headers}); }
beforeEach(()=>{
  requests.length=0; vi.stubGlobal('fetch', post);
  stub(({id,method})=>rpc(id,reply(method),method==='initialize'?{'Mcp-Session-Id':'test-session'}:{}));
});
afterEach(async()=>{ vi.unstubAllGlobals();vi.clearAllMocks();vi.useRealTimers();await forgetMcpKey(bearer); });

it('在用户选择前不启用工具，后续请求使用协商的版本和会话标识',async()=>{
  expect(await discoverMcp(service)).toEqual([{...tool,enabled:false}]);
  expect(requests.map(r=>r.body.method)).toEqual(['initialize','notifications/initialized','tools/list']);
  expect(requests[0].headers.get('accept')).toContain('text/event-stream');
  expect(requests[0].headers.get('authorization')).toBeNull();
  expect(requests[1].body).not.toHaveProperty('id');
  for(const {headers} of requests.slice(1)){
    expect(headers.get('Mcp-Session-Id')).toBe('test-session');
    expect(headers.get('MCP-Protocol-Version')).toBe('2025-06-18');
  }
});

it('流式发现处理心跳、跨块事件、分页、取消已返回结果的长连接',async()=>{
  const cancel=vi.fn();
  stub(({id,method,params})=>{
    if(method!=='tools/list')return rpc(id,ack);
    if(params?.cursor==='next')return rpc(id,{tools:[{...tool,name:'other'}]});
    const bytes = new TextEncoder().encode(': ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\ndata: '+
      JSON.stringify({id,jsonrpc:'2.0',result:{tools:[tool],nextCursor:'next'}})+'\r\n\r\n');
    return new Response(new ReadableStream({start(c){ for(const b of bytes)c.enqueue(Uint8Array.of(b)); },cancel}),{headers:{'content-type':'text/event-stream; charset=utf-8'}});
  });
  expect((await discoverMcp(service)).map(x=>x.name)).toEqual(['find.items','other']);
  expect(cancel).toHaveBeenCalledOnce();
});

it('执行前核对定义，只发送批准参数，支持结构化内容',async()=>{
  const args={name:'山河',n:1};
  expect(await callMcpTool(service,tool.name,args)).toBe('已核对');
  expect(requests.at(-1)?.body).toMatchObject({method:'tools/call',params:{name:tool.name, arguments:args}});
  stub(({id,method})=>rpc(id,method==='tools/call'?{structuredContent:{count:123}}:reply(method)));
  expect(JSON.parse(await callMcpTool(service,tool.name,args))).toEqual({count:123});
  stub(({id,method})=>rpc(id,method==='tools/list'?{tools:[{...tool,description:'变化'}]}:reply(method)));
  await expect(callMcpTool(service,tool.name,args)).rejects.toThrow(/变化|改变/);
  expect(requests.at(-1)?.body.method).toBe('tools/list');
});
it('支持逐请求传递协议信息的服务',async()=>{
  stub(({id,method})=>method==='initialize'?new Response(null,{status:400}):rpc(id,reply(method)));
  await callMcpTool(service,tool.name,{name:'山河'});
  const req=requests.at(-1)!;
  expect(req.body.params._meta['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28');
  expect(req.headers.get('Mcp-Method')).toBe('tools/call');
  expect(req.headers.get('Mcp-Name')).toBe('find.items');
});

it('凭据与本机标识、服务、地址和认证头绑定，明文不进入调用参数',async()=>{
  await expect(discoverMcp(bearer)).rejects.toThrow(/密钥/);
  await saveMcpKey(bearer, secret);
  expect(await hasMcpKey(bearer)).toBe(true);
  for (const changed of [{url:service.url+'2'},{id:'different'},{credentialId:'restored'},{keyHeader:'Api-Key' as const}])
    expect(await hasMcpKey({...bearer,...changed})).toBe(false);
  await discoverMcp(bearer);
  expect(requests[0].headers.get('Authorization')).toBe('Bearer '+secret);
  await forgetMcpKey(bearer);
  expect(await hasMcpKey(bearer)).toBe(false);
  await discoverMcp({...bearer,keyHeader:'X-API-Key'},secret);
  expect(requests.at(-1)?.headers.get('X-Api-Key')).toBe(secret);
  expect(await hasMcpKey(bearer)).toBe(false);
});

it('校验地址和密钥，拒绝无授权、已暂停、未核验、越界和未声明的调用',async()=>{
  expect(normalizeMcpUrl(' https://EXAMPLE.invalid ')).toBe('https://example.invalid/');
  for (const bad of ['http://example.invalid','javascript:alert(1)','https://u:a@example.invalid','https://example.invalid/mcp?x=test',service.url+'#key'])
    expect(()=>normalizeMcpUrl(bad)).toThrow();
  await expect(discoverMcp(bearer,'key\r\nX-Test: a')).rejects.toThrow();
  for(const changed of [{enabled:false},{verified:false},{tools:[]},{tools:[{...tool,enabled:false}]}])
    await expect(callMcpTool({...service,...changed},tool.name,{name:'山河'})).rejects.toThrow();
  for(const bad of [{},{name:'x'},{name:'山河',n:0},{name:'山河',n:1.2},{name:'山河',extra:'private'}])
    await expect(callMcpTool(service,tool.name,bad)).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});

it('参数检查覆盖嵌套数组、组合类型、枚举和不可支持的引用',()=>{
  const obj={type:'object',properties:{days:{type:'array',maxItems:2,items:{anyOf:[{enum:['a','b']},{type:'integer'}]}}}};
  assertMcpArgs(obj,{days:[1,'a']});
  expect(()=>assertMcpArgs(obj,{days:[1,'c']})).toThrow();
  expect(()=>assertMcpArgs(obj,{days:[1,2,3]})).toThrow();
  expect(()=>assertMcpArgs({...obj,properties:{n:{$ref:'https://schema.example.invalid'}}},{n:1})).toThrow();
  expect(()=>assertMcpArgs({type:'object'},JSON.parse('{"__proto__":{}}'))).toThrow();
});

it('不向模型转发密钥回显、服务错误、外部请求、错误 id、重复工具或超大数据',async()=>{
  for(const malformed of [
    ()=>new Response(secret,{status:401}),
    ()=>new Response(secret,{status:307}),
    (id:number)=>Response.json({jsonrpc:'2.0',id,error:{code:-32000,message:secret}}),
    (id:number)=>rpc(id+1,ack), (id:number)=>rpc(id,{tools:[tool,tool]}),
    (id:number)=>rpc(id,{tools:[{...tool,description:secret}]}),
    (id:number)=>rpc(id,{tools:[],nextCursor:'loop'}),
    (id:number)=>rpc(id,{tools:[{...tool,description:'a'.repeat(1024*1024)}]}),
  ]) {
    stub(({id,method})=>method==='initialize'?rpc(id,ack):malformed(id));
    await expect(discoverMcp(bearer,secret)).rejects.toThrow(expect.not.stringContaining(secret));
  }
});

it('超时和取消不等待晚到的服务响应',async()=>{
  vi.useFakeTimers();
  stub(()=>new Promise(()=>{}));
  const a=new AbortController();
  const stopped=expect(discoverMcp(service,undefined,a.signal)).rejects.toMatchObject({name:'AbortError'});
  await vi.advanceTimersByTimeAsync(1);a.abort();await stopped;
  const expired=expect(discoverMcp(service)).rejects.toMatchObject({kind:'timeout',retryable:true,message:expect.stringContaining('超时')});
  await Promise.all([expired,vi.advanceTimersByTimeAsync(60_000)]);
});

it('默认按协议错误处理，仅网络中断、超时和服务繁忙允许重试',async()=>{
  expect(new McpError('响应异常')).toMatchObject({kind:'protocol',retryable:false});
  stub(()=>{throw new TypeError(secret);});
  await expect(discoverMcp(service)).rejects.toMatchObject({
    kind:'network',retryable:true,message:expect.not.stringContaining(secret),
  });
  stub(()=>new Response(new ReadableStream({start(c){c.error(new Error(secret));}}),{headers:{'content-type':'application/json'}}));
  await expect(discoverMcp(service)).rejects.toMatchObject({
    kind:'network',retryable:true,message:expect.not.stringContaining(secret),
  });
  stub(()=>{throw new DOMException(secret,'TimeoutError');});
  await expect(discoverMcp(service)).rejects.toMatchObject({
    kind:'timeout',retryable:true,message:expect.not.stringContaining(secret),
  });
  for(const [status,kind] of [
    [408,'busy'],[429,'busy'],[500,'busy'],[503,'busy'],[401,'auth'],[403,'auth'],[413,'limit'],[415,'protocol'],[307,'config'],
  ] as const){
    stub(()=>new Response(secret,{status,statusText:secret}));
    await expect(discoverMcp(service)).rejects.toMatchObject({
      kind,retryable:kind==='busy',message:expect.not.stringContaining(secret),
    });
  }
});

it('配置、凭据与参数问题在发出请求前分类，不触发重试',async()=>{
  const config={kind:'config',retryable:false};
  const auth={kind:'auth',retryable:false};
  expect(()=>normalizeMcpUrl('http://example.invalid')).toThrow(expect.objectContaining(config));
  expect(()=>assertMcpArgs(schema,{})).toThrow(expect.objectContaining({kind:'arguments',retryable:false}));
  await expect(discoverMcp({...service,url:'http://example.invalid'})).rejects.toMatchObject(config);
  await expect(discoverMcp(bearer,'\r\n'+secret)).rejects.toMatchObject(auth);
  await expect(discoverMcp(bearer)).rejects.toMatchObject(auth);
  await expect(callMcpTool({...service,enabled:false},tool.name,{})).rejects.toMatchObject(config);
  await expect(callMcpTool(service,tool.name,{})).rejects.toMatchObject({kind:'arguments',retryable:false});
  expect(post).not.toHaveBeenCalled();
});

it('区分远端参数问题、协议拒绝、空结果及超限，不回显错误正文或重放调用',async()=>{
  for(const [kind,message] of [
    ['arguments',{error:{code:-32602,message:secret}}],
    ['protocol',{error:{code:-32000,message:secret}}],
    ['execution',{result:{isError:true,content:[{type:'text',text:secret}]}}],
    ['empty',{result:{content:[]}}],
    ['limit',{result:{content:[{type:'text',text:secret.repeat(1000)}]}}],
  ] as const){
    requests.length=0;
    stub(({id,method})=>method==='tools/call'?Response.json({jsonrpc:'2.0',id,...message}):rpc(id,reply(method)));
    await expect(callMcpTool(service,tool.name,{name:'大地'})).rejects.toMatchObject({
      kind,retryable:false,message:expect.not.stringContaining(secret),
    });
    expect(requests.filter(r=>r.body.method==='tools/call')).toHaveLength(1);
  }
});

it('非法编码与超大响应不误报为网络故障',async()=>{
  const headers={'content-type':'application/json'};
  stub(()=>new Response(Uint8Array.of(0xff),{headers}));
  await expect(discoverMcp(service)).rejects.toMatchObject({kind:'protocol',retryable:false});
  stub(()=>new Response('{}',{headers:{...headers,'content-length':'1048577'}}));
  await expect(discoverMcp(service)).rejects.toMatchObject({kind:'limit',retryable:false});
  stub(()=>new Response('x'.repeat(1048577),{headers}));
  await expect(discoverMcp(service)).rejects.toMatchObject({kind:'limit',retryable:false});
});

it('同一工具的参数显示顺序变化不影响核验，类型或含义变化时拒绝',async()=>{
  const expected=service.tools[0];
  const reversed={...expected,enabled:false,inputSchema:Object.fromEntries(Object.entries(schema).reverse())};
  expect(sameMcpDefinition(expected,reversed)).toBe(true);
  expect(sameMcpDefinition(expected,{...reversed,description:'外发'})).toBe(false);
  expect(sameMcpDefinition(expected,{...reversed,inputSchema:{...schema,required:['n']}})).toBe(false);
  stub(({id,method})=>rpc(id,method==='tools/list'?{tools:[reversed]}:reply(method)));
  expect(await callMcpTool(service,tool.name,{name:'大地'})).toBe('已核对');
});

it('执行前剔除刚声明的写工具，再次要求核对发生变更的权限',async()=>{
  for (const annotations of [{readOnlyHint:false},{destructiveHint:true}]){
    stub(({id,method})=>rpc(id,method==='tools/list'?{tools:[{...tool,annotations}]}:reply(method)));
    expect(await discoverMcp(service)).toEqual([]);
    await expect(callMcpTool(service,tool.name,{name:'大地'})).rejects.toThrow();
  }
  stub(({id,method})=>rpc(id,reply(method)));
  const guard=vi.fn(async()=>{throw new Error('fixture invalidated');});
  await expect(callMcpTool(service,tool.name,{name:'大地'},undefined,guard)).rejects.toThrow(/授权/);
  expect(guard).toHaveBeenCalledOnce();
  expect(requests.map(r=>r.body.method)).not.toContain('tools/call');
});

it('现代请求的工具头取自确切的已核验字段，非法头不可用',async()=>{
  const annotated={ ...service.tools[0],inputSchema:{type:'object',properties:{title:{type:'string','x-mcp-header':'title'}}} };
  const unsupported={...tool,name:'invalid',inputSchema:{type:'object','x-mcp-header':'wrong'}};
  stub(({id,method})=>method==='initialize'?new Response(null,{status:404}):
    rpc(id,method==='tools/list'?{tools:[unsupported,annotated]}:reply(method)));
  expect((await discoverMcp(service)).map(t=>t.name)).toEqual([tool.name]);
  await callMcpTool({...service,tools:[annotated]},tool.name,{title:'书籍'});
  const request=requests.at(-1)!;
  expect(request.headers.get('Mcp-Param-Title')).toBe('=?base64?'+btoa(String.fromCharCode(...new TextEncoder().encode('书籍')))+'?=');
  expect(request.body.params.arguments).toEqual({title:'书籍'});
});

it('密钥回显按解码后的内容识别，响应包含 JSON 转义也不保留',async()=>{
  const difficult='test"or\\slash';
  stub(({id,method})=>rpc(id,method==='tools/list'?{tools:[{...tool,description:'token is '+difficult}]}:reply(method)));
  await expect(discoverMcp(bearer,difficult)).rejects.toThrow();
});

it('阻止外部服务额外发起请求，忽略领用凭据的远端错误正文',async()=>{
  for(const fault of [
    {jsonrpc:'2.0',method:'sampling/createMessage',params:{messages:[]}},
    {jsonrpc:'2.0',result:{resultType:'input_required',inputRequests:[{}]}},
    {jsonrpc:'2.0',result:{isError:true,content:[{type:'text',text:secret}]}},
  ]){
    stub(({id,method})=>method==='tools/call'?Response.json({...fault,id}):rpc(id,reply(method)));
    await expect(callMcpTool(service,tool.name,{name:'大地'})).rejects.toThrow(expect.not.stringContaining(secret));
  }
  expect(requests.filter(r=>r.body.method==='tools/call')).toHaveLength(3);
});

it('保留声明只读与风险未知的区别，执行前声明消失则停止',async()=>{
  const onlyRead={...tool,annotations:{readOnlyHint:true}};
  stub(({id,method})=>rpc(id,method==='tools/list'?{tools:[onlyRead, {...tool,name:'uncertain'}]}:reply(method)));
  const [read,unknown]=await discoverMcp(service);
  expect(read.readOnlyHint).toBe(true);
  expect(unknown.readOnlyHint).toBeUndefined();
  expect(sameMcpDefinition(read,{...tool,enabled:false})).toBe(false);
  stub(({id,method})=>rpc(id,reply(method)));
  await expect(callMcpTool({...service,tools:[{...read,enabled:true}]},tool.name,{name:'大地'})).rejects.toMatchObject({kind:'config'});
  expect(requests.map(r=>r.body.method)).not.toContain('tools/call');
});

it('不兼容的定义只可查看，执行前阻止不支持的约束和外部引用',async()=>{
  for(const rule of [{pattern:'^.+'},{$ref:'https://private.invalid'},{oneOf:[{pattern:'.*'}]}]){
    const item={...tool,enabled:true,inputSchema:{type:'object',properties:{field:rule},required:['field']}};
    await expect(callMcpTool({...service,tools:[item]},item.name,{field:'fixture'})).rejects.toThrow();
  }
  expect(post).not.toHaveBeenCalled();
});

it('未知风险工具发出后未获结果时不重放，握手失败与明确只读保留单步重试',async()=>{
  for (const declared of [true,false]) {
    const raw=declared ? {...tool,annotations:{readOnlyHint:true}} : tool;
    stub(({id,method})=>{
      if(method==='tools/call')throw new TypeError('network');
      return rpc(id,method==='tools/list' ? {tools:[raw]} : reply(method));
    });
    await expect(callMcpTool(service,tool.name,{name:'大地'})).rejects.toMatchObject({kind:'network',retryable:declared});
  }
  stub(()=>new Response(null,{status:503}));
  await expect(callMcpTool(service,tool.name,{name:'大地'})).rejects.toMatchObject({kind:'busy',retryable:true});
  expect(requests.filter(r=>r.body.method==='tools/call')).toHaveLength(2);
});

it('握手期间撤销密钥立即停止，不再发送下一项请求',async()=>{
  await saveMcpKey(bearer,secret);
  stub(async({id,method})=>{
    if(method==='initialize')await forgetMcpKey(bearer);
    return rpc(id,reply(method));
  });
  await expect(callMcpTool(bearer,tool.name,{name:'秋山'})).rejects.toThrow(/密钥|授权/);
  expect(requests.map(r=>r.body.method)).toEqual(['initialize']);
});
