import { clueText, evidenceLimit } from '../ledgerEvidence';
import { db } from '../db';
import { groupRecordDays, matchingLifeDays } from './recordDays';
import { runReadTool } from '../agentHarness';
import { LOAN_KIND_META, type Entry } from '../types';
import { typeName } from '../entryAmount';
import { ledgerItems, type LedgerItem } from '../ledgerEvents';
import { summarizeLedgerEntries } from '../ledgerQuery';
import { compareFinance, financeInsights, safe, type FinanceComparisonSummary } from '../financeInsights';
import type { LedgerPlan } from '../ledgerPlan';
import { dayKey } from './entryRepo';
import { getSetting } from './settingsRepo';

const maxRows=50_000;
const maxGroups=24;
type Kind=LedgerPlan['types'][number];
const kind=(e:LedgerItem):Kind=>e.kind==='reimbursement'?'reimbursement':e.refundFlag?'refund':e.type;
const normalize=(s:string)=>s.normalize('NFKC').toLocaleLowerCase('zh-CN').replace(/\s+/g,'');
function range(q:LedgerPlan){
  const end=new Date(q.to+'T00:00:00');
  end.setDate(end.getDate()+1);
  return {from:q.from==='all'?Number.MIN_SAFE_INTEGER:+new Date(q.from+'T00:00:00'),to:+end};
}
function inRange(e:Entry,r:ReturnType<typeof range>){
  return e.occurredAt>=r.from && e.occurredAt<r.to;
}

async function readEntries(plans:LedgerPlan[],income:boolean,signal?:AbortSignal){
  const periods=plans.map(range).sort((a,b)=>a.from-b.from);
  const ranges:typeof periods=[];
  for (const r of periods){
    const last=ranges.at(-1);
    if (last && last.to>=r.from) last.to=Math.max(last.to,r.to);
    else ranges.push(r);
  }
  const rows=new Map<number,Entry>();
  const tooMany=()=>{throw new Error('查询范围超过 5 万笔，请分时段查询');};
  for (const {from,to} of ranges){
    signal?.throwIfAborted();
    const records=db.entries.where('[deletedAt+occurredAt]').between([0,from],[0,to],true,false);
    if (rows.size+await records.count()>maxRows) tooMany();
    for (const e of await records.toArray()) rows.set(e.id,e);
  }
  // 到账日期可能在范围内，而原支出不在。按原账单 ID 去重后才展开到账事件。
  const received=plans.some(q=>q.types.includes('reimbursement') || (income&&q.types.includes('income')));
  if (received){
    const paid=db.entries.where('reimburseStatus').equals('done').filter(e=>e.deletedAt===0
      && e.reimbursedAt!=null && ranges.some(r=>e.reimbursedAt!>=r.from && e.reimbursedAt!<r.to));
    for(const e of await paid.limit(maxRows+1).toArray()) rows.set(e.id,e);
    if (rows.size>maxRows) tooMany();
  }
  return ledgerItems([...rows.values()],received).map(e=>{
    // 导入的负数支出是冲回。只在当前只读视图统一为正额退款，保留原始账单。
    if(e.type==='expense' && e.amount<0 && e.sourceAdjustment) return {...e,amount:-e.amount,refundFlag:true};
    return e;
  });
}

async function indexNames(rows:LedgerItem[]){
  const [categories,accounts,merchants,tags,links]=await Promise.all([
    db.categories.toArray(),db.accounts.toArray(),db.merchants.toArray(),db.tags.toArray(),
    rows.length<500 ? db.entryTags.where('entryId').anyOf(rows.map(e=>e.id)).toArray() : db.entryTags.toArray(),
  ]);
  const category=new Map(categories.map(c=>[c.id,c]));
  const names=(list:{id:number;name:string}[])=>{
    const byId=new Map(list.map(x=>[x.id,x.name]));
    return (id?:number)=>id==null?'':byId.get(id)??'';
  };
  const account=names(accounts), merchant=names(merchants), tag=names(tags);
  const byEntry=new Map<number,string[]>();
  for(const link of links){
    const values=byEntry.get(link.entryId)??[];
    values.push(tag(link.tagId));
    byEntry.set(link.entryId,values);
  }
  return (e:LedgerItem,records=false)=>{
    const c=category.get(e.categoryId??-1);
    const fields={
      category:[c?.name??'',category.get(c?.parentId??-1)?.name??''],
      note:[e.note??''],merchant:[merchant(e.merchantId)],tag:byEntry.get(e.id)??[],
      account:[account(e.accountId),account(e.fromAccountId),account(e.toAccountId)],
      fromAccount:[account(e.fromAccountId)],toAccount:[account(e.toAccountId)],
      loanKind:e.loanKind?[e.loanKind,LOAN_KIND_META[e.loanKind].name]:[],
      reimburseStatus:e.kind==='reimbursement'?['done','已报销']:[e.reimburseStatus,({none:'未报销',pending:'待报销',done:'已报销'})[e.reimburseStatus]],
    };
    return {...fields,any:[...fields.category,...fields.note,...fields.merchant,...fields.tag,...(records?[]:fields.account)]};
  };
}
type Names=Awaited<ReturnType<typeof indexNames>>;
const sum=(events:LedgerItem[])=>events.reduce((s,e)=>safe(s+e.amount),0);
function totals(rows:LedgerItem[],q:LedgerPlan,income:boolean){
  const expenses=q.types.includes('expense');
  const main=rows.filter(e=>!(expenses && e.refundFlag));
  const report=summarizeLedgerEntries(rows.filter(e=>e.kind==='reimbursement'?income && q.types.includes('income')
    :!e.refundFlag || expenses),{reimburseMode:income?'income':'offset'});
  const transfers=rows.filter(e=>e.type==='transfer'), loans=rows.filter(e=>e.type==='loan');
  const refunds=rows.filter(e=>e.refundFlag);
  const reimbursed=rows.filter(e=>e.kind==='reimbursement');
  return {count:main.length,expenseFen:safe(report.expense),incomeFen:safe(report.income),
    refundFen:sum(refunds),refundCount:refunds.length,transferFen:sum(transfers),loanCount:loans.length,
    ...(loans.length?{loanFen:sum(loans)}:{}),...(reimbursed.length?{reimbursementFen:sum(reimbursed)}:{})};
}

function query(rows:LedgerItem[],q:LedgerPlan,names:Names,income:boolean,aliases:Map<string,string>,omit?:ReadonlySet<number>,life?:Awaited<ReturnType<typeof matchingLifeDays>>){
  const r=range(q),filters=q.where.map(f=>({...f,values:f.values.map(normalize)}));
  function matchText(raw:string,f:typeof filters[number]){
    if(!raw) return false;
    const value=normalize(raw);
    return f.values.some(needle=>f.op==='equals'?value===needle:value.includes(needle));
  }
  const matches=(e:LedgerItem,conditions=filters)=>{
    const fields=names(e,q.records);
    return conditions.every(f=>{
      const match=fields[f.field].some(raw=>matchText(raw,f));
      return f.op==='excludes'?!match:match;
    });
  };
  const timeMatches=(e:LedgerItem)=>{
    if(!inRange(e,r)) return false;
    if(!q.weekdays && q.startHour==null && q.endHour==null) return true;
    const at=new Date(e.occurredAt);
    return (!q.weekdays || q.weekdays.includes(at.getDay()||7)) && at.getHours()>=(q.startHour??0) && at.getHours()<(q.endHour??24);
  };
  const order=(a:LedgerItem,b:LedgerItem)=>{
    const newest=b.occurredAt-a.occurredAt||b.id-a.id;
    if(q.order==='largest') return b.amount-a.amount||newest;
    if(q.order==='smallest') return a.amount-b.amount||newest;
    return q.order==='oldest'?-newest:newest;
  };
  const candidates=rows.filter(e=>timeMatches(e) && Number.isSafeInteger(e.amount) && e.amount!==0
    && !(e.refundFlag && q.types.includes('expense')) && (q.types.includes(kind(e))
    || (e.kind==='reimbursement' && income && q.types.includes('income')))
    && (q.minFen==null||e.amount>=q.minFen) && (q.maxFen==null||e.amount<=q.maxFen)
    && (!filters.length || matches(e))).sort(order);
  const offset=q.offset??0;
  let selected=candidates.slice(offset,q.limit?offset+q.limit:undefined);
  let events=[...selected];
  if(q.types.includes('expense')){
    const ids=new Set(selected.filter(e=>kind(e)==='expense').map(e=>e.id));
    const exclusions=filters.filter(f=>f.op==='excludes');
    const originals=new Map<number,LedgerItem>();
    if(exclusions.length) for(const e of rows){
      if(kind(e)==='expense'&&inRange(e,r)) originals.set(e.id,e);
    }
    for(const e of rows){
      if(!e.refundFlag||!inRange(e,r)||!Number.isSafeInteger(e.amount)||e.amount===0) continue;
      const source=e.refundOfEntryId??-1;
      if(ids.has(source)){events.push(e);continue;}
      if(offset||q.limit||q.minFen!=null||q.maxFen!=null||!timeMatches(e)||!matches(e)) continue;
      // 退款可能没填分类或备注。原支出已明确排除时，不能再让关联退款冲减其他支出。
      const original=originals.get(source);
      if(!original||matches(original,exclusions)) events.push(e);
    }
    events.sort(order);
  }
  // 只在原样本上做假设计算。先排序取样再排除，不能用下一笔补位。
  if(omit?.size){
    const dropped=new Set(events.filter((_,i)=>omit.has(i)));
    selected=selected.filter(e=>!dropped.has(e));
    events=events.filter(e=>!dropped.has(e));
  }
  const days=selected.map(e=>dayKey(e.occurredAt)).sort();
  const first=days[0],latest=days.at(-1);
  // 自然日差与本地夏令时切换无关。
  const spanDays=days.length<2?0:(Date.parse(latest!)-Date.parse(first))/86_400_000;
  const averageGapDays=days.length<2?null:Math.round(spanDays*10/(days.length-1))/10;
  const grouped=new Map<string,LedgerItem[]>(),labels=new Map<string,string>();
  const groupLabel=(e:LedgerItem,field:LedgerPlan['groupBy'])=>{
    if(field==='weekday') return '周'+'日一二三四五六'[new Date(e.occurredAt).getDay()];
    if(field==='type') return e.kind==='reimbursement'?'报销到账':typeName(e);
    if(field==='category'||field==='merchant'||field==='account'){
      return names(e)[field].filter(Boolean).join(field==='account'?' → ':' / ')||'未指定';
    }
    const day=dayKey(e.occurredAt);
    if(field==='year') return day.slice(0,4);
    if(field==='month') return day.slice(0,7);
    return day;
  };
  const group=(e:LedgerItem)=>{
    const field=q.groupBy,label=groupLabel(e,field);
    if(field==='category'||field==='merchant'||field==='account'){
      const prefix={category:'分类',merchant:'商家',account:'账户'}[field];
      const id=field+':'+label;
      if(!aliases.has(id)) aliases.set(id,prefix+' '+(aliases.size+1));
      const alias=aliases.get(id)!;
      labels.set(alias,label);
      return alias;
    }
    return label;
  };
  if(q.groupBy!=='none') for(const e of events){
    const key=group(e),items=grouped.get(key)??[];
    items.push(e);grouped.set(key,items);
  }
  const records=life && groupRecordDays(q,days,life);
  if(records) for(const month of records.months.keys()) if(!grouped.has(month)) grouped.set(month,[]);
  const groups=Array.from(grouped,([key,items])=>({key,...totals(items,q,income),
    ...(records?{recordDays:records.months.get(key)}:{})}));
  const period=['day','month','year'].includes(q.groupBy);
  if(period) groups.sort((a,b)=>a.key.localeCompare(b.key));
  else groups.sort((a,b)=>b.expenseFen-a.expenseFen||b.incomeFen-a.incomeFen||b.count-a.count);
  const shown=period?groups.slice(-maxGroups):groups.slice(0,maxGroups);
  const summary={...totals(events,q,income),...(records?{recordDays:records.total}:{}),matched:candidates.length,first,latest,averageGapDays,
    ...(selected.length?{largestFen:selected.reduce((n,e)=>Math.max(n,e.amount),-Infinity),
      smallestFen:selected.reduce((n,e)=>Math.min(n,e.amount),Infinity),averageFen:Math.round(sum(selected)/selected.length)}:{}),
    ...(groups.length?{groups:shown,groupCount:groups.length}:{}),reimburseMode:income?'income':'offset'};
  const visible=events.slice(0,evidenceLimit);
  const paid=new Map<number,number>();
  visible.forEach((e,i)=>{if(kind(e)==='expense') paid.set(e.id,i);});
  const insights=financeInsights(q,events,income,dayKey,groupLabel);
  return {summary:summary as typeof summary & {comparison?:FinanceComparisonSummary},insights,
    labels:Object.fromEntries(shown.map(g=>[g.key,labels.get(g.key)??g.key])),totalRows:events.length,
    rows:visible.map(e=>{
      const info=names(e,q.records);
      const field=filters.find(f=>f.op!=='excludes' && info[f.field].some(raw=>matchText(raw,f)));
      const hit=field && info[field.field].find(raw=>matchText(raw,field));
      const label=hit || (e.refundFlag && e.refundOfEntryId?'关联原支出':'')
        || [...info.category,...info.merchant,...info.tag,...info.account].find(Boolean) || typeName(e);
      // 记录导致命中的短语。只有命中的备注、标签提供局部片段，账户名不进入线索。
      const text=filters.filter(f=>f.op!=='excludes');
      const matched=(name:'note'|'tag'|'merchant'|'category')=>{
        for(const f of text){
          if(f.field!=='any' && f.field!==name) continue;
          const raw=info[name].find(value=>matchText(value,f));
          if(raw) return {raw,term:f.values.find(v=>normalize(raw).includes(v))!};
        }
      };
      const note=matched('note'),tag=matched('tag');
      const term=(note??matched('merchant')??tag??matched('category'))?.term;
      const clue={
        category:clueText(info.category.filter(Boolean).join(' / '),info.account),
        merchant:clueText(info.merchant[0],info.account),
        term:term?clueText(term,info.account):undefined,
        snippet:note?clueText(note.raw,info.account,note.term):undefined,
        tag:tag?clueText(tag.raw,info.account,tag.term):undefined,
      };
      const linkedTo=e.refundFlag && e.refundOfEntryId!=null ? paid.get(e.refundOfEntryId) : undefined;
      return {id:e.id,createdAt:e.createdAt,updatedAt:e.updatedAt,date:dayKey(e.occurredAt),amount:e.amount,clue,linkedTo,
        kind:e.kind==='reimbursement'?'报销到账':typeName(e),
        label:label.slice(0,60)};
    })};
}
export type QueryResult=ReturnType<typeof query>;

export function executeQueries(plans:LedgerPlan[],signal?:AbortSignal,onStep?:(s:string)=>void,omit?:ReadonlySet<number>[]):Promise<QueryResult[]>{
  const records=plans.some(q=>q.records);
  const tables=[db.entries,db.accounts,db.categories,db.merchants,db.entryTags,db.tags,db.settings,
    ...(records?[db.habits,db.habitChecks,db.lifeNotes]:[])];
  return runReadTool({name:records?'query_records':'query_ledger',description:'执行校验后的只读计划',
    label:records?'正在核对账单、打卡和日记提及…':'正在核对本机账单…',fields:{},
    read:()=>db.transaction('r',tables,async()=>{
      const income=await getSetting('reimburse.countAsIncome');
      const rows=await readEntries(plans,income,signal);
      const names=await indexNames(rows);
      const aliases=new Map<string,string>();
      const results:QueryResult[]=[];
      for(const [i,q] of plans.entries()){
        signal?.throwIfAborted();
        const life=q.records?await matchingLifeDays(q,range(q),signal):undefined;
        results.push(query(rows,q,names,income,aliases,omit?.[i],life));
      }
      results.forEach((result,i)=>{
        const comparison=compareFinance(plans,results,i);
        if(comparison) result.summary.comparison=comparison;
      });
      return results;
    })}, {},signal,onStep);
}
