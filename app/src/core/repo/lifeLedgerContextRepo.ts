import { db } from '../db';
import type { LedgerItem } from '../ledgerEvents';
import type { Category } from '../types';
import { summarizeLedgerEntries } from '../ledgerQuery';
import { formatFen } from '../money';
import { formatAccountingRange, monthKey, shiftMonthKey } from '../period';
import { accountingMonthRange, getAccountingMonth } from './periodRepo';
import { dayKey } from './entryRepo';
import { getSetting } from './settingsRepo';
import { ledgerEntriesInRange, monthRange } from './statsRepo';

type Analysis = 'compare' | 'trend' | 'year' | 'rollingYear' | 'window';

export interface LifeLedgerScope {
  month: string;
  period: 'calendar' | 'accounting' | 'recent';
  includeIncome: boolean;
  /** 近30天的本地截止日期；确认后固定，跨午夜或重试不悄悄换范围。 */
  endDate?: string;
  /** year 从自然年一月起，rollingYear 取近十二个自然月。month 始终表示截止月。 */
  analysis?: Analysis;
  /** 连续自然月窗口。through 存放未完月的本地截止日，重试时不随今天滑动。 */
  months?: number;
  through?: string;
}

export interface LifeLedgerSummary {
  scope: LifeLedgerScope;
  range: { from: number; to: number; label: string };
  currency: 'CNY';
  unit: 'fen';
  reimbursementMode: 'income' | 'offset';
  totals: { expenseFen: number; grossExpenseFen: number; refundFen: number; reimbursementOffsetFen: number; expenseCount: number; refundCount: number };
  categories: { name: string; expenseFen: number; count: number }[];
  income?: { incomeFen: number; reimbursementIncomeFen: number; count: number };
  analysis?: {
    kind: Analysis;
    /** 按时间正序，各周期自身不再嵌套 analysis。 */
    periods: LifeLedgerSummary[];
    change?: { expenseChangeFen: number; expenseChangePercent: number | null; reason: 'comparable' | 'empty-baseline' | 'zero-baseline' | 'negative-baseline' | 'negative-current' | 'unsafe-percentage' };
  };
}

export interface LifeLedgerReview { question: string; summary: LifeLedgerSummary }
type Destination = { baseUrl: string; model: string };
/** 只存在于当前页面内存；不能从草稿/备份恢复，也不能复用于重试。 */
export interface LifeLedgerGrant { readonly kind: 'life-ledger-once' }
const toolReviews = new WeakMap<LifeLedgerReview,Destination>();
export const hasLedgerToolPermission = (review: LifeLedgerReview) => toolReviews.has(review);
export function consumeLedgerToolPermission(review: LifeLedgerReview, destination: Destination): void {
  const allowed = toolReviews.get(review);
  toolReviews.delete(review);
  if (!allowed || allowed.baseUrl !== destination.baseUrl || allowed.model !== destination.model) {
    throw new Error('分步查账需要重新确认本轮授权');
  }
}
const grants = new WeakMap<LifeLedgerGrant, { review: LifeLedgerReview; destination: Destination }>();
interface PeriodSnapshot {
  summary: LifeLedgerSummary;
  items: LedgerItem[];
  /** 与公开分类行逐项对应，合并分类仍保留所有内部分类身份。 */
  categoryItems: LedgerItem[][];
  fingerprint: string;
}
interface ReviewSnapshot { serialized: string; fingerprint: string; periods: PeriodSnapshot[]; total?: PeriodSnapshot }
/** 原始记录与内部 ID 只存在当前页面内存，绝不放进摘要、草稿或请求。 */
const snapshots = new WeakMap<LifeLedgerReview, ReviewSnapshot>();
const categoryShareEligibility = new WeakMap<LifeLedgerSummary, boolean>();
const STALE_REVIEW = '账本或统计范围已变化，请重新确认后发送';
const RECENT_MONTH = /(?:最近|近|过去)\s*(?:(?:1|一)\s*个?\s*月|(?:30|三十)\s*天)/;

const ROLLING_YEAR = /(?:最近|近|过去|这)\s*(?:12|十二)\s*个?\s*月|(?:最近|近|过去)\s*这?(?:1|一)\s*整?年/;
const MONTH_NAMES = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
const CALENDAR_YEAR = /今年|本年|全年|这(?:一|1)?整?年|去年|上(?:一|1)?年|前年|年度|\d{4}\s*年/;

export function isAggregateLedgerMode(mode?: Analysis): mode is 'year' | 'rollingYear' | 'window' {
  return mode === 'window' || mode === 'year' || mode === 'rollingYear';
}

export function recentLifeLedgerScope(now = Date.now(), includeIncome = false): LifeLedgerScope {
  const endDate = dayKey(now);
  return { month: endDate.slice(0, 7), period: 'recent', endDate, includeIncome };
}

export function lifeLedgerScopeLabel(scope: LifeLedgerScope): string {
  if (scope.analysis === 'window') return '截至 ' + (scope.through || scope.month) + ' 的近 ' + scope.months + ' 个月';
  if (scope.analysis === 'year') {
    const [year, month] = scope.month.split('-').map(Number);
    return year + ' 年' + (month === 12 ? '全年' : month === 1 ? ' 1 月' : ' 1 至 ' + month + ' 月');
  }
  if (scope.analysis === 'rollingYear') return '截至 ' + scope.month + ' 的近12个月';
  return scope.period === 'recent' ? '近30天' : `${scope.month} ${scope.period === 'calendar' ? '自然月' : '财务月'}`;
}

function recentRange(endDate: string) {
  const [year, month, day] = endDate.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(endDate)
    || year < 100 || dayKey(date.getTime()) !== endDate) throw new Error('请选择有效的账本范围');
  return { from: new Date(year, month - 1, day - 29).getTime(), to: new Date(year, month - 1, day + 1).getTime() };
}

const WINDOW = /(?:最近|过去|近|这|前面)\s*(?:的|这)?\s*(\d+|[一二三四五六七八九十两]+)\s*个?\s*(完整的?|自然)?\s*月/;
function monthWindow(text: string) {
  const match = WINDOW.exec(text);
  if (!match) return;
  const count = Number(match[1]) || MONTH_NAMES.indexOf(match[1].replace('两','二')) + 1;
  return { count, complete: !!match[2]?.startsWith('完整'), expression: match[0] };
}

export function windowScope(month: string, months: number, includeIncome: boolean, clock = Date.now()): LifeLedgerScope {
  const today = dayKey(clock);
  const partial = today.startsWith(month + '-') && recentRange(today).to < monthRange(month).to;
  return {month, months, analysis:'window', period:'calendar', includeIncome, ...(partial ? {through:today} : {})};
}

const LEDGER_VERB = /^(?:复盘|梳理|分析|总结|整理|分类|分一下|读取|调取|对比|比较|统计|汇总|查询|查看|查查|查一下|查下|看看|看一下|看下|算算|算一下|算下|计算|盘点|回顾)/;
const LEDGER_SUBJECT = /财务(?:状况|情况|表现|数据|收支|健康|分析)?|钱(?:都|主要)?花(?:在|到|去|哪)|消费|支出|收入|收支|账单|账本|记账(?:数据|记录)|花(?:了|掉)?多少|花销|开销|开支|花费|花的钱/;

/** 现有年度模式只能表示从一月至指定月。null 表示明确要求了不支持的区间。 */
function annualRange(text: string) {
  const year = CALENDAR_YEAR.exec(text);
  if (!year) return undefined;
  const tail = text.slice(year.index + year[0].length).replace(/^\s*的?\s*/, '');
  const first = /^前\s*([\d一二两三四五六七八九十]+)\s*个\s*月/.exec(tail);
  const range = /^(?:0?1|一)\s*月?份?\s*(?:到|至|[-~—])\s*(?:(\d{4})\s*年\s*)?([\d一二两三四五六七八九十]+)\s*月/.exec(tail);
  if (range?.[1] && !year[0].startsWith(range[1])) return null;
  const match = first ?? range;
  if (match) {
    const end = match[match.length - 1].replace('两', '二');
    const month = Number(end) || MONTH_NAMES.indexOf(end) + 1;
    return month >= 1 && month <= 12 ? { month, expression: match[0] } : null;
  }
  const rest = text.replace(ROLLING_YEAR, '').replace(RECENT_MONTH, '').replace(/近[6六]个月/, '');
  if (/(?:前|后|最近|近|过去)\s*[\d一二两三四五六七八九十]+\s*个月/.test(rest)) return null;
  return undefined;
}

function incomeRequested(text: string): boolean {
  if (!/收支|收入/.test(text)) return false;
  if (/(?:不(?:要|用|需|带|含|包含|看|算|分析|统计|计)|别|无需|排除|去掉|忽略|剔除)[^,。;!?\n]{0,10}收入/.test(text)
    || /收入\s*(?:不(?:要|用|计|算|看|统计|分析)|别|无需|排除|去掉|除外)/.test(text)) return false;
  return !/(?:只|仅)(?:看|要|统计|分析|算)(?:我的?)?(?:支出|消费|开销|花销|开支)/.test(text);
}

/** 只认本人或省略主语的年度查询。主语位置还有不认识的人名、机构或地区时留在普通聊天。 */
function personalAnnualRequest(request: string): boolean {
  const object = request.replace(LEDGER_VERB, '').replace(/^(?:一下|下|一遍|并分析|并总结)?\s*/, '');
  const beforeYear = object.split(ROLLING_YEAR, 1)[0].split(CALENDAR_YEAR, 1)[0].trim();
  const lead = beforeYear.replace(/本人|个人|自己|我|的|[,\s]|账本|账单|记账(?:记录|数据)|截至|支出|收入|消费|花销|收支|开销|开支|花费/g, '')
    .replace(/从|把|将|画|绘制|生成|做|展示|显示|一张|一个|一下|根据|基于|结合|用|分析|总结|统计|对比|比较/g, '');
  if (lead) return false;
  const afterYear = object.slice(beforeYear.length).replace(ROLLING_YEAR, '').replace(CALENDAR_YEAR, '');
  const beforeSubject = afterYear.split(LEDGER_SUBJECT, 1)[0];
  return !beforeSubject.replace(/全年|度|以来|来|内|到目前为止|到现在|至今|同期|之前|前|[0-9一二三四五六七八九十]|份|个|财务|本人|本|上|下|这|当|月|最近|近|过去/g, '')
    .replace(/我|本人|自己|个人|的|所有|全部|总|共|累计|合计|每|各|按|多少|笔|分类|日常|生活|[,\s]/g, '');
}

/** 仅识别读取本人账本的意图；不让模型决定是否读取或扩大范围。 */
export function isLifeLedgerQuestion(question: string): boolean {
  const text = question.trim().normalize('NFKC');
  // 有限次剥离承接词与礼貌前缀，保留实际问题主体，避免把“我昨天看了”当作请求。
  let request = text;
  for (let i = 0; i < 6; i++) {
    const rest = request.replace(/^(?:那(?:么)?(?:就)?|然后|接下来|再|请你|请问|请|给我|帮我|帮忙|麻烦你|麻烦|能否|可以|能不能|能|你(?=能|可以|帮|给|查|看|分析|统计|盘点|总结|算)|我想请你|我想让你|我想知道|我想了解|我想)[,\s]*/, '');
    if (rest === request) break;
    request = rest;
  }
  // 引用里的账本问题、写作/开发任务和通用方法咨询仍属于普通聊天。
  if (/润色|改写|翻译|复述|造句|措辞|这(?:句话|段话|段文字|篇文章|份报告)|(?:写|编写|设计|开发|实现).{0,24}(?:代码|脚本|SQL|程序|软件|应用|功能|系统|机器人|提示词|文案)/i.test(text)
    || /^(?:(?:我想知道|我想了解|知道|了解|请问|我|你)\s*)*(?:(?:分析|总结|整理|解释|讲解|说明)(?:一下)?\s*)?(?:如何|怎么|怎样)(?:才能|能|可以)?(?:查看|查询|统计|分析|增加|提高|减少|降低|设计|计算|知道|判断|了解)/.test(request)
    || /消费(?:观|主义|税)|(?:收入|收支)(?:概念|定义|区别)/.test(text)) return false;
  // 不能只因提到年份，就把通用经济问题、他人的消费或未来计划当作用户的历史账单。
  if (/消费(?:市场|水平指数|价格|指数|者|潜力|能力|习惯是如何形成)|公司|企业|行业|社会|全国|中国|我国|居民|家庭|人均|年轻人|大学生/.test(text)
    || /别人|朋友|同事|同学|父母|老婆|老公|孩子|老板|客户|(?:^|[^其])[他她它]/.test(text)
    || /计划|规划|预测|预计|明年|下(?:一)?年|假设|如果|示例|举例|(?:不要|别)(?:读取|分析|查询)/.test(text)) return false;
  if (/不要(?:查|看|用)|不用查|不(?:要|允许)访问|禁止读取|别(?:查|看|用)|怎么分析|如何分析/.test(text)) return false;
  const window = monthWindow(text);
  const subject = LEDGER_SUBJECT.test(text);
  if (window && window.count !== 1 && !CALENDAR_YEAR.test(text) && subject) {
    const rest = request.replace(LEDGER_VERB,'').replace(window.expression,'')
      .replace(/截至\s*\d{4}-(?:0[1-9]|1[0-2])\s*(自然|财务)月/,'').split(LEDGER_SUBJECT,1)[0];
    if (rest.replace(/一下|下|一遍|个人|本人|自己|我的?|的|请|每月|按月|一共|总共|累计|具体|财务月|支出|画|成|图|把|将|趋势|收入|统计|消费|汇总|分析|并|对比|,|\s/g,'')) return false;
    if (/^(?:把|将|画|生成|做|展示|显示)/.test(request) && /图/.test(text)) return true;
    if (LEDGER_VERB.test(request) || /多少|几笔|哪些|如何|怎么样|花[在到去]?哪|(?:财务|消费|收支|开销|支出|收入|花销|账单)(?:情况|状况|分析|明细|趋势)?[？?。!！]*$/.test(text)) return true;
  }
  const annual = ROLLING_YEAR.test(text) || CALENDAR_YEAR.test(text);
  const anchor = !!window || annual || RECENT_MONTH.test(text) || /我的|本人|自己的|账本|账单|记账(?:数据|记录)|本月|这(?:个)?月|上(?:个)?月|财务月|月度|近[6六]个?月|最近[6六]个?月|\d{1,4}(?:年|月)|\d{4}-\d{2}/.test(text);
  if (!subject || !anchor) return false;
  if (annual) {
    const range = annualRange(request);
    if (range === null || !personalAnnualRequest(range ? request.replace(range.expression, '') : request)) return false;
  }
  // 要求主动查询，而非「我昨天查看了账单」等叙述。单独的「我」或月份不构成请求。
  const action = LEDGER_VERB.test(request)
    || (/^(?:把|将|画|绘制|生成|做|展示|显示)/.test(request) && /图表|柱状图|条形图|折线图|饼图|环形图|画.{0,40}图/.test(request))
    || /^(?:根据|基于|结合|用).{0,24}(?:账本|账单|记账数据).{0,12}(?:分析|总结|整理|统计|汇总|查|算)/.test(request);
  const directQuestion = /(?:消费|支出|收入|收支|花销|花费|开销|开支|账单)(?:情况|构成|分布)?(?:有|是|了|一共|总共|合计|为|\s)*(?:多少(?:钱|元)?|几笔|有哪些|如何|怎么样|怎样)[？?。！!\s]*$/.test(text)
    || /花(?:了|掉)?多少(?:钱|元)?[啊呀呢吗吧？?。！!\s]*$|有哪些(?:消费|支出|收入|账单|开支)[？?。！!\s]*$/.test(text);
  const annualTitle = annual && /^(?:消费|支出|收入|收支|开销|花销|账单)(?:情况|构成|分析|统计|汇总|明细)?[。?！!\s]*$/
    .test(request.slice(request.search(LEDGER_SUBJECT)));
  return action || directQuestion || annualTitle;
}

/** 建议只是选择器初值，发送前始终展示并允许改选月份。 */
export async function suggestLifeLedgerScope(question: string, now = Date.now()): Promise<LifeLedgerScope> {
  const raw = question.normalize('NFKC');
  const window = monthWindow(raw);
  if (window && !CALENDAR_YEAR.test(raw)) {
    const {count,complete} = window;
    if (!count || count > 12 || (count === 1 && complete)) {
      if (count === 1 && complete) return { month:shiftMonthKey(dayKey(now).slice(0,7),-1),period:'calendar',includeIncome:incomeRequested(raw) };
      throw new Error('请在 1 至 12 个月内选择分析范围');
    }
    // 保留已有近30天、近6个月趋势和近12个月的含义。
    if (!complete && count === 1 && !window.expression.startsWith('这')) return recentLifeLedgerScope(now,incomeRequested(raw));
    if (!complete && count === 12 && !ROLLING_YEAR.test(raw)) {
      return {month:dayKey(now).slice(0,7),period:'calendar',analysis:'rollingYear',includeIncome:incomeRequested(raw)};
    }
    if (complete || ![1,6,12].includes(count) || (count === 6 && !/近[6六]个?月/.test(raw))) {
      const month = dayKey(now).slice(0,7);
      return windowScope(complete ? shiftMonthKey(month,-1) : month,count,incomeRequested(raw),now);
    }
  }
  const text = raw.replace(/(十一|十二|[一二三四五六七八九十])\s*月/g,
    (_, name: string) => String(MONTH_NAMES.indexOf(name) + 1) + '月');
  const includeIncome = incomeRequested(text);
  if (RECENT_MONTH.test(text)) return recentLifeLedgerScope(now, includeIncome);
  const date = new Date(now);
  const currentYear = date.getFullYear();
  const explicit = /(\d{4})\s*(?:年|[-/])\s*(1[0-2]|0?[1-9])(?:月|(?=[^\d]|$))/.exec(text);
  const namedYear = /(\d{4})\s*年/.exec(text);
  const yearOffset = /前年/.test(text) ? 2 : /去年|上(?:一|1)?年/.test(text) ? 1 : 0;
  const year = Number(namedYear?.[1] ?? currentYear - yearOffset);
  const range = annualRange(text);
  if (range === null) throw new Error('请选择有效的账本范围');
  if (range) return { month: monthKey(year, range.month - 1), period: 'calendar', includeIncome, analysis: 'year' };
  const rolling = ROLLING_YEAR.test(text);
  const monthOnly = /(?:^|[^\d])(1[0-2]|0?[1-9])\s*月/.exec(text.replace(ROLLING_YEAR, '').replace(/(?:最近|近)[6六]个?月/g, ''));
  const monthly = monthOnly || explicit || /当月|本月|这(?:个)?月|上(?:个)?月|财务月|记账周期|近[6六]个?月/.test(text);
  if (rolling || (CALENDAR_YEAR.test(text) && !monthly)) {
    const endMonth = explicit ? Number(explicit[2]) : monthOnly ? Number(monthOnly[1]) : year === currentYear || /同期/.test(text) ? date.getMonth() + 1 : 12;
    return { month: monthKey(Number(explicit?.[1] ?? year), endMonth - 1), period: 'calendar', includeIncome,
      analysis: rolling ? 'rollingYear' : 'year' };
  }
  const period = /财务月|记账周期/.test(text) ? 'accounting' : 'calendar';
  let month = period === 'accounting' ? await getAccountingMonth(now) : monthKey(year, date.getMonth());
  if (explicit) month = monthKey(Number(explicit[1]), Number(explicit[2]) - 1);
  else if (monthOnly) month = monthKey(year, Number(monthOnly[1]) - 1);
  else if (/上(?:个)?月/.test(text) && !/(?:本|这(?:个)?)(?:财务)?月/.test(text)) month = shiftMonthKey(month, -1);
  const analysis = /近[6六]个?月|最近[6六]个?月|趋势/.test(text) ? 'trend'
    : /对比|比较|环比/.test(text) ? 'compare' : undefined;
  return { month, period, includeIncome, ...(analysis ? { analysis } : {}) };
}

function safeSum(values: number[]): number {
  return values.reduce((sum, value) => {
    if (!Number.isSafeInteger(value) || !Number.isSafeInteger(sum + value)) throw new Error('账本金额超出安全范围，请先检查账单');
    return sum + value;
  }, 0);
}

/** 精确到百分之一百分点；负值使用与正值对称的四舍五入。 */
function roundedPercent(numerator: number, denominator: number): number | null {
  const scaled = BigInt(numerator) * 10000n;
  const divisor = BigInt(denominator);
  const absolute = scaled < 0n ? -scaled : scaled;
  const rounded = (absolute + divisor / 2n) / divisor;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  // 最终 number 也必须保留精确到两位的小数；不能只检查 BigInt 的中间运算。
  const result = Number(`${scaled < 0n && rounded !== 0n ? '-' : ''}${rounded / 100n}.${String(rounded % 100n).padStart(2, '0')}`);
  // JSON/普通字符串与 UI 的 toFixed(2) 都必须保留同一个十进制结果。
  for (const decimal of [Math.abs(result).toString(), Math.abs(result).toFixed(2)]) {
    const [whole, fraction = ''] = decimal.split('.');
    if (fraction.length > 2 || BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0')) !== rounded) return null;
  }
  return result;
}

async function buildPeriod(scope: LifeLedgerScope, asIncome: boolean, categories: Category[]): Promise<PeriodSnapshot> {
  const range = scope.period === 'recent' ? recentRange(scope.endDate!)
    : scope.period === 'accounting' ? await accountingMonthRange(scope.month) : monthRange(scope.month);
  const items = (await ledgerEntriesInRange(range.from, range.to, asIncome))
    .filter(item => item.type === 'expense' || (scope.includeIncome && item.type === 'income'));
  return summarizePeriod(scope, asIncome, categories, range, items);
}

function summarizePeriod(scope: LifeLedgerScope, asIncome: boolean, categories: Category[],
  range: { from: number; to: number }, items: LedgerItem[], fingerprintNeeded = true): PeriodSnapshot {
  const expenses = items.filter(item => item.type === 'expense');
  const mode = asIncome ? 'income' : 'offset';
  const net = (rows: LedgerItem[]) => {
    // 与报表、搜索共用账务口径，同时保留现有保守安全整数检查。
    safeSum(rows.flatMap(row => [row.amount, row.reimbursedAmount ?? 0]));
    return safeSum([summarizeLedgerEntries(rows, { reimburseMode: mode }).expense]);
  };
  const categoryMap = new Map(categories.map(category => [category.id, category]));
  const grouped = new Map<number | undefined, LedgerItem[]>();
  for (const expense of expenses) {
    const category = categoryMap.get(expense.categoryId ?? -1);
    const key = category?.parentId ?? category?.id;
    const rows = grouped.get(key);
    if (rows) rows.push(expense); else grouped.set(key, [expense]);
  }
  const ranked = [...grouped].map(([id, rows]) => ({
    id, rows, name: (categoryMap.get(id ?? -1)?.name ?? '未分类').slice(0, 80), expenseFen: net(rows), count: rows.length,
  })).sort((a, b) => Math.abs(b.expenseFen) - Math.abs(a.expenseFen) || a.name.localeCompare(b.name));
  const publicRows = ranked.map(({ name, expenseFen, count }) => ({ name, expenseFen, count }));
  const categoryItems = ranked.length <= 12 ? ranked.map(row => row.rows)
    : [...ranked.slice(0, 12).map(row => row.rows), ranked.slice(12).flatMap(row => row.rows)];
  const summary: LifeLedgerSummary = {
    scope: { month: scope.month, period: scope.period, includeIncome: scope.includeIncome, ...(scope.endDate ? { endDate: scope.endDate } : {}) },
    range: { ...range, label: formatAccountingRange(range) }, currency: 'CNY', unit: 'fen', reimbursementMode: mode,
    totals: {
      expenseFen: net(expenses),
      grossExpenseFen: safeSum(expenses.filter(item => !item.refundFlag).map(item => item.amount)),
      refundFen: safeSum(expenses.filter(item => item.refundFlag).map(item => item.amount)),
      reimbursementOffsetFen: asIncome ? 0 : safeSum(expenses.filter(item => item.reimburseStatus === 'done').map(item => item.reimbursedAmount ?? 0)),
      expenseCount: expenses.filter(item => !item.refundFlag).length,
      refundCount: expenses.filter(item => item.refundFlag).length,
    },
    categories: publicRows.length <= 12 ? publicRows : [...publicRows.slice(0, 12), {
      name: '其他分类（合并）', expenseFen: safeSum(publicRows.slice(12).map(row => row.expenseFen)), count: publicRows.slice(12).reduce((sum, row) => sum + row.count, 0),
    }],
  };
  if (scope.includeIncome) {
    const income = items.filter(item => item.type === 'income');
    summary.income = {
      incomeFen: safeSum(income.map(item => item.amount)),
      reimbursementIncomeFen: safeSum(income.filter(item => item.kind === 'reimbursement').map(item => item.amount)), count: income.length,
    };
  }
  categoryShareEligibility.set(summary, ranked.every(row => row.expenseFen >= 0));
  if (!fingerprintNeeded) return { summary, items, categoryItems, fingerprint: '' };
  const relevantCategoryIds = new Set(items.flatMap(item => item.categoryId == null ? [] : [item.categoryId]));
  for (const id of [...relevantCategoryIds]) {
    const parent = categoryMap.get(id)?.parentId;
    if (parent != null) relevantCategoryIds.add(parent);
  }
  // 精确的本机快照（非出站摘要、非散列）检测同额替换、类别身份/子类名、时间和备注变更。
  const fingerprint = JSON.stringify({ items, categories: categories.filter(category => relevantCategoryIds.has(category.id)),
    groups: ranked.map(row => row.id ?? null) });
  return { summary, items, categoryItems, fingerprint };
}

function periodChange(first: LifeLedgerSummary, last: LifeLedgerSummary): NonNullable<LifeLedgerSummary['analysis']>['change'] {
  const baseline = first.totals.expenseFen, current = last.totals.expenseFen;
  const expenseChangeFen = safeSum([current, -baseline]);
  const reason = first.totals.expenseCount + first.totals.refundCount === 0 ? 'empty-baseline'
    : baseline === 0 ? 'zero-baseline' : baseline < 0 ? 'negative-baseline' : current < 0 ? 'negative-current' : 'comparable';
  const expenseChangePercent = reason === 'comparable' ? roundedPercent(expenseChangeFen, baseline) : null;
  return { expenseChangeFen, expenseChangePercent, reason: reason === 'comparable' && expenseChangePercent === null ? 'unsafe-percentage' : reason };
}

/** JS 多参数 Date 会把 0–99 年改作 1900–1999；这些范围不支持。 */
function validReviewMonth(month: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && Number(month.slice(0, 4)) >= 100;
}

// 年度只查一次数据，按事件的真实归属月份拆分。年度分类从原始条目计算，不能相加逐月已经合并的“其他分类”。
async function annualSnapshots(scope: LifeLedgerScope, asIncome: boolean, categories: Category[]) {
  const length = scope.analysis === 'year' ? Number(scope.month.slice(5)) : scope.months ?? 12;
  const first = shiftMonthKey(scope.month, 1-length).padStart(7,'0');
  if (!validReviewMonth(first)) throw new Error('请选择有效的账本范围');
  const range = { from: monthRange(first).from, to: scope.through ? recentRange(scope.through).to : monthRange(scope.month).to };
  const items = (await ledgerEntriesInRange(range.from, range.to, asIncome))
    .filter(item => item.type === 'expense' || (scope.includeIncome && item.type === 'income'));
  const total = summarizePeriod(scope, asIncome, categories, range, items);
  total.summary.scope = scope;
  const periods: PeriodSnapshot[] = [];
  for (let i = 0; i < length; i++) {
    const month = shiftMonthKey(first, i).padStart(7, '0');
    const dates = monthRange(month);
    dates.to = Math.min(dates.to, range.to);
    const rows = items.filter(item => item.occurredAt >= dates.from && item.occurredAt < dates.to);
    periods.push(summarizePeriod({ ...scope, month }, asIncome, categories, dates, rows, false));
  }
  return { periods, total };
}

/** 只在本机按已选的固定周期聚合，不读取账户余额、标签、凭证或生活记录。 */
export async function getLifeLedgerReview(question: string, scope: LifeLedgerScope): Promise<LifeLedgerReview> {
  if (!question.trim() || question.length > 8000) throw new Error('请先填写 8000 字以内的问题');
  const annual = isAggregateLedgerMode(scope.analysis);
  if (scope.analysis === 'window' ? !Number.isSafeInteger(scope.months) || scope.months! < 2 || scope.months! > 12
      || (scope.through !== undefined && (typeof scope.through !== 'string' || scope.through.slice(0,7) !== scope.month))
      : scope.months !== undefined || scope.through !== undefined) throw new Error('请选择有效的账本范围');
  if (!validReviewMonth(scope.month) || (annual && scope.period !== 'calendar') || !['calendar', 'accounting', 'recent'].includes(scope.period)
    || (scope.period === 'recent' ? typeof scope.endDate !== 'string' || scope.endDate.slice(0, 7) !== scope.month || scope.analysis !== undefined : scope.endDate !== undefined)
    || typeof scope.includeIncome !== 'boolean' || (scope.analysis !== undefined && scope.analysis !== 'compare' && scope.analysis !== 'trend' && !annual)) {
    throw new Error('请选择有效的账本范围');
  }
  const selectedScope = { month: scope.month, period: scope.period, includeIncome: scope.includeIncome,
    ...(scope.months ? {months:scope.months} : {}), ...(scope.through ? {through:scope.through} : {}),
    ...(scope.endDate ? { endDate: scope.endDate } : {}), ...(scope.analysis ? { analysis: scope.analysis } : {}) };
  // 同一只读事务固定账目、分类和设置，防止多周期读取期间混合不同版本。
  return db.transaction('r', db.entries, db.categories, db.settings, async () => {
    const asIncome = await getSetting('reimburse.countAsIncome');
    const categories = await db.categories.toArray();
    const periods: PeriodSnapshot[] = [];
    let total: PeriodSnapshot | undefined;
    if (annual) {
      const annualReview = await annualSnapshots(selectedScope, asIncome, categories);
      periods.push(...annualReview.periods);
      total = annualReview.total;
    } else {
      const length = selectedScope.analysis === 'trend' ? 6 : selectedScope.analysis === 'compare' ? 2 : 1;
      for (let index = 1 - length; index <= 0; index++) {
        const month = index === 0 ? selectedScope.month : shiftMonthKey(selectedScope.month, index).padStart(7, '0');
        if (!validReviewMonth(month)) throw new Error('请选择有效的账本范围');
        periods.push(await buildPeriod({ ...selectedScope, month }, asIncome, categories));
      }
    }
    const selected = periods[periods.length - 1].summary;
    const base = total?.summary ?? selected;
    const summary: LifeLedgerSummary = selectedScope.analysis ? { ...base, scope: selectedScope, analysis: {
      kind: selectedScope.analysis, periods: periods.map(period => period.summary),
      ...(!selectedScope.through ? { change: periodChange(periods[0].summary, selected) } : {}),
    } } : selected;
    categoryShareEligibility.set(summary, categoryShareEligibility.get(base) === true);
    const review = { question, summary };
    // 维持与 lifeAiRepo 的 24,000 字符上限一致。仅在分类过长时省去每月分类，不截断金额或整段分类。
    if (annual && JSON.stringify(review).length > 24_000) {
      for (const period of periods) {
        period.summary.categories = [];
        period.categoryItems = [];
      }
    }
    const fingerprint = total?.fingerprint ?? JSON.stringify(periods.map(period => period.fingerprint));
    snapshots.set(review, { serialized: JSON.stringify(review), fingerprint, periods, total });
    return review;
  });
}

/** 所有可见周期；不把外层所选月再重复计数。 */
export function lifeLedgerPeriods(review: LifeLedgerReview): LifeLedgerSummary[] {
  return review.summary.analysis?.periods ?? [review.summary];
}

export function lifeLedgerReviewCount(review: LifeLedgerReview): number {
  return lifeLedgerPeriods(review).reduce((count, period) => count + period.totals.expenseCount + period.totals.refundCount + (period.income?.count ?? 0), 0);
}

/** 分类占比只作本机展示。未知来源或含负分类（包括合并前）不输出占比。 */
export function lifeLedgerCategoryShares(summary: LifeLedgerSummary): Array<number | null> {
  const eligible = categoryShareEligibility.get(summary) === true && summary.totals.expenseFen > 0
    && summary.categories.every(row => row.expenseFen >= 0);
  return summary.categories.map(row => eligible ? roundedPercent(row.expenseFen, summary.totals.expenseFen) : null);
}

export function getLifeLedgerFollowUps(review: LifeLedgerReview): Array<{ label: string; question: string; scope: LifeLedgerScope }> {
  const { month, period, includeIncome, analysis } = review.summary.scope;
  const subject = includeIncome ? '收支' : '支出';
  const monthlyPeriod = period === 'recent' ? 'calendar' : period;
  const selected = `${month} ${monthlyPeriod === 'calendar' ? '自然月' : '财务月'}`;
  return ([undefined, 'compare', 'trend'] as const).filter(mode => period === 'recent' || mode !== analysis).map(mode => ({
    label: mode === 'compare' ? '对比上月' : mode === 'trend' ? '近6个月趋势' : period === 'recent' ? '查看本月' : '查看单月',
    question: mode === 'compare' ? `对比我的 ${selected}${subject}与上一个月。`
      : mode === 'trend' ? `分析我的截至 ${selected}的近6个月${subject}趋势。` : `分析我的 ${selected}${subject}。`,
    scope: { month, period: monthlyPeriod, includeIncome, ...(mode ? { analysis: mode } : {}) },
  }));
}

async function freshSnapshot(review: LifeLedgerReview): Promise<ReviewSnapshot> {
  const snapshot = snapshots.get(review);
  if (!snapshot || JSON.stringify(review) !== snapshot.serialized) throw new Error(STALE_REVIEW);
  const fresh = await getLifeLedgerReview(review.question, review.summary.scope);
  const next = snapshots.get(fresh)!;
  if (next.serialized !== snapshot.serialized || next.fingerprint !== snapshot.fingerprint) throw new Error(STALE_REVIEW);
  return next;
}

/** 请求返回后或本机下钻前复核；反序列化对象不能恢复原有审阅资格。 */
export async function assertLifeLedgerReviewFresh(review: LifeLedgerReview): Promise<void> {
  await freshSnapshot(review);
}

/** 仅返回本机明细；只允许审阅范围内的月份或年度合计（total）、收支类型和对应的分类行。 */
export async function getLifeLedgerEvidence(review: LifeLedgerReview, selection: {
  month: string; type: 'expense' | 'income'; categoryIndex?: number;
}): Promise<{ items: LedgerItem[]; summary: LifeLedgerSummary; label: string }> {
  const snapshot = await freshSnapshot(review);
  const period = selection.month === 'total' ? snapshot.total : snapshot.periods.find(item => item.summary.scope.month === selection.month);
  const index = selection.categoryIndex;
  if (!period || (selection.type !== 'expense' && selection.type !== 'income')
    || (selection.type === 'income' && (!period.summary.scope.includeIncome || index !== undefined))
    || (index !== undefined && (!Number.isSafeInteger(index) || index < 0 || index >= period.categoryItems.length))) {
    throw new Error('请选择本次已确认范围内的账单');
  }
  const category = index === undefined ? undefined : period.summary.categories[index];
  const included = index === undefined ? undefined : new Set(period.categoryItems[index]);
  const items = period.items.filter(item => item.type === selection.type && (!included || included.has(item)));
  return { items, summary: period.summary,
    label: `${lifeLedgerScopeLabel(period.summary.scope)} ${category?.name ?? (selection.type === 'income' ? '收入' : '支出')}（${period.summary.range.label}）` };
}

/** 用户看到的全部金融数值与真正发送的摘要来自同一对象。 */
function periodReviewLines(s: LifeLedgerSummary): string[] {
  return [
    `范围：${lifeLedgerScopeLabel(s.scope)}（${s.range.label}）`,
    '数据：该范围内当前已记账的数据；货币为人民币。',
    `支出 ${s.totals.expenseCount} 笔，原始支出 ¥${formatFen(s.totals.grossExpenseFen)}`,
    `退款 ${s.totals.refundCount} 笔，冲抵 ¥${formatFen(s.totals.refundFen)}`,
    s.reimbursementMode === 'offset' ? `到账报销按原支出周期冲抵 ¥${formatFen(s.totals.reimbursementOffsetFen)}` : '到账报销按到账时间计收入，不冲抵支出',
    `净支出 ¥${formatFen(s.totals.expenseFen)}`,
    ...s.categories.map(row => `${row.name}：净支出 ¥${formatFen(row.expenseFen)}（含退款共 ${row.count} 笔）`),
    ...(s.income ? [`收入 ${s.income.count} 笔，合计 ¥${formatFen(s.income.incomeFen)}（其中报销到账 ¥${formatFen(s.income.reimbursementIncomeFen)}）`] : []),
  ];
}

/** 审阅文案与出站汇总使用同一组已核算数值；多月不会隐含扩展。 */
export function lifeLedgerReviewText(review: LifeLedgerReview): string {
  const analysis = review.summary.analysis;
  const periods = lifeLedgerPeriods(review);
  const annual = isAggregateLedgerMode(analysis?.kind);
  const titles = { window:'近 ' + review.summary.scope.months + ' 个月汇总', compare: '与上月对比', trend: '近6个月趋势', year: '自然年汇总', rollingYear: '近12个月汇总' };
  const reasonText = { 'empty-baseline': '基期没有支出账单', 'zero-baseline': '基期净支出为零',
    'negative-baseline': '基期净支出为负', 'negative-current': '所选月净支出为负', 'unsafe-percentage': '变化比例超出安全精度', comparable: '' };
  return [
    `问题：${review.question}`,
    ...(analysis ? [`分析：${titles[analysis.kind]}；以下为全部发送周期`] : []),
    ...(annual ? [...periodReviewLines(review.summary), '逐月汇总'] : []),
    ...periods.flatMap(periodReviewLines),
    ...(review.summary.scope.through ? ['截止月尚未结束，不与完整月份直接比较。'] : []),
    ...(analysis?.change && periods.length > 1 ? [`${periods.at(-1)!.scope.month} 较 ${periods[0].scope.month} 净支出变化 ¥${formatFen(analysis.change.expenseChangeFen)}`,
      analysis.change.expenseChangePercent === null ? `${reasonText[analysis.change.reason]}，不计算变化百分比`
        : `净支出变化 ${analysis.change.expenseChangePercent}%`] : []),
    '转账和借贷不计收支；回收站账单不参与统计。',
    analysis ? '不含账户余额、账户名、商家、备注、标签、凭证、逐笔明细、上述范围外月份或历史聊天。'
      : '不含账户余额、账户名、商家、备注、标签、凭证、逐笔明细、范围外账单或历史聊天。',
  ].join('\n');
}

/** 仅在用户点击「同意并发送」之后调用。 */
export function approveLifeLedgerReview(review: LifeLedgerReview, destination: Destination, options?: {agent:boolean}): LifeLedgerGrant {
  const grant: LifeLedgerGrant = Object.freeze({ kind: 'life-ledger-once' });
  const approved = structuredClone(review);
  const snapshot = snapshots.get(review);
  if (snapshot) {
    snapshots.set(approved, snapshot);
    const originalPeriods = lifeLedgerPeriods(review);
    lifeLedgerPeriods(approved).forEach((period, index) => categoryShareEligibility.set(period, categoryShareEligibility.get(originalPeriods[index]) === true));
    categoryShareEligibility.set(approved.summary, categoryShareEligibility.get(review.summary) === true);
  }
  if (options?.agent && snapshot) toolReviews.set(approved,{ ...destination });
  grants.set(grant, { review: approved, destination: { ...destination } });
  return grant;
}

/** 包括在启用/来源/取消校验阶段失败的尝试，也不得保留旧授权。 */
export function revokeLifeLedgerGrant(grant: LifeLedgerGrant): void { grants.delete(grant); }

/** 出站前再次核对，失效/已消费的授权绝不自动重试或回退为普通聊天。 */
export async function consumeLifeLedgerGrant(grant: LifeLedgerGrant, question: string, destination?: Destination): Promise<LifeLedgerReview> {
  const approved = grants.get(grant);
  grants.delete(grant);
  if (!approved || approved.review.question !== question || !destination
    || approved.destination.baseUrl !== destination.baseUrl || approved.destination.model !== destination.model) {
    throw new Error('账本分析需重新确认本次问题、摘要和 AI 服务');
  }
  await assertLifeLedgerReviewFresh(approved.review);
  return approved.review;
}
