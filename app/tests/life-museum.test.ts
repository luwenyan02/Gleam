import { expect, it } from 'vitest';
import type { Keepsake } from '../src/core/keepsake';
import { buildMuseum, museumPeriod } from '../src/core/lifeMuseum';

function wish(id: string, visit: string, date: string, who = '阿岚'): Keepsake {
  return {
    source: 'wish', id, visitId: visit, key: `w:${id}:${visit}`, date,
    createdAt: 1, updatedAt: 2, category: '想吃', title: '窗边面馆', who, note: '经过时看看',
    text: visit, photos: [], tags: [], bills: [],
  };
}
function diary(id: number, tags: string[]): Keepsake {
  return {
    source: 'diary', id, key: `d:${id}`, date: '2025-01-01', createdAt: 1, updatedAt: 2,
    title: '窗边面馆', text: '又见火车', tags, photos: [], bills: [],
  };
}

it('同一心愿多年体验是一件展品，同名的心愿和日记保持独立', () => {
  const first = wish('1', 'a', '2026-12-01');
  const older = { ...wish('1', 'b', '2018-05-01'), free: true };
  const noDate = wish('1', 'c', '');
  const items = [first, diary(1, []), wish('2', 'd', '2023-02-02'), older, noDate];
  const { themes } = buildMuseum({ items, removed: [] });
  expect(themes[0].pieces).toHaveLength(3);
  expect(themes[0].pieces[0].moments).toEqual([first, older, noDate]);
  expect(museumPeriod(themes[0].pieces)).toBe('2018 — 2026');
  expect(themes.find(t => t.name === '阿岚推荐')?.pieces).toHaveLength(2);
  expect(themes.find(t => t.name === '不止一次')?.pieces).toEqual([themes[0].pieces[0]]);
});

it('按真实标签和来源分主题，不把同名标签、分类和推荐人混为一组', () => {
  const note = { ...diary(1, ['想吃', ' 想吃 ', '聊天随记', '游泳', '  ']), photos: [3] };
  const items = [note, diary(2, ['游泳']), wish('x', 'u', '', '想吃'), wish('y', 'v', '', '')];
  const { themes } = buildMuseum({ items, removed: [] });
  const count = (name: string) => themes.find(t => t.name === name)?.pieces.length;
  expect(count('想吃')).toBe(2);
  expect(count('想吃推荐')).toBe(1);
  expect(count('#想吃')).toBe(1);
  expect(count('#游泳')).toBe(2);
  expect(count('照片')).toBe(1);
  expect(count('#聊天随记')).toBeUndefined();
  expect(count('推荐')).toBeUndefined();
  expect(count('#')).toBeUndefined();
});

it('移出一件展品会过滤它的所有体验和关联主题，重新展出恢复原记录', () => {
  const items = [wish('1', 'a', '2024-01-03'), wish('1', 'b', ''), diary(1, ['公园'])];
  const removed = [items[1].key];
  const { themes, retired } = buildMuseum({ items, removed });
  expect(themes.every(t => t.pieces.every(p => p.moments[0].source === 'diary'))).toBe(true);
  expect(themes.some(t => t.name === '阿岚推荐')).toBe(false);
  expect(retired).toHaveLength(1);
  expect(retired[0].moments).toEqual(items.slice(0, 2));
  expect(buildMuseum({ items, removed: [] }).themes[0].pieces).toHaveLength(2);
  expect(removed).toEqual([items[1].key]);
  expect(items).toHaveLength(3);
});

it('只按实际体验日期显示展期，未记日期不从心愿创建时间推断', () => {
  const items = [wish('x', 'u', '')];
  expect(museumPeriod(buildMuseum({ items, removed: [] }).themes[0].pieces)).toBe('');
  expect(museumPeriod(buildMuseum({ items: [diary(1, []), ...items], removed: [] }).themes[0].pieces)).toBe('2025 年');
  expect(buildMuseum({ items: [], removed: ['gone'] }).themes[0].pieces).toEqual([]);
});
