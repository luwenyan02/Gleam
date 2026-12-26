import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { on } from '../src/core/store';
import { addAccount, deleteAccount, updateAccount } from '../src/core/repo/accountRepo';
import { addCategory } from '../src/core/repo/categoryRepo';
import {
  addEntry,
  restoreEntry,
  softDeleteEntry,
  settleReimbursement,
} from '../src/core/repo/entryRepo';
import { ensureLoanAccount, listLoanAccountEntries } from '../src/core/repo/loanRepo';
import { addCreditStatement, linkExistingCreditPayment } from '../src/core/repo/creditRepo';
import { emptyTrash } from '../src/core/repo/trashRepo';

beforeEach(async () => {
  await db.delete();
  await db.open();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('v2.1 2万级流水索引化、批量回收站清理与竞态防护', () => {
  it('deleteAccount 与 updateAccount 使用索引查历史引用，不触发 db.entries.filter 全表扫描', async () => {
    const bankId = await addAccount({ name: '储蓄卡', group: 'debit', balance: 100_000 });
    const reimbId = await addAccount({ name: '报销专户', group: 'debit', balance: 0 });
    const loanId = await ensureLoanAccount('老王');
    const catId = await addCategory({ name: '餐饮', kind: 'expense', icon: 'food' });

    const expId = await addEntry({
      type: 'expense',
      amount: 10_000,
      occurredAt: Date.parse('2026-03-01T12:00:00+08:00'),
      accountId: bankId,
      categoryId: catId,
      reimburseStatus: 'pending',
    });
    await settleReimbursement([expId], reimbId);
    // 把报销专户余额转回储蓄卡使其归零，测试 reimburseAccountId 引用仍被索引拦截
    await addEntry({
      type: 'transfer',
      amount: 10_000,
      occurredAt: Date.parse('2026-03-02T12:00:00+08:00'),
      fromAccountId: reimbId,
      toAccountId: bankId,
    });
    await addEntry({
      type: 'loan',
      loanKind: 'lend',
      amount: 5_000,
      occurredAt: Date.parse('2026-03-03T12:00:00+08:00'),
      fromAccountId: bankId,
      toAccountId: loanId,
    });

    const filterSpy = vi.spyOn(db.entries, 'filter');
    await expect(deleteAccount(reimbId)).rejects.toThrow('历史业务引用');
    await expect(updateAccount(loanId, { group: 'debit' })).rejects.toThrow('历史借贷');
    expect(filterSpy).not.toHaveBeenCalled();
  });

  it('listLoanAccountEntries 走多列索引而非 db.entries.filter 全表扫描，且结果去重倒序', async () => {
    const bankId = await addAccount({ name: '储蓄卡', group: 'debit', balance: 100_000 });
    const loanId = await ensureLoanAccount('小李');
    await addEntry({
      type: 'loan',
      loanKind: 'lend',
      amount: 20_000,
      occurredAt: Date.parse('2026-03-01T10:00:00+08:00'),
      fromAccountId: bankId,
      toAccountId: loanId,
    });
    await addEntry({
      type: 'loan',
      loanKind: 'collect',
      amount: 8_000,
      occurredAt: Date.parse('2026-03-05T10:00:00+08:00'),
      fromAccountId: loanId,
      toAccountId: bankId,
    });

    const filterSpy = vi.spyOn(db.entries, 'filter');
    const rows = await listLoanAccountEntries(loanId);
    expect(filterSpy).not.toHaveBeenCalled();
    expect(rows).toHaveLength(2);
    expect(rows[0].amount).toBe(8_000);
    expect(rows[1].amount).toBe(20_000);
  });

  it('restoreEntry 通过 refundOfEntryId 索引恢复关联退款，不触发 db.entries.filter 全表扫描', async () => {
    const bankId = await addAccount({ name: '储蓄卡', group: 'debit', balance: 50_000 });
    const catId = await addCategory({ name: '购物', kind: 'expense', icon: 'shop' });
    const origId = await addEntry({
      type: 'expense',
      amount: 10_000,
      occurredAt: Date.parse('2026-03-01T10:00:00+08:00'),
      accountId: bankId,
      categoryId: catId,
    });
    await addEntry({
      type: 'expense',
      amount: 3_000,
      occurredAt: Date.parse('2026-03-02T10:00:00+08:00'),
      accountId: bankId,
      categoryId: catId,
      refundFlag: true,
      refundOfEntryId: origId,
    });
    await softDeleteEntry(origId);

    const filterSpy = vi.spyOn(db.entries, 'filter');
    await restoreEntry(origId);
    expect(filterSpy).not.toHaveBeenCalled();
    const acct = await db.accounts.get(bankId);
    expect(acct?.balance).toBe(43_000);
  });

  it('emptyTrash 批量清空多条已删账单时合并事件派发（entries-changed 仅触发 1 次）并清理孤儿 creditPayments', async () => {
    const bankId = await addAccount({ name: '储蓄卡', group: 'debit', balance: 200_000 });
    const cardId = await addAccount({ name: '信用卡', group: 'credit', balance: -50_000, creditLimit: 500_000, billingDay: 5, repayDay: 25 });
    const stmtId = await addCreditStatement({
      accountId: cardId,
      periodStart: Date.parse('2026-02-05T00:00:00+08:00'),
      periodEnd: Date.parse('2026-03-04T23:59:59+08:00'),
      dueAt: Date.parse('2026-03-25T23:59:59+08:00'),
      amountDue: 50_000,
      reminderEnabled: false,
    });
    const catId = await addCategory({ name: '餐饮', kind: 'expense', icon: 'food' });

    const ids: number[] = [];
    for (let i = 0; i < 6; i++) {
      ids.push(await addEntry({
        type: 'expense',
        amount: 1_000 + i * 100,
        occurredAt: Date.parse(`2026-03-0${i + 1}T10:00:00+08:00`),
        accountId: bankId,
        categoryId: catId,
      }));
    }
    const repayId = await addEntry({
      type: 'transfer',
      amount: 10_000,
      occurredAt: Date.parse('2026-03-10T10:00:00+08:00'),
      fromAccountId: bankId,
      toAccountId: cardId,
    });
    await linkExistingCreditPayment({ statementId: stmtId, entryId: repayId, allocatedAmount: 10_000 });

    for (const id of [...ids, repayId]) await softDeleteEntry(id);

    let emitCount = 0;
    const off = on('entries-changed', () => { emitCount++; });
    try {
      const purged = await emptyTrash();
      expect(purged).toBe(7);
      expect(emitCount).toBe(1);
      expect(await db.creditPayments.where('entryId').equals(repayId).count()).toBe(0);
    } finally {
      off();
    }
  });

  it('listTransfersToAccount 与 listEntriesForDuplicateCheck 均按索引精确返回目标记录', async () => {
    const bankId = await addAccount({ name: '储蓄卡', group: 'debit', balance: 200_000 });
    const cardId = await addAccount({ name: '信用卡', group: 'credit', balance: -20_000 });
    const otherId = await addAccount({ name: '零钱', group: 'online', balance: 10_000 });

    const t1 = await addEntry({
      type: 'transfer',
      amount: 15_000,
      occurredAt: Date.parse('2026-03-08T10:00:00+08:00'),
      fromAccountId: bankId,
      toAccountId: cardId,
    });
    await addEntry({
      type: 'transfer',
      amount: 5_000,
      occurredAt: Date.parse('2026-03-09T10:00:00+08:00'),
      fromAccountId: bankId,
      toAccountId: otherId,
    });

    const entryRepo = await import('../src/core/repo/entryRepo');
    const filterSpy = vi.spyOn(db.entries, 'filter');
    const transfers = await entryRepo.listTransfersToAccount(cardId);
    const inRange = await entryRepo.listEntriesForDuplicateCheck(
      Date.parse('2026-03-08T00:00:00+08:00'),
      Date.parse('2026-03-08T23:59:59+08:00'),
    );
    expect(filterSpy).not.toHaveBeenCalled();
    expect(transfers.map((e) => e.id)).toEqual([t1]);
    expect(inRange.map((e) => e.id)).toEqual([t1]);
  });
});
