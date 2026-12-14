import { liveQuery } from 'dexie';
import { db, now } from '../db';
import type { Keepsake, KeepsakeCollection } from '../keepsake';
import { defaultInsights, validInsights, type InsightPrefs } from '../lifeInsights';
import type { LifeNote } from '../types';
import { dayKey } from './entryRepo';
import { getWishBills, listWishes, type BillRef, type Wish, type Visit, type WishBill } from './wishRepo';

export const KEEPSAKE_KEY = 'life.keepsakes';
interface KeepsakeSettings {
  hidden: string[];
  removed: string[];
  hideAmounts: boolean;
  insights?: InsightPrefs;
}
const invalid = '生活回顾设置损坏，请检查备份';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const positive = (s: string) => /^[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s));

// 创建时间区分导入、恢复后复用的数字 ID；同一心愿的不同体验可独立隐藏。
export function keepsakeKey(source: Keepsake['source'], id: number | string, createdAt: number, visitId?: string): string {
  return source === 'diary' ? 'diary:' + id + ':' + createdAt : 'wish:' + id + ':' + createdAt + ':' + visitId;
}

function validKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length > 100) return false;
  const parts = key.split(':');
  const [source, id, createdAt, visitId] = parts;
  if (!positive(createdAt)) return false;
  return source === 'diary' ? parts.length === 3 && positive(id)
    : source === 'wish' && parts.length === 4 && uuid.test(id) && uuid.test(visitId);
}

export function validateKeepsakeSettings(value: unknown): asserts value is KeepsakeSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(invalid);
  const prefs = value as KeepsakeSettings;
  if (Object.keys(value).some(k=>!['hidden','removed','hideAmounts','insights'].includes(k))
    || ('insights' in prefs && !validInsights(prefs.insights))) throw new Error(invalid);
  if (typeof prefs.hideAmounts !== 'boolean') throw new Error(invalid);
  for (const keys of [prefs.hidden, prefs.removed]) {
    if (!Array.isArray(keys) || !keys.every(validKey) || new Set(keys).size !== keys.length) throw new Error(invalid);
  }
}

async function preferences(): Promise<KeepsakeSettings> {
  const row = await db.settings.get(KEEPSAKE_KEY);
  if (!row) return { hidden: [], removed: [], hideAmounts: false };
  validateKeepsakeSettings(row.value);
  return row.value;
}

export async function getHiddenKeepsakeKeys(): Promise<Set<string>> {
  return new Set((await preferences()).hidden);
}

// 只持久化引用和偏好，不另存日记、感想、账目或推荐人。各标签页在同一事务内增量更新。
async function changePreferences(mutate: (prefs: KeepsakeSettings) => void): Promise<void> {
  await db.transaction('rw', db.settings, async () => {
    const prefs = await preferences();
    mutate(prefs);
    validateKeepsakeSettings(prefs);
    if (!prefs.hidden.length && !prefs.removed.length && !prefs.hideAmounts && !prefs.insights) await db.settings.delete(KEEPSAKE_KEY);
    else await db.settings.put({ key: KEEPSAKE_KEY, value: prefs, updatedAt: now() });
  });
}

export async function insightPreferences(): Promise<InsightPrefs> {
  return (await preferences()).insights ?? defaultInsights();
}

export async function changeInsightPreferences(mutate: (prefs: InsightPrefs) => void) {
  await changePreferences(prefs => mutate(prefs.insights ??= defaultInsights()));
}

export async function setKeepsakeFlag(keys: string[], flag: 'hidden' | 'removed', enabled: boolean): Promise<void> {
  if ((flag !== 'hidden' && flag !== 'removed') || typeof enabled !== 'boolean' || !keys.every(validKey)) throw new Error(invalid);
  await changePreferences(prefs => {
    const next = new Set(prefs[flag]);
    for (const key of keys) {
      if (enabled) next.add(key);
      else next.delete(key);
    }
    prefs[flag] = [...next];
  });
}

export function setKeepsakeAmountsHidden(enabled: boolean): Promise<void> {
  return changePreferences(prefs => { prefs.hideAmounts = enabled; });
}

const clean = (value: unknown) => typeof value === 'string' ? value.trim() : '';

function diaryMoment(n: LifeNote): Keepsake | undefined {
  if (n.deletedAt !== 0 || n.aiExcluded || !['diary', 'photo'].includes(n.kind)) return;
  const { id, createdAt, updatedAt } = n;
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(createdAt) || createdAt < 1) return;
  const photos = [...new Set(Array.isArray(n.photoRefs) ? n.photoRefs.filter(p => Number.isSafeInteger(p) && p > 0) : [])];
  const tags = [...new Set(Array.isArray(n.tags) ? n.tags.map(clean).filter(t => t && t !== '聊天随记') : [])];
  const title = clean(n.title), text = clean(n.body);
  if (!title && !text && !photos.length) return;
  return {
    key: keepsakeKey('diary', id, createdAt), source: 'diary', id, createdAt, updatedAt,
    date: dayKey(n.occurredAt), title: title || (photos.length ? '照片记录' : '日记'),
    text, tags, photos, mood: clean(n.mood), bills: [],
  };
}

function visitMoment(wish: Wish, visit: Visit): Keepsake {
  const { id, createdAt, updatedAt, title, category, who, note } = wish;
  return {
    key: keepsakeKey('wish', id, createdAt, visit.id), source: 'wish', id, createdAt, updatedAt,
    visitId: visit.id, date: visit.date, title, text: visit.text, category, who, note,
    free: visit.free, tags: [], photos: [], bills: visit.bills,
  };
}

/** 日记按明确的 lifeNoteId 关系查找，体验仅取归入当次的账单。共享原账只读一次。 */
async function linkedBills(items: Keepsake[], today: string) {
  const diaries = new Map<number, Keepsake>();
  for (const item of items) if (typeof item.id === 'number') diaries.set(item.id, item);
  if (diaries.size) {
    await db.entries.where('lifeNoteId').anyOf([...diaries.keys()]).each(e => {
      if (e.deletedAt === 0) diaries.get(e.lifeNoteId!)!.bills.push({ id: e.id, createdAt: e.createdAt });
    });
  }
  const refs = new Map<string, BillRef>();
  for (const item of items) for (const ref of item.bills) refs.set(ref.id + ':' + ref.createdAt, ref);
  const bills = await getWishBills([...refs.values()]);
  for (const [id, b] of bills) if (b.date > today) bills.delete(id);
  for (const item of items) item.bills = item.bills.filter(r => bills.get(r.id)?.createdAt === r.createdAt);
  return bills;
}

async function readCollection(clock: number, focus?: string, from = 0, amounts = true): Promise<KeepsakeCollection> {
  const date = new Date(clock);
  const tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
  if (!Number.isFinite(tomorrow)) throw new Error('回顾日期无效');
  const today = dayKey(clock), startDay = dayKey(from);
  return db.transaction('r', [db.settings, db.lifeNotes, db.entries, db.categories, db.merchants, db.accounts], async () => {
    const prefs = await preferences();
    const blocked = new Set(prefs.hidden);
    const items: Keepsake[] = [], hidden: Keepsake[] = [];
    function add(item?: Keepsake) {
      if (!item || (focus && item.key !== focus)) return;
      if (!blocked.has(item.key)) items.push(item);
      else if (!focus && !from) hidden.push({ ...item, bills: [] });
    }
    if (!focus) {
      await db.lifeNotes.where('[deletedAt+occurredAt]').between([0, from], [0, tomorrow], true, false)
        .reverse().each(n => add(diaryMoment(n)));
    } else if (focus.startsWith('diary:')) {
      const note = await db.lifeNotes.get(Number(focus.split(':')[1]));
      if (note && note.occurredAt >= 0 && note.occurredAt < tomorrow) add(diaryMoment(note));
    }
    if (!focus || focus.startsWith('wish:')) {
      const wishId = focus?.split(':')[1];
      for (const wish of await listWishes()) {
        if (wish.archived || (wishId && wishId !== wish.id)) continue;
        for (const visit of wish.visits) {
          // 补勾日期仅用于排除尚未发生的标记，永远不作为归年依据。
          if (from && (visit.date ? visit.date < startDay : visit.markedAt < from)) continue;
          if (visit.date ? visit.date <= today : visit.markedAt < tomorrow) add(visitMoment(wish, visit));
        }
      }
    }
    const newest = (a: Keepsake, b: Keepsake) => b.date.localeCompare(a.date);
    items.sort(newest);
    hidden.sort(newest);
    const visible = new Set(items.map(m => m.key));
    const bills = amounts && !(from && prefs.hideAmounts) ? await linkedBills(items, today) : new Map<number, WishBill>();
    return { items, hidden, bills, removed: prefs.removed.filter(key => visible.has(key)), hideAmounts: prefs.hideAmounts };
  });
}

export function insightCollection(clock: number, from: number, amounts: boolean) {
  return readCollection(clock, undefined, from, amounts);
}

export function getKeepsakes(clock = now()): Promise<KeepsakeCollection> {
  return readCollection(clock);
}

export function observeKeepsakes() {
  return liveQuery(() => getKeepsakes());
}

/** 详情页不返回隐藏管理列表。异常或失效的引用不能退回到整个回忆集合。 */
export function observeKeepsake(key: string) {
  return liveQuery(async (): Promise<KeepsakeCollection> => {
    if (!validKey(key)) return { items: [], hidden: [], removed: [], bills: new Map(), hideAmounts: true };
    return readCollection(now(), key);
  });
}

/** 二次打开时只复核指定原件和它的直接关联，不复用过期快照或已隐藏的内容。 */
export async function getKeepsake(key: string): Promise<Keepsake | undefined> {
  if (!validKey(key)) return;
  return (await readCollection(now(), key)).items[0];
}

export async function isKeepsakeCurrent(item: Keepsake): Promise<boolean> {
  return JSON.stringify(await getKeepsake(item.key)) === JSON.stringify(item);
}
