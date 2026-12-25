import { isActionDay } from '../../actionProposal';
import { formatModelDestination } from '../../aiModels';
import { PLAN_BUCKETS, formatPlanDate, groupAssistantPlans, type PlanBucket, type PlanFilter } from '../../assistantPlanGroups';
import { db } from '../../db';
import { lifeDeliveryScope, lifeFields, type DeliveryRecord } from '../../deliveryState';
import { lifeTool } from '../../lifeSearchPlan';
import { recordTool } from '../../recordPlan';
import { MANUAL_PLAN_SESSION, listAssistantPlans, type AssistantPlan } from '../../repo/assistantActionRepo';
import { dayKey } from '../../repo/entryRepo';
import type { LifeSource as LifeSearchSource } from '../../repo/lifeEvidence';
import { matchingLifeDays } from '../../repo/recordDays';
import { enrichLifeTaskPayload, readTaskData, type TaskData } from '../../repo/taskData';
import {
  LiteToolError,
  type LiteReadDetail,
  type LiteReviewOption,
  type LiteReviewPackage,
  type LiteSource,
  type LiteTool,
} from '../loop';
import { formatDateSpan, SOURCE_LABELS, type ToolsContext } from './context';
import { sanitizeLedgerSummary } from './ledgerTool';

export function createLifeTools(ctx: ToolsContext, allowedSet?: ReadonlySet<LiteSource>): {
  queryLife: LiteTool;
  queryPlans: LiteTool;
  queryHabits: LiteTool;
  queryRecords: LiteTool;
} {
  const formattedTarget = formatModelDestination(ctx.destination);

  const allowedLifeSources: LifeSearchSource[] = (['diary', 'wish', 'memory', 'ledger'] as const).filter(
    (s) => !allowedSet || allowedSet.has(s),
  );
  const lifeSchemaBase = lifeTool(
    allowedLifeSources.length ? allowedLifeSources : ['diary', 'wish', 'memory', 'ledger'],
    !allowedSet || allowedSet.has('ledger'),
  );
  function resolveLiteLifeArgs(
    args: Record<string, unknown>,
    autoRecall: boolean,
  ):
    | { error: string }
    | {
        effectiveSources: LifeSearchSource[];
        authSources: LiteSource[];
        activeSources: LifeSearchSource[];
        memoryBlocked: boolean;
      } {
    const rawSources = [
      ...new Set(
        (Array.isArray(args.sources) ? args.sources : []).filter(
          (s): s is LifeSearchSource => s === 'diary' || s === 'wish' || s === 'memory' || s === 'ledger',
        ),
      ),
    ];
    const mode = args.mode === 'browse' || args.mode === 'linked' ? args.mode : undefined;
    const hasSubjectSource = rawSources.some((s) => s === 'wish' || s === 'diary');
    if (rawSources.includes('ledger') && !hasSubjectSource) {
      return {
        error:
          'query_life 不能单独查账单，查账请调用 query_ledger；查看心愿或日记的关联账单时请设 mode="linked" 且 sources 同时包含 "wish"/"diary" 与 "ledger"。',
      };
    }
    if (rawSources.includes('ledger') && mode === 'browse') {
      return {
        error: 'mode="browse" 不能包含 ledger；查看心愿或日记的关联账单请改用 mode="linked"。',
      };
    }
    if (mode === 'linked' && !hasSubjectSource) {
      return {
        error: 'mode="linked" 需要 sources 包含 "wish" 或 "diary" 以及 "ledger"。',
      };
    }
    const effectiveSources: LifeSearchSource[] =
      mode === 'linked' && !rawSources.includes('ledger') ? [...rawSources, 'ledger'] : rawSources;
    if (allowedSet && effectiveSources.some((s) => !allowedSet.has(s))) {
      return {
        error: `本次限定仅允许读取：${[...allowedSet].map((s) => SOURCE_LABELS[s]).join('、')}，不能读取未选中的资料来源。`,
      };
    }
    const wantedMemory = effectiveSources.includes('memory');
    const memoryBlocked = wantedMemory && !autoRecall;
    const activeSources = effectiveSources.filter((s) => s !== 'memory' || autoRecall);
    const authSources: LiteSource[] = effectiveSources.filter(
      (s): s is LifeSearchSource => s === 'diary' || s === 'wish' || s === 'ledger' || (s === 'memory' && autoRecall),
    );
    return { effectiveSources, authSources, activeSources, memoryBlocked };
  }

  const queryLife: LiteTool = {
    schema: {
      ...lifeSchemaBase,
      function: {
        ...lifeSchemaBase.function,
        description:
          '检索本机日记、心愿和个人记忆（只读）。查看心愿或日记已明确关联的账单时，设 mode="linked"、from="all"（除非用户限定账单日期）且 sources 同时包含 "wish"/"diary" 与 "ledger"；独立查账单请使用 query_ledger。',
      },
    },
    sources: (args) => {
      const resolved = resolveLiteLifeArgs(args, ctx.autoRecall);
      return 'error' in resolved ? [] : resolved.authSources;
    },
    describeRead: (args): LiteReadDetail => {
      const from = typeof args.from === 'string' ? args.from : 'all';
      const to = typeof args.to === 'string' ? args.to : ctx.today;
      const terms = Array.isArray(args.terms) ? args.terms.filter((t): t is string => typeof t === 'string' && !!t.trim()) : [];
      const termPart = terms.length ? `（关键词：${terms.slice(0, 4).join('、')}）` : '';
      return {
        scope: from === 'all' ? 'all' : 'bounded',
        periods: [{ from, to }],
        description: `范围：${formatDateSpan(from, to)}${termPart}`,
      };
    },
    async run(args, signal): Promise<unknown> {
      const resolved = resolveLiteLifeArgs(args, ctx.autoRecall);
      if ('error' in resolved) throw new LiteToolError(resolved.error);
      const { activeSources, memoryBlocked } = resolved;
      if (!activeSources.length) {
        return {
          memoryOff: true,
          items: [],
          note: '个人记忆自动使用已关闭，本次未读取个人记忆。',
        };
      }
      const nextArgs = { ...args, sources: activeSources };
      const record = await readTaskData(
        'query_life',
        nextArgs,
        { today: ctx.today, question: ctx.question, context: [] },
        ctx.destination,
        signal,
      );
      ctx.records.push(record);
      for (const src of activeSources) {
        ctx.onObservation?.({ sourceKey: src, label: record.label, verify: record.verify });
      }
      const rawPayload = (record.payload && typeof record.payload === 'object' ? record.payload : {}) as Record<string, unknown>;
      const enriched = record.life?.result ? await enrichLifeTaskPayload(record.life.result, rawPayload) : rawPayload;
      const fullPayload: Record<string, unknown> = {
        ...enriched,
        ...(memoryBlocked ? { memoryOff: true, note: '个人记忆自动使用已关闭，已跳过记忆仅检索其余来源。' } : {}),
      };
      const items = Array.isArray(fullPayload.items) ? (fullPayload.items as Array<Record<string, unknown>>) : [];
      const linkedLedgerItems = items.filter((it) => it.source === 'ledger');
      const life = lifeDeliveryScope(fullPayload);
      const fields = lifeFields(life);
      const hasLinkedLedgerDetail = linkedLedgerItems.some(
        (it) => typeof it.note === 'string' || typeof it.excerpt === 'string',
      );

      // 默认对关联账单剥离逐笔备注/摘录，仅保留关联关系、日期、金额与 linkedTotals；用户可主动切换含关联账单备注。
      const minimalItems = hasLinkedLedgerDetail
        ? items.map((it) => {
            if (it.source !== 'ledger') return it;
            const { note: _n, excerpt: _e, ...safe } = it;
            return safe;
          })
        : items;
      const minimalPayload: Record<string, unknown> = { ...fullPayload, items: minimalItems };

      const from = record.period?.from ?? String(args.from ?? 'all');
      const to = record.period?.to ?? String(args.to ?? ctx.today);
      const sourceText = activeSources.map((s) => SOURCE_LABELS[s]).join('、');
      const periodText = formatDateSpan(from, to);

      const options: LiteReviewOption[] = [
        {
          id: 'summary',
          label: hasLinkedLedgerDetail ? '发送精简结果（不含关联账单备注）' : '发送检索结果',
          acceptLabel: items.length === 0 ? '告知模型无记录' : '发送结果',
          fieldSummary:
            items.length === 0
              ? `${sourceText}（${periodText}）：未找到匹配记录（0 条）`
              : `${sourceText}（${periodText}，共 ${items.length} 条）：${fields ? '含' + fields : '已脱敏摘要与关联关系'}${hasLinkedLedgerDetail ? '（不含关联账单备注）' : ''}`,
          payload: minimalPayload,
          hasSensitiveDetail: items.length > 0,
        },
      ];
      if (hasLinkedLedgerDetail) {
        options.push({
          id: 'detail',
          label: `含关联账单备注（${linkedLedgerItems.length} 笔）`,
          acceptLabel: '发送含备注结果',
          fieldSummary: `${sourceText}（${periodText}，共 ${items.length} 条）：含${fields ? fields + '、' : ''}关联账单脱敏备注与摘录`,
          payload: fullPayload,
          detailCount: linkedLedgerItems.length,
          hasSensitiveDetail: true,
        });
      }

      const deliveryLabel = `${sourceText}（${periodText}）`;
      return {
        __liteReview: true,
        toolName: 'query_life',
        label: sourceText,
        sourceKeys: activeSources,
        record,
        localText: record.local,
        periods: activeSources.map((source) => ({ source, from, to })),
        options,
        onApproved: (chosen) => {
          ctx.onDelivery?.({
            label: deliveryLabel,
            life,
            level: chosen.id,
            phase: 'confirmed',
            ...(chosen.detailCount ? { detailCount: chosen.detailCount } : {}),
            destination: formattedTarget,
          });
        },
        onLocalOnly: () => {
          ctx.onDelivery?.({
            label: deliveryLabel,
            level: 'local',
            phase: 'local-only',
          });
        },
      } satisfies LiteReviewPackage;
    },
  };

  const planBucketLabels = new Map<PlanBucket, string>(PLAN_BUCKETS.map((b) => [b.key, b.label]));
  const queryPlans: LiteTool = {
    schema: {
      type: 'function',
      function: {
        name: 'query_plans',
        description:
          '读取本机「我的安排」（待办/日程清单，只读）。支持按分组 filter（all/today/upcoming/undated/overdue）、日期范围 from/to（支持未来日期）或关键词 terms 筛选；返回按今天、近期、未定日期、已过期整理好的安排列表与统计。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            filter: {
              type: 'string',
              enum: ['all', 'today', 'upcoming', 'undated', 'overdue'],
              description: '按日期分组筛选，默认 all',
            },
            from: { type: 'string', description: '可选起始日期 YYYY-MM-DD（支持未来日期）' },
            to: { type: 'string', description: '可选截止日期 YYYY-MM-DD（允许晚于今天）' },
            terms: {
              type: 'array',
              maxItems: 12,
              items: { type: 'string', minLength: 1, maxLength: 32 },
              description: '可选关键词列表（匹配标题、内容或日期）',
            },
          },
        },
      },
    },
    sources: () => ['plans'],
    describeRead: (args): LiteReadDetail => {
      const from = typeof args.from === 'string' ? args.from : '';
      const to = typeof args.to === 'string' ? args.to : '';
      const filter = typeof args.filter === 'string' ? args.filter : 'all';
      const unbounded = !from && !to && filter === 'all';
      const desc = from || to ? `范围：${from || '不限'} 至 ${to || '不限'}` : `分组：${filter === 'all' ? '全部安排' : filter}`;
      return { scope: unbounded ? 'all' : 'bounded', description: desc };
    },
    async run(args, signal): Promise<LiteReviewPackage> {
      signal?.throwIfAborted();
      let from = '';
      if (args.from !== undefined) {
        if (typeof args.from !== 'string' || !isActionDay(args.from)) {
          throw new LiteToolError('日程起始日期 from 无效，请使用存在的 YYYY-MM-DD 日期。');
        }
        from = args.from;
      }
      let to = '';
      if (args.to !== undefined) {
        if (typeof args.to !== 'string' || !isActionDay(args.to)) {
          throw new LiteToolError('日程截止日期 to 无效，请使用存在的 YYYY-MM-DD 日期。');
        }
        to = args.to;
      }
      if (from && to && from > to) {
        throw new LiteToolError('日程起始日期 from 不能晚于截止日期 to。');
      }

      const rawFilter = args.filter;
      const filter: PlanFilter =
        rawFilter === 'all' ||
        rawFilter === 'today' ||
        rawFilter === 'upcoming' ||
        rawFilter === 'undated' ||
        rawFilter === 'overdue'
          ? rawFilter
          : 'all';

      const terms = [
        ...new Set(
          (Array.isArray(args.terms) ? args.terms : [])
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean),
        ),
      ];

      const selectPlans = async (sig?: AbortSignal) => {
        sig?.throwIfAborted();
        const all = await listAssistantPlans();
        const matched = all.filter((p) => {
          if ((from || to) && !p.date) return false;
          if (from && p.date < from) return false;
          if (to && p.date > to) return false;
          if (terms.length) {
            const hay = [p.title, p.note, p.date, formatPlanDate(p.date, ctx.today)].join(' ').toLowerCase();
            if (!terms.some((t) => hay.includes(t))) return false;
          }
          return true;
        });
        const { counts, groups } = groupAssistantPlans(matched, ctx.today);
        const visibleGroups = filter === 'all' ? groups : groups.filter((g) => g.key === filter);
        const selected: Array<{ bucket: PlanBucket; bucketLabel: string; plan: AssistantPlan }> = [];
        for (const g of visibleGroups) {
          for (const p of g.items) {
            selected.push({ bucket: g.key, bucketLabel: planBucketLabels.get(g.key)!, plan: p });
          }
        }
        return { counts, selected };
      };

      const { counts, selected } = await selectPlans(signal);
      const snapshot = JSON.stringify(selected);
      const verify = async (sig?: AbortSignal) => {
        const current = await selectPlans(sig);
        if (JSON.stringify(current.selected) !== snapshot) {
          throw new Error('安排清单已变化，请重新查询');
        }
      };

      const itemsWithNote = selected.slice(0, 50).map(({ bucket, bucketLabel, plan }, idx) => {
        const cleanNote = plan.note.replace(/\s+/g, ' ').trim();
        const note = cleanNote.length > 300 ? `${cleanNote.slice(0, 300)}…` : cleanNote;
        return {
          n: idx + 1,
          bucket,
          bucketLabel,
          title: plan.title,
          date: plan.date,
          dateLabel: formatPlanDate(plan.date, ctx.today),
          ...(note ? { note } : {}),
          source: plan.sessionKey === MANUAL_PLAN_SESSION ? '手动创建' : '来自聊天',
        };
      });
      const itemsMinimal = itemsWithNote.map(({ note: _note, ...rest }) => rest);
      const hasNotes = itemsWithNote.some((it) => !!it.note);
      const omitted = selected.length - itemsWithNote.length;

      const summaryPayload = {
        today: ctx.today,
        filter,
        total: selected.length,
        counts,
        items: itemsMinimal,
        omitted,
      };
      const detailPayload = {
        today: ctx.today,
        filter,
        total: selected.length,
        counts,
        items: itemsWithNote,
        omitted,
      };

      const lines = itemsWithNote.map(
        (it) => `${it.n}. [${it.bucketLabel}] ${it.dateLabel} · ${it.title}${it.note ? `（${it.note}）` : ''}`,
      );
      if (omitted > 0) lines.push(`另有 ${omitted} 条未展示，可缩小分组或日期范围查询。`);
      const local = lines.length ? lines.join('\n') : '当前没有匹配的安排。';

      const record: TaskData = {
        label: '我的安排',
        sourceIds: ['plans'],
        ...(from && to ? { period: { from, to } } : {}),
        local,
        payload: detailPayload,
        verify,
      };
      ctx.records.push(record);
      ctx.onObservation?.({ sourceKey: 'plans', label: '我的安排', verify });

      const options: LiteReviewOption[] = [
        {
          id: 'summary',
          label: '标题、日期与分组',
          acceptLabel: itemsMinimal.length === 0 ? '告知模型无安排' : '发送清单',
          fieldSummary:
            itemsMinimal.length === 0
              ? '我的安排：当前没有匹配的安排（0 条）'
              : `我的安排（共 ${itemsMinimal.length} 项）：含标题、日期与分组，不含备注正文`,
          payload: summaryPayload,
          hasSensitiveDetail: itemsMinimal.length > 0,
        },
      ];
      if (hasNotes) {
        options.push({
          id: 'detail',
          label: '含备注正文',
          acceptLabel: '发送含备注清单',
          fieldSummary: `我的安排（共 ${itemsWithNote.length} 项）：含标题、日期、分组与备注正文`,
          payload: detailPayload,
          detailCount: itemsWithNote.length,
          hasSensitiveDetail: true,
        });
      }

      return {
        __liteReview: true,
        toolName: 'query_plans',
        label: '我的安排',
        sourceKeys: ['plans'],
        record,
        localText: local,
        periods: [{ source: 'plans', from: from || 'all', to: to || ctx.today }],
        options,
        onApproved: (chosen) => {
          ctx.onDelivery?.({
            label: '我的安排',
            life: {},
            level: chosen.id,
            phase: 'confirmed',
            ...(chosen.detailCount ? { detailCount: chosen.detailCount } : {}),
            destination: formattedTarget,
          });
        },
        onLocalOnly: () => {
          ctx.onDelivery?.({
            label: '我的安排',
            level: 'local',
            phase: 'local-only',
          });
        },
      };
    },
  };

  const queryHabits: LiteTool = {
    schema: {
      type: 'function',
      function: {
        name: 'query_habits',
        description: '按打卡天数与日期列出习惯打卡记录（只读），未指定习惯名时 terms 填空数组。',
        parameters: {
          type: 'object',
          required: ['from', 'to', 'terms'],
          additionalProperties: false,
          properties: {
            from: { type: 'string', description: 'YYYY-MM-DD 或 all' },
            to: { type: 'string', description: '截止日 YYYY-MM-DD' },
            order: { type: 'string', enum: ['asc', 'desc'], description: '按打卡天数升序或降序，默认降序' },
            terms: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 32 } },
          },
        },
      },
    },
    sources: () => ['habits'],
    describeRead: (args): LiteReadDetail => {
      const from = typeof args.from === 'string' ? args.from : 'all';
      const to = typeof args.to === 'string' ? args.to : ctx.today;
      const terms = Array.isArray(args.terms) ? args.terms.filter((t): t is string => typeof t === 'string' && !!t.trim()) : [];
      const termPart = terms.length ? `（${terms.slice(0, 4).join('、')}）` : '';
      return {
        scope: from === 'all' ? 'all' : 'bounded',
        periods: [{ from, to }],
        description: `范围：${formatDateSpan(from, to)}${termPart}`,
      };
    },
    async run(args, signal): Promise<LiteReviewPackage> {
      const record = await readTaskData(
        'query_habits',
        args,
        { today: ctx.today, question: ctx.question, context: [] },
        ctx.destination,
        signal,
      );
      ctx.records.push(record);
      ctx.onObservation?.({ sourceKey: 'habits', label: record.label, verify: record.verify });
      const base = record.payload as {
        items: Array<{ name: string; days: number; first?: string; latest?: string }>;
        omitted: number;
      };
      const from = String(args.from);
      const to = String(args.to);
      const datesByName = new Map<string, string[]>();
      let totalDates = 0;
      await db.transaction('r', [db.habits, db.habitChecks], async () => {
        const habits = await db.habits.toArray();
        for (const item of base.items) {
          const habit = habits.find((h) => h.name === item.name);
          if (!habit) continue;
          const checks = await db.habitChecks
            .where('[habitId+day]')
            .between([habit.id, from === 'all' ? '' : from], [habit.id, to], true, true)
            .toArray();
          const uniqueDays = [...new Set(checks.map((c) => c.day))].sort();
          datesByName.set(item.name, uniqueDays);
          totalDates += Math.min(uniqueDays.length, 90);
        }
      });

      // 默认发送「名称 + 天数 + 首末日期」（不含逐日日期）；逐日日期仅在用户主动切换时发送。
      const summaryPayload = {
        items: base.items.map(({ name, days, first, latest }) => ({
          name,
          days,
          ...(first ? { first } : {}),
          ...(latest ? { latest } : {}),
        })),
        omitted: base.omitted,
      };
      const detailPayload = {
        items: base.items.map((item) => {
          const allDates = datesByName.get(item.name) ?? [];
          const dates = allDates.slice(0, 90);
          return {
            ...item,
            dates,
            ...(allDates.length > dates.length ? { datesOmitted: allDates.length - dates.length } : {}),
          };
        }),
        omitted: base.omitted,
      };

      const periodText = formatDateSpan(from, to);
      const options: LiteReviewOption[] = [
        {
          id: 'summary',
          label: '名称、天数与首末日期',
          acceptLabel: base.items.length === 0 ? '告知模型无打卡' : '发送汇总',
          fieldSummary:
            base.items.length === 0
              ? `习惯打卡（${periodText}）：未找到匹配习惯（0 项）`
              : `习惯打卡（${periodText}，共 ${base.items.length} 项）：含名称、天数与首末日期，不含逐日日期`,
          payload: summaryPayload,
          hasSensitiveDetail: false,
        },
      ];
      if (totalDates > 0) {
        options.push({
          id: 'detail',
          label: `含逐日日期（共 ${totalDates} 天）`,
          acceptLabel: '发送含日期明细',
          fieldSummary: `习惯打卡（${periodText}，共 ${base.items.length} 项）：含名称、天数与逐日打卡日期（共 ${totalDates} 天）`,
          payload: detailPayload,
          detailCount: totalDates,
          hasSensitiveDetail: true,
        });
      }

      const deliveryLabel = `习惯打卡（${periodText}）`;
      return {
        __liteReview: true,
        toolName: 'query_habits',
        label: '习惯打卡',
        sourceKeys: ['habits'],
        record,
        localText: record.local,
        periods: [{ source: 'habits', from, to }],
        options,
        onApproved: (chosen) => {
          ctx.onDelivery?.({
            label: deliveryLabel,
            life: {},
            level: chosen.id,
            phase: 'confirmed',
            ...(chosen.detailCount ? { detailCount: chosen.detailCount } : {}),
            destination: formattedTarget,
          });
        },
        onLocalOnly: () => {
          ctx.onDelivery?.({
            label: deliveryLabel,
            level: 'local',
            phase: 'local-only',
          });
        },
      };
    },
  };

  const queryRecords: LiteTool = {
    schema: recordTool,
    sources: () => ['ledger', 'diary', 'habits'],
    describeRead: (args): LiteReadDetail => {
      const from = typeof args.from === 'string' ? args.from : 'all';
      const to = typeof args.to === 'string' ? args.to : ctx.today;
      return {
        scope: from === 'all' ? 'all' : 'bounded',
        periods: [{ from, to }],
        description: `范围：${formatDateSpan(from, to)}（跨账单、日记与打卡汇总）`,
      };
    },
    async run(args, signal): Promise<LiteReviewPackage> {
      const record = await readTaskData(
        'query_records',
        args,
        { today: ctx.today, question: ctx.question, context: [] },
        ctx.destination,
        signal,
      );
      ctx.records.push(record);
      for (const src of ['ledger', 'diary', 'habits'] as const) {
        ctx.onObservation?.({ sourceKey: src, label: record.label, verify: record.verify });
      }
      const review = record.ledger!;
      const plan = review.plans[0];
      const result = review.results[0];
      const end = new Date(plan.to + 'T00:00:00');
      end.setDate(end.getDate() + 1);
      const fromMs = plan.from === 'all' ? Number.MIN_SAFE_INTEGER : +new Date(plan.from + 'T00:00:00');
      const life = await matchingLifeDays(plan, { from: fromMs, to: +end }, signal);
      const ledgerDates = await (async () => {
        const activeRows = result.rows.filter((r) => r.kind !== '支出退款' && r.kind !== '收入冲回');
        if (result.rows.length === result.totalRows) return new Set(activeRows.map((r) => r.date));
        const ids = activeRows.map((r) => r.id);
        const rows = await db.entries.bulkGet(ids);
        return new Set(rows.filter((e): e is NonNullable<typeof e> => !!e && !e.refundFlag).map((e) => dayKey(e.occurredAt)));
      })();
      const unionDates = new Set([...ledgerDates, ...life.habit, ...life.diary]);
      const summary = sanitizeLedgerSummary(result.summary, plan.types, new Set());
      const summaryPayload = {
        from: plan.from,
        to: plan.to,
        ...summary,
        distinctActivityDays: unionDates.size,
      };
      const periodText = formatDateSpan(plan.from, plan.to);
      const deliveryLabel = `活动与消费（${periodText}）`;
      return {
        __liteReview: true,
        toolName: 'query_records',
        label: '活动与消费',
        sourceKeys: ['ledger', 'diary', 'habits'],
        record,
        localText: record.local,
        periods: (['ledger', 'diary', 'habits'] as const).map((source) => ({ source, from: plan.from, to: plan.to })),
        options: [
          {
            id: 'summary',
            label: '仅发送汇总',
            acceptLabel: '发送汇总',
            fieldSummary: `活动与消费汇总（${periodText}）：仅净支出、笔数与活动天数，不含逐笔明细或日记正文`,
            payload: summaryPayload,
            hasSensitiveDetail: false,
          },
        ],
        onApproved: () => {
          const delivery: DeliveryRecord = {
            label: deliveryLabel,
            level: 'summary',
            phase: 'confirmed',
            destination: formattedTarget,
          };
          review.delivery = delivery;
          ctx.onDelivery?.(delivery);
        },
        onLocalOnly: () => {
          const delivery: DeliveryRecord = {
            label: deliveryLabel,
            level: 'local',
            phase: 'local-only',
          };
          review.delivery = delivery;
          ctx.onDelivery?.(delivery);
        },
      };
    },
  };

  return { queryLife, queryPlans, queryHabits, queryRecords };
}
