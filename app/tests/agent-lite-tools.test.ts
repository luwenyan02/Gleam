import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { setSetting } from '../src/core/repo/settingsRepo';
import { assertMcpArgs } from '../src/core/mcpSchema';
import { LiteToolError } from '../src/core/agentLite/loop';
import { createLiteTools, createToolsContext } from '../src/core/agentLite/tools';

const destination = { baseUrl: 'https://example.invalid/v1', model: 'test-model' };

describe('agent-lite query_records, query_habits, query_life & draft_action', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await setSetting('life.aiEnabled', true);
    await setSetting('life.autoRecall', true);
    await setSetting('ai.baseUrl', destination.baseUrl);
    await setSetting('ai.model', destination.model);
    await db.categories.add({ id: 1, name: '手作课程', type: 'expense', icon: 'book', createdAt: 1, updatedAt: 1 });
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
    await db.habits.add({ id: 10, name: '陶艺练习', icon: 'pot', color: '#888', createdAt: 1, updatedAt: 1 });
    await db.habitChecks.bulkAdd([
      { id: 1, habitId: 10, day: '2026-11-05', checkAt: +new Date(2026, 10, 5, 18) },
      { id: 2, habitId: 10, day: '2026-11-12', checkAt: +new Date(2026, 10, 12, 18) },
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
    await setSetting('life.personalMemories', [{ id: 'm1', text: '周末喜欢安静做手工', updatedAt: 1 }]);
  });

  it('query_records 按本地日去重统计跨来源活动并扣除关联退款', async () => {
    const ctx = createToolsContext({ today: '2026-11-30', question: '上个月上了几次陶艺课', destination });
    const tools = new Map(createLiteTools(ctx).map((t) => [t.schema.function.name, t]));
    const recordsTool = tools.get('query_records')!;
    expect(recordsTool.sources?.({})).toEqual(['ledger', 'diary', 'habits']);

    const res = (await recordsTool.run(
      { from: '2026-11-01', to: '2026-11-30', terms: ['陶艺'] },
      new AbortController().signal,
    )) as {
      expenseFen: number;
      recordDays: { ledger: number; habit: number; diary: number };
      distinctActivityDays: number;
    };

    expect(res.expenseFen).toBe(24000);
    expect(res.recordDays).toEqual({ ledger: 1, habit: 2, diary: 1 });
    expect(res.distinctActivityDays).toBe(2); // 11-05, 11-12
  });

  it('query_habits 返回打卡天数与去重日期列表', async () => {
    const ctx = createToolsContext({ today: '2026-11-30', question: '打卡', destination });
    const tools = new Map(createLiteTools(ctx).map((t) => [t.schema.function.name, t]));
    const habitsTool = tools.get('query_habits')!;
    expect(habitsTool.sources?.({})).toEqual(['habits']);

    const res = (await habitsTool.run(
      { from: '2026-11-01', to: '2026-11-30', terms: [] },
      new AbortController().signal,
    )) as { items: Array<{ name: string; days: number; dates: string[] }> };
    expect(res.items[0]).toMatchObject({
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

    const res = (await lifeTool.run(
      { from: '2026-11-01', to: '2026-11-30', terms: ['陶艺'], sources: ['diary', 'memory'] },
      new AbortController().signal,
    )) as { memoryOff?: boolean; items: Array<{ excerpt: string }> };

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

  it('query_life browse 标注心愿 linkedBillCount 且不读账本；mode="linked" 带出脱敏备注与 linkedTotals', async () => {
    const stamp = +new Date(2026, 11, 13, 12);
    await db.accounts.put({ id: 1, name: '1-中信信用卡', group: 'credit', balance: 0, hidden: false, sortOrder: 1, createdAt: 1, updatedAt: 1 });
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
    await setSetting('life.wishes', [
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
    ]);

    const ctx = createToolsContext({ today: '2026-12-18', question: '我的心愿清单有哪些关联？', destination });
    const tools = new Map(createLiteTools(ctx).map((t) => [t.schema.function.name, t]));
    const lifeTool = tools.get('query_life')!;

    expect(
      lifeTool.sources?.({ from: 'all', to: '2026-12-18', terms: [], mode: 'browse', sources: ['wish'] }),
    ).toEqual(['wish']);
    const browse = (await lifeTool.run(
      { from: 'all', to: '2026-12-18', terms: [], mode: 'browse', sources: ['wish'] },
      new AbortController().signal,
    )) as { items: Array<Record<string, unknown>>; linkedBillsNote?: string };
    expect(browse.items).toHaveLength(1);
    expect(browse.items[0]).toMatchObject({ title: '雪中悍刀行', linkedBillCount: 3 });
    expect(browse.linkedBillsNote).toContain('linkedBillCount');
    expect(JSON.stringify(browse)).not.toContain('小象超市');
    expect(JSON.stringify(browse)).not.toContain('5299');

    expect(
      lifeTool.sources?.({ from: 'all', to: '2026-12-18', terms: [], mode: 'linked', sources: ['wish'] }),
    ).toEqual(['wish', 'ledger']);
    const linked = (await lifeTool.run(
      { from: 'all', to: '2026-12-18', terms: ['雪中悍刀行'], mode: 'linked', sources: ['wish', 'ledger'] },
      new AbortController().signal,
    )) as {
      items: Array<Record<string, unknown>>;
      linkedTotals?: { expenseFen: number; incomeFen: number };
    };
    const bills = linked.items.filter((i) => i.source === 'ledger');
    expect(bills).toHaveLength(3);
    expect(bills.find((b) => b.amountFen === 5299)).toMatchObject({ note: '小象超市买螃蟹', relation: 'linked' });
    expect(JSON.stringify(linked)).not.toContain('收付款人');
    expect(JSON.stringify(linked)).not.toContain('中信信用卡');
    expect(linked.linkedTotals).toEqual({ expenseFen: 10499, incomeFen: 7700 });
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
});
