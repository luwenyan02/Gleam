import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { addLifeNote, restoreLifeNote, softDeleteLifeNote, updateLifeNote } from '../src/core/repo/lifeRepo';
import { getLifeReview } from '../src/core/repo/lifeReviewRepo';

const at = (year: number, month: number, day: number) => new Date(year, month - 1, day).getTime();
const now = at(2026, 12, 12);
const month = { mode: 'month', year: 2026, month: 3 } as const;
const diary = (when: number, body = '河畔散步') => addLifeNote({ kind: 'diary', occurredAt: when, body });

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe('生活回顾', () => {
  it('按本地自然月读取，两端跨月且不受夏令时影响', async () => {
    await diary(at(2026, 3, 1) - 1);
    const first = await diary(at(2026, 3, 1));
    const last = await diary(at(2026, 4, 1) - 1);
    await diary(at(2026, 4, 1));
    const review = await getLifeReview(month, now);
    expect(review.notes.map(row => row.id)).toEqual([first, last]);
    expect(review.dayCount).toBe(2);
  });

  it('年度按自然年选取，各月份独立精选，保留全部原记录入口', async () => {
    await diary(at(2025, 12, 31));
    const first = await diary(at(2026, 1, 1));
    await diary(at(2026, 2, 1));
    const photo = await addLifeNote({ kind: 'photo', occurredAt: at(2026, 2, 2), title: '初雪', photoRefs: [5] });
    const last = await diary(at(2026, 12, 12));
    await diary(at(2026, 12, 13));
    await diary(at(2027, 1, 1));
    const review = await getLifeReview({ mode: 'year', year: 2026 }, now);
    expect(review.notes).toHaveLength(4);
    expect(review.picks.map(row => row.id)).toEqual([first, photo, last]);
    expect(review.photoCount).toBe(1);
  });

  it('不读取草稿、打卡或被排除的内容，只保留正式记录的摘要字段', async () => {
    const occurredAt = at(2026, 3, 12);
    const id = await addLifeNote({
      kind: 'diary', occurredAt, title: '春游', body: '第一次看见候鸟。',
      originalBody: '不展示', conversation: [{ role: 'assistant', content: '不展示' }],
      linkedAmount: 999999, review: { text: '不展示' },
    });
    await addLifeNote({ kind: 'habit', occurredAt, title: '不展示' });
    await addLifeNote({ kind: 'diary', occurredAt, title: '不展示', aiExcluded: true });
    await addLifeNote({ kind: 'diary', occurredAt, originalBody: '不展示' });
    await softDeleteLifeNote(await diary(occurredAt, '不展示'));
    const review = await getLifeReview(month, now);
    expect(review.notes.map(row => row.id)).toEqual([id]);
    expect(JSON.stringify(review)).not.toMatch(/不展示|999999|conversation|originalBody|linkedAmount/);
    await updateLifeNote(id, { aiExcluded: true });
    expect((await getLifeReview(month, now)).notes).toEqual([]);
  });

  it('月内各段都有机会入选，同一天重复标签不重复计天', async () => {
    for (const day of [1, 1, 2, 9, 16, 28, 30]) {
      await addLifeNote({ kind: 'diary', occurredAt: at(2026, 3, day), body: '散步', tags: ['骑车','骑车', ' 跑步 '] });
    }
    const review = await getLifeReview(month, now);
    expect(review.picks.map(row => new Date(row.occurredAt).getDate())).toEqual([1, 9, 16, 28, 30]);
    expect(review.dayCount).toBe(6);
    expect(review.topic).toEqual({ tag: '骑车', days: 6 });
  });

  it('往年今日只列历史同月同日，闰日不落到三月一日', async () => {
    await diary(at(2016, 2, 29) - 1);
    const old = await diary(at(2016, 2, 29));
    await diary(at(2021, 3, 1));
    const newer = await diary(at(2024, 3, 1) - 1);
    await diary(at(2024, 3, 1));
    await diary(at(2028, 2, 29));
    const today = await getLifeReview({ mode: 'today' }, at(2028, 2, 29));
    expect(today.notes.map(row => row.id)).toEqual([newer, old]);
    expect(today.dayCount).toBe(2);
    expect(today.picks).toEqual(today.notes);
  });

  it('不将一条记录反复出现的标签当作多次经历，长正文摘要有上限', async () => {
    await addLifeNote({ kind: 'diary', occurredAt: at(2026, 3, 1), body: '🌅'.repeat(10000), tags: ['公园', '公园'] });
    const review = await getLifeReview(month, now);
    expect(review.topic).toBeUndefined();
    expect(review.notes[0].text.length).toBeLessThan(250);
    expect(review.notes[0].text.endsWith('🌅…')).toBe(true);
  });

  it('导入记录的异常键和可选字段不进入页面，也不影响其他片段', async () => {
    const row = { createdAt: 1, updatedAt: 1, deletedAt: 0, occurredAt: at(2026, 3, 8), kind: 'diary' as const };
    await db.lifeNotes.put({ ...row, id: '错误键' as unknown as number, title: '无效记录' });
    const id = await db.lifeNotes.add({ ...row, title: '有效记录', tags: [null as unknown as string],
      mood: {} as unknown as string, photoRefs: 'not-an-array' as unknown as number[] });
    const review = await getLifeReview(month, now);
    expect(review.notes).toEqual([{ id, occurredAt: row.occurredAt, title: '有效记录', text: '', mood: '', photoCount: 0 }]);
  });

  it('保留自动日记，过滤系统标签「聊天随记」后仍可发现真实主题', async () => {
    for (const day of [1, 2, 3]) {
      await addLifeNote({ kind: 'diary', occurredAt: at(2026, 3, day), body: '花开了。',
        tags: [day === 1 ? ' 聊天随记 ' : '聊天随记', ...(day === 3 ? [] : ['看花'])] });
    }
    const review = await getLifeReview(month, now);
    expect(review.notes).toHaveLength(3);
    expect(review.topic).toEqual({ tag: '看花', days: 2 });
    await updateLifeNote(review.notes[0].id, { tags: ['聊天随记'] });
    expect((await getLifeReview(month, now)).topic).toBeUndefined();
  });

  it('跨年午夜各归其年，往年今日不会带回回收站内的记录', async () => {
    const jan = at(2026, 1, 1), dec = jan - 1;
    const old = await diary(dec, '跨年之前');
    const fresh = await diary(jan, '新年第一天');
    const today = { mode: 'today' } as const;
    const nextYear = at(2027, 1, 1);
    expect((await getLifeReview({ mode: 'year', year: 2025 }, nextYear)).notes.map(n => n.id)).toEqual([old]);
    expect((await getLifeReview(today, nextYear)).notes.map(n => n.id)).toEqual([fresh]);
    await softDeleteLifeNote(fresh);
    expect((await getLifeReview(today, nextYear)).notes).toEqual([]);
    await restoreLifeNote(fresh);
    expect((await getLifeReview(today, nextYear)).notes.map(n => n.id)).toEqual([fresh]);
  });

  it('错误月份或年份不会变成相邻时间范围', async () => {
    await expect(getLifeReview({ ...month, month: 13 }, now)).rejects.toThrow();
    await expect(getLifeReview({ mode: 'year', year: NaN }, now)).rejects.toThrow();
  });
});
