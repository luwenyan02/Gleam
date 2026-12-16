import type {TaskTool} from './taskLoop';

/** 组合资格同时约束提供给模型的目录和实际批次，不能依赖协议开关拦截。 */
export function isBatchable(tool:TaskTool){
  return !tool.exclusive&&!tool.changesScope&&!tool.requires?.length;
}

function hasCapacity(quota:TaskTool['quota']){
  const n=quota?.remaining;
  return n===undefined||Number.isSafeInteger(n)&&n>0;
}

/** 只向模型提供已满足依赖的定义。动作执行后下一批才能使用新回执。 */
export function schedule(tools:TaskTool[],receipts:ReadonlySet<string>,capacity:number){
  const available=capacity>0?tools.filter(t=>hasCapacity(t.quota)&&t.requires?.every(ref=>receipts.has(ref))!==false):[];
  const candidates=available.filter(isBatchable);
  const quota=candidates[0]?.quota;
  const single=capacity<2||quota?.remaining===1&&candidates.every(t=>t.quota===quota);
  const batchable=single?[]:candidates.map(t=>t.schema.function.name);
  // 原生接口只能整轮开关。未知只读声明时仍可逐项核准、串行执行独立读取。
  const parallel=batchable.length>1&&!available.some(t=>t.changesScope||t.serial);
  return {available,batchable,parallel};
}

export function watchRegistry(available:TaskTool[]){
  const stamp=(t:TaskTool)=>JSON.stringify([t.schema,!!t.exclusive,t.requires,!!t.changesScope,!!t.serial]);
  const before=available.map(t=>({definition:stamp(t),quota:t.quota}));
  return (current:TaskTool[])=>{
    const expected=before.filter(t=>hasCapacity(t.quota));
    return current.length===expected.length&&current.every((t,i)=>t.quota===expected[i].quota&&stamp(t)===expected[i].definition);
  };
}
