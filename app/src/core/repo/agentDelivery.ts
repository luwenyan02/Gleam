import {isObject} from '../mcpSchema';
import {catalogLabel} from '../mcpCatalog';
import {parseTaskObject} from '../taskLoop';
import {coverGoals,type TaskState} from './agentState';
import type {ApprovedResult} from './taskSummary';

// 提交映射前验证可见的回执内容。单份数据支持多个目标时，每个独立字段或清单只计一次。
// 只处理有界、完整的数据。既不把顶层对象名算作事实，也不从自然语言猜测依赖关系。
function anchors(value:unknown,text:string):string[]{
  if(typeof value!=='string'||!value||value.length>6000)return [];
  function visible(v:unknown):boolean{
    if(Array.isArray(v))return v.length>0&&v.length<=32&&v.every(visible);
    if(isObject(v))return Object.keys(v).length>0&&Object.values(v).every(visible);
    if(typeof v!=='string'||!v||catalogLabel(v,128)!==v)return false;
    return text.includes(v);
  }
  let parsed:unknown;
  try{parsed=parseTaskObject('{"data":'+value+'}').data;}
  catch{return visible(value)?[value]:[];}
  const fields=isObject(parsed)?Object.values(parsed):[parsed];
  return [...new Set(fields.filter(visible).map(v=>JSON.stringify(v)))];
}

export function deliverGoals(state:TaskState,approved:ApprovedResult[],text:string,evidence?:unknown,derived?:string[]){
  const count=state.goals.length;
  if(!count)return evidence===undefined;
  const complete=approved.flatMap((a,i)=>a.partial?[]:[{ref:'E'+(i+1),item:a}]);
  const actual=complete.map(r=>r.ref);
  const single=complete.at(0);
  if(!single)return false;
  try{
    if(derived){
      const refs=[...new Set(derived)];
      if(!refs.length||count>refs.length)return false;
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
    if(count>1){
      const required=new Map<string,number>();
      for(const row of groups){
        for(const ref of row)required.set(ref,(required.get(ref)??0)+(row.length===1?1:0));
      }
      for(const [ref,uses] of required){
        const item=complete.find(c=>c.ref===ref)?.item;
        if(!item||item.empty)return false;
        if(typeof item.content==='string'){
          const visible=anchors(item.content,text);
          if(visible.length<Math.max(1,uses))return false;
        }else if(uses>1)return false;
      }
      // 多个目标共用同一组回执时，该组至少有同等数量的独立事实。
      if([...required].reduce((n,[ref])=>{
        const value=complete.find(c=>c.ref===ref)?.item.content;
        return n+(typeof value==='string'?anchors(value,text).length:1);
      },0)<count)return false;
    }
    coverGoals(state,groups);
    return true;
  }catch{return false;}
}
