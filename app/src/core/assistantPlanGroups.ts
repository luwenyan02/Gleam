import type { AssistantPlan } from './repo/assistantActionRepo';

export type PlanBucket = 'today' | 'upcoming' | 'undated' | 'overdue';
export type PlanFilter = 'all' | PlanBucket;

export const PLAN_BUCKETS: readonly { key: PlanBucket; label: string }[] = [
  { key: 'today', label: '今天' },
  { key: 'upcoming', label: '近期' },
  { key: 'undated', label: '未定日期' },
  { key: 'overdue', label: '已过期' },
];

export const PLAN_FILTERS: readonly { key: PlanFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  ...PLAN_BUCKETS,
];

const WEEK = ['日', '一', '二', '三', '四', '五', '六'] as const;

function parseLocalDay(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function addLocalDays(day: string, delta: number): string {
  const dt = parseLocalDay(day);
  dt.setDate(dt.getDate() + delta);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 根据安排日期与本地今天划分所在分组。 */
export function classifyPlanBucket(date: string, today: string): PlanBucket {
  if (!date) return 'undated';
  if (date === today) return 'today';
  if (date > today) return 'upcoming';
  return 'overdue';
}

/** 格式化安排日期展示文本（本地日历语义，无 UTC 偏移）。 */
export function formatPlanDate(date: string, today: string): string {
  if (!date) return '未定日期';
  if (date === today) return `今天 · ${date}`;
  if (date === addLocalDays(today, 1)) return `明天 · ${date}`;
  if (date === addLocalDays(today, -1)) return `昨天 · ${date}`;
  const weekday = WEEK[parseLocalDay(date).getDay()];
  return `${date} · 周${weekday}`;
}

export interface GroupedPlansResult {
  counts: Record<PlanFilter, number>;
  groups: Array<{ key: PlanBucket; label: string; items: AssistantPlan[] }>;
}

/**
 * 过滤、按日期桶分组并按各组语义排序：
 * - today / undated: 按 updatedAt 降序
 * - upcoming: 按 date 升序，同日按 updatedAt 降序
 * - overdue: 按 date 降序（刚过期靠前），同日按 updatedAt 降序
 */
export function groupAssistantPlans(
  plans: readonly AssistantPlan[],
  today: string,
  query = '',
): GroupedPlansResult {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? plans.filter((p) => {
        const hay = [p.title, p.note, p.date, formatPlanDate(p.date, today)].join(' ').toLowerCase();
        return hay.includes(q);
      })
    : [...plans];

  const byBucket: Record<PlanBucket, AssistantPlan[]> = {
    today: [],
    upcoming: [],
    undated: [],
    overdue: [],
  };

  for (const plan of filtered) {
    byBucket[classifyPlanBucket(plan.date, today)].push(plan);
  }

  byBucket.today.sort((a, b) => b.updatedAt - a.updatedAt);
  byBucket.upcoming.sort((a, b) => a.date.localeCompare(b.date) || b.updatedAt - a.updatedAt);
  byBucket.undated.sort((a, b) => b.updatedAt - a.updatedAt);
  byBucket.overdue.sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt - a.updatedAt);

  const counts: Record<PlanFilter, number> = {
    all: filtered.length,
    today: byBucket.today.length,
    upcoming: byBucket.upcoming.length,
    undated: byBucket.undated.length,
    overdue: byBucket.overdue.length,
  };

  const groups = PLAN_BUCKETS.map((b) => ({
    key: b.key,
    label: b.label,
    items: byBucket[b.key],
  }));

  return { counts, groups };
}
