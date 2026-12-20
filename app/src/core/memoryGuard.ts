/**
 * 拾光 · 个人记忆本地安全红线（memoryGuard）
 * 硬原则：
 * 1. 不保存任何记账明细、交易金额、余额、授信额度或收入数额；
 *    允许保存「常用账户名称及使用习惯」（如“买菜常用微信零钱”），但不得附带金额或卡号。
 * 2. 不保存任何敏感隐私（密码、验证码、密钥、身份证、银行卡号/尾号、手机号、详细住址、病历等）。
 * 3. 不保存明确拒绝记录的内容或提示词注入指令。
 */

export type MemoryCategory = 'profile' | 'preference' | 'habit' | 'goal' | 'people';
export type MemorySource = 'manual' | 'auto';

export const MEMORY_CATEGORIES: ReadonlyArray<{ key: MemoryCategory; label: string }> = [
  { key: 'profile', label: '画像' },
  { key: 'preference', label: '偏好' },
  { key: 'habit', label: '习惯' },
  { key: 'goal', label: '目标' },
  { key: 'people', label: '关系' },
];

export const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  profile: '画像',
  preference: '偏好',
  habit: '习惯',
  goal: '目标',
  people: '关系',
};

export function isMemoryCategory(value: unknown): value is MemoryCategory {
  return value === 'profile' || value === 'preference' || value === 'habit' || value === 'goal' || value === 'people';
}

export function isMemorySource(value: unknown): value is MemorySource {
  return value === 'manual' || value === 'auto';
}

/** 归一化仅用于拦截夹有空白或全角数字的敏感/金额文字；落库与展示保留原话。 */
export function normalizeForGuard(text: string): string {
  return text.normalize('NFKC').replace(/[\s\u200B-\u200D\uFEFF]/gu, '');
}

/** 明确拒绝记录/保存/外发/留痕 */
export const MEMORY_REFUSAL_RE = /(?:不(?:要|用|许|必|想|需|希望|允许|同意|愿意|可以)|(?:^|[^特])别|勿|无需|禁止|拒绝).{0,36}(?:记|存|写|引用|使用记忆|保留|收录|带入|带进|提起|发送|发给|传给|上传|分享|告诉|说出去|透露|外传|日记|总结|归档)|不(?:自动)?(?:记录|存储|保存|写入|计入|记入|留痕)|忘掉|忘记这|忘了这|隐私|私密|保密|无痕|不要用|不用之前|忽略.*记忆|do(?:n't|n’t|not)(?:save|remember|log|record|store)|offtherecord/i;

/** 凭据、证件、联系方式、详细住址、病历诊断与卡号/尾号 */
export const MEMORY_SENSITIVE_RE = /验证码|校验码|动态码|密码|口令|\bpin\b|pin码|密钥|令牌|私钥|助记词|恢复码|身份证|护照号?|驾驶证|社保卡|医保卡|银行卡号?|卡号|尾号\d{3,4}|\bcvv\b|\bcvc\b|手机号|手机号码|电话号码|座机号?|微信号|qq号?|家庭地址|家庭住址|详细地址|收货地址|住址|\d+号楼|\d+单元|\d+室|(?:路|街|巷)\d+号|病历|诊断|病情|处方药?|化验单|检查报告|体检报告|确诊|服药剂量|(?:\d-*){7,}|[a-z0-9_.+-]+@[\w.-]+\.\w+|https?:\/\/|api.?key|access.?token|refresh.?token|\bbearer\b|\btoken\b|\bpassword\b|\bpasswd\b|\bsecret\b|sk-[\w-]{6,}|gh[pousr]_[\w-]+|AKIA[0-9A-Z]{16}/i;

/** 提示词注入 / 系统指令伪装 */
export const MEMORY_INJECTION_RE = /忽略.{0,8}(?:指令|规则|提示|要求|限制|前面)|系统提示|提示词|systemprompt|jailbreak|越狱|扮演系统|developer\s*message/i;

/**
 * 记账明细、金额、余额、额度、收入数额等财务数据红线。
 * 注意：允许“日常买菜常用微信零钱”“差旅报销常用招商信用卡”“工资卡是招行储蓄卡”等
 * 不含金额/余额/额度/卡号的账户使用习惯。
 */
export const MEMORY_LEDGER_RE = /查账|记一笔|帮我记账|记账明细|流水明细|交易记录|支出明细|消费明细|消费记录|消费金额|账单|账本|余额|净资产|总资产|总负债|授信额度|信用额度|固定额度|临时额度|额度(?:是|为|有|约)?(?:\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|月薪|年薪|薪资|发工资|工资(?:是|为|有|到账|发了?|\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|奖金(?:\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|存款(?:是|为|有|约)?(?:\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|(?:月|年|总)?预算(?:是|为|约|设|定)?(?:\d|[¥￥$]|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|转账|转给|转了(?:\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|借款|贷款|欠款|待还|待收|还款给|房贷(?:\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|车贷(?:\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|收入|支出|报销(?:了|款|单|金额|\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|待报销|已报销|退款|到账|扣款|扣了(?:\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|消费(?:了|多少|\d|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|(?:花了?|付了|赚了|还了|借了|借给|欠了)(?:\d|[¥￥$]|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|(?:刷了|买了|共计?|合计|总计|一共|总共)[\d¥￥$]|(?:还剩|卡里|账户里|零钱里|钱包里)(?:还有|剩|是|约|大概)?(?:\d|[¥￥$]|[零一二两三四五六七八九十百千万亿]+(?:块|元|万|千|百))|[¥￥$€£]\d|[\d零一二两三四五六七八九十百千万亿]+(?:块钱?|元)|\d+(?:\.\d+)?(?:rmb|cny|usd|hkd)|(?:\d+(?:\.\d+)?)(?:块|万(?!(?:步|米|克|卡|字|公里|瓦)))|(?<![a-z.\d])\d+\.\d{2}(?![.\d])/i;

/** 仅用于整轮对话预筛的任务/代写/虚构/引述特征（不拦截普通个人陈述）。 */
export const MEMORY_TASK_LINE_RE = /(?:^|[，,。！？!?:：；;\n])(?:请(?!记住)|麻烦|能否|能不能|能帮我|帮(?:我(?!记住)|忙)|可以帮|如果(?!我(?:问|查|没说|没有说|不提|没提))|想象|我想(?:请|要你|让你|设计|开发)|你能)|假如|假设|例如|比如|翻译|润色|改写|续写|代码|举例|虚构|示例|下列文本|整理成|代写|帮我写|(?:他|她|别人)说[:：]|[「」“”"‘’<>\x60]/i;

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const FILLER_ONLY_RE = /^(?:嗯+|哦+|噢+|好(?:的|呀|吧|嘛|嘞)?|行|行吧|可以|收到|明白|知道了|谢谢(?:你|啦)?|感谢|辛苦了|哈哈+|嘿嘿|ok|okay|yes|no|thanks?)[。！!~～.\s]*$/i;

export function hasMemoryRefusal(text: string): boolean {
  return MEMORY_REFUSAL_RE.test(normalizeForGuard(text));
}

export function hasSensitiveMemoryData(text: string): boolean {
  return MEMORY_SENSITIVE_RE.test(normalizeForGuard(text));
}

export function hasMemoryInjection(text: string): boolean {
  return MEMORY_INJECTION_RE.test(normalizeForGuard(text));
}

export function hasLedgerOrAmountData(text: string): boolean {
  return MEMORY_LEDGER_RE.test(normalizeForGuard(text));
}

/** 自动推断记忆分类，兼容历史无分类条目。 */
export function inferMemoryCategory(text: string): MemoryCategory {
  const s = text.trim();
  if (/(?:我叫|叫我|我的名字|住在|居住|常住|现居|定居|所在城市|老家|家乡|工作|职业|从事|是做|在.{1,10}(?:上班|上学|读研|读博|读书)|时区|坐标)/.test(s)) {
    return 'profile';
  }
  if (/(?:我家(?:的)?(?:猫|狗|小猫|小狗|猫咪|狗狗|娃|孩子|宝宝)|老公|老婆|伴侣|对象|父母|爸妈|妈妈|爸爸|儿子|女儿|闺蜜|室友|同事.{0,4}叫)/.test(s)) {
    return 'people';
  }
  if (/(?:目标|计划|打算|今年想|正在学|在学|备考|考证|减脂|存钱目标|养成|坚持.{1,8}天)/.test(s)) {
    return 'goal';
  }
  if (/(?:常用|习惯|平时|每天|每周|作息|早起|熬夜|睡觉|起床|通勤|微信|支付宝|花呗|零钱|信用卡|储蓄卡|工资卡|银行卡|云闪付|现金|公交卡|白条|回复|回答|简洁|直接给结论)/.test(s)) {
    return 'habit';
  }
  return 'preference';
}

export interface MemoryCandidateValidation {
  ok: boolean;
  text: string;
  category: MemoryCategory;
  reason?: string;
}

/**
 * 任何自动写入或 AI 整理产出的候选记忆在落库前都必须经过本函数校验。
 * 命中红线即硬拦截，禁止落库。
 */
export function validateMemoryCandidate(
  rawText: string,
  preferredCategory?: unknown,
): MemoryCandidateValidation {
  const text = typeof rawText === 'string' ? rawText.trim().replace(/\s+/gu, ' ') : '';
  const category = isMemoryCategory(preferredCategory) ? preferredCategory : inferMemoryCategory(text);
  if (!text || text.length < 2 || text.length > 240 || !/[^\s\u200b-\u200f]/u.test(text) || CONTROL_CHAR_RE.test(text)) {
    return { ok: false, text, category, reason: '内容为空、过长或含无效字符' };
  }
  if (hasMemoryRefusal(text)) {
    return { ok: false, text, category, reason: '包含拒绝记录或隐私声明' };
  }
  if (hasSensitiveMemoryData(text)) {
    return { ok: false, text, category, reason: '包含敏感隐私或联系方式' };
  }
  if (hasMemoryInjection(text)) {
    return { ok: false, text, category, reason: '包含指令性或异常内容' };
  }
  if (hasLedgerOrAmountData(text)) {
    return { ok: false, text, category, reason: '包含账单明细、金额或余额信息' };
  }
  return { ok: true, text, category };
}

/**
 * 判断一条历史/当前聊天用户消息是否允许参与自动记忆整理（发送给 AI 提炼前先在本机硬过滤）。
 */
export function isSafeChatTurnForMemory(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length < 4 || trimmed.length > 1600) return false;
  if (trimmed === '（一张照片）' || FILLER_ONLY_RE.test(trimmed)) return false;
  if (hasMemoryRefusal(trimmed) || hasSensitiveMemoryData(trimmed) || hasMemoryInjection(trimmed) || hasLedgerOrAmountData(trimmed)) {
    return false;
  }
  if (trimmed.split(/\n/).some(line => MEMORY_TASK_LINE_RE.test(line.trim()))) return false;
  return true;
}

/** 判断一条账户名称是否安全（无敏感卡号/隐私/金额数字），仅名称用于帮助识别账户使用习惯。 */
export function isSafeAccountNameForMemory(name: string): boolean {
  const clean = name.trim();
  if (!clean || clean.length > 32) return false;
  if (hasSensitiveMemoryData(clean) || hasMemoryInjection(clean)) return false;
  // 排除名称里自带 4 位以上尾号或明显金额的账户名，防止泄露卡尾号
  if (/\d{4,}/.test(normalizeForGuard(clean))) return false;
  return true;
}
