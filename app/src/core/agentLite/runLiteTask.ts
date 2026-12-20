import type { ActionProposal } from '../actionProposal';
import { nativeToolEndpoint, restoreToolMode } from '../aiChatOptions';
import { formatModelDestination } from '../aiModels';
import { isObject } from '../mcpSchema';
import { assertModelSend } from '../outbound';
import { requestToolTurn } from '../repo/aiRepo';
import { recheck, trialReply } from '../repo/ledgerRecheck';
import { guard, type Destination } from '../repo/readPlanner';
import { getSetting } from '../repo/settingsRepo';
import { listPersonalMemories } from '../repo/personalMemoryRepo';
import type { AgentOptions, TaskAnswer } from '../repo/taskAgent';
import type { TaskData } from '../repo/taskData';
import { AgentError, type ToolRequest } from '../taskLoop';
import type { ChatWebSearch } from '../types';
import { createSessionConsent, destinationKey, type SessionConsent } from './consent';
import { runLiteLoop, type LiteObservation, type LiteSource } from './loop';
import { applyMoneyCheck } from './money';
import {
  canUseLiteWebSearch,
  createToolsContext,
  createLiteTools,
  type LiteTrialSnapshot,
  type ToolsContext,
} from './tools';
import { createLiteTranscript, type LiteTranscript, type ToolRecordMeta } from './transcript';

function buildSystemPrompt(today: string, allowedSources?: readonly LiteSource[], webSearchAvailable = false): string {
  const scopeLine = allowedSources?.length
    ? `用户本次已限定仅允许读取以下本机资料：${allowedSources.map((s) => SOURCE_NAMES[s]).join('、')}。不要尝试读取未选中的资料来源；若问题依赖未选中的来源，请直接提示用户放宽本次范围。`
    : '';
  const webSearchLine = webSearchAvailable
    ? '公开的实时信息或外部常识（如天气、新闻、百科、公开票价/路线等）请直接调用 web_search 检索，不要擅自调用本机账单、日记、打卡、心愿或活动记录工具去翻查用户的本地记录；调用 web_search 时 query 只填简洁公开检索词（可合理使用对话或参考记忆中的公开城市/主题，严禁包含账单明细、日记原文或私密个人描述）。仅当用户询问自己的记账、消费、日记、打卡、心愿、安排或明确要求“在拾光里查”时，才调用本机工具。'
    : '当前未开启联网搜索（可能因模型不支持联网、用户禁止联网或限定了本机资料范围）。遇到天气、新闻、实时行情等需要联网的公开问题时，请直接如实说明当前无法联网查询，切勿擅自调用本机账单、日记、打卡或活动记录工具去搜索公开问题。';
  return [
    '你是拾光，本地优先的个人记账与生活记录助手。本机提供查账、生活记录、安排、打卡、试算和代办草稿工具。',
    `当前本地日期：${today}。未指定年份的相对时间（如“本月”“十一月”“上个月”“去年”）均以此日期为准推算；历史记录（账单、生活记录、打卡）查询截止日 to 不得晚于今天；查询「我的安排」（query_plans）支持未来日期。`,
    webSearchLine,
    '账本口径：人民币以分核算（1 元 = 100 分）；转账与借贷不算日常收支；query_ledger 返回的 summary.expenseFen 与分组 groups[].expenseFen 均已扣除关联退款与已冲抵报销，本身就是净支出，切勿再减去 refundFen；若含 grossExpenseFen 则为扣减前原支出合计；涉及试算调整后必须以最新 totalFen 为准。',
    '金额严谨性：回复中只直接引用工具返回的金额字段（如 expenseFen、incomeFen、grossExpenseFen、refundFen、reimbursedOffsetFen、amountFen、netFen、totalFen、linkedTotals 中的 *Fen 字段及 statistics 返回的极值/均值）、联网检索返回的公开价格或用户原话中的数字；不要自行心算并输出工具未提供的差额、超支/结余额、部分项小计、近似取整金额或衍生均值（对比两项或对照预算时，直接并列各自金额说明高低或是否超出即可；如需极值或均值，请通过 query_ledger 的 statistics 参数获取）。',
    '查账先调用 query_ledger 取得 ref 与行号，需要假设排除/恢复/重置时对已有 ref 调用 ledger_trial；查询用户已保存的日程、待办或「我的安排」时，调用 query_plans（可按 filter=all/today/upcoming/undated/overdue、日期范围 from/to 或关键词 terms 筛选）；起草安排或心愿请调用 draft_action。',
    '查询心愿或日记是否有关联账单及明细时，调用 query_life 并设 mode="linked"、from="all"（除非用户限定账单日期）、sources 同时包含 "wish"/"diary" 与 "ledger"，不要只按心愿标题去 query_ledger 搜关键词；未查 ledger 时不得断言没有关联账单。',
    scopeLine,
    '缺少关键条件时可直接向用户提问；如果工具提示用户拒绝或未授权某项资料，请基于其余已获准内容或如实说明，不得编造数据。',
  ]
    .filter(Boolean)
    .join('\n');
}

const SOURCE_NAMES: Record<LiteSource, string> = {
  ledger: '账单',
  diary: '日记',
  habits: '习惯打卡',
  wish: '心愿清单',
  memory: '个人记忆',
  plans: '我的安排',
};

const TOOL_STEPS: Record<string, string> = {
  query_ledger: '核对本机账单',
  query_life: '检索本机生活记录',
  query_plans: '查看我的安排',
  query_habits: '统计习惯打卡',
  query_records: '核对活动与消费记录',
  ledger_trial: '执行本机试算',
  draft_action: '起草代办事项',
  web_search: '联网检索',
};

interface LiteSessionState {
  destination: string;
  lifetime: AbortController;
  consent: SessionConsent;
  transcript: LiteTranscript;
  ledgerRefs: ToolsContext['ledgerRefs'];
  privateRecords: Array<{ turnCursor: number; record: TaskData }>;
  refSeq: number;
}

const sessions = new Map<string, LiteSessionState>();
const revokedFloors = new Map<string, number>();

function currentSession(sessionKey: string, destination: Destination): LiteSessionState | undefined {
  const state = sessions.get(sessionKey);
  if (!state || state.destination === destinationKey(destination)) return state;
  resetLiteSession(sessionKey);
}

function getOrCreateSession(sessionKey: string, destination: Destination): LiteSessionState {
  let state = currentSession(sessionKey, destination);
  if (!state) {
    state = {
      destination: destinationKey(destination),
      lifetime: new AbortController(),
      consent: createSessionConsent(destination),
      transcript: createLiteTranscript(),
      ledgerRefs: new Map(),
      privateRecords: [],
      refSeq: 0,
    };
    sessions.set(sessionKey, state);
  }
  return state;
}

export function getGrantedLiteSources(sessionKey: string, destination: Destination): LiteSource[] {
  const state = currentSession(sessionKey, destination);
  return state ? state.consent.grantedList(destination) : [];
}

export function revokeLiteSessionConsent(sessionKey: string, turnFloor = Number.POSITIVE_INFINITY): void {
  // 模型上下文和试算引用都可能含已撤回的原文。记录撤回边界，禁止再回填撤回前的任何轮次。
  revokedFloors.set(sessionKey, Math.max(revokedFloors.get(sessionKey) ?? 0, turnFloor));
  resetLiteSession(sessionKey);
}

export function resetLiteSession(sessionKey: string): void {
  const state = sessions.get(sessionKey);
  sessions.delete(sessionKey);
  state?.lifetime.abort();
}

export interface LitePriorChatTurn {
  turnCursor: number;
  user: string;
  assistant: string;
}

export interface LiteTaskOptions extends Pick<
  AgentOptions,
  'question' | 'today' | 'destination' | 'signal' | 'stopSignal' | 'check' | 'onStep' | 'confirm' | 'memory'
> {
  sessionKey: string;
  turnCursor?: number;
  regenerate?: boolean;
  autoRecall?: boolean;
  allowedSources?: readonly LiteSource[];
  /** 仅当内存会话被清空重建时回填同会话内的安全纯文字普通对话（不含任何工具观察、账单、日记或记忆原文）。 */
  initialTurns?: readonly LitePriorChatTurn[];
  maxSteps?: number;
  timeoutMs?: number;
  onSearch?: (state: ChatWebSearch) => void;
  searchFn?: ToolsContext['searchFn'];
  requestFn?: (destination: Destination, input: ToolRequest) => Promise<unknown>;
}

function summarizeObservation(tool: string, value: unknown): string {
  if (!isObject(value)) return JSON.stringify({ compressed: true, tool });
  if (tool === 'query_ledger' && Array.isArray(value.groups)) {
    return JSON.stringify({
      compressed: true,
      tool,
      ref: value.ref,
      groups: value.groups.map((g) => (isObject(g) ? { group: g.group, summary: g.summary } : g)),
    });
  }
  if (tool === 'ledger_trial') {
    return JSON.stringify({
      compressed: true,
      tool,
      ref: value.ref,
      group: value.group,
      changed: value.changed,
      totalFen: value.totalFen,
      originalTotalFen: value.originalTotalFen,
    });
  }
  if (tool === 'query_plans') {
    return JSON.stringify({
      compressed: true,
      tool,
      total: value.total,
      counts: value.counts,
      note: '历史安排明细已压缩，如需核对请重新调用 query_plans',
    });
  }
  if (tool === 'web_search') {
    return JSON.stringify({
      compressed: true,
      tool,
      status: value.status,
      note: '历史联网检索结果已压缩，如需最新信息请重新调用 web_search',
    });
  }
  return JSON.stringify({ compressed: true, tool, note: '历史详细内容已压缩，如需查看明细可重新查询' });
}

export async function runLiteTask(opts: LiteTaskOptions): Promise<TaskAnswer> {
  assertModelSend(opts.question);
  await restoreToolMode(opts.destination);
  if (!nativeToolEndpoint(opts.destination.baseUrl, opts.destination.model)) {
    throw new AgentError('protocol', '当前模型能力已变化，请重试');
  }

  const session = getOrCreateSession(opts.sessionKey, opts.destination);
  const turnCursor = opts.turnCursor ?? 0;
  const floor = revokedFloors.get(opts.sessionKey) ?? 0;
  if (!session.transcript.hasTurns() && opts.initialTurns?.length) {
    for (const prior of opts.initialTurns) {
      if (prior.turnCursor < floor || prior.turnCursor >= turnCursor) continue;
      if (!prior.user.trim() || !prior.assistant.trim()) continue;
      session.transcript.appendTurn(
        prior.turnCursor,
        opts.destination,
        [
          { role: 'user', content: prior.user },
          { role: 'assistant', content: prior.assistant },
        ],
        {},
      );
    }
  }
  if (opts.regenerate) {
    session.transcript.truncateFromTurn(turnCursor);
    for (const [ref, entry] of session.ledgerRefs.entries()) {
      if (entry.createdTurnCursor >= turnCursor) session.ledgerRefs.delete(ref);
    }
    session.privateRecords = session.privateRecords.filter((entry) => entry.turnCursor < turnCursor);
  }

  const steps: string[] = [];
  let proposal: ActionProposal | undefined;
  let currentObsMeta: { sourceKeys: LiteSource[]; verify?: (s?: AbortSignal) => Promise<void> } | undefined;
  const completedDataMeta: Array<{ sourceKeys: LiteSource[]; verify?: (s?: AbortSignal) => Promise<void> }> = [];

  const ctx = createToolsContext({
    today: opts.today,
    question: opts.question,
    destination: opts.destination,
    autoRecall: opts.autoRecall ?? (await getSetting('life.autoRecall')),
    allowedSources: opts.allowedSources,
    memory: opts.memory,
    privateRecords: session.privateRecords.map((entry) => entry.record),
    onSearch: opts.onSearch,
    searchFn: opts.searchFn,
    turnCursor,
    ledgerRefs: session.ledgerRefs,
    nextRef: () => `L${++session.refSeq}`,
    onObservation: (info) => {
      const src = info.sourceKey as LiteSource;
      if (!currentObsMeta) currentObsMeta = { sourceKeys: [src], verify: info.verify };
      else {
        currentObsMeta.sourceKeys.push(src);
        currentObsMeta.verify = info.verify;
      }
    },
    onProposal: (p) => {
      proposal = p;
    },
  });

  const dataToolNames = new Set(['query_ledger', 'query_life', 'query_plans', 'query_habits', 'query_records']);
  const tools = createLiteTools(ctx).map((tool) => ({
    ...tool,
    async run(args: Record<string, unknown>, sig: AbortSignal) {
      const name = tool.schema.function.name;
      opts.onStep?.(TOOL_STEPS[name] ?? name);
      if (name !== 'web_search') steps.push(TOOL_STEPS[name] ?? name);
      currentObsMeta = undefined;
      const out = await tool.run(args, sig);
      if (dataToolNames.has(name)) {
        completedDataMeta.push(currentObsMeta ?? { sourceKeys: [] });
      }
      currentObsMeta = undefined;
      return out;
    },
  }));

  const userContent = opts.memory ? `[参考个人记忆：${opts.memory}]\n\n${opts.question}` : opts.question;
  const initialUserMsg = { role: 'user', content: userContent };
  const requestFn = opts.requestFn ?? requestToolTurn;

  const webSearchAvailable = canUseLiteWebSearch({
    question: opts.question,
    destination: opts.destination,
    allowedSources: opts.allowedSources,
  });
  const systemPrompt = buildSystemPrompt(opts.today, opts.allowedSources, webSearchAvailable);

  const signals = [opts.signal, session.lifetime.signal, ...(opts.stopSignal ? [opts.stopSignal] : [])];
  if (signals.some((signal) => signal.aborted)) return { reply: '', steps, sources: [], records: [], cancelled: true };
  const linkedController = new AbortController();
  const abortLinked = () => linkedController.abort();
  for (const signal of signals) signal.addEventListener('abort', abortLinked, { once: true });
  try {
    const beforeModelRequest = async (sig: AbortSignal) => {
      sig.throwIfAborted();
      assertModelSend(opts.question);
      await guard(opts.destination, sig, opts.check);
      ctx.autoRecall = opts.autoRecall ?? (await getSetting('life.autoRecall'));
      let currentMemoryTexts: Set<string> | undefined;
      await session.transcript.revalidate(sig, {
        autoRecall: ctx.autoRecall,
        onInvalidate: (src) => session.consent.revoke(src),
        verifyMemory: async (memoryText, s) => {
          s.throwIfAborted();
          if (!currentMemoryTexts) {
            const rows = await listPersonalMemories();
            currentMemoryTexts = new Set(rows.map((m) => m.text));
          }
          const lines = memoryText.split('\n').map((line) => line.trim()).filter(Boolean);
          return lines.length > 0 && lines.every((line) => currentMemoryTexts!.has(line));
        },
      });
    };
    ctx.check = () => beforeModelRequest(linkedController.signal);

    const request = async (loopMessages: unknown[], loopTools: unknown[], sig: AbortSignal) => {
      // loopMessages[0] 为占位系统提示词，由 transcript.buildRequestMessages 组装完整跨轮历史
      const currentTurnSlice = loopMessages.slice(1) as Array<Record<string, unknown>>;
      const built = session.transcript.buildRequestMessages(systemPrompt, currentTurnSlice, opts.destination, 60_000);
      opts.onStep?.(loopTools.length ? '思考下一步' : '整理回复');
      sig.throwIfAborted();
      const out = await requestFn(opts.destination, {
        messages: built,
        tools: loopTools,
        parallel: false,
        signal: sig,
        check: () => beforeModelRequest(sig),
      });
      if (!isObject(out)) throw new AgentError('format', '模型回复格式无效');
      return {
        content: typeof out.content === 'string' ? out.content : undefined,
        tool_calls: Array.isArray(out.tool_calls) ? out.tool_calls : undefined,
      };
    };

    const allowedSet = opts.allowedSources?.length ? new Set<LiteSource>(opts.allowedSources) : undefined;
    const formattedTarget = formatModelDestination(opts.destination);
    const authorize = async (source: LiteSource, sig: AbortSignal): Promise<boolean> => {
      if (allowedSet && !allowedSet.has(source)) return false;
      if (session.consent.isGranted(source, opts.destination)) return true;
      const ans = await opts.confirm(
        {
          kind: 'read',
          title: `允许读取${SOURCE_NAMES[source]}？`,
          target: formattedTarget,
          content: '',
          description: '仅当前对话有效，可随时撤回。',
          accept: '允许读取',
          decline: '暂不允许',
        },
        sig,
      );
      sig.throwIfAborted();
      if (!ans) throw new DOMException('已取消任务', 'AbortError');
      if (ans === 'yes') {
        session.consent.grant(source, opts.destination);
        return true;
      }
      return false;
    };

    const loopRes = await runLiteLoop({
      messages: [{ role: 'system', content: systemPrompt }, initialUserMsg],
      tools,
      beforeModelRequest,
      request,
      authorize,
      signal: linkedController.signal,
      maxSteps: opts.maxSteps ?? 8,
      timeoutMs: opts.timeoutMs ?? 120_000,
    });

    // 把本轮新生成的观察元信息与 callId 关联，供后续轮次失效复核与压缩
    const turnToolMeta: Record<string, ToolRecordMeta> = {};
    let metaCursor = 0;
    for (const obs of loopRes.observations) {
      const entry = !obs.isError && dataToolNames.has(obs.tool) ? completedDataMeta[metaCursor++] : undefined;
      turnToolMeta[obs.callId] = {
        toolName: obs.tool,
        sourceKeys: entry?.sourceKeys ?? [],
        verify: entry?.verify,
        summaryText: summarizeObservation(obs.tool, obs.value),
      };
    }

    if (loopRes.status === 'stopped' || linkedController.signal.aborted) {
      return { reply: '', steps, sources: [], records: [], cancelled: true };
    }

    if (loopRes.status === 'failed') {
      if (!ctx.records.length) {
        if (loopRes.error instanceof Error) throw loopRes.error;
        throw new Error('智能体执行失败，请稍后重试');
      }
      const errMsg = loopRes.error instanceof Error ? loopRes.error.message : '本次请求中断';
      for (const record of ctx.records) session.privateRecords.push({ turnCursor, record });
      return {
        reply: `${errMsg}。已查到的部分依据保留在下方。`,
        steps,
        sources: ctx.records.map((r) => ({ label: r.label, text: r.local })),
        records: ctx.records,
        partial: true,
        proposal,
        ...(ctx.latestSearch ? { search: structuredClone(ctx.latestSearch) } : {}),
      };
    }

    const trials: LiteTrialSnapshot[] = [...ctx.turnTrials.values()];
    for (const t of trials) {
      const matched = ctx.records.find((r) => r.ledger && r.ledger.plans === t.review.plans);
      if (matched) {
        matched.ledger = t.review;
        matched.local = trialReply(t.review);
        matched.verify = async (s) => {
          await recheck(t.review, { op: 'inspect' }, s);
        };
      } else {
        ctx.records.push({
          label: '本机试算',
          local: trialReply(t.review),
          ledger: t.review,
          payload: null,
          verify: async (s) => {
            await recheck(t.review, { op: 'inspect' }, s);
          },
        });
      }
    }

    const historicalObs = session.transcript.getValidToolValues(opts.destination);
    const baseReply = loopRes.reply || (loopRes.status === 'budget' ? '已达到本轮步数或时间上限，以上为目前核对到的结果。' : '本次未返回正文回答。');
    const checked = applyMoneyCheck({
      reply: baseReply,
      userQuestion: opts.question,
      observations: [...historicalObs, ...loopRes.observations.filter((o: LiteObservation) => !o.isError)],
      trials,
    });

    // 记录完整一轮到线性历史（保存最终核验后的 assistant 回复）
    const turnMsgs = loopRes.messages.slice(1) as Array<Record<string, unknown>>;
    if (turnMsgs.length && turnMsgs.at(-1)?.role === 'assistant') {
      turnMsgs[turnMsgs.length - 1] = { ...turnMsgs.at(-1)!, content: checked.reply };
    }
    session.transcript.appendTurn(turnCursor, opts.destination, turnMsgs, turnToolMeta);
    for (const record of ctx.records) session.privateRecords.push({ turnCursor, record });

    const usedSessionLocalData = session.consent.grantedList(opts.destination).length > 0 || session.privateRecords.length > 0;
    return {
      reply: checked.reply,
      steps,
      sources: ctx.records.map((r) => ({ label: r.label, text: r.local })),
      records: ctx.records,
      partial: loopRes.status === 'budget',
      proposal,
      ...(usedSessionLocalData ? { usedSessionLocalData: true } : {}),
      ...(ctx.latestSearch ? { search: structuredClone(ctx.latestSearch) } : {}),
      ...(trials.length ? { liteTrials: trials } : {}),
    };
  } finally {
    for (const signal of signals) signal.removeEventListener('abort', abortLinked);
  }
}
