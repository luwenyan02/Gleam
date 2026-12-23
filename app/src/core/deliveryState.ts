/**
 * 拾光 · 本机资料外发交付状态（deliveryState）
 * 严格区分「未出站 / 已确认未发送 / 已尝试发送送达未知 / HTTP 200 已送达 / 缺少旧证据」，
 * 杜绝缺省时错误宣称「明细仅本机可见」。
 */

import { isObject } from './mcpSchema';

export type DeliveryLevel = 'local' | 'summary' | 'audit' | 'detail';
export type DeliveryPhase = 'local-only' | 'confirmed' | 'attempted' | 'delivered' | 'unknown';

interface DeliveryGroup {
  level: DeliveryLevel;
  detailCount?: number;
  empty?: boolean;
}

export interface DeliveryRecord extends DeliveryGroup {
  label: string;
  phase: DeliveryPhase;
  destination?: string;
  groupIndex?: number;
  life?: { diary?: boolean; linkedAmounts?: number };
  /** 仅保留各组已核准投影的字段级别和数量，不存原文、金额或账单编号。 */
  groups?: DeliveryGroup[];
  /** 条件查账复核逐批提交，每批可含多个查询组。 */
  batches?: { phase: DeliveryPhase; counts: number[] }[];
}

function ledgerGroup(value: unknown): DeliveryGroup {
  if (!isObject(value)) throw new Error('账单投影无效，请重新查询');
  const rows = Array.isArray(value.rows) ? value.rows : [];
  const detailCount = rows.filter(row => isObject(row) && (row.amountFen != null || row.netFen != null)).length;
  if (detailCount) return { level: 'detail', detailCount };
  if (rows.length || (Array.isArray(value.clues) && value.clues.length)) return { level: 'audit' };
  const empty = value.status === 'empty' || value.totalRows === 0 || Array.isArray(value.rows);
  return { level: 'summary', empty };
}

/** 三种查账路径均从获准外发的实际投影记账，不从建议模式或本机完整行数推断。 */
export function ledgerDelivery(label: string, destination: string, payload: unknown): DeliveryRecord {
  const list = isObject(payload) ? payload.groups ?? payload.queries : payload;
  if (!Array.isArray(list) || !list.length) throw new Error('账单投影无效，请重新查询');
  const groups = list.map(ledgerGroup);
  const detailCount = groups.reduce((count, group) => count + (group.detailCount ?? 0), 0);
  const level = detailCount ? 'detail' : groups.some(g => g.level === 'audit') ? 'audit' : 'summary';
  return { label, destination, level, groups, phase: 'confirmed', ...(detailCount ? { detailCount } : {}) };
}

type DeliveryStatus = Omit<DeliveryRecord, 'label'>;

export function lifeDeliveryScope(payload: unknown): NonNullable<DeliveryRecord['life']> {
  const items = isObject(payload) && Array.isArray(payload.items) ? payload.items.filter(isObject) : [];
  return {
    diary: items.some(it => it.source === 'diary'),
    linkedAmounts: items.filter(it => it.source === 'ledger' && (it.amountFen != null || it.netFen != null)).length,
  };
}

export function lifeFields({ diary, linkedAmounts }: NonNullable<DeliveryRecord['life']>): string {
  return [diary && '日记摘录', linkedAmounts && `${linkedAmounts} 笔账单金额`].filter(Boolean).join('、');
}

function auditStatus(batches: NonNullable<DeliveryRecord['batches']>, index?: number): string {
  let sent = 0, attempted = 0, pending = 0;
  for (const { phase, counts } of batches) {
    const n = index === undefined ? counts.reduce((sum, count) => sum + count, 0) : counts[index] ?? 0;
    if (phase === 'delivered') sent += n;
    else if (phase === 'attempted') attempted += n;
    else pending += n;
  }
  if (!sent && !attempted && !pending) return '本组没有匹配线索，未发送';
  if (!attempted && !pending) return '已发送匹配线索';
  return [
    sent && `已发送 ${sent} 组匹配线索`,
    attempted && `${attempted} 组已尝试发送，送达情况未知`,
    pending && `${pending} 组尚未发送`,
  ].filter(Boolean).join('；');
}

/** 将真实外发阶段映射为界面短文案（卡片只说能够证明的事）。 */
export function formatDeliveryStatus(record?: DeliveryStatus, index?: number): string {
  if (!record || record.phase === 'unknown') return '无法确认当时的发送范围';
  if (record.phase === 'local-only' || record.level === 'local') return '本次结果仅在本机查看';
  if (record.batches) return auditStatus(record.batches, index);
  if (record.phase === 'confirmed') return '已确认，尚未发送';
  if (record.phase === 'attempted') return '已尝试发送，送达情况未知';
  if (record.life) {
    const fields = lifeFields(record.life);
    return fields ? '已发送所选资料，含' + fields : '已发送所选资料';
  }
  if (index !== undefined && record.groups) {
    const group = record.groups[index];
    return formatDeliveryStatus(group && { ...group, phase: record.phase });
  }
  if (record.empty) return '已发送空结果，未发送逐笔明细';
  if (record.level === 'summary') return '已发送汇总，未发送逐笔明细';
  if (record.level === 'audit') return '已发送匹配线索';
  if (record.level === 'detail') {
    return record.detailCount && record.detailCount > 0
      ? `已发送 ${record.detailCount} 笔明细`
      : '已发送逐笔明细';
  }
  return '无法确认当时的发送范围';
}

// 中断时可能尚无完整回复或结果卡。每次请求只跟踪本次授权状态，跨会话不复用。
const inFlight = new WeakMap<AbortSignal, Set<DeliveryRecord>>();
export function trackDelivery(signal: AbortSignal | undefined, record: DeliveryRecord): void {
  if (!signal || record.phase === 'local-only') return;
  const records = inFlight.get(signal) ?? new Set<DeliveryRecord>();
  records.add(record);
  inFlight.set(signal, records);
}

/** 停止提示可随检查点展示，不包含来源名称、目的地或查询内容。 */
export function deliveryOnStop(signal: AbortSignal): string {
  const records = inFlight.get(signal);
  if (!records) return '';
  return [...records].map((record, i) => (records.size > 1 ? `第 ${i + 1} 份` : '') + formatDeliveryStatus(record)).join('；');
}

/** 构造同轮多次查账时的补充范围说明（较早查询已发、较晚被拦时同时说明两个事实）。 */
export function formatTurnDeliverySummary(records: readonly DeliveryRecord[]): string {
  if (records.length <= 1) return '';
  return records
    .map((rec, idx) => `第 ${idx + 1} 次${rec.label || '查询'}：${formatDeliveryStatus(rec)}`)
    .join('；');
}
