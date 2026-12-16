import 'fake-indexeddb/auto';
import {beforeEach,expect,it} from 'vitest';
import {db} from '../src/core/db';
import {fieldReferences,stripFieldRefs} from '../src/core/repo/agentFields';
import {searchLife,taskLifeProjection} from '../src/core/repo/lifeEvidence';
import type {TaskData} from '../src/core/repo/taskData';
import type {TaskArgs,TaskTool} from '../src/core/taskLoop';

const day='2026-09-05';
const original='回忆写在上册，今天去过第39区展览，听完还参加了互动。';
const signal=new AbortController().signal;
const byRef={area:'@field1'};
const tool=(run:TaskTool['run']):TaskTool=>({label:'场地',run,schema:{type:'function',function:{name:'district',
  description:'展示场地',parameters:{type:'object',properties:{area:{type:'integer',enum:[39,71]}}}}}});
beforeEach(async()=>{await db.delete();await db.open();});
async function setup(body=original,terms:string[]=[]){
  await db.lifeNotes.add({kind:'diary',body,createdAt:1,updatedAt:1,deletedAt:0,occurredAt:+new Date(day+'T12:00:00')});
  const result=await searchLife({sources:['diary'],from:day,to:day,mode:'browse',terms});
  const record:TaskData={label:'日记',local:'',verify:async()=>{},payload:taskLifeProjection(result),
    life:{result,request:{question:'查询',today:day,context:[],sources:['diary']},destination:{baseUrl:'',model:''}}};
  const fields=fieldReferences();
  fields.project(record,[tool(async()=>({stop:''}))]);
  fields.activate();
  return {record,fields};
}

it('仅在服务实际使用代号且结果核准后显示本机摘录，重复引用不重复交付',async()=>{
  const {record,fields}=await setup();
  const payload=JSON.stringify(record.payload);
  expect(payload).toContain('@field1');
  expect(payload).not.toContain('39');
  const action=fields.bind(tool(async args=>{
    expect(args).toEqual({area:39});
    fields.confirmed(args);
    return {value:{status:'received'}};
  }));
  fields.confirmed(action.identity!(byRef)[1]);
  expect(fields.localText()).toBe('');
  await action.run({area:39},signal,()=>false);
  expect(fields.localText()).toBe('');
  await action.run(byRef,signal,()=>false);
  await action.run(byRef,signal,()=>false);
  const text=fields.localText();
  expect(text).toContain(day);
  expect(text.match(/第39区/g)).toHaveLength(1);
  expect(text).not.toContain(original);
  expect(JSON.stringify(record.payload)).toBe(payload);
});

it('脱敏仅作用于使用该代号的请求，保障返回值可核对，不破坏较长数字',async()=>{
  const {fields}=await setup();
  const response='{"区":39,"位置":"第３９区","票数":391,"出口":"北"}';
  const action=fields.bind(tool(async args=>{
    const clean=fields.sanitize(args,response);
    expect(clean).toContain('北');
    expect(clean).toContain('391');
    expect(clean).not.toMatch(/39(?!1)|３９/);
    expect(fields.sanitize(args,'第71区')).toBe('第71区');
    expect(fields.sanitize(args,'{"位置":39')).not.toContain('39');
    expect(fields.sanitize(args,'{"位置":"第\\u0033\\u0039区"}')).toContain('数字已遮盖');
    expect(fields.sanitize({...args},response)).toBe(response);
    return {stop:'拒绝'};
  }));
  await action.run(byRef,signal,()=>false);
  expect(fields.localText()).toBe('');
});

it('失败、拒绝及过期动作无法通过已解析参数补发数字',async()=>{
  const {fields}=await setup();
  let last:TaskArgs={};
  for(const mode of ['failure','cancelled','stale','unavailable']){
    const action=fields.bind(tool(async args=>{
      last=args;
      if(mode==='failure')return {value:{status:'unavailable'}};
      fields.confirmed(args);
      if(mode==='unavailable')return {value:{status:'unavailable'}};
      if(mode==='stale')throw new Error('依据已失效');
      return {stop:'终止'};
    }));
    const run=action.run(byRef,signal,()=>false);
    if(mode==='stale')await expect(run).rejects.toThrow(/失效/);
    else await run;
    fields.confirmed(last);
    expect(fields.localText()).toBe('');
  }
});

it.each(['今天我用的门禁密码是39号','第39区和第71区都举办了展览','今天去过第23区展览，大家都很开心。'])(
  '私密内容、歧义、选项不匹配均不能补入本机答复（%s）',async body=>{
    const {fields}=await setup(body);
    const run=fields.bind(tool(async()=>({value:{}})));
    if(fields.available)expect(()=>run.identity!(byRef)).toThrow(/不符/);
    fields.confirmed({area:39});
    expect(fields.localText()).toBe('');
  });

it('分句中的数字各自占据原位置，只有确认的对应项能在本机显示',async()=>{
  const {fields,record}=await setup('计划去第39区，改到了第71区。');
  const shown=JSON.stringify(record.payload);
  expect(shown).toContain('计划去第〈@field1〉区，改到了第〈@field2〉区');
  expect(shown).not.toMatch(/39|71/);
  const action=fields.bind(tool(async args=>{
    expect(args).toEqual({area:71});
    const approval=fields.approval(args);
    expect(approval).toContain(day);
    expect(approval).toContain('@field2');
    expect(approval).toContain('改到了第71区');
    expect(approval).not.toMatch(/39|@field1/);
    expect(fields.approval({...args})).toBe('');
    fields.confirmed(args);
    return {value:{status:'received'}};
  }));
  await action.run({area:'@field2'},signal,()=>false);
  expect(fields.localText()).toContain('改到了第71区');
  expect(fields.localText()).not.toMatch(/39|@field/);
  expect(JSON.stringify(record.payload)).toBe(shown);
  expect(stripFieldRefs(structuredClone(record.payload))).toEqual(taskLifeProjection(record.life!.result!));
});

it('保留相同数字的不同来源，拒绝时不自动解开相邻项',async()=>{
  const {fields}=await setup('同伴选第39区；自己选第39区。');
  let accept=false;
  const action=fields.bind(tool(async args=>{
    if(accept)fields.confirmed(args);
    return {value:{status:'received'}};
  }));
  await action.run(byRef,signal,()=>false);
  accept=true;
  await action.run({area:'@field2'},signal,()=>false);
  expect(fields.localText()).toContain('自己选第39区');
  expect(fields.localText()).not.toContain('同伴选第39区');
  await action.run(byRef,signal,()=>false);
  expect(fields.localText()).toContain('同伴选第39区');
});

it('只给可见节选中的数字分配代号，位置以节选对应原文为准',async()=>{
  const {record,fields}=await setup('以前常去第39区，路上满是橘红色的落叶，和同学在半路碰到了，最近常去第71区。',['最近']);
  expect(JSON.stringify(record.payload)).not.toContain('@field2');
  const action=fields.bind(tool(async args=>{
    expect(args).toEqual({area:71});
    fields.confirmed(args);
    return {value:{status:'received'}};
  }));
  await action.run(byRef,signal,()=>false);
  expect(fields.localText()).not.toMatch(/以前|39|落叶/);
  expect(fields.localText()).toContain('最近常去第71区');
});

it.each(['先去第39区和第71区。','选择第39、71区参观。','电话分机39，自己选第71区。','先去第39区，发现编码是39876。','记下来是39，071。'])(
  '不绑定歧义数字、敏感内容或拆开的数字串（%s）',async body=>{
    const {record,fields}=await setup(body);
    expect(fields.available).toBe(false);
    expect(JSON.stringify(record.payload)).not.toContain('numberRef');
  });

it('回指旧摘录时只清除临时代号和定位，不修改原件或其他资料',async()=>{
  const {record}=await setup();
  const prior=structuredClone(record.payload);
  expect(stripFieldRefs(prior)).toEqual(taskLifeProjection(record.life!.result!));
  expect(prior).toEqual(record.payload);
  const unrelated={items:[{source:'wish',excerpt:'〈@field1〉',numberRef:'@field1'}],numberRef:'@field1'};
  expect(stripFieldRefs(unrelated)).toEqual(unrelated);
});

it('短分句保留两处位置，代号顺序不随枚举顺序及命中与否变化',async()=>{
  const {record,fields}=await setup('第71区，后来改到了第23区。');
  expect(JSON.stringify(record.payload)).toContain('第〈@field1〉区，后来改到了第〈@field2〉区');
  const action=fields.bind(tool(async()=>({stop:''})));
  expect(action.identity!(byRef)[1]).toEqual({area:71});
  expect(()=>action.identity!({area:'@field2'})).toThrow(/不符/);
  expect(fields.localText()).toBe('');
});

it('只有一个可成立的整数时，不能提供可直接推断数字的引用通道',async()=>{
  const {fields}=await setup();
  const single=tool(async()=>({stop:''}));
  single.schema.function.parameters={type:'object',properties:{area:{type:'integer',enum:[39,39,71],maximum:56}}};
  expect(fields.bind(single)).toBe(single);
});

it('未核准的旧代号在新一轮中不参与解析，审批前也不能选择代号',async()=>{
  const {record}=await setup();
  const fields=fieldReferences();
  const action=tool(async()=>({stop:''}));
  fields.project(record,[action]);
  expect(fields.available).toBe(false);
  fields.activate();
  expect(fields.available).toBe(false);
  record.payload=stripFieldRefs(record.payload);
  fields.project(record,[action]);
  expect(fields.bind(action)).toBe(action);
  fields.activate();
  expect(fields.available).toBe(true);
  expect(fields.localText()).toBe('');
});

it('最终答复不把候选的随意猜测或字段代号当作已核实数字',async()=>{
  const {fields}=await setup();
  const action=fields.bind(tool(async args=>{
    fields.confirmed(args);
    return {value:{status:'received'}};
  }));
  await action.run(byRef,signal,()=>false);
  const text=fields.forDisplay('2026-09-05 在第71区，编号 @field1。');
  expect(text).not.toMatch(/71|@field/);
  expect(text).toContain('2026-09-05');
  expect(fields.localText()).toContain('第39区');
});

const rangeTool=(rule:Record<string,unknown>,run:TaskTool['run']=async()=>({stop:''}))=>{
  const action=tool(run);
  action.schema.function.parameters={type:'object',additionalProperties:false,required:['area'],
    properties:{area:{type:'integer',...rule}}};
  return action;
};

it('连续整数选项在本机核验，不展开到工具定义或回显，包含上下界',async()=>{
  const {fields}=await setup();
  for(const rule of [{minimum:39,maximum:102},{minimum:10,maximum:39}]){
    const source=rangeTool(rule,async args=>{
      expect(args).toEqual({area:39});
      expect(fields.approval(args)).toContain('第39区');
      expect(fields.sanitize(args,'第39区')).not.toContain('39');
      fields.confirmed(args);
      return {value:{status:'received'}};
    });
    const original=structuredClone(source.schema);
    const action=fields.bind(source);
    expect(action.schema.function.parameters).toMatchObject({properties:{area:{anyOf:[
      {type:'integer',...rule},{type:'string',enum:['@field1']},
    ]}}});
    expect(source.schema).toEqual(original);
    expect(action.identity!(byRef)).toEqual(['district',{area:39}]);
    await action.run(byRef,signal,()=>false);
    expect(fields.forDisplay('第'+rule.minimum+'区或第'+rule.maximum+'区')).toBe('第…区或第…区');
    expect(fields.localText()).toContain('第39区');
  }
});

it('先查摘录再打开工具时，只补充当前可用的标记，不泄露原值或复用旧别名',async()=>{
  const {record}=await setup();
  const fields=fieldReferences();
  expect(fields.additionalRefs([record],[rangeTool({minimum:1,maximum:999})])).toEqual([]);
  record.payload=stripFieldRefs(record.payload);
  const snapshot=structuredClone(record.payload);
  const tools=[rangeTool({minimum:1,maximum:64})];
  const markers=fields.additionalRefs([record],tools);
  expect(markers).toHaveLength(1);
  expect(markers[0].numberRef).toBe('@field1');
  expect(JSON.stringify(markers)).not.toContain('39');
  expect(record.payload).toEqual(snapshot);
  expect(fields.bind(tools[0])).toBe(tools[0]);
  fields.activate();
  expect(fields.bind(tools[0]).identity!(byRef)[1]).toEqual({area:39});
  expect(fields.additionalRefs([record],tools)).toEqual([]);
});

it('对外可见的代号不依赖摘录中的值，范围外、附加条件和伪造引用在发送前拒绝',async()=>{
  const {record}=await setup('起点在第39区，后来转到第71区。');
  for(const extra of [{multipleOf:2},{exclusiveMaximum:39},{enum:[36,37]}]){
    const fields=fieldReferences();
    const source=rangeTool({minimum:32,maximum:44,...extra},async()=>{throw new Error('不能执行');});
    const item={...record,payload:stripFieldRefs(record.payload)};
    fields.project(item,[source]);
    const marked=JSON.stringify(item.payload);
    expect(marked).toContain('@field1');
    expect(marked).toContain('@field2');
    expect(marked).not.toMatch(/39|71/);
    fields.activate();
    const action=fields.bind(source);
    for(const area of ['@field1','@field2','@field999','@field1 '])
      await expect(action.run({area},signal,()=>false)).rejects.toThrow(/不符/);
    expect(fields.localText()).toBe('');
  }
});

it('范围无限、超长、自相矛盾、唯一可用值、混合类型、无效声明均不扩展定义',async()=>{
  const {fields}=await setup();
  for(const rule of [
    {minimum:1},{maximum:64},{minimum:0,maximum:64},{minimum:5,maximum:4},
    {minimum:1,maximum:Number.MAX_SAFE_INTEGER},{minimum:1,maximum:Infinity},
    {minimum:'38',maximum:41},{minimum:38.5,maximum:41},{minimum:39,maximum:39},
    {minimum:1,maximum:64,multipleOf:39},{minimum:1,maximum:64,const:39},
    {minimum:1,maximum:64,enum:null},{minimum:1,maximum:64,enum:[39,'40']},
    {minimum:1,maximum:64,type:'number'},{minimum:1,maximum:64,constructor:{type:'integer'}},
  ]){
    const source=rangeTool(rule);
    expect(fields.bind(source)).toBe(source);
  }
  const composite=rangeTool({minimum:1,maximum:64});
  Object.assign(composite.schema.function.parameters as object,{allOf:[{properties:{area:{const:39}}}]});
  expect(fields.bind(composite)).toBe(composite);
});

it('多参数定义扩展后超过工具预算，保持原定义且不生成无效代号',async()=>{
  const {record}=await setup();
  record.payload=stripFieldRefs(record.payload);
  const fields=fieldReferences();
  const wide=rangeTool({minimum:1,maximum:2});
  wide.schema.function.parameters={type:'object',properties:Object.fromEntries(Array.from({length:80},
    (_,i)=>['item'+i,{type:'integer',minimum:10,maximum:11}]))};
  expect(fields.additionalRefs([record],[wide])).toHaveLength(0);
  fields.activate();
  expect(fields.bind(wide)).toBe(wide);
});

it('已消耗的脱敏标记不再作为新摘录提供，非公开的敏感文本也不能获得代号',async()=>{
  const {record}=await setup();
  const fields=fieldReferences();
  const action=rangeTool({minimum:20,maximum:60});
  expect(fields.additionalRefs([record],[action])).toHaveLength(0);
  const {record:sensitive}=await setup('私人密码是第39位数字，务必保管好。',['密码']);
  expect(fields.additionalRefs([sensitive],[action])).toHaveLength(0);
  fields.activate();
  expect(fields.available).toBe(false);
});
