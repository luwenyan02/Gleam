import {catalogLabel} from '../mcpCatalog';
import {isObject} from '../mcpSchema';
import {parseTaskObject} from '../taskLoop';
import {readableResult} from '../taskPresentation';
import type {TaskAnswer} from './taskAgent';
import type {ApprovedResult} from './taskSummary';

// 仅当前页面可引用。原卡与核准内容必须对应，不从答复、截断数据或未授权原文恢复事实。
interface Card {
  position:number;
  original:TaskAnswer['sources'][number];
  fact:ApprovedResult;
}
const cards=new WeakMap<TaskAnswer,Card[]>();
// 只索引原件与已交付文字的交集。旧助手消息、用户问题、凭据及未核准卡片不能构造索引。
const excerpts=new WeakMap<TaskAnswer,{version:string;lines:string[]}>();
const versionOf=(answer:TaskAnswer)=>JSON.stringify([answer.reply,answer.state?.revision,answer.sources]);
export function rememberExcerpts(answer:TaskAnswer,approved:ApprovedResult[]){
  excerpts.delete(answer);
  if(answer.usedOrigin||answer.cancelled||answer.localAppendix||answer.clarify)return;
  const {reply}=answer;
  const safe=(value:unknown):value is string=>typeof value==='string'&&value.length>=2&&
    catalogLabel(value,96)===value.normalize('NFKC');
  const shown=(value:unknown):value is string=>safe(value)&&reply.includes(value);
  const sentences=reply.split(/[。！？；\n]/u);
  const lines=new Set<string>();
  for(const [index,item] of approved.entries()){
    if(item.empty||item.partial)continue;
    const {content}=item;
    const local=answer.records.find(r=>r.payload===content&&r.label===item.source);
    if(local?.life&&isObject(content)&&Array.isArray(content.items)){
      for(const row of content.items){
        if(!isObject(row)||row.matchOnly||row.source!=='diary'&&row.source!=='wish')continue;
        if(row.source==='wish'){
          const {title,kind}=row;
          if(shown(title)&&shown(kind)&&sentences.some(s=>s.includes(title)&&s.includes(kind)))
            lines.add('心愿「'+title+'」 · '+kind);
        }else if(typeof row.excerpt==='string'){
          const excerpt=row.excerpt.split(' · ').at(-1)!;
          for(const part of excerpt.split(/[。，！？；\n]/u)){
            const value=part.trim();
            // 只容许同一句内增加的排版标点，不从任意子串或模型概括还原原文。
            if(value.length>=4&&safe(value)&&sentences.some(s=>s.includes(value)||s.replace(/[，、*]/gu,'').includes(value)))
              lines.add('日记摘录「'+value+'」');
          }
        }
      }
    }
    const external=approvedCard(answer,approved,index);
    if(!external)continue;
    try{
      for(const [key,v] of Object.entries(parseTaskObject(external.text))){
        if(shown(key)&&shown(v)&&reply.includes(key+'：'+v))lines.add(key+'：'+v);
      }
    }catch{if(shown(external.text))lines.add(external.text);}
  }
  if(lines.size)excerpts.set(answer,{version:versionOf(answer),lines:[...lines].slice(0,8)});
}
export function quotedExcerpts(quoted:TaskAnswer[]){
  return quoted.flatMap(answer=>{
    const entry=excerpts.get(answer);
    return entry&&entry.version===versionOf(answer)&&!answer.cancelled&&!answer.usedOrigin?entry.lines:[];
  }).slice(0,8);
}
export function approvedCard(answer:TaskAnswer,approved:ApprovedResult[],position:number){
  const card=answer.sources[position],entry=approved[position];
  if(!card||!entry||entry.partial||entry.empty||typeof entry.content!=='string'||entry.content.length>6000||
    answer.usedOrigin||entry.source!==card.label||readableResult(entry.content)!==card.text)return;
  return {original:card,source:entry.source,text:entry.content};
}
function amount(value:unknown){
  if(typeof value==='boolean')return true;
  if(typeof value==='number')return Number.isFinite(value)&&Math.abs(value)<=Number.MAX_SAFE_INTEGER;
  return typeof value==='string'&&catalogLabel(value,48)===value&&/^[+-]?\d+(?:\.\d+)?(?:\s*[\p{L}%]{1,6})?$/u.test(value);
}
// 与本机核算共用的适用条件不能在投影中丢失。保留原路径，受限字段或不完整的父节点不降级成无条件数值。
const conditions=new Set(['unit','单位','currency','subject','from','to','merge','per']);
function project(data:Record<string,unknown>,depth=0):Record<string,unknown>|undefined{
  if(depth>=8||data.expired||data.omitted||data.partial)return;
  const fields:[string,unknown][]=[];
  let measured=false;
  for(const [key,value] of Object.entries(data)){
    if(!key||catalogLabel(key,40)!==key)continue;
    if(key==='period'){
      if(!isObject(value)||!['from','to'].every(k=>typeof value[k]==='string'&&catalogLabel(value[k],16)===value[k]))return;
      fields.push([key,{from:value.from,to:value.to}]);
    }else if(conditions.has(key)){
      if(typeof value!=='boolean'&&(typeof value!=='string'||!value||catalogLabel(value,64)!==value))return;
      fields.push([key,value]);
    }else{
      const part=isObject(value)?project(value,depth+1):amount(value)?value:undefined;
      if(part===undefined)continue;
      measured=true;
      fields.push([key,part]);
    }
  }
  if(measured&&fields.length<=12)return Object.fromEntries(fields);
}
export function indexHistoryCards(answer:TaskAnswer,approved:ApprovedResult[],positions:Set<number>){
  const output:Card[]=[];
  for(const position of positions){
    const card=approvedCard(answer,approved,position);
    if(!card||catalogLabel(card.source,120)!==card.source)continue;
    const {original,source,text}=card;
    let content:string;
    try{
      const fields=project(parseTaskObject(text));
      if(!fields)continue;
      content=JSON.stringify(fields);
      if(content.length>1024)continue;
    }catch{
      if(!amount(text))continue;
      content=text;
    }
    output.push({position,original:{...original},fact:{source,content}});
  }
  cards.set(answer,output);
}
export function historicalFacts(answer:TaskAnswer,turn:number){
  if(answer.usedOrigin||answer.cancelled||answer.localAppendix)return [];
  return (cards.get(answer)??[]).flatMap(({position,original,fact})=>{
    const current=answer.sources[position];
    return current?.label===original.label&&current.text===original.text
      ?[{...fact,source:'历史第 '+turn+' 轮 · '+fact.source}]:[];
  });
}
