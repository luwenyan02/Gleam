import { expect, it } from 'vitest';
import { CATALOG_PAGE_SIZE, createCatalog, discover } from '../src/core/agentCatalog';
import type { McpTool } from '../src/core/extensionAssets';

const tool=(i:number):McpTool=>({
  name:'item_'+i,description:'查阅第'+i+'组样本',enabled:true,
  inputSchema:{type:'object',properties:{
    group:{type:'string',title:'组别',enum:['样本值'+i],default:'私有默认值',examples:['私有样例']},
  },required:['group']},
});
const catalog=(tools:McpTool[],count=0)=>createCatalog({
  skills:[],services:[{id:'内部标识',name:'样本库',url:'https://private.invalid',auth:'none',enabled:true,verified:true,tools}],
},Array.from({length:count},(_,i)=>({kind:'builtin',name:'内置项'+i,id:'internal_'+i,description:'内置能力'})));

it('每页所有可用外部工具都有本机用法，例子不跨页、不进入摘要或选择模式',()=>{
  const list=catalog(Array.from({length:CATALOG_PAGE_SIZE+2},(_,i)=>tool(i)));
  const first=discover(list,{kind:'tool'});
  const next=discover(list,{kind:'tool',page:2});
  expect(first.text.match(/样本值\d+/g)).toEqual(first.items.map((_,i)=>'样本值'+i));
  expect(next.text.match(/样本值\d+/g)).toEqual(['样本值8','样本值9']);
  expect(next.items.map(t=>t.id)).toEqual(['mcp_9','mcp_10']);
  const plan=discover(list,{kind:'tool',mode:'plan'});
  expect(plan.text+JSON.stringify([first.summary,next.summary,plan.summary])).not.toMatch(/样本值|私有|内部标识|https|properties|example|〈组别〉/);
  expect(first.text+next.text).not.toMatch(/私有|内部标识|https|properties/);
});

it('概览中详情未覆盖工具时仍能看到一次实际用法，回指只按当页详情',()=>{
  for(const count of [0,CATALOG_PAGE_SIZE]){
    const page=discover(catalog([{...tool(0),enabled:false},tool(1)],count),{mode:'show',kind:'all'});
    expect(page.text.match(/请用样本库，查阅第1组样本.*样本值1/g)).toHaveLength(1);
    expect(page.text).not.toMatch(/样本值0|私有/);
    expect(JSON.stringify(page.summary)).not.toContain('样本值');
    expect(page.displayIds??page.items.map(t=>t.id)).toEqual(page.summary.items.map(t=>t.id));
  }
});

it('多项工具的名称与用途先于长详情，同页混合服务也能就近核对',()=>{
  const list=catalog(Array.from({length:5},(_,i)=>tool(i)));
  for(const filter of [{kind:'tool'},{query:'样本库'},{query:'样本库',page:1}]){
    const view=discover(list,filter);
    const beforeExample=view.text.split('样本值0')[0];
    expect(beforeExample).toMatch(/item_4.*查阅第4组样本/);
    expect(view.text).toContain('样本值0');
  }
});
it('排除危险和不符合完整约束的枚举，缺少可验证值时保留占位符',()=>{
  const checked={...tool(0),inputSchema:{type:'object',properties:{
    area:{type:'string',enum:['https://private.invalid','甲','乙']},
    span:{type:'integer',enum:[1,3],minimum:2},
  },required:['area','span'],not:{properties:{area:{const:'甲'}}}}};
  const free={...tool(1),inputSchema:{type:'object',properties:{topic:{default:'私有默认值',examples:['私有样例']}},required:['topic']}};
  const optional={...tool(2),inputSchema:{type:'object',properties:{choice:{type:'boolean',enum:[false]}}}};
  const page=discover(catalog([checked,free,optional]),{service:'service_1'});
  expect(page.text).toMatch(/〈area〉取“乙”.*〈span〉取“3”/);
  expect(page.text).toContain('〈topic〉');
  expect(page.text).toContain('〈choice〉取“false”');
  expect(page.text).not.toMatch(/https|私有|取“甲”|取“1”/);
});

it('同页参考工具可核对示例，匹配范围和回指顺序保持不变',()=>{
  const page=discover(catalog([tool(0),tool(1),tool(2)]),{kind:'tool',query:'第2组'});
  expect(page.text.match(/样本值\d/g)).toEqual(['样本值2','样本值0','样本值1']);
  expect(page.displayIds).toEqual(['mcp_3','mcp_1','mcp_2']);
  expect(page.summary.items.map(t=>t.id)).toEqual(['mcp_3']);
});

it('没有简短用途时按目录中的工具名示范，过多必填项只提示数量',()=>{
  const unnamed={...tool(0),description:''};
  const verbose={...tool(1),description:'很长的用途'.repeat(40)};
  const complex={...tool(2),inputSchema:{type:'object',required:['a','b','c','d']}};
  const page=discover(catalog([unnamed,verbose,complex]),{kind:'tool'});
  expect(page.text).toMatch(/未提供.*\n.*item_0.*样本值0/);
  expect(page.text).toMatch(/item_1.*样本值1/);
  expect(page.text).toMatch(/示例.*第2组样本.*4 项必填参数/);
});

it('本机概览优先展示有可验证值的用法，不将内置示例放进摘要',()=>{
  const free={...tool(0),inputSchema:{type:'object'}};
  const list=catalog([free,tool(1)],CATALOG_PAGE_SIZE);
  list[1].example='本机示例';
  const page=discover(list,{mode:'show'});
  expect(page.text).toContain('样本值1');
  expect(page.text).toContain('本机示例');
  expect(JSON.stringify(page.summary)).not.toContain('本机示例');
});

const optionsTool={...tool(3),inputSchema:{type:'object',properties:{
  site:{type:'string',enum:['站点','南站点','南站点东区','https://private.invalid']},
  count:{type:'number',enum:[4,2,12,2.5,-2,7],maximum:6},
},required:['site','count']}};

it('本机只在当前工具的枚举中优先选用指定值，重叠名称取长名，不改变范围、排序或后续调用',()=>{
  const list=catalog([tool(0),optionsTool]);
  for(const args of [{kind:'tool'},{service:'service_1'},{kind:'service',name:'样本库'},{id:'mcp_2'},{query:'第3组',kind:'tool'}]){
    const original=discover(list,args);
    const specific=discover(list,args,'南站点东区，２.５ 个；其他未声明内容');
    expect(specific.text).toMatch(/〈site〉取“南站点东区”.*〈count〉取“2.5”/);
    expect(specific.text).not.toContain('其他未声明内容');
    expect({...specific,text:''}).toEqual({...original,text:''});
    expect(discover(list,args)).toEqual(original);
    expect(original.text).toContain('〈site〉取“站点”');
    expect(JSON.stringify(specific.summary)).not.toMatch(/站点|其他未声明内容|2.5/);
  }
});

it('数字必须整值匹配，排除约束不符或不安全的候选',()=>{
  const list=catalog([optionsTool]);
  for(const [input,value] of [['12','4'],['21','4'],['0.2','4'],['-2','-2'],['2','2'],['7','4'],['2.5','2.5']]){
    const page=discover(list,{id:'mcp_1'},'https://private.invalid '+input+' 个');
    expect(page.text).toContain('〈count〉取“'+value+'”');
    expect(page.text).not.toContain('https');
  }
});

it('按用途推荐只返回当页摘要，忽略示例原话，无候选时留在本机',()=>{
  const list=catalog([tool(0),optionsTool]);
  const args={kind:'tool',mode:'observe'};
  const plan=discover(list,{kind:'tool',mode:'plan'});
  const page=discover(list,args,'南站点东区，2.5 个');
  expect(page).toEqual(discover(list,args));
  expect(page.items).toEqual(plan.items);
  expect(page.summary.items).toEqual(plan.summary.items);
  expect(plan).toEqual(discover(list,{kind:'tool',mode:'plan'},'南站点东区，2.5 个'));
  expect(page.text+JSON.stringify(page.summary)).not.toMatch(/站点|样本值|私有|https|properties|example|2.5/);
  for(const filter of [{query:'不存在'},{page:2},{service:'未配置'}]){
    const miss=discover(list,{...args,...filter});
    expect(miss.mode).toBe('observe');
    expect(miss.summary.items).toEqual([]);
  }
});

it('可选参数只有在用户提及其枚举并满足整组约束时才加入示例',()=>{
  const fields={site:{enum:['西岸','东岸']},style:{enum:['粗线','细线']},level:{enum:[1,2]}};
  const arg={id:'mcp_1'};
  for(const required of [[],['site']]){
    const list=catalog([{...tool(4),inputSchema:{type:'object',properties:fields,required}}]);
    const plain=discover(list,arg);
    expect(plain.text).not.toMatch(/〈style〉|〈level〉/);
    const page=discover(list,arg,'细线、2 级');
    expect(page.text).toContain('〈style〉取“细线”');
    expect(page.text).toContain('〈level〉取“2”');
    expect(page.summary).toEqual(plain.summary);
  }
  const limited=catalog([{...tool(5),inputSchema:{type:'object',properties:fields,required:['site'],maxProperties:1}}]);
  const page=discover(limited,arg,'东岸、细线');
  expect(page.text).toContain('〈site〉取“东岸”');
  expect(page.text).not.toContain('〈style〉');
});

it('分类概览和服务列表可在本机举出与用户选项相符的真实示例，外发摘要不带示例',()=>{
  const list=catalog([tool(0),optionsTool]);
  for(const kind of ['all','service']){
    const page=discover(list,{kind},'南站点东区，2.5 个');
    expect(page.text).toMatch(/〈site〉取“南站点东区”.*〈count〉取“2.5”/);
    expect(JSON.stringify(page.summary)).not.toContain('南站点东区');
    expect(page.summary).toEqual(discover(list,{kind}).summary);
  }
});

it('按工具名筛选服务时，本机能分辨同名工具各自用途，外发摘要不附加真实工具名',()=>{
  const services=['河口','古桥'].map((name,i)=>({id:name,name,url:'https://test.invalid',enabled:true,verified:true,
    auth:'none' as const,tools:[tool(1),{...tool(2),name:'inspect_slot',description:i?'核对展览':'核对天气'}]}));
  const list=createCatalog({skills:[],services});
  const page=discover(list,{kind:'service',query:'inspect_slot'});
  expect(page.text).toMatch(/河口[\s\S]*inspect_slot.*核对天气[\s\S]*古桥[\s\S]*inspect_slot.*核对展览/);
  expect(JSON.stringify(page.summary)).not.toContain('inspect_slot');
});

const boundedTool=(properties:Record<string,unknown>,extra:Record<string,unknown>={}):McpTool=>({
  name:'shade',description:'统计色带',enabled:true,
  inputSchema:{type:'object',properties,required:Object.keys(properties),...extra},
});
const bands={type:'integer',minimum:2,maximum:90,multipleOf:2,default:18,examples:[42]};

it('唯一明确的短整数可与多项已声明的枚举在本机组成示例，不进入规划或摘要',()=>{
  const list=catalog([boundedTool({tone:{enum:['浅色','深色']},bands,style:{enum:['平铺','渐变']}})]);
  const input='自定素材，深色的渐变模式分成 ２６ 段';
  for(const args of [{kind:'tool'},{id:'mcp_1'},{kind:'service'},{kind:'all'}]){
    const page=discover(list,args,input);
    expect(page.text).toMatch(/〈tone〉取“深色”.*〈bands〉取“26”.*〈style〉取“渐变”/);
    expect(page.text).not.toMatch(/自定素材|取“18”|取“42”/);
    expect(page.summary).toEqual(discover(list,args).summary);
    expect(JSON.stringify(page.summary)).not.toContain('26');
    for(const mode of ['plan','observe'])expect(discover(list,{...args,mode},input)).toEqual(discover(list,{...args,mode}));
  }
});

it('数值、字段身份、隐私或组合约束不确定时不回显也不推定数字',()=>{
  const single=boundedTool({bands});
  const show=(input:string,t=single)=>discover(catalog([t]),{kind:'tool'},input).text;
  for(const input of ['','2或4','8、8','第9段','12.0','1.2e1','112','012','A12','12B','-12','12%','手机号12',
    '口令12','https://private.invalid/12','第12段和地址','标签⓪12','1\u200b2']){
    expect(show(input),input).not.toContain('取“');
  }
  for(const param of [{...bands,type:'number'},{type:'integer',minimum:0},{type:'integer',maximum:30},
    {...bands,exclusiveMaximum:12},{...bands,title:'验证码'}]){
    expect(show('12',boundedTool({n:param}))).not.toContain('取“');
  }
  expect(show('12',boundedTool({rows:bands,cols:bands}))).not.toContain('取“');
  expect(show('12',boundedTool({rank:{enum:[12]},cols:bands}))).not.toContain('取“');
  const guarded=boundedTool({bands,tone:{enum:['木纹']}},{not:{properties:{bands:{const:12},tone:{const:'木纹'}}}});
  expect(show('木纹 12',guarded)).not.toContain('取“');
  expect(show('木纹 14',guarded)).toContain('〈bands〉取“14”');
});

it('可选的有界整数只补入校验通过的整组，保留零、负号与两侧边界',()=>{
  const fields={shape:{enum:['三角形','圆形']},step:{type:'integer',minimum:-7,maximum:18}};
  const list=catalog([boundedTool(fields,{required:['shape']})]);
  for(const n of [-7,0,18])expect(discover(list,{id:'mcp_1'},'圆形 '+n).text).toContain('〈step〉取“'+n+'”');
  expect(discover(list,{id:'mcp_1'},'圆形 -8').text).not.toContain('〈step〉');
  const onlyOne=catalog([boundedTool(fields,{required:['shape'],maxProperties:1})]);
  expect(discover(onlyOne,{id:'mcp_1'},'圆形 16').text).not.toContain('〈step〉');
});

it('补充整数不改写已指定的枚举，敏感字段和独立金额不出现在示例中',()=>{
  const options=boundedTool({bands,base:{enum:['沿边','居中']}},{
    not:{properties:{bands:{const:22},base:{const:'居中'}}},
  });
  const show=(input:string,tool=options)=>discover(catalog([tool]),{kind:'tool'},input).text;
  expect(show('22 居中')).not.toContain('取“');
  expect(show('24分钟 居中')).toContain('〈bands〉取“24”');
  for(const input of ['24 元','￥ 24','24 %','24 分钱'])expect(show(input),input).not.toContain('取“');
  expect(show('24',boundedTool({pin:bands}))).not.toContain('取“');
  expect(show('24',boundedTool({n:{...bands,title:'银行卡'}}))).not.toContain('取“');
});
