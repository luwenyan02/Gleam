import { QueryPlanError } from '../ledgerPlan';
import { assertMcpArgs, isObject } from '../mcpSchema';
import { parseTaskObject } from '../taskLoop';

export type LiteSource = 'ledger' | 'diary' | 'habits' | 'wish' | 'memory' | 'plans';

export class LiteToolError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface LiteTool {
  schema: { type: string; function: { name: string; description: string; parameters: object } };
  sources?: (args: Record<string, unknown>) => LiteSource[];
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
  authorize: (source: LiteSource, signal: AbortSignal) => Promise<boolean>;
  signal: AbortSignal;
  maxSteps?: number;
  timeoutMs?: number;
  maxConsecutiveErrors?: number;
}

export interface LiteLoopResult {
  status: 'answered' | 'stopped' | 'budget' | 'failed';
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

/** 精简线性执行循环：只负责顺序执行、多源授权与错误观察回传，工具返回值绝不终止任务。 */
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
      messages.push({ role: 'assistant', content: '', tool_calls: assistantCalls });

      for (const call of calls) {
        if (controller.signal.aborted) break;
        if (consecutiveErrors >= maxErrors) {
          const skipObs = { error: '连续出错已达上限，本操作未执行。' };
          observations.push({ callId: call.id, tool: call.name, args: call.rawArguments, value: skipObs, isError: true });
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(skipObs) });
          continue;
        }
        let obsValue: unknown;
        let obsArgs: unknown = call.rawArguments;
        let isError = false;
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
          for (const src of sources) {
            const ok = await race(options.authorize(src, controller.signal));
            if (!ok) {
              throw new LiteToolError(`用户拒绝读取${SOURCE_LABELS[src] ?? src}（${src}），请不使用该资料作答。`);
            }
          }
          obsValue = await race(tool.run(args, controller.signal));
          consecutiveErrors = 0;
        } catch (err) {
          if (userStopped || timedOut) throw err;
          if (err instanceof LiteToolError || err instanceof QueryPlanError) {
            isError = true;
            consecutiveErrors++;
            obsValue = { error: err.message };
          } else {
            throw err;
          }
        }
        observations.push({ callId: call.id, tool: call.name, args: obsArgs, value: obsValue, ...(isError ? { isError: true } : {}) });
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(obsValue) });
        if (isError && consecutiveErrors >= maxErrors) continue;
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
