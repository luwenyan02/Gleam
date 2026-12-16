import type {TaskData} from './taskData';

// 单位仅供本机提取和核算使用。不能用账款、序号、日期或附带的其他数字替代数量。
export const quantityUnits=['毫米','厘米','分米','千米','公里','米','毫升','升','千克','公斤','克',
  '个','件','枚','包','箱','盒','组','本','卷','张','页','根','份','瓶','套','只','条','片','支','袋','对','双','颗','粒'] as const;

export interface LocalQuantity {ref:string;value:number;unit:string;snapshot:string}
const quantities=new WeakMap<TaskData,LocalQuantity>();
export const version=(record:TaskData)=>JSON.stringify([record.payload,record.life?.result]);

export function grantQuantity(record:TaskData,q:LocalQuantity){
  if(q.snapshot===version(record))quantities.set(record,q);
}

/** 批准仅对当前任务的同一条原始记录生效。序列化、历史副本和模型自填的代号不能恢复取值。 */
export function localQuantity(record:TaskData,ref:string){
  const q=quantities.get(record);
  if(q&&q.ref===ref&&q.snapshot===version(record))return {value:q.value,unit:q.unit};
}

export const maskedCode='（编号已遮盖）',maskedNumber='（数字已遮盖）';
export function isMaskedValue(value:string){
  const plain=value.normalize('NFKC');
  return [maskedCode,maskedNumber].some(label=>plain.includes(label.normalize('NFKC')));
}
