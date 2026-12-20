import type { LifeChatMessage } from './types';
import {
  hasLedgerOrAmountData,
  hasMemoryInjection,
  hasMemoryRefusal,
  hasSensitiveMemoryData,
  MEMORY_TASK_LINE_RE,
  validateMemoryCandidate,
} from './memoryGuard';

// 只在本机筛选原句。拒绝、敏感内容、账单金额和代写提示须先检查整轮，不能只过滤含提示的那一句。
const rememberLead = /^(?:(?:请|帮我)?记住[，,：:\s]*)/;
const conversationalLead = '(?:(?:其实|对了|顺便说一下|顺便提一下|以后|平时|通常|一般|日常|工作上|生活里)[，,、\\s]*)?';
const rememberPrefix = '(?:(?:请|帮我)?记住[，,：:\\s]*)?';
const accountLexicon = '(?:微信(?:零钱|支付)?|支付宝|花呗|零钱|信用卡|储蓄卡|借记卡|银行卡|工资卡|现金|公交卡|白条|云闪付|校园卡|账户|[^，,。！？!?\\s]{1,8}(?:信用卡|储蓄卡|借记卡|工资卡|零钱|钱包))';

const preference = new RegExp(
  `^${conversationalLead}${rememberPrefix}(?:`
  + `我(?:一直都|一直|平时|通常|一般|日常|也|最近|从小就|已经|现在)?(?:特别|最|很|更|不太|并不|不再|不|比较|非常)?`
  + `(?:喜欢|偏爱|偏好|爱好是|讨厌|习惯|热爱|爱吃|爱喝|爱听|爱看|不吃|不喝|不爱|常去|常用|养了|住在|居住在|常住|现居|定居在?|从事|的爱好是|的家乡是|的名字是|叫(?!了|车|人|他|她|你|它|别人|同事|朋友|外卖))`
  + `|我的(?:居住地|常住地|所在城市|城市|坐标|老家|家乡|职业|工作)是`
  + `|叫我\\s*[^，,。:：！!\\s]`
  + `|我家(?:的)?(?:猫|狗|小猫|小狗|猫咪|狗狗)叫\\s*[^，,。:：！!\\s]`
  + `|我(?:现在|目前|平时)?在[^，,。！？!?\\s]{2,10}(?:工作|上班|定居|生活|上学|读研|读博)`
  + `|我对[^，,。！？!?\\s]{1,14}(?:过敏|不耐受|忌口)`
  + `|我(?:乳糖不耐受|吃素|是素食|不吃辣|不能吃辣|戒糖|控糖|在减脂|在备考|正在学[^，,。！？!?\\s]{1,12}|在学[^，,。！？!?\\s]{1,12})`
  + `|(?:以后|平时)?(?:回复|回答|跟我说话|聊天)(?:我)?(?:尽量|请|直接|不要|别)?(?:简洁|简短|直接|详细|分点|少用|多用|别太长|给结论)`
  + `|(?:(?:我|日常|平时|一般|通常|买菜|外卖|网购|出差|差旅|报销|通勤|吃饭|喝咖啡|线上|线下|大额|小额)[^，,。！？!?]{0,12})(?:常用|习惯用|习惯刷|优先用|主要用|主要刷|一般用|一般刷|基本用|都用|都刷)[^，,。！？!?]{0,12}${accountLexicon}`
  + `|[^，,。！？!?]{0,20}默认(?:就是|查|按|用)[^，,。！？!?]{1,20}`
  + `)\\s*[^，,。:：！!\\s]?`,
);

export function withoutPersonalContext(text: string): boolean {
  if (!text.trim() || text.length > 1600) return true;
  if (hasMemoryRefusal(text) || hasSensitiveMemoryData(text) || hasMemoryInjection(text) || hasLedgerOrAmountData(text)) {
    return true;
  }
  return text.split(/\n/).some(raw => {
    const line = raw.trim();
    return MEMORY_TASK_LINE_RE.test(line) || (rememberLead.test(line) && !preference.test(line));
  });
}

const event = /今天|昨天|昨晚|今早|今晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里|下班|周末|刚才|刚刚|第一次|终于|居然|路上|散步时|出门时|回家时|前几天|这几天|上周|上个月|那天|我和|我们|我(?:又|刚|在|去|见|看|听|跑|吃|做|拍|学|收|遇|发现|完成|拿到)|有点(?:累|难过|开心|惊喜)|特别(?:开心|感动|失落)|感到|心情/;
const concrete = /了|着|看到|看见|碰见|遇到|遇见|偶遇|发现|记得|认得|听见|吃到|收到|经过|开心|高兴|幸福|难过|失落|舍不得|惊喜|感动|放松|疲惫|很累|好累|有点累|难忘|第一次|下雨|下雪|真美|好美|盛开|真好|真香|吵架|散步|跑步|骑车|爬山|开会/;
const futureOrQuestion = /[?？]|(?:吗|么|呢|吧|一下)[。！!]*$|怎么|如何|多少|哪些|什么|为什么|是不是|能不能|有没有|要不要|好不好|可不可以|能否|是否|应该|你觉得|谁|哪里|哪儿|明天|明早|明晚|后天|下周|下个|打算|将要|计划|想去|准备|要去|待会|帮我(?!记住)|请你|今天有件小事，想和你聊聊|想和你聊聊|我想知道/;
const conditionalAskClause = /(?:当|但|如果|要是)?我?(?:问|查|说|聊)[^，,。！？!?]{1,18}(?:时|的时候)/g;

function isFutureOrQuestion(line: string): boolean {
  if (/[?？]|(?:吗|么|呢|吧|一下)[。！!]*$/.test(line)) return true;
  const stripped = line.replace(conditionalAskClause, '');
  return futureOrQuestion.test(stripped);
}

export function classifyExperience(text: string): { memories: string[]; diary: string[] } {
  const out: { memories: string[]; diary: string[] } = { memories: [], diary: [] };
  if (withoutPersonalContext(text)) return out;
  for (const match of text.matchAll(/[^。！？!?\n]+[。！？!?]*/gu)) {
    const line = match[0].trim();
    if (line.length < 4 || line.length > 400 || isFutureOrQuestion(line)) continue;
    if (line.length <= 240 && preference.test(line) && validateMemoryCandidate(line).ok) {
      if (!out.memories.includes(line) && out.memories.length < 3) out.memories.push(line);
    } else if (event.test(line) && concrete.test(line) && !out.diary.includes(line) && out.diary.length < 6) {
      out.diary.push(line);
    }
  }
  return out;
}

/** 只取已完成的近期用户轮次，不把失败、未发送、AI 生成或财务分析当作经历。 */
export function lifeFragments(messages: LifeChatMessage[]): string[] {
  const recent = new Set<string>();
  for (let i = messages.length - 2; i >= Math.max(0, messages.length - 80) && recent.size < 8; i--) {
    const m = messages[i], next = messages[i + 1];
    if (m.role !== 'user' || m.unanswered || m.ledgerAnalysis || next.role !== 'assistant' || next.ledgerAnalysis || !next.content.trim()) continue;
    const { memories, diary } = classifyExperience(m.content);
    const parts = [...memories, ...diary].sort((a,b) => m.content.indexOf(b) - m.content.indexOf(a));
    for (const part of parts) {
      if (recent.size >= 8) break;
      recent.add(part);
    }
  }
  return [...recent].reverse();
}
