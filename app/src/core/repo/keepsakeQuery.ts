import type { Keepsake } from '../keepsake';
import type { LifeRow } from './lifeEvidence';

export interface KeepsakeQuery { item: Keepsake; related: boolean }
export type Connection = '引用的回忆' | '同一心愿' | '同一推荐人' | '相同线索';
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

/** 按明确的原件身份、推荐字段和可复核的文字线索扩展，日期重合与账单笔数均不能证明又去过。 */
export function connectionFor({item, related}: KeepsakeQuery) {
  const words = [...new Set([item.title, ...item.tags].map(normalize)
    .filter(s=>s.length>=2 && !['聊天随记','日记','照片记录','未命名'].includes(s)))];
  const who = normalize(item.who ?? '');
  return (row: Pick<LifeRow,'source'|'id'|'visitId'|'recommender'>, fields: [string,string?][]): Connection|undefined => {
    const same = row.source===item.source && row.id===item.id;
    if (same && row.visitId===item.visitId) return '引用的回忆';
    if (!related) return;
    if (same) return '同一心愿';
    if (who && row.recommender && normalize(row.recommender)===who) return '同一推荐人';
    if (fields.some(([field,value])=>{
      if (!value || field==='推荐人' || field==='分类') return false;
      const text=normalize(value);
      return words.some(word=>text.includes(word));
    })) return '相同线索';
  };
}
