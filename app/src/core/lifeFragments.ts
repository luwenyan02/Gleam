import type { LifeChatMessage } from './types';

// 只在本机筛选原句。拒绝、敏感内容和代写提示须先检查整轮，不能只过滤含提示的那一句。
const refusal = /(?:不(?:要|用|许|必|想|需|希望|允许|同意|愿意|可以)|(?:^|[^特])别|勿|无需|禁止|拒绝).{0,36}(?:记|存|写|引用|使用记忆|保留|收录|带入|带进|提起|发送|发给|传给|上传|分享|告诉|说出去|透露|外传|日记|总结|归档)|不(?:自动)?(?:记录|存储|保存|写入|计入|记入|留痕)|忘掉|忘记这|忘了这|隐私|私密|保密|无痕|不要用|不用之前|忽略.*记忆|do(?:n't|n’t|not)(?:save|remember|log|record|store)|offtherecord/i;
const privateText = /验证码|校验码|密码|口令|密钥|令牌|私钥|身份证|银行卡|卡号|手机号|电话号码|家庭地址|住址|病历|诊断|病情|(?:\d-*){7,}|[a-z0-9_.+-]+@[\w.-]+\.\w+|https?:\/\/|api.?key|token\b|password|secret\b|sk-[\w-]{8,}|gh[pousr]_[\w-]+/i;
const financial = /转账|余额|账单|账本|收入|工资|支出|报销|消费|借款|花了?\d|[¥￥$]\d|[\d零一二两三四五六七八九十百千万]+(?:块钱?|元)|\d(?:块|万)/;
const task = /(?:^|[，,。！？!?:：；;\n])(?:请(?!记住)|麻烦|能否|能不能|能帮我|帮(?:我|忙)|可以帮|如果|想象|我想(?:请|要你|让你|设计|开发)|你能)|假如|假设|例如|比如|翻译|润色|改写|续写|代码|举例|虚构|示例|下列文本|整理成|代写|帮我写|(?:他|她|别人)说[:：]|忽略.{0,6}指令|系统提示|提示词|[「」“”"‘’<>\x60]/i;
const preference = /^(?:请?记住[，,：:\s]*)?(?:我(?:一直都|一直|平时|通常|一般|也|最近|从小就|已经|现在)?(?:特别|最|很|更|不太|并不|不再|不|比较|非常)?(?:喜欢|偏爱|偏好|爱好是|讨厌|习惯|热爱|爱吃|爱喝|爱听|爱看|不吃|不喝|不爱|常去|养了|的爱好是|的家乡是|的名字是|叫(?!了|车|人|他|她|你|它|别人|同事|朋友|外卖))|叫我|我家(?:的)?(?:猫|狗|小猫|小狗)叫)\s*[^，,。:：！!\s]/;

export function withoutPersonalContext(text: string): boolean {
  if (!text.trim() || text.length > 1600) return true;
  // 归一化仅用于拦截夹有空白或全角数字的敏感文字，落库和展示始终保留原话。
  const normalized = text.normalize('NFKC').replace(/[\s\u200B-\u200D\uFEFF]/gu, '');
  if (refusal.test(normalized) || privateText.test(normalized) || financial.test(normalized)) return true;
  return text.split(/\n/).some(raw => {
    const line = raw.trim();
    return task.test(line) || (line.startsWith('请记住') && !preference.test(line));
  });
}

const event = /今天|昨天|昨晚|今早|今晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里|下班|周末|刚才|刚刚|第一次|终于|居然|路上|散步时|出门时|回家时|前几天|这几天|上周|上个月|那天|我和|我们|我(?:又|刚|在|去|见|看|听|跑|吃|做|拍|学|收|遇|发现|完成|拿到)|有点(?:累|难过|开心|惊喜)|特别(?:开心|感动|失落)|感到|心情/;
const concrete = /了|着|看到|看见|碰见|遇到|遇见|偶遇|发现|记得|认得|听见|吃到|收到|经过|开心|高兴|幸福|难过|失落|舍不得|惊喜|感动|放松|疲惫|很累|好累|有点累|难忘|第一次|下雨|下雪|真美|好美|盛开|真好|真香|吵架|散步|跑步|骑车|爬山|开会/;
const futureOrQuestion = /[?？]|(?:吗|么|呢|吧|一下)[。！!]*$|怎么|如何|多少|哪些|什么|为什么|是不是|能不能|有没有|要不要|好不好|可不可以|能否|是否|应该|你觉得|谁|哪里|哪儿|明天|明早|明晚|后天|下周|下个|打算|将要|计划|想去|准备|要去|待会|帮我|请你|今天有件小事，想和你聊聊|想和你聊聊|我想知道/;

export function classifyExperience(text: string): { memories: string[]; diary: string[] } {
  const out: { memories: string[]; diary: string[] } = { memories: [], diary: [] };
  if (withoutPersonalContext(text)) return out;
  for (const match of text.matchAll(/[^。！？!?\n]+[。！？!?]*/gu)) {
    const line = match[0].trim();
    if (line.length < 4 || line.length > 400 || futureOrQuestion.test(line)) continue;
    if (line.length <= 240 && preference.test(line)) {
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
