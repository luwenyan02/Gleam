import { withoutPersonalContext } from './lifeFragments';
import type { PersonalMemory } from './repo/personalMemoryRepo';
import type { LifeChatMessage } from './types';

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : undefined;
const common = /今天|昨天|明天|最近|周末|平时|每天|每周|经常|通常|一般|我们|之前|我的|兴趣|喜欢|偏爱|偏好|讨厌|特别|有点|怎么|哪里|什么|哪些|一个|可以|这个|那个|觉得|想要|一起|朋友|时候|还是|自己|是不是|一点|一下|下班|上班|心情|帮我|告诉我|请问|记得|记住|事情|现在|一直|早上|晚上|已经|有些|真的|很多|需要|推荐|适合|想起|聊聊|[我他她你它的了过着是很都和在也呢有去不想再又能]/gu;

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\u200b-\u200f\ufeff]/gu, '');
}

/** 完整词优先。分词器常把新名称拆成单字，仅将相邻单字组对，不跨已知词截取两字。 */
function terms(text: string): Set<string> {
  const result = new Set<string>();
  for (const [part] of normalize(text).replace(common, ' ').matchAll(/\p{Script=Han}{2,}|[a-z0-9]{3,}/gu)) {
    if (/^[a-z0-9]/.test(part)) {
      if (/[a-z]/.test(part) && !/^(?:the|and|for|you|your|this|that|like|love|what|with|how|can|are|have|about|please)$/.test(part)) result.add(part);
      continue;
    }
    if (!segmenter) {
      result.add(part);
      continue;
    }
    let previous = '';
    for (const { segment } of segmenter.segment(part)) {
      if (segment.length > 1) result.add(segment);
      else if (previous) result.add(previous + segment);
      previous = segment.length === 1 ? segment : '';
    }
  }
  return result;
}

function compact(text: string) {
  return normalize(text).replace(/\s/gu, '').replace(/^请?记住[,、:]?/u, '').replace(/[。.!?]+$/u, '');
}

type Fact = { kind: 'name' } | { kind: 'preference'; object: string; negative: boolean };

function fact(text: string): Fact | undefined {
  const line = compact(text).split(/[,。.!?;]/u, 1)[0];
  if (/^(?:我叫|叫我|我的名字是).+/u.test(line)) return { kind: 'name' };
  const m = /^我(?:一直都?|已经|现在|平时|一般|通常|最近|从小就|也)*(?:最|很|特别|比较|非常|更)?(并不|不太|不再|不)?(喜欢|偏爱|偏好|热爱|讨厌|爱)(.+?)了?$/u.exec(line);
  if (m) return { kind: 'preference', object: m[3], negative: !!m[1] !== (m[2] === '讨厌') };
}

function statement(text: string) {
  return /[?？]|什么|哪些|怎么|如何|吗|呢/u.test(text) ? undefined : fact(text);
}

// 只有同一对象的偏好才合并。相反的原话可能省去一个动词，如「喜欢喝…」改为「讨厌…」。
function sameSubject(a: Fact, b: Fact) {
  if (a.kind === 'name' || b.kind === 'name') return a.kind === b.kind;
  if (a.object === b.object) return true;
  if (a.negative === b.negative || Math.min(a.object.length, b.object.length) < 2) return false;
  return a.object.slice(1) === b.object || b.object.slice(1) === a.object;
}

/** 逐字重述以前的偏好，只有其后同一对象的最新表态相反时才算再次更正。 */
export function reversesPreference(item: PersonalMemory, existing: Iterable<PersonalMemory>): boolean {
  const value = statement(item.text);
  if (value?.kind !== 'preference') return false;
  let last = item.updatedAt;
  let reversed = false;
  for (const other of existing) {
    if (other.updatedAt <= last) continue;
    const newer = statement(other.text);
    if (newer?.kind !== 'preference' || !sameSubject(value, newer)) continue;
    last = other.updatedAt;
    reversed = value.negative !== newer.negative;
  }
  return reversed;
}

/** 只用于检索。按更新时间排除重复和已更正的原话，原清单保留给用户手动整理。 */
export function currentMemories(items: readonly PersonalMemory[]): PersonalMemory[] {
  const seen = new Set<string>();
  const known: Fact[] = [];
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt).filter(item => {
    const text = compact(item.text);
    const value = statement(item.text);
    if (seen.has(text) || (value && known.some(other => sameSubject(value, other)))) return false;
    if (value) known.push(value);
    seen.add(text);
    return !withoutPersonalContext(item.text);
  });
}

// 明确问本人时，不能用另一种偏好或只是包含「名字」的文本回答。
function scorer(prompt: string): (item: PersonalMemory) => number {
  const question = compact(prompt).replace(/^(?:你还记得|你记得|你知道|还记得|记得)/u, '').replace(/[吗呢呀啊]+$/u, '');
  if (/^我(?:叫什么(?:名字)?|的?名字是什么)$/u.test(question)) {
    return item => Number(statement(item.text)?.kind === 'name');
  }
  const pref = fact(question);
  if (pref?.kind === 'preference' && pref.object.endsWith('什么')) {
    const prefix = pref.object.slice(0, -2);
    return item => {
      const value = statement(item.text);
      return Number(value?.kind === 'preference' && value.negative === pref.negative && value.object.startsWith(prefix));
    };
  }
  const topic = terms(prompt);
  return item => [...terms(item.text)].reduce((sum, word) => sum + (topic.has(word) ? word.length : 0), 0);
}

function scored(items: PersonalMemory[], prompt: string) {
  const score = scorer(prompt);
  return items.map(item => ({ item, score: score(item) }))
    .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt);
}

export function rankMemories(items: PersonalMemory[], prompt: string): PersonalMemory[] {
  return scored(items, prompt).map(hit => hit.item);
}

export function selectMemory(items: PersonalMemory[], prompt: string): PersonalMemory | undefined {
  if (statement(prompt) || /(?:[你他她]们?|朋友|同事|别人)(?:最|很|更|不|也|特别)?(?:喜欢|偏爱|讨厌|爱)/u.test(compact(prompt))) return;
  const hit = scored(currentMemories(items), prompt)[0];
  return hit?.score ? hit.item : undefined;
}

/** 上下文只可阻止重复或冲突，不能成为匹配来源，也不放进凭据。 */
export function alreadyInContext(item: PersonalMemory, context: readonly LifeChatMessage[]): boolean {
  const text = compact(item.text);
  const value = statement(item.text);
  return context.some(message => {
    if (compact(message.content).includes(text)) return true;
    const prior = message.role === 'user' && statement(message.content);
    return !!(value && prior && sameSubject(value, prior));
  });
}
