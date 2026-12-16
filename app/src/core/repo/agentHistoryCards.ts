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
