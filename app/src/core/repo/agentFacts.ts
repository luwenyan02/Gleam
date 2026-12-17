import {amounts,moneyText} from './ledgerAnchors';
import {catalogLabel} from '../mcpCatalog';
import {isObject} from '../mcpSchema';
import type {TaskData} from './taskData';
import {formatFen} from '../money';
import type {ApprovedResult} from './taskSummary';
import {renderCalculation,isLocalCalculation} from './agentCalculations';
import {trialFor,trialReply} from './ledgerTrial';
import {validateObservedFields} from './agentDelivery';
export {calculationSchema,canCalculate,isLocalCalculation} from './agentCalculations';

// 保留来源、查询和分组，不能仅凭另一行出现过相同数字就认定当前陈述成立。
// 来源指针仅用于本机校验，不能随 values 序列化给模型。
const owners=new WeakMap<ValueFact,TaskData>();
interface AmountProof {
  record:TaskData; field:string; value:string; group?:string; name?:string; scope:string[]; needsGroup?:boolean;
  row?:Record<string,unknown>;
}
function amountProofs(records:TaskData[]){
  const proofs:AmountProof[]=[];
  for(const record of records){
    const add=(field:string,fen:number,scope:string[],group?:string,needsGroup=false,row?:Record<string,unknown>)=>{
      // 本地名称只做交付核验。绝不把 labels 或原件指针追加到模型引用。
      const labels=record.ledger?.results[Number(field.split('.')[0])]?.labels;
      const label=group&&labels?.[group];
      const name=row?.merchant?nameKey(catalogLabel(row.merchant,80)):label&&label!==group?nameKey(catalogLabel(label,80)):undefined;
      proofs.push({record,field,value:formatFen(fen).replace(/,/g,''),scope,group,name,needsGroup,row});
    };
    function visit(value:unknown,path:string,scope:string[],group?:string,needsGroup=false){
      if(!value||typeof value!=='object')return;
      if(/\.(?:groups|rows)$/.test(path)&&Array.isArray(value)){
        const index=Number(path.split('.')[0]);
        const many=path.endsWith('.groups')&&record.ledger?.plans[index]?.groupBy==='note'
          &&(value.length>1||(record.ledger.results[index]?.summary?.groupCount??0)>1);
        value.forEach((row,i)=>visit(row,path+'.'+i,scope,row.key??row.date,many));
        return;
      }
      for(const [key,v] of Object.entries(value)){
        const field=path?path+'.'+key:key;
        if(key.endsWith('Fen')&&typeof v==='number'&&Number.isSafeInteger(v))
          add(field,v,scope,group,needsGroup,/\.rows\.\d+$/.test(path)&&isObject(value)?value:undefined);
        else visit(v,field,scope,group,needsGroup);
      }
    }
    if(Array.isArray(record.payload))record.payload.forEach((row,i)=>{
      const plan=record.ledger?.plans[i];
      const scope=plan?.where.flatMap(f=>f.op==='excludes'||f.values.length!==1?[]:f.values)??[];
      visit(row,String(i),scope);
    });
    else visit(record.payload,'',[]);
    const total=periodTotal(record);
    if(total!==undefined)add('totalExpenseFen',total,[]);
  }
  return proofs;
}

// 仅核对答复中明确出现的年月和起止日期，按每个金额独立检查。
// 月份精度允许本月截至查询日；日精度则必须与取数区间的边界一致。
const dateToken=/(?<!\d)(?:(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月(?:\s*(\d{1,2})\s*[日号])?|(\d{4})[-/.](\d{1,2})(?:[-/.](\d{1,2}))?(?!\d))/gu;
const listSeparator=/^\s*(?:和|与|及|、|,)\s*$/;
function dateClaim(context:string,fullPeriod=false){
  const dates=[...context.matchAll(dateToken)];
  const end=dates.at(-1);
  if(!end)return;
  const previous=dates.at(-2);
  const gap=previous&&context.slice(previous.index!+previous[0].length,end.index).trim();
  const continuous=gap&&/^(?:至|到|[-~—–]+)$/.test(gap);
  let start=previous&&continuous?previous:end;
  if(!continuous)for(let i=dates.length-2;i>=0;i--){
    const date=dates[i];
    if(!listSeparator.test(context.slice(date.index!+date[0].length,start.index)))break;
    start=date;
  }
  const parts=(m:RegExpMatchArray)=>({year:m[1]||m[4],month:(m[2]||m[5]).padStart(2,'0'),day:(m[3]||m[6])?.padStart(2,'0')});
  const a=parts(start),b=parts(end);
  const lastDay=context.slice(end.index!+end[0].length).match(/^\s*(?:至|到|[-~—–]+)\s*(\d{1,2})\s*[日号]/);
  if(lastDay)b.day=lastDay[1].padStart(2,'0');
  const fits=(date:string,part:typeof a,year?:string)=>date!=='all'&&(!year||date.slice(0,4)===year)
    &&date.slice(5,7)===part.month&&(!part.day||date.slice(8,10)===part.day);
  return ({from,to,hasGap}:{from:string;to:string;hasGap?:boolean})=>
    !(continuous&&hasGap)&&fits(from,a,a.year)&&fits(to,b,b.year||a.year)&&
    (!fullPeriod||!!(a.day||from.endsWith('-01'))&&!!(b.day||new Date(Date.parse(to)+86_400_000).getUTCDate()===1));
}

function batchPeriod(record:TaskData){
  const plans=record.ledger?.plans;
  if(!plans?.length||plans.some(p=>!p.from||!p.to))return;
  const sorted=[...plans].sort((a,b)=>a.from.localeCompare(b.from));
  const hasGap=sorted.some((p,i)=>i>0&&Date.parse(p.from)-Date.parse(sorted[i-1].to)>86_400_000);
  return {from:sorted[0].from,to:sorted.at(-1)!.to,hasGap};
}

function proofPeriod(proof:Pick<AmountProof,'record'|'field'|'group'>){
  const plans=proof.record.ledger?.plans;
  if(!plans?.length)return;
  if(proof.field==='totalExpenseFen')return batchPeriod(proof.record);
  const plan=plans[Number(proof.field.split('.')[0])];
  if(!plan?.from||!plan.to)return;
  const key=proof.group;
  if(!key||!/^\d{4}-\d{2}(?:-\d{2})?$/.test(key))return plan;
  if(key.length===10)return {from:key,to:key};
  return {from:plan.from.startsWith(key)?plan.from:key+'-01',
    to:plan.to.startsWith(key)?plan.to:new Date(Date.UTC(+key.slice(0,4),+key.slice(5),0)).toISOString().slice(0,10)};
}

// 只解释账本已有的指标名。无指标的纯数值仍可直接按获准投影核对。
const metrics:Record<string,string[]>={
  支出:['expenseFen','totalExpenseFen','netFen','amountFen'],收入:['incomeFen','amountFen'],
  退款:['refundFen'],报销:['reimbursementFen'],转账:['transferFen'],借贷:['loanFen'],
  最大:['largestFen'],最小:['smallestFen'],平均:['averageFen'],
};
function matchesProof(proofs:AmountProof[],context:string,value:string,names:string[],aliases:string[],fact?:ValueFact){
  context=context.split(/[。！？!?；;\n]/).at(-1)!;
  const period=dateClaim(context);
  const caption=names.reduce((s,name)=>s.replace(name,''),context.toLowerCase());
  const metric=caption.match(/最大|最小|平均/g)?.at(-1)??caption.match(/支出|收入|退款|报销|转账|借贷/g)?.at(-1);
  const total=/合计|总计|总额/.test(caption);
  const labels=proofs.filter(p=>context.includes(p.record.label));
  const scoped=proofs.filter(p=>p.scope.some(term=>context.includes(term)));
  const index=context.match(/第\s*(\d+)\s*笔/)?.[1];
  return proofs.some(p=>{
    if(p.value!==value||fact&&(p.field!==fact.field||p.record!==owners.get(fact)))return false;
    if(index&&p.row?.number!==Number(index))return false;
    // 槽位只证明数值来源。多项备注的分项还须有用户看得见的名称或代号。
    if(p.needsGroup&&!aliases.length&&!names.length)return false;
    if(aliases.length===1&&aliases[0]!==p.group||names.length===1&&names[0]!==p.name)return false;
    if(names.length>1||aliases.length>1){
      const query=p.field.split('.')[0];
      const result=p.record.ledger?.results[Number(query)];
      const groups=result?.summary?.groups;
      if(!result||!groups)return false;
      const included=(key:string)=>(!aliases.length||aliases.includes(key))
        &&(!names.length||names.includes(nameKey(catalogLabel(result.labels?.[key]??'',80))));
      if(total){
        // 多个组共用一个合计，只有整张分组表完整、同属当前查询时才可核对。
        if(p.group||groups.length!==Math.max(names.length,aliases.length)||result.summary.groupCount!==groups.length
          ||!groups.every(g=>included(g.key)))return false;
      }else{
        // 并列声明相等时，每项必须在同一查询的同一指标下有等值凭证。
        if(!/各|均/.test(caption)||!p.group||!included(p.group))return false;
        const matching=proofs.filter(q=>q.record===p.record&&q.field.split('.')[0]===query&&q.group&&included(q.group)
          &&q.field.split('.').at(-1)===p.field.split('.').at(-1)&&q.value===value);
        if(new Set(matching.map(q=>q.group)).size!==Math.max(names.length,aliases.length))return false;
      }
    }
    if(labels.length&&!labels.includes(p))return false;
    if(scoped.length&&!scoped.includes(p)&&!(total&&p.field==='totalExpenseFen'))return false;
    const field=p.field.split('.').at(-1)!;
    if(value==='0.00'){
      // 汇总协议固定包含未查询类型的零占位，不能用它们证明其他项目没有发生。
      const plan=p.record.ledger?.plans[Number(p.field.split('.')[0])];
      if(plan?.types&&['expenseFen','incomeFen','transferFen','refundFen','loanFen','reimbursementFen'].includes(field)
        &&!plan.types.some(type=>field===type+'Fen'))return false;
      if(!metric&&plan?.types&&plan.types.length!==1)return false;
      if(!metric&&!plan?.types&&!['expenseFen','totalExpenseFen','netFen','amountFen'].includes(field))return false;
    }
    if(period){
      const window=proofPeriod(p);
      if(window&&!period(window))return false;
    }
    if(p.row&&total)return false;
    if(p.row&&field==='netFen'&&metric==='支出'&&!caption.includes('净支出'))return false;
    if(field==='amountFen'&&p.row?.kind&&metric){
      if(metric==='支出'&&caption.includes('净支出')&&p.row.netFen!=null)return false;
      return p.row.kind===metric||metric==='退款'&&p.row.kind==='支出退款'||metric==='报销'&&p.row.kind==='报销到账';
    }
    return (!metric||metrics[metric].includes(field))&&(!total||!['largestFen','smallestFen','averageFen','amountFen'].includes(field));
  });
}

// 日期清单与金额清单等长且相邻时才能按序逐项配对。单个合计仍按整体区间核对。
function pairDateLists(items:{context:string}[]){
  for(const [i,item] of items.entries()){
    const dates=[...item.context.matchAll(dateToken)];
    const first=dates[0],last=dates.at(-1);
    if(!last||dates.length<2||i+dates.length>items.length)continue;
    const middle=(j:number)=>item.context.slice(dates[j-1].index!+dates[j-1][0].length,dates[j].index);
    if(!dates.every((_,j)=>!j||listSeparator.test(middle(j))&&listSeparator.test(items[i+j].context)))continue;
    const before=item.context.slice(0,first.index),after=item.context.slice(last.index!+last[0].length);
    let year='';
    dates.forEach((date,j)=>{
      const implicit=!date[1]&&!date[4];
      if(!implicit)year=(date[1]||date[4])+'年';
      items[i+j].context=before+(implicit?year:'')+date[0]+after;
    });
  }
}

const nameKey=(text:string)=>moneyText(text).trim().toLowerCase();

// 名称完全取自当前行。长名称先匹配，避免短名称嵌在另一个项目内。
// 只有相邻、等长的两列才能按序配对，不用查询原序猜测答复顺序。
function namePattern(names:(string|undefined)[]){
  const labels=[...new Set(names.filter((x):x is string=>!!x))].sort((a,b)=>b.length-a.length);
  return labels.length?new RegExp(labels.map(s=>s.replace(/[.*+?^$}{()|[\]\\]/g,'\\$&')).join('|'),'gu'):undefined;
}

function bindNames(items:{context:string}[],names:(string|undefined)[]|RegExp){
  const bound=items.map(()=>[] as string[]);
  const literal=names instanceof RegExp?names:namePattern(names);
  if(!literal)return bound;
  for(const [i,item] of items.entries()){
    if(bound[i].length)continue;
    const context=nameKey(item.context.split(/[。！？!?；;\n]/).at(-1)!);
    const hits=[...context.matchAll(literal)];
    if(!hits.length)continue;
    const list:string[]=[];
    let end=0;
    for(const hit of hits){
      if(!listSeparator.test(context.slice(end,hit.index)))list.length=0;
      list.push(hit[0]);
      end=hit.index!+hit[0].length;
    }
    if(list.length>1&&list.every((_,j)=>!j||items[i+j]&&listSeparator.test(items[i+j].context)))
      list.forEach((label,j)=>{bound[i+j]=[label];});
    else bound[i]=[...new Set(list)];
  }
  return bound;
}

export function checkAmounts(text:string,records:TaskData[],question:string,requireProof=false,citations=new Map<number,ValueFact>()){
  if(!requireProof&&!records.length&&!citations.size)return true;
  const proofs=amountProofs(records);
  const given=new Set(records.length?[]:amounts(question).filter(m=>m.valid).map(m=>m.value));
  const items=amounts(text);
  pairDateLists(items);
  const names=bindNames(items,proofs.map(p=>p.name));
  const aliases=bindNames(items,/(?:备注|分类|商家|账户)\s*\d+/gu)
    .map(list=>list.map(label=>label.replace(/\s*(\d+)$/,' $1')));
  return [...citations.keys()].every(i=>i<items.length)
    &&items.every(({context,value,valid},i)=>valid&&(given.has(value)||matchesProof(proofs,context,value,names[i],aliases[i],citations.get(i))));
}

/** 整段记忆、账单备注与生活记录摘录不得被自动转填到外部参数。
 * 只比对已交给模型的字段，避免用未授权原件试探模型输入。其他参数仍需逐次核对。 */
export function copiesPrivateText(args:unknown,memory:string|undefined,records:TaskData[]){
  const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\ufeff]/gu,'');
  const fields:string[]=[];
  function strings(item:unknown){
    if(typeof item==='string')fields.push(normalize(item));
    else if(item&&typeof item==='object')Object.values(item).forEach(strings);
  }
  strings(args);
  function matches(v?:string){
    const fragment=normalize(v??'');
    return !!fragment&&fields.some(s=>s.includes(fragment));
  }
  if(matches(memory))return true;
  function copied(value:unknown):boolean{
    if(!value||typeof value!=='object')return false;
    return Object.entries(value).some(([k,v])=>{
      if(k==='snippet'&&typeof v==='string')return matches(v);
      if(k==='excerpt'&&typeof v==='string'){
        const separator=v.indexOf(' · ');
        return separator>=0&&matches(v.slice(separator+3).replace(/^…|…$/g,''));
      }
      return copied(v);
    });
  }
  return records.some(r=>copied(r.payload));
}

// 只合并相同条件的独立时段或同一时段互不重叠的分组。抽样或空集不能提供合计证据。
function independentBatch({ledger}:TaskData){
  if(!ledger||ledger.plans.length<2||ledger.results.length!==ledger.plans.length)return;
  const windows=[...ledger.plans].sort((a,b)=>a.from.localeCompare(b.from));
  const scope=({from:_,to:__,...rest}:typeof windows[number])=>JSON.stringify(rest);
  if(windows.some(p=>p.limit||p.offset||p.records||p.types.length!==1||p.types[0]!==windows[0].types[0]||
    p.analysis&&p.analysis!=='summary')||ledger.results.some(r=>!r.summary.matched))return;
  const separatePeriods=windows.every((p,i)=>!i||p.from!=='all'&&p.from>windows[i-1].to&&scope(p)===scope(windows[0]));
  if(!separatePeriods){
    if(!windows.every(p=>p.from===windows[0].from&&p.to===windows[0].to))return;
    const ids=new Set<number>();
    for(const r of ledger.results){
      if(!r.rows?.length||r.rows.length!==r.totalRows)return;
      for(const row of r.rows){
        if(ids.has(row.id))return;
        ids.add(row.id);
      }
    }
  }
  return ledger;
}
function periodTotal(record:TaskData){
  const ledger=independentBatch(record);
  const rows=record.payload;
  if(!ledger||ledger.plans[0].types[0]!=='expense'||!Array.isArray(rows)||rows.length!==ledger.results.length)return;
  let sum=0;
  for(const [i,r] of ledger.results.entries()){
    const row=rows[i];
    if(!isObject(row)||row.omitted)return;
    const data=isObject(row.summary)?row.summary:row;
    if(data.status==='empty'||data.omitted||data.expenseFen!==r.summary.expenseFen||!Number.isSafeInteger(data.expenseFen))return;
    sum+=data.expenseFen;
    if(!Number.isSafeInteger(sum))return;
  }
  return sum;
}

export interface ValueFact {slot:string;field:string;display:string}

/** 引用只从已获准投影生成。保留字段路径区分不同组，不送出原件标识。 */
export function recordFacts(ref:string,record:TaskData){
  const facts:ValueFact[]=[];
  function visit(value:unknown,path:string){
    if(!value||typeof value!=='object')return;
    for(const [key,v] of Object.entries(value)){
      if(facts.length>=24)return;
      const field=path?(path+'.'+key):key;
      if(typeof v==='number'&&Number.isSafeInteger(v)){
        const display=key.endsWith('Fen')?formatFen(v)+' 元':record.subjects&&key==='days'?v+' 天':undefined;
        if(display)facts.push({slot:'{{'+ref+'.'+(facts.length+1)+'}}',field,display});
      }else visit(v,field);
    }
  }
  const total=periodTotal(record);
  if(total!==undefined)facts.push({slot:'{{'+ref+'.1}}',field:'totalExpenseFen',display:formatFen(total)+' 元'});
  visit(record.payload,'');
  for(const fact of facts)owners.set(fact,record);
  return facts;
}

// 仅在最终显示时还原分组别名。多次查询的同一代号若指向不同备注，拒绝猜测。
function displayGroups(text:string,records:TaskData[]){
  const labels=new Map<string,string|undefined>();
  for(const {ledger} of records)ledger?.plans.forEach((p,i)=>{
    if(p.groupBy!=='note')return;
    for(const [key,label] of Object.entries(ledger.results[i].labels)){
      const safe=catalogLabel(label,80);
      labels.set(key,labels.has(key)&&labels.get(key)!==safe?undefined:safe);
    }
  });
  if(!labels.size)return text;
  let valid=true;
  const shown=text.replace(/备注\s*(\d+)(?!\d)/gu,(match,n)=>{
    const label=labels.get('备注 '+n);
    if(!label)valid=false;
    return label||match;
  });
  return valid?shown:undefined;
}

const dayToken=/(?<![\d.])([+-]?\d+(?:\.\d+)?)\s*(天|次|笔|小时|分钟)/gu;
function checkDays(text:string,records:TaskData[],question:string,citations:Map<number,ValueFact>){
  const proofs=records.flatMap(record=>{
    const items=(record.payload as {items?:{name:string;days:number}[]})?.items;
    if(!record.subjects||!Array.isArray(items))return [];
    // 直接数字可以核对全部已获准的行，模型引用上限不限制原投影的核验。
    return items.flatMap(({name,days},i)=>record.subjects!.includes(name)&&Number.isSafeInteger(days)&&days>=0
      ?[{record,name:nameKey(name),days:String(days),field:'items.'+i+'.days'}]:[]);
  });
  const normalized=moneyText(text).toLowerCase();
  const literal=namePattern(proofs.map(p=>p.name));
  const embedded=literal?[...normalized.matchAll(literal)].filter(m=>/\d/.test(m[0])):[];
  const tokens=[...normalized.matchAll(dayToken)];
  const durations=new Set([...moneyText(question).matchAll(dayToken)].filter(m=>m[2]==='天').map(m=>m[1]));
  const claims=[];
  let start=0;
  for(const [i,m] of tokens.entries()){
    const end=m.index!+m[0].length;
    const context=normalized.slice(start,m.index);
    const fact=citations.get(i);
    if(embedded.some(hit=>hit.index!<=m.index!&&end<=hit.index!+hit[0].length)){
      if(fact)return false;
      continue;
    }
    // 用户给的时长只能作为时间范围复述。已绑定名称或指标的结果、模型引用仍须单独核对。
    const range=/^\s*[内中里]/.test(normalized.slice(end));
    if(fact&&range)return false;
    const unbound=!/打卡|签到/.test(context)&&!proofs.some(p=>context.includes(p.name));
    if(!fact&&m[2]==='天'&&durations.has(m[1])&&(range||unbound&&i+1<tokens.length))continue;
    claims.push({context,days:m[1],unit:m[2],fact});
    start=end;
  }
  pairDateLists(claims);
  const names=bindNames(claims,proofs.map(p=>p.name));
  return [...citations.keys()].every(i=>i<tokens.length)&&claims.every(({context,days,unit,fact},i)=>{
    const clause=context.split(/[。！？!?；;\n]/).at(-1)!;
    if(unit==='笔'&&!fact&&records.some(r=>r.ledger)){
      // 同名项目可同时有金额和打卡天数。笔数统一由账本核对。
      return !/打卡|签到/.test(clause)||/账|交易|支出|收入/.test(clause);
    }
    if(unit!=='天')return !fact&&!names[i].length&&!/打卡|签到/.test(clause);
    const period=dateClaim(clause);
    return proofs.some(p=>p.days===days&&(!names[i].length||names[i].length===1&&names[i][0]===p.name)
      &&(!fact||owners.get(fact)===p.record&&fact.field===p.field)
      &&(!period||!p.record.period||period(p.record.period)));
  });
}

// 账本笔数与交易类型只接受本轮已核对的字段。matched 是筛选命中数，
// count 是实际纳入汇总的笔数。未投影的原始交易不会用于印证猜测。
function countSources(records:TaskData[]){
  return records.flatMap(record=>{
    const {ledger,payload:rows}=record;
    if(!ledger||!Array.isArray(rows))return [];
    return ledger.plans.flatMap((plan,i)=>{
      const projection=rows[i];
      if(!isObject(projection))return [];
      const data=isObject(projection.summary)?projection.summary:projection;
      const names=ledger.results[i]?.labels;
      const scope=plan.where.flatMap(f=>f.field!=='reimburseStatus'&&f.op!=='excludes'&&f.values.length===1?[nameKey(f.values[0])]:[]);
      const paid=plan.where.some(f=>f.field==='reimburseStatus'&&f.op==='equals'
        &&f.values.length===1&&['done','已报销'].includes(f.values[0]));
      const create=(data:Record<string,unknown>,group?:string)=>{
        const name=group&&nameKey(catalogLabel(names?.[group],80));
        const count=data.status==='empty'?0:data.count??data.matched;
        const details=!group&&Array.isArray(projection.rows)?projection.rows.filter(isObject):[];
        return {record,field:String(i),data,group,name,count,types:plan.types,scope,paid,details,plan};
      };
      const groups=Array.isArray(data.groups)?data.groups.flatMap(g=>
        isObject(g)&&typeof g.key==='string'?[create(g,g.key)]:[]):[];
      return [create(data),...groups];
    });
  });
}

// 设置只决定计账口径。实际发生退款或报销的断言还要有对应金额或状态依据。
function checkAdjustments(body:string,entries:ReturnType<typeof countSources>,labels?:RegExp){
  const merchantNames=namePattern(entries.flatMap(p=>p.details.map(r=>typeof r.merchant==='string'?nameKey(r.merchant):undefined)));
  for(const sentence of body.split(/[。！？!?；;\n]/)){
    // 同一句中的后续状态沿用刚才明确指定的对象，直到用户可见的行号、日期或商户改变。
    let index:string|undefined,merchant:string|undefined,period:ReturnType<typeof dateClaim>;
    for(const part of sentence.split(/[、,]/)){
      const clause=labels?part.replace(labels,''):part;
      if(/如果|可能|适用/.test(clause))continue;
      const when=dateClaim(clause),number=clause.match(/第\s*(\d+)\s*笔/)?.[1];
      const shop=merchantNames?[...part.matchAll(merchantNames)].at(-1)?.[0]:undefined;
      if(when||number||shop){period=when;index=number;merchant=shop;}
      const within=(row:Record<string,unknown>,refund=false)=>(!index||row.number===Number(index)||refund&&row.refundFor===Number(index))&&
        (!merchant||typeof row.merchant==='string'&&nameKey(row.merchant)===merchant)&&
        (!period||typeof row.date==='string'&&period({from:row.date,to:row.date}));
      const status=clause.match(/(?:已|待|未)报销/)?.[0],offset=/冲抵|抵扣|扣减|扣除/.test(clause);
      let event=clause;
      if(status&&!clause.includes('到账')){
        if(!entries.some(p=>p.details.some(r=>within(r)&&r.reimburseStatus===status)||
          !index&&!merchant&&p.paid&&status==='已报销'&&p.count&&(!period||period(p.plan))))return false;
        if(!offset)event=clause.replace(status,'');
      }
      const negative=/没有|未|无/.test(event);
      if(!negative&&!/已|发生|到账|存在|收到/.test(event)&&!offset||event.includes('不含'))continue;
      for(const method of ['报销','退款']){
        if(!event.includes(method))continue;
        // 只有覆盖整段时间和完整范围的同类事件能支持否定。仅支出查询不包含报销到账。
        if(negative){
          const covered=dateClaim(clause,true);
          if(!covered||!entries.some(({plan,data,group})=>!group&&covered(plan)&&!plan.limit&&!plan.offset&&
            !plan.where.length&&!plan.weekdays&&plan.startHour==null&&plan.endHour==null&&plan.minFen==null&&plan.maxFen==null&&
            (method==='退款'?(plan.types.includes('refund')||plan.types.includes('expense'))&&
              (data.refundCount===0||data.status==='empty'):plan.types.includes('reimbursement')&&data.status==='empty')))return false;
          continue;
        }
        if(!entries.some(p=>{
          if(method==='报销'&&p.data.reimburseMode==='income'&&offset)return false;
          if(p.details.some(r=>within(r,method==='退款')&&(r.kind===(method==='报销'?'报销到账':'支出退款')||
            method==='报销'&&offset&&r.reimburseStatus==='已报销'&&r.netFen!=null)))return true;
          if(index||merchant)return false;
          const when=proofPeriod(p);
          if(period&&(!when||!period(when)))return false;
          const value=p.data[metrics[method][0]];
          return typeof value==='number'&&value!==0||method==='报销'&&p.paid&&!!p.count&&!clause.includes('到账');
        }))return false;
      }
    }
  }
  return true;
}

function checkLedgerClaims(text:string,records:TaskData[]){
  const body=moneyText(text).toLowerCase();
  if(!/笔|退款|报销/.test(body))return true;
  const entries=countSources(records);
  const parents=entries.filter(p=>!p.group);
  const names=entries.map(p=>p.name);
  const labels=namePattern([...names,...parents.flatMap(p=>p.scope)]);
  if(!checkAdjustments(body,entries,labels))return false;
  const claims=[];
  let start=0;
  for(const m of body.matchAll(/(?<![\d.])([+-]?\d+(?:[,.]\d+)*)\s*笔(?!记)/gu)){
    const end=m.index!+m[0].length;
    let context=body.slice(start,m.index).split(/[。！？!?；;\n]/).at(-1)!;
    if(/第\s*$/.test(context))continue;
    if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(m[1]))return false;
    // 已列出多项金额后，独立的总笔数不能承接最后一项的月份。
    if(amounts(context).length>1)context=context.split(/[、,]/).at(-1)!;
    const suffix=body.slice(end).match(/^\s*(支出|收入|退款|报销|借贷|转账)/)?.[1];
    claims.push({context,count:m[1].replace(/,/g,''),suffix});
    start=end;
  }
  pairDateLists(claims);
  const bound=bindNames(claims,names);
  return claims.every(({context,count,suffix},i)=>{
    const period=dateClaim(context);
    const alias=context.match(/(备注|分类|商家|账户)\s*(\d+)/u);
    const group=alias&&alias[1]+' '+alias[2];
    const caption=labels?context.replace(labels,''):context;
    const metric=suffix??caption.match(/支出|收入|退款|报销|借贷|转账/g)?.at(-1);
    const each=/各|每[年月期组项]|(?<!平)均/.test(caption);
    const countOf=(entry:typeof entries[number])=>{
      if(!metric||entry.types.length===1&&metrics[metric].includes(entry.types[0]+'Fen'))return entry.count;
      if(metric==='退款')return entry.data.refundCount;
      if(metric==='报销'&&entry.paid)return entry.count;
      if(metric==='借贷')return entry.data.loanCount;
    };
    const fits=(entry:typeof entries[number])=>{
      const when=proofPeriod(entry);
      return !period||when&&period(when);
    };
    const together=(sources:typeof entries)=>{
      const values=sources.map(countOf);
      if(each)return values.every(v=>String(v)===count);
      return values.every(Number.isSafeInteger)&&String(values.reduce<number>((a,v)=>a+Number(v),0))===count;
    };
    if(bound[i].length>1){
      const groups=entries.filter(e=>e.name&&bound[i].includes(e.name)&&fits(e));
      const first=groups[0];
      return !group&&new Set(groups.map(e=>e.name)).size===bound[i].length&&groups.length===bound[i].length
        &&groups.every(e=>e.record===first.record&&e.field===first.field)&&together(groups);
    }
    if(bound[i].length||group)return entries.some(e=>e.group&&(!group||group===e.group)
      &&(!bound[i].length||bound[i].length===1&&bound[i][0]===e.name)&&fits(e)&&String(countOf(e))===count);
    const scoped=parents.filter(p=>p.scope.some(term=>term&&context.includes(term))&&fits(p));
    if(scoped.length===1)return String(countOf(scoped[0]))===count;
    if(parents.length>1){
      const record=parents[0].record;
      const combined=batchPeriod(record);
      if(!period||combined&&period(combined)){
        const batch=independentBatch(record);
        return !!batch&&parents.length===batch.plans.length&&parents.every(p=>p.record===record)&&together(parents);
      }
    }
    const rows=parents.filter(fits);
    if(rows.length&&!each)return rows.some(p=>String(countOf(p))===count);
    if(each&&rows.length===1){
      const parent=rows[0];
      const groups=entries.filter(e=>e.group&&parent.record===e.record&&e.field===parent.field);
      return groups.length>0&&groups.length===parent.data.groupCount&&groups.every(p=>String(countOf(p))===count);
    }
    const groups=entries.filter(e=>e.group&&fits(e));
    return groups.length>0&&groups.every(p=>String(countOf(p))===count);
  });
}

export function proveCalculation(input:unknown,approved:readonly ApprovedResult[],records:readonly TaskData[],history:readonly ApprovedResult[]=[]){
  return renderCalculation(input,approved,records,history,(ref,record,slot)=>recordFacts(ref,record).find(f=>f.slot===slot)?.field);
}

/** 无法定位、跨轮引用或单位冲突时不回显模型结论。对老协议的直接数字也做独立检查。 */
export function verifiedText(text:string,facts:ValueFact[],records:TaskData[],question:string,requireProof=false,
  approved?:readonly ApprovedResult[],calculation?:unknown,history:readonly ApprovedResult[]=[]){
  // 试算在只读事务中直接生成答复。仅允许同一活动试算的完整本机文本，绝不补发为模型回执。
  const trial=records.at(-1)?.ledger;
  if(trial&&trialFor(trial))return trialReply(trial)===text?text:undefined;
  if(calculation!==undefined){
    if(!approved||isLocalCalculation(calculation))return;
    return proveCalculation(calculation,approved,records,history)===text?text:undefined;
  }
  const needsDays=records.some(r=>r.subjects),needsLedger=records.some(r=>r.ledger);
  if(approved){
    const before=records.length;
    records=records.filter(r=>approved.some(a=>a.content===r.payload&&a.source===r.label&&!a.empty&&!a.partial));
    if(before!==records.length){
      requireProof=true;
      question='';
      facts=facts.filter(f=>records.some(r=>owners.get(f)===r));
    }
    // 外部单值不能替账本背书。原样交付只接受唯一、完整、单位明确的标量。
    if(!records.length&&approved.length&&amounts(text).length){
      const [a]=approved;
      if(approved.length!==1||a.partial||a.empty||typeof a.content!=='string'||
        a.content.trim()!==text.trim()||!/^\d+(?:\.\d{1,2})?\s*元$/.test(text.trim()))return;
      return text;
    }
  }
  if(facts.some(f=>f.display.endsWith(' 元'))&&/^-?\d[\d,]*(?:\.\d+)?$/.test(text.trim().normalize('NFKC')))
    text=text.trim()+' 元';
  let valid=true;
  const citations=new Map<number,ValueFact>();
  const dayCitations=new Map<number,ValueFact>();
  const numbered=records.flatMap(r=>[...r.subjects??[],...r.ledger?.results.flatMap(result=>Object.values(result.labels??{}))??[]])
    .map(nameKey).filter(name=>/\d$/.test(name));
  let start=0,index=0,dayIndex=0;
  const rendered=text.replace(/(\{\{E[^\n{}]*\}\})(?:[ \t]*(元|天|次|分钱?|笔|块|小时|分钟|[\p{Script=Han}]{1,3}元))?/gu,(match,slot:string,unit:string|undefined,offset:number)=>{
    const fact=facts.find(item=>item.slot===slot);
    const prefix=moneyText(text.slice(start,offset));
    start=offset+match.length;
    // 先保留引用的确切位置，等整句渲染完毕再和直接写出的金额一起核对。
    index+=amounts(prefix).length;
    if(fact?.display.endsWith(' 元'))citations.set(index++,fact);
    dayIndex+=[...prefix.matchAll(dayToken)].length;
    if(fact?.display.endsWith(' 天'))dayCitations.set(dayIndex++,fact);
    const labelled=/(?:(?:备注|分类|商家|账户)\s*\d+|\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?)\s+$/.test(prefix)
      ||/\d\s+$/.test(prefix)&&numbered.some(name=>nameKey(prefix).endsWith(name));
    if(!fact||unit&&!fact.display.endsWith(' '+unit)||/^\d/.test(text.slice(offset+match.length))
      ||/[\d¥\-]\s*$/.test(prefix)&&!labelled){
      valid=false;
      return '';
    }
    return fact.display;
  });
  if(!valid||rendered.includes('{{E')||!checkAmounts(rendered,records,question,requireProof,citations))return;
  if(needsDays&&!checkDays(rendered,records,question,dayCitations))return;
  if(needsLedger&&!checkLedgerClaims(rendered,records))return;
  if(approved&&!validateObservedFields(rendered,approved,question,records))return;
  return displayGroups(rendered,records);
}
