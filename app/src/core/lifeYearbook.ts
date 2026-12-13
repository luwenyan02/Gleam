import type { Keepsake, KeepsakeCollection } from './keepsake';
import { wishTotals, type WishBill } from './repo/wishRepo';

interface Visits { title: string; firstDate: string; lastDate: string; times: number }

/** 只用已允许回顾的片段。日期采用本地日历，不以勾选、建档或付款日补缺。 */
export function buildLifeYearbook(year: number, data: KeepsakeCollection) {
  const first: Keepsake[] = [], again: Keepsake[] = [], diary: Keepsake[] = [], unknown: Keepsake[] = [];
  const monthlyDays = Array<number>(12).fill(0);
  const dates = new Set<string>(), seen = new Set<Keepsake['id']>(), wishes = new Map<Keepsake['id'], Visits>();
  const topics = new Map<string, Set<string>>(), linked = new Map<number, WishBill>();
  let recurring: Visits | undefined;
  let freeCount = 0, photoCount = 0;

  // 先看往年有日期的体验。每项心愿只把最初一条放在首次章节，其余每次都可直接回查。
  const dated: Keepsake[] = [];
  for (const item of data.items) {
    if (!item.date) {
      if (item.source === 'wish') unknown.push(item);
      continue;
    }
    const y = Number(item.date.slice(0, 4));
    if (y < year && item.source === 'wish') seen.add(item.id);
    if (y === year) dated.push(item);
  }
  dated.sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
  for (const item of dated) {
    const { date } = item;
    if (!dates.has(date)) {
      monthlyDays[Number(date.slice(5, 7)) - 1]++;
      dates.add(date);
    }
    for (const ref of item.bills) {
      const bill = data.bills.get(ref.id);
      if (bill?.createdAt === ref.createdAt) linked.set(ref.id, bill);
    }
    if (item.source === 'wish') {
      (seen.has(item.id) ? again : first).push(item);
      seen.add(item.id);
      const history = wishes.get(item.id) ?? { title: item.title, firstDate: date, lastDate: date, times: 0 };
      history.times++;
      history.lastDate = date;
      wishes.set(item.id, history);
      if (history.times > (recurring?.times ?? 1)) recurring = history;
      if (item.free) freeCount++;
    } else {
      diary.push(item);
      photoCount += item.photos.length;
      for (const raw of item.tags) {
        const tag = raw.trim();
        if (!tag || tag === '聊天随记') continue;
        if (!topics.has(tag)) topics.set(tag, new Set());
        topics.get(tag)!.add(date);
      }
    }
  }

  let topic: { tag: string; days: number } | undefined;
  for (const [tag, days] of topics) {
    if (days.size > (topic?.days ?? 1)) topic = { tag, days: days.size };
  }
  return {
    year, dayCount: dates.size, monthlyDays, topic, recurring, photoCount, freeCount,
    wishCount: wishes.size, visitCount: first.length + again.length, first, again, diary, unknown,
    billCount: linked.size, totals: wishTotals([...linked.values()], linked),
  };
}

export type LifeYearbook = ReturnType<typeof buildLifeYearbook>;
