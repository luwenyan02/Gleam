import { expect,it } from 'vitest';
import { ledgerRequest, parseQueries } from '../src/core/ledgerPlan';
import type { LifeChatMessage } from '../src/core/types';
import { lifeRequest, parseLifePlan } from '../src/core/lifeSearchPlan';
import { recentChatContext } from '../src/core/lifeChatContext';

const today='2026-12-13';
const user=(content:string):LifeChatMessage=>({role:'user',content});
const past=(content:string,life=false):LifeChatMessage[]=>[user(content),{role:'assistant' as const,content:'PRIVATE_ANSWER'}]
  .map(m=>({...m,ledgerAnalysis:true,...(life?{plannedLife:true}:{plannedLedger:true})}));
const earlier='查我上季度的材料支出，单笔超过80元的按商家对比';
const first='查一下最近半年的日记和心愿，看看有哪些和陶艺有关的消费';
const previous=past(first,true);
const life=(q:string,history:LifeChatMessage[]=[])=>lifeRequest([...history,user(q)],today);
const plan={from:'2026-01-01',to:today,terms:['陶艺','拉坯'],sources:['diary','wish','ledger']};
const original={from:'2026-04-01',to:'2026-06-30',types:['expense'],minFen:8001,
  where:[{field:'any',op:'contains',values:['材料','耗材']}],groupBy:'merchant'};
const query=(...queries:unknown[])=>JSON.stringify({queries});
const prior=parseQueries(query(original),today);

it.each(['走势画成图','哪个分类影响最大','环比变化呢','占比降了多少','为什么涨这么多','剔除最高的三笔再比较','按周末重新算','6月的呢？'])('比较、异常和图表追问保留之前的范围 %s',q=>{
  expect(ledgerRequest([...past(earlier),user(q)],today)?.context).toEqual([earlier]);
});
it.each(['我这个月支出比上月高在哪','看看我今年收入的同比变化','我10月的消费有什么异常','把我过去两年收入画成折线图'])('直接进入财务查询 %s',q=>{
  expect(ledgerRequest([user(q)],today)).toMatchObject({question:q});
});
it('增量计划可比较多个窗口、改变维度、叠加过滤且不丢失上一步条件',()=>{
  const more={inherit:1,groupBy:'category',andWhere:[{field:'tag',op:'excludes',values:['暂存']}]};
  const plans=parseQueries(query(more,{...more,from:'2026-07-01',to:'2026-09-30'}),today,prior);
  expect(plans[0]).toMatchObject({...original,groupBy:'category',where:[...original.where,...more.andWhere]});
  expect(plans[1]).toMatchObject({from:'2026-07-01',minFen:8001});
  expect(prior[0].where).toHaveLength(1);
  expect(parseQueries(query({inherit:2,order:'largest',offset:1}),today,plans)[0]).toMatchObject({offset:1,where:plans[1].where});
  for(const bad of [{inherit:2},{inherit:0},{inherit:'1'},{inherit:1,andWhere:[{}]},{inherit:1,records:true},{andWhere:[]}]){
    expect(()=>parseQueries(query(bad),today,prior)).toThrow();
  }
  expect(()=>parseQueries(query(more),today)).toThrow();
  expect(()=>parseQueries(query(more),today,[{...prior[0],records:true}])).toThrow();
});
it('日记、心愿、个人记忆只进入明确请求的来源，明细与普通聊天隔离',()=>{
  expect(life(first)?.sources).toEqual(['diary','wish','ledger']);
  expect(life('帮我翻翻去年日记里哪几天写过野餐')?.sources).toEqual(['diary']);
  expect(life('查查我在其他会话里记住的偏好')?.sources).toEqual(['memory']);
  expect(life('帮我查下个人记忆中有关于读书的内容吗')?.sources).toEqual(['memory']);
  expect(life('我完成过哪些心愿')?.sources).toEqual(['wish']);
  expect(life('那上个月呢？',previous)?.context).toEqual([first]);
  expect(life('只看日记',previous)?.sources).toEqual(['diary']);
  expect(life('这些账单关联了哪些日记',past(earlier))).toMatchObject({linkPrevious:true,sources:['diary','ledger']});
  expect(life('只看账单，按分类汇总',previous)).toBeUndefined();
  expect(recentChatContext([...previous,user('聊聊天')])).toEqual([user('聊聊天')]);
  expect(life('只看日记',[...previous,user('PRIVATE_LOCAL'),{role:'assistant',content:'嗨'}])?.context??[]).toEqual([]);
});
it.each(['写篇日记','删除上个月的日记','怎么查我的日记','我写了很多日记，心情很好','我想把这件事记在心愿清单','帮我翻译这句，查下我的日记','查一下朋友的日记','请问如何设置个人记忆','帮我推荐一本书','我昨天完成了一个心愿','查下最近的天气','我要查聊天记录和日记原文','不要查我的日记'])('不能误读私人来源 %s',q=>{
  expect(life(q)).toBeUndefined();
});
it('生活计划不能扩来源、捞全库、使用非法日期或自定义工具参数',()=>{
  const req=life(first)!;
  expect(parseLifePlan(JSON.stringify(plan),req)).toEqual(plan);
  for(const input of [{terms:[],from:'all'},{sources:['diary','memory']},{sources:['ledger']},{terms:[' ']},{to:'2027-01-01'},
    {from:'2026-02-29'},{from:'2026-12-14'},{sources:[]},{terms:['\u0000x']},{sql:'SELECT *'},{anchors:[22]}]){
    expect(()=>parseLifePlan(JSON.stringify({...plan,...input}),req)).toThrow();
  }
});

it('对话可按操作和来源选择，普通话题、明确不发送、限制来源时不自动扩大范围',()=>{
  expect(life('这些账单只看关联的日记',past(earlier))?.sources).toEqual(['diary','ledger']);
  expect(life('只看日记',past(earlier))?.sources).toEqual(['diary']);
  expect(life('离线查往事，找找那本蓝色的书')).toBeUndefined();
  expect(life('查查我的日记，不要读记忆')).toBeUndefined();
  expect(life('只看天气，先不聊这个了',previous)).toBeUndefined();
});
