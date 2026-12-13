import { LOAN_KIND_META, type Entry } from './types';

/** 明细显示的资金方向；挖财带符号金额只翻转一次。转账仍显示原金额。 */
export function entryDisplayAmount(entry: Pick<Entry, 'type' | 'amount' | 'refundFlag' | 'loanKind'>): number {
  const incoming = entry.type === 'income' || entry.refundFlag
    || entry.loanKind === 'borrow' || entry.loanKind === 'collect';
  return entry.type === 'transfer' || incoming ? entry.amount : -entry.amount;
}

export function typeName(entry: Entry): string {
  if (entry.reconcileBeforeBalance != null && entry.reconcileTargetBalance != null) return '余额对账调整';
  if (entry.sourceAdjustment) return entry.amount === 0 ? '零金额记录' : entry.type === 'expense' ? '支出退款' : '收入冲回';
  if (entry.refundFlag) return '支出退款';
  if (entry.type === 'expense') return '支出';
  if (entry.type === 'income') return '收入';
  if (entry.type === 'transfer') return '转账';
  return LOAN_KIND_META[entry.loanKind ?? 'borrow'].name;
}
