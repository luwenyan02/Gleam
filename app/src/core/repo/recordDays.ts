import { db } from '../db';
import type { LedgerPlan } from '../ledgerPlan';
import { shiftMonthKey } from '../period';
import { getHiddenKeepsakeKeys, keepsakeKey } from './keepsakeRepo';
import { listWishes } from './wishRepo';
import { dayKey } from './entryRepo';

interface LifeDays { habit:Set<string>; diary:Set<string>; visits:Map<string,string>; diaryIds:Set<number>; visitDays:Set<string> }
const maxRows=50000;

/** 只有聚合日数进入结果，不返回习惯名、日记内容、照片、原话、会话或引用。 */
export async function matchingLifeDays(q:LedgerPlan,r:{from:number;to:number},signal?:AbortSignal,withProof=false):Promise<LifeDays>{
  const normalize=(s:string)=>s.normalize('NFKC').toLocaleLowerCase('zh-CN').replace(/\s+/g,'');
  const clauses=q.where.map(f=>({exclude:f.op==='excludes',terms:f.values.map(normalize)}));
  const hit=(texts:string[])=>{
    const values=texts.map(normalize);
    return clauses.every(f=>f.exclude!==values.some(value=>f.terms.some(word=>value.includes(word))));
  };
  const habit=new Set<string>(),diary=new Set<string>();
  const visits=new Map<string,string>(),diaryIds=new Set<number>(),visitDays=new Set<string>();
  const ids=(await db.habits.toArray()).filter(h=>hit([h.name])).map(h=>h.id);
  let scanned=0;
  const next=()=>{
    signal?.throwIfAborted();
    if(++scanned>maxRows) throw new Error('生活记录超过 5 万条，请缩小时间范围');
  };
  if(ids.length){
    const ranges:[ [number,string],[number,string] ][]=ids.map(id=>[[id,q.from==='all'?'':q.from],[id,q.to]]);
    await db.habitChecks.where('[habitId+day]').inAnyRange(ranges,{includeLowers:true,includeUppers:true}).each(c=>{
      next();
      if(/^\d{4}-\d{2}-\d{2}$/.test(c.day)) habit.add(c.day);
    });
  }
  const hidden=await getHiddenKeepsakeKeys();
  await db.lifeNotes.where('[deletedAt+occurredAt]').between([0,r.from],[0,r.to],true,false).each(n=>{
    next();
    if(n.aiExcluded||n.kind!=='diary'||n.deletedAt!==0||hidden.has(keepsakeKey('diary',n.id,n.createdAt))) return;
    if(hit([n.title??'',n.body??'',...(n.tags??[])])){
      diary.add(dayKey(n.occurredAt));
      if(withProof) diaryIds.add(n.id);
    }
  });
  // 主动在本机复核活动时，补充用户实际填过日期的体验。补勾时间和付款日都不能代替体验日期。
  if(withProof){
    for(const wish of await listWishes()){
      if(wish.archived) continue;
      for(const v of wish.visits){
        next();
        if(!v.date || (q.from!=='all'&&v.date<q.from) || v.date>q.to
          ||hidden.has(keepsakeKey('wish',wish.id,wish.createdAt,v.id))
          ||!hit([wish.title,v.text])) continue;
        visitDays.add(v.date);
        for(const bill of v.bills) visits.set(bill.id+':'+bill.createdAt,v.date);
      }
    }
  }
  return {habit,diary,visits,diaryIds,visitDays};
}

/** 按来源分别去重，既不把同日多笔当作多次，也不跨来源重复相加。 */
export function groupRecordDays(q:LedgerPlan,days:string[],life:Pick<LifeDays,'habit'|'diary'>){
  const empty=()=>({ledger:0,habit:0,diary:0});
  const months=new Map<string,ReturnType<typeof empty>>();
  const total=empty();
  if(q.from!=='all'){
    const last=q.to.slice(0,7),first=q.from.slice(0,7);
    for(let month=first;month<=last;month=shiftMonthKey(month,1)) months.set(month,empty());
  }
  const add=(source:keyof typeof total,dates:Set<string>)=>{
    total[source]=dates.size;
    for(const date of dates){
      const month=date.slice(0,7);
      if(!months.has(month)) months.set(month,empty());
      months.get(month)![source]++;
    }
  };
  add('ledger',new Set(days));
  add('habit',life.habit);
  add('diary',life.diary);
  return {total,months};
}
