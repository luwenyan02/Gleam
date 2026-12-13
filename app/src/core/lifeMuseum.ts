import type { Keepsake, KeepsakeCollection } from './keepsake';

export interface MuseumPiece {
  id: string;
  moments: Keepsake[];
}

export interface MuseumTheme {
  id: string;
  name: string;
  pieces: MuseumPiece[];
}

/** 只使用允许回顾的片段，保留仓库的实际日期顺序。归组不依赖标题、地点或日期相近。 */
export function buildMuseum({ items, removed }: Pick<KeepsakeCollection, 'items' | 'removed'>) {
  const groups = new Map<string, MuseumPiece>();
  for (const item of items) {
    const id = item.source === 'wish' ? 'wish:' + item.id : item.key;
    const piece = groups.get(id) ?? { id, moments: [] };
    piece.moments.push(item);
    groups.set(id, piece);
  }
  const excluded = new Set(removed);
  const retired: MuseumPiece[] = [];
  const all: MuseumTheme = { id: 'all', name: '全部', pieces: [] };
  const topics = new Map<string, MuseumTheme>();
  function include(id: string, name: string, piece: MuseumPiece) {
    const theme = topics.get(id) ?? { id, name, pieces: [] };
    theme.pieces.push(piece);
    topics.set(id, theme);
  }
  for (const piece of groups.values()) {
    if (piece.moments.some(item => excluded.has(item.key))) {
      retired.push(piece);
      continue;
    }
    all.pieces.push(piece);
    const first = piece.moments[0];
    if (first.source === 'wish') {
      const who = first.who?.trim();
      if (who) include('who:' + who, who + '推荐', piece);
      if (first.category) include('category:' + first.category, first.category, piece);
      if (piece.moments.length > 1) include('return', '不止一次', piece);
    } else {
      for (const tag of new Set(first.tags.map(t => t.trim()))) {
        if (tag && tag !== '聊天随记') include('tag:' + tag, '#' + tag, piece);
      }
      if (first.photos.length) include('photos', '照片', piece);
      include('notes', '生活记录', piece);
    }
  }
  // 多件展品的主题优先；数量相同时沿用最近一次体验的顺序。
  const themes = [all, ...[...topics.values()].sort((a, b) => b.pieces.length - a.pieces.length)];
  return { themes, retired };
}

export function museumPeriod(pieces: MuseumPiece[]): string {
  let oldest = '', newest = '';
  for (const { moments } of pieces) {
    for (const { date } of moments) {
      if (!date) continue;
      const year = date.slice(0, 4);
      if (!oldest || year < oldest) oldest = year;
      if (!newest || year > newest) newest = year;
    }
  }
  if (!oldest) return '';
  return oldest === newest ? oldest + ' 年' : `${oldest} — ${newest}`;
}
