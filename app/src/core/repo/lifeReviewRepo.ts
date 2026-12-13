import { liveQuery } from 'dexie';
import { db } from '../db';
import type { LifeNote } from '../types';
import { getHiddenKeepsakeKeys, keepsakeKey } from './keepsakeRepo';
import { dayKey } from './entryRepo';

export type ReviewPeriod =
  | { mode: 'month'; year: number; month: number }
  | { mode: 'year'; year: number }
  | { mode: 'today' };

export interface ReviewMoment {
  id: number;
  occurredAt: number;
  title: string;
  text: string;
  mood: string;
  photoCount: number;
}

export interface LifeReviewResult {
  notes: ReviewMoment[];
  picks: ReviewMoment[];
  dayCount: number;
  photoCount: number;
  topic?: { tag: string; days: number };
}

// 所有区间都以本地日历的下一天零点为开区间上界，包含夏令时切换日。
export const REVIEW_START_YEAR = 1970;
function rangesFor(period: ReviewPeriod, clock: Date): [[number, number], [number, number]][] {
  const ranges: [[number, number], [number, number]][] = [];
  const todayYear = clock.getFullYear(), month = clock.getMonth(), day = clock.getDate();
  const tomorrow = new Date(todayYear, month, day + 1).getTime();
  if (!Number.isFinite(tomorrow)) throw new Error('日期无效');
  if (period.mode === 'today') {
    for (let y = REVIEW_START_YEAR; y < todayYear; y++) {
      const start = new Date(y, month, day);
      if (start.getMonth() !== month || start.getDate() !== day) continue;
      ranges.push([[0, start.getTime()], [0, new Date(y, month, day + 1).getTime()]]);
    }
  } else {
    const y = period.year, m = period.mode === 'month' ? period.month - 1 : 0;
    if (!Number.isInteger(y) || y < REVIEW_START_YEAR || y > todayYear
      || !Number.isInteger(m) || m < 0 || m > 11) throw new Error('回顾时间无效');
    const start = new Date(y, m, 1).getTime();
    const end = new Date(y, period.mode === 'month' ? m + 1 : 12, 1).getTime();
    if (start < tomorrow) ranges.push([[0, start], [0, Math.min(end, tomorrow)]]);
  }
  return ranges;
}

function excerpt(value: string | undefined, length: number): string {
  if (typeof value !== 'string') return '';
  const text = value.trim().replace(/\s+/g, ' ');
  if (text.length <= length) return text;
  const chars = Array.from(text.slice(0, 2 * length + 1));
  return chars.length > length ? chars.slice(0, length).join('') + '…' : text;
}

// 只投影正式记录中用户可见的标题、正文等字段，排除原始会话、账目与草稿。
function project(note: LifeNote): ReviewMoment | undefined {
  if (!Number.isSafeInteger(note.id) || note.id < 1 || !Number.isFinite(note.occurredAt)) return;
  if (note.deletedAt !== 0 || note.aiExcluded || !['diary', 'photo'].includes(note.kind)) return;
  const title = excerpt(note.title, 48), text = excerpt(note.body, 100);
  const photoCount = Array.isArray(note.photoRefs) ? note.photoRefs.filter(id => Number.isSafeInteger(id) && id > 0).length : 0;
  if (!title && !text && !photoCount) return;
  return { id: note.id, occurredAt: note.occurredAt, title, text, mood: excerpt(note.mood, 12), photoCount };
}

function score(moment: ReviewMoment): number {
  return Number(!!moment.title) + Number(!!moment.text) + Number(!!moment.photoCount);
}

/** 月内每七天或年内每月取一条信息较完整的片段，分数相同时保留较早的一条。 */
export async function getLifeReview(period: ReviewPeriod, now = Date.now()): Promise<LifeReviewResult> {
  const ranges = rangesFor(period, new Date(now));
  const notes: ReviewMoment[] = [], selections = new Map<number, ReviewMoment>();
  const days = new Set<string>(), topics = new Map<string, Set<string>>();
  let photoCount = 0;
  if (ranges.length) {
    const hidden = await getHiddenKeepsakeKeys();
    await db.lifeNotes.where('[deletedAt+occurredAt]')
      .inAnyRange(ranges, { includeLowers: true, includeUppers: false })
      .each(note => {
        if (hidden.has(keepsakeKey('diary', note.id, note.createdAt))) return;
        const item = project(note);
        if (!item) return;
        notes.push(item);
        const key = dayKey(item.occurredAt);
        days.add(key);
        photoCount += item.photoCount;
        for (const raw of Array.isArray(note.tags) ? note.tags : []) {
          if (typeof raw !== 'string') continue;
          const tag = raw.trim();
          if (!tag || tag === '聊天随记') continue;
          if (!topics.has(tag)) topics.set(tag, new Set());
          topics.get(tag)!.add(key);
        }
        if (period.mode === 'today') return;
        const date = new Date(item.occurredAt);
        const slot = period.mode === 'year' ? date.getMonth() : Math.floor((date.getDate() - 1) / 7);
        const prev = selections.get(slot);
        if (!prev || score(item) > score(prev)) selections.set(slot, item);
      });
  }
  let topic: LifeReviewResult['topic'];
  for (const [tag, seen] of topics) {
    if (seen.size > (topic?.days ?? 1)) topic = { tag: excerpt(tag, 24), days: seen.size };
  }
  if (period.mode === 'today') notes.reverse();
  const picks = period.mode === 'today' ? notes : [...selections.values()];
  return { notes, picks, dayCount: days.size, photoCount, topic };
}

/** 其他标签页删除、排除记录时，已打开的回顾也应移除对应片段。 */
export function observeLifeReview(period: ReviewPeriod) {
  return liveQuery(() => getLifeReview(period));
}
