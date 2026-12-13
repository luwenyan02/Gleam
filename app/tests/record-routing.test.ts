import { expect, it } from 'vitest';
import type { LifeChatMessage } from '../src/core/types';
import { ledgerRequest, localOnlyLedger } from '../src/core/ledgerPlan';
import { isLifeLedgerQuestion } from '../src/core/repo/lifeLedgerContextRepo';
import { planLedgerLookup } from '../src/core/ledgerLookupPlan';

const today='2026-12-13';
const question='帮我分析一下我最近6个月的打球数据';
const correction='在拾光APP中的记录啊';
const user=(content:string):LifeChatMessage=>({role:'user',content});
const refusal:LifeChatMessage={role:'assistant',content:'PRIVATE_REPLY 本轮只有联网搜索'};
const request=(s:string)=>ledgerRequest([user(s)],today);

it('原话即进入只读查询，不依赖财务报表、收费词或某一种活动',()=>{
  expect(isLifeLedgerQuestion(question)).toBe(false);
  expect(planLedgerLookup([user(question)])).toBeUndefined();
  expect(request(question)?.question).toBe(question);
});
it('普通对话拒答后的来源更正能恢复上轮问题，不带旧回复或其他闲聊',()=>{
  const messages=[user('PRIVATE_OLD'),refusal,user(question),refusal,user(correction)];
  expect(ledgerRequest(messages,today)?.context).toEqual([question]);
});
it.each(['复盘一下我最近三个月的游泳情况','看看我过去半年看电影的频率','帮我汇总下今年的攀岩数据',
  '今年我去露营几次了？','帮我分析一下我的羽毛球数据','过去三个月我喝咖啡有多频繁',
  '在拾光里统计一下过去半年换镜片的次数','查拾光，去年我去过几次图书馆'])('开放式活动提问 %s',s=>{
  expect(request(s)?.question).toBe(s);
});
it.each(['今天打球很开心','帮我分析一下这个月的天气数据','分析一下我朋友最近6个月的打球数据',
  '如何分析自己过去半年的打球数据？','我昨天看了过去半年的打球数据','帮我制定接下来三个月的锻炼计划',
  '帮我联网搜一下今年的球员数据','帮我分析一下今年全国体育运动数据','分析我刚上传的表格数据',
  '查一下手机运动App里我的运动记录','不要读我的记录，帮我分析一下训练数据','翻译：分析我最近三个月的数据',
  '在拾光APP中怎么添加记录？','帮我分析我最近6个月的打球数据，别发给模型'])('这些场景不会规划本机查询 %s',s=>{
  expect(request(s)).toBeUndefined();
});
it('来源更正不继承闲聊、附图、排除的内容或旧回答',()=>{
  for(const prior of [user('PRIVATE_我今天很开心'),{...user(question),unanswered:true},
    {...user(question),photoRefs:[1]},user('我不想查账'),user('帮我查一下明天的天气')]){
    expect(ledgerRequest([prior,refusal,user(correction)],today)?.context??[]).toEqual([]);
  }
  expect(ledgerRequest([user(question),{...refusal,memoryContext:true},user(correction)],today)?.context??[]).toEqual([]);
  expect(localOnlyLedger('只在本机分析我最近6个月的打球数据')).toBe(true);
});

it('补充来源后可以直接切换任意主题，显式只看账单仍按账本权限执行',()=>{
  const done=(m:LifeChatMessage)=>({...m,plannedLedger:true,ledgerAnalysis:true});
  const history=[done(user(question)),done(refusal),done(user(correction)),done(refusal)];
  for(const q of ['那游泳呢？','换成咖啡呢','再看下陶艺课']){
    const r=ledgerRequest([...history,user(q)],today);
    expect(r?.source).toBe('records');
    expect(r?.context).toContain(question);
  }
  expect(ledgerRequest([...history,user('只查账单，看看上个月的支出')],today)?.source).toBeUndefined();
});
it('不应将普通聊天中的他人数据、新闻、外部文件或明确拒绝读取转交新工具',()=>{
  for(const s of ['我朋友最近6个月游泳了几次？','看看他去年打球的情况','帮我统计中国队最近6个月参赛次数','不要查询拾光中我的数据','我孩子上个月参加了几次活动？','帮我分析我这份文件里的数据']){
    expect(request(s)).toBeUndefined();
  }
});

it.each(['我这几天睡得还可以','过几天我想出门','我最近几天换了工作','我最近做了几次饭，挺开心的','我今天看了一下打球记录','我在拾光里的记录很珍贵'])('日常聊天不因时间和数量表达进入本机查询 %s',s=>{
  expect(request(s)).toBeUndefined();
});
it.each(['复盘一下我过去半年的城市漫步','我这半年去过几次美术馆？','分析下我今年的观鸟记录','聊完再查拾光里的骑行数据','帮我看看我今年去过哪些展览','帮我回顾最近两个月的手工课'])('不必带账务和数据关键词 %s',s=>{
  expect(request(s)?.source).toBe('records');
});

it('明确要求不上传的记录查询不能退回普通联网聊天',()=>{
  expect(localOnlyLedger('分析我最近一个月的活动数据，不上传')).toBe(true);
});
