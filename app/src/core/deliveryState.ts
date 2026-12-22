/**
 * 拾光 · 本机资料外发交付状态（deliveryState）
 * 严格区分「未出站 / 已确认未发送 / 已尝试发送送达未知 / HTTP 200 已送达 / 缺少旧证据」，
 * 杜绝缺省时错误宣称「明细仅本机可见」。
 */

export type DeliveryLevel = 'local' | 'summary' | 'audit' | 'detail';
export type DeliveryPhase = 'local-only' | 'confirmed' | 'attempted' | 'delivered' | 'unknown';

export interface DeliveryRecord {
  label: string;
  level: DeliveryLevel;
  phase: DeliveryPhase;
  detailCount?: number;
  destination?: string;
  groupIndex?: number;
}

/** 将真实外发阶段映射为界面短文案（卡片只说能够证明的事）。 */
export function formatDeliveryStatus(record?: Pick<DeliveryRecord, 'level' | 'phase' | 'detailCount'>): string {
  if (!record || record.phase === 'unknown') return '无法确认当时的发送范围';
  if (record.phase === 'local-only' || record.level === 'local') return '本次结果仅在本机查看';
  if (record.phase === 'confirmed') return '已确认，尚未发送';
  if (record.phase === 'attempted') return '已尝试发送，送达情况未知';
  if (record.level === 'summary') return '已发送汇总，未发送逐笔明细';
  if (record.level === 'audit') return '已发送匹配线索';
  if (record.level === 'detail') {
    return record.detailCount && record.detailCount > 0
      ? `已发送 ${record.detailCount} 笔明细`
      : '已发送逐笔明细';
  }
  return '无法确认当时的发送范围';
}

/** 构造同轮多次查账时的补充范围说明（较早查询已发、较晚被拦时同时说明两个事实）。 */
export function formatTurnDeliverySummary(records: readonly DeliveryRecord[]): string {
  if (records.length <= 1) return '';
  return records
    .map((rec, idx) => `${rec.label || `第 ${idx + 1} 次查询`}：${formatDeliveryStatus(rec)}`)
    .join('；');
}
