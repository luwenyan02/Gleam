import { withoutPersonalContext } from '../lifeFragments';
import { assertPersonalMemoryFresh, listPersonalMemories, type PersonalMemory } from './personalMemoryRepo';
import { getSetting } from './settingsRepo';

type Destination = { baseUrl: string; model: string };
export interface MemoryTurn { readonly kind: 'personal-memory-once' }
interface Selected { item: PersonalMemory; question: string; destination: Destination; automatic: boolean }
const pending = new WeakMap<MemoryTurn, Selected>();

/** 只按实词匹配，不用时间、人称或泛泛的问候推断话题。 */
function terms(text: string): Set<string> {
  const result = new Set<string>();
  const value = text.toLowerCase().replace(/今天|昨天|明天|最近|周末|平时|我们|之前|我的|兴趣|喜欢|偏爱|特别|有点|怎么|哪里|什么|有什么|一个|可以|这个|那个|觉得|想要|一起|朋友|时候|还是|自己|是不是|一点|一下|下班|上班|心情|帮我|告诉我|请问|记得|事情|现在|一直|早上|晚上|已经|有些|真的|很多|需要|推荐|适合|想起/g, ' ');
  for (const v of value.split(/[\s我他她你它的了过着是很都和在也呢有去不想再又能和，。？！：、；.,?#!：:\s]+/u)) {
    if (/^[a-z]{3,}$/.test(v)) result.add(v);
    for (const chars of v.match(/[\u3400-\u9fff]{2,}/gu) ?? []) {
      for (let i = 1; i < chars.length; i++) result.add(chars.slice(i - 1, i + 1));
    }
  }
  return result;
}

function scored(items: PersonalMemory[], prompt: string) {
  const topic = terms(prompt);
  return items.map(item => ({ item, score: [...terms(item.text)].filter(word => topic.has(word)).length }))
    .sort((a,b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt);
}
export function rankMemories(items: PersonalMemory[], prompt: string): PersonalMemory[] {
  return scored(items, prompt).map(hit => hit.item);
}

/** 本轮只读凭据不进入草稿、消息或备份。重试、换问题和换目的地不可复用。 */
export function grantMemoryTurn(item: PersonalMemory, question: string, destination: Destination, automatic = false): MemoryTurn {
  const grant = { kind: 'personal-memory-once' } as const;
  pending.set(grant, { item: { ...item }, question, destination: { ...destination }, automatic });
  return grant;
}

export async function automaticMemoryTurn(question: string, destination: Destination): Promise<MemoryTurn | undefined> {
  if (withoutPersonalContext(question) || await getSetting('life.autoRecall') !== true) return;
  const items = (await listPersonalMemories()).filter(m => !withoutPersonalContext(m.text));
  const hit = scored(items, question)[0];
  if (hit?.score) return grantMemoryTurn(hit.item, question, destination, true);
}

export async function assertTurnFresh(selected: Selected): Promise<void> {
  if (selected.automatic && await getSetting('life.autoRecall') !== true) throw new Error('自动使用记忆已关闭');
  await assertPersonalMemoryFresh(selected.item);
}

export async function consumeMemoryTurn(grant: MemoryTurn, question: string, destination?: Destination): Promise<Selected> {
  const entry = pending.get(grant);
  pending.delete(grant);
  if (!entry || !question.trim() || question !== entry.question || destination?.baseUrl !== entry.destination.baseUrl
    || destination.model !== entry.destination.model) throw new Error('已更换问题或 AI 服务，请重新确认记忆');
  await assertTurnFresh(entry);
  return entry;
}
