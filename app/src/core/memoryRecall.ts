import { withoutPersonalContext } from './lifeFragments';
import type { PersonalMemory } from './repo/personalMemoryRepo';
import type { LifeChatMessage } from './types';

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : undefined;
const common = /今天|昨天|明天|最近|周末|平时|每天|每周|经常|通常|一般|我们|之前|我的|兴趣|喜欢|偏爱|偏好|讨厌|特别|有点|怎么|哪里|什么|哪些|一个|可以|这个|那个|觉得|想要|一起|朋友|时候|还是|自己|是不是|一点|一下|下班|上班|心情|帮我|告诉我|请问|记得|记住|事情|现在|一直|早上|晚上|已经|有些|真的|很多|需要|推荐|适合|想起|聊聊|[我他她你它的了过着是很都和在也呢有去不想再又能]/gu;

/** 窄域语义主题桥：只连接明确的同域生活话题，避免泛词误召回。 */
const TOPIC_BRIDGES: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'food', re: /晚饭|午饭|早饭|早餐|午餐|晚餐|夜宵|餐厅|饭馆|外卖|点菜|聚餐|菜谱|做饭|口味|忌口|过敏|香菜|吃辣|微辣|清淡|素食|海鲜|火锅|烧烤|吃什么|吃点/ },
  { id: 'drink', re: /咖啡|拿铁|美式|冷萃|手冲|摩卡|卡布奇诺|奶茶|绿茶|红茶|白茶|乌龙|普洱|喝茶|饮品/ },
  { id: 'account_pay', re: /付款|支付|刷卡|结账|买单|微信零钱|微信支付|支付宝|花呗|信用卡|储蓄卡|工资卡|借记卡|云闪付|白条|哪张卡|什么卡|用什么付/ },
  { id: 'pet', re: /小猫|猫咪|橘猫|布偶猫?|猫粮|小狗|狗狗|狗粮|宠物|遛狗|铲屎/ },
  { id: 'location_weather', re: /天气|气温|温度|下雨|下雪|刮风|雾霾|空气质量|穿衣|带伞|居住地?|常住|住在|定居|现居|所在城市|坐标|老家/ },
];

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

function topicBridges(text: string): Set<string> {
  const norm = normalize(text);
  const hits = new Set<string>();
  for (const bridge of TOPIC_BRIDGES) {
    if (bridge.re.test(norm)) hits.add(bridge.id);
  }
  return hits;
}

function compact(text: string) {
  return normalize(text).replace(/\s/gu, '').replace(/^(?:请|帮我)?记住[,、:]?/u, '').replace(/[。.!?]+$/u, '');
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

interface ScoreDetail {
  score: number;
  explicitQuery: boolean;
  matchedTerms: Set<string>;
  matchedBridges: Set<string>;
}

// 明确问本人时，不能用另一种偏好或只是包含「名字」的文本回答。
function detailedScorer(prompt: string): (item: PersonalMemory) => ScoreDetail {
  const question = compact(prompt).replace(/^(?:你还记得|你记得|你知道|还记得|记得)/u, '').replace(/[吗呢呀啊]+$/u, '');
  if (/^我(?:叫什么(?:名字)?|的?名字是什么)$/u.test(question)) {
    return item => ({
      score: Number(statement(item.text)?.kind === 'name'),
      explicitQuery: true,
      matchedTerms: new Set(),
      matchedBridges: new Set(),
    });
  }
  const pref = fact(question);
  if (pref?.kind === 'preference' && pref.object.endsWith('什么')) {
    const prefix = pref.object.slice(0, -2);
    return item => {
      const value = statement(item.text);
      const hit = value?.kind === 'preference' && value.negative === pref.negative && value.object.startsWith(prefix);
      return { score: Number(hit), explicitQuery: true, matchedTerms: new Set(), matchedBridges: new Set() };
    };
  }
  const topic = terms(prompt);
  const promptBridges = topicBridges(prompt);
  return item => {
    const matchedTerms = new Set<string>();
    let termScore = 0;
    for (const word of terms(item.text)) {
      if (topic.has(word)) {
        matchedTerms.add(word);
        termScore += word.length * 10;
      }
    }
    const matchedBridges = new Set<string>();
    let bridgeScore = 0;
    if (promptBridges.size) {
      for (const b of topicBridges(item.text)) {
        if (promptBridges.has(b)) {
          matchedBridges.add(b);
          bridgeScore += 2;
        }
      }
    }
    return { score: termScore + bridgeScore, explicitQuery: false, matchedTerms, matchedBridges };
  };
}

function scored(items: PersonalMemory[], prompt: string) {
  const score = detailedScorer(prompt);
  return items.map(item => ({ item, ...score(item) }))
    .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt);
}

export function rankMemories(items: PersonalMemory[], prompt: string): PersonalMemory[] {
  return scored(items, prompt).map(hit => hit.item);
}

function isBlockedPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (/^(?:请|帮我)?记住[，,：:\s]/u.test(trimmed) && !/[?？]|什么|哪些|怎么|如何|吗|呢/u.test(trimmed)) return true;
  return Boolean(statement(prompt)) || /(?:[你他她]们?|朋友|同事|别人)(?:最|很|更|不|也|特别)?(?:喜欢|偏爱|讨厌|爱)/u.test(compact(prompt));
}

export function selectMemory(items: PersonalMemory[], prompt: string): PersonalMemory | undefined {
  if (isBlockedPrompt(prompt)) return;
  const hit = scored(currentMemories(items), prompt)[0];
  return hit?.score ? hit.item : undefined;
}

/**
 * 选取本轮最相关的 1~limit 条记忆：
 * - 优先纳入主命中记忆；
 * - 若有不同主题的强相关记忆（词项与主题桥互不重叠），补充纳入；
 * - 对非限定窄问句，额外纳入用户主动「置顶」的核心记忆。
 */
export function selectMemories(items: PersonalMemory[], prompt: string, limit = 3): PersonalMemory[] {
  if (isBlockedPrompt(prompt) || limit <= 0) return [];
  const valid = currentMemories(items);
  if (!valid.length) return [];
  const ranked = scored(valid, prompt);
  const explicitQuery = ranked[0]?.explicitQuery ?? false;
  const picked: PersonalMemory[] = [];
  const usedIds = new Set<string>();
  const coveredTerms = new Set<string>();
  const coveredBridges = new Set<string>();

  const primary = ranked[0];
  if (primary && primary.score > 0) {
    picked.push(primary.item);
    usedIds.add(primary.item.id);
    for (const t of primary.matchedTerms) coveredTerms.add(t);
    for (const b of primary.matchedBridges) coveredBridges.add(b);
  }

  if (!explicitQuery) {
    // 补充与主命中主题互不重叠的次级命中（例如同一句话同时涉及饮食忌口与常用支付账户）
    for (const hit of ranked.slice(1)) {
      if (picked.length >= limit || hit.score <= 0) break;
      if (usedIds.has(hit.item.id)) continue;
      const overlapsTerm = [...hit.matchedTerms].some(t => coveredTerms.has(t));
      const overlapsBridge = [...hit.matchedBridges].some(b => coveredBridges.has(b));
      if (overlapsTerm || overlapsBridge) continue;
      picked.push(hit.item);
      usedIds.add(hit.item.id);
      for (const t of hit.matchedTerms) coveredTerms.add(t);
      for (const b of hit.matchedBridges) coveredBridges.add(b);
    }

    // 纳入用户主动置顶的核心记忆
    for (const item of valid) {
      if (picked.length >= limit) break;
      if (!item.pinned || usedIds.has(item.id)) continue;
      picked.push(item);
      usedIds.add(item.id);
    }
  }

  return picked;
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
