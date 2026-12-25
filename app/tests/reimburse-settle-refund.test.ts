import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { addAccount } from '../src/core/repo/accountRepo';
import { addEntry, createRefund, refundedAmountsByEntries, settleReimbursement } from '../src/core/repo/entryRepo';
import {
  parseSettlementAmounts,
  reimbursableAmount,
} from '../src/features/reimburse/reimburse';

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe('报销结清退款口径与校验', () => {
  it('refundedAmountsByEntries 聚合有效退款并忽略回收站中的退款', async () => {
    const acct = await addAccount({ name: '储蓄卡', group: 'debit', balance: 50000, hidden: false, countInNetWorth: true, sortOrder: 1 });
    const e1 = await addEntry({ type: 'expense', amount: 10000, accountId: acct, occurredAt: 1000, reimburseStatus: 'pending' });
    const e2 = await addEntry({ type: 'expense', amount: 8000, accountId: acct, occurredAt: 1100, reimburseStatus: 'pending' });
    await createRefund({ originalEntryId: e1, amount: 3000, accountId: acct, occurredAt: 2000 });
    const deletedRefund = await createRefund({ originalEntryId: e1, amount: 1500, accountId: acct, occurredAt: 2100 });
    await db.entries.update(deletedRefund, { deletedAt: 3000 });

    const map = await refundedAmountsByEntries([e1, e2]);
    expect(map.get(e1)).toBe(3000);
    expect(map.get(e2) ?? 0).toBe(0);
    expect(reimbursableAmount({ amount: 10000 }, map.get(e1))).toBe(7000);
  });

  it('parseSettlementAmounts 按扣减已退款后的可报销上限校验并计算差额', async () => {
    const entry = { id: 1, amount: 10000 };
    const refunded = new Map([[1, 3000]]);

    // 超过可报销金额（70 元）但未超原金额（100 元）应拦截
    expect(() => parseSettlementAmounts([entry], refunded, new Map([[1, '100']]))).toThrow(/可报销金额/);

    // 刚好等于可报销金额（70 元）应通过且无差额
    const exact = parseSettlementAmounts([entry], refunded, new Map([[1, '70']]));
    expect(exact.amountById.get(1)).toBe(7000);
    expect(exact.shortfalls).toEqual([]);

    // 实收 50 元，差额为 70 - 50 = 20 元（不是 100 - 50 = 50 元）
    const partial = parseSettlementAmounts([entry], refunded, new Map([[1, '50']]));
    expect(partial.amountById.get(1)).toBe(5000);
    expect(partial.shortfalls).toEqual([2000]);
  });

  it('部分退款后的待报销支出按可报销金额结清后账务一致', async () => {
    const acct = await addAccount({ name: '储蓄卡', group: 'debit', balance: 50000, hidden: false, countInNetWorth: true, sortOrder: 1 });
    const e1 = await addEntry({ type: 'expense', amount: 10000, accountId: acct, occurredAt: 1000, reimburseStatus: 'pending' });
    await createRefund({ originalEntryId: e1, amount: 3000, accountId: acct, occurredAt: 2000 });
    const refunded = await refundedAmountsByEntries([e1]);
    const { amountById } = parseSettlementAmounts([{ id: e1, amount: 10000 }], refunded, new Map([[e1, '70']]));

    await settleReimbursement([e1], acct, amountById);
    const saved = await db.entries.get(e1);
    expect(saved?.reimburseStatus).toBe('done');
    expect(saved?.reimbursedAmount).toBe(7000);
    // 50000 - 10000 + 3000 + 7000 = 50000
    expect((await db.accounts.get(acct))?.balance).toBe(50000);
  });
});
