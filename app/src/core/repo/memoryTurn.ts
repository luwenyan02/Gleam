import { chatLookup } from '../chatLookup';
import { db } from '../db';
import { recentChatContext } from '../lifeChatContext';
import { alreadyInContext, selectMemory } from '../memoryRecall';
import type { LifeChatMessage } from '../types';
import { withoutPersonalContext } from '../lifeFragments';
import { assertPersonalMemoryFresh, listPersonalMemories, type PersonalMemory } from './personalMemoryRepo';
import { getSetting } from './settingsRepo';

type Destination = { baseUrl: string; model: string };
export interface MemoryTurn { readonly kind: 'personal-memory-once' }
interface Selected { item: PersonalMemory; question: string; destination: Destination; automatic: boolean }
const pending = new WeakMap<MemoryTurn, Selected>();

export { rankMemories } from '../memoryRecall';

/** 本轮只读凭据不进入草稿、消息或备份。重试、换问题和换目的地不可复用。 */
export function grantMemoryTurn(item: PersonalMemory, question: string, destination: Destination, automatic = false): MemoryTurn {
  const grant = { kind: 'personal-memory-once' } as const;
  pending.set(grant, { item: { ...item }, question, destination: { ...destination }, automatic });
  return grant;
}

export function recallTopic(question: string): string | undefined {
  // 只放宽建议类问题开头的礼貌用语。敏感内容、拒绝、翻译、写作等仍需整轮拦截。
  const topic = question.trim().replace(/^(?:请|帮我|请帮我|能不能帮我)(?=推荐|建议|挑选|选一)/u, '');
  return withoutPersonalContext(topic) ? undefined : topic;
}

async function currentMatch(question: string) {
  const topic = recallTopic(question);
  if (!topic) return;
  const lookup = chatLookup([{ role: 'user', content: question }]);
  if (lookup && lookup.kind !== 'offline') return;
  const items = await db.transaction('r', db.settings, async () => {
    if (await getSetting('life.aiEnabled') !== true || await getSetting('life.autoRecall') !== true) return;
    return listPersonalMemories();
  });
  return items?.length ? selectMemory(items, topic) : undefined;
}

export async function automaticMemoryTurn(
  question: string, destination: Destination, previous: readonly LifeChatMessage[] = [],
): Promise<MemoryTurn | undefined> {
  const item = await currentMatch(question);
  if (!item) return;
  const context = recentChatContext([...previous.filter(m => !m.unanswered), { role: 'user', content: question }]);
  if (!alreadyInContext(item, context)) return grantMemoryTurn(item, question, destination, true);
}

export async function assertTurnFresh(selected: Selected): Promise<void> {
  if (!selected.automatic) return assertPersonalMemoryFresh(selected.item);
  // 同一条记忆未被编辑时，也可能有人另存了更正或撤销了自动使用。
  const current = await currentMatch(selected.question);
  if (!current || current.id !== selected.item.id || current.text !== selected.item.text
    || current.updatedAt !== selected.item.updatedAt) throw new Error('自动使用已关闭或记忆已变化，请重新发送');
}

export async function consumeMemoryTurn(grant: MemoryTurn, question: string, destination?: Destination): Promise<Selected> {
  const entry = pending.get(grant);
  pending.delete(grant);
  if (!entry || !question.trim() || question !== entry.question || destination?.baseUrl !== entry.destination.baseUrl
    || destination.model !== entry.destination.model) throw new Error('已更换问题或 AI 服务，请重新确认记忆');
  await assertTurnFresh(entry);
  return entry;
}
