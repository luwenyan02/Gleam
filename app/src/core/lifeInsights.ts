import type { Keepsake, KeepsakeCollection } from './keepsake';
import { formatFenCny } from './money';
import type { WishBill } from './repo/wishRepo';

export const insightLabels = {
  activity:'常常出现的活动',
  wish:'待补记的心愿体验',
  expense:'关联支出的变化',
};
export type InsightKind = keyof typeof insightLabels;
export const insightKinds = Object.keys(insightLabels) as InsightKind[];
export interface InsightPrefs {
  week: string;
  current: string;
  seen: string[];
  muted: string[];
  disabled: InsightKind[];
}
export function defaultInsights(): InsightPrefs {
  return { week:'', current:'', seen:[], muted:[], disabled:[] };
}

export function validInsights(value: unknown): value is InsightPrefs {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 5) return false;
  const p = value as InsightPrefs;
  const digest = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  const keys = (xs: unknown[]) => Array.isArray(xs) && xs.every(digest) && new Set(xs).size === xs.length;
  if (typeof p.week !== 'string') return false;
  if (p.week) {
    if (!/^\d{4}-\d\d-\d\d$/.test(p.week)) return false;
    const monday = new Date(p.week+'T00:00:00Z');
    if (monday.getUTCDay() !== 1 || monday.toISOString().slice(0,10) !== p.week) return false;
  }
  return Array.isArray(p.disabled) && p.disabled.every(k=>insightKinds.includes(k))
    && new Set(p.disabled).size === p.disabled.length && keys(p.muted) && keys(p.seen)
    && (p.current === '' || (digest(p.current) && p.seen.includes(p.current) && !!p.week));
}

export interface InsightSource {
  date: string;
  label: string;
  item?: Keepsake;
  noteId?: number;
  bill?: WishBill;
}
interface Suggestion {
  kind: InsightKind;
  title: string;
  reason: string;
  subject: string;
  sources: InsightSource[];
  question?: string;
}
export interface LifeInsight extends Omit<Suggestion,'subject'> {
  id: string;
  topic: string;
}
export interface HabitDay {
  key: string;
  name: string;
  date: string;
  noteId: number;
}

function activities(items: Keepsake[], habits: HabitDay[]): Suggestion[] {
  const groups = new Map<string,{ name:string; verb:string; sources: InsightSource[] }>();
  function add(key: string, name: string, verb: string, source: InsightSource) {
    if (!groups.has(key)) groups.set(key,{ name, verb, sources:[] });
    groups.get(key)!.sources.push(source);
  }
  for (const item of items) {
    if (!item.date) continue;
    const source = { date:item.date, label:item.title, item };
    if (item.source === 'wish') add('wish:'+item.id,item.title,'记下体验',source);
    else for (const tag of item.tags) add('tag:'+tag,tag,'写到',source);
  }
  for (const {key,name,date,noteId} of habits) {
    add('habit:'+key, name, '打卡', { date, noteId, label:name+' · 打卡' });
  }
  const list: Suggestion[] = [];
  for (const {name,verb,sources} of groups.values()) {
    const days = new Set(sources.map(s=>s.date)).size;
    if (days < 3) continue;
    const last = sources[0].date, first = sources[sources.length-1].date;
    // 对本地日期串做日历差，避免夏令时把连续两天算成 23 或 25 小时。
    const continuous = Date.parse(last)-Date.parse(first) === (days-1)*86_400_000;
    const period = (continuous ? '连续 ' : '有 ')+days+' 天';
    list.push({
      kind:'activity', subject:'activity:'+name.normalize('NFKC').trim().toLowerCase(), sources,
      title:verb === '写到' ? period+'，你都写到了「'+name+'」'
        : verb === '打卡' ? '「'+name+'」'+period+'打卡记录' : '「'+name+'」'+period+'留下体验记录',
      reason:first+' 至 '+last+'。'+ (verb === '写到'
        ? '只统计带这个标签的日记和照片，同日合并。提及不代表参与。'
        : '只统计有'+(verb === '打卡' ? '打卡' : '实际体验日期')+'的记录，同日合并。'),
      question:'从 '+first+' 到 '+last+'，'+(verb === '打卡' ? '我的「'+name+'」打卡有什么规律？'
        : verb === '写到' ? '我在日记中写过哪些和「'+name+'」有关的事？' : '心愿「'+name+'」的几次体验有哪些不同？'),
    });
  }
  return list.sort((a,b)=>b.sources[0].date.localeCompare(a.sources[0].date));
}

// 只比较相邻的两个完整自然月。按原支出所属月，用账本已经冲销的净额；不把付款当作参与。
function expenses(collection: KeepsakeCollection, months: [string,string]): Suggestion[] {
  if (collection.hideAmounts) return [];
  const seen = new Set<number>(), sources: InsightSource[] = [];
  const sums = [0,0], counts = [0,0];
  for (const item of collection.items) for (const ref of item.bills) {
    const b = collection.bills.get(ref.id);
    if (!b || b.createdAt !== ref.createdAt || b.type !== 'expense' || b.refundOfEntryId || seen.has(b.id)) continue;
    const index = months.indexOf(b.date.slice(0,7));
    if (index < 0) continue;
    seen.add(b.id);
    sums[index] += b.fen;
    if (!Number.isSafeInteger(sums[index])) return [];
    counts[index]++;
    sources.push({ item, date:b.date, label:item.title+' · '+formatFenCny(b.fen), bill:b });
  }
  const diff = sums[1]-sums[0];
  if (!counts.every(Boolean) || !diff || !Number.isSafeInteger(diff)) return [];
  const delta = (diff > 0 ? '多' : '少') + '了 ' + formatFenCny(Math.abs(diff));
  const explain = months.map((month,i)=>month+' 的 '+counts[i]+' 笔净支出为 '+formatFenCny(sums[i])).join('，');
  return [{kind:'expense', subject:'expense:linked', title:'上个月，回忆关联的净支出'+delta,
    reason: explain+'。按账单日期，只算近 90 天可见片段明确关联的原支出，同一笔只计一次。',
    sources:sources.sort((a,b)=>b.date.localeCompare(a.date)),
  }];
}

export function suggestions(data: KeepsakeCollection, habits: HabitDay[], months: [string,string], disabled: InsightKind[]): Suggestion[] {
  const list: Suggestion[] = [];
  if (!disabled.includes('activity')) list.push(...activities(data.items, habits));
  if (!disabled.includes('wish')) for (const item of data.items) {
    if (item.source !== 'wish' || (item.date && item.text)) continue;
    const missing = !item.date && !item.text ? '日期和感受' : item.date ? '感受' : '日期';
    list.push({kind:'wish', subject:'fill:'+item.id,
      title:'还记得「'+item.title+'」那天吗？',
      reason:'这次心愿已完成，体验记录还没有填'+missing+'。想起来时，可以回到原心愿补上一笔。',
      sources:[{item,date:item.date,label:item.title}],
    });
  }
  if (!disabled.includes('expense')) list.push(...expenses(data, months));
  return list;
}

// 去重标识只取依据和显示的事实，不保存正文、标题、金额或打卡日期列表。
async function digest(parts: unknown[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('');
}
export async function identifySuggestion({subject,...card}: Suggestion): Promise<LifeInsight> {
  const topic = await digest([subject]);
  const basis = card.sources.map(s=>[s.item?.key ?? s.noteId,s.date,s.label,s.bill?.id,s.bill?.createdAt,s.bill?.fen]);
  const id = await digest([topic,card.title,card.reason,basis]);
  return {...card,id,topic};
}
