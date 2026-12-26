import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { addAccount, reconcileAccount } from '../src/core/repo/accountRepo';
import { addCategory, moveCategory } from '../src/core/repo/categoryRepo';
import { addEntry, purgeEntry, softDeleteEntry } from '../src/core/repo/entryRepo';
import { budgetUsage, monthSummary, weekRange } from '../src/core/repo/statsRepo';
import { addRule, ruleSummary } from '../src/core/repo/recurringRepo';
import { listCategoryBudgets, setCategoryBudget } from '../src/core/repo/budgetRepo';
import { addCreditStatement, createAndLinkCreditPayment } from '../src/core/repo/creditRepo';

let cashId: number;
let bankId: number;
let cardId: number;
let catFood: number;
let catLunch: number;
let catShop: number;
let catSalary: number;

beforeEach(async () => {
  await db.delete();
  await db.open();
  cashId = await addAccount({ name: '现金', group: 'cash', balance: 100_000 });
  bankId = await addAccount({ name: '储蓄卡', group: 'debit', balance: 50_000 });
  cardId = await addAccount({ name: '信用卡', group: 'credit', balance: -20_000 });
  catFood = await addCategory({ name: '餐饮', kind: 'expense', icon: 'food' });
  catLunch = await addCategory({ name: '午餐', kind: 'expense', icon: 'food', parentId: catFood });
  catShop = await addCategory({ name: '购物', kind: 'expense', icon: 'shop' });
  catSalary = await addCategory({ name: '工资', kind: 'income', icon: 'salary' });
});

describe('v2.1 统计口径、预算/账单事务与仓库边界修复', () => {
  it('budgetUsage.totalUsed 计入无分类支出（含余额对账调减），与 monthSummary.expense 一致', async () => {
    const now = new Date();
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    await addEntry({ type: 'expense', amount: 3000, occurredAt: now.getTime(), accountId: cashId, categoryId: catLunch });
    // 对账调减 2000 分，生成无 categoryId 的支出调整记录
    await reconcileAccount(cashId, 95_000);

    const [usage, summary] = await Promise.all([budgetUsage(month), monthSummary(month)]);
    expect(summary.expense).toBe(5000);
    expect(usage.totalUsed).toBe(5000);
    expect(usage.byCategory.get(catFood)).toBe(3000);
  });

  it('ruleSummary 不将周期转账与已过期规则计入每月固定收支', async () => {
    const nowTs = Date.now();
    const pastEnd = nowTs - 10 * 86400000;
    // 有效月支出 1000
    await addRule({
      name: '话费', type: 'expense', amount: 1000, amountConfirm: false, freq: 'monthly', days: [5],
      accountId: cashId, categoryId: catFood, enabled: true, nextRunAt: nowTs + 86400000,
    });
    // 周期转账 5000（落库 type=expense 但有 transferToAccountId）
    await addRule({
      name: '自动还卡', type: 'expense', amount: 5000, amountConfirm: false, freq: 'monthly', days: [10],
      accountId: bankId, categoryId: catFood, transferToAccountId: cardId, enabled: true, nextRunAt: nowTs + 86400000,
    });
    // 已过期月支出 8000
    await addRule({
      name: '旧会员', type: 'expense', amount: 8000, amountConfirm: false, freq: 'monthly', days: [15],
      accountId: cashId, categoryId: catFood, enabled: true, nextRunAt: pastEnd, endDate: pastEnd,
    });

    const summary = await ruleSummary();
    expect(summary.monthlyTotal).toBe(1000);
    expect(summary.monthlyIncomeTotal).toBe(0);
  });

  it('weekRange 按本地自然日计算周一零点到下周一零点（不因夏令时偏移 1 小时）', () => {
    // 覆盖 2026 年全年每周：无论是否跨夏令时，起止时刻本地时分秒必须均为 00:00:00.000 且相差 7 个自然日
    for (let day = 1; day <= 365; day += 7) {
      const ts = new Date(2026, 0, day, 12, 30, 0, 0).getTime();
      const { from, to } = weekRange(ts);
      const s = new Date(from);
      const e = new Date(to);
      expect(s.getDay()).toBe(1);
      expect(s.getHours()).toBe(0);
      expect(s.getMinutes()).toBe(0);
      expect(e.getDay()).toBe(1);
      expect(e.getHours()).toBe(0);
      expect(e.getMinutes()).toBe(0);
      expect(new Date(s.getFullYear(), s.getMonth(), s.getDate() + 7).getTime()).toBe(to);
    }
  });

  it('并发 setCategoryBudget 在单事务内去重且校验非负整数分', async () => {
    await expect(setCategoryBudget('2026-09', catFood, -100)).rejects.toThrow();
    await expect(setCategoryBudget('2026-09', catFood, 12.5)).rejects.toThrow();

    await Promise.all([
      setCategoryBudget('2026-09', catFood, 30_000),
      setCategoryBudget('2026-09', catFood, 40_000),
      setCategoryBudget('2026-09', catFood, 50_000),
    ]);
    const list = await listCategoryBudgets('2026-09');
    expect(list.filter((b) => b.categoryId === catFood)).toHaveLength(1);
  });

  it('并发 addCreditStatement 在单事务内防止写入重叠区间账单', async () => {
    const start = Date.parse('2026-09-01T00:00:00Z');
    const end = Date.parse('2026-09-30T23:59:59Z');
    const due = Date.parse('2026-10-15T12:00:00Z');
    const results = await Promise.allSettled([
      addCreditStatement({ accountId: cardId, periodStart: start, periodEnd: end, dueAt: due, amountDue: 10_000, reminderEnabled: true }),
      addCreditStatement({ accountId: cardId, periodStart: start, periodEnd: end, dueAt: due, amountDue: 10_000, reminderEnabled: true }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await db.creditStatements.where('accountId').equals(cardId).count()).toBe(1);
  });

  it('moveCategory 拒绝自引用、跨收入类型和产生三级分类树', async () => {
    await expect(moveCategory(catFood, catFood)).rejects.toThrow();
    await expect(moveCategory(catSalary, catFood)).rejects.toThrow();
    // catFood 已有子分类 catLunch，不能再挂到 catShop 下形成三级树
    await expect(moveCategory(catFood, catShop)).rejects.toThrow();
  });

  it('purgeEntry 同步清理孤儿 creditPayments 关联记录', async () => {
    const start = Date.parse('2026-08-01T00:00:00Z');
    const end = Date.parse('2026-08-31T23:59:59Z');
    const due = Date.parse('2026-09-15T12:00:00Z');
    const stmtId = await addCreditStatement({
      accountId: cardId, periodStart: start, periodEnd: end, dueAt: due, amountDue: 10_000, reminderEnabled: true,
    });
    const { entryId } = await createAndLinkCreditPayment({
      statementId: stmtId, fromAccountId: bankId, amount: 5_000, occurredAt: due,
    });
    expect(await db.creditPayments.where('entryId').equals(entryId).count()).toBe(1);
    await softDeleteEntry(entryId);
    await purgeEntry(entryId);
    expect(await db.creditPayments.where('entryId').equals(entryId).count()).toBe(0);
  });
});
