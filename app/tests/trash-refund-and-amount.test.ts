import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { addAccount } from '../src/core/repo/accountRepo';
import { addCategory } from '../src/core/repo/categoryRepo';
import { addEntry, createRefund, importEntriesBatch, softDeleteEntry } from '../src/core/repo/entryRepo';
import { listTrash, restoreTrashItem } from '../src/core/repo/trashRepo';
import * as trashMod from '../src/features/trash/trash';

let cashId: number;
let catFood: number;
let catSalary: number;

beforeEach(async () => {
  await db.delete();
  await db.open();
  cashId = await addAccount({ name: '现金', group: 'cash', balance: 50000 });
  catFood = await addCategory({ name: '餐饮', kind: 'expense', icon: 'food' });
  catSalary = await addCategory({ name: '工资', kind: 'income', icon: 'salary' });
});

describe('回收站退款恢复与负向金额展示', () => {
  it('单独删除退款而原消费仍在时，允许恢复且不误标为需先恢复原消费', async () => {
    const origId = await addEntry({
      type: 'expense',
      amount: 10000,
      occurredAt: Date.now(),
      accountId: cashId,
      categoryId: catFood,
      note: '原消费',
    });
    const refundId = await createRefund({
      originalEntryId: origId,
      amount: 3000,
      occurredAt: Date.now(),
      accountId: cashId,
      note: '部分退款',
    });
    await softDeleteEntry(refundId);

    const items = await listTrash();
    expect(items).toHaveLength(1);
    const refundItem = items[0]!;
    expect(refundItem.kind).toBe('entry');
    if (refundItem.kind !== 'entry') throw new Error('expected entry');
    expect((refundItem as { requiresOriginalRestore?: boolean }).requiresOriginalRestore).toBe(false);

    const rowHtml = (trashMod as unknown as {
      trashItemRowHtml?: (item: typeof refundItem, index: number, cats: Map<number, string>, days: number) => string;
    }).trashItemRowHtml?.(refundItem, 0, new Map([[catFood, '餐饮']]), 30) ?? '';
    expect(rowHtml).toContain('data-restore="0"');
    expect(rowHtml).not.toContain('需先恢复原消费');
    expect(rowHtml).toContain('+¥30.00');

    await restoreTrashItem(refundItem);
    expect(await listTrash()).toHaveLength(0);
  });

  it('原消费与退款一并删除时，退款条目标记为需先恢复原消费', async () => {
    const origId = await addEntry({
      type: 'expense',
      amount: 10000,
      occurredAt: Date.now(),
      accountId: cashId,
      categoryId: catFood,
      note: '原消费',
    });
    const refundId = await createRefund({
      originalEntryId: origId,
      amount: 3000,
      occurredAt: Date.now(),
      accountId: cashId,
      note: '部分退款',
    });
    await softDeleteEntry(origId);

    const items = await listTrash();
    const refundItem = items.find((item) => item.kind === 'entry' && item.entry.id === refundId);
    expect(refundItem).toBeDefined();
    if (!refundItem || refundItem.kind !== 'entry') throw new Error('expected refund');
    expect((refundItem as { requiresOriginalRestore?: boolean }).requiresOriginalRestore).toBe(true);

    const rowHtml = (trashMod as unknown as {
      trashItemRowHtml?: (item: typeof refundItem, index: number, cats: Map<number, string>, days: number) => string;
    }).trashItemRowHtml?.(refundItem, 0, new Map([[catFood, '餐饮']]), 30) ?? '';
    expect(rowHtml).toContain('需先恢复原消费');
    expect(rowHtml).not.toContain('data-restore=');
  });

  it('挖财负向冲回与零额记录在回收站不出现双重负号', async () => {
    const { entryIds } = await importEntriesBatch([
      {
        input: {
          type: 'expense',
          amount: -5000,
          occurredAt: Date.now(),
          accountId: cashId,
          categoryId: catFood,
          note: '挖财负向支出',
          sourceAdjustment: { source: 'wacai', rowNo: 2 },
        },
        tagIds: [],
      },
      {
        input: {
          type: 'income',
          amount: -2500,
          occurredAt: Date.now(),
          accountId: cashId,
          categoryId: catSalary,
          note: '挖财负向收入',
          sourceAdjustment: { source: 'wacai', rowNo: 3 },
        },
        tagIds: [],
      },
      {
        input: {
          type: 'expense',
          amount: 0,
          occurredAt: Date.now(),
          accountId: cashId,
          categoryId: catFood,
          note: '挖财零额',
          sourceAdjustment: { source: 'wacai', rowNo: 4 },
        },
        tagIds: [],
      },
    ], {
      source: 'wacai',
      fileName: 'synthetic.xlsx',
      entryCount: 3,
      createdAccountIds: [],
      createdCategoryIds: [],
      createdTagIds: [],
      createdMerchantIds: [],
    });

    for (const id of entryIds) await softDeleteEntry(id);
    const items = await listTrash();
    const fmt = (trashMod as unknown as {
      trashEntryAmountText?: (entry: { type: 'expense' | 'income' | 'transfer' | 'loan'; amount: number; refundFlag?: boolean; loanKind?: 'borrow' | 'lend' | 'repay' | 'collect' }) => string;
    }).trashEntryAmountText;
    expect(typeof fmt).toBe('function');

    const byNote = new Map(items.filter((i) => i.kind === 'entry').map((i) => [i.entry.note, i.entry]));
    expect(fmt!(byNote.get('挖财负向支出')!)).toBe('+¥50.00');
    expect(fmt!(byNote.get('挖财负向收入')!)).toBe('-¥25.00');
    expect(fmt!(byNote.get('挖财零额')!)).toBe('¥0.00');
    expect(fmt!({ type: 'expense', amount: 8800 })).toBe('-¥88.00');
    expect(fmt!({ type: 'income', amount: 12000 })).toBe('+¥120.00');
    expect(fmt!({ type: 'transfer', amount: 5000 })).toBe('¥50.00');
    expect(fmt!({ type: 'loan', loanKind: 'borrow', amount: 10000 })).toBe('+¥100.00');
    expect(fmt!({ type: 'loan', loanKind: 'lend', amount: 10000 })).toBe('-¥100.00');
  });
});
