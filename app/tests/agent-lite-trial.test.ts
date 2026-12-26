import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { setSetting } from '../src/core/repo/settingsRepo';
import type { Entry } from '../src/core/types';
import { createLiteTools, createToolsContext } from '../src/core/agentLite/tools';
import { LiteToolError, type LiteReviewPackage } from '../src/core/agentLite/loop';

const destination = { baseUrl: 'https://example.invalid/v1', model: 'test-model' };
const at = (day: number) => +new Date(2026, 10, day, 12, 0, 0);

function entry(id: number, day: number, amount: number, note: string, extra: Partial<Entry> = {}): Entry {
  return {
    id,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: 0,
    occurredAt: at(day),
    amount,
    type: 'expense',
    reimburseStatus: 'none',
    accountId: 1,
    categoryId: 1,
    merchantId: 1,
    note,
    ...extra,
  };
}

function approvePkg<T>(raw: unknown, id: 'summary' | 'audit' | 'detail' = 'summary'): T {
  const pkg = raw as LiteReviewPackage;
  const opt = pkg.options.find((o) => o.id === id) ?? pkg.options[0];
  pkg.onApproved?.(opt);
  return opt.payload as T;
}

function approveTrial(raw: unknown): Record<string, unknown> {
  expect(raw).toMatchObject({ __liteReview: true, toolName: 'ledger_trial', options: [{ id: 'detail' }] });
  return approvePkg(raw, 'detail');
}

describe('agent-lite query_ledger & ledger_trial', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await setSetting('life.aiEnabled', true);
    await setSetting('ai.baseUrl', destination.baseUrl);
    await setSetting('ai.model', destination.model);
    await db.accounts.add({ id: 1, name: '日常卡', group: 'debit', balance: 500000, countInNetWorth: true, hidden: false, sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.categories.add({ id: 1, name: '居家日用', kind: 'expense', icon: 'home', sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.merchants.add({ id: 1, name: '优品超市', useCount: 1, createdAt: 1, updatedAt: 1 });
    await db.entries.bulkAdd([
      entry(1251, 2, 11025, '客厅收纳箱'),
      entry(1252, 4, 6280, '台灯与插排'),
      entry(1253, 5, 1520, '插排退货退款', { refundFlag: true, refundOfEntryId: 1252 }),
      entry(1255, 6, 2640, '厨房保鲜盒'),
      entry(1257, 8, 2380, '浴室防滑垫'),
      entry(1262, 10, 3150, '阳台晾衣架'),
    ]);
  });

  function setupTools() {
    const ctx = createToolsContext({
      today: '2026-11-30',
      question: '核对十一月居家消费',
      destination,
    });
    const tools = createLiteTools(ctx);
    const byName = new Map(tools.map((t) => [t.schema.function.name, t]));
    return { ctx, byName };
  }

  it('query_ledger 默认汇总选项不含 rows，显式选逐笔后返回带行号、备注与关联退款的行列表', async () => {
    const { byName } = setupTools();
    const signal = new AbortController().signal;
    const ledger = byName.get('query_ledger')!;
    const pkg = (await ledger.run(
      { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], order: 'oldest' }] },
      signal,
    )) as LiteReviewPackage;

    const summaryOut = pkg.options[0].payload as {
      ref: string;
      groups: Array<{ group: number; summary: Record<string, unknown>; rows?: unknown[] }>;
    };
    expect(pkg.options[0].id).toBe('summary');
    expect(summaryOut.ref).toBe('L1');
    expect(summaryOut.groups[0].rows).toBeUndefined();
    expect(summaryOut.groups[0].summary.expenseFen).toBe(23955);
    expect(summaryOut.groups[0].summary.grossExpenseFen).toBe(25475);
    expect(summaryOut.groups[0].summary.averageFen).toBeUndefined();
    expect(summaryOut.groups[0].summary.largestFen).toBeUndefined();
    expect(summaryOut.groups[0].summary.smallestFen).toBeUndefined();

    const detailOut = approvePkg<{
      ref: string;
      groups: Array<{
        group: number;
        summary: Record<string, unknown>;
        rows: Array<Record<string, unknown>>;
      }>;
    }>(pkg, 'detail');
    const g1 = detailOut.groups[0];
    expect(g1.rows).toHaveLength(6);
    expect(g1.rows[1]).toMatchObject({ n: 2, amountFen: 6280, netFen: 4760, note: '台灯与插排' });
    expect(g1.rows[2]).toMatchObject({ n: 3, amountFen: -1520, linkedRefundOf: 2, note: '插排退货退款' });
  });

  it('ledger_trial 在获准逐笔后支持 inspect/exclude/restore/reset、连续累积、幂等以及不改动原账表', async () => {
    const { byName } = setupTools();
    const signal = new AbortController().signal;
    const pkg = await byName.get('query_ledger')!.run(
      { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], order: 'oldest' }] },
      signal,
    );
    approvePkg(pkg, 'detail');
    const trial = byName.get('ledger_trial')!;

    const inspectRes = approveTrial(await trial.run({ ref: 'L1', op: 'inspect' }, signal));
    expect(inspectRes).toMatchObject({
      ref: 'L1',
      group: 1,
      op: 'inspect',
      changed: false,
      totalFen: 23955,
      originalTotalFen: 23955,
      excluded: [],
      linkedRefundsExcluded: [],
    });

    const exclFirst = approveTrial(await trial.run({ ref: 'L1', op: 'exclude', rows: [2] }, signal));
    expect(exclFirst).toMatchObject({ changed: true, totalFen: 19195, originalTotalFen: 23955 });

    const exclSecond = approveTrial(await trial.run({ ref: 'L1', op: 'exclude', rows: [4] }, signal));
    expect(exclSecond).toMatchObject({
      changed: true,
      totalFen: 16555,
      originalTotalFen: 23955,
    });
    expect((exclSecond.excluded as Array<{ n: number }>).map((r) => r.n)).toEqual([2, 4]);
    expect(exclSecond.linkedRefundsExcluded).toEqual([
      expect.objectContaining({ n: 3, amountFen: -1520, linkedToN: 2 }),
    ]);

    // 重复排除同一行，changed 为 false
    const dupExcl = approveTrial(await trial.run({ ref: 'L1', op: 'exclude', rows: [2] }, signal));
    expect(dupExcl).toMatchObject({ changed: false, totalFen: 16555 });

    // 恢复行 2（连带恢复行 3），仍排除行 4 -> 23955 - 2640 = 21315
    const restored = approveTrial(await trial.run({ ref: 'L1', op: 'restore', rows: [2] }, signal));
    expect(restored).toMatchObject({ changed: true, totalFen: 21315 });

    const reset = approveTrial(await trial.run({ ref: 'L1', op: 'reset' }, signal));
    expect(reset).toMatchObject({ changed: true, totalFen: 23955, excluded: [], linkedRefundsExcluded: [] });

    const resetAgain = approveTrial(await trial.run({ ref: 'L1', op: 'reset' }, signal));
    expect(resetAgain).toMatchObject({ changed: false, totalFen: 23955 });

    // 验证 Dexie 原表未改
    const dbRows = await db.entries.toArray();
    expect(dbRows).toHaveLength(6);
    expect(dbRows.every((r) => r.deletedAt === 0)).toBe(true);
    expect(dbRows.find((r) => r.id === 1252)?.amount).toBe(6280);
  });

  it('同额异物不串台；多组查询未传 group 报错；中途改账报失效', async () => {
    await db.entries.add(entry(1299, 12, 6280, '另一笔同额日用品'));
    const { byName } = setupTools();
    const signal = new AbortController().signal;
    const pkg = await byName.get('query_ledger')!.run(
      {
        queries: [
          { from: '2026-11-01', to: '2026-11-10', types: ['expense'], where: [], order: 'oldest' },
          { from: '2026-11-11', to: '2026-11-30', types: ['expense'], where: [], order: 'oldest' },
        ],
      },
      signal,
    );
    approvePkg(pkg, 'detail');
    const trial = byName.get('ledger_trial')!;

    await expect(trial.run({ ref: 'L1', op: 'exclude', rows: [1] }, signal)).rejects.toBeInstanceOf(LiteToolError);

    const g1Excl = approveTrial(await trial.run({ ref: 'L1', group: 1, op: 'exclude', rows: [2] }, signal));
    expect(g1Excl).toMatchObject({ group: 1, changed: true, totalFen: 19195 });
    const g2Inspect = approveTrial(await trial.run({ ref: 'L1', group: 2, op: 'inspect' }, signal));
    expect(g2Inspect).toMatchObject({ group: 2, changed: false, totalFen: 6280 });

    // 中途修改数据库账单，再次试算应报错且不返回旧金额
    await db.entries.update(1299, { amount: 7000, updatedAt: 99 });
    await expect(trial.run({ ref: 'L1', group: 2, op: 'inspect' }, signal)).rejects.toBeInstanceOf(LiteToolError);
  });

  it('groupBy category/month 及 >50 笔省略 rows 时均准确补充各分组毛额与已冲抵报销', async () => {
    await db.categories.bulkAdd([
      { id: 2, name: '差旅', kind: 'expense', icon: 'trip', sortOrder: 2, createdAt: 1, updatedAt: 1 },
      { id: 3, name: '餐饮', kind: 'expense', icon: 'food', sortOrder: 3, createdAt: 1, updatedAt: 1 },
    ]);
    await db.entries.bulkAdd([
      entry(1301, 10, 48000, '高铁差旅', {
        categoryId: 2,
        reimburseStatus: 'done',
        reimbursedAmount: 30000,
        reimbursedAt: at(15),
        reimburseAccountId: 1,
      }),
      entry(1302, 12, 3500, '工作餐', { categoryId: 3 }),
    ]);

    const { byName } = setupTools();
    const signal = new AbortController().signal;
    const ledger = byName.get('query_ledger')!;

    const byCat = approvePkg<{ groups: Array<{ summary: { groups?: Array<Record<string, unknown>>; expenseNote?: string } }> }>(
      await ledger.run(
        { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], groupBy: 'category' }] },
        signal,
      ),
      'summary',
    );

    const catGroups = byCat.groups[0].summary.groups ?? [];
    expect(catGroups.find((g) => g.expenseFen === 23955)).toMatchObject({
      expenseFen: 23955,
      grossExpenseFen: 25475,
    });
    expect(catGroups.find((g) => g.expenseFen === 18000)).toMatchObject({
      expenseFen: 18000,
      grossExpenseFen: 48000,
      reimbursedOffsetFen: 30000,
    });
    const foodGroup = catGroups.find((g) => g.expenseFen === 3500);
    expect(foodGroup).toBeDefined();
    expect(foodGroup?.grossExpenseFen).toBeUndefined();

    const byMonth = approvePkg<{ groups: Array<{ summary: { groups?: Array<Record<string, unknown>> } }> }>(
      await ledger.run(
        { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], groupBy: 'month' }] },
        signal,
      ),
      'summary',
    );
    expect(byMonth.groups[0].summary.groups?.[0]).toMatchObject({
      key: '2026-11',
      expenseFen: 45455,
      grossExpenseFen: 76975,
      reimbursedOffsetFen: 30000,
    });

    // 构造 >50 笔流水（超限省略 detail 选项，仅提供 summary 选项），校验 groupBy 分组毛额依然准确返回
    const bulkExtras = Array.from({ length: 50 }, (_, i) =>
      entry(2000 + i, 20, 100, `额外餐饮-${i}`, { categoryId: 3 }),
    );
    await db.entries.bulkAdd(bulkExtras);
    const largePkg = (await ledger.run(
      { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], groupBy: 'category' }] },
      signal,
    )) as LiteReviewPackage;
    expect(largePkg.options.some((o) => o.id === 'detail')).toBe(false);
    const largeRes = approvePkg<{ groups: Array<{ omitted?: string; rows?: unknown[]; summary: { groups?: Array<Record<string, unknown>> } }> }>(
      largePkg,
      'summary',
    );
    expect(largeRes.groups[0].rows).toBeUndefined();
    const largeCatGroups = largeRes.groups[0].summary.groups ?? [];
    expect(largeCatGroups.find((g) => g.expenseFen === 23955)).toMatchObject({ grossExpenseFen: 25475 });
    expect(largeCatGroups.find((g) => g.expenseFen === 18000)).toMatchObject({
      grossExpenseFen: 48000,
      reimbursedOffsetFen: 30000,
    });
  });
});
