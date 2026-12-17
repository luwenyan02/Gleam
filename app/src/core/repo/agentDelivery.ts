import {isObject} from '../mcpSchema';
import {catalogLabel} from '../mcpCatalog';
import {parseTaskObject} from '../taskLoop';
import {coverGoals,type TaskState} from './agentState';
import type {ApprovedResult} from './taskSummary';
import {ledgerFields} from './ledgerAnchors';
import type {TaskData} from './taskData';
import {checkedDays,dateMentions,habitsIn} from './agentDateFields';
export {dateMentions} from './agentDateFields';

const label=(v:unknown):v is string=>typeof v==='string'&&!!v&&catalogLabel(v,128)===v;

// 短代号不能按子串匹配，防止两个相邻编号相互背书。
function shown(text:string,value:string){
  for(let i=text.indexOf(value);i>=0;i=text.indexOf(value,i+1)){
    if(i&&/^\w/.test(value)&&/\w/.test(text[i-1]))continue;
    if(/\w$/.test(value)&&/\w/.test(text[i+value.length]??''))continue;
    return true;
  }
  return false;
}

// 外部服务只使用已经同意回传的非敏感短字段。每个可核对的清单列须在同一行内
// 对应唯一记录。清单可重新排序，跨行拼接、遗漏和同名歧义不能作为独立证据。
// 值与原件字段路径在展示时绑定，同值别名不能重复贡献证据。
type DisplayFields=Map<string,string>;
function boundColumns(rows:Record<string,unknown>[],text:string,path:string,fieldsOut:DisplayFields){
  const lines=text.split(/[\n;；。]/).map(line=>line.trim()).filter(Boolean);
  const numbered=lines.filter(line=>/^\d+[.、）)]/.test(line));
  const fields=rows.map(r=>Object.entries(r).filter((p):p is [string,string]=>label(p[1])));
  const sets=fields.map(f=>new Set(f.map(([,v])=>v)));
  const used=new Map<number,Set<string>>();
  const values=[...new Set(sets.flatMap(set=>[...set]))];
  const sections=numbered.length?numbered:lines.flatMap(line=>{
    const hits=values.filter(v=>shown(line,v));
    return sets.some(set=>hits.every(v=>set.has(v)))?[line]:line.split(/[,，]/);
  });
  for(const line of sections){
    const found=values.filter(v=>shown(line,v));
    if(!found.length)continue;
    const owners=sets.flatMap((set,i)=>found.every(v=>set.has(v))?[i]:[]);
    if(!owners.length){
      // 未编号的同一列可以直接并列或比较。不能借此拼接不同列，或当作逐行交付。
      const sameColumn=!numbered.length&&fields.some(row=>row.some(([key])=>
        found.every(value=>rows.some(r=>r[key]===value))));
      if(!sameColumn)return false;
      continue;
    }
    if(owners.length>1)continue;
    const i=owners[0];
    const visible=new Set(fields[i].filter(([,v])=>found.includes(v)).map(([key])=>key));
    if(used.has(i)){
      if(numbered.length)return false;
      for(const key of used.get(i)!)visible.add(key);
    }
    used.set(i,visible);
  }
  if(used.size!==rows.length)return true;
  const complete=[...used.get(0)!].filter(k=>[...used.values()].every(s=>s.has(k)));
  for(const k of complete)fieldsOut.set(JSON.stringify(rows.map(r=>r[k])),path+'[*]['+JSON.stringify(k)+']');
  return true;
}

function externalFields(raw:string,text:string){
  const values:DisplayFields=new Map();
  if(!raw||raw.length>6000)return values;
  let data:unknown;
  try{
    const wrapper=parseTaskObject('{"data":'+raw+'}');
    if(Object.keys(wrapper).length!==1)return values;
    data=wrapper.data;
  }catch{
    if(label(raw)&&shown(text,raw))values.set(raw,'$');
    return values;
  }
  let invalid=false;
  function visit(value:unknown,path:string){
    if(isObject(value)){
      const pairs=Object.entries(value);
      for(const [key,v] of pairs){
        const field=path+'['+JSON.stringify(key)+']';
        let explicit=false;
        if(label(key)&&shown(text,key)&&(label(v)||Array.isArray(v)&&v.every(label))){
          for(const part of text.split(/[,，;；。\n]/)){
            const [name,body]=part.split(/[:：]/);
            if(body&&name.trim()===key){
              explicit=true;
              if(![v].flat().some(x=>shown(body,x)))invalid=true;
            }
          }
        }
        if(explicit&&label(v))values.set(JSON.stringify([key,v]),field);
        else visit(v,field);
      }
    }
    else if(Array.isArray(value)){
      if(!value.length||value.length>32)return;
      if(value.every(isObject)){
        if(!boundColumns(value,text,path,values))invalid=true;
      }else if(value.every(v=>label(v)&&shown(text,v)))values.set(JSON.stringify(value),path);
    }else if(label(value)&&shown(text,value))values.set(value,path);
  }
  visit(data,'$');
  return invalid?undefined:values;
}

// 生活投影只从获准展示的字段取证，元数据、行号、原件 ID 和来源摘要均不能凑数。
// 打卡的数量由 verifiedText 独立核对，首末日另行绑定；同日两次引用不扩大来源范围。
function localFields(content:unknown,text:string){
  if(Array.isArray(content))return ledgerFields(content,text);
  const facts:DisplayFields=new Map();
  if(!isObject(content)||!Array.isArray(content.items))return facts;
  const items=content.items;
  if(content.omitted||items.some(r=>isObject(r)&&r.matchOnly))return;
  const path=(item:unknown)=>'$.items['+items.indexOf(item)+'].';
  const dates=dateMentions(text);
  const habits=habitsIn(content);
  if(habits.length){
    for(const h of habits){
      if(habits.length>1&&!text.includes(h.name))continue;
      if(new RegExp('(?<![\\d.])'+h.days+'\\s*天').test(text))facts.set(h.name+' '+h.days+' 天',path(h)+'days');
      for(const name of ['first','latest'] as const)if(dates.some(d=>h[name]?.endsWith(d.value)))
        facts.set(h.name+' '+h[name],path(h)+name);
    }
    return facts;
  }
  const rows=content.items.filter(isObject);
  const named=rows.every(r=>label(r.title));
  const titles=(line:string)=>rows.filter(r=>label(r.title)&&shown(line,r.title));
  const clauses=text.split(/[\n;；。]/).flatMap(line=>
    named&&titles(line).length>1?line.split(/[,，]/):[line]);
  for(const line of clauses){
    const days=dateMentions(line);
    const names=named?titles(line):[];
    if(names.length){
      const kinds=rows.filter(r=>label(r.kind)&&line.includes(r.kind)).map(r=>r.kind);
      const matching=names.filter(r=>(days.length!==1||typeof r.date!=='string'||r.date.endsWith(days[0].value))
        &&(!kinds.length||kinds.includes(r.kind)));
      if(!matching.length)return;
      if(matching.length===1)facts.set(String(matching[0].title),path(matching[0])+'title');
    }
    for(const row of rows){
      if(typeof row.date==='string'&&days.some(d=>String(row.date).endsWith(d.value)))facts.set(row.date,path(row)+'date');
      const quote=typeof row.excerpt==='string'?row.excerpt.split(' · ').at(-1):undefined;
      if(quote&&line.includes(quote.normalize('NFKC')))facts.set(quote,path(row)+'excerpt');
    }
  }
  return facts;
}

function displayed(item:ApprovedResult,text:string){
  return typeof item.content==='string'?externalFields(item.content,text):localFields(item.content,text);
}

export function validateObservedFields(text:string,approved:readonly ApprovedResult[],question='',records:readonly TaskData[]=[]){
  const normalized=text.normalize('NFKC').replaceAll('*','');
  return checkedDays(normalized,approved,question,records)&&approved.every(a=>{
    if(a.partial||a.empty)return true;
    return displayed(a,normalized)!==undefined;
  });
}

/** 失败或截断时只保留显式、有完整可见字段的子集。绝不按执行先后猜测目标。 */
export function deliverAvailableGoals(state:TaskState,approved:ApprovedResult[],text:string,evidence:unknown){
  const active=state.targets.filter(t=>t.status!=='cancelled');
  if(!Array.isArray(evidence)||evidence.length!==active.length||!evidence.every(Array.isArray))return;
  const subset=active.filter((_,i)=>evidence[i].length>0);
  if(!subset.length||subset.length===active.length)return;
  const groups=evidence.filter(row=>row.length);
  // 即使子集只有一个目标，也要核对实际展示的字段。
  const probe={...state,targets:subset,goals:subset.map(t=>t.text)};
  deliverGoals(probe,approved,text,groups,undefined,true);
}

export function deliverGoals(state:TaskState,approved:ApprovedResult[],text:string,evidence?:unknown,derived?:string[],requireFields=false){
  const count=state.goals.length;
  if(!count)return evidence===undefined;
  const complete=approved.flatMap((a,i)=>a.partial?[]:[{ref:'E'+(i+1),item:a}]);
  const actual=complete.map(r=>r.ref);
  const single=complete.at(0);
  if(!single||count>6)return false;
  try{
    if(derived){
      const refs=[...new Set(derived)];
      if(!refs.length||count>refs.length||refs.some(r=>!actual.includes(r)))return false;
      // 运算与比较依赖整组操作数，任一来源缺失都会使相应推导无效。
      coverGoals(state,state.goals.map(()=>refs));
      return true;
    }
    let groups=evidence;
    if(groups===undefined)groups=state.goals.map(()=>actual);
    if(count>1&&complete.length===1&&Array.isArray(groups)&&groups.length===1){
      const shared=groups[0];
      groups=state.goals.map(()=>shared);
    }
    if(!Array.isArray(groups)||groups.length!==count||groups.some(row=>!Array.isArray(row)))return false;
    const claims=groups as string[][];
    const refs=new Set(claims.flat());
    if([...refs].some(r=>!actual.includes(r)))return false;
    if(count>1||requireFields){
      const visible=text.normalize('NFKC').replaceAll('*','');
      const fields=new Map<string,DisplayFields>();
      for(const ref of refs){
        const item=complete.find(c=>c.ref===ref)!.item;
        if(item.empty)return false;
        const visibleFields=displayed(item,visible);
        if(!visibleFields?.size)return false;
        fields.set(ref,visibleFields);
      }
      // 上限为 6 个目标。逐组核对所有共享映射，防止拿未引用的其他回执补足缺失字段。
      for(let mask=1;mask<(1<<count);mask++){
        const subset=claims.filter((_,i)=>mask&(1<<i));
        const available=new Set(subset.flat().flatMap(r=>[...fields.get(r)!.keys()]));
        if(available.size<subset.length)return false;
      }
    }
    coverGoals(state,groups);
    return true;
  }catch{return false;}
}
