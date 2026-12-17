import {expect,it,vi} from 'vitest';
import {CATALOG_PAGE_SIZE,createCatalog,discover,discoverSchema,exampleValuesSchema,localExample} from '../src/core/agentCatalog';
import type {McpService,McpTool,PersonalSkill} from '../src/core/extensionAssets';
import {assertMcpArgs} from '../src/core/mcpSchema';
import {loadCatalog} from '../src/core/repo/agentRegistry';

function instrument(properties:Record<string,unknown>,rest:Record<string,unknown>={}):McpTool{
  return {name:'sieve',description:'筛选样本',enabled:true,
    inputSchema:{type:'object',properties,required:Object.keys(properties),additionalProperties:false,...rest}};
}
const fields={
  label:{type:'string',title:'名称',maxLength:6,default:'PRIVATE_DEFAULT',examples:['PRIVATE_SAMPLE']},
  offset:{type:'integer',minimum:0,maximum:8,multipleOf:2},
  archived:{type:'boolean'},
};
const service:McpService={id:'PRIVATE_ID',name:'Harbor',verified:true,enabled:true,url:'https://private.invalid',auth:'none',
  tools:[instrument(fields)]};
const skill:PersonalSkill={id:'PRIVATE_SKILL',name:'Harbor',description:'本地清点',version:7,enabled:true,history:[],
  instructions:'PRIVATE_BODY',references:'PRIVATE_NOTE',bindings:[]};
const one=(tool=instrument(fields))=>createCatalog({skills:[],services:[{...service,tools:[tool]}]});
const short=['青石',0,false];
const named=short.map((value,i)=>({field:Object.keys(fields)[i],value}));
const question='给一个青石的例子，archived=false';
const approved=['offset 0'];
const args={id:'mcp_1',values:named};

it.each([0,1,8,9,16])('本机清单逐项可回指，详情和可发送摘要独立分页，条数 %i',count=>{
  const prefix=crypto.randomUUID().slice(0,6);
  const skills=Array.from({length:count},(_,i)=>({...skill,id:crypto.randomUUID(),
    name:prefix+'-'+(i===1?0:i),description:'说明-'+i,enabled:i!==8}));
  const catalog=createCatalog({skills,services:[]});
  const local=discover(catalog,{kind:'skill'});
  const explicit=discover(catalog,{kind:'skill',page:1});
  const observe=discover(catalog,{mode:'observe',kind:'skill'});
  expect(local.displayIds??local.items.map(t=>t.id)).toEqual(skills.map((_,i)=>'skill_'+(i+1)));
  expect(local.summary).toEqual(observe.summary);
  expect(local.text).not.toContain('PRIVATE_BODY');
  if(count>8){
    expect(local.text).toContain(prefix+'-8');expect(local.text).toContain('已停用');
    expect(local.text).not.toContain('说明-8');
    for(const page of [explicit,observe]){
      expect(page.text).not.toContain(prefix+'-8');
      expect(page.items).toHaveLength(8);
    }
    expect(discover(catalog,{id:'skill_9'}).text).toContain('说明-8');
  }
});
it('单页名册先给出末项状态，分类总览里同名项可就近区分用途和绑定',()=>{
  const svc={...service,id:'other',name:'North',enabled:false};
  const list=createCatalog({services:[service,svc],skills:[
    {...skill,name:'Common',description:'第一种用途'},
    {...skill,name:'Common',description:'第二种用途',bindings:[{serviceId:service.id,toolName:'sieve'}]},
  ]});
  const owners=discover(list,{kind:'service'}).text;
  expect(owners.indexOf('已暂停')).toBeLessThan(owners.indexOf('筛选样本'));
  const overview=discover(list,{kind:'all'}).text;
  const names=overview.split('个人技能（')[0];
  expect(names).toContain('第一种用途');expect(names).toContain('第二种用途');
  expect(names).toContain('依赖服务 Harbor');
});
it('显式指定的每页只摘要本页，末项状态和连接边界都先于详细用途',()=>{
  const list=createCatalog({skills:[],services:Array.from({length:16},(_,i)=>({...service,
    id:crypto.randomUUID(),name:'catalog-'+String(i).padStart(2,'0'),enabled:i%8!==7}))});
  for(const page of [1,2]){
    const view=discover(list,{kind:'service',page});
    const lead=view.text.split('筛选样本')[0];
    expect(lead).toMatch(/未测试实时连接[\s\S]*已暂停/);
    expect(view.text.match(/未调用外部服务/g)).toHaveLength(1);
    expect(lead).toContain(page===1?'catalog-07':'catalog-15');
    expect(view.text).not.toContain(page===1?'catalog-15':'catalog-07');
    expect(view.displayIds??view.items.map(c=>c.id)).toEqual(view.items.map(c=>c.id));
  }
});
it('清单上限后只允许回指已列条目，明确剩余入口',()=>{
  const catalog=createCatalog({services:[],skills:Array.from({length:80},(_,i)=>({...skill,name:'item_'+i}))});
  const page=discover(catalog,{kind:'skill'});
  const shown=page.displayIds!.length;
  expect(shown).toBeGreaterThan(8);expect(shown).toBeLessThan(80);
  expect(page.text).toContain(String(shown));expect(page.text).toContain('80');
  expect(page.text).not.toContain('item_'+shown);
  expect(page.text).toContain('第 '+(Math.floor(shown/8)+1)+' 页');
});

it('示例保留有出处的零值、布尔值和文字，传统数组、原生类型及显式字段均按整组约束核对',()=>{
  for(const values of [short,short.map(String),named]){
    const example=localExample(one()[1],false,question,values,approved);
    expect(example).toMatchObject({valid:true,hasValues:true,selected:3,missing:[]});
    expect(example!.text).toMatch(/〈名称〉取“青石”.*〈offset〉取“0”.*〈archived〉取“false”/);
    expect(()=>assertMcpArgs({type:'object',properties:{values:exampleValuesSchema}},{values})).not.toThrow();
  }
  const show=discover(one(),args,question,approved);
  expect(show.text).toContain('〈archived〉取“false”');
  expect(JSON.stringify(show.summary)).not.toMatch(/青石|PRIVATE/);
});

it('用户指定条件的示例只追问未证实的字段，不能用枚举、猜测或其他数字的一部分补齐',()=>{
  const tool=instrument({...fields,offset:{...fields.offset,enum:[0,8]}});
  for(const history of [undefined, ['只有10份'], ['样本A0'], ['￥0'], ['验证码 0']]){
    const example=localExample(one(tool)[1],false,question,named,history);
    expect(example).toMatchObject({valid:false,missing:['offset']});
    expect(example!.text).toContain('还需');
    expect(example!.text).toContain('offset');
    expect(example!.text).not.toMatch(/取“0”|取“8”|PRIVATE/);
  }
  const wrong=localExample(one()[1],false,'青石，offset=3，archived=true',['青石',3,false]);
  expect(wrong).toMatchObject({valid:false,missing:['offset','archived']});
  const rejected=instrument(fields,{not:{properties:{offset:{const:0},archived:{const:false}}}});
  expect(localExample(one(rejected)[1],false,question,named,approved)).toMatchObject({valid:false,hasValues:false});
});

it('同类型参数不可按位置猜测，显式角色可区分，重复角色不覆盖',()=>{
  const item=one(instrument({west:{type:'string'},east:{type:'string'}}))[1];
  const text='west 庚、east 辛';
  expect(localExample(item,false,text,['辛','庚'])).toMatchObject({valid:false,missing:['west','east']});
  const inputs=[{field:'east',value:'辛'},{field:'west',value:'庚'}];
  expect(localExample(item,false,text,inputs)?.text).toMatch(/〈west〉取“庚”.*〈east〉取“辛”/);
  expect(localExample(item,false,text,[...inputs,{field:'west',value:'辛'}])?.valid).toBe(false);
});

it('观察只投影必要约束和缺口，不附带用户值、默认值、选项、原件和工具正文',()=>{
  const tool=instrument({...fields,group:{enum:['PRIVATE_OPTION']},hidden:{type:'string','x-mcp-header':'PRIVATE_HEADER'}},
    {required:Object.keys(fields)});
  const page=discover(one(tool),{...args,mode:'observe'},question);
  expect(page.mode).toBe('observe');
  expect(page.summary.items[0]).toMatchObject({output:'unknown',inputs:{
    fields:[{name:'label',type:'string',required:true,maxLength:6},
      {name:'offset',type:'integer',required:true,minimum:0,maximum:8,multipleOf:2},
      {name:'archived',type:'boolean',required:true},{name:'group',required:false,choices:1}],omitted:1}});
  expect(page.summary.check).toEqual({id:'mcp_1',valid:false,missing:['offset']});
  expect(page.text).toContain('offset');
  expect(JSON.stringify(page.summary)+page.text).not.toMatch(/青石|PRIVATE|https|properties|hidden|x-mcp-header/);
  expect(discover(one(),{...args,mode:'observe'},question,approved).summary.check)
    .toEqual({id:'mcp_1',valid:true,missing:[]});
});

it('跨类别按真实名称比较，缺失类别显式列出，不按目录顺序选定同名项',()=>{
  const catalog=createCatalog({skills:[skill],services:[service]});
  const show=discover(catalog,{kind:'skill',name:'Harbor',compare:true});
  expect(show.items.map(i=>i.id)).toEqual(['skill_1','service_1']);
  expect(show.text).toMatch(/个人技能[\s\S]*本地清点[\s\S]*MCP 服务[\s\S]*筛选样本/);
  const page=discover(catalog,{kinds:['service','skill','resource'],mode:'observe',name:'Harbor'});
  expect(page.items.map(i=>i.id)).toEqual(['skill_1','service_1']);
  expect(page.summary.items[0]).toMatchObject({version:7});
  expect(page.coverage).toMatchObject({status:'partial',missingKinds:['resource']});
  expect(page.summary.coverage).toEqual(page.coverage);
  expect(page.text).toContain('数据资源');
  expect(JSON.stringify(page.summary)).not.toMatch(/PRIVATE|https/);
  const scoped=discover(catalog,{mode:'plan',kind:'skill',name:'Harbor'});
  expect(scoped.items.map(i=>i.id)).toEqual(['skill_1']);
});

it('空筛选、越界、分页和无效标识各有状态，按页核对一次不扩大候选集合',()=>{
  const tools=Array.from({length:CATALOG_PAGE_SIZE+1},(_,i)=>({...service.tools[0],name:'band_'+i}));
  const catalog=createCatalog({skills:[],services:[{...service,tools}]});
  const first=discover(catalog,{mode:'observe',kind:'tool'});
  const next=discover(catalog,{mode:'observe',kind:'tool',page:2});
  expect(first.coverage).toMatchObject({status:'partial',nextPage:2});
  expect([...first.items,...next.items].map(t=>t.name)).toEqual(tools.map(t=>t.name));
  expect(discover(catalog,{mode:'observe',kind:'tool',page:3}).coverage.status).toBe('out_of_range');
  const empty=discover(catalog,{mode:'observe',kind:'skill'});
  expect(empty).toMatchObject({mode:'observe',items:[],coverage:{status:'empty',missingKinds:['skill']}});
  expect(empty.text+JSON.stringify(empty.summary)).not.toContain('Harbor');
  for(const id of ['Harbor','mcp_777','不可用条目']){
    const fix=discover(catalog,{mode:'plan',id,query:'band_1'});
    expect(fix).toMatchObject({mode:'show',items:[],summary:{items:[]},coverage:{status:'invalid_id'}});
    expect(fix.text).toMatch(/短标识[\s\S]*(service_1|mcp_2)/);
    expect(fix.text).not.toMatch(/PRIVATE|https/);
  }
});

it('同名服务或工具的精确计划无法隐式解锁，只有确切短标识才定位目标',()=>{
  const catalog=createCatalog({skills:[],services:[service,{...service,id:'other'}]});
  for(const args of [{service:'Harbor'},{kind:'tool',name:'sieve'},{kind:'service',name:'Harbor'}]){
    const page=discover(catalog,{mode:'plan',...args});
    expect(page).toMatchObject({mode:'show',coverage:{status:'ambiguous'}});
    expect(page.text).toMatch(/同名[\s\S]*(service_|mcp_)/);
  }
  const selected=discover(catalog,{mode:'plan',id:'mcp_2'});
  expect(selected.mode).toBe('plan');
  expect(selected.items.map(t=>t.id)).toEqual(['mcp_2']);
});

it('内置输入也根据注册定义投影，目录观察不触发访问服务',async()=>{
  const fetch=vi.spyOn(globalThis,'fetch');
  try{
    const catalog=await loadCatalog({skills:[],services:[service]});
    const page=discover(catalog,{mode:'observe',id:'query_habits'});
    expect(page.summary.items[0].inputs?.fields.filter(field=>field.required).map(field=>field.name)).toEqual(['from','to','terms']);
    expect(fetch).not.toHaveBeenCalled();
  }finally{fetch.mockRestore();}
});

it('工具头和敏感字段即使声明了枚举也不取值示范，不以归属不明的字段冒认完整输入',()=>{
  const guarded=instrument({
    account:{type:'string',enum:['PRIVATE_ACCOUNT'],'x-mcp-header':'Guard'},
    pin:{type:'integer',enum:[123]},alias:{type:'string',enum:['PRIVATE_EXAMPLE'],title:'验证码'},
  });
  const catalog=one(guarded);
  const show=discover(catalog,{id:'mcp_1'});
  expect(show.text+JSON.stringify(show.summary)).not.toMatch(/PRIVATE|验证码|123|〈pin〉|〈account〉/);
  const typed=discover(catalog,{mode:'observe',id:'mcp_1',values:[]});
  expect(typed.summary.items[0].inputs).toMatchObject({fields:[],omitted:3});
  expect(typed.summary.check?.valid).toBe(false);
});

it('大目录摘要限长且保留明确省略数量，不把约束过长变成可执行定义',()=>{
  const properties=Object.fromEntries(Array.from({length:20},(_,i)=>['measure'+i,
    {type:'number',minimum:0,maximum:100,exclusiveMinimum:-1,exclusiveMaximum:101,multipleOf:1}]));
  const tools=Array.from({length:24},(_,i)=>({...instrument(properties),name:'view_'+i}));
  const list=createCatalog({skills:[],services:[{...service,tools}]});
  const planned=discover(list,{mode:'plan',kind:'tool'});
  expect(planned.items).toHaveLength(24);
  expect(JSON.stringify(planned.summary).length).toBeLessThan(24000);
  const inputs=planned.summary.items[0].inputs!;
  expect(inputs.fields.length+inputs.omitted).toBe(20);
  expect(inputs.omitted).toBeGreaterThan(0);
});

it('精确名称命中一类时在本机注明其他类别的同名项，授权投影仍仅限指定类别',()=>{
  const list=createCatalog({skills:[skill],services:[service]});
  const show=discover(list,{kind:'skill',name:'Harbor'});
  expect(show.text).toMatch(/本地清点[\s\S]*其他类别[\s\S]*MCP 服务[\s\S]*筛选样本/);
  expect(show.displayIds).toEqual(['skill_1','service_1']);
  expect(show.summary.items.map(i=>i.id)).toEqual(['skill_1']);
  expect(JSON.stringify(show.summary)).not.toContain('筛选样本');
  const selected=discover(list,{kind:'skill',name:'Harbor',mode:'observe'});
  expect(selected.text+JSON.stringify(selected.summary)).not.toContain('筛选样本');
});

it('布尔语义映射仅作为可核对的示例建议，标出原话，不传原话或把建议当成已确认的参数',()=>{
  const catalog=one();
  const citation='先保留未归档的';
  const current='青石，'+citation;
  const values=[named[0],named[1],{field:'archived',value:false,quote:citation}];
  const sample=localExample(catalog[1],false,current,values,approved);
  expect(sample).toMatchObject({valid:true,proposed:true,missing:[]});
  expect(sample!.text).toMatch(/拟用条件[\s\S]*〈archived〉[\s\S]*false[\s\S]*先保留未归档的/);
  const observation=discover(catalog,{mode:'observe',id:'mcp_1',values},current,approved);
  expect(observation.summary.check).toMatchObject({proposed:true,valid:true});
  expect(JSON.stringify(observation.summary)).not.toMatch(/青石|归档/);
  expect(observation.text).not.toContain('已核对指定条件');
  for(const bad of ['编造条件','https://private.invalid','验证码','true']){
    const invalid=[...values.slice(0,2),{field:'archived',value:false,quote:bad}];
    const context=bad==='编造条件'?current:current+' '+bad;
    const example=localExample(catalog[1],false,context,invalid,approved);
    expect(example?.valid,bad).toBe(false);
    expect(example?.text).not.toContain(bad);
  }
});

it('误用显示名只给出可核对的短标识，不合并无关检索词、不授权候选',()=>{
  const catalog=createCatalog({skills:[skill],services:[service]});
  const page=discover(catalog,{mode:'observe',id:'Harbor',query:'sieve'});
  expect(page.summary.items).toEqual([]);
  expect(page.summary.alternatives).toEqual([
    {id:'skill_1',kind:'skill',name:'Harbor'},{id:'service_1',kind:'service',name:'Harbor'},
  ]);
  expect(page.text+JSON.stringify(page.summary)).not.toMatch(/sieve|PRIVATE|mcp_1|https/);
});

it('核对用途、风险与所需授权互相独立，摘要不随能力本机附加的临时信息扩张',async()=>{
  const catalog=await loadCatalog({skills:[skill],services:[service]});
  const registered=catalog.find(item=>item.id==='query_habits')!;
  Object.assign(registered,{inputs:{privateText:'PRIVATE_INPUT'}});
  const observed=discover(catalog,{mode:'observe',id:'query_habits'});
  expect(observed.summary.items[0].permissions).toEqual(['read','result']);
  expect(JSON.stringify(observed.summary)).not.toContain('PRIVATE');
  const external=discover(catalog,{mode:'observe',id:'mcp_1'});
  expect(external.summary.items[0]).toMatchObject({ready:true,risk:'unknown',permissions:['service','result']});
  const method=discover(catalog,{mode:'observe',id:'skill_1'});
  expect(method.summary.items[0]).toMatchObject({version:7,permissions:['skill']});
});

it('指定示例值不可伪装为计划解锁，敏感原话或未通过字段校验的内容不能用于示例',()=>{
  const catalog=one();
  expect(()=>discover(catalog,{mode:'plan',...args},question,approved)).toThrow();
  expect(()=>assertMcpArgs(discoverSchema.function.parameters,{mode:'plan',...args})).toThrow();
  const item=one(instrument({label:fields.label}))[1];
  for(const source of ['口令是青石','https://private.invalid/青石','token 青石']){
    const attempt=localExample(item,false,source,['青石']);
    expect(attempt?.valid).toBe(false);
    expect(attempt?.text).not.toContain('青石');
  }
});

it('明确要求选择时，按名称检索的多个同名候选只能区分来源，不自动解锁',()=>{
  const catalog=createCatalog({skills:[],services:[service,{...service,id:'other',name:'River'}]});
  const page=discover(catalog,{mode:'plan',kind:'tool',query:'sieve',choose:true});
  expect(page).toMatchObject({mode:'show',coverage:{status:'ambiguous'}});
  expect(page.text.match(/sieve/g)).toHaveLength(2);
  expect(page.text).toMatch(/Harbor.*mcp_1[\s\S]*River.*mcp_2/);
});
