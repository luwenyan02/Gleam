import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import type { Keepsake, KeepsakeCollection } from '../src/core/keepsake';
import type { WishBill } from '../src/core/repo/wishRepo';
import { buildLifeYearbook } from '../src/core/lifeYearbook';

const visit = (key: string, id: string, date: string, patch: Partial<Keepsake> = {}): Keepsake => ({
  key, id, visitId: key, date, source: 'wish', title: '山间书屋', text: '', tags: [], photos: [], bills: [],
  createdAt: +new Date(2024, 10, 2), updatedAt: +new Date(2026, 0, 4), ...patch,
});
const diary = (id: number, date: string, patch: Partial<Keepsake> = {}): Keepsake => ({
  id, key: 'note' + id, date, source: 'diary', title: '一页', text: '', tags: [], photos: [], bills: [],
  createdAt: id, updatedAt: id, ...patch,
});
const collection = (items: Keepsake[], extra?: Partial<KeepsakeCollection>): KeepsakeCollection =>
  ({ items, hideAmounts: false, hidden: [], removed: [], bills: new Map(), ...extra });
const ref = (id: number) => ({ id, createdAt: id });
const bill = (id: number, fen: number, patch: Partial<WishBill> = {}): WishBill => ({
  ...ref(id), occurredAt: +new Date(2026, 0, 4), updatedAt: id, amount: fen, fen, type: 'expense', date: '2026-01-04', kind: '支出', label: '车费', detail: '', ...patch,
});

it('补勾按实际体验日期跨年，免费体验入选，日期未知仅单列且不产生年度金额', () => {
  const first = visit('dec', 'A', '2025-12-31', { free: true });
  const next = visit('jan', 'A', '2026-01-01');
  const unknown = visit('undated', 'B', '', { bills: [ref(1)] });
  const data = collection([next, first, unknown], { bills: new Map([[1, bill(1, 850)]]) });
  const last = buildLifeYearbook(2025, data);
  expect(last).toMatchObject({ first: [first], again: [], unknown: [unknown], dayCount: 1,
    visitCount: 1, wishCount: 1, freeCount: 1, billCount: 0, totals: { expense: null } });
  expect(buildLifeYearbook(2026, data)).toMatchObject({ first: [], again: [next], unknown: [unknown],
    freeCount: 0, dayCount: 1, billCount: 0 });
  expect(buildLifeYearbook(2024, data)).toMatchObject({ dayCount: 0, unknown: [unknown], visitCount: 0 });
});

it('按心愿身份识别再体验，不因同名合并，按可见日期排序且不改动源数组', () => {
  const a = visit('a', 'A', '2026-09-10');
  const b = visit('b', 'A', '2026-09-10');
  const c = visit('c', 'B', '2026-03-11');
  const d = visit('d', 'A', '2026-02-28');
  const data = collection([b, a, c, d], { hidden: [visit('gone', 'A', '2025-03-02')], removed: [c.key] });
  const report = buildLifeYearbook(2026, data);
  expect(report.first).toEqual([d, c]);
  expect(report.again.map(x => x.key).sort()).toEqual(['a', 'b']);
  expect(report).toMatchObject({ dayCount: 3, visitCount: 4, wishCount: 2 });
  expect(data.items).toEqual([b, a, c, d]);
});

it('按本地日期去重统计每月记录天数，闰日、同日日记和多次体验正确合并', () => {
  const first = diary(1, '2024-02-29', { photos: [1, 2], tags: [' 远足 ', '远足', '聊天随记'] });
  const second = diary(2, '2024-02-29', { tags: ['远足', '聊天随记'] });
  const third = diary(3, '2024-12-31', { tags: ['远足', '聊天随记'] });
  const report = buildLifeYearbook(2024, collection([third, second, first, diary(4, '2023-02-20'),
    visit('a', 'A', '2024-02-29'), visit('b', 'A', '2024-09-12')]));
  expect(report.monthlyDays).toEqual([0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1]);
  expect(report).toMatchObject({ dayCount: 3, photoCount: 2, topic: { tag: '远足', days: 2 } });
  expect(report.diary).toHaveLength(3);
  expect(report.diary.at(-1)).toBe(third);
});

it('同笔账跨心愿和日记只统计一次，校验创建时间，原单与退款不重复冲减，收支与往来分开', () => {
  const entries = [bill(1, 3701, { amount: 3801 }), bill(2, -100, { refundOfEntryId: 1 }),
    bill(3, 400), bill(4, 6000, { type: 'income' }), bill(5, 8000, { type: 'transfer' }),
    bill(6, 900, { type: 'loan' }), bill(7, 9999)];
  const note = diary(1, '2025-11-20', { bills: [ref(1), ref(2), ref(3), ref(4), ref(5), ref(6), ref(88)] });
  const wish = visit('a', 'A', '2025-11-20', { bills: [ref(1), { id: 7, createdAt: 2 }] });
  const data = collection([note, wish], { bills: new Map(entries.map(b => [b.id, b])) });
  expect(buildLifeYearbook(2025, data)).toMatchObject({
    billCount: 6, totals: { expense: 4101, income: 6000, transfers: 1, loans: 1 },
  });
  expect(buildLifeYearbook(2026, data).billCount).toBe(0);
});

it('空记录不会制造主题或用零支出代替没有关联账单', () => {
  const empty = buildLifeYearbook(2026, collection([]));
  expect(empty).toMatchObject({ dayCount: 0, diary: [], first: [], again: [], unknown: [], totals: { expense: null } });
  expect(empty.topic).toBeUndefined();
  expect(buildLifeYearbook(2026, collection([diary(1, '2026-10-01', { tags: ['骑行', '骑行'] })])).topic).toBeUndefined();
});

it('重温章节按当前年份的真实体验找出反复记录的心愿，排除未注明日期和其他年份', () => {
  const data = collection([visit('a', 'A', '2024-11-01'), visit('b', 'A', '2026-11-12'),
    visit('c', 'A', ''), visit('d', 'A', '2026-03-02'), visit('e', 'B', '2026-12-09')]);
  expect(buildLifeYearbook(2026, data).recurring).toEqual({
    title: '山间书屋', firstDate: '2026-03-02', lastDate: '2026-11-12', times: 2,
  });
  expect(buildLifeYearbook(2024, data).recurring).toBeUndefined();
});
