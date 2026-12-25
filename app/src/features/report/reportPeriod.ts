const MS_PER_DAY = 86_400_000;

export type ReportPeriodKind = 'week' | 'month' | 'year' | 'custom';

/** 计算本地自然日跨度（兼容夏令时 23h/25h 日），避免按 86400000ms 向上取整多算一天。 */
export function calendarDaySpan(range: { from: number; to: number }): number {
  const start = new Date(range.from);
  const end = new Date(range.to);
  const utcStart = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const utcEnd = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  return Math.max(1, Math.round((utcEnd - utcStart) / MS_PER_DAY));
}

/** 周周期标签：结束端取 `to - 1`（周日 23:59:59.999），防止春季夏令时 23 小时周日被减到周六。 */
export function formatWeekPeriodLabel(range: { from: number; to: number }): string {
  const a = new Date(range.from);
  const b = new Date(range.to - 1);
  return `${a.getMonth() + 1}月${a.getDate()}日 – ${b.getMonth() + 1}月${b.getDate()}日`;
}

/** 自定义周期按本地自然日整段平移，跨夏令时仍保持 00:00 起点与相同自然日天数。 */
export function shiftCustomPeriodRange(
  range: { from: number; to: number },
  dir: 1 | -1,
): { from: number; to: number } {
  const days = calendarDaySpan(range);
  const fromDate = new Date(range.from);
  fromDate.setDate(fromDate.getDate() + dir * days);
  const toDate = new Date(fromDate);
  toDate.setDate(toDate.getDate() + days);
  return { from: fromDate.getTime(), to: toDate.getTime() };
}

/** 按本地自然日构造趋势柱桶（年按 12 个月，周按每日，月/自定义按目标桶数均匀切分）。 */
export function buildReportTrendBuckets(
  period: ReportPeriodKind,
  anchor: Date,
  range: { from: number; to: number },
): { label: string; from: number; to: number }[] {
  if (period === 'year') {
    return Array.from({ length: 12 }, (_, month) => ({
      label: `${month + 1}月`,
      from: new Date(anchor.getFullYear(), month, 1).getTime(),
      to: new Date(anchor.getFullYear(), month + 1, 1).getTime(),
    }));
  }
  const days = calendarDaySpan(range);
  const bucketDays = period === 'week' ? 1 : Math.max(1, Math.ceil(days / (period === 'month' ? 5 : 10)));
  const buckets: { label: string; from: number; to: number }[] = [];
  for (let from = range.from; from < range.to;) {
    const next = new Date(from);
    next.setDate(next.getDate() + bucketDays);
    const to = Math.min(range.to, next.getTime());
    const first = new Date(from);
    const last = new Date(to - 1);
    const label = bucketDays === 1
      ? `${first.getMonth() + 1}/${first.getDate()}`
      : first.getMonth() === last.getMonth()
        ? `${first.getDate()}–${last.getDate()}日`
        : `${first.getMonth() + 1}/${first.getDate()}–${last.getMonth() + 1}/${last.getDate()}`;
    buckets.push({ label, from, to });
    from = to;
  }
  return buckets;
}
