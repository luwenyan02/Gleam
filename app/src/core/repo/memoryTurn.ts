import { db } from '../db';
import { recentChatContext } from '../lifeChatContext';
import { alreadyInContext, selectMemories } from '../memoryRecall';
import type { LifeChatMessage } from '../types';
import { withoutPersonalContext } from '../lifeFragments';
import { assertPersonalMemoryFresh, listPersonalMemories, type PersonalMemory } from './personalMemoryRepo';
import { getSetting } from './settingsRepo';

type Destination = { baseUrl: string; model: string };
export interface MemoryTurn { readonly kind: 'personal-memory-once' }
export interface SelectedMemoryTurn {
  item: PersonalMemory;
  items: PersonalMemory[];
  question: string;
  destination: Destination;
  automatic: boolean;
}
const pending = new WeakMap<MemoryTurn, SelectedMemoryTurn>();

export { rankMemories } from '../memoryRecall';

export function formatMemoryTurnText(selected: Pick<SelectedMemoryTurn, 'item' | 'items'>): string {
  const list = selected.items.length ? selected.items : [selected.item];
  return list.length === 1 ? list[0].text : list.map(m => m.text).join('\n');
}

/** 本轮只读凭据不进入草稿、消息或备份。重试、换问题和换目的地不可复用。 */
export function grantMemoryTurn(
  itemOrItems: PersonalMemory | PersonalMemory[],
  question: string,
  destination: Destination,
  automatic = false,
): MemoryTurn {
  const list = (Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems]).map(item => ({ ...item }));
  const grant = { kind: 'personal-memory-once' } as const;
  pending.set(grant, { item: list[0], items: list, question, destination: { ...destination }, automatic });
  return grant;
}

export function recallTopic(question: string): string | undefined {
  // 只放宽建议类问题开头的礼貌用语。敏感内容、拒绝、翻译、写作等仍需整轮拦截。
  const topic = question.trim().replace(/^(?:请|帮我|请帮我|能不能帮我)(?=推荐|建议|挑选|选一)/u, '');
  return withoutPersonalContext(topic) ? undefined : topic;
}

async function currentMatches(question: string): Promise<PersonalMemory[]> {
  const topic = recallTopic(question);
  // 仅收紧自动记忆授权。涉及公开检索或外部来源时，不隐式带入记忆，也不据此选择工具。
  if (!topic || /联网|上网|网上|网页|搜索|检索|网搜|外部|互联网/.test(
    topic.normalize('NFKC').replace(/[\s\u200b-\u200f\ufeff]/gu, ''))) return [];
  const items = await db.transaction('r', db.settings, async () => {
    if (await getSetting('life.aiEnabled') !== true || await getSetting('life.autoRecall') !== true) return;
    return listPersonalMemories();
  });
  return items?.length ? selectMemories(items, topic) : [];
}

export async function automaticMemoryTurn(
  question: string, destination: Destination, previous: readonly LifeChatMessage[] = [],
): Promise<MemoryTurn | undefined> {
  const matched = await currentMatches(question);
  if (!matched.length) return;
  const context = recentChatContext([...previous.filter(m => !m.unanswered), { role: 'user', content: question }]);
  const fresh = matched.filter(item => !alreadyInContext(item, context));
  if (!fresh.length) return;
  return grantMemoryTurn(fresh, question, destination, true);
}

export async function assertTurnFresh(selected: SelectedMemoryTurn): Promise<void> {
  if (!selected.automatic) {
    for (const item of selected.items) await assertPersonalMemoryFresh(item);
    return;
  }
  // 同一条记忆未被编辑时，也可能有人另存了更正或撤销了自动使用。
  const current = await currentMatches(selected.question);
  const byId = new Map(current.map(item => [item.id, item]));
  const allMatch = selected.items.every(item => {
    const cur = byId.get(item.id);
    return !!cur && cur.text === item.text && cur.updatedAt === item.updatedAt;
  });
  if (!allMatch) throw new Error('自动使用已关闭或记忆已变化，请重新发送');
}

export async function consumeMemoryTurn(grant: MemoryTurn, question: string, destination?: Destination): Promise<SelectedMemoryTurn> {
  const entry = pending.get(grant);
  pending.delete(grant);
  if (!entry || !question.trim() || question !== entry.question || destination?.baseUrl !== entry.destination.baseUrl
    || destination.model !== entry.destination.model) throw new Error('已更换问题或 AI 服务，请重新确认记忆');
  await assertTurnFresh(entry);
  return entry;
}
