import 'fake-indexeddb/auto';
import { beforeEach, it, expect, vi } from 'vitest';
import { db } from '../src/core/db';
import type { Entry, LifeChatMessage } from '../src/core/types';
import { recentChatContext } from '../src/core/lifeChatContext';
import { planLedgerLookup, lookupLedgerEntries, checkLookupHit } from '../src/core/repo/ledgerLookup';

const now = new Date(2026,11,13,14).getTime();
const question = '帮我查一下我12月份有没有交暖气费的记录';
const user = (content:string): LifeChatMessage => ({role:'user',content});
const plan = (s:string) => planLedgerLookup([user(s)],now);
const entry = (id:number, patch:Partial<Entry>): Entry => ({
  id,type:'expense',amount:12345,occurredAt:new Date(2026,11,1).getTime(),
  deletedAt:0,createdAt:id,updatedAt:id,reimburseStatus:'none',...patch,
});
const stamp = {createdAt:1,updatedAt:1};
beforeEach(async()=>{await db.delete();await db.open();});

it.each([
  [question,'暖气费','2026-12'],
  ['我有没有交过暖气费？','暖气费','2026-01'],
  ['我交暖气费了吗','暖气费','2026-01'],
  ['这月的供热费交了没','供热费','2026-12'],
  ['那我12月有交过水费吗','水费','2026-12'],
  ['请查查我12月话费的支付记录','话费','2026-12'],
  ['查询我上个月的「星河面馆」账单','星河面馆','2026-11'],
  ['我12月份交暖气费了吗？','暖气费','2026-12'],
  ['我12月有没有缴纳过供暖费？','供暖费','2026-12'],
  ['帮我查查12月份有没有暖气费的缴费记录','暖气费','2026-12'],
  ['我上月在星河书店消费了几次？','星河书店','2026-11'],
  ['12月有没有星河书店的消费？','星河书店','2026-12'],
  ['帮我搜一下账本里12月关于篮球的记录','篮球','2026-12'],
  ['我这个月电费是多少？','电费','2026-12'],
  ['帮我查一下本月的交通费记录','交通费','2026-12'],
  ['我这个月有没有交过停车费','停车费','2026-12'],
  ['帮我查一下我这个月有没有买过羽毛球拍','羽毛球拍','2026-12'],
  ['这个月的暖气费是哪天交的？','暖气费','2026-12'],
  ['帮我查一下12月有没有缴过暖气费的账单。','暖气费','2026-12'],
  ['请在我的账单里查一下12月的面馆消费记录','面馆','2026-12'],
  ['能不能帮我看看12月份暖气费交没交？','暖气费','2026-12'],
  ['12月我有付过房租吗？','房租','2026-12'],
  ['我十二月份缴过取暖费吗？','取暖费','2026-12'],
  ['12月的供暖费我交了吗','供暖费','2026-12'],
  ['帮我查查上个月有没有付物业费','物业费','2026-11'],
  ['上个月电费交了多少钱？','电费','2026-11'],
  ['去年12月有交过宽带费吗','宽带费','2025-12'],
  ['查一下2025年12月的星河书店消费记录','星河书店','2025-12'],
  ['帮我找一下本月关于「小北面馆」的账单','小北面馆','2026-12'],
  ['这个月我交过房租没','房租','2026-12'],
  ['我本月打车花了多少钱','打车','2026-12'],
  ['我上个月有收到稿费的记录吗','稿费','2026-11'],
  ['查一下我的12月工资收入明细','工资','2026-12'],
  ['看看我这个月有没有给小林转账','小林','2026-12'],
])('明细路由 %s',(q,keyword,month)=>{
  expect(plan(q)).toMatchObject({keyword,from:new Date(month+'-01T00:00:00').getTime()});
});

it.each(['帮我查查11月到12月的暖气费记录','12月我朋友有没有付过房租','查询小王交暖气费的记录',
  '我想查查怎么在支付宝上交电费','12月的天气会冷吗','帮我查询小王缴费记录','帮我查小明交的水费记录',
  '12月有没交作业的记录','查一下12月份有没有交易所的放假记录','12月我有交过作业吗',
  '我今天买的咖啡好喝吗','我这个月买什么手机好','这个月我想交暖气费','我今天买新衣服合适吗',
  '帮我查一下12月份有没有交通事故记录','帮我查12月的暖气费缴费通知','请问怎么交暖气费',
  '帮我分析一下我最近4个月的财务情况。','帮我看看我这个月的消费','查询我的账单','我这个月花了多少钱',
  '查一下12月天气','帮我查一下12月份有没有下雪的记录','这个月供暖费怎么交？','暖气费一般多少钱？',
  '查一下今年北京暖气费缴费标准','朋友12月交暖气费了吗？','他这个月交过电费吗','别查我本月交物业费的记录',
  '请翻译“我12月份有没有交暖气费的记录”','我昨天交了暖气费','上个月交电费的时候好开心','记一笔暖气费300元',
  '帮我查一下12月份有没有放假的记录','我的12月支出有哪些','帮我查下今年12月电影上映记录',
  '我想知道怎么查我12月份有没有交暖气费的记录','帮我查一下小王12月份有没有交暖气费的记录',
])('普通问题或汇总不读明细 %s',q=>expect(plan(q)).toBeUndefined());

it('自然月跨年、具体某日和相对时间都按本机时区查找',()=>{
  const jan = new Date(2027,0,2).getTime();
  expect(planLedgerLookup([user('上个月房租交了吗')],jan)?.from).toBe(new Date(2026,11,1).getTime());
  expect(planLedgerLookup([user('帮我查12月份物业费记录')],jan)?.from).toBe(new Date(2026,11,1).getTime());
  expect(plan('我12月8日有交电费吗')).toMatchObject({from:new Date(2026,11,8).getTime(),to:new Date(2026,11,9).getTime()});
  expect(plan('我2月30日有交水费吗')).toBeUndefined();
  expect(plan('查一下过去三个月的电费账单')?.from).toBe(new Date(2026,9,1).getTime());
});

it('同一会话可换月份、换关键字，普通续聊不携带查账结果',()=>{
  const answer:LifeChatMessage = {role:'assistant',content:'私密金额',ledgerAnalysis:true,localLedger:true,repliedAt:now};
  const messages:LifeChatMessage[] = [{...user(question),ledgerAnalysis:true,localLedger:true},answer,user('那11月份呢？')];
  const prev=planLedgerLookup(messages,now);
  expect(prev).toMatchObject({keyword:'暖气费',from:new Date(2026,10,1).getTime(),to:new Date(2026,11,1).getTime()});
  messages[2]={...messages[2],localLedger:true,ledgerAnalysis:true};
  expect(planLedgerLookup([...messages,answer,user('那水费呢？')],now)).toMatchObject({keyword:'水费',from:prev!.from});
  expect(planLedgerLookup([...messages,answer,user('天气呢？')],now)).toBeUndefined();
  expect(recentChatContext([...messages,answer,user('聊下旅行')])).toEqual([user('聊下旅行')]);
});

it('按本地日界查备注、商家、分类和标签，合并同义词去重，单列退款与可能相关记录',async()=>{
  await db.merchants.put({...stamp,id:1,name:'演示热力公司',useCount:1});
  await db.categories.put({...stamp,id:1,kind:'expense',name:'集中供暖费',icon:'',sortOrder:1});
  await db.tags.put({...stamp,id:1,name:'采暖费'});
  await db.entryTags.add({entryId:4,tagId:1});
  await db.entries.bulkPut([
    entry(1,{note:'缴纳取暖费 隐私测试文本',categoryId:1}),
    entry(2,{merchantId:1}),entry(3,{categoryId:1}),entry(4,{note:'隐私测试文本'}),
    entry(5,{note:'暖气费',deletedAt:1}),entry(6,{note:'暖气费',occurredAt:new Date(2026,10,30,23,59,59,999).getTime()}),
    entry(7,{note:'暖气费',occurredAt:new Date(2027,0,1).getTime()}),entry(8,{note:'暖气费补贴',type:'income'}),
    entry(9,{refundFlag:true,refundOfEntryId:1,amount:300}),entry(10,{note:'暖气维修'}),
    entry(11,{note:'暖气费',type:'transfer'}),entry(12,{note:'暖气费',amount:0}),
    entry(13,{note:'暖气费',occurredAt:new Date(2026,11,14).getTime()}),
    entry(14,{note:'未交暖气费，先付电费'}),
  ]);
  const before=await db.entries.toArray();
  const step=vi.fn();
  const result=await lookupLedgerEntries(plan(question)!,undefined,step);
  expect(result.hits.filter(h=>h.match==='direct').map(h=>h.id).sort()).toEqual([1,3,4]);
  expect(result.hits.filter(h=>h.match==='possible').map(h=>h.id).sort()).toEqual([14,2]);
  expect(result.hits.filter(h=>h.match==='refund').map(h=>h.id)).toEqual([9]);
  expect(result.reply).toContain('3 笔');
  expect(result.reply).toContain('370.35');
  expect(result.reply).toContain('退款');
  expect(result.reply).not.toMatch(/隐私测试文本|演示热力公司|已经缴清/);
  expect(step).toHaveBeenCalled();
  expect(await db.entries.toArray()).toEqual(before);
  await checkLookupHit(result,result.hits[0]);
  await db.entries.update(result.hits[0].id,{amount:998});
  await expect(checkLookupHit(result,result.hits[0])).rejects.toThrow('变化');
});

it('空账本不会断言未付款，退款和收入不能当作缴费依据，支持独立的收入、转账提问',async()=>{
  await db.entries.bulkPut([entry(1,{type:'income',note:'稿费'}),entry(2,{note:'取暖费',refundFlag:true}),
    entry(3,{note:'暖气费',type:'income'}),entry(4,{type:'transfer',note:'小林'})]);
  const empty=await lookupLedgerEntries(plan(question)!);
  expect(empty.reply).toContain('未找到');
  expect(empty.reply).not.toMatch(/没有缴费|没交|没有交|未缴费/);
  expect(empty.reply).toContain('退款');
  expect((await lookupLedgerEntries(plan('上个月有交物业费吗')!)).hits).toEqual([]);
  expect((await lookupLedgerEntries(plan('我这个月有收到稿费的记录吗')!)).hits.map(h=>h.id)).toEqual([1]);
  expect((await lookupLedgerEntries(plan('看看我这个月有没有给小林转账')!)).hits.map(h=>h.id)).toEqual([4]);
  await expect(lookupLedgerEntries(plan(question)!,AbortSignal.abort())).rejects.toThrow();
});
