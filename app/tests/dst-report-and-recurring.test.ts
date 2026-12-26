import { describe, expect, it } from 'vitest';
import { monthRange, weekRange } from '../src/core/repo/statsRepo';
import { computeNextRunAt } from '../src/core/repo/recurringRepo';
import {
  buildReportTrendBuckets,
  calendarDaySpan,
  formatWeekPeriodLabel,
  shiftCustomPeriodRange,
} from '../src/features/report/reportPeriod';

describe('报表周期与周期账夏令时（DST）边界回归', () => {
  it('春季夏令时周（含 23 小时周日）与秋季夏令时周（含 25 小时周日）标签与 7 日桶准确', () => {
    // 2026-03-08 美国春季夏令时（23h 日）；2026-11-01 秋季夏令时（25h 日）
    const springWeek = weekRange(new Date(2026, 2, 5, 12, 0).getTime());
    expect(formatWeekPeriodLabel(springWeek)).toBe('3月2日 – 3月8日');
    expect(calendarDaySpan(springWeek)).toBe(7);
    const springBuckets = buildReportTrendBuckets('week', new Date(2026, 2, 5), springWeek);
    expect(springBuckets.map((b) => b.label)).toEqual(['3/2', '3/3', '3/4', '3/5', '3/6', '3/7', '3/8']);

    const fallWeek = weekRange(new Date(2026, 9, 29, 12, 0).getTime());
    expect(formatWeekPeriodLabel(fallWeek)).toBe('10月26日 – 11月1日');
    expect(calendarDaySpan(fallWeek)).toBe(7);
    const fallBuckets = buildReportTrendBuckets('week', new Date(2026, 9, 29), fallWeek);
    expect(fallBuckets.map((b) => b.label)).toEqual(['10/26', '10/27', '10/28', '10/29', '10/30', '10/31', '11/1']);
  });

  it('秋季夏令时 30 天整月（11月含 25 小时日）不因多出 1 小时按 31 天分桶', () => {
    const nov = monthRange('2026-11');
    expect(calendarDaySpan(nov)).toBe(30);
    const buckets = buildReportTrendBuckets('month', new Date(2026, 10, 15), nov);
    // 30 天 / 5 桶 = 每桶 6 天，最后一天为 11/30
    expect(buckets).toHaveLength(5);
    expect(buckets.map((b) => b.label)).toEqual(['1–6日', '7–12日', '13–18日', '19–24日', '25–30日']);
    expect(buckets[0].from).toBe(nov.from);
    expect(buckets[buckets.length - 1].to).toBe(nov.to);
  });

  it('自定义周期跨夏令时前后翻页保持 00:00 起点与相同自然日天数', () => {
    const start = { from: new Date(2026, 2, 1, 0, 0, 0, 0).getTime(), to: new Date(2026, 2, 11, 0, 0, 0, 0).getTime() };
    expect(calendarDaySpan(start)).toBe(10);
    const next = shiftCustomPeriodRange(start, 1);
    expect(calendarDaySpan(next)).toBe(10);
    expect(new Date(next.from).getHours()).toBe(0);
    expect(new Date(next.to).getHours()).toBe(0);
    expect(new Date(next.from).getDate()).toBe(11);
    expect(new Date(next.to).getDate()).toBe(21);
  });

  it('周期账每日/每周规则跨越夏令时后仍固定在本地 09:00', () => {
    const dailyRule = { freq: 'daily' as const, days: [], interval: 1, startDate: new Date(2026, 2, 6, 0, 0).getTime() };
    const afterSpring = computeNextRunAt(dailyRule, new Date(2026, 2, 7, 9, 0).getTime());
    const springDate = new Date(afterSpring);
    expect([springDate.getFullYear(), springDate.getMonth() + 1, springDate.getDate(), springDate.getHours()])
      .toEqual([2026, 3, 8, 9]);

    const fallRule = { freq: 'weekly' as const, days: [0], interval: 1, startDate: new Date(2026, 9, 25, 0, 0).getTime() };
    const afterFall = computeNextRunAt(fallRule, new Date(2026, 9, 25, 9, 0).getTime());
    const fallDate = new Date(afterFall);
    expect([fallDate.getFullYear(), fallDate.getMonth() + 1, fallDate.getDate(), fallDate.getHours()])
      .toEqual([2026, 11, 1, 9]);
  });
});
