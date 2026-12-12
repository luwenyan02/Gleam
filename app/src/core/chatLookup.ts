import type { LifeChatMessage } from './types';

export const ASK_WEATHER_CITY = '你想查哪个城市的天气？';

type Lookup = { kind: 'city' | 'offline' } | { kind: 'search'; question: string };
const weather = /天气|气温|温度|降雨|下雨|下雪|要带伞|空气质量|风力|台风/;
const optOut = /(?:不(?:要|用|必|许|想|需要)?|别|禁止|无需|请勿)(?:再|去|使用|进行|帮我)*(?:联网|上网|搜索|检索|网搜|查网页|查天气)|仅用本地|只用本地|离线回答/;
const notPublic = /账本|账单|消费|收支|开销|支出|收入|余额|流水|转账|凭证|银行卡|记账|记忆|日记|验证码|隐私|密码|手机号|身份证|上面|刚才的|前面|这些数据|结合|关系|润色|翻译|改写|写一|虚构|假设|举例|[“”「」"]/;
const explicit = /(?:联网|上网|网上|网页|网络)(?:帮我|去|查|搜|找|看|检索|核实|核对|查询|了解)|(?:帮我|请|麻烦你|能不能|^)(?:搜一下|搜搜|搜索|检索)|(?:查查|查一下|查下|看看|查找|查询|查).{0,20}(?:最新|实时|新闻|时刻表|赛程|油价|股价|汇率|票价|预报)|(?:最新|今天|今日|现在|实时).{0,12}(?:新闻|油价|汇率|股价|赛程)/;

const compact = (text: string) => text.replace(/\s+/g, '').replace(/[。？！?!，,~～]+$/, '');

// 每次只剥掉一个词，避免大量重复「查查」等前缀引起正则回溯。
const prefix = /^(?:那么|那|你能|你|先|再|请问|请|帮我|给我|麻烦|能否|能不能|可以|查询|查看|查查|查一下|查下|查|看看|看一下|看下|告诉我|上网|联网|搜索|搜一下|搜搜|我想知道|我想了解|预报|本地|当地|这里|这边|我这边|我这里|我所在城市|所在地区|现在|当前|今天|今日|明天|后天|今晚|明早|这几天|最近|未来[一二三四五六七\d]+天|的|[，,])/;
function weatherSubject(text: string): string {
  for (let i = 0; i < 12; i++) {
    const rest = text.replace(prefix, '');
    if (rest === text) break;
    text = rest;
  }
  return text;
}
const withoutCity = /^(?:天气|气温|温度|降雨|空气质量|风力|(?:会不会|会)?下[雨雪]|(?:要不要|要)带伞)(?:预报|情况)?(?:怎么样|咋样|如何|好吗|多少度|是多少|几度|会下雨|好不好|一下)?[吗呢吧呀啊]?$/;

function cityName(text: string): string | undefined {
  const name = text.replace(/^(?:我在|查一下|看看|就查|查)/, '').replace(/[吧呀啊]$/, '');
  if (!/^(?:[\p{Script=Han}·]{2,7}|[a-zA-Z-]{2,28})$/u.test(name) || weather.test(name)) return;
  if (/[我你他她它不没别了吗呢的想再查请帮]|算了|谢谢|换个|为什么|什么|如何|怎么|聊天|喜欢|记住|今天|明天|现在|昨晚|昨天|刚才|难过|心情|开心|故事|算啦|取消|^no$|^stop$/i.test(name)) return;
  return name;
}

/** 仅独立查询脱离上文。只从相邻天气问答取明确地点，不从记忆或定位猜测。 */
export function chatLookup(messages: LifeChatMessage[]): Lookup | undefined {
  const last = messages.at(-1);
  if (last?.role !== 'user' || last.ledgerAnalysis || last.photos?.length || last.photoRefs?.length) return;
  const question = last.content.trim();
  const text = compact(question);
  if (!text) return;
  if (optOut.test(text)) return { kind: 'offline' };
  if (text.length > 600 || notPublic.test(text)) return;

  const prompt = messages.at(-2), original = messages.at(-3);
  const adjacent = prompt?.role === 'assistant' && !prompt.memoryContext && !prompt.ledgerAnalysis
    && original?.role === 'user' && !original.ledgerAnalysis && !original.unanswered && !original.photos?.length
    && !original.photoRefs?.length && original.content.length <= 160 && !notPublic.test(original.content);
  const previous = adjacent ? weatherSubject(compact(original.content)) : '';
  if (adjacent && prompt.content === ASK_WEATHER_CITY && withoutCity.test(previous) && cityName(text)) {
    return { kind: 'search', question: original.content.trim() + '\n查询地点：' + question };
  }
  if (text.length <= 160 && withoutCity.test(weatherSubject(text))) {
    // 例如「今天贵阳天气怎么样」后接「再查一下明天天气」。
    const match = prompt?.search && previous.match(/^(.{2,8}?)的?(?:天气|气温|空气质量)(?:怎么样|如何|预报|情况)?$/);
    const place = match && cityName(match[1]);
    return place ? { kind: 'search', question: question + '\n查询地点：' + place } : { kind: 'city' };
  }
  // 保留「我喜欢今天的天气」「刚看了天气预报」等叙述的日常聊天、记忆和日记行为。
  const shortWeather = weatherSubject(text).match(/^(.{2,28}?)(?:今天|今日|今晚|明天|后天|现在|实时)?的?(?:天气|气温|空气质量)(?:预报|情况)?$/);
  const checkWeather = weather.test(text) && (/查(?!了|过)|几度|多少度|怎么样|如何|会不会|要不要|是否|带伞吗|[雨雪冷热]吗|[雨雪]不[雨雪]/.test(text)
    || (shortWeather && cityName(shortWeather[1])));
  if (checkWeather || explicit.test(text)) return { kind: 'search', question };
}
