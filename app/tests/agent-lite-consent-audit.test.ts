import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { setNativeTools } from '../src/core/aiChatOptions';
import { formatDeliveryStatus, formatTurnDeliverySummary, type DeliveryRecord } from '../src/core/deliveryState';
import { setSetting } from '../src/core/repo/settingsRepo';
import { setActiveAiKey } from '../src/core/repo/aiProviderRepo';
import { approveQuery, finishQuery, prepareQuery, type QueryReview } from '../src/core/repo/ledgerPlanner';
import { recheck } from '../src/core/repo/ledgerRecheck';
import { getGrantedLiteSources, resetLiteSession, runLiteTask } from '../src/core/agentLite/runLiteTask';
import { createLiteTools, createToolsContext } from '../src/core/agentLite/tools';
import { createLiteTranscript } from '../src/core/agentLite/transcript';
import { LiteToolError, type LiteReviewPackage } from '../src/core/agentLite/loop';
import type { ReviewRequest } from '../src/core/repo/taskAgent';
import type { Entry, LifeChatMessage } from '../src/core/types';
import { queryResultsHtml } from '../src/features/life/ledgerQueryView';
import { queryEvidence, taskEvidence } from '../src/features/life/lifeChatSession';

const dest = { baseUrl: 'https://audit-test.example.invalid/v1', model: 'qwen4-max' };
const otherDest = { baseUrl: 'https://audit-test.example.invalid/v1', model: 'other-model' };
const at = (d: number) => +new Date(2026, 10, d, 12);

function tc(id: string, name: string, args: unknown) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function makeEntry(id: number, d: number, amount: number, note: string, extra: Partial<Entry> = {}): Entry {
  return {
    id,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: 0,
    occurredAt: at(d),
    amount,
    type: 'expense',
    reimburseStatus: 'none',
    accountId: 1,
    categoryId: 1,
    note,
    ...extra,
  };
}

describe('v2.2.0 授权、模型回传与账单卡片真实性最小修复审计测试', () => {
  beforeEach(async () => {
    resetLiteSession('audit-s1');
    resetLiteSession('audit-s2');
    await db.delete();
    await db.open();
    await setSetting('life.aiEnabled', true);
    await setSetting('life.autoRecall', true);
    await setSetting('ai.baseUrl', dest.baseUrl);
    await setSetting('ai.model', dest.model);
    await setActiveAiKey('synthetic-audit-key');
    setNativeTools(dest, true);
    setNativeTools(otherDest, true);

    await db.accounts.add({ id: 1, name: '日常卡', group: 'debit', balance: 500_000, hidden: false, countInNetWorth: true, sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.categories.add({ id: 1, name: '日用', kind: 'expense', icon: 'ic-home', sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.merchants.add({ id: 1, name: '巷口小店', useCount: 2, createdAt: 1, updatedAt: 1 });
    await db.entries.bulkAdd([
      makeEntry(101, 2, 5500, '收纳箱', { merchantId: 1 }),
      makeEntry(102, 5, 8800, '落地灯', { merchantId: 1 }),
      makeEntry(103, 9, 2400, '保温杯', { merchantId: 1 }),
    ]);

    await db.habits.add({ id: 10, name: '展签校对', sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.habitChecks.bulkAdd([
      { id: 1, habitId: 10, day: '2026-11-05', checkAt: at(5), createdAt: 1, updatedAt: 1 },
      { id: 2, habitId: 10, day: '2026-11-12', checkAt: at(12), createdAt: 1, updatedAt: 1 },
    ]);

    await db.settings.put({
      key: 'life.assistantPlans',
      updatedAt: 1,
      value: [
        { id: '00000000-0000-4000-8000-000000000501', sessionKey: 'life:plans', title: '预约牙科', date: '2026-12-03', note: '带旧病历和医保卡', updatedAt: 1 },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('习惯打卡对照：点「只看本机」零次后续模型或外部调用；点「发送汇总」发名称+天数+首末日且无逐日数组；切换明细才含逐日数组', async () => {
    // 1. 只看本机：同一步即使模型排了 web_search 也绝不执行，且后续无模型请求
    const searchFn = vi.fn(async () => '不应执行联网');
    const reqLocal = vi.fn().mockResolvedValueOnce({
      tool_calls: [
        tc('h1', 'query_habits', { from: '2026-11-01', to: '2026-11-30', terms: [] }),
        tc('w1', 'web_search', { query: '公开天气' }),
      ],
    });
    const confirmLocal = vi.fn(async (info: ReviewRequest) => (info.kind === 'result' ? ('no' as const) : ('yes' as const)));

    const localAns = await runLiteTask({
      sessionKey: 'audit-s1',
      turnCursor: 0,
      question: '十一月打卡情况如何？',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm: confirmLocal,
      check: async () => {},
      searchFn,
      requestFn: reqLocal,
    });

    expect(localAns.localOnly).toBe(true);
    expect(localAns.showResults).toBe(true);
    expect(localAns.reply).toContain('本次结果仅在本机查看，未发给模型');
    expect(localAns.reply).toContain('展签校对');
    expect(reqLocal).toHaveBeenCalledTimes(1); // 工具后零次再调用模型
    expect(searchFn).not.toHaveBeenCalled();

    // 下一轮追问绝不向模型泄露上一轮「只看本机」的打卡名称或日期
    const reqNext = vi.fn().mockResolvedValueOnce({ content: '如需我分析请重新核对发送。' });
    await runLiteTask({
      sessionKey: 'audit-s1',
      turnCursor: 2,
      question: '刚才那项打卡叫什么？',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm: async () => 'yes',
      check: async () => {},
      requestFn: reqNext,
    });
    const nextSent = JSON.stringify(reqNext.mock.calls[0][1].messages);
    expect(nextSent).not.toContain('展签校对');
    expect(nextSent).not.toContain('2026-11-05');
    expect(nextSent).toContain('仅在本机查看');

    // 2. 默认「发送汇总」：发 name + days + first + latest，不含 dates[]，预览明确披露
    resetLiteSession('audit-s2');
    let seenReview: ReviewRequest | undefined;
    const reqSummary = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [tc('h2', 'query_habits', { from: '2026-11-01', to: '2026-11-30', terms: [] })] })
      .mockResolvedValueOnce({ content: '十一月「展签校对」共打卡 2 天（2026-11-05 至 2026-11-12）。' });
    await runLiteTask({
      sessionKey: 'audit-s2',
      turnCursor: 0,
      question: '总结十一月打卡',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm: async (info) => {
        if (info.kind === 'result') seenReview = info;
        return 'yes';
      },
      check: async () => {},
      requestFn: reqSummary,
    });

    expect(seenReview?.summary).toContain('含名称、天数与首末日期，不含逐日日期');
    expect(seenReview?.choices?.map((c) => c.id)).toEqual(['summary', 'detail']);
    const sentToolMsg = (reqSummary.mock.calls[1][1].messages as Array<{ role: string; content: string }>).find(
      (m) => m.role === 'tool',
    )!;
    const parsedSummary = JSON.parse(sentToolMsg.content) as { items: Array<Record<string, unknown>> };
    expect(parsedSummary.items[0]).toEqual({ name: '展签校对', days: 2, first: '2026-11-05', latest: '2026-11-12' });
    expect(parsedSummary.items[0].dates).toBeUndefined();

    // 3. 显式切换「含逐日日期」：发送 dates[] 且后续轮剥离原助手复述
    const reqDetail = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [tc('h3', 'query_habits', { from: '2026-11-01', to: '2026-11-30', terms: [] })] })
      .mockResolvedValueOnce({ content: '打卡日期为 2026-11-05 与 2026-11-12。' });
    await runLiteTask({
      sessionKey: 'audit-s2',
      turnCursor: 2,
      question: '看看每次具体哪天打卡',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm: async (info) => {
        if (info.kind === 'result') info.onChoose?.('detail');
        return 'yes';
      },
      check: async () => {},
      requestFn: reqDetail,
    });
    const detailToolMsg = (reqDetail.mock.calls[1][1].messages as Array<{ role: string; content: string }>).find(
      (m) => m.role === 'tool',
    )!;
    expect(JSON.parse(detailToolMsg.content).items[0].dates).toEqual(['2026-11-05', '2026-11-12']);

    const reqAfterDetail = vi.fn().mockResolvedValueOnce({ content: '如需核对日期请重新查。' });
    await runLiteTask({
      sessionKey: 'audit-s2',
      turnCursor: 4,
      question: '换个话题聊聊',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm: async () => 'yes',
      check: async () => {},
      requestFn: reqAfterDetail,
    });
    const afterDetailStr = JSON.stringify(reqAfterDetail.mock.calls[0][1].messages);
    expect(afterDetailStr).not.toContain('2026-11-05 与 2026-11-12');
    expect(afterDetailStr).toContain('未带入后续轮次');
  });

  it('读取授权范围：同来源有界改期免重复弹读授；扩大到全历史 from="all" 必须重新弹读授', async () => {
    const prompts: ReviewRequest[] = [];
    const confirm = vi.fn(async (info: ReviewRequest) => {
      prompts.push(info);
      return 'yes' as const;
    });

    // Turn 1: 有界读取 11-01 ~ 11-15 -> 1 read + 1 result
    await runLiteTask({
      sessionKey: 'audit-s1',
      turnCursor: 0,
      question: '十一月上半月花了多少？',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: vi
        .fn()
        .mockResolvedValueOnce({
          tool_calls: [tc('l1', 'query_ledger', { queries: [{ from: '2026-11-01', to: '2026-11-15', types: ['expense'], where: [] }] })],
        })
        .mockResolvedValueOnce({ content: '上半月支出 167.00 元。' }),
    });
    expect(prompts.map((p) => p.kind)).toEqual(['read', 'result']);

    // Turn 2: 同一来源有界改期 11-01 ~ 11-30 -> 免重复弹 read，仅 1 result
    await runLiteTask({
      sessionKey: 'audit-s1',
      turnCursor: 2,
      question: '改成整个十一月看看',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: vi
        .fn()
        .mockResolvedValueOnce({
          tool_calls: [tc('l2', 'query_ledger', { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [] }] })],
        })
        .mockResolvedValueOnce({ content: '整个十一月支出 167.00 元。' }),
    });
    expect(prompts.map((p) => p.kind)).toEqual(['read', 'result', 'result']);

    // Turn 3: 同一来源扩大到全历史 from="all" -> 必须重弹 read（明示全部历史）+ result
    await runLiteTask({
      sessionKey: 'audit-s1',
      turnCursor: 4,
      question: '查一下全部历史日用支出',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: vi
        .fn()
        .mockResolvedValueOnce({
          tool_calls: [
            tc('l3', 'query_ledger', {
              queries: [{ from: 'all', to: '2026-11-30', types: ['expense'], where: [{ field: 'category', op: 'contains', values: ['日用'] }] }],
            }),
          ],
        })
        .mockResolvedValueOnce({ content: '全部历史支出 167.00 元。' }),
    });
    expect(prompts.map((p) => p.kind)).toEqual(['read', 'result', 'result', 'read', 'result']);
    expect(prompts[3].description).toContain('全部历史');
  });

  it('账单汇总默认零 rows（含 <=50 笔）、仅获准汇总时 ledger_trial 拦截 exclude 且 inspect 不泄露逐笔', async () => {
    const req = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [
          tc('l1', 'query_ledger', { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [] }] }),
        ],
      })
      .mockResolvedValueOnce({ tool_calls: [tc('t1', 'ledger_trial', { ref: 'L1', op: 'inspect' })] })
      .mockResolvedValueOnce({ tool_calls: [tc('t2', 'ledger_trial', { ref: 'L1', op: 'exclude', rows: [1] })] })
      .mockResolvedValueOnce({ content: '当前仅获准汇总（167.00 元），如需逐笔排除请重新切换逐笔明细。' });

    const ans = await runLiteTask({
      sessionKey: 'audit-s1',
      turnCursor: 0,
      question: '十一月花了多少？',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm: async () => 'yes', // 默认选择 options[0] = summary
      check: async () => {},
      requestFn: req,
    });

    const step2Msgs = JSON.stringify(req.mock.calls[1][1].messages);
    expect(step2Msgs).not.toContain('"rows"');
    expect(step2Msgs).not.toContain('收纳箱');
    expect(step2Msgs).not.toContain('落地灯');

    const step3Msgs = JSON.stringify(req.mock.calls[2][1].messages);
    expect(step3Msgs).not.toContain('remainingRows');
    expect(step3Msgs).not.toContain('收纳箱');

    const step4Msgs = JSON.stringify(req.mock.calls[3][1].messages);
    expect(step4Msgs).toContain('仅获准汇总');

    const review = ans.records.find((r) => r.ledger)?.ledger;
    expect(review?.delivery).toMatchObject({ level: 'summary', phase: 'delivered' });
    expect(formatDeliveryStatus(review?.delivery)).toBe('已发送汇总，未发送逐笔明细');
  });

  it('发送状态机精确区分 pre-submit（已确认未发送）、post-submit 断网（已尝试送达未知）、HTTP 200（已送达）与缺省（无法确认）', async () => {
    expect(formatDeliveryStatus(undefined)).toBe('无法确认当时的发送范围');
    expect(formatDeliveryStatus({ level: 'local', phase: 'local-only' })).toBe('本次结果仅在本机查看');
    expect(formatDeliveryStatus({ level: 'summary', phase: 'confirmed' })).toBe('已确认，尚未发送');
    expect(formatDeliveryStatus({ level: 'detail', phase: 'attempted', detailCount: 3 })).toBe('已尝试发送，送达情况未知');
    expect(formatDeliveryStatus({ level: 'detail', phase: 'delivered', detailCount: 3 })).toBe('已发送 3 笔明细');

    // A. Pre-submit 失败（onSubmitting 未触发） -> phase 保持 confirmed
    const reqPreFail = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [tc('l1', 'query_ledger', { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [] }] })],
      })
      .mockImplementationOnce(async () => {
        throw new Error('发包前本地校验阻断');
      });
    const preFailAns = await runLiteTask({
      sessionKey: 'audit-s1',
      turnCursor: 0,
      question: '查账',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm: async () => 'yes',
      check: async () => {},
      requestFn: reqPreFail,
    });
    expect(preFailAns.partial).toBe(true);
    expect(preFailAns.records[0].ledger?.delivery?.phase).toBe('confirmed');
    expect(preFailAns.records[0].ledger?.sentMode).toBeUndefined();
    expect(formatDeliveryStatus(preFailAns.records[0].ledger?.delivery)).toBe('已确认，尚未发送');

    // B. Post-submit 断网（onSubmitting 已触发后抛网络错误） -> phase 为 attempted
    resetLiteSession('audit-s2');
    const reqPostFail = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [tc('l2', 'query_ledger', { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [] }] })],
      })
      .mockImplementationOnce(async (_d: unknown, input: { beforeSubmit?: () => void; onSubmitting?: () => void }) => {
        input.beforeSubmit?.();
        input.onSubmitting?.();
        throw new Error('连接模型失败，请检查网络');
      });
    const postFailAns = await runLiteTask({
      sessionKey: 'audit-s2',
      turnCursor: 0,
      question: '查账',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm: async () => 'yes',
      check: async () => {},
      requestFn: reqPostFail,
    });
    expect(postFailAns.partial).toBe(true);
    expect(postFailAns.records[0].ledger?.delivery?.phase).toBe('attempted');
    expect(postFailAns.records[0].ledger?.sentMode).toBeUndefined();
    expect(formatDeliveryStatus(postFailAns.records[0].ledger?.delivery)).toBe('已尝试发送，送达情况未知');

    // C. 同轮混合状态：第 1 次查账已送达，第 2 次查账点「只看本机」-> 回复与多查询摘要同时如实说明两件事
    resetLiteSession('audit-s1');
    let resultCount = 0;
    const reqMixed = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [tc('m1', 'query_ledger', { queries: [{ from: '2026-11-01', to: '2026-11-05', types: ['expense'], where: [] }] })],
      })
      .mockResolvedValueOnce({
        tool_calls: [tc('m2', 'query_ledger', { queries: [{ from: '2026-11-06', to: '2026-11-30', types: ['expense'], where: [] }] })],
      });
    const mixedAns = await runLiteTask({
      sessionKey: 'audit-s1',
      turnCursor: 0,
      question: '对比上半月和下半月',
      today: '2026-11-30',
      destination: dest,
      signal: new AbortController().signal,
      confirm: async (info) => {
        if (info.kind === 'result') {
          resultCount++;
          return resultCount === 1 ? 'yes' : 'no';
        }
        return 'yes';
      },
      check: async () => {},
      requestFn: reqMixed,
    });
    expect(mixedAns.localOnly).toBe(true);
    expect(mixedAns.reply).toContain('本轮较早获准的内容已发送；本次新增结果仅在本机查看，未发给模型');
    expect(mixedAns.deliveryRecords).toHaveLength(2);
    expect(mixedAns.deliveryRecords![0].phase).toBe('delivered');
    expect(mixedAns.deliveryRecords![1].phase).toBe('local-only');
    const summaryLine = formatTurnDeliverySummary(mixedAns.deliveryRecords!);
    expect(summaryLine).toContain('已发送汇总，未发送逐笔明细');
    expect(summaryLine).toContain('本次结果仅在本机查看');
  });

  it('独立 ledgerPlanner.finishQuery 在网络失败时如实标记 attempted 且不提前写 sentMode', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      id: 'p1',
                      type: 'function',
                      function: {
                        name: 'query_ledger',
                        arguments: JSON.stringify({ queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [] }] }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockRejectedValueOnce(new TypeError('network down'));
    vi.stubGlobal('fetch', fetchMock);

    const review = await prepareQuery({ today: '2026-11-30', question: '十一月花了多少', context: [] }, dest, new AbortController().signal);
    const grant = approveQuery(review, true, 'detail');
    const res = await finishQuery(grant, '十一月花了多少', dest);
    expect(res.queryResult.delivery?.phase).toBe('attempted');
    expect(res.queryResult.sentMode).toBeUndefined();
    expect(formatDeliveryStatus(res.queryResult.delivery)).toBe('已尝试发送，送达情况未知');
  });

  it('账单卡片渲染：缺省不猜「明细仅本机可见」，试算状态与真实外发状态分离显示，同轮多查展示多条摘要', async () => {
    const ctx = createToolsContext({ today: '2026-11-30', question: '查账', destination: dest });
    const ledgerTool = createLiteTools(ctx).find((t) => t.schema.function.name === 'query_ledger')!;
    const pkg = (await ledgerTool.run(
      { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [] }] },
      new AbortController().signal,
    )) as LiteReviewPackage;
    const baseReview = pkg.record.ledger!;

    // 1. 缺失 delivery 与 sentMode 的旧记录 -> 必须展示「无法确认当时的发送范围」
    const legacyReview: QueryReview = { ...structuredClone(baseReview), delivery: undefined, sentMode: undefined };
    const msgLegacy: LifeChatMessage = { role: 'assistant', content: '旧结果' };
    queryEvidence.set(msgLegacy, legacyReview);
    const legacyHtml = queryResultsHtml(msgLegacy, 0, false, true);
    expect(legacyHtml).toContain('无法确认当时的发送范围');
    expect(legacyHtml).not.toContain('明细仅本机可见');

    // 2. 获准逐笔送达后执行试算 -> 同时展示「已发送 3 笔明细」与「仅作试算，原账单未改动」
    const sentReview: QueryReview = {
      ...structuredClone(baseReview),
      sentMode: 'detail',
      delivery: { label: '账单（2026-11）', level: 'detail', phase: 'delivered', detailCount: 3 },
    };
    const trialReview = await recheck(sentReview, { op: 'exclude', group: 0, indices: [0] });
    const msgTrial: LifeChatMessage = { role: 'assistant', content: '试算结果' };
    queryEvidence.set(msgTrial, trialReview);
    const deliveries: DeliveryRecord[] = [
      { label: '账单（上半月）', level: 'detail', phase: 'delivered', detailCount: 3 },
      { label: '账单（下半月）', level: 'local', phase: 'local-only' },
    ];
    taskEvidence.set(msgTrial, { reply: '试算结果', steps: [], sources: [], records: [], deliveryRecords: deliveries });
    const trialHtml = queryResultsHtml(msgTrial, 1, false, true);
    expect(trialHtml).toContain('已发送 3 笔明细');
    expect(trialHtml).toContain('仅作试算，原账单未改动');
    expect(trialHtml).toContain('data-turn-delivery');
    expect(trialHtml).toContain('本次结果仅在本机查看');
  });

  it('web_search 拦截短习惯名（4字「展签校对」）与私有安排标题，但允许用户自己输入的词', async () => {
    const searchFn = vi.fn(async () => '公开检索结果');
    const ctx = createToolsContext({
      today: '2026-11-30',
      question: '查询周末博物馆开放时间',
      destination: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen4-max' },
      searchFn,
    });
    const tools = new Map(createLiteTools(ctx).map((t) => [t.schema.function.name, t]));
    // 先把习惯和安排读入本轮 ctx.records（模拟本地读取结果）
    await tools.get('query_habits')!.run({ from: '2026-11-01', to: '2026-11-30', terms: [] }, new AbortController().signal);
    await tools.get('query_plans')!.run({}, new AbortController().signal);

    const webSearch = tools.get('web_search')!;
    await expect(webSearch.run({ query: '展签校对 技巧' }, new AbortController().signal)).rejects.toBeInstanceOf(LiteToolError);
    await expect(webSearch.run({ query: '预约牙科 注意事项' }, new AbortController().signal)).rejects.toBeInstanceOf(LiteToolError);
    expect(searchFn).not.toHaveBeenCalled();

    // 用户自己打在问题里的词应放行
    const ok = (await webSearch.run({ query: '周末博物馆开放时间' }, new AbortController().signal)) as { status: string };
    expect(ok.status).toBeDefined();
    expect(searchFn).toHaveBeenCalledTimes(1);
  });

  it('跨轮历史方案 B：剥离旧记忆前缀与工具载荷；收窄 allowedSources 时屏蔽超范围旧答复', () => {
    const t = createLiteTranscript();
    t.appendTurn(
      0,
      dest,
      [
        { role: 'user', content: '[参考个人记忆：住在北京海淀]\n\n帮我看下十一月支出' },
        { role: 'assistant', content: '', tool_calls: [tc('c1', 'query_ledger', { queries: [{ from: '2026-11-01', to: '2026-11-30' }] })] },
        { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ groups: [{ summary: { expenseFen: 16700 } }] }) },
        { role: 'assistant', content: '十一月净支出 167.00 元。' },
      ],
      { c1: { toolName: 'query_ledger', sourceKeys: ['ledger'], hasSensitiveDetail: false } },
      { sources: ['ledger'], hadMemoryPrefix: true, hadSensitiveDetail: false },
    );

    // 同范围：剥离旧记忆前缀与 tool_calls/tool，保留纯汇总助手复述
    const compatible = t.buildRequestMessages('sys', [{ role: 'user', content: '比预算高吗？' }], dest, 60_000);
    const compStr = JSON.stringify(compatible);
    expect(compStr).not.toContain('住在北京海淀');
    expect(compStr).not.toContain('"role":"tool"');
    expect(compStr).not.toContain('tool_calls');
    expect(compStr).toContain('十一月净支出 167.00 元');

    // 本轮限定仅看「心愿」：屏蔽引用了账单与记忆的旧助手复述
    const narrowed = t.buildRequestMessages('sys', [{ role: 'user', content: '看看心愿' }], dest, 60_000, {
      allowedSources: ['wish'],
    });
    const narrowStr = JSON.stringify(narrowed);
    expect(narrowStr).not.toContain('167.00');
    expect(narrowStr).toContain('本次限定范围之外');
  });

  it('query_ledger 按商家/账户/备注分组时，汇总预览显式披露分组名称', async () => {
    const ctx = createToolsContext({ today: '2026-11-30', question: '按商家看支出', destination: dest });
    const ledgerTool = createLiteTools(ctx).find((t) => t.schema.function.name === 'query_ledger')!;
    const pkg = (await ledgerTool.run(
      { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], groupBy: 'merchant' }] },
      new AbortController().signal,
    )) as LiteReviewPackage;
    expect(pkg.options[0].fieldSummary).toContain('按商家分组');
    expect(pkg.options[0].fieldSummary).toContain('巷口小店');
    expect(getGrantedLiteSources('audit-s1', dest)).toEqual([]);
  });

  it.each([0, 1, 50, 51])('query_ledger 边界 %i 笔：默认汇总选项始终零 rows；1..50 笔提供逐笔选项，0 与 51 笔不提供逐笔选项', async (count) => {
    await db.entries.clear();
    if (count > 0) {
      await db.entries.bulkAdd(
        Array.from({ length: count }, (_, i) => makeEntry(5000 + i, (i % 25) + 1, 1000 + i, `消费项-${i + 1}`)),
      );
    }
    const ctx = createToolsContext({ today: '2026-11-30', question: '查边界支出', destination: dest });
    const ledgerTool = createLiteTools(ctx).find((t) => t.schema.function.name === 'query_ledger')!;
    const pkg = (await ledgerTool.run(
      { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [] }] },
      new AbortController().signal,
    )) as LiteReviewPackage;
    expect(pkg.options[0].id).toBe('summary');
    const summaryGroups = (pkg.options[0].payload as { groups: Array<{ rows?: unknown[] }> }).groups;
    expect(summaryGroups[0].rows).toBeUndefined();
    const detailOpt = pkg.options.find((o) => o.id === 'detail');
    if (count >= 1 && count <= 50) {
      expect(detailOpt).toBeDefined();
      expect(detailOpt!.detailCount).toBe(count);
      const detailGroups = (detailOpt!.payload as { groups: Array<{ rows?: unknown[] }> }).groups;
      expect(detailGroups[0].rows).toHaveLength(count);
    } else {
      expect(detailOpt).toBeUndefined();
    }
  });
});
