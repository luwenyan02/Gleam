import { isActionDay, parseActionProposal, proposalSchema, type ActionProposal } from '../actionProposal';
import { PLAN_BUCKETS, formatPlanDate, groupAssistantPlans, type PlanBucket, type PlanFilter } from '../assistantPlanGroups';
import { webSearchEndpoint } from '../chatWebSearch';
import { MANUAL_PLAN_SESSION, listAssistantPlans, type AssistantPlan } from '../repo/assistantActionRepo';
import { db } from '../db';
import { clueText, evidenceLimitMessage } from '../ledgerEvidence';
import { taskQueryTool } from '../ledgerPlan';
import { lifeTool } from '../lifeSearchPlan';
import { searchBlocked } from '../outbound';
import { copiesPrivateText } from '../repo/agentFacts';
import { AiConfigError, requestAiChat } from '../repo/aiRepo';
import type { LifeSource as LifeSearchSource } from '../repo/lifeEvidence';
import { recordTool } from '../recordPlan';
import { dayKey } from '../repo/entryRepo';
import { recheck, trialFor, type TrialEdit } from '../repo/ledgerRecheck';
import type { QueryReview } from '../repo/ledgerPlanner';
import { matchingLifeDays } from '../repo/recordDays';
import { enrichLifeTaskPayload, readTaskData, type TaskData } from '../repo/taskData';
import type { Destination } from '../repo/readPlanner';
import { isStructuredReply } from '../taskPresentation';
import type { ChatWebSearch, Entry } from '../types';
import { LiteToolError, type LiteSource, type LiteTool } from './loop';

export interface LiteTrialExcludedItem {
  n: number;
  amountFen: number;
  note: string;
}

export interface LiteTrialLinkedItem {
  n: number;
  amountFen: number;
  linkedToN?: number;
  note: string;
}

export interface LiteTrialSnapshot {
  ref: string;
  group: number;
  changed: boolean;
  excluded: LiteTrialExcludedItem[];
  linkedRefundsExcluded: LiteTrialLinkedItem[];
  totalFen: number;
  originalTotalFen: number;
  review: QueryReview;
}

export interface ToolsContext {
  today: string;
  question: string;
  destination: Destination;
  autoRecall: boolean;
  allowedSources?: readonly LiteSource[];
  memory?: string;
  privateRecords?: readonly TaskData[];
  check?: () => Promise<void>;
  onSearch?: (state: ChatWebSearch) => void;
  searchFn?: (query: string, signal: AbortSignal, onSearch: (state: ChatWebSearch) => void) => Promise<string>;
  latestSearch?: ChatWebSearch;
  turnCursor: number;
  ledgerRefs: Map<string, { review: QueryReview; createdTurnCursor: number; originalRecord: TaskData }>;
  nextRef: () => string;
  records: TaskData[];
  turnStartRemoved: Map<string, Set<number>>;
  turnTrials: Map<string, LiteTrialSnapshot>;
  onObservation?: (info: { sourceKey: string; label: string; verify: (signal?: AbortSignal) => Promise<void> }) => void;
  onProposal?: (proposal: ActionProposal) => void;
}

export function canUseLiteWebSearch(opts: {
  question: string;
  destination: Destination;
  allowedSources?: readonly LiteSource[];
}): boolean {
  if (opts.allowedSources?.length) return false;
  if (searchBlocked(opts.question)) return false;
  return !!webSearchEndpoint(opts.destination.baseUrl, opts.destination.model);
}

export function createToolsContext(options: {
  today: string;
  question: string;
  destination: Destination;
  autoRecall?: boolean;
  allowedSources?: readonly LiteSource[];
  memory?: string;
  privateRecords?: readonly TaskData[];
  check?: () => Promise<void>;
  onSearch?: (state: ChatWebSearch) => void;
  searchFn?: ToolsContext['searchFn'];
  ledgerRefs?: ToolsContext['ledgerRefs'];
  nextRef?: () => string;
  turnCursor?: number;
  onObservation?: ToolsContext['onObservation'];
  onProposal?: ToolsContext['onProposal'];
}): ToolsContext {
  let seq = 0;
  return {
    today: options.today,
    question: options.question,
    destination: options.destination,
    autoRecall: options.autoRecall ?? true,
    ...(options.allowedSources?.length ? { allowedSources: [...options.allowedSources] } : {}),
    ...(options.memory ? { memory: options.memory } : {}),
    ...(options.privateRecords?.length ? { privateRecords: [...options.privateRecords] } : {}),
    ...(options.check ? { check: options.check } : {}),
    ...(options.onSearch ? { onSearch: options.onSearch } : {}),
    ...(options.searchFn ? { searchFn: options.searchFn } : {}),
    turnCursor: options.turnCursor ?? 0,
    ledgerRefs: options.ledgerRefs ?? new Map(),
    nextRef: options.nextRef ?? (() => `L${++seq}`),
    records: [],
    turnStartRemoved: new Map(),
    turnTrials: new Map(),
    onObservation: options.onObservation,
    onProposal: options.onProposal,
  };
}

function sameSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function sanitizeLedgerSummary(
  summary: QueryReview['results'][number]['summary'],
  types: readonly string[],
  statistics: ReadonlySet<string>,
) {
  const {
    largestFen,
    smallestFen,
    averageFen,
    first,
    latest,
    averageGapDays,
    groups,
    ...rest
  } = summary;
  const pickTypes = (obj: object) =>
    Object.fromEntries(
      Object.entries(obj).filter(([key, value]) => {
        const typeKey = types.find((t) => key === `${t}Fen` || key === `${t}Count`);
        return typeKey || value !== 0 || !/(Fen|Count)$/.test(key);
      }),
    );
  return {
    ...pickTypes(rest),
    ...(groups ? { groups: groups.map(pickTypes) } : {}),
    ...(statistics.has('extremes') ? { largestFen, smallestFen } : {}),
    ...(statistics.has('mean') ? { averageFen } : {}),
    ...(statistics.has('timing') ? { first, latest, averageGapDays } : {}),
  };
}

function groupText(value: string, empty: string): string {
  if (!value) return empty;
  let depth = 0;
  while (value[depth] === '「' && value.at(-depth - 1) === '」') depth++;
  return value.slice(depth, value.length - depth) === empty ? `「${value}」` : value;
}

function resolveExpenseGroupLabel(
  row: QueryReview['results'][number]['rows'][number],
  raw: Entry | undefined,
  groupBy: QueryReview['plans'][number]['groupBy'],
  accountById: ReadonlyMap<number, string>,
  categoryById: ReadonlyMap<number, { name: string; parentId?: number }>,
  merchantById: ReadonlyMap<number, string>,
): string {
  if (groupBy === 'day') return row.date;
  if (groupBy === 'month') return row.date.slice(0, 7);
  if (groupBy === 'year') return row.date.slice(0, 4);
  if (groupBy === 'weekday') {
    const at = raw?.occurredAt ?? +new Date(`${row.date}T00:00:00`);
    return `周${'日一二三四五六'[new Date(at).getDay()]}`;
  }
  if (groupBy === 'type') return row.kind;
  if (groupBy === 'note') return groupText(raw?.note?.trim() ?? '', '无备注');
  if (groupBy === 'category') {
    const cat = raw?.categoryId != null ? categoryById.get(raw.categoryId) : undefined;
    const parent = cat?.parentId != null ? categoryById.get(cat.parentId) : undefined;
    return groupText([cat?.name ?? '', parent?.name ?? ''].filter(Boolean).join(' / '), '未指定');
  }
  if (groupBy === 'merchant') {
    return groupText((raw?.merchantId != null ? merchantById.get(raw.merchantId) : '') ?? '', '未指定');
  }
  if (groupBy === 'account') {
    const names = [raw?.accountId, raw?.fromAccountId, raw?.toAccountId]
      .map((id) => (id != null ? accountById.get(id) ?? '' : ''))
      .filter(Boolean);
    return groupText(names.join(' → '), '未指定');
  }
  return '';
}

async function projectLedgerGroup(
  review: QueryReview,
  groupIndex: number,
  statistics: ReadonlySet<string>,
) {
  const plan = review.plans[groupIndex];
  const result = review.results[groupIndex];
  const summary = sanitizeLedgerSummary(result.summary, plan.types, statistics);
  if (!result.summary.matched) {
    return {
      group: groupIndex + 1,
      status: 'empty',
      from: plan.from,
      to: plan.to,
      summary,
      rows: [],
    };
  }
  const detailOverLimit = plan.analysis === 'detail' ? evidenceLimitMessage({ ...review, plans: [plan], results: [result] }, 'detail') : '';
  const hasCompleteRows = result.rows.length === result.totalRows;
  const showRows = !detailOverLimit && (result.totalRows <= 50 || (plan.analysis === 'detail' && hasCompleteRows));

  if (!hasCompleteRows) {
    const enhancedSummary = {
      ...summary,
      ...(result.summary.refundFen > 0
        ? { expenseNote: 'expenseFen 已扣除关联退款与已冲抵报销，本身就是净支出，切勿再减去 refundFen' }
        : {}),
    };
    return {
      group: groupIndex + 1,
      summary: enhancedSummary,
      omitted: detailOverLimit || `共 ${result.totalRows} 笔流水，请缩小日期或关键词范围查看逐笔行号`,
      totalRows: result.totalRows,
    };
  }

  const ids = result.rows.map((r) => r.id);
  const [entries, accounts, categories, merchants] = await db.transaction(
    'r',
    [db.entries, db.accounts, db.categories, db.merchants],
    async () => [
      await db.entries.bulkGet(ids),
      await db.accounts.toArray(),
      plan.groupBy === 'category' ? await db.categories.toArray() : [],
      plan.groupBy === 'merchant' ? await db.merchants.toArray() : [],
    ],
  );
  const accountById = new Map(accounts.map((a) => [a.id, a.name]));
  const categoryById = new Map(categories.map((c) => [c.id, { name: c.name, parentId: c.parentId }]));
  const merchantById = new Map(merchants.map((m) => [m.id, m.name]));
  const accountNames = accounts.map((a) => a.name);
  const rowIndexById = new Map<number, number>();
  result.rows.forEach((r, idx) => {
    if (r.kind !== '支出退款' && r.kind !== '收入冲回') rowIndexById.set(r.id, idx + 1);
  });

  const refundByTargetRow = new Map<number, number>();
  const groupGrossByLabel = new Map<string, number>();
  const groupOffsetByLabel = new Map<string, number>();
  let grossExpenseFen = 0;
  let reimbursedOffsetFen = 0;
  const rows = result.rows.map((row, idx) => {
    const raw = entries[idx];
    const isRefund = !!raw?.refundFlag || row.kind === '支出退款' || row.kind === '收入冲回';
    const safeNote = raw?.note ? clueText(raw.note, accountNames) : undefined;
    const refundTarget = raw?.refundFlag && raw.refundOfEntryId != null
      ? rowIndexById.get(raw.refundOfEntryId)
      : row.linkedTo != null
      ? row.linkedTo + 1
      : undefined;
    const offsetFen =
      !isRefund && row.kind === '支出' && result.summary.reimburseMode === 'offset' && raw?.reimburseStatus === 'done'
        ? raw.reimbursedAmount ?? 0
        : 0;
    if (isRefund && refundTarget != null) {
      refundByTargetRow.set(refundTarget, (refundByTargetRow.get(refundTarget) ?? 0) + row.amount);
    } else if (!isRefund && row.kind === '支出') {
      grossExpenseFen += row.amount;
      if (offsetFen > 0) reimbursedOffsetFen += offsetFen;
      if (plan.groupBy !== 'none') {
        const label = resolveExpenseGroupLabel(row, raw, plan.groupBy, accountById, categoryById, merchantById);
        groupGrossByLabel.set(label, (groupGrossByLabel.get(label) ?? 0) + row.amount);
        if (offsetFen > 0) groupOffsetByLabel.set(label, (groupOffsetByLabel.get(label) ?? 0) + offsetFen);
      }
    }
    return {
      n: idx + 1,
      date: row.date,
      kind: row.kind,
      amountFen: isRefund ? -row.amount : row.amount,
      ...(row.clue.category ? { category: row.clue.category } : {}),
      ...(row.clue.merchant ? { merchant: row.clue.merchant } : {}),
      note: safeNote || row.label,
      ...(refundTarget != null ? { linkedRefundOf: refundTarget } : {}),
      ...(row.netFen !== undefined ? { netFen: row.netFen } : {}),
      _offsetFen: offsetFen,
    };
  });

  let anyGroupAdjusted = false;
  const rawGroups = (summary as { groups?: Array<Record<string, unknown>> }).groups;
  const enhancedGroups = Array.isArray(rawGroups)
    ? rawGroups.map((g) => {
        const keyStr = String(g.key ?? '');
        const label = result.labels[keyStr] ?? keyStr;
        const gGross = groupGrossByLabel.get(label) ?? 0;
        const gOffset = groupOffsetByLabel.get(label) ?? 0;
        const adjusted =
          plan.types.includes('expense') && gGross > 0 && typeof g.expenseFen === 'number' && gGross !== g.expenseFen;
        if (adjusted) anyGroupAdjusted = true;
        return {
          ...g,
          ...(adjusted ? { grossExpenseFen: gGross } : {}),
          ...(gOffset > 0 ? { reimbursedOffsetFen: gOffset } : {}),
        };
      })
    : undefined;

  const hasAdjustedExpense =
    plan.types.includes('expense') && grossExpenseFen > 0 && grossExpenseFen !== result.summary.expenseFen;
  const enhancedSummary = {
    ...summary,
    ...(enhancedGroups ? { groups: enhancedGroups } : {}),
    ...(hasAdjustedExpense ? { grossExpenseFen } : {}),
    ...(reimbursedOffsetFen > 0 ? { reimbursedOffsetFen } : {}),
    ...(result.summary.refundFen > 0 || hasAdjustedExpense || anyGroupAdjusted
      ? { expenseNote: 'expenseFen 已扣除关联退款与已冲抵报销，本身就是净支出，切勿再减去 refundFen' }
      : {}),
  };

  if (!showRows) {
    return {
      group: groupIndex + 1,
      summary: enhancedSummary,
      omitted: detailOverLimit || `共 ${result.totalRows} 笔流水，请缩小日期或关键词范围查看逐笔行号`,
      totalRows: result.totalRows,
    };
  }

  const projectedRows = rows.map(({ _offsetFen, ...item }) => {
    if (item.kind !== '支出' || item.netFen !== undefined) return item;
    const linkedRefund = refundByTargetRow.get(item.n) ?? 0;
    if (linkedRefund > 0 || _offsetFen > 0) {
      return { ...item, netFen: Math.max(0, item.amountFen - linkedRefund - _offsetFen) };
    }
    return item;
  });

  return { group: groupIndex + 1, summary: enhancedSummary, totalRows: result.totalRows, rows: projectedRows };
}

const SOURCE_LABELS: Record<LiteSource, string> = {
  ledger: '账单',
  diary: '日记',
  habits: '习惯打卡',
  wish: '心愿清单',
  memory: '个人记忆',
  plans: '我的安排',
};

export function createLiteTools(ctx: ToolsContext): LiteTool[] {
  const allowedSet = ctx.allowedSources?.length ? new Set<LiteSource>(ctx.allowedSources) : undefined;
  const queryLedger: LiteTool = {
    schema: taskQueryTool,
    sources: () => ['ledger'],
    async run(args, signal) {
      const record = await readTaskData(
        'query_ledger',
        args,
        { today: ctx.today, question: ctx.question, context: [] },
        ctx.destination,
        signal,
      );
      ctx.records.push(record);
      ctx.onObservation?.({ sourceKey: 'ledger', label: record.label, verify: record.verify });
      const review = record.ledger!;
      const ref = ctx.nextRef();
      ctx.ledgerRefs.set(ref, { review, createdTurnCursor: ctx.turnCursor, originalRecord: record });
      const stats = new Set<string>(Array.isArray(args.statistics) ? args.statistics.filter((x): x is string => typeof x === 'string') : []);
      const groups = await Promise.all(review.results.map((_, i) => projectLedgerGroup(review, i, stats)));
      return { ref, groups };
    },
  };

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
    async run(args, signal) {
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
      return {
        ...enriched,
        ...(memoryBlocked ? { memoryOff: true, note: '个人记忆自动使用已关闭，已跳过记忆仅检索其余来源。' } : {}),
      };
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
    async run(args, signal) {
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

      const items = selected.slice(0, 50).map(({ bucket, bucketLabel, plan }, idx) => {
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
      const omitted = selected.length - items.length;
      const payload = {
        today: ctx.today,
        filter,
        total: selected.length,
        counts,
        items,
        omitted,
      };

      const lines = items.map(
        (it) =>
          `${it.n}. [${it.bucketLabel}] ${it.dateLabel} · ${it.title}${it.note ? `（${it.note}）` : ''}`,
      );
      if (omitted > 0) lines.push(`另有 ${omitted} 条未展示，可缩小分组或日期范围查询。`);
      const local = lines.length ? lines.join('\n') : '当前没有匹配的安排。';

      ctx.records.push({
        label: '我的安排',
        sourceIds: ['plans'],
        ...(from && to ? { period: { from, to } } : {}),
        local,
        payload,
        verify,
      });
      ctx.onObservation?.({ sourceKey: 'plans', label: '我的安排', verify });
      return payload;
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
    async run(args, signal) {
      const record = await readTaskData(
        'query_habits',
        args,
        { today: ctx.today, question: ctx.question, context: [] },
        ctx.destination,
        signal,
      );
      ctx.records.push(record);
      ctx.onObservation?.({ sourceKey: 'habits', label: record.label, verify: record.verify });
      const base = record.payload as { items: Array<{ name: string; days: number; first?: string; latest?: string }>; omitted: number };
      const from = String(args.from);
      const to = String(args.to);
      const datesByName = new Map<string, string[]>();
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
        }
      });
      return {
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
    },
  };

  const queryRecords: LiteTool = {
    schema: recordTool,
    sources: () => ['ledger', 'diary', 'habits'],
    async run(args, signal) {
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
      return {
        from: plan.from,
        to: plan.to,
        ...summary,
        distinctActivityDays: unionDates.size,
      };
    },
  };

  const ledgerTrial: LiteTool = {
    schema: {
      type: 'function',
      function: {
        name: 'ledger_trial',
        description: '对已查询账单 ref（如 L1）进行本机试算：查看、排除或恢复指定 1-based 行号，不改变原账。每次均返回完整当前状态与合计。',
        parameters: {
          type: 'object',
          required: ['ref', 'op'],
          additionalProperties: false,
          properties: {
            ref: { type: 'string', minLength: 1, maxLength: 16, description: '账单引用编号，如 L1' },
            op: { type: 'string', enum: ['inspect', 'exclude', 'restore', 'reset'] },
            group: { type: 'integer', minimum: 1, description: '1-based 组号；多组查询时必填' },
            rows: {
              type: 'array',
              minItems: 1,
              maxItems: 200,
              uniqueItems: true,
              items: { type: 'integer', minimum: 1 },
              description: '要排除或恢复的 1-based 行号列表；inspect 和 reset 时省略',
            },
          },
        },
      },
    },
    sources: () => [],
    async run(args, signal) {
      const ref = String(args.ref ?? '');
      const op = args.op as 'inspect' | 'exclude' | 'restore' | 'reset';
      const entry = ctx.ledgerRefs.get(ref);
      if (!entry) throw new LiteToolError(`未找到账单引用 ${ref}，请先调用 query_ledger 查询。`);

      const currentReview = entry.review;
      const groupCount = currentReview.results.length;
      const rawGroup = args.group as number | undefined;
      if (groupCount > 1 && rawGroup === undefined) {
        throw new LiteToolError(`引用 ${ref} 包含 ${groupCount} 组查询，请指定 1-based 组号 group。`);
      }
      const g = rawGroup ?? 1;
      if (!Number.isSafeInteger(g) || g < 1 || g > groupCount) {
        throw new LiteToolError(`组号无效：${String(rawGroup)}，有效范围为 1 至 ${groupCount}。`);
      }
      const groupIdx = g - 1;
      const groupTotalRows = (trialFor(currentReview)?.original ?? currentReview).results[groupIdx]?.totalRows ?? 0;

      const rawRows = args.rows as number[] | undefined;
      if ((op === 'inspect' || op === 'reset') && rawRows !== undefined) {
        throw new LiteToolError(`${op} 操作不需要传 rows 参数。`);
      }
      if (op === 'exclude' || op === 'restore') {
        if (!Array.isArray(rawRows) || !rawRows.length) {
          throw new LiteToolError(`${op} 操作必须提供至少一个 1-based 行号 rows。`);
        }
        if (rawRows.some((n) => !Number.isSafeInteger(n) || n < 1 || n > groupTotalRows)) {
          throw new LiteToolError(`行号越界，本组有效行号为 1 至 ${groupTotalRows}。`);
        }
      }

      const key = `${ref}:${g}`;
      const prevRemoved = new Set(trialFor(currentReview)?.removed ?? []);
      if (!ctx.turnStartRemoved.has(key)) ctx.turnStartRemoved.set(key, new Set(prevRemoved));

      const edit: TrialEdit =
        op === 'inspect' || op === 'reset'
          ? { op }
          : { op, group: groupIdx, indices: rawRows!.map((n) => n - 1) };

      let nextReview: QueryReview;
      try {
        nextReview = await recheck(currentReview, edit, signal);
      } catch (err) {
        throw new LiteToolError(err instanceof Error ? err.message : '账本或查询条件已变化，请重新查询');
      }

      ctx.ledgerRefs.set(ref, { ...entry, review: nextReview });
      const trial = trialFor(nextReview)!;
      const afterRemoved = trial.removed;
      const changed = !sameSet(prevRemoved, afterRemoved);
      const turnChanged = !sameSet(ctx.turnStartRemoved.get(key)!, afterRemoved);

      const lines = trial.rows[groupIdx] ?? [];
      const rowNumById = new Map<number, number>();
      lines.forEach((line, idx) => {
        if (line.origin === line.id) rowNumById.set(line.id, idx + 1);
      });

      const excluded: LiteTrialExcludedItem[] = [];
      const linkedRefundsExcluded: LiteTrialLinkedItem[] = [];
      const remainingRows: Array<{ n: number; date: string; amountFen: number; note: string }> = [];

      lines.forEach((line, idx) => {
        const n = idx + 1;
        const isRefund = line.kind === '支出退款' || line.kind === '收入冲回';
        const signedFen = isRefund ? -line.amount : line.amount;
        if (line.excluded) {
          if (line.origin === line.id) excluded.push({ n, amountFen: signedFen, note: line.label });
          else linkedRefundsExcluded.push({ n, amountFen: signedFen, linkedToN: rowNumById.get(line.origin), note: line.label });
        } else {
          remainingRows.push({ n, date: line.date, amountFen: signedFen, note: line.label });
        }
      });

      const planTypes = nextReview.plans[groupIdx]?.types ?? ['expense'];
      const pickTrialTotalFen = (summary: QueryReview['results'][number]['summary']): number => {
        if (planTypes.includes('expense')) return summary.expenseFen;
        if (planTypes.includes('income')) return summary.incomeFen;
        if (planTypes.includes('transfer')) return summary.transferFen;
        if (planTypes.includes('loan')) return summary.loanFen ?? 0;
        if (planTypes.includes('refund')) return summary.refundFen;
        if (planTypes.includes('reimbursement')) return summary.reimbursementFen ?? summary.incomeFen;
        return summary.expenseFen;
      };
      const totalFen = pickTrialTotalFen(nextReview.results[groupIdx].summary);
      const originalTotalFen = pickTrialTotalFen(trial.original.results[groupIdx].summary);

      ctx.turnTrials.set(key, {
        ref,
        group: g,
        changed: turnChanged,
        excluded,
        linkedRefundsExcluded,
        totalFen,
        originalTotalFen,
        review: nextReview,
      });

      return {
        ref,
        group: g,
        op,
        changed,
        excluded,
        linkedRefundsExcluded,
        totalFen,
        originalTotalFen,
        remainingRows,
      };
    },
  };

  const draftAction: LiteTool = {
    schema: {
      ...proposalSchema,
      function: {
        ...proposalSchema.function,
        name: 'draft_action',
      },
    },
    sources: () => [],
    async run(args) {
      let proposal: ActionProposal;
      try {
        proposal = parseActionProposal(args);
      } catch (err) {
        throw new LiteToolError(err instanceof Error ? err.message : '代办草稿参数无效');
      }
      ctx.onProposal?.(proposal);
      return { drafted: true, proposal };
    },
  };

  const copiesLitePrivateText = (query: string, records: readonly TaskData[]): boolean => {
    const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\ufeff]/gu, '');
    const q = norm(query);
    if (!q) return false;
    const userQ = norm(ctx.question);
    const leaked = (raw: unknown): boolean => {
      if (typeof raw !== 'string') return false;
      const frag = norm(raw);
      return frag.length >= 6 && !userQ.includes(frag) && q.includes(frag);
    };
    for (const r of records) {
      if (r.life?.result?.rows) {
        for (const row of r.life.result.rows) {
          if (leaked(row.title) || leaked(row.detail)) return true;
        }
      }
      if (r.ledger?.results) {
        for (const res of r.ledger.results) {
          for (const row of res.rows ?? []) {
            if (leaked(row.clue?.snippet) || leaked(row.label)) return true;
          }
        }
      }
      if (r.sourceIds?.includes('plans') && r.payload && typeof r.payload === 'object') {
        const items = (r.payload as { items?: Array<{ title?: unknown; note?: unknown }> }).items;
        if (Array.isArray(items)) {
          for (const item of items) {
            if (leaked(item?.note) || leaked(item?.title)) return true;
          }
        }
      }
    }
    return false;
  };

  const webSearch: LiteTool = {
    schema: {
      type: 'function',
      function: {
        name: 'web_search',
        description:
          '联网检索公开实时信息（如天气、新闻、百科、公开票价/路线等）。仅填写简洁的公开检索词，严禁包含账单、日记、个人记忆或任何本机隐私原文。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['query'],
          properties: {
            query: {
              type: 'string',
              minLength: 1,
              maxLength: 600,
              description: '公开检索词（必要时包含城市、日期或主题，不含任何个人隐私内容）',
            },
          },
        },
      },
    },
    sources: () => [],
    async run(args, signal) {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query || query.length > 600) {
        throw new LiteToolError('搜索条件无效，请提供简洁的公开检索词。');
      }
      const allPrivate: TaskData[] = [...(ctx.privateRecords ?? []), ...ctx.records];
      if (copiesPrivateText(query, ctx.memory, allPrivate) || copiesLitePrivateText(query, allPrivate)) {
        throw new LiteToolError('检索词包含本机私人原文，已阻止联网发送。请改用不含个人隐私的公开检索词。');
      }

      let state: ChatWebSearch | undefined;
      const handleSearch = (next: ChatWebSearch) => {
        state = structuredClone(next);
        ctx.latestSearch = state;
        ctx.onSearch?.(state);
      };

      let text: string;
      try {
        text = ctx.searchFn
          ? await ctx.searchFn(query, signal, handleSearch)
          : await requestAiChat({
              expectedDestination: ctx.destination,
              signal,
              privateContent: true,
              requireComplete: true,
              beforeSend: ctx.check,
              searchRequired: true,
              onSearch: handleSearch,
              messages: [{ role: 'user', content: query }],
            });
      } catch (err) {
        if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err;
        if (err instanceof AiConfigError) throw err;
        handleSearch({ status: 'failed', sources: [] });
        throw new LiteToolError(err instanceof Error && err.message ? err.message : '本次联网请求失败，请重试');
      }

      if (state?.status === 'searched' && text.trim() && !isStructuredReply(text)) {
        return {
          source: '联网检索',
          status: 'searched',
          content: text.slice(0, 6000),
          partial: text.length > 6000,
          sources: state.sources.map((s) => ({ title: s.title, url: s.url })),
        };
      }
      if (state?.status === 'unknown' && text.trim() && !isStructuredReply(text)) {
        return {
          source: '联网检索',
          status: 'unknown',
          content: text.slice(0, 6000),
          partial: text.length > 6000,
          note: '服务端未返回检索计数，请结合返回内容谨慎说明，切勿编造未返回的信息。',
        };
      }
      return {
        source: '联网检索',
        status: state?.status ?? 'not-used',
        searched: false,
        note: '本次未获得可核对的联网检索结果，请如实告知用户暂时无法核实实时信息，不要编造。',
      };
    },
  };

  const tools: LiteTool[] = [];
  if (!allowedSet || allowedSet.has('ledger')) tools.push(queryLedger);
  if (!allowedSet || allowedSet.has('diary') || allowedSet.has('wish') || allowedSet.has('memory')) {
    tools.push(queryLife);
  }
  if (!allowedSet || allowedSet.has('plans')) tools.push(queryPlans);
  if (!allowedSet || allowedSet.has('habits')) tools.push(queryHabits);
  if (!allowedSet || (['ledger', 'diary', 'habits'] as const).every((s) => allowedSet.has(s))) {
    tools.push(queryRecords);
  }
  if (!allowedSet || allowedSet.has('ledger')) tools.push(ledgerTrial);
  tools.push(draftAction);
  if (canUseLiteWebSearch(ctx)) tools.push(webSearch);
  return tools;
}
