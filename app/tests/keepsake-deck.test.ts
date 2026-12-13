import { describe, it, expect } from 'vitest';
import { KeepsakeDeck, keepsakeClue } from '../src/core/keepsakeDeck';
import type { Keepsake } from '../src/core/keepsake';

const item = (key:string, text = ''): Keepsake => ({
  key, text, title:'', source:'diary', id:1, date:'2025-12-24', createdAt:1, updatedAt:1, tags:[], photos:[], bills:[],
});

describe('跨年回忆盲盒', () => {
  it('一轮不重复，下一轮也避开刚刚抽到的原件', () => {
    const deck = new KeepsakeDeck();
    const items = ['a','b','c'].map(key => item(key));
    const round = items.map(() => deck.draw(items)!.key);
    expect(new Set(round).size).toBe(3);
    expect(deck.draw(items)!.key).not.toBe(round.at(-1));
  });
  it('只从最新可用记录取卡，空集合和只剩一条都可以继续', () => {
    const deck = new KeepsakeDeck();
    expect(deck.draw([])).toBeUndefined();
    expect(deck.draw([item('a')])?.key).toBe('a');
    expect(deck.draw([item('b'),item('c')])?.key).not.toBe('a');
    expect(deck.draw([item('b', '后来改过了')])?.text).toBe('后来改过了');
    expect(deck.draw([item('b')])?.key).toBe('b');
  });
  it('只给原句开头，揭晓前不输出答案、账单、推荐人', () => {
    const clue = keepsakeClue({...item('a','第一口汤还没喝完，火车就开过来了。'), who:'阿岚', note:'原始备注', title:'车站'});
    expect(clue).toBe('第一口汤还没喝完…');
    const plain = keepsakeClue(item('b','晚风里有桂花香'));
    expect(plain).toMatch(/^晚风.*…$/);
    expect(plain).not.toContain('桂花香');
  });
  it('短标题、照片、日期不确定时不编造经历', () => {
    expect(keepsakeClue({...item('x'),photos:[1,2]})).toContain('照片');
    expect(keepsakeClue({...item('z'),source:'wish',title:'书',date:''})).toContain('心愿');
    expect(keepsakeClue(item('x','☀'.repeat(300)))).toHaveLength(25);
  });
});
