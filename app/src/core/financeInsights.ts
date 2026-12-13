import type { LedgerPlan } from './ledgerPlan';
import type { LedgerItem } from './ledgerEvents';
import { typeName } from './entryAmount';
import { summarizeLedgerEntries } from './ledgerQuery';
import { formatFenCny } from './money';
import { shiftMonthKey } from './period';

const dimensions={category:'分类',merchant:'商家',account:'账户',type:'类型',weekday:'星期'};
const metrics={expense:'净支出',income:'收入',refund:'退款',reimbursement:'报销到账',transfer:'转账',loan:'借贷',count:'笔数'};
type Dimension=keyof typeof dimensions;
type Period='day'|'month'|'year';
type Range=Pick<LedgerPlan,'from'|'to'>;

/** 本机下钻使用执行器排序后的行号。金额保留原额，value 是这一行在图表中的实际贡献。 */
export interface FinanceRow {
  id:number;createdAt:number;updatedAt:number;date:string;kind:string;label:string;amount:number;value:number;
}
export interface FinanceGroup {label:string;value:number;rows:number[]}
export interface FinanceAnomaly extends FinanceGroup {reason:string}
export interface FinanceChange {
  previousQuery:number;previous:FinanceGroup;current:FinanceGroup;delta:number;
  contributions:(FinanceGroup & {previousRows:number[]})[];
}
export interface FinanceInsights {
  metric:string;unit:'fen'|'count';period:Period;dimension:string;rows:FinanceRow[];
  trend:FinanceGroup[];breakdown:FinanceGroup[];anomalies:FinanceAnomaly[];comparison?:FinanceChange;
}
/** 对外只投影口径、查询周期和合计。金额仍为整数分。 */
export interface FinanceComparisonSummary {
  metric:string;previousPeriod:string;currentPeriod:string;previous:number;current:number;delta:number;
}

export function safe(value:number){
  if(!Number.isSafeInteger(value)) throw new Error('金额超出计算范围，请缩小查询范围');
  return value;
}
function bucket(groups:Map<string,FinanceGroup>,label:string,i:number,value:number){
  const group=groups.get(label)??{label,value:0,rows:[]};
  group.rows.push(i);
  group.value=safe(group.value+value);
  groups.set(label,group);
}

const dayMs=86_400_000;
const moveDay=(day:string,n:number)=>new Date(Date.parse(day)+n*dayMs).toISOString().slice(0,10);
const month=(date:string)=>date.slice(0,7);
const monthEnd=(date:string)=>moveDay(date,1).endsWith('-01');
const monthIndex=(date:string)=>Number(date.slice(0,4))*12+Number(date.slice(5,7));

function periodFor(q:LedgerPlan,rows:FinanceRow[]):Period{
  if(q.groupBy==='day'||q.groupBy==='month'||q.groupBy==='year') return q.groupBy;
  const from=q.from==='all'?rows.reduce((min,r)=>r.date<min?r.date:min,q.to):q.from;
  if(Date.parse(q.to)-Date.parse(from)<31*dayMs) return 'day';
  return monthIndex(q.to)-monthIndex(from)<24?'month':'year';
}

function trendLabel(key:string,period:Period,q:LedgerPlan){
  if(period==='day') return key;
  const year=period==='year';
  const date=(d:string)=>(year?Number(d.slice(5,7))+'月':'')+Number(d.slice(8))+'日';
  const start=q.from.startsWith(key)&&!q.from.endsWith(year?'-01-01':'-01');
  const end=q.to.startsWith(key)&&!(year?q.to.endsWith('-12-31'):monthEnd(q.to));
  if(!start&&!end) return key;
  return key+'（'+(start?date(q.from)+'起':'')+(end?'至'+date(q.to):'')+'）';
}

function largePayments(rows:FinanceRow[],events:LedgerItem[],metric:string):FinanceAnomaly[]{
  // 先合并同一原单在本次查询内的冲回。跨期退款保留在实际发生日的趋势中。
  const payments=new Map<string,FinanceGroup>();
  rows.forEach((row,i)=>{
    const refund=metric===metrics.expense && events[i].refundFlag;
    const id=refund?events[i].refundOfEntryId:row.id;
    if(id!=null) bucket(payments,String(id),i,row.value);
  });
  const positive=[...payments.values()].filter(g=>g.value>0).sort((a,b)=>b.value-a.value);
  if(positive.length<5) return [];
  const middle=Math.floor(positive.length/2);
  const upper=positive[Math.floor((positive.length-1)/2)].value,lower=positive[middle].value;
  const median=lower+Math.round((upper-lower)/2);
  return positive.slice(0,3).filter(g=>g.value>=median*3).map(({rows:indices,value})=>({
    label:'单笔偏高 · '+rows[indices.find(i=>rows[i].value>0)!].label,value,rows:indices,
    reason:'本次 '+positive.length+' 笔正数'+metric+'的中位数为 '+formatFenCny(median)+'，这笔达到中位数的 3 倍以上。',
  }));
}

export function financeInsights(q:LedgerPlan,events:LedgerItem[],income:boolean,
  dayKey:(ts:number)=>string,labelFor:(e:LedgerItem,field:Dimension)=>string):FinanceInsights|undefined{
  if(q.records||!events.length) return;
  // 退款与原支出合查时已计入净额，按收入入账的报销同理。不同性质的金额不能直接相加。
  const types=q.types.filter(t=>!(t==='refund' && q.types.includes('expense'))
    && !(t==='reimbursement' && income && q.types.includes('income')));
  const key=types.length===1?types[0]:'count';
  const metric=metrics[key];
  const field=q.groupBy in dimensions?q.groupBy as Dimension:key==='loan'||key==='transfer'?'account':'category';
  const breakdown=new Map<string,FinanceGroup>(),trend=new Map<string,FinanceGroup>();
  const rows=events.map((e,i)=>{
    const label=labelFor(e,field);
    const value=key==='count'?Number(!(e.refundFlag && q.types.includes('expense')))
      :key==='expense'?summarizeLedgerEntries([e],{reimburseMode:income?'income':'offset'}).expense:e.amount;
    bucket(breakdown,label,i,value);
    return {id:e.id,createdAt:e.createdAt,updatedAt:e.updatedAt,date:dayKey(e.occurredAt),
      kind:e.kind==='reimbursement'?'报销到账':typeName(e),amount:e.amount,label,value};
  });
  const period=periodFor(q,rows),length={day:10,month:7,year:4}[period];
  rows.forEach((row,i)=>bucket(trend,row.date.slice(0,length),i,row.value));
  for(const g of trend.values()) g.label=trendLabel(g.label,period,q);
  return {metric,unit:key==='count'?'count':'fen',dimension:dimensions[field],period,rows,
    breakdown:[...breakdown.values()].sort((a,b)=>b.value-a.value),
    trend:[...trend.values()].sort((a,b)=>a.label.localeCompare(b.label)),
    anomalies:key==='count'||q.limit||q.offset?[]:largePayments(rows,events,metric)};
}

function criteria(q:LedgerPlan){
  const where=q.where.map(f=>JSON.stringify([f.field,f.op,[...f.values].sort()])).sort();
  return JSON.stringify([[...q.types].sort(),where,q.minFen,q.maxFen,
    q.weekdays?.slice().sort(),q.startHour??0,q.endHour??24]);
}

function comparable(a:Range,b:Range){
  if(a.from==='all'||b.from==='all'||a.to>=b.from) return false;
  // 连续等长天数、连续完整自然月，或相邻月 / 年相同的截至日。
  if(moveDay(a.to,1)===b.from){
    if(Date.parse(a.to)-Date.parse(a.from)===Date.parse(b.to)-Date.parse(b.from)) return true;
    if(a.from.endsWith('-01')&&b.from.endsWith('-01')&&monthEnd(b.to)
      &&monthIndex(a.to)-monthIndex(a.from)===monthIndex(b.to)-monthIndex(b.from)) return true;
  }
  const gap=monthIndex(b.from)-monthIndex(a.from);
  return (gap===1||gap===12) && monthIndex(b.to)-monthIndex(a.to)===gap
    && a.from.slice(8)===b.from.slice(8) && (a.to.slice(8)===b.to.slice(8)||monthEnd(a.to)&&monthEnd(b.to));
}

/** 优先比较最近两个完整周期。只覆盖两期时对齐截止日，缺少对应日期则不比较。 */
function lastPeriods(q:LedgerPlan,period:Period):[Range,Range]|undefined{
  const to=q.to;
  if(period==='day'){
    const previous=moveDay(to,-1);
    if(q.from==='all'||q.from<=previous) return [{from:previous,to:previous},{from:to,to}];
    return;
  }
  const year=period==='year';
  const from=year?to.slice(0,4)+'-01-01':month(to)+'-01';
  const prior=shiftMonthKey(month(from),year?-12:-1)+'-01';
  if(q.from!=='all'&&q.from>prior) return;
  const full=year?to.endsWith('-12-31'):monthEnd(to);
  if(!full){
    const earlier=shiftMonthKey(month(prior),year?-12:-1)+'-01';
    if(q.from==='all'||q.from<=earlier){
      return [{from:earlier,to:moveDay(prior,-1)},{from:prior,to:moveDay(from,-1)}];
    }
  }
  const end=full?moveDay(from,-1):shiftMonthKey(month(to),year?-12:-1)+to.slice(7);
  if(moveDay(end,0)!==end) return;
  return [{from:prior,to:end},{from,to}];
}

function rangeLabel({from,to}:Range){
  if(from===to) return from;
  if(from.slice(0,4)===to.slice(0,4)&&from.endsWith('-01-01')&&to.endsWith('-12-31')) return from.slice(0,4);
  if(month(from)===month(to)&&from.endsWith('-01')&&monthEnd(to)) return month(from);
  return from+' 至 '+to;
}

function section(insights:FinanceInsights,range:Range){
  const group:FinanceGroup={label:rangeLabel(range),value:0,rows:[]};
  const byLabel=new Map<string,FinanceGroup>();
  let positive=0;
  insights.rows.forEach((r,i)=>{
    if(r.date<range.from||r.date>range.to) return;
    group.rows.push(i);
    group.value=safe(group.value+r.value);
    if(r.value>0) positive++;
    bucket(byLabel,r.label,i,r.value);
  });
  return {group,byLabel,positive};
}

export function compareFinance(plans:LedgerPlan[],results:{insights?:FinanceInsights}[],i:number):FinanceComparisonSummary|undefined{
  const q=plans[i],data=results[i].insights;
  if(!data||q.offset||q.limit) return;
  let previousQuery=i,periods:[Range,Range]|undefined;
  if(plans.length===1) periods=lastPeriods(q,data.period);
  else{
    for(const [k,p] of plans.entries()){
      if(p.limit||p.offset||results[k].insights?.dimension!==data.dimension
        ||!comparable(p,q)||criteria(p)!==criteria(q)) continue;
      if(!periods||periods[0].to<p.to){
        previousQuery=k;
        periods=[p,q];
      }
    }
  }
  if(!periods) return;
  const before=section(results[previousQuery].insights!,periods[0]),now=section(data,periods[1]);
  const previous=before.group,current=now.group;
  if(!previous.rows.length||!current.rows.length) return;
  const delta=safe(current.value-previous.value);
  const labels=new Set([...before.byLabel.keys(),...now.byLabel.keys()]);
  const contributions=Array.from(labels,label=>{
    const a=before.byLabel.get(label),b=now.byLabel.get(label);
    return {label,value:safe((b?.value??0)-(a?.value??0)),rows:b?.rows??[],previousRows:a?.rows??[]};
  }).filter(g=>g.value!==0).sort((a,b)=>Math.abs(b.value)-Math.abs(a.value));
  data.comparison={previousQuery,previous,current,delta,contributions};
  if(previous.value>0 && current.value>=previous.value*2 && before.positive>=3 && now.positive>=3){
    data.anomalies.push({...current,label:'本期增幅较大',
      reason:'本期'+data.metric+'达到上期的 2 倍以上，两期各有至少 3 笔。'});
  }
  // 自动细分不额外透露孤立交易的日期或金额。显式分组已有的整期合计可以直接比较。
  if(previousQuery===i && [previous,current].some(group=>group.rows.length===1
    && (q.groupBy!==data.period||!data.trend.some(t=>t.label===group.label)))) return;
  return {metric:data.metric,previousPeriod:previous.label,currentPeriod:current.label,
    previous:previous.value,current:current.value,delta};
}
