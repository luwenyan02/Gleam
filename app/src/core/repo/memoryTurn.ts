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

// “我叫什么名字”“我喜欢喝什么”缺少和已保存内容重合的实词，只匹配明确询问自己的句式。
function askedAboutSelf(prompt: string, text: string): boolean {
  const question = prompt.trim().replace(/^(?:你还记得|你记得|你知道|还记得|记得)/u, '').replace(/[吗呢呀啊？?。！!\s]+$/u, '');
  const fact = text.replace(/^请?记住[，,：:\s]*/u, '');
  if (/^我(?:叫什么(?:名字)?|的名字是什么)$/u.test(question)) return /^(?:我叫|叫我|我的名字是)/u.test(fact);
  const match = /^我(?:最)?喜欢([吃喝听看])?什么$/u.exec(question);
  if (!match) return false;
  const pref = /^我(?:平时|一般|通常|一直)?(?:最|很|特别|比较|非常)?(?:喜欢|爱|偏爱)(.*)/u.exec(fact);
  return !!pref && (!match[1] || pref[1].startsWith(match[1]));
}

function scored(items: PersonalMemory[], prompt: string) {
  const topic = terms(prompt);
  return items.map(item => ({ item, score: askedAboutSelf(prompt, item.text) ? 1000 : [...terms(item.text)].filter(word => topic.has(word)).length }))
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

export function recallTopic(question: string): string | undefined {
  // 只放宽建议类问题开头的礼貌用语。敏感内容、拒绝、翻译、写作等仍需整轮拦截。
  const topic = question.trim().replace(/^(?:请|帮我|请帮我|能不能帮我)(?=推荐|建议|挑选|选一)/u, '');
  return withoutPersonalContext(topic) ? undefined : topic;
}

export async function automaticMemoryTurn(question: string, destination: Destination): Promise<MemoryTurn | undefined> {
  const topic = recallTopic(question);
  if (!topic || await getSetting('life.autoRecall') !== true) return;
  const items = (await listPersonalMemories()).filter(m => !withoutPersonalContext(m.text));
  const hit = scored(items, topic)[0];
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
