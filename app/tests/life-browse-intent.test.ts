import { expect, it } from 'vitest';
import { lifeRequest, lifeTool, localOnlyLife, parseLifePlan } from '../src/core/lifeSearchPlan';
import type { LifeChatMessage } from '../src/core/types';

const today='2026-12-13';
const ask=(content:string,history:LifeChatMessage[]=[])=>lifeRequest([...history,{role:'user',content}],today);
const after=(content:string):LifeChatMessage[]=>[
  {role:'user',content,plannedLife:true,ledgerAnalysis:true},
  {role:'assistant',content:'PRIVATE_ANSWER',plannedLife:true,ledgerAnalysis:true},
];
const inventory='帮我看看我都记了哪些拾光内容';
const listing='心愿清单，以及关联的账单';

it('连续询问先看分类，再查心愿和关联账单，指代与另开清单分开',()=>{
  expect(ask(inventory)).toEqual({question:inventory,today,context:[],sources:['diary','wish'],browse:'overview'});
  for (const previous of [[],after(inventory)]) {
    expect(ask(listing,previous)).toMatchObject({browse:'list',linked:true,sources:['wish','ledger'],context:[]});
  }
  const detail='那条心愿是啥？';
  expect(ask(detail,after(listing))).toMatchObject({referPrevious:true,sources:['wish'],context:[listing]});
  expect(ask(detail)).toMatchObject({referPrevious:true,sources:['wish'],context:[]});
  const again=ask('拾光里面有哪些心愿？',[...after(listing),...after(detail)]);
  expect(again).toMatchObject({browse:'list',sources:['wish'],context:[]});
  expect(again?.referPrevious).toBeUndefined();
});

it.each(['我在拾光记了些什么？','我记了哪些事情？','我在拾光里记录过什么？','列出我在拾光里的所有记录','拾光都有哪些内容','看看我的生活记录','看看我都记了什么'])('全局概览不默认扩展记忆或账单 %s',q=>{
  expect(ask(q)).toMatchObject({browse:'overview',sources:['diary','wish']});
});

it.each([
  ['我写了哪些日记？',['diary'],'diary'],
  ['我都写过哪些日记？',['diary'],'diary'],
  ['你能帮我查查我的心愿清单吗？',['wish'],undefined],
  ['看看我都记下了哪些愿望',['wish'],undefined],
  ['在拾光里我都拍过哪些照片？',['diary'],'photo'],
  ['帮我列出所有照片记录',['diary'],'photo'],
  ['我的日记和照片有哪些',['diary'],undefined],
  ['帮我看看我的个人记忆',['memory'],undefined],
  ['请列一下我的愿望清单',['wish'],undefined],
  ['查下日记和心愿',['diary','wish'],'diary'],
] as const)('按来源直接浏览 %s',(q,sources,kind)=>{
  const intent=ask(q);
  expect(intent).toMatchObject({browse:'list',sources});
  expect(intent?.noteKind).toBe(kind);
});

it.each([
  ['日记和对应的账单',['diary','ledger']],
  ['看一下心愿关联了哪些消费？',['wish','ledger']],
  ['我的照片记录及其关联流水',['diary','ledger']],
  ['列出所有心愿和账单',['wish','ledger']],
] as const)('关系限定在明确的主记录和关联来源 %s',(q,sources)=>{
  expect(ask(q)).toMatchObject({browse:'list',linked:true,sources});
});

it.each([
  ['第二条是啥？',2],['看看第 3 个心愿',3],['第十一项呢',11],['第一条',1],
] as const)('按展示序号引用，问题上下文不携带回答 %s',(q,n)=>{
  expect(ask(q,after(listing))).toMatchObject({referPrevious:true,ordinal:n,sources:['wish'],context:[listing]});
});
it('指代可带明确限定的关联来源，原有财务追问与展开仍可用',()=>{
  expect(ask('第2篇日记关联的账单',after('列出日记'))).toMatchObject({
    referPrevious:true,ordinal:2,linked:true,sources:['diary','ledger']});
  expect(ask('那篇日记写了什么？',after('我都写过哪些日记？'))).toMatchObject({referPrevious:true,sources:['diary'],noteKind:'diary'});
  expect(ask('那篇笔记写了什么？',after('列出日记'))).toMatchObject({referPrevious:true,sources:['diary']});
  expect(ask('那晚花了多少',after('上周有关爬山的日记'))?.focusPrevious).toBe(true);
  expect(ask('那上个月呢',after('找上周有关爬山的日记'))?.browse).toBeUndefined();
  expect(ask('第一条呢')).toBeUndefined();
  expect(ask('查一下我的日记',after(listing))).toMatchObject({browse:'list',context:[],sources:['diary']});
});

it.each(['查上海出差的日记','我完成过哪些心愿','查今年的愿望清单','我上个月写了什么日记','看看今年的个人记忆'])('保留时间、条件与主题给规划器 %s',q=>{
  const r=ask(q);
  expect(r).toBeDefined();
  expect(r?.browse).toBeUndefined();
  expect(r?.referPrevious).toBeUndefined();
});

it.each(['你有哪些心愿？','你有什么心愿', '你写过哪些日记', '我朋友有哪些心愿','列出你的个人记忆','不要列出日记','别展示我的心愿','查一下其他APP里的日记','帮我分析我最近6个月的打球数据','我都记了哪些游泳数据','帮我写一篇日记','把我的照片加进日记','查一下我朋友的心愿','上传所有日记','别看我的个人记忆','我记了一个心愿','不要找日记','我有个心愿','如何查看心愿清单','查一下手机里的照片','我想写一篇日记','去网上查日记模板'])('不扩大隐私范围或挤占原有路由 %s',q=>{
  expect(ask(q)).toBeUndefined();
});

it('本机浏览可离线，带检索主题的离线提问不能改发模型',()=>{
  for(const q of ['离线查查我的心愿','只在本机看看我的日记','不要联网，列出个人记忆']){
    expect(ask(q)?.browse).toBe('list');
    expect(localOnlyLife(q)).toBe(true);
  }
  expect(ask('离线查查游泳的日记')).toBeUndefined();
  expect(ask('离线查我的日记，不准读记忆')).toBeUndefined();
});

it('有具体主题的关联查询交给规划器，来源词和关系词不能命中全账本',()=>{
  const request=ask('查查陶艺课的心愿和关联账单')!;
  expect(request).toMatchObject({linked:true,sources:['wish','ledger']});
  expect(request.browse).toBeUndefined();
  const plan={from:'all',to:today,terms:['心愿清单','心愿','愿望','清单','许愿','账单','关联','付款','扣款','陶艺','拉坯'],sources:['wish','ledger']};
  expect(parseLifePlan(JSON.stringify(plan),request)).toEqual({...plan,terms:['陶艺','拉坯'],mode:'linked'});
  expect(parseLifePlan(JSON.stringify({...plan,sources:['wish']}),request)).toMatchObject({sources:plan.sources,mode:'linked'});
  for(const bad of [{sources:['memory','wish']},{terms:['心愿','付款','关联']},{mode:'other'}]){
    expect(()=>parseLifePlan(JSON.stringify({...plan,...bad}),request)).toThrow();
  }
  const dated=ask('查这个月的日记和关联账单')!;
  expect(dated).toMatchObject({linked:true,noteKind:'diary'});
  expect(parseLifePlan(JSON.stringify({from:'2026-12-01',to:today,terms:['账单','日记'],sources:['diary','ledger']}),dated))
    .toMatchObject({terms:[],mode:'linked',noteKind:'diary'});
});

it('规划器可在明确来源和日期或主题限定下提出浏览或按关系核对',()=>{
  const req=ask('查查我去年日记里哪些提到做面包')!;
  const schema=lifeTool(req.sources).function.parameters;
  expect(schema.required).not.toContain('mode');
  expect(schema.properties.mode).toMatchObject({enum:['browse','linked']});
  const date={from:'2025-01-01',to:'2025-12-31',sources:['diary'],terms:['面包'],mode:'browse'};
  expect(parseLifePlan(JSON.stringify(date),req)).toMatchObject({...date,noteKind:'diary'});
  const full={from:'all',to:today,sources:['wish','ledger'],terms:['绘画'],mode:'linked'};
  const relation=ask('查查绘画的心愿以及当时的消费')!;
  expect(parseLifePlan(JSON.stringify(full),relation)).toEqual(full);
  const scoped=ask('查5月的心愿和相关支出')!;
  expect(parseLifePlan(JSON.stringify({...full,mode:'browse',sources:['wish']}),scoped)).toMatchObject({mode:'linked',sources:['wish','ledger']});
});

it('模型不能靠 mode 把主题或回忆擅自扩大成跨来源和全部时间的浏览',()=>{
  const topic=ask('查查我去年日记里哪些提到做面包')!;
  const vague=ask('查往事，那家窗边可以听到鸟叫的店')!;
  const bare={from:'all',to:today,sources:['diary'],terms:[],mode:'browse'};
  const parse=(req:typeof topic,p:object)=>parseLifePlan(JSON.stringify({...bare,...p}),req);
  for(const req of [topic,vague]){
    expect(()=>parse(req,{})).toThrow();
    expect(()=>parse(req,{terms:['日记','记录']})).toThrow();
    expect(()=>parse(req,{sources:['ledger','diary'],mode:'linked',terms:['面包']})).toThrow();
  }
  expect(()=>parse(vague,{from:'2026-05-01'})).toThrow();
  expect(()=>parse(topic,{sources:['wish'],terms:['面包']})).toThrow();
  expect(()=>parse(topic,{terms:['面包'],mode:'linked'})).toThrow();
  expect(()=>parse(topic,{terms:['面包'],noteKind:'photo'})).toThrow();
});

it.each(['日记列表','想看看我的日记','告诉我记下的日记有哪些','我的日记里有什么？'])('列举动作和来源可以换位置 %s',q=>{
  expect(ask(q)).toMatchObject({sources:['diary'],browse:'list'});
});
it('连续省略来源的追问只从相邻生活查询恢复目标，不拼接回答',()=>{
  expect(ask('那条是啥？',[...after(listing),...after('第一条')])).toMatchObject({
    referPrevious:true,sources:['wish'],context:['第一条']});
  expect(ask('那条是啥？',[...after(listing),{role:'user',content:'换话题'},{role:'assistant',content:'好'}])).toBeUndefined();
});
it('模糊回忆未点名来源时不强加账单关系，说明语句不直接读取清单',()=>{
  expect(ask('查往事，看看以前和陶艺相关的活动')?.linked).toBeUndefined();
  expect(ask('我有心愿清单')).toBeUndefined();
  expect(ask('我整理过日记列表')).toBeUndefined();
});
