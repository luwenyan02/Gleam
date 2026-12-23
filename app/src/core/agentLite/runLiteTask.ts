import type { ActionProposal } from '../actionProposal';
import { nativeToolEndpoint, restoreToolMode } from '../aiChatOptions';
import { formatModelDestination } from '../aiModels';
import { deliveryOnStop, trackDelivery, type DeliveryLevel, type DeliveryRecord } from '../deliveryState';
import { isObject } from '../mcpSchema';
import { taskQueryTool } from '../ledgerPlan';
import { assertModelSend, oneUsePermit } from '../outbound';
import { requestToolTurn } from '../repo/aiRepo';
import type { QueryReview } from '../repo/ledgerPlanner';
import { recheck, trialReply } from '../repo/ledgerRecheck';
import { guard, type Destination } from '../repo/readPlanner';
import { getSetting } from '../repo/settingsRepo';
import { listPersonalMemories } from '../repo/personalMemoryRepo';
import type { AgentOptions, ReviewChoiceOption, TaskAnswer } from '../repo/taskAgent';
import type { TaskData } from '../repo/taskData';
import { AgentError, type ToolRequest } from '../taskLoop';
import type { ChatWebSearch } from '../types';
import { autoChoice, covers, createSessionSend, exposures, safeTotals, type AutoChoice, type SendWindow, type SessionSend } from './sessionSend';
import { createSessionConsent, destinationKey, type SessionConsent } from './consent';
import {
  runLiteLoop,
  type LiteObservation,
  type LitePendingReview,
  type LiteReadDetail,
  type LiteReviewOption,
  type LiteSource,
} from './loop';
import { applyMoneyCheck, extractCnyAmountsFen } from './money';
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
    '查账先调用 query_ledger（默认仅发送汇总，不含逐笔明细；仅在用户明确核对具体流水或逐笔试算时设 analysis="detail" 并由用户在核对面板切换后发送），已获准逐笔明细的 ref 可调用 ledger_trial 排除/恢复/重置；查询用户已保存的日程、待办或「我的安排」时，调用 query_plans（可按 filter=all/today/upcoming/undated/overdue、日期范围 from/to 或关键词 terms 筛选）；起草安排或心愿请调用 draft_action。',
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
  destination: Destination;
  lifetime: AbortController;
  consent: SessionConsent;
  send?: SessionSend;
  transcript: LiteTranscript;
  ledgerRefs: ToolsContext['ledgerRefs'];
  privateRecords: Array<{ turnCursor: number; record: TaskData }>;
  refSeq: number;
}

const sessions = new Map<string, LiteSessionState>();
const revokedFloors = new Map<string, number>();

function currentSession(sessionKey: string, destination: Destination): LiteSessionState | undefined {
  const state = sessions.get(sessionKey);
  if (!state || destinationKey(state.destination) === destinationKey(destination)) return state;
  resetLiteSession(sessionKey);
}

function getOrCreateSession(sessionKey: string, destination: Destination): LiteSessionState {
  let state = currentSession(sessionKey, destination);
  if (!state) {
    state = {
      destination: {baseUrl:destination.baseUrl,model:destination.model},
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

export function getLiteSendSources(key: string, destination: Destination): LiteSource[] {
  return [...(currentSession(key,destination)?.send?.sources ?? [])];
}

export function getLiteSendWindow(key: string, destination: Destination): SendWindow | undefined {
  const send = currentSession(key,destination)?.send;
  return send && {...send.window};
}

export async function authorizeLiteSend(key: string, destination: Destination, sources: readonly LiteSource[], window: SendWindow, floor = 0) {
  const session = getOrCreateSession(key,destination);
  const grant = await createSessionSend(destination,sources,window);
  session.lifetime.signal.throwIfAborted();
  if (session.send || session.consent.grantedList(destination).length) revokeLiteSessionConsent(key,floor);
  getOrCreateSession(key,destination).send = grant;
}

export function revokeLiteSend(key: string, source: LiteSource, floor: number) {
  const grant = sessions.get(key)?.send;
  if (!grant?.sources.delete(source)) return;
  // 旧上下文、在途请求和试算可能混用多项来源。整体失效，只迁移仍有效的发送授权。
  const destination = sessions.get(key)!.destination;
  revokeLiteSessionConsent(key,floor);
  if (grant.sources.size) getOrCreateSession(key,destination).send = grant;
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

interface ApprovedGrant {
  payloadJson: string;
  verify: (signal?: AbortSignal) => Promise<void>;
  hasSensitiveDetail: boolean;
  sourceKeys: LiteSource[];
  periods: Array<{ source: LiteSource; from: string; to: string }>;
  deliveries: DeliveryRecord[];
  ledger?: QueryReview;
  level: DeliveryLevel;
  once: boolean;
  automatic: boolean;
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

function pickOptionForMode(options: LiteReviewOption[], mode: 'summary' | 'audit' | 'detail'): LiteReviewOption {
  const exact = options.find((o) => o.id === mode);
  if (exact) return exact;
  if (mode === 'detail') {
    const audit = options.find((o) => o.id === 'audit');
    if (audit) return audit;
  }
  return options[0];
}

function buildMultiItemContent(pending: LitePendingReview[], mode: 'summary' | 'audit' | 'detail'): string {
  const payloadObj: Record<string, unknown> = {};
  pending.forEach((item, idx) => {
    const chosen = pickOptionForMode(item.pkg.options, mode);
    const key = `${idx + 1}. ${item.pkg.label}`;
    payloadObj[key] = chosen.payload;
  });
  return JSON.stringify(payloadObj, null, 2);
}

function buildMultiItemSummary(pending: LitePendingReview[], mode: 'summary' | 'audit' | 'detail'): string {
  return pending
    .map((item, idx) => `${idx + 1}. ${pickOptionForMode(item.pkg.options, mode).fieldSummary}`)
    .join('\n');
}

export async function runLiteTask(opts: LiteTaskOptions): Promise<TaskAnswer> {
  assertModelSend(opts.question);
  await restoreToolMode(opts.destination);
  if (!nativeToolEndpoint(opts.destination.baseUrl, opts.destination.model)) {
    throw new AgentError('protocol', '当前模型能力已变化，请重试');
  }

  let session = getOrCreateSession(opts.sessionKey, opts.destination);
  if (session.send && !await session.send.current()) {
    revokeLiteSessionConsent(opts.sessionKey,opts.turnCursor);
    session = getOrCreateSession(opts.sessionKey,opts.destination);
  }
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
  const deliveryRecords: DeliveryRecord[] = [];
  const approvedGrants = new Map<string, ApprovedGrant>();
  const pendingLocalOnlyItems: LitePendingReview[] = [];
  const turnSources = new Set<LiteSource>();
  const turnPeriods: Array<{ source: LiteSource; from: string; to: string }> = [];
  let turnHasSensitiveDetail = false;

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
    onProposal: (p) => {
      proposal = p;
    },
    onDelivery: (delivery) => {
      deliveryRecords.push(delivery);
      trackDelivery(opts.signal, delivery);
    },
  });

  const registry = createLiteTools(ctx);
  // 仅为已授权的只读工具声明实际可用的文字字段，不改变其他协议或全局工具定义。
  const ledger = registry.find(tool => tool.schema.function.name === 'query_ledger');
  if (ledger && session.send?.sources.has('ledger')) {
    const schema = structuredClone(taskQueryTool);
    schema.function.parameters.properties.queries.items.properties.analysis.description =
      'summary 统计合计，audit 核对商家、账户名和脱敏备注，detail 逐笔金额或试算（另行确认）。';
    ledger.schema = schema;
  }
  const tools = registry.map((tool) => ({
    ...tool,
    async run(args: Record<string, unknown>, sig: AbortSignal) {
      const name = tool.schema.function.name;
      opts.onStep?.(TOOL_STEPS[name] ?? name);
      if (name !== 'web_search') steps.push(TOOL_STEPS[name] ?? name);
      if (tool.external && session.send?.sources.size) {
        const ok = await opts.confirm({kind:'search',title:'允许本次联网搜索？',
          target:formatModelDestination(opts.destination),content:String(args.query??''),
          description:'本会话的自动发送不包括联网搜索。请核对本次检索词。',
          accept:'允许搜索',decline:'不搜索'},sig);
        sig.throwIfAborted();
        if (ok !== 'yes') return {searched:false,note:'未获授权，本次没有联网搜索'};
      }
      return await tool.run(args, sig);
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
      if (session.send && !await session.send.current()) {
        revokeLiteSessionConsent(opts.sessionKey,turnCursor+1);
        throw new AgentError('stale','AI 配置已变化，请重新授权');
      }
      if (!ctx.autoRecall && opts.autoRecall == null) session.send?.sources.delete('memory');
      let currentMemoryTexts: Set<string> | undefined;
      await session.transcript.revalidate(sig, {
        autoRecall: ctx.autoRecall,
        onInvalidate: (src) => {
          session.consent.revoke(src);
          if (src !== 'memory' || opts.autoRecall == null) session.send?.sources.delete(src);
        },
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

    const requestScope = { allowedSources: opts.allowedSources, inheritedSources: turnSources };

    const request = async (loopMessages: unknown[], loopTools: unknown[], sig: AbortSignal) => {
      // loopMessages[0] 为占位系统提示词，由 transcript.buildRequestMessages 组装跨轮过滤后的上下文
      const currentTurnSlice = loopMessages.slice(1) as Array<Record<string, unknown>>;

      // 只对实际待发送的一次性内容使用核对许可。已发送的日记和逐笔金额不在后续步骤重放。
      const outbound = currentTurnSlice.map(msg => {
        if (msg.role !== 'tool' || typeof msg.tool_call_id !== 'string') return msg;
        const grant = approvedGrants.get(msg.tool_call_id);
        return grant?.once && grant.deliveries.some(d=>d.phase==='delivered')
          ? {...msg,content:JSON.stringify({withheld:true,note:'该结果已核对一次，本次未重复发送'})} : msg;
      });
      const verifyCurrent = async () => {
        for (const msg of currentTurnSlice) {
          if (msg.role !== 'tool' || typeof msg.tool_call_id !== 'string') continue;
          const grant = approvedGrants.get(msg.tool_call_id);
          if (!grant) continue;
          if (msg.content !== grant.payloadJson || (grant.automatic &&
              grant.sourceKeys.some(src=>!session.send?.sources.has(src)))) {
            throw new AgentError('stale', '待发送内容或授权已变化，请重新查询');
          }
          try { await grant.verify(sig); }
          catch (err) {
            sig.throwIfAborted();
            for (const src of grant.sourceKeys) {
              session.consent.revoke(src);
              session.send?.sources.delete(src);
            }
            throw new AgentError('stale',err instanceof Error ? err.message : '本机原记录已变更，请重新查询');
          }
        }
      };
      await verifyCurrent();
      const build = () => session.transcript.buildRequestMessages(systemPrompt, outbound, opts.destination, 60_000, requestScope);
      const built = build();
      opts.onStep?.(loopTools.length ? '思考下一步' : '整理回复');
      sig.throwIfAborted();

      const pendingDeliveries = deliveryRecords.filter((d) => d.phase === 'confirmed');
      const consumePermit = oneUsePermit(() => [destinationKey(opts.destination), built]);

      const out = await requestFn(opts.destination, {
        messages: built,
        tools: loopTools,
        parallel: false,
        signal: sig,
        check: async () => {
          await beforeModelRequest(sig);
          await verifyCurrent();
          if (JSON.stringify(build()) !== JSON.stringify(built)) throw new AgentError('stale','历史资料已变化，请重新查询');
        },
        beforeSubmit: () => {
          sig.throwIfAborted();
          if (!consumePermit()) {
            throw new AgentError('stale', '待发送内容或目的地已变化，请重新核对');
          }
        },
        onSubmitting: () => {
          for (const d of pendingDeliveries) {
            if (d.phase === 'confirmed') d.phase = 'attempted';
          }
        },
      });
      if (!isObject(out)) throw new AgentError('format', '模型回复格式无效');

      // 仅在 HTTP 200 正常返回后升级为已送达，并同步更新关联账单卡片的真实 sentMode
      for (const d of pendingDeliveries) {
        if (d.phase === 'confirmed' || d.phase === 'attempted') d.phase = 'delivered';
      }
      for (const grant of approvedGrants.values()) {
        if (grant.ledger && grant.deliveries.some((d) => d.phase === 'delivered')) {
          if (grant.level === 'summary' || grant.level === 'audit' || grant.level === 'detail') {
            grant.ledger.sentMode = grant.level;
          }
        }
      }

      return {
        content: typeof out.content === 'string' ? out.content : undefined,
        tool_calls: Array.isArray(out.tool_calls) ? out.tool_calls : undefined,
      };
    };

    const allowedSet = opts.allowedSources?.length ? new Set<LiteSource>(opts.allowedSources) : undefined;
    const formattedTarget = formatModelDestination(opts.destination);
    const authorize = async (source: LiteSource, sig: AbortSignal, detail?: LiteReadDetail): Promise<boolean> => {
      if (allowedSet && !allowedSet.has(source)) return false;
      const scope = detail?.scope ?? 'bounded';
      if (covers(session.send,source,detail?.periods)) return true;
      if (session.consent.isGranted(source, opts.destination, scope)) return true;
      const description =
        scope === 'all'
          ? detail?.description
            ? `${detail.description}。将读取全部历史，读取后可只看本机。`
            : '将读取全部历史，读取后可只看本机。'
          : detail?.description
            ? `${detail.description}。仅当前对话有效，读取后可只看本机。`
            : '仅当前对话有效，读取后可只看本机。';
      const ans = await opts.confirm(
        {
          kind: 'read',
          title: `允许读取${SOURCE_NAMES[source]}？`,
          target: formattedTarget,
          content: '',
          description,
          accept: '允许读取',
          decline: '暂不允许',
        },
        sig,
      );
      sig.throwIfAborted();
      if (!ans) throw new DOMException('已取消任务', 'AbortError');
      if (ans === 'yes') {
        session.consent.grant(source, opts.destination, scope);
        return true;
      }
      return false;
    };

    const reviewManual = async (
      pending: LitePendingReview[], sig: AbortSignal, chosenByCall: Map<string, LiteReviewOption>,
    ) => {
      let ans: 'yes' | 'no' | false;
      if (pending.length === 1) {
        const item = pending[0];
        const options = item.pkg.options;
        let selected = options[0];
        const choices: ReviewChoiceOption[] | undefined =
          options.length > 1
            ? options.map((opt) => ({
                id: opt.id,
                label: opt.label,
                acceptLabel: opt.acceptLabel,
                summary: opt.fieldSummary,
                content: JSON.stringify(opt.payload, null, 2),
              }))
            : undefined;
        ans = await opts.confirm(
          {
            kind: 'result',
            title: `核对发给模型的${item.pkg.label}`,
            target: formattedTarget,
            summary: selected.fieldSummary,
            content: JSON.stringify(selected.payload, null, 2),
            description: item.pkg.sourceKeys.includes('diary')
              ? '含日记，仅本次发送。选择「只看本机」不会发送。'
              : item.pkg.record.ledger && !safeTotals(item.pkg.record.ledger,selected.payload)
              ? '可能含单笔金额，请单独确认本次发送。'
              : '仅本次发送给当前模型。选择「只看本机」不会发送。',
            accept: selected.acceptLabel,
            decline: '只看本机',
            ...(choices
              ? {
                  choices,
                  onChoose: (choiceId: string) => {
                    const matched = options.find((o) => o.id === choiceId);
                    if (matched) selected = matched;
                  },
                }
              : {}),
          },
          sig,
        );
        chosenByCall.set(item.callId, selected);
      } else {
        let selectedMode: 'summary' | 'audit' | 'detail' = 'summary';
        const hasDetail = pending.some((it) => it.pkg.options.some((o) => o.id === 'detail'));
        const hasAudit = pending.some((it) => it.pkg.options.some((o) => o.id === 'audit'));
        const choices: ReviewChoiceOption[] = [];
        if (hasDetail || hasAudit) {
          choices.push({
            id: 'summary',
            label: '仅发送汇总',
            acceptLabel: '发送汇总',
            summary: buildMultiItemSummary(pending, 'summary'),
            content: buildMultiItemContent(pending, 'summary'),
          });
          if (hasAudit && !hasDetail) {
            choices.push({
              id: 'audit',
              label: '含匹配线索',
              acceptLabel: '发送匹配线索',
              summary: buildMultiItemSummary(pending, 'audit'),
              content: buildMultiItemContent(pending, 'audit'),
            });
          }
          if (hasDetail) {
            choices.push({
              id: 'detail',
              label: '含明细内容',
              acceptLabel: '发送含明细内容',
              summary: buildMultiItemSummary(pending, 'detail'),
              content: buildMultiItemContent(pending, 'detail'),
            });
          }
        }
        ans = await opts.confirm(
          {
            kind: 'result',
            title: `核对发给模型的本机结果（共 ${pending.length} 项）`,
            target: formattedTarget,
            summary: buildMultiItemSummary(pending, selectedMode),
            content: buildMultiItemContent(pending, selectedMode),
            description: '确认后发给当前模型；点「只看本机」不外发。',
            accept: choices[0]?.acceptLabel ?? '发送汇总',
            decline: '只看本机',
            ...(choices.length > 1
              ? {
                  choices,
                  onChoose: (choiceId: string) => {
                    if (choiceId === 'summary' || choiceId === 'audit' || choiceId === 'detail') {
                      selectedMode = choiceId;
                    }
                  },
                }
              : {}),
          },
          sig,
        );
        for (const item of pending) {
          chosenByCall.set(item.callId, pickOptionForMode(item.pkg.options, selectedMode));
        }
      }

      sig.throwIfAborted();

      return ans === 'yes';
    };

    const reviewStep = async (
      pending: LitePendingReview[],
      sig: AbortSignal,
    ): Promise<{ action: 'send'; approved: Map<string, unknown> } | { action: 'local_only' }> => {
      sig.throwIfAborted();
      const chosenByCall = new Map<string, LiteReviewOption>();
      const automatic = new Map<string, AutoChoice>();
      const reviews: LitePendingReview[][] = [];
      const ordinary: LitePendingReview[] = [];
      const prior = [...(session.send?.totals ?? [])];
      for (const item of pending) {
        const choice = await autoChoice(session.send,item.pkg,prior);
        if (choice) {
          prior.push(...(choice.totals??[]));
          automatic.set(item.callId,choice);
          chosenByCall.set(item.callId,choice.option);
        } else if (item.pkg.sourceKeys.some(s=>s==='diary'||s==='ledger')) {
          reviews.push([item]);
        } else ordinary.push(item);
      }
      if (session.send && reviews.some(([item])=>item.pkg.sourceKeys.includes('ledger'))) {
        // 同批存在须单独批准的账单时，不能先假定用户会选哪一级明细。
        for (const item of pending) {
          if (!item.pkg.sourceKeys.includes('ledger')) continue;
          if (automatic.delete(item.callId)) reviews.push([item]);
        }
        prior.length = session.send.totals.length;
        for (const item of pending) {
          if (item.pkg.record.ledger) prior.push(...exposures(item.pkg.record.ledger));
        }
      }
      if (ordinary.length) reviews.push(ordinary);
      // 同一步先收齐所有确认，再统一生效。任一选择“只看本机”均不提交本步任何结果。
      for (const review of reviews) {
        if (await reviewManual(review,sig,chosenByCall)) continue;
        for (const item of pending) {
          item.pkg.onLocalOnly?.();
          for (const src of item.pkg.sourceKeys) turnSources.add(src);
          turnPeriods.push(...item.pkg.periods);
          pendingLocalOnlyItems.push(item);
        }
        return { action: 'local_only' };
      }

      // 获准外发前复核本机原件快照，防止确认弹窗停留期间记录被修改
      for (const item of pending) {
        try {
          await item.pkg.record.verify(sig);
          await automatic.get(item.callId)?.verify?.();
        } catch (err) {
          sig.throwIfAborted();
          for (const src of item.pkg.sourceKeys) { session.consent.revoke(src); session.send?.sources.delete(src); }
          throw new AgentError('stale', err instanceof Error && err.message ? err.message : '本机原记录已变更，请重新查询');
        }
      }

      if (session.send) session.send.totals=prior;
      const approved = new Map<string, unknown>();
      for (const item of pending) {
        const chosen = chosenByCall.get(item.callId);
        if (!chosen) throw new AgentError('stale','缺少本次发送确认');
        const approvedAuto = automatic.get(item.callId);
        const singleUse = item.pkg.sourceKeys.includes('diary') || item.pkg.toolName === 'ledger_trial' ||
          (item.pkg.sourceKeys.includes('ledger') && (!item.pkg.record.ledger || chosen.id === 'detail' ||
            !safeTotals(item.pkg.record.ledger, chosen.payload)));
        const beforeLen = deliveryRecords.length;
        item.pkg.onApproved?.(chosen);
        const addedDeliveries = deliveryRecords.slice(beforeLen);
        const payloadJson = JSON.stringify(chosen.payload);
        approved.set(item.callId, chosen.payload);
        approvedGrants.set(item.callId, {
          payloadJson,
          verify: async s => {
            await item.pkg.record.verify(s);
            await approvedAuto?.verify?.();
          },
          automatic: !!approvedAuto,
          once: singleUse,
          hasSensitiveDetail: chosen.hasSensitiveDetail || singleUse,
          sourceKeys: [...item.pkg.sourceKeys],
          periods: [...item.pkg.periods],
          deliveries: addedDeliveries,
          ledger: item.pkg.record.ledger,
          level: chosen.id,
        });
        for (const src of item.pkg.sourceKeys) turnSources.add(src);
        turnPeriods.push(...item.pkg.periods);
        if (chosen.hasSensitiveDetail || singleUse) turnHasSensitiveDetail = true;
      }
      return { action: 'send', approved };
    };

    const loopRes = await runLiteLoop({
      messages: [{ role: 'system', content: systemPrompt }, initialUserMsg],
      tools,
      beforeModelRequest,
      request,
      authorize,
      reviewStep,
      signal: linkedController.signal,
      maxSteps: opts.maxSteps ?? 8,
      timeoutMs: opts.timeoutMs ?? 120_000,
    });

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

    if (loopRes.status === 'stopped' || linkedController.signal.aborted) {
      return { reply: deliveryOnStop(opts.signal), steps, sources: [], records: [], cancelled: true, deliveryRecords };
    }

    // 把本轮新生成的观察元信息与 callId 关联，供后续轮次失效复核使用
    const turnToolMeta: Record<string, ToolRecordMeta> = {};
    for (const obs of loopRes.observations) {
      const grant = approvedGrants.get(obs.callId);
      if (grant) {
        turnToolMeta[obs.callId] = {
          toolName: obs.tool,
          sourceKeys: grant.sourceKeys,
          verify: grant.verify,
          summaryText: summarizeObservation(obs.tool, obs.value),
          hasSensitiveDetail: grant.hasSensitiveDetail,
          verifiedTotals: obs.tool === 'query_ledger' && grant.level === 'summary' &&
            grant.deliveries.some(d=>d.phase==='delivered') && isObject(obs.value) && Array.isArray(obs.value.groups)
            ? obs.value.groups.flatMap(g=>isObject(g) && isObject(g.summary)
              ? Object.entries(g.summary).flatMap(([k,v])=>['expenseFen','incomeFen','loanFen','transferFen'].includes(k) &&
                  typeof v==='number' && Number.isSafeInteger(v) ? [v] : [])
              : [])
            : undefined,
        };
      } else if (!obs.isError && obs.tool === 'ledger_trial') {
        const ref = isObject(obs.value) && typeof obs.value.ref === 'string' ? obs.value.ref : undefined;
        const refEntry = ref ? session.ledgerRefs.get(ref) : undefined;
        turnSources.add('ledger');
        turnToolMeta[obs.callId] = {
          toolName: obs.tool,
          sourceKeys: ['ledger'],
          verify: refEntry
            ? async (s) => {
                await recheck(refEntry.review, { op: 'inspect' }, s);
              }
            : undefined,
          summaryText: summarizeObservation(obs.tool, obs.value),
          hasSensitiveDetail: false,
        };
      } else {
        turnToolMeta[obs.callId] = {
          toolName: obs.tool,
          sourceKeys: [],
          summaryText: summarizeObservation(obs.tool, obs.value),
        };
      }
    }

    if (loopRes.status === 'local_only') {
      const hadEarlierOutbound = deliveryRecords.some((d) => d.phase === 'delivered' || d.phase === 'attempted');
      const header = hadEarlierOutbound
        ? '本轮较早获准的内容已发送；本次新增结果仅在本机查看，未发给模型。'
        : '本次结果仅在本机查看，未发给模型。';
      const bodyParts = pendingLocalOnlyItems.map((it) => it.pkg.localText.trim()).filter(Boolean);
      const localReply = bodyParts.length ? `${header}\n\n${bodyParts.join('\n\n')}` : header;

      session.transcript.appendTurn(
        turnCursor,
        opts.destination,
        [initialUserMsg, { role: 'assistant', content: localReply }],
        turnToolMeta,
        {
          sources: [...turnSources],
          periods: turnPeriods,
          hadLocalOnly: true,
          hadSensitiveDetail: turnHasSensitiveDetail,
          hadMemoryPrefix: Boolean(opts.memory),
        },
      );
      for (const record of ctx.records) session.privateRecords.push({ turnCursor, record });

      return {
        reply: localReply,
        steps,
        sources: ctx.records.map((r) => ({ label: r.label, text: r.local })),
        records: ctx.records,
        localOnly: true,
        showResults: true,
        usedSessionLocalData: true,
        ...(deliveryRecords.length ? { deliveryRecords } : {}),
        proposal,
        ...(ctx.latestSearch ? { search: structuredClone(ctx.latestSearch) } : {}),
        ...(trials.length ? { liteTrials: trials } : {}),
      };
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
        ...(deliveryRecords.length ? { deliveryRecords } : {}),
        proposal,
        ...(ctx.latestSearch ? { search: structuredClone(ctx.latestSearch) } : {}),
      };
    }

    const localTotals = new Set<number>();
    const historicalObs = session.transcript.getValidToolValues(opts.destination, requestScope, localTotals);
    const baseReply = loopRes.reply || (loopRes.status === 'budget' ? '已达到本轮步数或时间上限，以上为目前核对到的结果。' : '本次未返回正文回答。');
    if (localTotals.size && extractCnyAmountsFen(baseReply).some(fen => localTotals.has(fen) || localTotals.has(-fen))) {
      turnSources.add('ledger');
      turnHasSensitiveDetail = true;
    }
    const checked = applyMoneyCheck({
      localTotals,
      reply: baseReply,
      userQuestion: opts.question,
      observations: [...historicalObs, ...loopRes.observations.filter((o: LiteObservation) => !o.isError)],
      trials,
    });

    // 记录完整一轮到线性历史（保存最终核验后的 assistant 回复及方案 B 元信息）
    const turnMsgs = loopRes.messages.slice(1) as Array<Record<string, unknown>>;
    if (turnMsgs.length && turnMsgs.at(-1)?.role === 'assistant') {
      turnMsgs[turnMsgs.length - 1] = { ...turnMsgs.at(-1)!, content: checked.reply };
    }
    session.transcript.appendTurn(turnCursor, opts.destination, turnMsgs, turnToolMeta, {
      sources: [...turnSources],
      periods: turnPeriods,
      hadLocalOnly: false,
      hadSensitiveDetail: turnHasSensitiveDetail,
      hadMemoryPrefix: Boolean(opts.memory),
    });
    for (const record of ctx.records) session.privateRecords.push({ turnCursor, record });

    const usedSessionLocalData = turnSources.size > 0 || session.consent.grantedList(opts.destination).length > 0 || session.privateRecords.length > 0;
    return {
      reply: checked.reply,
      steps,
      sources: ctx.records.map((r) => ({ label: r.label, text: r.local })),
      records: ctx.records,
      partial: loopRes.status === 'budget',
      proposal,
      ...(deliveryRecords.length ? { deliveryRecords } : {}),
      ...(usedSessionLocalData ? { usedSessionLocalData: true } : {}),
      ...(ctx.latestSearch ? { search: structuredClone(ctx.latestSearch) } : {}),
      ...(trials.length ? { liteTrials: trials } : {}),
    };
  } finally {
    for (const signal of signals) signal.removeEventListener('abort', abortLinked);
  }
}
