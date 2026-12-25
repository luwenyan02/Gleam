import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { addAccount, deleteAccount, reconcileAccount } from '../src/core/repo/accountRepo';
import { addCategory, deleteCategory } from '../src/core/repo/categoryRepo';
import { addEntry, createRefund, importEntriesBatch, refundableAmount, settleReimbursement, updateEntry } from '../src/core/repo/entryRepo';
import { applyBatchEntries, previewBatchEntries } from '../src/core/repo/batchEntryRepo';
import { addRule } from '../src/core/repo/recurringRepo';
import { addTemplate } from '../src/core/repo/templateRepo';
import { setCategoryBudget } from '../src/core/repo/budgetRepo';
import { setSetting } from '../src/core/repo/settingsRepo';
import { addCreditStatement, createAndLinkCreditPayment, getCreditStatementSummary, linkExistingCreditPayment } from '../src/core/repo/creditRepo';

let cashId: number;
let bankId: number;
let cardA: number;
let cardB: number;
let catFood: number;
let catShop: number;
let catSalary: number;

beforeEach(async () => {
  await db.delete();
  await db.open();
  cashId = await addAccount({ name: '现金', group: 'cash', balance: 10000 });
  bankId = await addAccount({ name: '储蓄卡', group: 'debit', balance: 0 });
  cardA = await addAccount({ name: '信用卡A', group: 'credit', balance: -5000 });
  cardB = await addAccount({ name: '信用卡B', group: 'credit', balance: -3000 });
  catFood = await addCategory({ name: '餐饮', kind: 'expense', icon: 'food' });
  catShop = await addCategory({ name: '购物', kind: 'expense', icon: 'shop' });
  catSalary = await addCategory({ name: '工资', kind: 'income', icon: 'salary' });
});

describe('账务数据一致性热修', () => {
  it('deleteAccount 拦截周期转账目标账户与待确认周期账引用', async () => {
    await addRule({
      name: '每月自动转存',
      type: 'expense',
      amount: 1000,
      amountConfirm: false,
      freq: 'monthly',
      days: [1],
      interval: 1,
      accountId: cashId,
      transferToAccountId: bankId,
      categoryId: catFood,
      enabled: true,
    });
    await expect(deleteAccount(bankId)).rejects.toThrow('周期账');

    const extra = await addAccount({ name: '临时账户', group: 'debit', balance: 0 });
    await setSetting('recurring.pendingConfirms', [{
      ruleId: 99,
      name: '待确认转账',
      amount: 500,
      dueAt: Date.now(),
      accountId: cashId,
      transferToAccountId: extra,
      categoryId: catFood,
    }]);
    await expect(deleteAccount(extra)).rejects.toThrow('待确认');
  });

  it('并发 reconcileAccount 在单事务内串行化，不双倍生成对账调整', async () => {
    const [r1, r2] = await Promise.all([
      reconcileAccount(cashId, 15000),
      reconcileAccount(cashId, 15000),
    ]);
    expect([r1, r2].filter((id) => id != null)).toHaveLength(1);
    expect((await db.accounts.get(cashId))?.balance).toBe(15000);
  });

  it('批量改分类和改账户自动跳过只读挖财冲回记录，既不静默篡改也不回滚有效账单', async () => {
    const normalId = await addEntry({ type: 'expense', amount: 3000, occurredAt: 1788796800000, accountId: cashId, categoryId: catFood });
    const { entryIds: [adjId] } = await importEntriesBatch([{
      input: {
        type: 'expense',
        amount: -1000,
        occurredAt: 1788796801000,
        accountId: cashId,
        categoryId: catFood,
        sourceAdjustment: { source: 'wacai', rowNo: 2 },
      },
      tagIds: [],
    }], { source: 'wacai', fileName: 'demo.xlsx', counts: { expense: 1 } });

    const catPreview = await previewBatchEntries([normalId, adjId], { kind: 'category', categoryId: catShop });
    expect(catPreview.processableIds).toEqual([normalId]);
    expect(catPreview.skipped).toHaveLength(1);

    await applyBatchEntries([normalId, adjId], { kind: 'category', categoryId: catShop });
    expect((await db.entries.get(normalId))?.categoryId).toBe(catShop);
    expect((await db.entries.get(adjId))?.categoryId).toBe(catFood);

    await applyBatchEntries([normalId, adjId], { kind: 'account', accountId: bankId });
    expect((await db.entries.get(normalId))?.accountId).toBe(bankId);
    expect((await db.entries.get(adjId))?.accountId).toBe(cashId);
  });

  it('同一支出不可同时超额报销与退款：退款 + 报销到账 <= 原支出金额', async () => {
    // 场景 A：先报销 100 元，再退款应受限于 0 元
    const expA = await addEntry({ type: 'expense', amount: 10000, occurredAt: 1788796800000, accountId: cashId, categoryId: catFood, reimburseStatus: 'pending' });
    await settleReimbursement([expA], bankId, new Map([[expA, 10000]]));
    expect(await refundableAmount(expA)).toBe(0);
    await expect(createRefund({ originalEntryId: expA, amount: 6000, occurredAt: 1788796900000 })).rejects.toThrow();

    // 场景 B：先退 60 元，再报销最多只能报销 40 元
    const expB = await addEntry({ type: 'expense', amount: 10000, occurredAt: 1788796800000, accountId: cashId, categoryId: catFood, reimburseStatus: 'pending' });
    await createRefund({ originalEntryId: expB, amount: 6000, occurredAt: 1788796900000 });
    await expect(settleReimbursement([expB], bankId, new Map([[expB, 5000]]))).rejects.toThrow();
    await settleReimbursement([expB], bankId, new Map([[expB, 4000]]));

    // 场景 C：编辑原支出金额不能低于 已退款 + 已报销 合计（6000 + 4000 = 10000）
    await expect(updateEntry(expB, { amount: 9000 })).rejects.toThrow();
  });

  it('deleteCategory 校验目标合法性并级联迁移周期账、模板、子预算与设置引用', async () => {
    await addRule({
      name: '早餐周期', type: 'expense', amount: 1000, amountConfirm: false, freq: 'daily', days: [], interval: 1,
      accountId: cashId, categoryId: catFood, enabled: true,
    });
    await addTemplate({ name: '常买咖啡', amount: 2000, categoryId: catFood, accountId: cashId });
    await setCategoryBudget('2026-09', catFood, 30000);
    await setCategoryBudget('2026-09', catShop, 20000);

    // 目标非法拒绝
    await expect(deleteCategory(catFood, catFood)).rejects.toThrow();
    await expect(deleteCategory(catFood, 99999)).rejects.toThrow();
    await expect(deleteCategory(catFood, catSalary)).rejects.toThrow();
    // 仍有周期账/模板/子预算引用时，不传目标分类必须拒绝
    await expect(deleteCategory(catFood)).rejects.toThrow('转移目标分类');

    // 指定同类型目标分类后，多表同步迁移且合并当月重复子预算
    await deleteCategory(catFood, catShop);
    expect(await db.categories.get(catFood)).toBeUndefined();
    expect((await db.recurringRules.toArray())[0].categoryId).toBe(catShop);
    expect((await db.quickTemplates.toArray())[0].categoryId).toBe(catShop);
    const budgets = await db.categoryBudgets.where('month').equals('2026-09').toArray();
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toMatchObject({ categoryId: catShop, limit: 50000 });
  });

  it('信用卡还款流水改型或改转入账户后不再计为已还，且拒绝 0 元关联', async () => {
    const stmtId = await addCreditStatement({
      accountId: cardA, periodStart: 1788220800000, periodEnd: 1790812800000, dueAt: 1791590400000,
      amountDue: 5000, reminderEnabled: true,
    });
    const pay = await createAndLinkCreditPayment({ statementId: stmtId, fromAccountId: cashId, amount: 2000, occurredAt: 1790900000000 });
    expect((await getCreditStatementSummary(stmtId))?.paid).toBe(2000);

    // 改为转入信用卡 B 后，卡 A 已还归零
    await updateEntry(pay.entryId, { toAccountId: cardB });
    expect((await getCreditStatementSummary(stmtId))?.paid).toBe(0);

    // 拒绝 0 元关联
    const txId = await addEntry({ type: 'transfer', amount: 1000, occurredAt: 1790900100000, fromAccountId: cashId, toAccountId: cardA });
    await expect(linkExistingCreditPayment({ statementId: stmtId, entryId: txId, allocatedAmount: 0 })).rejects.toThrow();
  });
});
