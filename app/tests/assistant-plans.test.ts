import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { classifyPlanBucket, formatPlanDate, groupAssistantPlans } from '../src/core/assistantPlanGroups';
import {
  MANUAL_PLAN_SESSION, commitAction, listAssistantPlans, observeAssistantPlans, undoAction,
  type AssistantPlan,
} from '../src/core/repo/assistantActionRepo';
import { exportAll, restoreAll } from '../src/core/repo/backupRepo';
import { buildSkbak, parseSkbak } from '../src/features/backup/skbak';

describe('assistantPlanGroups & observeAssistantPlans', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
  });

  it('按今天、近期、未定日期、已过期准确分类、格式化与排序', () => {
    const today = '2026-12-18'; // 周五
    expect(classifyPlanBucket('', today)).toBe('undated');
    expect(classifyPlanBucket('2026-12-18', today)).toBe('today');
    expect(classifyPlanBucket('2026-12-28', today)).toBe('upcoming');
    expect(classifyPlanBucket('2026-12-10', today)).toBe('overdue');

    expect(formatPlanDate('', today)).toBe('未定日期');
    expect(formatPlanDate('2026-12-18', today)).toBe('今天 · 2026-12-18');
    expect(formatPlanDate('2026-12-19', today)).toBe('明天 · 2026-12-19');
    expect(formatPlanDate('2026-12-17', today)).toBe('昨天 · 2026-12-17');
    expect(formatPlanDate('2026-12-28', today)).toBe('2026-12-28 · 周一');

    const base = { sessionKey: MANUAL_PLAN_SESSION, note: '' };
    const plans: AssistantPlan[] = [
      { ...base, id: '00000000-0000-4000-8000-000000000001', title: '较晚的过期', date: '2026-12-16', updatedAt: 10 },
      { ...base, id: '00000000-0000-4000-8000-000000000002', title: '较早的过期', date: '2026-12-05', updatedAt: 50 },
      { ...base, id: '00000000-0000-4000-8000-000000000003', title: '更远的安排', date: '2026-12-28', updatedAt: 90 },
      { ...base, id: '00000000-0000-4000-8000-000000000004', title: '更近的安排', date: '2026-12-20', updatedAt: 20 },
      { ...base, id: '00000000-0000-4000-8000-000000000005', title: '今天旧项', date: '2026-12-18', updatedAt: 30 },
      { ...base, id: '00000000-0000-4000-8000-000000000006', title: '今天新项', date: '2026-12-18', updatedAt: 80 },
      { ...base, id: '00000000-0000-4000-8000-000000000007', title: '待定旧项', date: '', updatedAt: 15 },
      { ...base, id: '00000000-0000-4000-8000-000000000008', title: '待定新项', date: '', updatedAt: 60 },
    ];

    const grouped = groupAssistantPlans(plans, today);
    expect(grouped.counts).toEqual({ all: 8, today: 2, upcoming: 2, undated: 2, overdue: 2 });
    expect(grouped.groups.map((g) => g.key)).toEqual(['today', 'upcoming', 'undated', 'overdue']);
    expect(grouped.groups[0].items.map((p) => p.title)).toEqual(['今天新项', '今天旧项']);
    expect(grouped.groups[1].items.map((p) => p.title)).toEqual(['更近的安排', '更远的安排']);
    expect(grouped.groups[2].items.map((p) => p.title)).toEqual(['待定新项', '待定旧项']);
    expect(grouped.groups[3].items.map((p) => p.title)).toEqual(['较晚的过期', '较早的过期']);

    const searched = groupAssistantPlans(plans, today, '更近');
    expect(searched.counts).toEqual({ all: 1, today: 0, upcoming: 1, undated: 0, overdue: 0 });
  });

  it('observeAssistantPlans 与聊天会话/手动安排共用 life.assistantPlans 并支持撤销与备份还原', async () => {
    const snapshots: AssistantPlan[][] = [];
    const sub = observeAssistantPlans().subscribe({ next: (rows) => snapshots.push(rows) });

    await commitAction({
      kind: 'plan',
      title: '阅读计划',
      date: '2026-12-28',
      note: '晚上看两章',
      sessionKey: 'chat:new',
    });
    await commitAction({
      kind: 'plan',
      title: '整理书架',
      date: '2026-12-18',
      note: '客厅书柜',
      sessionKey: MANUAL_PLAN_SESSION,
    });

    await new Promise((r) => setTimeout(r, 40));
    const current = await listAssistantPlans();
    expect(current).toHaveLength(2);
    expect(snapshots.at(-1)?.length).toBe(2);

    const target = current.find((p) => p.title === '整理书架')!;
    const delReceipt = await commitAction({ kind: 'removePlan', original: target });
    expect(await listAssistantPlans()).toHaveLength(1);

    await undoAction(delReceipt);
    expect(await listAssistantPlans()).toHaveLength(2);

    const dump = await exportAll();
    const parsed = await parseSkbak(await (await buildSkbak(dump, 'pw')).arrayBuffer(), 'pw');
    await db.settings.clear();
    await restoreAll(parsed.dump);
    expect((await listAssistantPlans()).map((p) => p.title)).toEqual(
      expect.arrayContaining(['阅读计划', '整理书架']),
    );

    sub.unsubscribe();
  });
});
