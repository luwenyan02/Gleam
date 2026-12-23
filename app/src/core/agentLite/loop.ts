import { QueryPlanError } from '../ledgerPlan';
import { assertMcpArgs, isObject } from '../mcpSchema';
import type { TaskData } from '../repo/taskData';
import { parseTaskObject } from '../taskLoop';
import type { ReadScopeKind } from './consent';

export type LiteSource = 'ledger' | 'diary' | 'habits' | 'wish' | 'memory' | 'plans';

export class LiteToolError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface LiteReadDetail {
  periods?: Array<{from:string;to:string}>;
  scope: ReadScopeKind;
  description: string;
}

export interface LiteReviewOption {
  id: 'summary' | 'audit' | 'detail';
  label: string;
  acceptLabel: string;
  fieldSummary: string;
  payload: unknown;
  detailCount?: number;
  hasSensitiveDetail: boolean;
}

export interface LiteReviewPackage {
  readonly __liteReview: true;
  toolName: string;
  label: string;
  sourceKeys: LiteSource[];
  record: TaskData;
  localText: string;
  periods: Array<{ source: LiteSource; from: string; to: string }>;
  options: LiteReviewOption[];
  onApproved?: (chosen: LiteReviewOption) => void;
  onLocalOnly?: () => void;
}

export function isLiteReviewPackage(value: unknown): value is LiteReviewPackage {
  return isObject(value) && value.__liteReview === true && Array.isArray(value.options);
}

export interface LitePendingReview {
  callId: string;
  tool: string;
  args: unknown;
  pkg: LiteReviewPackage;
}

export interface LiteTool {
  schema: { type: string; function: { name: string; description: string; parameters: object } };
  sources?: (args: Record<string, unknown>) => LiteSource[];
  describeRead?: (args: Record<string, unknown>) => LiteReadDetail;
  /** 外部联网工具在同一步存在本机读取时需延后到本机结果核对通过后才执行。 */
  external?: boolean;
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export interface LiteObservation {
  callId: string;
  tool: string;
  args: unknown;
  value: unknown;
  isError?: boolean;
}

export interface LiteLoopOptions {
  messages: unknown[];
  tools: LiteTool[];
  beforeModelRequest?: (signal: AbortSignal) => Promise<void>;
  request: (messages: unknown[], tools: unknown[], signal: AbortSignal) => Promise<{ content?: string; tool_calls?: unknown[] }>;
  authorize: (source: LiteSource, signal: AbortSignal, detail?: LiteReadDetail) => Promise<boolean>;
  /** 同一执行步内的本机读取结果合并核对；用户选择「只看本机」时立即终止本轮后续模型与外部调用。 */
  reviewStep?: (
    pending: LitePendingReview[],
    signal: AbortSignal,
  ) => Promise<{ action: 'send'; approved: Map<string, unknown> } | { action: 'local_only' }>;
  signal: AbortSignal;
  maxSteps?: number;
  timeoutMs?: number;
  maxConsecutiveErrors?: number;
}

export interface LiteLoopResult {
  status: 'answered' | 'local_only' | 'stopped' | 'budget' | 'failed';
  reply: string;
  messages: unknown[];
  observations: LiteObservation[];
  error?: unknown;
}

interface ParsedCall {
  id: string;
  name: string;
  rawArguments: string;
}

const SOURCE_LABELS: Record<LiteSource, string> = {
  ledger: '账单',
  diary: '日记',
  habits: '打卡',
  wish: '心愿',
  memory: '个人记忆',
  plans: '我的安排',
};

function normalizeCalls(rawCalls: unknown[], step: number, usedIds: Set<string>): ParsedCall[] {
  return rawCalls.map((raw, index) => {
    const fn = isObject(raw) && isObject(raw.function) ? raw.function : undefined;
    const rawId = isObject(raw) && typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    let id = rawId && !usedIds.has(rawId) ? rawId : `step${step + 1}_call_${index + 1}`;
    let seq = 2;
    while (usedIds.has(id)) {
      id = `step${step + 1}_call_${index + 1}_${seq++}`;
    }
    usedIds.add(id);
    const name = typeof fn?.name === 'string' ? fn.name : '';
    const rawArguments = typeof fn?.arguments === 'string' ? fn.arguments : '';
    return { id, name, rawArguments };
  });
}

/** 精简线性执行循环：支持多源顺序读取授权、单步合并结果核对与「只看本机」安全终止。 */
export async function runLiteLoop(options: LiteLoopOptions): Promise<LiteLoopResult> {
  const maxSteps = Math.max(1, options.maxSteps ?? 8);
  const timeoutMs = Math.max(1, options.timeoutMs ?? 120_000);
  const maxErrors = Math.max(1, options.maxConsecutiveErrors ?? 3);

  const controller = new AbortController();
  let timedOut = false;
  let userStopped = options.signal.aborted;
  const onParentAbort = () => {
    userStopped = true;
    controller.abort(options.signal.reason);
  };
  if (options.signal.aborted) controller.abort(options.signal.reason);
  else options.signal.addEventListener('abort', onParentAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('任务超时'));
  }, timeoutMs);

  const abortedPromise = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) reject(controller.signal.reason);
    else controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  abortedPromise.catch(() => {});
  const race = <T>(p: Promise<T>): Promise<T> => Promise.race([p, abortedPromise]);

  const messages = [...options.messages];
  const usedCallIds = new Set<string>();
  for (const msg of messages) {
    if (!isObject(msg)) continue;
    if (typeof msg.tool_call_id === 'string' && msg.tool_call_id) usedCallIds.add(msg.tool_call_id);
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (isObject(tc) && typeof tc.id === 'string' && tc.id) usedCallIds.add(tc.id);
      }
    }
  }
  const observations: LiteObservation[] = [];
  const registry = new Map(options.tools.map((t) => [t.schema.function.name, t]));
  const toolSchemas = options.tools.map((t) => t.schema);
  let consecutiveErrors = 0;

  const summarizeOnBudget = async (): Promise<LiteLoopResult> => {
    if (controller.signal.aborted) {
      return { status: userStopped ? 'stopped' : 'budget', reply: '', messages, observations };
    }
    try {
      await race(options.beforeModelRequest?.(controller.signal) ?? Promise.resolve());
      const finalOut = await race(options.request([...messages], [], controller.signal));
      const reply = typeof finalOut?.content === 'string' ? finalOut.content.trim() : '';
      messages.push({ role: 'assistant', content: reply });
      return { status: 'budget', reply, messages, observations };
    } catch (error) {
      if (userStopped) return { status: 'stopped', reply: '', messages, observations };
      if (timedOut) return { status: 'budget', reply: '', messages, observations };
      return { status: 'failed', reply: '', messages, observations, error };
    }
  };

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (controller.signal.aborted) break;
      await race(options.beforeModelRequest?.(controller.signal) ?? Promise.resolve());
      const output = await race(options.request([...messages], toolSchemas, controller.signal));
      const rawCalls = Array.isArray(output?.tool_calls) ? output.tool_calls : [];

      if (!rawCalls.length) {
        const reply = typeof output?.content === 'string' ? output.content.trim() : '';
        messages.push({ role: 'assistant', content: reply });
        return { status: 'answered', reply, messages, observations };
      }

      const calls = normalizeCalls(rawCalls, step, usedCallIds);
      const assistantCalls = calls.map((c, idx) => {
        const raw = isObject(rawCalls[idx]) ? rawCalls[idx] : {};
        return { ...raw, id: c.id, type: 'function', function: { name: c.name, arguments: c.rawArguments } };
      });

      type StepEntry = {
        call: ParsedCall;
        args: unknown;
        value?: unknown;
        isError?: boolean;
        pendingReview?: LitePendingReview;
        deferredExternal?: { tool: LiteTool; parsedArgs: Record<string, unknown> };
      };

      const stepEntries: StepEntry[] = [];
      const pendingReviews: LitePendingReview[] = [];
      const hasLocalCallsInStep = calls.some((c) => {
        const t = registry.get(c.name);
        return t && !t.external;
      });

      // 阶段 1：顺序校验参数、执行读取授权并运行本机只读工具；若同步含本机读取，外部工具延后到结果核对之后执行。
      for (const call of calls) {
        if (controller.signal.aborted) break;
        if (consecutiveErrors >= maxErrors) {
          const skipObs = { error: '连续出错已达上限，本操作未执行。' };
          stepEntries.push({ call, args: call.rawArguments, value: skipObs, isError: true });
          continue;
        }
        let obsArgs: unknown = call.rawArguments;
        try {
          const tool = registry.get(call.name);
          if (!tool) throw new LiteToolError(`未知工具：${call.name || '(空)'}。请改用当前已提供工具。`);
          let args: Record<string, unknown>;
          try {
            args = parseTaskObject(call.rawArguments);
          } catch {
            throw new LiteToolError('工具参数 JSON 格式无效，请提供合法 JSON 对象。');
          }
          obsArgs = args;
          try {
            assertMcpArgs(tool.schema.function.parameters, args);
          } catch (schemaErr) {
            throw new LiteToolError(schemaErr instanceof Error ? schemaErr.message : '工具参数不符合定义。');
          }
          const sources = [...new Set(tool.sources?.(args) ?? [])];
          const readDetail = tool.describeRead?.(args);
          for (const src of sources) {
            const ok = await race(options.authorize(src, controller.signal, readDetail));
            if (!ok) {
              throw new LiteToolError(`用户拒绝读取${SOURCE_LABELS[src] ?? src}（${src}），请不使用该资料作答。`);
            }
          }
          if (tool.external && hasLocalCallsInStep && options.reviewStep) {
            stepEntries.push({ call, args, deferredExternal: { tool, parsedArgs: args } });
            continue;
          }
          const rawOut = await race(tool.run(args, controller.signal));
          consecutiveErrors = 0;
          if (isLiteReviewPackage(rawOut)) {
            if (options.reviewStep) {
              const pending: LitePendingReview = { callId: call.id, tool: call.name, args, pkg: rawOut };
              pendingReviews.push(pending);
              stepEntries.push({ call, args, pendingReview: pending });
            } else {
              const chosen = rawOut.options[0];
              rawOut.onApproved?.(chosen);
              stepEntries.push({ call, args, value: chosen.payload });
            }
          } else {
            stepEntries.push({ call, args, value: rawOut });
          }
        } catch (err) {
          if (userStopped || timedOut) throw err;
          if (err instanceof LiteToolError || err instanceof QueryPlanError) {
            consecutiveErrors++;
            stepEntries.push({ call, args: obsArgs, value: { error: err.message }, isError: true });
          } else {
            throw err;
          }
        }
      }

      if (controller.signal.aborted) break;

      // 阶段 2：同一步若产生本机读取结果，合并弹出一次结果核对面板；选「只看本机」立即终止后续模型与外部调用。
      let approvedMap: Map<string, unknown> | undefined;
      if (pendingReviews.length > 0 && options.reviewStep) {
        const decision = await race(options.reviewStep(pendingReviews, controller.signal));
        if (decision.action === 'local_only') {
          return { status: 'local_only', reply: '', messages, observations };
        }
        approvedMap = decision.approved;
      }

      // 执行同一步延后的外部工具（此时已确保本机读取核对获准，且未选择「只看本机」）。
      for (const entry of stepEntries) {
        if (!entry.deferredExternal) continue;
        if (controller.signal.aborted) break;
        if (consecutiveErrors >= maxErrors) {
          entry.value = { error: '连续出错已达上限，本操作未执行。' };
          entry.isError = true;
          continue;
        }
        try {
          entry.value = await race(entry.deferredExternal.tool.run(entry.deferredExternal.parsedArgs, controller.signal));
          consecutiveErrors = 0;
        } catch (err) {
          if (userStopped || timedOut) throw err;
          if (err instanceof LiteToolError || err instanceof QueryPlanError) {
            consecutiveErrors++;
            entry.value = { error: err.message };
            entry.isError = true;
          } else {
            throw err;
          }
        }
      }

      if (controller.signal.aborted) break;

      messages.push({ role: 'assistant', content: '', tool_calls: assistantCalls });
      for (const entry of stepEntries) {
        const value = entry.pendingReview
          ? approvedMap?.get(entry.call.id) ?? entry.pendingReview.pkg.options[0].payload
          : entry.value;
        observations.push({
          callId: entry.call.id,
          tool: entry.call.name,
          args: entry.args,
          value,
          ...(entry.isError ? { isError: true } : {}),
        });
        messages.push({ role: 'tool', tool_call_id: entry.call.id, content: JSON.stringify(value) });
      }

      if (consecutiveErrors >= maxErrors) return await summarizeOnBudget();
    }
    if (controller.signal.aborted) {
      return { status: userStopped ? 'stopped' : 'budget', reply: '', messages, observations };
    }
    return await summarizeOnBudget();
  } catch (error) {
    if (userStopped) return { status: 'stopped', reply: '', messages, observations };
    if (timedOut) return { status: 'budget', reply: '', messages, observations };
    return { status: 'failed', reply: '', messages, observations, error };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onParentAbort);
  }
}
