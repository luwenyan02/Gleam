import { liveQuery } from 'dexie';
import { db, now } from '../db';
import { ENTRY_TYPES, type Entry, type EntryType } from '../types';
import { typeName } from '../entryAmount';
import { summarizeLedgerEntries } from '../ledgerQuery';
import { dayKey } from './entryRepo';
import { getSetting } from './settingsRepo';

export const WISH_KEY = 'life.wishes';
export const wishCategories = ['想吃', '想读', '电影', '追剧', '想去', '想买', '其他'] as const;
export type WishCategory = typeof wishCategories[number];
export interface WishDraft { title: string; category: WishCategory; who: string; note: string }
export interface BillRef { id: number; createdAt: number }
export interface Visit {
  id: string;
  markedAt: number;
  date: string;
  text: string;
  free: boolean;
  bills: BillRef[];
}
export interface Wish extends WishDraft {
  id: string;
  createdAt: number;
  updatedAt: number;
  planned: boolean;
  archived: boolean;
  bills: BillRef[];
  visits: Visit[];
}
export interface WishBill extends BillRef {
  occurredAt: number; updatedAt: number;
  label: string; detail: string; date: string;
  type: EntryType; kind: string; amount: number; fen: number;
  refundOfEntryId?: number;
}
export interface WishTarget { wishId: string; visitId?: string; title: string }
export type WishChoice = WishTarget | {create: true; title: string};
export interface WishChange {
  /** 编辑及详情需匹配原账单身份。新建时由记账事务取得实际 ID 与创建时间。 */
  createdAt?: number;
  from: WishTarget | null;
  to: WishChoice | null;
}
const invalid = '心愿清单数据无效，请检查内容和日期';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validTime = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 8640000000000000;
const clean = (s: string, max: number) => typeof s === 'string' && s === s.trim() && s.length <= max
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/u.test(s);
const normalized = (s: string) => s.normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase();
const refKey = (r: BillRef) => r.id + ':' + r.createdAt;
const allRefs = (w: Wish) => [...w.bills, ...w.visits.flatMap(v => v.bills)];
function validDate(s: string) {
  if (s === '') return true;
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(s)) return false;
  const [y,m,d] = s.split('-').map(Number);
  return dayKey(new Date(y, m - 1, d).getTime()) === s;
}

/** 与记忆一样独立存放在设置表中，不进入通用设置对象。一次事务校验跨心愿的关联唯一性。 */
export function validateWishes(value: unknown): asserts value is Wish[] {
  if (!Array.isArray(value)) throw new Error(invalid);
  const ids = new Set<string>(), links = new Set<string>();
  function checkId(id: string) {
    if (typeof id !== 'string' || !uuid.test(id) || ids.has(id)) throw new Error(invalid);
    ids.add(id);
  }
  for (const w of value as Wish[]) {
    if (!w || Object.keys(w).length !== 11 || !clean(w.title, 160) || !/[^\s\u200b-\u200f]/u.test(w.title)
        || !clean(w.who, 64) || !clean(w.note, 1000) || !wishCategories.includes(w.category)
        || !validTime(w.createdAt) || !validTime(w.updatedAt) || w.updatedAt < w.createdAt
        || typeof w.planned !== 'boolean' || typeof w.archived !== 'boolean' || !Array.isArray(w.bills)
        || !Array.isArray(w.visits) || (!w.planned && (!w.visits.length || w.bills.length))) throw new Error(invalid);
    checkId(w.id);
    for (const v of w.visits) {
      if (!v || Object.keys(v).length !== 6 || !validTime(v.markedAt) || !validDate(v.date)
          || !clean(v.text, 1000) || typeof v.free !== 'boolean' || !Array.isArray(v.bills)
          || (v.free && v.bills.length)) throw new Error(invalid);
      checkId(v.id);
    }
    for (const ref of allRefs(w)) {
      if (!ref || Object.keys(ref).length !== 2 || !Number.isSafeInteger(ref.id) || ref.id < 1
          || !validTime(ref.createdAt)) throw new Error(invalid);
      if (links.has(refKey(ref))) throw new Error('同一笔账单只能关联一次');
      links.add(refKey(ref));
    }
  }
}

export async function listWishes(): Promise<Wish[]> {
  const row = await db.settings.get(WISH_KEY);
  if (!row) return [];
  validateWishes(row.value);
  return row.value;
}

function eligible(row?: Entry): row is Entry {
  return !!row && row.deletedAt === 0 && ENTRY_TYPES.includes(row.type) && Number.isSafeInteger(row.amount)
    && validTime(row.createdAt);
}

/** 账单仅存引用。改价、原单退款、报销、删除与还原均以当前账本为准。 */
async function describe(rows: Entry[], allRows?: Entry[]): Promise<Map<number, WishBill>> {
  const result = new Map<number, WishBill>();
  if (!rows.length) return result;
  const [categories, merchants, accounts, refunds, income] = await Promise.all([
    db.categories.toArray(), db.merchants.toArray(), db.accounts.toArray(),
    allRows ?? db.entries.where('refundOfEntryId').anyOf(rows.filter(e => e.type === 'expense' && !e.refundFlag).map(e => e.id)).toArray(),
    getSetting('reimburse.countAsIncome'),
  ]);
  const cats = new Map(categories.map(c => [c.id, c.name]));
  const names = new Map(merchants.map(m => [m.id, m.name]));
  const accountNames = new Map(accounts.map(a => [a.id,a.name]));
  const offsets = new Map<number, Entry[]>();
  for (const e of refunds) {
    if (!e.deletedAt && e.refundFlag && e.refundOfEntryId) {
      const list = offsets.get(e.refundOfEntryId) ?? [];
      list.push(e); offsets.set(e.refundOfEntryId, list);
    }
  }
  for (const e of rows) {
    const kind = typeName(e);
    const bilateral = e.type === 'transfer' || e.type === 'loan';
    const account = bilateral
      ? [accountNames.get(e.fromAccountId ?? -1),accountNames.get(e.toAccountId ?? -1)].filter(Boolean).join(' → ')
      : accountNames.get(e.accountId ?? -1);
    const parts = [e.note?.trim(), names.get(e.merchantId ?? -1), cats.get(e.categoryId ?? -1), account].filter(Boolean);
    const fen = e.type === 'expense'
      ? summarizeLedgerEntries([e, ...offsets.get(e.id) ?? []], { reimburseMode: income ? 'income' : 'offset' }).expense
      : e.amount;
    if (!Number.isSafeInteger(fen)) throw new Error('账单金额超出计算范围');
    result.set(e.id, { id:e.id, createdAt:e.createdAt, occurredAt:e.occurredAt, updatedAt:e.updatedAt, date:dayKey(e.occurredAt), label:parts[0] || kind,
      detail:parts.slice(1).join(' · '), type:e.type, kind, amount:e.amount, fen, refundOfEntryId:e.refundOfEntryId });
  }
  return result;
}

export async function getWishBills(refs: BillRef[]): Promise<Map<number, WishBill>> {
  const rows = await db.entries.bulkGet(refs.map(r => r.id));
  return describe(rows.filter((e, i): e is Entry => eligible(e) && e.createdAt === refs[i].createdAt));
}

export function wishTotals(refs: BillRef[], bills: Map<number, WishBill>) {
  const rows = refs.map(ref => {
    const b = bills.get(ref.id);
    return b?.createdAt === ref.createdAt ? b : undefined;
  }).filter((b): b is WishBill => !!b);
  const ids = new Set(rows.map(b => b.id));
  let expense: number | null = null, income: number | null = null, transfers = 0, loans = 0;
  function add(sum: number | null, fen: number) {
    const next = (sum ?? 0) + fen;
    if (!Number.isSafeInteger(next)) throw new Error('合计金额超出计算范围');
    return next;
  }
  for (const b of rows) {
    if (b.type === 'income') income = add(income,b.fen);
    else if (b.type === 'transfer') transfers++;
    else if (b.type === 'loan') loans++;
    // 原支出净额已经扣除其有效退款，显式关联同一张退款单时保留明细但不重复冲减。
    else if (!b.refundOfEntryId || !ids.has(b.refundOfEntryId)) expense = add(expense,b.fen);
  }
  return {expense,income,transfers,loans};
}

export function wishTotal(refs: BillRef[], bills: Map<number, WishBill>): number | null {
  return wishTotals(refs,bills).expense;
}

export function observeWishes() {
  return liveQuery(async () => {
    const items = await listWishes();
    const bills = await getWishBills(items.flatMap(allRefs));
    return { items, bills };
  });
}

/** 仅在用户主动打开选择器时读取可选账单，已关联别处的原账不重复提供。 */
export async function pickableBills(current: BillRef[]): Promise<WishBill[]> {
  return db.transaction('r', db.settings, db.categories, db.merchants, db.accounts, db.entries, async () => {
    const taken = new Set((await listWishes()).flatMap(allRefs).map(refKey));
    for (const ref of current) taken.delete(refKey(ref));
    // 复用已读的退款记录，不为每笔原账再发起一次索引查询。
    const entries = await db.entries.where('deletedAt').equals(0).sortBy('occurredAt');
    const rows = entries.filter(e => eligible(e) && !taken.has(refKey(e))).reverse();
    return [...(await describe(rows,entries)).values()];
  });
}

async function write(before?: Wish, next?: Wish): Promise<void> {
  await db.transaction('rw', db.settings, db.entries, async () => {
    const items = await listWishes();
    const previous = items.find(w => w.id === before?.id);
    if (before && JSON.stringify(before) !== JSON.stringify(previous)) throw new Error('心愿已变化，请重新打开');
    const rest = items.filter(w => w !== previous);
    if (next) {
      if (!clean(next.title,160) || !/[^\s\u200b-\u200f]/u.test(next.title)) throw new Error('请写下 1 到 160 字的心愿');
      if ((!before || next.title !== before.title || next.category !== before.category)
        && rest.some(w => w.category === next.category && normalized(w.title) === normalized(next.title))) {
        throw new Error('同类心愿已记过，可搜索标题查看');
      }
      rest.unshift(next);
      validateWishes(rest);
      if (next.visits.some((v,i) => v.date > dayKey(now()) && before?.visits[i]?.date !== v.date)) throw new Error('实际日期不能晚于今天');
      const existing = new Set(before ? allRefs(before).map(refKey) : []);
      const added = allRefs(next).filter(ref => !existing.has(refKey(ref)));
      const rows = await db.entries.bulkGet(added.map(r => r.id));
      if (rows.some((e,i) => !eligible(e) || added[i].createdAt !== e.createdAt)) throw new Error('账单已变化，请重新选择');
    }
    if (rest.length) await db.settings.put({ key: WISH_KEY, value: rest, updatedAt: now() });
    else await db.settings.delete(WISH_KEY);
  });
}

export async function createWish(input: WishDraft): Promise<Wish> {
  const time = now();
  const item: Wish = { ...input, title:input.title.trim(), who:input.who.trim(), note:input.note.trim(),
    id:crypto.randomUUID(), createdAt:time, updatedAt:time, planned:true, archived:false, bills:[], visits:[] };
  await write(undefined,item);
  return item;
}

export async function updateWish(item: Wish, patch: Partial<Pick<Wish,'planned'|'archived'|'bills'|'visits'> & WishDraft>): Promise<Wish> {
  const next = { ...item, ...patch, updatedAt: Math.max(now(), item.updatedAt + 1) };
  await write(item,next);
  return next;
}

export async function finishWish(item: Wish): Promise<Wish> {
  if (!item.planned || item.archived) throw new Error('这条心愿不在想做的清单里');
  const visit: Visit = { id:crypto.randomUUID(), markedAt:now(), date:'', text:'', free:false, bills:item.bills };
  return updateWish(item,{ planned:false, bills:[], visits:[visit, ...item.visits] });
}

export async function undoFinish(item: Wish): Promise<Wish> {
  const [last,...visits] = item.visits;
  if (item.planned || !last || last.free || last.date || last.text) throw new Error('这次已有补充记录，请保留体验并选择再来一次');
  return updateWish(item,{ planned:true, bills:last.bills, visits });
}

export const deleteWish = (item: Wish) => write(item);

export function findWishTarget(items: Wish[], entry: BillRef): WishTarget | null {
  const matches = (ref: BillRef) => ref.id === entry.id && ref.createdAt === entry.createdAt;
  for (const w of items) {
    const target = {wishId:w.id,title:w.title};
    if (w.bills.some(matches)) return target;
    const visit = w.visits.find(v => v.bills.some(matches));
    if (visit) return {...target,visitId:visit.id};
  }
  return null;
}

export function observeWishForEntry(entry: Entry) {
  return liveQuery(async () => findWishTarget(await listWishes(), entry));
}

export function sameWishTarget(a: WishTarget | null, b: WishTarget | null) {
  return a?.wishId === b?.wishId && a?.visitId === b?.visitId;
}

/** 账单端只调整引用。事务内重读授权的目标，避免撤销、重复体验或跨页编辑误绑。 */
export async function changeEntryWish(entryId: number, change: WishChange): Promise<void> {
  await db.transaction('rw', db.settings, db.entries, async () => {
    const entry = await db.entries.get(entryId);
    if (!eligible(entry) || (change.createdAt != null && entry.createdAt !== change.createdAt)) {
      throw new Error('账单已变化，请重新打开');
    }
    const items = await listWishes();
    const current = findWishTarget(items,entry);
    if (!sameWishTarget(current,change.from)) throw new Error('心愿关联已变化，请重新打开账单');
    const {to} = change;
    if ((!to || !('create' in to)) && sameWishTarget(current,to)) return;
    const ref = {id:entry.id, createdAt:entry.createdAt};
    const without = (refs: BillRef[]) => refs.filter(r => refKey(r) !== refKey(ref));
    let removed: Wish | undefined;
    if (current) {
      const old = items.find(w => w.id === current.wishId)!;
      removed = await updateWish(old, current.visitId
        ? {visits:old.visits.map(v => v.id === current.visitId ? {...v,bills:without(v.bills)} : v)}
        : {bills:without(old.bills)});
    }
    if (!to) return;
    const fresh = 'create' in to;
    const w = fresh ? await createWish({title:to.title,category:suggestWishCategory(to.title),who:'',note:''})
      : removed?.id === to.wishId ? removed : items.find(it => it.id === to.wishId);
    const visitId = fresh ? undefined : to.visitId;
    if (!w || w.archived || (visitId ? !w.visits.some(v => v.id === visitId && !v.free) : !w.planned)) {
      throw new Error('心愿或体验已变化，请重新选择');
    }
    await updateWish(w, visitId
      ? {visits:w.visits.map(v => v.id === visitId ? {...v,bills:[...v.bills,ref]} : v)}
      : {bills:[...w.bills,ref]});
  });
}

export function suggestWishCategory(s: string): WishCategory {
  return /想吃|餐厅|饭店|面馆|火锅|咖啡/.test(s) ? '想吃' :
    /电影|影片/.test(s) ? '电影' : /追剧|电视剧|剧集/.test(s) ? '追剧' :
    /想读|读完|本书|看书/.test(s) ? '想读' : /想去|旅行|公园/.test(s) ? '想去' : /想买|入手/.test(s) ? '想买' : '其他';
}
