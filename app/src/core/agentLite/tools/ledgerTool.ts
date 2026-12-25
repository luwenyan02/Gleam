import { formatModelDestination } from '../../aiModels';
import { db } from '../../db';
import { ledgerDelivery, type DeliveryRecord } from '../../deliveryState';
import { clueText, evidenceLimitMessage, evidencePreview } from '../../ledgerEvidence';
import { taskQueryTool } from '../../ledgerPlan';
import { isObject } from '../../mcpSchema';
import type { QueryReview } from '../../repo/ledgerPlanner';
import { recheck, trialFor, trialReply, type TrialEdit } from '../../repo/ledgerRecheck';
import { readTaskData } from '../../repo/taskData';
import type { Entry } from '../../types';
import { destinationKey } from '../consent';
import {
  LiteToolError,
  type LiteReadDetail,
  type LiteReviewOption,
  type LiteReviewPackage,
  type LiteTool,
} from '../loop';
import {
  formatDateSpan,
  GROUP_BY_LABELS,
  sameSet,
  type ApprovedTrialRow,
  type LedgerRefEntry,
  type LiteTrialExcludedItem,
  type LiteTrialLinkedItem,
  type LiteTrialSnapshot,
  type ToolsContext,
} from './context';

export function sanitizeLedgerSummary(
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

interface ProjectedLedgerGroup {
  summaryPayload: Record<string, unknown>;
  auditPayload?: Record<string, unknown>;
  detailPayload?: Record<string, unknown> & { rows: ApprovedTrialRow[] };
  detailRowCount: number;
  sensitiveGroupLabels: string[];
  sensitiveGroupBy?: string;
}

function trialAmountKey(types: readonly string[], summary: QueryReview['results'][number]['summary']) {
  if (types.includes('expense')) return 'expenseFen';
  if (types.includes('income')) return 'incomeFen';
  if (types.includes('transfer')) return 'transferFen';
  if (types.includes('loan')) return 'loanFen';
  if (types.includes('refund')) return 'refundFen';
  if (types.includes('reimbursement') && summary.reimbursementFen != null) return 'reimbursementFen';
  return 'incomeFen';
}

async function projectLedgerGroupVariants(
  review: QueryReview,
  groupIndex: number,
  statistics: ReadonlySet<string>,
): Promise<ProjectedLedgerGroup> {
  const plan = review.plans[groupIndex];
  const result = review.results[groupIndex];
  const summary = sanitizeLedgerSummary(result.summary, plan.types, statistics);
  if (!result.summary.matched) {
    const emptyPayload = {
      group: groupIndex + 1,
      status: 'empty',
      from: plan.from,
      to: plan.to,
      summary,
      totalRows: 0,
    };
    return {
      summaryPayload: emptyPayload,
      detailRowCount: 0,
      sensitiveGroupLabels: [],
    };
  }

  const hasCompleteRows = result.rows.length === result.totalRows;
  const sensitiveGroupBy =
    plan.groupBy === 'merchant' || plan.groupBy === 'account' || plan.groupBy === 'note' ? plan.groupBy : undefined;
  const sensitiveGroupLabels = sensitiveGroupBy
    ? Object.values(result.labels).filter((x): x is string => typeof x === 'string' && !!x)
    : [];

  if (!hasCompleteRows) {
    const enhancedSummary = {
      ...summary,
      ...(result.summary.refundFen > 0
        ? { expenseNote: 'expenseFen 已扣除关联退款与已冲抵报销，本身就是净支出，切勿再减去 refundFen' }
        : {}),
    };
    return {
      summaryPayload: {
        group: groupIndex + 1,
        from: plan.from,
        to: plan.to,
        summary: enhancedSummary,
        totalRows: result.totalRows,
      },
      detailRowCount: 0,
      sensitiveGroupLabels,
      sensitiveGroupBy,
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
    const refundTarget =
      raw?.refundFlag && raw.refundOfEntryId != null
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
      note: safeNote ?? '',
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

  // 1. 汇总载荷：绝不附带逐笔 rows，避免汇总查询（即便 <=50 笔）泄露明细。
  const summaryPayload: Record<string, unknown> = {
    group: groupIndex + 1,
    from: plan.from,
    to: plan.to,
    summary: enhancedSummary,
    totalRows: result.totalRows,
  };

  const singleGroupReview = { ...review, plans: [plan], results: [result] };

  // 2. 匹配线索载荷（去重文字线索，不含日期与逐笔金额）。
  let auditPayload: Record<string, unknown> | undefined;
  if (!evidenceLimitMessage(singleGroupReview, 'audit')) {
    const preview = evidencePreview(singleGroupReview, 'audit');
    auditPayload = {
      group: groupIndex + 1,
      from: plan.from,
      to: plan.to,
      summary: enhancedSummary,
      totalRows: result.totalRows,
      clues: preview.bodies.flatMap((b) => JSON.parse(b).groups),
    };
  }

  // 3. 逐笔明细载荷（仅在用户主动切换并批准逐笔时才发送）。
  let detailPayload: ProjectedLedgerGroup['detailPayload'];
  const detailOverLimit = evidenceLimitMessage(singleGroupReview, 'detail');
  if (!detailOverLimit && hasCompleteRows && result.totalRows <= 50) {
    const projectedRows = rows.map(({ _offsetFen, ...item }) => {
      if (item.kind !== '支出' || item.netFen !== undefined) return item;
      const linkedRefund = refundByTargetRow.get(item.n) ?? 0;
      if (linkedRefund > 0 || _offsetFen > 0) {
        return { ...item, netFen: Math.max(0, item.amountFen - linkedRefund - _offsetFen) };
      }
      return item;
    });
    detailPayload = {
      group: groupIndex + 1,
      from: plan.from,
      to: plan.to,
      summary: enhancedSummary,
      totalRows: result.totalRows,
      rows: projectedRows,
    };
  }

  return {
    summaryPayload,
    auditPayload,
    detailPayload,
    detailRowCount: detailPayload ? result.totalRows : 0,
    sensitiveGroupLabels,
    sensitiveGroupBy,
  };
}

export function createLedgerTools(ctx: ToolsContext): { queryLedger: LiteTool; ledgerTrial: LiteTool } {
  const formattedTarget = formatModelDestination(ctx.destination);

  const queryLedger: LiteTool = {
    schema: taskQueryTool,
    sources: () => ['ledger'],
    describeRead: (args): LiteReadDetail => {
      const queries = Array.isArray(args.queries) ? args.queries : [];
      const spans: string[] = [];
      let unbounded = false;
      for (const q of queries) {
        if (!q || typeof q !== 'object') continue;
        const from = typeof (q as { from?: unknown }).from === 'string' ? (q as { from: string }).from : '';
        const to = typeof (q as { to?: unknown }).to === 'string' ? (q as { to: string }).to : ctx.today;
        if (from === 'all') unbounded = true;
        if (from) spans.push(formatDateSpan(from, to));
      }
      const spanText = spans.length ? [...new Set(spans)].join('；') : `截至 ${ctx.today}`;
      return {
        scope: unbounded ? 'all' : 'bounded',
        periods: queries.map((q) => ({ from: String(q?.from), to: String(q?.to) })),
        description: `范围：${spanText}（用途：核对账单）`,
      };
    },
    async run(args, signal): Promise<LiteReviewPackage> {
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
      const refEntry: LedgerRefEntry = {
        review,
        createdTurnCursor: ctx.turnCursor,
        originalRecord: record,
        approvedLevel: 'none',
      };
      ctx.ledgerRefs.set(ref, refEntry);

      const stats = new Set<string>(
        Array.isArray(args.statistics) ? args.statistics.filter((x): x is string => typeof x === 'string') : [],
      );
      const variants = await Promise.all(review.results.map((_, i) => projectLedgerGroupVariants(review, i, stats)));
      const totalRows = review.results.reduce((sum, r) => sum + r.totalRows, 0);
      const periods = review.plans.map((p) => ({ source: 'ledger' as const, from: p.from, to: p.to }));
      const periodText = [...new Set(review.plans.map((p) => formatDateSpan(p.from, p.to)))].join('；');

      const sensitiveGroupNotes = variants
        .filter((v) => v.sensitiveGroupBy && v.sensitiveGroupLabels.length > 0)
        .map((v) => {
          const previewNames = v.sensitiveGroupLabels.slice(0, 4).join('、');
          const more = v.sensitiveGroupLabels.length > 4 ? `等 ${v.sensitiveGroupLabels.length} 项` : '';
          return `按${GROUP_BY_LABELS[v.sensitiveGroupBy!] ?? v.sensitiveGroupBy}分组（${previewNames}${more}）`;
        });
      const sensitiveGroupHint = sensitiveGroupNotes.length ? `，含${sensitiveGroupNotes.join('；')}` : '';
      const hasNoteGroup = variants.some((v) => v.sensitiveGroupBy === 'note' && v.sensitiveGroupLabels.length > 0);

      const summaryOption: LiteReviewOption = {
        id: 'summary',
        label: '仅发送汇总',
        acceptLabel: totalRows === 0 ? '告知模型无记录' : '发送汇总',
        fieldSummary:
          totalRows === 0
            ? `账单（${periodText}）：未找到匹配账单（0 笔）`
            : `账单汇总（${periodText}，共 ${totalRows} 笔）：仅合计、笔数与分组${sensitiveGroupHint}，不含逐笔明细`,
        payload: { ref, groups: variants.map((v) => v.summaryPayload) },
        hasSensitiveDetail: hasNoteGroup,
      };

      const options: LiteReviewOption[] = [summaryOption];

      const wantsAudit = review.plans.some((p) => p.analysis === 'audit');
      const allAuditReady = totalRows > 0 && variants.every((v) => v.detailRowCount === 0 || !!v.auditPayload);
      if (wantsAudit && allAuditReady) {
        options.push({
          id: 'audit',
          label: '含匹配线索',
          acceptLabel: '发送匹配线索',
          fieldSummary: `账单复核（${periodText}，共 ${totalRows} 笔）：汇总 + 去重文字线索，不含日期与逐笔金额`,
          payload: { ref, groups: variants.map((v) => v.auditPayload ?? v.summaryPayload) },
          hasSensitiveDetail: true,
        });
      }

      const detailTotal = variants.reduce((sum, v) => sum + v.detailRowCount, 0);
      const anyDetailReady = detailTotal > 0 && variants.some((v) => !!v.detailPayload);
      if (anyDetailReady) {
        options.push({
          id: 'detail',
          label: `含逐笔明细（${detailTotal} 笔）`,
          acceptLabel: `发送 ${detailTotal} 笔明细`,
          fieldSummary: `账单逐笔（${periodText}，共 ${detailTotal} 笔）：含日期、金额、分类、商家与脱敏备注`,
          payload: { ref, groups: variants.map((v) => v.detailPayload ?? v.summaryPayload) },
          detailCount: detailTotal,
          hasSensitiveDetail: true,
        });
      }

      const deliveryLabel = `账单（${periodText}）`;
      return {
        __liteReview: true,
        toolName: 'query_ledger',
        label: '账单',
        sourceKeys: ['ledger'],
        record,
        localText: record.local,
        periods,
        options,
        onApproved: (chosen) => {
          refEntry.approvedLevel = chosen.id;
          // 一份明细核对可含仅汇总的组。只保留本组实际获准的合计和脱敏行，不能凭整份查询的等级补回字段。
          const groups = isObject(chosen.payload) && Array.isArray(chosen.payload.groups) ? chosen.payload.groups : [];
          refEntry.approvedGroups = variants.map((variant, i) => {
            const group = groups[i];
            if (!isObject(group) || group.group !== i + 1) return {};
            const key = trialAmountKey(review.plans[i].types, review.results[i].summary);
            const total = isObject(group.summary) ? group.summary[key] : undefined;
            const rows = chosen.id === 'detail' && group === variant.detailPayload
              ? variant.detailPayload.rows.map(({ n, date, amountFen, note, linkedRefundOf }) =>
                  ({ n, date, amountFen, note, linkedRefundOf }))
              : undefined;
            return { totalFen: typeof total === 'number' ? total : undefined, rows };
          });
          refEntry.approvedDestinationKey = destinationKey(ctx.destination);
          const delivery = ledgerDelivery(deliveryLabel, formattedTarget, chosen.payload);
          review.delivery = delivery;
          ctx.onDelivery?.(delivery);
        },
        onLocalOnly: () => {
          refEntry.approvedLevel = 'none';
          refEntry.approvedGroups = undefined;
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

  const ledgerTrial: LiteTool = {
    schema: {
      type: 'function',
      function: {
        name: 'ledger_trial',
        description:
          '对已获准逐笔分析的账单 ref（如 L1）进行本机试算：查看、排除或恢复指定 1-based 行号，不改变原账。若原账单仅获准汇总，不含逐笔行号。',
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
    sources: (args) => (ctx.ledgerRefs.has(String(args.ref)) ? ['ledger'] : []),
    describeRead: (args) => queryLedger.describeRead!({ queries: ctx.ledgerRefs.get(String(args.ref))?.review.plans }),
    async run(args, signal) {
      const ref = String(args.ref ?? '');
      const op = args.op as 'inspect' | 'exclude' | 'restore' | 'reset';
      const entry = ctx.ledgerRefs.get(ref);
      if (!entry) throw new LiteToolError(`未找到账单引用 ${ref}，请先调用 query_ledger 查询。`);
      if (entry.approvedLevel === 'none') {
        throw new LiteToolError(`账单引用 ${ref} 仅在本机查看，未获准发给模型。`);
      }
      if (entry.approvedDestinationKey !== destinationKey(ctx.destination)) {
        throw new LiteToolError('模型目的地已变化，请重新调用 query_ledger 核对账单。');
      }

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
      const group = entry.approvedGroups?.[groupIdx];
      const previous = trialFor(currentReview);
      const groupTotalRows = (previous?.original ?? currentReview).results[groupIdx].totalRows;
      if (!group || (groupTotalRows && group.totalFen == null && !group.rows)) {
        throw new LiteToolError(`账单引用 ${ref} 第 ${g} 组未获准发送金额。请重新查询并核对账单。`);
      }
      const approvedRows = group.rows;
      if (!approvedRows && (op === 'exclude' || op === 'restore')) {
        throw new LiteToolError(
          `账单引用 ${ref} 第 ${g} 组仅获准汇总，未包含逐笔行号。请重新查询并核对逐笔明细，或使用账单卡上的本机试算。`,
        );
      }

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
      const prevRemoved = previous?.rows[groupIdx].flatMap((line, i) => (line.excluded ? [i] : [])) ?? [];
      if (!ctx.turnStartRemoved.has(key)) ctx.turnStartRemoved.set(key, new Set(prevRemoved));

      // reset 也只还原用户指定的一组，不能借同一个 ref 重置其他组。
      let edit: TrialEdit = { op: 'inspect' };
      if (op === 'exclude' || op === 'restore') {
        edit = { op, group: groupIdx, indices: rawRows!.map((n) => n - 1) };
      } else if (op === 'reset' && prevRemoved.length) {
        if (!approvedRows) throw new LiteToolError(`第 ${g} 组仅获准汇总，无法按行重置。`);
        edit = { op: 'restore', group: groupIdx, indices: prevRemoved };
      }

      let nextReview: QueryReview;
      try {
        nextReview = await recheck(currentReview, edit, signal);
      } catch (err) {
        throw new LiteToolError(err instanceof Error ? err.message : '账本或查询条件已变化，请重新查询');
      }
      const trial = trialFor(nextReview)!;
      const lines = trial.rows[groupIdx];
      const afterRemoved = new Set(lines.flatMap((line, i) => (line.excluded ? [i] : [])));
      const changed = !sameSet(new Set(prevRemoved), afterRemoved);
      const turnChanged = !sameSet(ctx.turnStartRemoved.get(key)!, afterRemoved);

      const excluded: LiteTrialExcludedItem[] = [];
      const linkedRefundsExcluded: LiteTrialLinkedItem[] = [];
      const remainingRows: Array<{ n: number; date: string; amountFen: number; note: string }> = [];
      // 本机试算只决定排除哪些行。即使备注被完全遮蔽，也不能从本机标签恢复。
      approvedRows?.forEach(({ n, date, amountFen, note, linkedRefundOf }, i) => {
        if (afterRemoved.has(i)) {
          if (linkedRefundOf == null) excluded.push({ n, amountFen, note });
          else linkedRefundsExcluded.push({ n, amountFen, linkedToN: linkedRefundOf, note });
        } else {
          remainingRows.push({ n, date, amountFen, note });
        }
      });

      const plan = nextReview.plans[groupIdx];
      const pickTrialTotalFen = (summary: QueryReview['results'][number]['summary']) =>
        summary[trialAmountKey(plan.types, summary)] ?? 0;
      const totalFen = pickTrialTotalFen(nextReview.results[groupIdx].summary);
      const originalTotalFen = pickTrialTotalFen(trial.original.results[groupIdx].summary);

      const trialSnapshot: LiteTrialSnapshot = {
        ref,
        group: g,
        changed: turnChanged,
        excluded,
        linkedRefundsExcluded,
        totalFen,
        originalTotalFen,
        review: nextReview,
      };

      const base = { ref, group: g, op, changed, totalFen, originalTotalFen };
      const payload = approvedRows
        ? { ...base, excluded, linkedRefundsExcluded, remainingRows }
        : { ...base, excludedCount: afterRemoved.size, note: '本组仅获准汇总，未附逐笔行号与剩余明细。' };
      const label = `账单试算（${ref} 第 ${g} 组）`;
      const recordDelivery = (level: DeliveryRecord['level']) => {
        const delivery: DeliveryRecord = {
          label, level, groupIndex: groupIdx,
          phase: level === 'local' ? 'local-only' : 'confirmed',
          ...(level === 'detail' ? { detailCount: approvedRows?.length } : {}),
          ...(level === 'local' ? {} : { destination: formattedTarget }),
        };
        nextReview.delivery = delivery;
        ctx.onDelivery?.(delivery);
      };
      // 只复用先前已核对、金额未变的多笔汇总。混合类型、单笔净额或关联排除都可能暴露一笔金额。
      const summary = nextReview.results[groupIdx].summary;
      // 支出笔数不包含退款。每次退款或报销都可能抵消一笔支出，按保守下界判断。
      const minContributors = plan.types.includes('expense')
        ? summary.count - lines.filter((line) => line.adjustment).length
        : summary.count;
      if (!approvedRows && !afterRemoved.size && (group.totalFen ?? 0) === totalFen && totalFen === originalTotalFen &&
          (groupTotalRows === 0 || (plan.types.length === 1 && minContributors > 1))) {
        ctx.ledgerRefs.set(ref, { ...entry, review: nextReview });
        ctx.turnTrials.set(key, trialSnapshot);
        recordDelivery('summary');
        return payload;
      }

      const local = trialReply(nextReview);
      const pkg: LiteReviewPackage = {
        __liteReview: true,
        toolName: 'ledger_trial',
        label,
        sourceKeys: ['ledger'],
        periods: [{ source: 'ledger', from: plan.from, to: plan.to }],
        record: {
          label, local, payload, ledger: nextReview,
          verify: async (s) => { await recheck(nextReview, { op: 'inspect' }, s); },
        },
        localText: local,
        options: [{
          id: approvedRows ? 'detail' : 'summary',
          label: approvedRows ? '试算明细' : '试算汇总',
          acceptLabel: approvedRows ? '发送试算明细' : '发送试算汇总',
          fieldSummary: approvedRows
            ? `${label}：含 ${approvedRows.length} 笔金额、脱敏备注和试算合计。`
            : `${label}：合计可能反映单笔金额，请单独确认。`,
          payload,
          ...(approvedRows ? { detailCount: approvedRows.length } : {}),
          hasSensitiveDetail: true,
        }],
        onApproved: (chosen) => {
          ctx.ledgerRefs.set(ref, { ...entry, review: nextReview });
          ctx.turnTrials.set(key, trialSnapshot);
          recordDelivery(chosen.id);
        },
        onLocalOnly: () => {
          ctx.turnTrials.set(key, trialSnapshot);
          recordDelivery('local');
        },
      };
      return pkg;
    },
  };

  return { queryLedger, ledgerTrial };
}
