import {isObject} from '../mcpSchema';
import type {ApprovedResult} from './taskSummary';
import type {TaskData} from './taskData';

// 只按写出的年月日精度核对，不补年份，不将单独的数字、时长或价格解释成日期。
export function dateMentions(text:string){
  const token=/(?<!\d)(?:(?:(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*)?(\d{1,2})\s*[日号]|(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})(?!\d)|(\d{4})\.(\d{1,2})\.(\d{1,2})(?!\d))/gu;
  return [...text.matchAll(token)].map(m=>{
    const value=[m[1]||m[4]||m[7],m[2]||m[5]||m[8],m[3]||m[6]||m[9]].filter(Boolean).map(v=>v.padStart(2,'0')).join('-');
    return {index:m.index!,end:m.index!+m[0].length,value};
  });
}

type Habit={name:string;days:number;first?:string;latest?:string};
export function habitsIn(content:unknown):Habit[]{
  if(!isObject(content)||!Array.isArray(content.items))return [];
  return content.items.filter((v):v is Habit=>isObject(v)&&typeof v.name==='string'&&Number.isSafeInteger(v.days)
    &&[v.first,v.latest].every(t=>t===undefined||typeof t==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(t)));
}

// 这里的标签只消歧显式日期字段，与工具选择、用户意图和路由无关。
function dateField(prefix:string){
  const label=prefix.match(/(首次|首日|最早|第一(?:次|天)|最晚|最近(?:一次)?|最后(?:一次|一天)?|末日|末次|first|latest)[^,，。;；!?！？\n]{0,12}$/iu)?.[1];
  return !label?undefined:/^(?:首|最早|第一|first)/i.test(label)?'first':'latest';
}

/** 日期不是数量。分别核对当前行与首末字段，不能仅凭某次统计中出现过该日期就放行。 */
export function checkedDays(text:string,approved:readonly ApprovedResult[],question:string,records:readonly TaskData[]){
  const habits=approved.flatMap(r=>r.partial||r.empty?[]:habitsIn(r.content));
  if(!habits.length)return true;
  const ranges=new Set(dateMentions(question).map(d=>d.value));
  for(const {period} of records)if(period){ranges.add(period.from);ranges.add(period.to);}
  const mixed=approved.some(r=>!habitsIn(r.content).length);
  let start=0;
  for(const {index,end,value} of dateMentions(text)){
    const prefix=text.slice(start,index);
    const field=dateField(prefix);
    const paragraph=text.slice(0,index).split(/[。！？!?；;\n]/).at(-1)!;
    const positions=habits.map(h=>paragraph.lastIndexOf(h.name));
    const last=Math.max(...positions);
    const candidates=last<0?habits:habits.filter((_,i)=>positions[i]===last);
    const isRange=[...ranges].some(d=>d.endsWith(value));
    start=end;
    if(!field&&(isRange||mixed&&!habits.some(h=>prefix.includes(h.name))))continue;
    if(field&&mixed&&last<0&&!/打卡|签到/.test(prefix))continue;
    const dates=candidates.flatMap(h=>field?[h[field]]:[h.first,h.latest]);
    if(!dates.some(d=>d?.endsWith(value)))return false;
  }
  return true;
}
