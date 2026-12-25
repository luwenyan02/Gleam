import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { setSetting } from '../src/core/repo/settingsRepo';
import { assertMcpArgs } from '../src/core/mcpSchema';
import { LiteToolError, type LiteReviewPackage } from '../src/core/agentLite/loop';
import { createLiteTools, createToolsContext } from '../src/core/agentLite/tools';

const destination = { baseUrl: 'https://example.invalid/v1', model: 'test-model' };

function pickPayload<T>(raw: unknown, id: 'summary' | 'detail' = 'summary'): T {
  const pkg = raw as LiteReviewPackage;
  const opt = pkg.options.find((o) => o.id === id) ?? pkg.options[0];
  return opt.payload as T;
}

describe('agent-lite query_records, query_habits, query_life & draft_action', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await setSetting('life.aiEnabled', true);
    await setSetting('life.autoRecall', true);
    await setSetting('ai.baseUrl', destination.baseUrl);
    await setSetting('ai.model', destination.model);
    await db.categories.add({ id: 1, name: '手作课程', kind: 'expense', icon: 'ic-book', sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.entries.bulkAdd([
      {
        id: 1,
        createdAt: 1,
        updatedAt: 1,
        deletedAt: 0,
        occurredAt: +new Date(2026, 10, 5, 14),
        amount: 30000,
        type: 'expense',
        reimburseStatus: 'none',
        accountId: 1,
        categoryId: 1,
        note: '陶艺拉坯体验',
      },
      {
        id: 2,
        createdAt: 1,
        updatedAt: 1,
        deletedAt: 0,
        occurredAt: +new Date(2026, 10, 7, 10),
        amount: 6000,
        type: 'expense',
        refundFlag: true,
        refundOfEntryId: 1,
        reimburseStatus: 'none',
        accountId: 1,
        categoryId: 1,
        note: '陶艺部分退款',
      },
    ]);
    await db.habits.add({ id: 10, name: '陶艺练习', sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.habitChecks.bulkAdd([
      { id: 1, habitId: 10, day: '2026-11-05', checkAt: +new Date(2026, 10, 5, 18), createdAt: 1, updatedAt: 1 },
      { id: 2, habitId: 10, day: '2026-11-12', checkAt: +new Date(2026, 10, 12, 18), createdAt: 1, updatedAt: 1 },
    ]);
    await db.lifeNotes.bulkAdd([
      {
        id: 21,
        kind: 'diary',
        title: '第一次拉坯',
        body: '今天去陶艺教室拉坯，很解压。',
        occurredAt: +new Date(2026, 10, 5, 21),
        createdAt: 1,
        updatedAt: 1,
        deletedAt: 0,
      },
      {
        id: 22,
        kind: 'diary',
        title: '私密随想',
        body: '不可发送给模型的陶艺笔记。',
        occurredAt: +new Date(2026, 10, 12, 21),
        createdAt: 1,
        updatedAt: 1,
        deletedAt: 0,
        aiExcluded: true,
      },
    ]);
    await db.settings.put({ key: 'life.personalMemories', updatedAt: 1, value: [{ id: 'm1', text: '周末喜欢安静做手工', updatedAt: 1 }] });
  });

  it('query_records 按本地日去重统计跨来源活动并扣除关联退款', async () => {
    const ctx = createToolsContext({ today: '2026-11-30', question: '上个月上了几次陶艺课', destination });
    const tools = new Map(createLiteTools(ctx).map((t) => [t.schema.function.name, t]));
    const recordsTool = tools.get('query_records')!;
    expect(recordsTool.sources?.({})).toEqual(['ledger', 'diary', 'habits']);

    const res = pickPayload<{
      expenseFen: number;
      recordDays: { ledger: number; habit: number; diary: number };
      distinctActivityDays: number;
    }>(await recordsTool.run({ from: '2026-11-01', to: '2026-11-30', terms: ['陶艺'] }, new AbortController().signal));

    expect(res.expenseFen).toBe(24000);
    expect(res.recordDays).toEqual({ ledger: 1, habit: 2, diary: 1 });
    expect(res.distinctActivityDays).toBe(2); // 11-05, 11-12
  });

  it('query_habits 默认仅返回名称、天数与首末日期，切换明细后带逐日日期列表', async () => {
    const ctx = createToolsContext({ today: '2026-11-30', question: '打卡', destination });
    const tools = new Map(createLiteTools(ctx).map((t) => [t.schema.function.name, t]));
    const habitsTool = tools.get('query_habits')!;
    expect(habitsTool.sources?.({})).toEqual(['habits']);

    const pkg = (await habitsTool.run(
      { from: '2026-11-01', to: '2026-11-30', terms: [] },
      new AbortController().signal,
    )) as LiteReviewPackage;
    const summary = pkg.options[0].payload as { items: Array<{ name: string; days: number; first?: string; latest?: string; dates?: string[] }> };
    expect(summary.items[0]).toEqual({
      name: '陶艺练习',
      days: 2,
      first: '2026-11-05',
      latest: '2026-11-12',
    });
    expect(summary.items[0].dates).toBeUndefined();

    const detail = pickPayload<{ items: Array<{ name: string; days: number; dates: string[] }> }>(pkg, 'detail');
    expect(detail.items[0]).toMatchObject({
      name: '陶艺练习',
      days: 2,
      dates: ['2026-11-05', '2026-11-12'],
    });
  });

  it('query_life 禁止单传 ledger 或 browse+ledger，跳过 aiExcluded 日记、autoRecall=false 时不弹窗且标明关闭', async () => {
    const ctx = createToolsContext({
      today: '2026-11-30',
      question: '查日记和记忆',
      destination,
      autoRecall: false,
    });
    const tools = new Map(createLiteTools(ctx).map((t) => [t.schema.function.name, t]));
    const lifeTool = tools.get('query_life')!;

    expect(
      lifeTool.sources?.({
        from: '2026-11-01',
        to: '2026-11-30',
        terms: ['陶艺'],
        sources: ['ledger'],
      }),
    ).toEqual([]);
    await expect(
      lifeTool.run(
        { from: '2026-11-01', to: '2026-11-30', terms: ['陶艺'], sources: ['ledger'] },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(LiteToolError);
    await expect(
      lifeTool.run(
        { from: 'all', to: '2026-11-30', terms: [], mode: 'browse', sources: ['wish', 'ledger'] },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(LiteToolError);

    expect(lifeTool.sources?.({ sources: ['diary', 'memory'] })).toEqual(['diary']);

    const res = pickPayload<{ memoryOff?: boolean; items: Array<{ excerpt: string }> }>(
      await lifeTool.run(
        { from: '2026-11-01', to: '2026-11-30', terms: ['陶艺'], sources: ['diary', 'memory'] },
        new AbortController().signal,
      ),
    );

    expect(res.memoryOff).toBe(true);
    expect(res.items).toHaveLength(1);
    expect(res.items[0].excerpt).toContain('陶艺教室拉坯');
    expect(JSON.stringify(res)).not.toContain('私密');

    // 仅查 memory 且 autoRecall=false 时不请求任何授权且直接提示关闭
    expect(lifeTool.sources?.({ sources: ['memory'] })).toEqual([]);
    const memOnly = (await lifeTool.run(
      { from: 'all', to: '2026-11-30', terms: [], mode: 'browse', sources: ['memory'] },
      new AbortController().signal,
    )) as { memoryOff?: boolean; items: unknown[] };
    expect(memOnly.memoryOff).toBe(true);
    expect(memOnly.items).toEqual([]);
  });

  it('query_life browse 标注心愿 linkedBillCount 且不读账本；mode="linked" 默认剥离逐笔备注、切明细带出脱敏备注与 linkedTotals', async () => {
    const stamp = +new Date(2026, 11, 13, 12);
    await db.accounts.put({ id: 1, name: '1-中信信用卡', group: 'credit', balance: 0, hidden: false, countInNetWorth: true, sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.categories.put({ id: 2, name: '买菜原料', kind: 'expense', icon: 'cart', sortOrder: 2, createdAt: 1, updatedAt: 1 });
    await db.categories.put({ id: 3, name: '利息', kind: 'income', icon: 'coin', sortOrder: 3, createdAt: 1, updatedAt: 1 });
    await db.entries.bulkAdd([
      {
        id: 101,
        createdAt: 1010,
        updatedAt: 1010,
        deletedAt: 0,
        occurredAt: +new Date(2026, 9, 11, 12),
        amount: 5299,
        type: 'expense',
        reimburseStatus: 'none',
        accountId: 1,
        categoryId: 2,
        note: '小象超市买螃蟹；收付款人：自己',
      },
      {
        id: 102,
        createdAt: 1020,
        updatedAt: 1020,
        deletedAt: 0,
        occurredAt: +new Date(2026, 11, 13, 12),
        amount: 5200,
        type: 'expense',
        reimburseStatus: 'none',
        accountId: 1,
        categoryId: 1,
        note: '午餐',
      },
      {
        id: 103,
        createdAt: 1030,
        updatedAt: 1030,
        deletedAt: 0,
        occurredAt: +new Date(2026, 9, 18, 12),
        amount: 7700,
        type: 'income',
        reimburseStatus: 'none',
        accountId: 1,
        categoryId: 3,
        note: '利息',
      },
    ]);
    await db.settings.put({
      key: 'life.wishes',
      updatedAt: stamp,
      value: [
        {
          id: '00000000-0000-4000-8000-000000000101',
          title: '雪中悍刀行',
          category: '追剧',
          who: '',
          note: '',
          createdAt: stamp,
          updatedAt: stamp,
          planned: true,
          archived: false,
          bills: [
            { id: 101, createdAt: 1010 },
            { id: 102, createdAt: 1020 },
            { id: 103, createdAt: 1030 },
          ],
          visits: [],
        },
      ],
    });

    const ctx = createToolsContext({ today: '2026-12-18', question: '我的心愿清单有哪些关联？', destination });
    const tools = new Map(createLiteTools(ctx).map((t) => [t.schema.function.name, t]));
    const lifeTool = tools.get('query_life')!;

    expect(
      lifeTool.sources?.({ from: 'all', to: '2026-12-18', terms: [], mode: 'browse', sources: ['wish'] }),
    ).toEqual(['wish']);
    const browse = pickPayload<{ items: Array<Record<string, unknown>>; linkedBillsNote?: string }>(
      await lifeTool.run(
        { from: 'all', to: '2026-12-18', terms: [], mode: 'browse', sources: ['wish'] },
        new AbortController().signal,
      ),
    );
    expect(browse.items).toHaveLength(1);
    expect(browse.items[0]).toMatchObject({ title: '雪中悍刀行', linkedBillCount: 3 });
    expect(browse.linkedBillsNote).toContain('linkedBillCount');
    expect(JSON.stringify(browse)).not.toContain('小象超市');
    expect(JSON.stringify(browse)).not.toContain('5299');

    expect(
      lifeTool.sources?.({ from: 'all', to: '2026-12-18', terms: [], mode: 'linked', sources: ['wish'] }),
    ).toEqual(['wish', 'ledger']);
    const linkedPkg = (await lifeTool.run(
      { from: 'all', to: '2026-12-18', terms: ['雪中悍刀行'], mode: 'linked', sources: ['wish', 'ledger'] },
      new AbortController().signal,
    )) as LiteReviewPackage;
    const linkedSummary = pickPayload<{ items: Array<Record<string, unknown>>; linkedTotals?: { expenseFen: number; incomeFen: number } }>(
      linkedPkg,
      'summary',
    );
    expect(linkedSummary.linkedTotals).toEqual({ expenseFen: 10499, incomeFen: 7700 });
    expect(JSON.stringify(linkedSummary)).not.toContain('小象超市买螃蟹');

    const linkedDetail = pickPayload<{ items: Array<Record<string, unknown>>; linkedTotals?: { expenseFen: number; incomeFen: number } }>(
      linkedPkg,
      'detail',
    );
    const bills = linkedDetail.items.filter((i) => i.source === 'ledger');
    expect(bills).toHaveLength(3);
    expect(bills.find((b) => b.amountFen === 5299)).toMatchObject({ note: '小象超市买螃蟹', relation: 'linked' });
    expect(JSON.stringify(linkedDetail)).not.toContain('收付款人');
    expect(JSON.stringify(linkedDetail)).not.toContain('中信信用卡');
    expect(linkedDetail.linkedTotals).toEqual({ expenseFen: 10499, incomeFen: 7700 });
  });

  it('draft_action 复用 parseActionProposal 生成草稿不写库，非法输入抛 LiteToolError', async () => {
    let drafted: unknown;
    const ctx = createToolsContext({
      today: '2026-11-30',
      question: '保存安排',
      destination,
      onProposal: (p) => {
        drafted = p;
      },
    });
    const tools = new Map(createLiteTools(ctx).map((t) => [t.schema.function.name, t]));
    const draftTool = tools.get('draft_action')!;
    expect(draftTool.sources?.({})).toEqual([]);

    const ok = await draftTool.run(
      { kind: 'plan', title: '周末陶瓷展', date: '2026-12-05', note: '下午两场可选' },
      new AbortController().signal,
    );
    expect(ok).toMatchObject({
      drafted: true,
      proposal: { kind: 'plan', title: '周末陶瓷展', date: '2026-12-05' },
    });
    expect(drafted).toEqual({ kind: 'plan', title: '周末陶瓷展', date: '2026-12-05', note: '下午两场可选', query: '' });
    expect(await db.settings.get('life.wishes')).toBeUndefined();
    expect(await db.settings.get('life.assistantPlans')).toBeUndefined();

    await expect(
      draftTool.run({ kind: 'plan', title: '', date: '2026-99-99' }, new AbortController().signal),
    ).rejects.toBeInstanceOf(LiteToolError);
  });

  it('query_plans 只读返回分组排序后的安排、默认不含备注、切换明细含备注，且不泄露内部 id', async () => {
    const t = +new Date(2026, 11, 18, 10);
    await db.settings.put({
      key: 'life.assistantPlans',
      updatedAt: t,
      value: [
        { id: '00000000-0000-4000-8000-000000000011', sessionKey: 'chat:new', title: '阅读计划', date: '2026-12-28', note: '晚间读两章', updatedAt: t + 10 },
        { id: '00000000-0000-4000-8000-000000000012', sessionKey: 'life:plans', title: '周日采买', date: '2026-12-20', note: '牛奶蔬菜', updatedAt: t + 2 },
        { id: '00000000-0000-4000-8000-000000000013', sessionKey: 'life:plans', title: '整理书桌', date: '2026-12-18', note: '清理票据', updatedAt: t + 5 },
        { id: '00000000-0000-4000-8000-000000000014', sessionKey: 'life:plans', title: '想学水彩', date: '', note: '挑颜料', updatedAt: t + 4 },
        { id: '00000000-0000-4000-8000-000000000015', sessionKey: 'chat:old', title: '寄明信片', date: '2026-12-10', note: '给外婆', updatedAt: t + 1 },
      ],
    });

    const ctx = createToolsContext({ today: '2026-12-18', question: '我有哪些安排？', destination });
    const tools = new Map(createLiteTools(ctx).map((tool) => [tool.schema.function.name, tool]));
    const plansTool = tools.get('query_plans')!;
    expect(plansTool.sources?.({})).toEqual(['plans']);

    const allPkg = (await plansTool.run({}, new AbortController().signal)) as LiteReviewPackage;
    const all = pickPayload<{
      total: number;
      counts: Record<string, number>;
      items: Array<{ bucket: string; title: string; source: string; note?: string }>;
    }>(allPkg, 'summary');
    expect(all.total).toBe(5);
    expect(all.counts).toEqual({ all: 5, today: 1, upcoming: 2, undated: 1, overdue: 1 });
    expect(all.items.map((i) => i.title)).toEqual(['整理书桌', '周日采买', '阅读计划', '想学水彩', '寄明信片']);
    expect(all.items.find((i) => i.title === '阅读计划')?.source).toBe('来自聊天');
    expect(all.items.find((i) => i.title === '周日采买')?.source).toBe('手动创建');
    expect(all.items.every((i) => i.note === undefined)).toBe(true);
    expect(JSON.stringify(all)).not.toContain('晚间读两章');
    expect(JSON.stringify(all)).not.toContain('00000000-0000-4000-8000');
    expect(JSON.stringify(all)).not.toContain('chat:new');
    expect(JSON.stringify(all)).not.toContain('life:plans');

    const allDetail = pickPayload<{ items: Array<{ title: string; note?: string }> }>(allPkg, 'detail');
    expect(allDetail.items.find((i) => i.title === '阅读计划')?.note).toBe('晚间读两章');

    const ranged = pickPayload<{ total: number; items: Array<{ title: string }> }>(
      await plansTool.run(
        { filter: 'upcoming', from: '2026-12-21', to: '2026-12-31', terms: ['阅读'] },
        new AbortController().signal,
      ),
    );
    expect(ranged.total).toBe(1);
    expect(ranged.items[0].title).toBe('阅读计划');

    await expect(
      plansTool.run({ from: '2026-02-30' }, new AbortController().signal),
    ).rejects.toBeInstanceOf(LiteToolError);
    await expect(
      plansTool.run({ from: '2026-12-30', to: '2026-12-20' }, new AbortController().signal),
    ).rejects.toBeInstanceOf(LiteToolError);
  });

  it('allowedSources 严格限定可暴露工具与 query_life 来源枚举，越权来源抛 LiteToolError', async () => {
    const ctx = createToolsContext({
      today: '2026-12-18',
      question: '只看账单和心愿',
      destination,
      allowedSources: ['wish', 'ledger'],
    });
    const tools = createLiteTools(ctx);
    const names = tools.map((t) => t.schema.function.name);
    expect(names).toEqual(['query_ledger', 'query_life', 'ledger_trial', 'draft_action']);

    const queryLife = tools.find((t) => t.schema.function.name === 'query_life')!;
    const sourceProp = (queryLife.schema.function.parameters as {
      properties: { sources: { items: { enum: string[] } } };
    }).properties.sources;
    expect(sourceProp.items.enum).toEqual(['wish', 'ledger']);

    await expect(
      queryLife.run(
        { from: '2026-12-01', to: '2026-12-18', terms: ['旅行'], sources: ['diary'] },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(LiteToolError);
  });
});
