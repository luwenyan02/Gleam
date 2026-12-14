import { db } from '../db';
import { formatFenCny } from '../money';
import type { LedgerPlan } from '../ledgerPlan';
import { executeQueries, type ReviewLine, type RecheckOptions } from './ledgerExecutor';
import type { QueryReview, ReportBase } from './ledgerPlanner';
import { assertLifeLedgerReviewFresh, lifeLedgerPeriods } from './lifeLedgerContextRepo';
import { checkLookupHit,type LedgerLookupResult } from './ledgerLookup';
import { dayKey } from './entryRepo';

export type TrialEdit =
  | { op:'inspect'|'reset' }
  | { op:'exclude'|'restore';index:number;group?:number };
interface Trial {
  original:QueryReview;
  rows:ReviewLine[][];
  removed:Set<number>;
  days:NonNullable<RecheckOptions['days']>;
}

// 编号始终对应未排除时的顺序。只保存在当前打开的结果上，不从聊天文本恢复任何 ID。
const lookups=new WeakMap<QueryReview,LedgerLookupResult>();
const trials=new WeakMap<QueryReview,Trial>();
export const trialFor=(review:QueryReview)=>trials.get(review);
// 指示词只解析到同一张卡片中刚刚打开过的原件。预加载、模型推断不能选中账单。
const focused=new WeakMap<QueryReview,{id:number;at:number}>();
export function focusTrialEntry(review:QueryReview,id:number,at=Date.now()){
  focused.set(review,{id,at});
}
export function focusedEdit(review:QueryReview,text:string,now=Date.now()):TrialEdit|undefined {
  if(!/[这那]笔(?:不算|不计入|排除|去掉)/.test(text.replace(/\s+/g,''))) return;
  const recent=focused.get(review);
  if(!recent || now<recent.at || now-recent.at>120000) return;
  const groups=trials.get(review)?.rows??review.results.map(r=>r.insights?.rows??r.rows);
  for(const [group,rows] of groups.entries()){
    const index=rows.findIndex(r=>r.id===recent.id);
    if(index>=0) return {op:'exclude',group,index};
  }
}
const stale='账本或查询条件已变化，请重新查询';
const order=(s:string):number=>{
  if(/^\d+$/.test(s)) return Number(s)-1;
  const digits='零一二三四五六七八九';
  if(!/^(?:[一两二三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)$/.test(s)) return -1;
  const [a,b]=s.replace('两','二').split('十');
  return (b===undefined?digits.indexOf(a):(a?digits.indexOf(a):1)*10+digits.indexOf(b))-1;
};

/** 只解析对结果的编辑动作。新范围、主题、语义判断留给查询规划器。 */
export function recheckIntent(text:string):TrialEdit|undefined {
  const q=text.normalize('NFKC').replace(/[\s,。?!]/g,'')
    .replace(/^(?:(?:麻烦|请|给我|帮我|能否|再|本机|只在本机|别联网|不要外发|不要联网|离线)){1,6}/,'').replace(/[呀呢吗吧啊]+$/,'');
  if(q.length>64||/不要|禁止|请勿|不想|不用|别|删除|撤销记账|翻译|示例|脚本|代码|改写|生成/.test(q)) return;
  if(/^(?:全部恢复|恢复全部|恢复所有(?:排除项|已排除项)|撤销所有排除|重置试算)$/.test(q)) return {op:'reset'};
  const change=/^(?:把|将)?(排除|剔除|去掉|恢复|加回|不算)?(?:第([一两二三四五六七八九十\d]{1,5})组)?第([一两二三四五六七八九十\d]{1,5})[笔条](?:账单|支出|消费|记录)?(排除|剔除|去掉|恢复|加回|不算|不计入|不要算)?(?:后|了)?(?:再算一遍|重算|再算算|是多少|算一下)?$/.exec(q);
  if(change && !!change[1]!==!!change[4]){
    const op=/恢复|加回/.test(change[1]||change[4])?'restore':'exclude';
    return {op,index:order(change[3]),...(change[2]?{group:order(change[2])}:{})};
  }
  if(/^(?:这|那)笔(?:不算|不计入|排除|去掉|算错了?)$/.test(q)) return {op:'inspect'};
  if(/^(?:看看|检查一下|查一下|检查|核对一下|复核一下)?(?:刚才|之前|上次|上面|前面|上一个|这几笔|这些|这批|这里|里面|其中|那些|那几笔|刚刚|这里面|那里面|的|账单|记录|收支|数据|结果|金额|钱|账|合计|总额|统计|你|算的|支出|收入|消费|里|中){0,8}(?:有没有|有没|是否|是不是|哪些|会不会|有|可能|会){0,3}(?:算错|算重|重复|漏算|多算|少算|重算|算漏|算得对|算对|不对|出错|有问题|算得不对|算得准|算得准确|重复计算|核对金额|本机复核|复算|试算)(?:了|的|记账|扣费|计算|账单|金额|记录|地方|一笔|费用|支出|消费|没|没有){0,4}$/.test(q)) return {op:'inspect'};
}

/** 本机复核在同一只读事务内先验证原始结果，再按原行号排除。不能用下一笔补位。 */
export async function recheck(previous:QueryReview, edit:TrialEdit={op:'inspect'}, signal?:AbortSignal):Promise<QueryReview>{
  signal?.throwIfAborted();
  const earlier=trials.get(previous);
  const original=earlier?.original??previous;
  const {plans}=original;
  const tables=[db.entries,db.accounts,db.categories,db.merchants,db.entryTags,db.tags,db.settings,
    ...(plans.some(p=>p.records)?[db.habits,db.habitChecks,db.lifeNotes]:[])];
  return db.transaction('r',tables,async()=>{
    const rows:ReviewLine[][]=plans.map(()=>[]);
    const lookup=lookups.get(original);
    if(lookup) await checkLookupHit(lookup,lookup.hits[0]);
    const positions=lookup?new Map(lookup.hits.map((r,i)=>[r.id,i])):undefined;
    const days:Trial['days']=[];
    const source=await executeQueries(plans,signal,undefined,undefined,{rows,positions,days});
    if(lookup) rows[0].forEach((row,i)=>{
      if(lookup.hits[i].id!==row.id) throw new Error(stale);
      if(lookup.hits[i].match==='possible') row.reason='近似命中，待确认';
    });
    if(JSON.stringify(source)!==JSON.stringify(original.results)) throw new Error(stale);
    // 只查询退款时，原支出不在样本中，不应连带排除其他部分退款。
    const ids=new Set(rows.flatMap(group=>group.map(r=>r.id)));
    for(const group of rows) for(const row of group){
      if(!ids.has(row.origin)){
        row.origin=row.id;
        row.adjustment='原支出不在本次范围';
      }
    }
    const removed=new Set(edit.op==='reset'?[]:earlier?.removed);
    if('index' in edit){
      const group=edit.group??(rows.length===1?0:-1);
      const line=rows[group]?.[edit.index];
      if(!line) throw new Error('请按原清单的组号和账单编号来选择');
      if(edit.op==='exclude') removed.add(line.origin);
      else removed.delete(line.origin);
    }
    const omit=rows.map(lines=>{
      const excluded=new Set<number>();
      lines.forEach((line,i)=>{
        if(removed.has(line.origin)){line.excluded=true;excluded.add(i);}
      });
      return excluded;
    });
    const results=removed.size||plans.some(p=>p.records)
      ?await executeQueries(plans,signal,undefined,omit,{chart:true,positions}):source;
    signal?.throwIfAborted();
    // 只生成本机卡片，没有线上分析授权。每次编辑都能退回未改动的原清单。
    const review:QueryReview={...original,projection:'',results,audit:undefined,sentMode:undefined};
    trials.set(review,{original,rows,removed,days});
    return review;
  });
}

export async function originalEntry(review:QueryReview,group:number,index:number){
  const fresh=trialFor(await recheck(review));
  const row=fresh?.rows[group]?.[index];
  if(!row) throw new Error(stale);
  return row.id;
}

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

/** 固定周期报表复用用户实际选定的起止日，不重新猜测提问的月份。 */
export async function fromReport(base:ReportBase,signal?:AbortSignal):Promise<QueryReview>{
  const {review,destination}=base;
  await assertLifeLedgerReviewFresh(review);
  const periods=lifeLedgerPeriods(review);
  const from=dayKey(periods[0].range.from),to=dayKey(periods.at(-1)!.range.to-1);
  const plans:LedgerPlan[]=[{from,to,types:review.summary.scope.includeIncome?['expense','income']:['expense'],
    groupBy:periods.length>1?'month':'category',order:'newest',where:[]}];
  const results=await executeQueries(plans,signal);
  await assertLifeLedgerReviewFresh(review);
  const {summary}=results[0];
  if(summary.expenseFen!==periods.reduce((s,p)=>s+p.totals.expenseFen,0)
    || summary.incomeFen!==periods.reduce((s,p)=>s+(p.income?.incomeFen??0),0)) throw new Error(stale);
  return {plans,results,destination,request:{today:to,question:review.question,context:[]},
    projection:'',suggested:'summary',reused:true};
}

/** 保留离线查找的命中边界、可能项及用户看见的排序。 */
export async function fromLookup(lookup:LedgerLookupResult,signal?:AbortSignal):Promise<QueryReview>{
  const {plan,hits}=lookup;
  if(!hits.length) throw new Error(stale);
  await checkLookupHit(lookup,hits[0]);
  const from=dayKey(plan.from),to=dayKey(plan.to-1);
  const plans:LedgerPlan[]=[{from,to,types:plan.type==='all'?['expense','income','transfer','loan']:[plan.type],
    groupBy:'month',order:'newest',where:[]}];
  const positions=new Map(hits.map((r,i)=>[r.id,i]));
  const results=await executeQueries(plans,signal,undefined,undefined,{positions});
  if(results[0].totalRows!==hits.length) throw new Error(stale);
  const review:QueryReview={plans,results,destination:{baseUrl:'',model:''},request:{today:to,question:plan.keyword,context:[]},
    projection:'',suggested:'summary',reused:true};
  lookups.set(review,lookup);
  return review;
}
