import { nativeToolEndpoint, restoreToolMode } from '../../core/aiChatOptions';
import { resetLiteSession, runLiteTask, type LitePriorChatTurn } from '../../core/agentLite/runLiteTask';
import { requestToolTurn, ToolSupportError } from '../../core/repo/aiRepo';
import type { PriorTurn } from '../../core/repo/agentContext';
import type { AgentOptions, TaskAnswer } from '../../core/repo/taskAgent';
import type { ChatWebSearch } from '../../core/types';

export interface DispatchAgentTurnInput {
  sessionKey: string;
  turnCursor: number;
  regenerate: boolean;
  question: string;
  destination: { baseUrl: string; model: string };
  signal: AbortSignal;
  agent: Pick<AgentOptions, 'auto' | 'today' | 'origin' | 'confirm' | 'stopSignal' | 'skillId' | 'allowedSources'>;
  check: () => Promise<void>;
  history: PriorTurn[];
  initialTurns: LitePriorChatTurn[];
  memoryText?: string;
  manualMemory: boolean;
  autoRecall?: boolean;
  onDelta: (text: string) => void;
  onStep: (step: string) => void;
  onSearch: (search: ChatWebSearch) => void;
  onFallbackNotice: (notice: string) => void;
}

/**
 * 拾光 AI 对话执行路径统一调度：
 * 1. 默认主路径：精简智能体 `agent-lite`（原生工具模型，普通对话直达）；
 * 2. 扩展/兼容路径（按需动态加载）：显式综合分析任务、指定个人技能、MCP 扩展或模型不支持原生工具时回退至 `taskAgent`。
 */
export async function dispatchAgentTurn(input: DispatchAgentTurnInput): Promise<TaskAnswer> {
  const { destination, agent, signal } = input;
  await restoreToolMode(destination);

  if (agent.auto !== false && !agent.skillId && nativeToolEndpoint(destination.baseUrl, destination.model)) {
    let requests = 0;
    try {
      return await runLiteTask({
        ...agent,
        signal,
        sessionKey: input.sessionKey,
        turnCursor: input.turnCursor,
        regenerate: input.regenerate,
        question: input.question,
        destination,
        check: input.check,
        memory: input.memoryText,
        initialTurns: input.initialTurns,
        onStep: input.onStep,
        onSearch: input.onSearch,
        autoRecall: input.autoRecall,
        requestFn: (target, request) => {
          requests++;
          return requestToolTurn(target, request);
        },
      });
    } catch (error) {
      if (requests !== 1 || !(error instanceof ToolSupportError && error.unsupported)) throw error;
      signal.throwIfAborted();
      agent.stopSignal?.throwIfAborted();
      resetLiteSession(input.sessionKey);
      input.onFallbackNotice('当前模型不支持部分工具，已自动调整。');
    }
  }

  const [{ getExtensions }, { runPersonalTask }] = await Promise.all([
    import('../../core/repo/extensionRepo'),
    import('../../core/repo/taskAgent'),
  ]);
  const assets = await getExtensions();
  return runPersonalTask({
    ...agent,
    question: input.question,
    signal,
    destination,
    check: input.check,
    assets,
    history: input.history,
    memory: input.memoryText,
    manualMemory: input.manualMemory,
    onDelta: input.onDelta,
    onStep: input.onStep,
  });
}
