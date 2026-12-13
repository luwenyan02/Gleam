import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import type { Entry } from '../src/core/types';
import { setSetting } from '../src/core/repo/settingsRepo';
import {
  approveLifeLedgerReview, consumeLifeLedgerGrant, getLifeLedgerEvidence, getLifeLedgerReview,
  isLifeLedgerQuestion, lifeLedgerPeriods, lifeLedgerReviewCount, lifeLedgerReviewText,
  suggestLifeLedgerScope, type LifeLedgerScope,
} from '../src/core/repo/lifeLedgerContextRepo';

const question = '那你帮我分析下我这一年的消费情况吧。';
const now = new Date(2026, 8, 23, 15).getTime();
const scope: LifeLedgerScope = { month: '2026-09', period: 'calendar', analysis: 'year', includeIncome: false };
const destination = { baseUrl: 'https://example.invalid/v1', model: 'offline' };

describe('个人账本口语和年度范围', () => {
  it('从带过渡词的原话进入本机范围预览，并默认本年截至当前月', async () => {
    expect(isLifeLedgerQuestion(question)).toBe(true);
    expect(await suggestLifeLedgerScope(question, now)).toEqual(scope);
  });

  it('不带时间限定的本人查询保留原本单月默认值', async () => {
    const text = '那你帮我分析下我的消费情况';
    expect(isLifeLedgerQuestion(text)).toBe(true);
    expect(await suggestLifeLedgerScope(text, now)).toEqual({ month:'2026-09', period:'calendar', includeIncome:false });
  });
  it.each([
    '帮我分析一下我这一年来的消费情况。', '你能不能分析一下我今年的消费情况？',
    '分析今年到目前为止的消费情况', '帮我分析一下这一整年的消费情况。', '我这一年的花销',
    '今年的消费情况', '今年我花了多少钱啊？',
    '帮我画一张今年的支出分类图', '那就给我分析一下我今年的花费情况吧。', '那你帮我看看今年花了多少钱吧。', '那麻烦你分析一下我今年的消费', '请帮我总结下本年度支出',
    '分析下我的年度账单', '今年我总共消费了多少钱？', '我这一年一共花了多少？',
    '能帮我分析下我这一年的开销吗？', '看下今年的记账记录', '那就帮我分析一下我本年的支出趋势。',
    '帮我分析下今年以来的花费', '你能帮我查查这一年我花了多少钱吗？', '帮我统计下我2026年全年开支',
  ])('识别年度消费查询 %s', async text => {
    expect(isLifeLedgerQuestion(text)).toBe(true);
    expect(await suggestLifeLedgerScope(text, now)).toEqual(scope);
  });

  it.each(['分析最近一年支出', '我过去一年一共花了多少钱？', '看看我的近12个月消费记录',
    '帮我看看我最近这一年的消费情况。', '请统计过去一年内本人消费金额', '我近一年的消费情况',
    '请汇总这十二个月的花销', '帮我分析过去 12 个月的消费趋势', '帮我统计近一年的支出',
  ])('近一年取含本月的十二个自然月 %s', async text => {
    expect(isLifeLedgerQuestion(text)).toBe(true);
    expect(await suggestLifeLedgerScope(text, now)).toEqual({ ...scope, analysis: 'rollingYear' });
  });

  it.each([
    ['分析今年三月份的消费', '2026-03', undefined], ['看看去年十二月的消费', '2025-12', undefined],
    ['分析上一年十月账单', '2025-10', undefined], ['看看今年一月份的支出', '2026-01', undefined],
    ['分析上个月消费', '2026-08', undefined], ['分析2026年一月的支出', '2026-01', undefined],
    ['总结我的去年消费', '2025-12', 'year'], ['统计2024年的支出', '2024-12', 'year'],
    ['帮我分析去年9月的消费情况', '2025-09', undefined], ['看看我上年同期的支出', '2025-09', 'year'],
    ['帮我分析上年当月的消费记录', '2025-09', undefined], ['分析2025年11月账单', '2025-11', undefined],
    ['分析2025年12月前近12个月的支出', '2025-12', 'rollingYear'],
    ['分析今年上个月的支出', '2026-08', undefined], ['那我今年3月花了多少钱？', '2026-03', undefined],
    ['对比本月与上月支出', '2026-09', 'compare'], ['分析近6个月的消费', '2026-09', 'trend'],
  ])('明确范围不因年度关键词扩大 %s', async (text, month, analysis) => {
    expect(isLifeLedgerQuestion(text)).toBe(true);
    expect(await suggestLifeLedgerScope(text, now)).toEqual({ ...scope, month, analysis });
  });

  it.each([
    ['帮我分析今年消费，不要包含收入', false], ['帮我分析今年的支出，不含收入', false],
    ['分析今年收支，只要支出，不要收入', false], ['请统计去年支出，排除我的收入', false],
    ['分析近30天的支出，收入不要算', false], ['分析我的近12个月收支，只看支出', false],
    ['分析去年支出，收入除外', false], ['分析今年的消费，不分析收入', false],
    ['分析本月支出，不要带上我的收入', false], ['统计我今年的支出，也要包含收入', true],
  ])('明确排除收入优先于关键词 %s', async (text, includeIncome) => {
    expect(isLifeLedgerQuestion(text)).toBe(true);
    expect((await suggestLifeLedgerScope(text, now)).includeIncome).toBe(includeIncome);
  });

  it.each([
    ['分析今年的前两个月的支出', '2026-02'], ['统计去年前十二个月的收支明细，只看支出', '2025-12'],
    ['分析我2025年前三个月的消费', '2025-03'], ['看看今年前 4 个月的支出', '2026-04'],
    ['请分析我2025年1月到12月的消费', '2025-12'], ['分析去年一月至九月的支出', '2025-09'],
    ['帮我分析从2025年1月到2025年12月的消费', '2025-12'], ['分析今年1-6月的支出', '2026-06'],
  ])('支持从一月份开始的明确范围 %s', async (text, month) => {
    expect(isLifeLedgerQuestion(text)).toBe(true);
    expect(await suggestLifeLedgerScope(text, now)).toEqual({ ...scope, month });
  });

  it.each(['分析2025年2月到6月的消费', '统计今年后3个月的支出', '分析2025年1月到2026年3月的支出',
    '分析今年近3个月的支出', '分析去年前13个月的支出',
  ])('不支持的区间不能自动扩展为全年 %s', text => expect(isLifeLedgerQuestion(text)).toBe(false));

  it.each([
    '今年支出很多，没有收入。', '今年收入变少了，我正在控制消费。', '今年小明消费了多少钱？', '请分析一下今年上海的消费情况', '你今年花了多少钱？', '分析今年全球的消费情况',
    '我的年度消费情况，帮我翻译一下', '分析今年日本消费情况', '我希望了解如何分析今年的支出',
    '那你帮我分析下今年全国的消费情况吧。', '帮我分析一下今年我国的消费趋势', '分析去年居民消费价格指数',
    '帮我看看今年年轻人的消费情况', '分析2025年上海家庭消费趋势', '分析我朋友今年的消费情况。',
    '那你帮我分析下他这一年的消费情况吧。', '帮我分析下小明这一年的消费情况吧。', '分析本月公司的支出',
    '帮我分析下我的年度消费计划。', '我今年花了很多钱，有点难过。', '我今年该怎么减少支出？',
    '请你分析一下如何降低今年的消费', '帮我写一份年度消费情况报告', '翻译“分析一下我这一年的消费”。',
    '分析一下我这一年的消费观', '帮我分析一下今年的消费市场', '解释一下什么是年度消费分析',
    '分析下我明年的收入预测', '分析我的消费习惯是如何形成的', '写一个分析我今年消费情况的程序',
    '分析“那你帮我分析下我这一年的消费情况吧。”这句话是什么意思', '不要分析我今年的账单',
  ])('排除第三方、代写、普通聊天与未来计划 %s', text => expect(isLifeLedgerQuestion(text)).toBe(false));
});

const category = (id: number, name: string) => ({
  id, kind: 'expense' as const, name, icon: '', sortOrder: id, createdAt: 1, updatedAt: 1,
});
const entry = (id: number, occurredAt: number, amount: number, extra: Partial<Entry> = {}): Entry => ({
  id, type: 'expense', amount, occurredAt, categoryId: 1, accountId: 1, note: '不发送的虚构备注',
  reimburseStatus: 'none', deletedAt: 0, createdAt: 1, updatedAt: 1, ...extra,
});

describe('年度核算与本机证据', () => {
  beforeEach(async () => {
    await db.delete(); await db.open();
    await setSetting('reimburse.countAsIncome', false);
    await db.categories.bulkPut([category(1, '餐饮'), category(2, '交通')]);
  });
  it('排除边界外、已删除、转账和收入，全年净额和分类由完整范围汇总，可分别核对合计及单月', async () => {
    const from = new Date(2026, 0, 1).getTime(), to = new Date(2026, 9, 1).getTime();
    await db.entries.bulkPut([
      entry(1, from - 1, 111), entry(2, from, 10000), entry(3, now, 5000, { categoryId: 2 }),
      entry(4, now + 1, 2000, { refundFlag: true }), entry(5, to - 1, 1000), entry(6, to, 222),
      entry(7, now, 333, { deletedAt: now }), entry(8, now, 444, { type: 'transfer' }), entry(9, now, 555, { type: 'income' }),
    ]);
    const review = await getLifeLedgerReview(question, scope);
    expect(review.summary.range).toMatchObject({ from, to });
    expect(review.summary.totals).toMatchObject({ expenseFen: 14000, expenseCount: 3, refundFen: 2000, refundCount: 1 });
    expect(review.summary.categories).toEqual([{ name: '餐饮', expenseFen: 9000, count: 3 }, { name: '交通', expenseFen: 5000, count: 1 }]);
    expect(lifeLedgerPeriods(review).map(p => p.totals.expenseFen)).toEqual([10000,0,0,0,0,0,0,0,4000]);
    expect(lifeLedgerReviewCount(review)).toBe(4);
    expect(review.summary.analysis?.change?.expenseChangeFen).toBe(-6000);
    expect(lifeLedgerReviewText(review)).toContain('净支出 ¥140.00');
    expect(lifeLedgerReviewText(review)).not.toContain('近6个月');
    expect(JSON.stringify(review)).not.toMatch(/不发送|categoryId|accountId|reimbursedAt|"income":/);
    const all = await getLifeLedgerEvidence(review, { month: 'total', type: 'expense', categoryIndex: 0 });
    expect(all.items.map(i => i.id)).toEqual([5,4,2]);
    expect((await getLifeLedgerEvidence(review, { month: scope.month, type: 'expense', categoryIndex: 0 })).items.map(i => i.id)).toEqual([3]);
    await expect(getLifeLedgerEvidence(review, { month: 'total', type: 'income' })).rejects.toThrow('范围');
    await expect(getLifeLedgerEvidence(review, { month: '2025-12', type: 'expense' })).rejects.toThrow('范围');
    const grant = approveLifeLedgerReview(review, destination);
    await db.entries.update(2, { note: '虚构修改' });
    await expect(consumeLifeLedgerGrant(grant, question, destination)).rejects.toThrow('重新确认');
    await expect(getLifeLedgerEvidence(review, { month: 'total', type: 'expense' })).rejects.toThrow('重新确认');
  });
  it('跨年十二个自然月，到账报销使用到账日期且只在主动选择收入时发送', async () => {
    const from = new Date(2025, 9, 1).getTime(), to = new Date(2026, 9, 1).getTime();
    await setSetting('reimburse.countAsIncome', true);
    await db.entries.bulkPut([entry(1, from - 1, 6000, { reimburseStatus: 'done', reimbursedAt: from, reimbursedAmount: 500, reimburseAccountId: 1 }),
      entry(2, now, 3500, { type: 'income' }), entry(3, from, 1200), entry(4, to, 9999)]);
    const yearly = await suggestLifeLedgerScope('汇总过去一年收支', now);
    const review = await getLifeLedgerReview('汇总过去一年收支', yearly);
    expect(review.summary.range).toMatchObject({ from, to });
    expect(lifeLedgerPeriods(review)).toHaveLength(12);
    expect(review.summary.income).toEqual({ count: 2, incomeFen: 4000, reimbursementIncomeFen: 500 });
    expect(review.summary.totals.expenseFen).toBe(1200);
    const evidence = await getLifeLedgerEvidence(review, { month: 'total', type: 'income' });
    expect(evidence.items.map(i => i.id)).toEqual([2, 1]);
  });
  it('首月无需自己与自己比较，也不预取下一月', async () => {
    const review = await getLifeLedgerReview(question, { ...scope, month: '2026-01' });
    expect(lifeLedgerPeriods(review)).toHaveLength(1);
    expect(lifeLedgerReviewText(review)).not.toContain('净支出变化');
    expect(review.summary.range.to).toBe(new Date(2026, 1, 1).getTime());
  });
  it('年度合计基于原有类别身份重新汇总，跨月不合并各月的“其他分类”，并限制模型上下文长度', async () => {
    const categories = Array.from({ length: 14 }, (_, i) => category(i + 1, '模拟很长的分类名称'.repeat(8) + i));
    await db.categories.bulkPut(categories);
    const rows: Entry[] = [];
    for (let m = 0; m < 12; m++) {
      for (let c = 1; c <= 14; c++) rows.push(entry(m*14+c, new Date(2024,m,29).getTime(), c === 14 ? 200 : 100, { categoryId: c }));
    }
    await db.entries.bulkPut(rows);
    const review = await getLifeLedgerReview(question, { ...scope, includeIncome: true, month: '2024-12' });
    expect(review.summary.categories[0].expenseFen).toBe(2400);
    expect(review.summary.categories.at(-1)).toMatchObject({ name: '其他分类（合并）', count: 24, expenseFen: 2400 });
    expect(JSON.stringify(review).length).toBeLessThanOrEqual(24000);
    const approved = approveLifeLedgerReview(review, destination);
    expect(await consumeLifeLedgerGrant(approved, question, destination)).toEqual(review);
    await expect(consumeLifeLedgerGrant(approved, question, destination)).rejects.toThrow('重新确认');
  });
  it.each([{ period: 'accounting' }, { period: 'recent', endDate: '2026-09-23' }, { analysis: 'rollingYear', month: '0100-08' }])('不接受越界或混搭年度选项 %j', async change => {
    await expect(getLifeLedgerReview(question, { ...scope, ...change } as LifeLedgerScope)).rejects.toThrow('有效');
  });
});
