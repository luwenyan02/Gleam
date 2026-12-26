import { formatFen } from '../../core/money';
import type { Entry } from '../../core/types';

/** 完整到账资料才可展示为现金流；历史导入的单一状态标记不补造金额、账户或日期。 */
export function hasReimbursementReceipt(entry: Entry): boolean {
  return entry.reimbursedAmount != null
    && entry.reimbursedAt != null
    && entry.reimburseAccountId != null;
}

export function reimbursementDetailText(entry: Entry): string {
  if (entry.reimburseStatus === 'pending') return '待报销';
  if (entry.reimburseStatus !== 'done') return '非报销';
  if (!hasReimbursementReceipt(entry)) return '已报销（到账资料缺失）';
  const received = entry.reimbursedAmount!;
  const difference = entry.amount - received;
  return difference > 0
    ? `已报销 · 实收 ¥${formatFen(received)} · 差额 ¥${formatFen(difference)}（一次结清）`
    : `已报销 ¥${formatFen(received)}`;
}
