import {linkedFields} from './agentPlan';
import type {TaskAnswer} from './taskAgent';
import type {ApprovedResult} from './taskSummary';
import {catalogLabel} from '../mcpCatalog';
import {isObject} from '../mcpSchema';
import {taskPreview} from '../taskPresentation';
import {AgentError,parseTaskObject,type TaskArgs,type TaskTool} from '../taskLoop';
import {approvedCard,indexHistoryCards} from './agentHistoryCards';
import {dateMentions} from './agentDateFields';
import type {TaskData} from './taskData';

/** 仅存于当前会话的核对卡中。来源键和字段名不随历史引用传给模型。 */
export interface ReceiptObject {
  objectRef:string;
  sourceRef:string;
  groupRef?:string;
  fields:Record<string,string>;
}
export interface DisplayObject extends ReceiptObject {
  label:string;
  displayIndex:number;
  shared?:string[];
}
export interface ObjectList {
  listRef:string;
  revision:number;
  local:boolean;
  items:DisplayObject[];
}
export type DisplayRow={ref:string;text:string};
export type Candidate=Pick<DisplayObject,'label'|'fields'|'shared'>;
// 同名等原因无法生成展示顺序的资料只用于否决歧义调用。它不构成可选对象。
const unresolved=new WeakMap<TaskAnswer,Candidate[]>();
export function objectCandidates(answer:TaskAnswer,groups:ObjectList[]){
  return [...groups.filter(g=>!g.local).flatMap(g=>g.items),...unresolved.get(answer)??[]];
}

export function receiptObject(ref:string,sourceRef:string,args:TaskArgs):ReceiptObject{
  const fields=Object.fromEntries(Object.entries(args).filter((pair):pair is [string,string]=>{
    if(!catalogLabel(pair[0],64))return false;
    const v=pair[1];
    return typeof v==='string'&&!!v&&!v.startsWith('@')&&catalogLabel(v,64)===v;
  }));
  return {objectRef:ref,sourceRef,fields};
}

// 兼容普通文字答复。只核对已知且一一对应的展示锚点，不从文字生成对象或重建调用参数。
export function displayedSubjects(text:string,names:readonly string[]){
  const visible=names.filter(n=>text.includes(n));
  if(visible.length<2)return visible;
  const numbered=[...text.matchAll(/^[ \t>*]*(\d+)[.、）)][ \t*]*(.*)$/gm)];
  if(numbered.length){
    const rows=numbered.map(m=>visible.filter(n=>m[2].includes(n)));
    if(numbered.length!==visible.length||rows.some((r,i)=>r.length!==1||Number(numbered[i][1])!==i+1)
      ||new Set(rows.flat()).size!==visible.length)return [];
    return rows.flat();
  }
  if(visible.some(n=>text.indexOf(n)!==text.lastIndexOf(n)))return [];
  return visible.sort((a,b)=>text.indexOf(a)-text.indexOf(b));
}

function list(rows:(ReceiptObject&{label:string})[],local:boolean,revision:number):ObjectList{
  return {listRef:crypto.randomUUID(),revision,local,items:rows.map((row,i)=>({...row,displayIndex:i+1}))};
}

// 行身份来自本轮投影。只用已显示的标题或日期区分项目，不读取原件标题、ID、笔记或其他隐藏字段。
function lifeList(record:TaskData,reply:string,sourceRef:string,revision:number){
  const data=record.payload;
  if(!isObject(data)||data.omitted||!Array.isArray(data.items)||!data.items.length)return [];
  const rows=data.items.map((item,i)=>{
    if(!isObject(item)||item.ref!==i+1||typeof item.date!=='string')return;
    const name=catalogLabel(item.title,100);
    return {ref:item.ref,date:item.date,name:name===item.title?name:''};
  });
  const sections=numberedGroups(reply);
  if(!sections||sections.length>1||sections.length&&sections[0].length!==rows.length)return [];
  const text=sections.length?sections[0].join('\n'):reply;
  const dates=dateMentions(text).filter(d=>d.value.length>2||text[d.end-1]==='日');
  const ordered:{start:number;end:number;row:ReceiptObject&{label:string}}[]=[];
  for(const row of rows){
    if(!row)return [];
    const name=row.name&&text.includes(row.name)?row.name:'';
    const unique=name&&rows.every(r=>r===row||!r?.name.includes(name));
    const matched=dates.filter(d=>row.date.endsWith(d.value));
    const day=matched.length===1&&rows.every(r=>r===row||!r?.date.endsWith(matched[0].value))?matched[0]:undefined;
    if(!unique&&!day)return [];
    const keys=[...(unique?[name]:[]),...(day?[text.slice(day.index,day.end)]:[])];
    const positions=keys.map(key=>{
      if(!sections.length)return text.indexOf(key)===text.lastIndexOf(key)?text.indexOf(key):-1;
      const lines=sections[0];
      const line=lines.findIndex(s=>s.includes(key));
      return lines.some((s,i)=>i!==line&&s.includes(key))?-1:line;
    });
    if(positions.includes(-1)||sections.length&&new Set(positions).size!==1)return [];
    const start=Math.min(...positions),end=Math.max(...positions);
    const label=[name,day&&text.slice(day.index,day.end)].filter(Boolean).join(' · ');
    ordered.push({start,end,row:{label,objectRef:sourceRef+'_'+row.ref,sourceRef,fields:{}}});
  }
  ordered.sort((a,b)=>a.start-b.start);
  if(ordered.some((a,i)=>i>0&&a.start<=ordered[i-1].end))return [];
  return [list(ordered.map(r=>r.row),true,revision)];
}

export function localLists(records:TaskData[],reply:string,shown:string[],revision=1,approved:readonly ApprovedResult[]=[]){
  const groups=records.flatMap((record,i)=>{
    if(record.life)return approved.some(a=>a.content===record.payload&&a.source===record.label&&!a.partial&&!a.empty)
      ?lifeList(record,reply,'L'+(i+1),revision):[];
    const names=record.subjects;
    if(!names?.length)return [];
    const text=shown.includes(record.local)?record.local:reply;
    const visible=displayedSubjects(text,names);
    if(!visible.length)return [];
    return [list(visible.map(label=>({objectRef:'L'+(i+1)+'_'+(names.indexOf(label)+1),
      sourceRef:'L'+(i+1),fields:{},label})),true,revision)];
  });
  const first=records[0];
  if(groups.length>1&&groups.length===records.length&&first.period&&records.every((r,i)=>
    r.sourceIds?.length===1&&r.sourceIds[0]==='habits'&&r.period?.from===first.period!.from&&
    r.period?.to===first.period!.to&&r.subjects?.length===1&&groups[i].items.length===1)){
    const rows=groups.flatMap(l=>l.items);
    const lines=reply.split('\n').filter(line=>/^\s*(?:[-*•]|\d+[.、）)])\s*/.test(line));
    const order=lines.map(line=>rows.filter(row=>line.includes(row.label)));
    if(order.length===rows.length&&order.every(r=>r.length===1)&&new Set(order.flat()).size===rows.length)
      return [list(order.flat(),true,revision)];
  }
  return groups;
}

// 同一回执下各数组分别编号。校验重复键后仍按原件的组序，而不是按字段名排序。
function receiptGroups(ref:string,source:string,text:string){
  if(text.length>6000)return [];
  let data:unknown;
  try{
    parseTaskObject('{"value":'+text+'}');
    data=JSON.parse(text);
  }catch{return [];}
  const arrays=Array.isArray(data)?[data]:isObject(data)?Object.values(data).filter(Array.isArray):[];
  if(!arrays.length||arrays.length>12)return [];
  const groups:ReceiptObject[][]=[];
  for(const [i,values] of arrays.entries()){
    if(values.length>32)return [];
    const rows:ReceiptObject[]=[];
    const groupRef=arrays.length===1?ref:ref+'.g'+(i+1);
    for(const value of values){
      const fields=typeof value==='string'?{value}:value;
      if(!isObject(fields))return [];
      const item=receiptObject(groupRef+'.'+(rows.length+1),source,fields);
      if(!Object.keys(item.fields).length)return [];
      rows.push({...item,groupRef});
    }
    if(rows.length)groups.push(rows);
  }
  return groups;
}
// 旧单清单调用者不能展平多份清单。
export function receiptRows(ref:string,source:string,text:string){
  const groups=receiptGroups(ref,source,text);
  return groups.length===1?groups[0]:[];
}

function numberedGroups(text:string){
  const groups:string[][]=[];
  for(const line of text.matchAll(/^[ \t>*]*(\d+)[.、）)][ \t*]*(.*)$/gm)){
    const number=Number(line[1]);
    if(number===1)groups.push([]);
    const last=groups.at(-1);
    if(!last||last.length+1!==number)return;
    last.push(line[2]);
  }
  return groups;
}

/** 身份在观察时已经确定。共享的属性或跨字段重名的值永远不能充当区分项。 */
export function externalList(objects:ReceiptObject[],reply:string,revision=1,rows?:DisplayRow[]){
  if(!objects.length)return;
  const counts=new Map<string,number>();
  for(const obj of objects)for(const value of Object.values(obj.fields))counts.set(value,(counts.get(value)??0)+1);
  const anchors=objects.map(o=>Object.values(o.fields).filter(v=>counts.get(v)===1&&reply.includes(v)));
  if(anchors.some(values=>!values.length))return;
  // 多个字段必须在同一展示行出现。标题、介绍文字、字段的声明顺序均不能充当行绑定。
  const labels=anchors.map(a=>a.length===1?a[0]:a.slice().sort((v,w)=>v.localeCompare(w)).join(' · '));
  if(labels.some((v,i)=>labels.some((w,j)=>i!==j&&w.includes(v))))return;
  const items=objects.map((o,i)=>({...o,label:labels[i],
    shared:Object.values(o.fields).filter(v=>(counts.get(v)??0)>1&&reply.includes(v)),
    fields:Object.fromEntries(Object.entries(o.fields).filter(([,v])=>anchors[i].includes(v)))}));
  if(!rows&&anchors.some(a=>a.length>1)){
    const groups=numberedGroups(reply);
    if(groups?.length!==1||groups[0].length!==objects.length)return;
    rows=groups[0].map(text=>({text,ref:items.find(o=>Object.values(o.fields).every(v=>text.includes(v)))?.objectRef??''}));
  }
  if(rows){
    const order=rows.map(r=>items.find(o=>o.objectRef===r.ref));
    if(order.length!==items.length||new Set(order).size!==items.length||
      order.some((o,i)=>!o||!Object.values(o.fields).every(v=>rows[i].text.includes(v))||
        items.some(t=>t!==o&&Object.values(t.fields).some(v=>rows[i].text.includes(v)))))return;
    return list(order as typeof items,false,revision);
  }
  const order=displayedSubjects(reply,labels);
  if(order.length!==items.length)return;
  return list(order.map(label=>items[labels.indexOf(label)]),false,revision);
}

// 多清单按可见分组重排，每组及每行必须唯一。缺组、串行或交叉匹配时不推断身份。
function arrayLists(arrays:ReceiptObject[][],text:string,revision:number){
  if(!arrays.length)return [];
  const sections=numberedGroups(text);
  if(!sections)return [];
  if(!sections.length){
    const result=arrays.map(group=>externalList(group,text,revision));
    if(result.some(g=>!g))return [];
    const sets=result as ObjectList[];
    const spans=sets.map(group=>({group,start:text.indexOf(group.items[0].label),end:text.indexOf(group.items.at(-1)!.label)}))
      .sort((a,b)=>a.start-b.start);
    if(spans.some((s,i)=>i>0&&s.start<=spans[i-1].end))return [];
    return spans.map(s=>s.group);
  }
  if(sections.length!==arrays.length)return [];
  const used=new Set<ReceiptObject[]>();
  const result:ObjectList[]=[];
  for(const section of sections){
    const part=section.map((line,i)=>(i+1)+'. '+line).join('\n');
    const matches=arrays.flatMap(group=>{
      const bound=externalList(group,part,revision);
      return bound?[{group,bound}]:[];
    });
    if(matches.length!==1||used.has(matches[0].group))return [];
    used.add(matches[0].group);
    result.push(matches[0].bound);
  }
  return result;
}

export function selectObject(lists:ObjectList[],item:number,group?:number){
  const selected=group===undefined?lists.length===1?lists[0]:undefined:lists[group-1];
  const row=selected?.items[item-1];
  if(!selected||!row||!Number.isSafeInteger(selected.revision)||selected.revision<1||
    selected.items.some((other,i)=>other.displayIndex!==i+1||other!==row&&
      (other.label===row.label||other.objectRef===row.objectRef)))return;
  return {selected,row};
}

/** 选定对象后约束同名字段和跨工具的唯一枚举。对第三方未声明枚举的字符串同样验证。 */
function argumentsOf(value:unknown):string[]{
  if(typeof value==='string')return [value];
  return value&&typeof value==='object'?Object.values(value).flatMap(argumentsOf):[];
}
export function bindObject(tool:TaskTool,selection?:ReturnType<typeof selectObject>,choices:Candidate[]=[]):TaskTool{
  if(selection?.selected.local||!selection&&!choices.length)return tool;
  const fn=tool.schema.function,params=fn.parameters;
  if(!isObject(params)||!isObject(params.properties))return tool;
  const row=selection?.row;
  const others=selection?[...new Set([...selection.selected.items,...choices])].filter(r=>r!==row):[];
  const properties={...params.properties};
  const fixed=new Map<string,string>();
  for(const [key,rule] of Object.entries(properties)){
    if(!row||!isObject(rule))continue;
    const options=Array.isArray(rule.enum)?rule.enum:undefined;
    const value=row.fields[key];
    if(typeof value==='string'&&others.some(r=>Object.hasOwn(r.fields,key))&&(!options||options.includes(value)))
      fixed.set(key,value);
    else if(options?.includes(row.label)&&others.some(t=>options.includes(t.label)))fixed.set(key,row.label);
  }
  for(const [key,value] of fixed)properties[key]={...properties[key] as object,enum:[value]};
  return {...tool,schema:{...tool.schema,function:{...fn,parameters:{...params,properties}}},
    validate(args,batched){
      const values=argumentsOf(args);
      const matches=values.map(v=>choices.filter(c=>c.label===v||Object.values(c.fields).includes(v)||c.shared?.includes(v)));
      const ambiguous=matches.some(group=>group.length>1&&!matches.some(set=>set.length===1&&group.includes(set[0])));
      if(ambiguous||[...fixed].some(([k,v])=>args[k]!==v)||values.some(v=>others.some(o=>o.label===v||Object.values(o.fields).some(x=>x===v))))
        throw new AgentError('arguments','参数与本次已确认的清单选项不符');
      tool.validate?.(args,batched);
    }};
}

export function objectIndex(result:TaskAnswer,approved:ApprovedResult[],snapshot:string){
  const objects:ReceiptObject[]=[];
  const arrays:ReceiptObject[][]=[];
  const positions=new Set<number>();
  const ids=new Map<string,string>();
  let revision=0;
  let displayRows:DisplayRow[]|undefined;
  function add(ref:string,source:string,args:TaskArgs,text:string){
    const position=Number(ref.slice(1))-1;
    positions.add(position);
    const groups=receiptGroups(ref,source,text);
    if(groups.length)arrays.push(...groups);
    else objects.push(receiptObject(ref,source,args));
  }
  function render(rows:DisplayRow[]){
    const text=rows.map(({text},i)=>(i+1)+'. '+text).join('\n');
    if(!externalList(objects,text,1,rows))throw new AgentError('evidence','展示条目与核对结果不符');
    // 明确声明来源的行只能引用该回执中的结果，不能把另一条回执的独有值接到这一行。
    const values=approved.map(a=>typeof a.content==='string'?linkedFields(a.content):[]);
    for(const row of rows){
      const own=values[Number(row.ref.slice(1))-1];
      if(!own||values.some(group=>group.some(v=>!own.includes(v)&&row.text.includes(v))))
        throw new AgentError('evidence','回执与结果不一致');
    }
    displayRows=rows;
    return text;
  }
  function indexObjects(text:string,rows?:DisplayRow[]){
    if(result.localAppendix&&text.endsWith(result.localAppendix))text=text.slice(0,-result.localAppendix.length);
    revision++;
    indexHistoryCards(result,approved,positions);
    const preview=taskPreview(result);
    const local=localLists(result.records,text,preview?[preview]:[],revision,approved);
    const list=externalList(objects,text,revision,rows);
    let sets=arrayLists(arrays,text,revision);
    if(!sets.length&&preview&&preview===result.sources[0].text&&!numberedGroups(text)?.length){
      // 卡片采用回执里的原始组序。只有完整核准的卡片可以作为可见次序。
      sets=arrays.flatMap(group=>{
        const position=Number(group[0].objectRef.split('.')[0].slice(1))-1;
        const card=approvedCard(result,approved,position);
        if(!card)return [];
        const lines=group.map(o=>({ref:o.objectRef,text:Object.values(o.fields).filter(v=>card.original.text.includes(v)).join(' ')}));
        return externalList(group,lines.map(r=>r.text).join('\n'),revision,lines)??[];
      });
      if(sets.length!==arrays.length)sets=[];
    }
    if(list)sets.unshift(list);
    result.objectLists=[...local,...sets];
    const bound=new Set(sets.flatMap(group=>group.items.map(item=>item.objectRef)));
    unresolved.set(result,[...objects,...arrays.flat()].flatMap(item=>{
      if(bound.has(item.objectRef))return [];
      const visible=Object.values(item.fields).filter(v=>text.includes(v));
      return visible.length?[{label:'',fields:{},shared:visible}]:[];
    }));
    for(const group of result.objectLists){
      const id=JSON.stringify(group.items.map(r=>r.objectRef).sort());
      group.listRef=ids.get(id)??group.listRef;
      ids.set(id,group.listRef);
    }
    result.displayOrder=sets.length===1?sets[0].items.map(o=>o.label):undefined;
    if(sets.length)result.objectSnapshot=snapshot;
    const values=approved.flatMap(r=>typeof r.content==='string'&&!r.partial?linkedFields(r.content):[]);
    const shown=[...new Set(values)].filter(v=>text.includes(v)).slice(0,12);
    result.visibleValues=shown.length?shown:undefined;
  }
  return {add,render,get multiple(){return objects.length>1;},
    display:(text:string)=>indexObjects(text,displayRows),refresh:indexObjects};
}
