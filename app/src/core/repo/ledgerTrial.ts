import { formatFenCny } from '../money';
import type { ReviewLine, RecheckOptions } from './ledgerExecutor';
import type { QueryReview } from './ledgerPlanner';

// 核对和交付共用只在当前页有效的试算依据，展示不需要打开账本。
export interface Trial {
  original:QueryReview;
  rows:ReviewLine[][];
  removed:Set<number>;
  days:NonNullable<RecheckOptions['days']>;
}

export const trials=new WeakMap<QueryReview,Trial>();
export const trialFor=(review:QueryReview)=>trials.get(review);

export function trialSummary(review:QueryReview,group:number){
  const {summary:s,totalRows}=review.results[group], q=review.plans[group];
  const parts:string[]=[];
  if(q.types.includes('expense')) parts.push('净支出 '+formatFenCny(s.expenseFen));
  if(q.types.includes('income')&&(!q.records||s.incomeFen)) parts.push('收入 '+formatFenCny(s.incomeFen));
  if(q.types.includes('transfer')&&(!q.records||s.transferFen)) parts.push('转账 '+formatFenCny(s.transferFen));
  if(s.loanCount) parts.push('借贷 '+formatFenCny(s.loanFen!));
  if(s.refundCount) parts.push((q.types.includes('expense')?'已扣退款 ':'退款 ')+formatFenCny(s.refundFen));
  if(s.reimbursementFen!=null) parts.push('报销到账 '+formatFenCny(s.reimbursementFen));
  const summary=totalRows?parts.join('，'):'本组暂无计入的账单';
  const days=s.recordDays;
  const proof=trialFor(review)?.days[group];
  if(!days) return summary;
  const visits=proof?.visits?'，心愿体验 '+proof.visits+' 天，去重后 '+proof.distinct+' 天':'';
  const months=proof?.months?'，分布在 '+proof.months+' 个月':'';
  const caveat=proof?.distinct?'付款或提及不能单独证明参加。':'仅凭付款或提及，无法确认是否参加。';
  return summary+'。打卡 '+days.habit+' 天'+visits+months+'，日记提及 '+days.diary+' 天。'+caveat;
}

export function trialReply(review:QueryReview){
  const state=trialFor(review);
  if(!state)throw new Error('账本或查询条件已变化，请重新查询');
  return review.results.map((_,i)=>{
    const group=review.results.length>1?'第 '+(i+1)+' 组 · ':'';
    const omitted=state.rows[i].flatMap((line,j)=>line.excluded?[j+1]:[]);
    const note=omitted.length&&review.plans[i].analysis==='detail'?' · 已排除原编号 '+omitted.slice(0,20).join('、')+
      (omitted.length>20?' 等 '+omitted.length+' 条':''):'';
    return group+trialSummary(review,i)+note;
  }).join('\n')+'\n仅本机试算，原账未改动。';
}
