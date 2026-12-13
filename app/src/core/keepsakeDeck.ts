import type { Keepsake } from './keepsake';

/** 只留本轮抽过的引用。原件发生变化时不缓存旧内容。 */
export class KeepsakeDeck {
  private seen = new Set<string>();
  private previous?: string;

  draw(items: Keepsake[]): Keepsake | undefined {
    if (!items.length) return;
    let pool = items.filter(item => !this.seen.has(item.key));
    if (!pool.length) {
      this.seen.clear();
      pool = items.length === 1 ? items : items.filter(item => item.key !== this.previous);
    }
    const next = pool[Math.floor(Math.random() * pool.length)];
    this.previous = next.key;
    this.seen.add(next.key);
    return next;
  }
}

/** 截取用户留下的片段，不猜测事件或给照片生成描述。 */
export function keepsakeClue(item: Keepsake): string {
  const text = (item.text || item.note || item.title).trim().slice(0, 200).replace(/\s+/gu, ' ');
  const chars = typeof Intl.Segmenter === 'function'
    ? Array.from(new Intl.Segmenter('zh', {granularity:'grapheme'}).segment(text), s => s.segment)
    : Array.from(text);
  if (chars.length < 4) {
    if (item.photos.length) return '还记得拍下这张照片的时候吗？';
    return item.source === 'wish' ? '还记得这个实现了的心愿吗？' : '还记得那天写下了什么吗？';
  }
  const split = chars.findIndex((c, i) => i >= 4 && i <= 24 && i < chars.length - 1 && /[，。！？、；,!?]/u.test(c));
  const prefix = chars.slice(0, split < 0 ? Math.min(24, Math.ceil(chars.length / 2)) : split);
  return prefix.join('').trimEnd() + '…';
}
