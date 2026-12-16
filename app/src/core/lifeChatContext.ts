import {isolated} from './agentTurn';
import {localOnly} from './outbound';
import type { LifeChatMessage } from './types';

/** 仅裁剪出站上下文，完整聊天始终留在本机。 */
export function recentChatContext(messages: LifeChatMessage[]): LifeChatMessage[] {
  let size = 0;
  const recent: LifeChatMessage[] = [];
  for (const message of messages.slice(-30).reverse()) {
    // 记忆相关的旧回答可能包含原文，后续轮次只能重新匹配当前仍有效的记忆。
    if (isolated(message) || (message.unanswered && message!==messages.at(-1)) || message.ledgerAnalysis || localOnly(message.content) || message.memoryContext || message.localLedger || message.plannedLedger || message.plannedLife) break;
    size += message.content.length + 80;
    if (size > 22_000) break;
    recent.unshift(message);
  }
  while (recent[0]?.role === 'assistant') recent.shift();
  return recent;
}
