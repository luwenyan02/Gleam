import { db } from '../db';
import { formatFenCny } from '../money';
import type { LifeRequest } from '../lifeSearchPlan';
import type { LifeResult, LifeRow } from './lifeEvidence';
import type { LifeReview } from './lifePlanner';

/** 只浏览、点名上轮结果和接着核对其账单时，无需模型规划或外发。 */
export function localLifeRead(request:LifeRequest, previous?:LifeReview):boolean {
  return !!(request.browse || request.referPrevious || (request.focusPrevious && previous?.localRead));
}

export async function readHabitCounts(today:string) {
  const day=new Date(today+'T00:00:00');
  day.setDate(day.getDate()+1);
  return db.transaction('r',[db.habits,db.habitChecks],async()=>({
    habits:await db.habits.count(),
    checks:await db.habitChecks.where('checkAt').below(+day).count(),
  }));
}

/** 浏览和“第几个”共用同一顺序。一件心愿的多次体验保留各自的证据。 */
export function recordGroups(rows:readonly LifeRow[]) {
  const records=new Map<string,LifeRow[]>();
  for(const row of rows) {
    if(row.source==='ledger') continue;
    const key=row.source+':'+row.id;
    const group=records.get(key);
    if(group) group.push(row);
    else records.set(key,[row]);
  }
  return [...records.values()];
}

function counts(result:LifeResult) {
  const {rows}=result;
  const wishes=new Set<string|number>();
  let diaries=0,photos=0,memories=0,entries=0;
  for(const row of rows) {
    if(row.source==='wish') wishes.add(row.id);
    if(row.source==='memory') memories++;
    if(row.source==='ledger') entries++;
    if(row.source==='diary') row.kind==='照片记录'? photos++ : diaries++;
  }
  return {wishes:wishes.size,diaries,photos,memories,entries};
}

function linkedSummary(result:LifeResult, n:number) {
  if(!n) return '没有找到明确关联的账单。';
  const t=result.totals;
  const sums=t ? [
    t.expense!=null && '净支出 '+formatFenCny(t.expense),
    t.income!=null && '收入 '+formatFenCny(t.income),
    t.transfers>0 && '转账 '+t.transfers+' 笔',
    t.loans>0 && '借贷 '+t.loans+' 笔',
  ].filter(Boolean):[];
  return ['关联了 '+n+' 笔账单',...sums].join('，')+'。';
}

/** 草稿只持久化统计，原件、姓名和摘录留在本机会话来源中。 */
export function browseSummary(review:LifeReview):string {
  const {result,habits}=review;
  if(!result) return '';
  const {diaries,photos,wishes,memories,entries}=counts(result);
  const items=[
    wishes && wishes+' 个心愿',
    diaries && diaries+' 篇日记',
    photos && photos+' 条照片记录',
    memories && memories+' 条个人记忆',
    habits?.habits && habits.habits+' 项习惯（'+habits.checks+' 次打卡）',
  ].filter(Boolean);
  const memoryOff=result.memoryOff?'自动使用记忆已关闭，这次没查个人记忆。':'';
  if(!items.length) {
    if(result.memoryOff && result.plan.sources.length===1) return memoryOff;
    const what=result.plan.sources.filter(s=>s!=='ledger').map(s=>
      s==='diary'?(result.plan.noteKind==='photo'?'照片记录':'日记'):s==='wish'?'心愿':'个人记忆');
    return (habits?'拾光里还没有可回顾的生活记录。':'在拾光里还没有找到可查看的'+what.join('、')+'。')+memoryOff;
  }
  const overview=review.request.browse==='overview';
  const summary=(overview?'你在拾光记下了 ':'查到 ')+items.join('、')+'。';
  if(overview) return summary+(wishes?'\n\n可以接着问「心愿清单里有什么」，也可以一起看关联的账单。'
    :diaries?'\n\n可以接着问「都写过哪些日记」。':'');
  return summary+(result.plan.mode==='linked'?linkedSummary(result,entries):'')+memoryOff;
}

function label(value:string,max=90) {
  const chars=Array.from(value.replace(/\s+/gu,' ').replace(/[\u202a-\u202e\u2066-\u2069]/gu,'').trim());
  return chars.length<=max?chars.join(''):chars.slice(0,max).join('')+'…';
}

function describe(group:LifeRow[],detailed:boolean) {
  const row=group[0];
  if(row.source==='memory') return label(row.detail,detailed?360:90);
  if(row.source==='diary'){
    const title=['日记','照片记录'].includes(row.title)?'':label(row.title);
    const body=label(row.detail,detailed?360:68);
    return [row.date,title||body||row.kind,detailed && title && body!==title && body].filter(Boolean).join(' · ');
  }
  const visits=group.filter(r=>r.visitId).sort((a,b)=>b.date.localeCompare(a.date));
  const pending=group.find(r=>!r.visitId);
  const status=[pending && '待完成',visits.length && '已体验 '+visits.length+' 次'].filter(Boolean).join('，');
  const more=detailed ? [
    pending?.date && pending.date+' 记下',
    row.recommender && label(row.recommender)+'推荐',
    visits[0]?.date && '最近体验于 '+visits[0].date,
    visits[0]?.free && '这次没有花钱',
  ].filter(Boolean) : [];
  return ['「'+label(row.title,160)+'」',status,...more].join(' · ');
}

// 原件只在当前会话可用。关闭页面或恢复草稿后不凭旧的回答重新推断记录。
const textByResult=new WeakMap<LifeReview,string>();
export function browseText(review:LifeReview):string|undefined {
  const {result}=review;
  if(!review.showRecords || !result || review.request.browse==='overview' || !result.rows.length) return;
  const cached=textByResult.get(review);
  if(cached) return cached;
  const records=recordGroups(result.rows);
  if(!records.length) return;
  const bills=result.rows.filter(r=>r.source==='ledger');
  const linked=result.plan.mode==='linked';
  const byRef=new Map(bills.map(b=>[b.ref,b]));
  const lines:string[]=[];
  if(review.notice) lines.push(review.notice,'');
  const limit=8;
  if(records.length>1) lines.push(browseSummary(review),'');
  for(const [i,group] of records.slice(0,limit).entries()){
    const single=records.length===1;
    const description=describe(group,single);
    const linkedRefs=new Set(group.flatMap(row=>row.related).filter(ref=>byRef.has(ref)));
    const amounts=[...linkedRefs].slice(0,2).map(ref=>{
      const bill=byRef.get(ref)!;
      return bill.kind+' '+formatFenCny(bill.amountFen!);
    });
    const detail=!linked || single ? '' : !linkedRefs.size ? ' · 暂无关联账单'
      : ' · '+amounts.join('、')+(linkedRefs.size>2?'等 '+linkedRefs.size+' 笔':'');
    lines.push((single?'':(i+1)+'. ')+description+detail);
  }
  if(records.length>limit) lines.push('','先列出前 '+limit+' 项，其余可以展开本机来源查看。');
  if(linked && records.length===1) lines.push('',linkedSummary(result,bills.length));
  if(linked && bills.length && records.length===1){
    lines.push('');
    for(const bill of bills.slice(0,5)){
      const title=label(bill.title,42);
      lines.push('- '+[bill.date,title!==bill.kind && title,bill.kind+' '+formatFenCny(bill.amountFen!)].filter(Boolean).join(' · '));
    }
    if(bills.length>5) lines.push('其余 '+(bills.length-5)+' 笔可在本机来源中查看。');
  }
  const text=lines.join('\n');
  textByResult.set(review,text);
  return text;
}
