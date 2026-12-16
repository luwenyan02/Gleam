import {isActionDay} from '../actionProposal';
import {catalogLabel} from '../mcpCatalog';
import {assertMcpArgs,isObject} from '../mcpSchema';
import {formatFen,parseYuanToFen} from '../money';
import {parseTaskObject,type TaskTool} from '../taskLoop';
import {localQuantity,quantityUnits} from './agentQuantities';
import type {TaskData} from './taskData';
import type {ApprovedResult} from './taskSummary';

type Receipts=readonly ApprovedResult[];
type Period=NonNullable<TaskData['period']>;
interface Bound {ref:string;path:string[];literal?:string}
interface Calculation {op:'compare'|'exclude'|'divide';actual:string;remove?:string;other?:string;bound?:Bound}

const slot={type:'string',minLength:1,maxLength:40};
const parameters={type:'object',required:['op','actual'],additionalProperties:false,properties:{
  op:{type:'string',enum:['compare','exclude','divide']},
  actual:{...slot,description:'获准的本机 values.slot，或本轮回执号与受限代号用点连接。'},
  other:{...slot,description:'compare 时可另列一项同期间的打卡，不相加。'},
  remove:{...slot,description:'exclude 必填，同次查账内要排除的支出汇总槽位。'},
  bound:{type:'object',required:['ref','path'],additionalProperties:false,properties:{
    ref:{...slot,description:'外部 E 或已授权历史 H 回执号。'},
    path:{type:'array',maxItems:8,items:{type:'string',minLength:1,maxLength:40},description:'依次填写确切字段名，整份为标量时填空数组。'},
    literal:{...slot,description:'仅当条件在短句内时，逐字摘取唯一带单位的量。'},
  }},
},anyOf:[
  {properties:{op:{const:'exclude'}},required:['remove'],not:{required:['other']}},
  {properties:{op:{const:'compare'}},required:['bound'],not:{required:['remove']}},
  {properties:{op:{const:'divide'}},required:['bound'],not:{anyOf:[{required:['remove']},{required:['other']}]}},
]};
export const calculationSchema:TaskTool['schema']={type:'function',function:{
  name:'calculate',parameters,description:'仅在操作数已获准后本机核算并直接交付。compare 与 bound 比较并求差，exclude 试算排除后可再比较，divide 按 bound 整组进位并计算余量。只传引用。'
}};

const privateSlot=/^(E[1-6])\.(@quantity[1-9]\d*)$/;
export function isLocalCalculation(input:unknown){
  return isObject(input)&&typeof input.actual==='string'&&privateSlot.test(input.actual);
}
function complete(item?:ApprovedResult):item is ApprovedResult{
  return !!item&&!item.partial&&!item.empty;
}
export function canCalculate(approved:Receipts,records:readonly TaskData[],history:Receipts=[]){
  const external=[...approved,...history].some(r=>complete(r)&&typeof r.content==='string'&&!!r.content.trim());
  return records.some(r=>{
    if(!approved.some(a=>complete(a)&&a.content===r.payload&&a.source===r.label))return false;
    if(r.ledger)return r.ledger.plans.some(p=>p.types.length===1&&p.types[0]==='expense')&&(external||r.ledger.plans.length>1);
    return external&&isObject(r.payload)&&Array.isArray(r.payload.items)&&r.payload.items.some(i=>
      isObject(i)&&(r.subjects?.length&&Number.isSafeInteger(i.days)||Array.isArray(i.quantities)&&i.quantities.length));
  });
}

interface Actual {
  unit:string;value:number;label:string;subject?:string;period?:Period;
  record:TaskData;query?:number;
}
type Lookup=(ref:string,record:TaskData,slot:string)=>string|undefined;
function local(slot:string,approved:Receipts,records:readonly TaskData[],lookup:Lookup):Actual|undefined{
  const restricted=slot.match(privateSlot);
  const ref=restricted?.[1]??slot.match(/^\{\{(E[1-6])\.[1-9]\d*\}\}$/)?.[1];
  if(!ref)return;
  const item=approved[Number(ref.slice(1))-1];
  if(!complete(item))return;
  // 用同一次获批投影的对象身份绑定。服务返回的同形 JSON 和旧轮次重放都不能替代本机回执。
  const record=records.find(r=>r.payload===item.content&&r.label===item.source);
  if(!record)return;
  if(restricted){
    const quantity=localQuantity(record,restricted[2]);
    if(quantity&&quantity.unit!=='元'&&Number.isSafeInteger(quantity.value)&&quantity.value>=0)
      return {...quantity,record,label:'本机数量'};
    return;
  }
  const field=lookup(ref,record,slot);
  if(!field)return;
  const {period,subjects,payload,ledger}=record;
  const days=field.match(/^items\.(\d+)\.days$/);
  if(days&&period&&subjects&&isObject(payload)&&Array.isArray(payload.items)&&!payload.omitted){
    const index=Number(days[1]),row=payload.items[index],subject=subjects[index];
    if(!isObject(row)||!subject||subject!==row.name||subjects.filter(n=>n===subject).length!==1||
      catalogLabel(subject,80)!==subject||!Number.isSafeInteger(row.days)||Number(row.days)<0)return;
    return {record,unit:'天',value:Number(row.days),period,subject,label:subject};
  }
  const expense=field.match(/^(\d+)\.(?:summary\.)?expenseFen$/);
  if(!expense||!ledger||!Array.isArray(payload))return;
  const query=Number(expense[1]),plan=ledger.plans[query],result=ledger.results[query];
  const row=payload[query],summary=row?.summary??row;
  if(!plan||!result||plan.records||plan.offset||plan.limit||plan.types.length!==1||plan.types[0]!=='expense'||
    !isObject(summary)||row.omitted||summary.omitted||summary.status==='empty'||!result.summary.matched||
    summary.expenseFen!==result.summary.expenseFen||!Number.isSafeInteger(summary.expenseFen))return;
  const filters=plan.where.map(f=>(f.op==='excludes'?'排除':'')+f.values.join('、')).join(' 且 ');
  if(filters&&catalogLabel(filters,100)!==filters)return;
  const subject=plan.where.length===1&&plan.where[0].op==='equals'&&plan.where[0].values.length===1?filters:undefined;
  return {record,query,subject,period:plan,unit:'元',value:result.summary.expenseFen,label:filters?filters+'支出':'所选范围支出'};
}

const samePeriod=(a?:Period,b?:Period)=>!!a&&!!b&&a.from===b.from&&a.to===b.to;
function exclude(total:Actual,part:Actual){
  if(!samePeriod(total.period,part.period)||total.record!==part.record||total.query===undefined||part.query===undefined||
    total.query===part.query||!total.record.ledger)return;
  const {plans,results}=total.record.ledger;
  const all=results[total.query],subset=results[part.query];
  // 两组必须来自同一份账本快照。仅扣除汇总中的净额，不能用逐笔原额替换冲抵后的金额。
  if(!plans[part.query].where.length||all.summary.reimburseMode!==subset.summary.reimburseMode||
    !all.rows?.length||!subset.rows?.length||all.rows.length!==all.totalRows||subset.rows.length!==subset.totalRows)return;
  const key=(r:typeof all.rows[number])=>JSON.stringify([r.id,r.createdAt,r.updatedAt,r.date,r.amount,r.kind]);
  const ids=new Set(all.rows.map(key));
  if(ids.size!==all.totalRows||!subset.rows.every(r=>ids.delete(key(r))))return;
  // 单独按条件筛选时，退款本身也可能命中。它与原单在总表中必须一起保留或一起排除。
  for(const row of all.rows){
    if(row.linkedTo===undefined)continue;
    const parent=all.rows[row.linkedTo];
    if(!parent||ids.has(key(parent))!==ids.has(key(row)))return;
  }
  const value=total.value-part.value;
  if(Number.isSafeInteger(value))return {...total,value};
}

function measure(raw:string,unit:string){
  if(!raw.endsWith(unit))return;
  const n=raw.slice(0,-unit.length).trimEnd();
  if(unit==='元'){
    if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(n))return;
    try{return parseYuanToFen(n);}catch{return;}
  }
  if(/^\d+$/.test(n)&&Number.isSafeInteger(Number(n)))return Number(n);
}

// 在 parseTaskObject 验过语法、路径与重复键后保留 JSON 原始数值，避免浮点舍入掩盖非法精度。
function numericToken(text:string,path:string[]):string{
  const raw=text.replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    token=>token.startsWith('"')?token:JSON.stringify(token));
  return path.reduce((value,key)=>value[key],JSON.parse(raw));
}

interface Limit {value:number;label:string;quote?:string;merge?:boolean;per?:string}
function limit(bound:Bound,actual:Actual,approved:Receipts,history:Receipts):Limit|undefined{
  const {ref,path,literal}=bound;
  if(!/^[EH][1-9]\d*$/.test(ref))return;
  const receipts=ref[0]==='H'?history:approved;
  const item=receipts[Number(ref.slice(1))-1];
  if(!complete(item)||typeof item.content!=='string'||item.content.length>6000)return;
  const source=catalogLabel(item.source,160);
  if(!source||path.some(k=>catalogLabel(k,40)!==k))return;
  const {unit,period,subject}=actual;
  const sameSource=receipts.filter(r=>complete(r)&&typeof r.content==='string'&&catalogLabel(r.source,160)===source);
  if(sameSource.length>1){
    // 同一服务的不同查询必须能由可见对象区分。仅有编号或相同量值都不能建立归属。
    if(!subject||!path.length)return;
    try{
      const names=sameSource.map(r=>parseTaskObject(String(r.content)).subject);
      if(names.some(n=>typeof n!=='string'||!n)||new Set(names).size!==names.length||!names.includes(subject))return;
    }catch{return;}
  }
  let field:unknown=item.content.trim(),merge:boolean|undefined;
  let parent:Record<string,unknown>|undefined;
  if(path.length){
    try{field=parseTaskObject(item.content);}catch{return;}
    for(const key of path){
      if(!isObject(field)||!Object.hasOwn(field,key)||field.omitted||field.expired||field.partial||
        field.subject!==undefined&&field.subject!==subject||field.currency!==undefined&&(unit!=='元'||field.currency!=='CNY')||
        field.unit!==undefined&&field.unit!==unit||field.单位!==undefined&&field.单位!==unit)return;
      const fits=(window:unknown)=>isObject(window)&&period&&period.from===window.from&&period.to===window.to;
      if('period' in field&&!fits(field.period)||('from' in field||'to' in field)&&!fits(field))return;
      if('merge' in field){
        if(typeof field.merge!=='boolean'||merge!==undefined&&merge!==field.merge)return;
        merge=field.merge;
      }
      parent=field;
      field=field[key];
    }
  }
  const label=[source,...path].join(' · ');
  if(typeof field==='number'){
    // 多个裸数字共用一个单位时，不能猜测哪一个是量、哪一个是编号。
    if(!parent||(parent.unit??parent.单位)!==unit||literal!==undefined||
      Object.values(parent).filter(v=>typeof v==='number').length!==1)return;
    field=numericToken(item.content,path)+unit;
  }
  if(typeof field!=='string')return;
  const value=measure(literal??field,unit);
  if(value===undefined)return;
  if(literal!==undefined&&literal!==field){
    // 短句只引用一个明确的带单位原文片段，保留限定条件。不能从服务文字推导新的合并许可。
    const pos=field.indexOf(literal);
    if(unit==='元'||pos<0||field.length>100||!catalogLabel(field,100)||/[\r\n…]/u.test(field))return;
    const before=field.slice(0,pos),after=field.slice(pos+literal.length);
    if(/[+\-−.,，\d]\s*$/u.test(before)||after&&!/^[\s，。；、,.;]/u.test(after))return;
    const month=before.match(/^(?:(\d{4})年)?(\d{1,2})月/);
    if(month&&(!period||[period.from,period.to].some(day=>!isActionDay(day)||month[1]&&day.slice(0,4)!==month[1]||
      Number(day.slice(5,7))!==Number(month[2]))))return;
    if(/\p{N}/u.test(before.slice(month?.[0].length??0)+after))return;
    return {value,label,quote:field,merge};
  }
  const key=path.at(-1);
  const per=parent?.per??(key?.startsWith('每')?key.slice(1):undefined);
  if(per!==undefined&&(typeof per!=='string'||!quantityUnits.some(u=>u===per)))return;
  return {value,label,merge,per};
}

function show(n:number,unit:string){
  return (unit==='元'?formatFen(n):String(n))+' '+unit;
}

export function renderCalculation(input:unknown,approved:Receipts,records:readonly TaskData[],history:Receipts,lookup:Lookup){
  try{assertMcpArgs(parameters,input);}catch{return;}
  const {actual,op,remove,other,bound}=input as Calculation;
  if(remove&&privateSlot.test(remove)||other&&privateSlot.test(other))return;
  const first=local(actual,approved,records,lookup);
  if(!first)return;
  const {unit,period}=first;
  const format=(n:number)=>show(n,unit);
  const lines:string[]=[];
  if(period){
    if(!isActionDay(period.to)||period.from!=='all'&&(!isActionDay(period.from)||period.from>period.to))return;
    lines.push(period.from==='all'?'截至 '+period.to:period.from===period.to?period.from:period.from+' 至 '+period.to);
  }
  let current=first;
  if(remove){
    const part=local(remove,approved,records,lookup);
    const net=part&&exclude(first,part);
    if(!net)return;
    lines.push('试算 · '+first.label+' '+format(first.value)+'，排除'+part.label+' '+format(part.value)+'，余下 '+format(net.value)+'。');
    if(!bound)return lines.join('\n');
    current={...net,label:'试算支出'};
  }
  if(!bound)return;
  const rule=limit(bound,current,approved,history);
  if(!rule)return;
  const reference=rule.label+' · '+format(rule.value);
  if(op==='divide'){
    if(!isLocalCalculation(input)||!rule.value)return;
    const n=BigInt(current.value),size=BigInt(rule.value),groups=(n+size-1n)/size;
    return [current.label+' '+format(current.value)+'，'+reference+'。','整组需要 '+groups+' '+(rule.per||'组')+'，多出 '+format(Number(groups*size-n))+'。'].join('\n');
  }
  const compare=(item:Actual)=>{
    const difference=item.value-rule.value;
    if(!Number.isSafeInteger(difference))return;
    const relation=!difference?'与参照值相同':(difference>0?'超出 ':unit==='元'?'比参照值少 ':'较参照值不足 ')+format(Math.abs(difference));
    return item.label+' '+format(item.value)+'，'+relation+'。';
  };
  const line=compare(current);
  if(!line)return;
  lines.push(line);
  if(other){
    const second=local(other,approved,records,lookup);
    if(!second||unit!=='天'||second.unit!==unit||!samePeriod(period,second.period)||current.subject===second.subject||
      !limit(bound,second,approved,history))return;
    const next=compare(second);
    if(!next)return;
    lines.push(next);
  }
  lines.push('参照值 · '+reference+(rule.merge===false?' · 不可合并':''));
  if(rule.quote)lines.push('原文「'+rule.quote+'」');
  return lines.join('\n');
}
