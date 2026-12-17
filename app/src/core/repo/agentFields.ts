import {isObject,assertMcpArgs,supportsMcpSchema} from '../mcpSchema';
import {MCP_TOOL_BUDGET} from '../agentCatalog';
import {catalogLabel} from '../mcpCatalog';
import {AgentError,parseTaskObject,type TaskTool,type TaskArgs} from '../taskLoop';
import {readableResult} from '../taskPresentation';
import {concealedCodes,concealedNumbers,taskLifeProjection,wishQuantity} from './lifeEvidence';
import {type LocalQuantity,grantQuantity,version,maskedCode,maskedNumber} from './agentQuantities';
import {hasDependencyRef} from './agentDependencies';
import type {TaskData} from './taskData';
export {localQuantity} from './agentQuantities';

// 只在本机枚举短区间。先检查宽度再分配，不能将不可信范围展开进模型的工具定义。
function candidates(rule:Record<string,unknown>):number[]{
  if('enum' in rule)return Array.isArray(rule.enum)&&rule.enum.length<=64&&rule.enum.every(Number.isSafeInteger)
    ?[...new Set<number>(rule.enum)]:[];
  const {minimum,maximum}=rule;
  if(typeof minimum!=='number'||typeof maximum!=='number'||!Number.isSafeInteger(minimum)||
    !Number.isSafeInteger(maximum)||maximum<minimum||maximum-minimum>=64)return [];
  return Array.from({length:maximum-minimum+1},(_,i)=>minimum+i);
}

const referenceFor=(refs:string[],code:boolean)=>({type:'string',enum:refs.filter(r=>r.startsWith(code?'@code':'@field')),
  description:code?'摘录中对应位置的 codeRef，服务调用前单独核对实际编号。':'摘录中对应位置的 numberRef，服务调用前单独核对实际数字。'});
const localReference=(args:unknown)=>/@(?:code|quantity|field)\d+/i.test(JSON.stringify(args));
const unresolved=(args:unknown)=>localReference(args)||hasDependencyRef(args);
interface Option {
  key:string;rule:Record<string,unknown>;reference:ReturnType<typeof referenceFor>;
  choices:(number|string)[];
}
function fits(rule:Record<string,unknown>,value:string|number){
  try{assertMcpArgs({type:'object',properties:{value:rule}},{value});return true;}catch{return false;}
}
function options(tool:TaskTool,refs:string[]){
  const parameters=tool.schema.function.parameters;
  if(!isObject(parameters)||!isObject(parameters.properties)||!supportsMcpSchema(parameters))return [];
  // 跨字段约束可能把某个选项收窄到唯一值，不能单独为该参数提供代号。
  if(['allOf','oneOf','anyOf','not','const','enum','$ref'].some(k=>k in parameters))return [];
  const entries:Option[]=[];
  const integer=referenceFor(refs,false),code=referenceFor(refs,true);
  for(const [key,rule] of Object.entries(parameters.properties)){
    if(!isObject(rule)||'x-mcp-header' in rule)continue;
    // 仅依据工具约束判定，不以本机实际值筛选工具、候选或者代号。
    if(rule.type==='integer'&&integer.enum.length){
      const choices=candidates(rule);
      if(choices.filter(v=>v>=1&&v<=999&&fits(rule,v)).length>=2)
        entries.push({key,rule,choices,reference:integer});
    }
    if(rule.type==='string'&&code.enum.length){
      if(['allOf','oneOf','anyOf','not','const','$ref'].some(k=>k in rule))continue;
      const {minLength=0,maxLength=10}=rule;
      if(typeof minLength!=='number'||typeof maxLength!=='number'||!Number.isSafeInteger(minLength)||
        !Number.isSafeInteger(maxLength)||Math.max(2,minLength)>Math.min(10,maxLength))continue;
      if('enum' in rule&&(!Array.isArray(rule.enum)||rule.enum.length>64||
        !rule.enum.every(v=>typeof v==='string')))continue;
      const choices=[...new Set<string>(Array.isArray(rule.enum)?rule.enum:[])];
      if('enum' in rule&&choices.filter(v=>/^[a-zA-Z0-9]{2,10}$/.test(v)&&/[a-zA-Z]/.test(v)&&/\d/.test(v)&&fits(rule,v)).length<2)continue;
      entries.push({key,rule,choices,reference:code});
    }
  }
  // 用一位占位符测量每项新增长度，避免把候选列表按不可信字段数复制后才拦截。
  const extra=entries.reduce((n,{reference})=>n+JSON.stringify({anyOf:[0,reference]}).length-1,0);
  return JSON.stringify(tool.schema).length+extra<=MCP_TOOL_BUDGET?entries:[];
}

interface Field {id:string; ref:string; value:string|number; line:string}
interface UsedField extends Field {key:string;choices:Option['choices']}

/** 旧代号只在原任务有效。按生成的引用和原位置还原遮盖，不改动历史原件。 */
export function stripFieldRefs(payload:unknown):unknown{
  if(!isObject(payload)||!Array.isArray(payload.items))return payload;
  const items=payload.items.map(item=>{
    if(!isObject(item))return item;
    if(item.source==='wish'&&Array.isArray(item.quantities)){
      const {quantities:_,...rest}=item;
      return rest;
    }
    if(item.source!=='diary'||typeof item.excerpt!=='string'||!item.excerpt.startsWith('正文 · '))return item;
    const {numberRef,codeRef,excerpt,...rest}=item;
    const refs=[numberRef,codeRef].flat().filter(r=>r!==undefined);
    if(!refs.length||refs.some(ref=>typeof ref!=='string'||!/^@(?:code|field)[1-9]\d*$/.test(ref)))return item;
    return {...rest,excerpt:excerpt.replace(/〈(@(?:code|field)\d+)〉/g,(tag,ref:string)=>refs.includes(ref)?'…':tag)};
  });
  return {...payload,items};
}

/** 每次任务重新建立映射。展示时不试探候选值是否命中，只有选择了动作才在本机解析。
 * 原始参数仍须通过工具定义校验、原件复查、逐次核准和重复请求检查。 */
export function fieldReferences(){
  const pending=new Map<string,Field>(),active=new Map<string,Field>();
  const local=new Map<TaskData,LocalQuantity>();
  let quantityCount=0,fieldCount=0;
  const running=new WeakMap<TaskArgs,{used:UsedField[];approved:boolean}>();
  const delivered=new Map<Field['id'],string>();
  const concealedOptions=new Set<string|number>();
  function project(record:TaskData,tools:TaskTool[]){
    const life=record.life?.result;
    if(!life||!isObject(record.payload)||!Array.isArray(record.payload.items))return;
    const next=new Map<string,Field>();
    const projection=taskLifeProjection(life);
    if(JSON.stringify(record.payload)!==JSON.stringify(projection))return;
    const quantity=wishQuantity(life);
    if(quantity&&projection.items.length===1){
      const ref='@quantity'+(++quantityCount);
      record.payload={...projection,items:[{...projection.items[0],quantities:[{ref,unit:quantity.unit}]}]};
      local.set(record,{ref,...quantity,snapshot:version(record)});
      return;
    }
    if(!tools.length)return;
    const items=record.payload.items.map((data,i)=>{
      const item=projection.items[i],row=item&&life.rows[item.ref-1];
      if(!row||!isObject(data)||data.ref!==item.ref||data.excerpt!==item.excerpt||data.date!==row.date)return data;
      const slots=[...concealedNumbers(row,item,life.rows),...concealedCodes(row,item,life.rows)];
      if(!slots.length)return data;
      const excerpt=item.excerpt.slice('正文 · '.length);
      const markers=new Map<number,string>();
      const refs=slots.map(({value,position,offset})=>{
        const ref=(typeof value==='string'?'@code':'@field')+(fieldCount+next.size+1);
        const line=row.date+'　'+excerpt.slice(0,offset)+value+excerpt.slice(offset+1);
        next.set(ref,{id:JSON.stringify([row.id,row.createdAt,row.updatedAt,position]),ref,value,line});
        markers.set(offset,'〈'+ref+'〉');
        return ref;
      });
      const marked=excerpt.replace(/…/g,(m,i:number)=>markers.get(i)??m);
      const key=typeof slots[0].value==='string'?'codeRef':'numberRef';
      return {...data,excerpt:'正文 · '+marked,[key]:refs.length===1?refs[0]:refs};
    });
    if(!next.size)return;
    const refs=[...active.keys(),...pending.keys(),...next.keys()];
    const offered=new Set(tools.flatMap(t=>options(t,refs).flatMap(e=>e.reference.enum)));
    const selected=items.map((data,i)=>{
      const ref=isObject(data)?data.codeRef??data.numberRef:undefined;
      return offered.has(Array.isArray(ref)?ref[0]:ref)?data:projection.items[i];
    });
    if(![...next.keys()].some(ref=>offered.has(ref)))return;
    // 同批有些引用可能没有适用的工具，不能让后续批次复用已分配的位置。
    fieldCount+=next.size;
    for(const [ref,field] of next)if(offered.has(ref))pending.set(ref,field);
    record.payload={...record.payload,items:selected};
  }
  // 先取得摘录、后发现工具时，仅为本轮已经核准的摘录补充位置标记。
  // 先生成待核对的副本，不得改写旧观察、总结重试快照或实值。
  function additionalRefs(records:TaskData[],tools:TaskTool[]){
    if(active.size||!tools.length)return [];
    return records.flatMap(record=>{
      if(!record.life?.result?.model.items.some(item=>item.source==='diary'))return [];
      const before=isObject(record.payload)?record.payload.items:undefined;
      const copy={...record};
      project(copy,tools);
      if(!Array.isArray(before)||!isObject(copy.payload)||!Array.isArray(copy.payload.items))return [];
      return copy.payload.items.flatMap((row,i)=>row!==before[i]&&isObject(row)&&(row.numberRef||row.codeRef)?
        [{date:row.date,ref:row.ref,excerpt:row.excerpt,numberRef:row.numberRef,codeRef:row.codeRef}]:[]);
    });
  }
  function activate(){
    for(const [key,value] of pending)active.set(key,value);
    for(const [record,q] of local)grantQuantity(record,q);
    local.clear();
    pending.clear();
  }
  function redacted(args:TaskArgs){
    const used=running.get(args)?.used;
    return used?Object.fromEntries(Object.entries(args).filter(([k])=>!used.some(f=>f.key===k))):args;
  }
  function sanitize(args:TaskArgs,text:string){
    const request=running.get(args);
    if(!request)return text;
    // 只遮盖此次实际使用的字段。按 ASCII 编号核对常见转义，全角和大小写变化不能绕开遮盖。
    const mask=(value:string)=>{
      for(const field of request.used){
        if(typeof field.value!=='string')continue;
        const normalized=value.normalize('NFKC').replace(/(?:\\u00|%)([0-9a-f]{2})/gi,(match,hex:string)=>{
          const char=String.fromCharCode(parseInt(hex,16));
          return /[A-Za-z0-9]/.test(char)?char:match;
        });
        const masked=normalized.replace(new RegExp(field.value,'gi'),maskedCode);
        if(masked!==normalized)value=masked;
      }
      return value.replace(/[0-9０-９]+/gu,s=>
        request.used.some(f=>Number(s.normalize('NFKC'))===f.value)?maskedNumber:s);
    };
    const plain=readableResult(text);
    const masked=mask(plain);
    if(masked===plain&&mask(text)===text)return text;
    // 合法短回执的独立字段可继续按原路径核验。敏感键、歧义对象和非结构化文字只能交付脱敏文本。
    if(text.length<=6000&&request.used.some(f=>typeof f.value==='string')){
      try{
        parseTaskObject(text);
        // 只替换字符串值的原始区间，不能重新序列化而改变金额精度、键顺序或其他字段的字面量。
        const clean=text.replace(/"(?:\\.|[^"\\])*"/g,(token,offset:number)=>{
          const value=JSON.parse(token);
          if(mask(value)===value)return token;
          if(text.slice(offset+token.length).trimStart().startsWith(':'))throw new Error();
          return 'null';
        });
        const display=readableResult(clean);
        if(mask(clean)===clean&&mask(display)===display)return clean;
      }catch{/* 沿用下方文字遮盖。 */}
    }
    return masked;
  }
  function approval(args:TaskArgs){
    const request=running.get(args);
    if(!request)return '';
    const lines=request.used.map(f=>(catalogLabel(f.key,64)||'参数')+' ← '+f.ref+' · '+f.line);
    return '\n请核对日记来源与实际参数。摘录保留在本机。\n'+lines.join('\n')+'\n';
  }
  function confirmed(args:TaskArgs){
    const request=running.get(args);
    if(request)request.approved=true;
  }
  function localText(){
    return delivered.size?'本机核对 · 日记摘录\n'+[...delivered.values()].join('\n'):'';
  }
  // 枚举不构成核验依据。正文去除字段代号和未证实的候选数字，实际值只出现在本机摘录中。
  function forDisplay(text:string){
    text=text.replace(/〈?@(?:(?:field|code|quantity)\d+|src[0-9a-f]{8}\.\d+)〉?/gi,'…');
    if(!concealedOptions.size)return text;
    return text.replace(/[A-Za-z0-9]+/g,v=>concealedOptions.has(v)?'…':v)
      .replace(/(?<![\d０-９./-])[\d０-９]{1,3}(?![\d０-９./-]|\s*[年月日元天笔])/g,
      v=>concealedOptions.has(Number(v.normalize('NFKC')))?'…':v);
  }
  function bind(tool:TaskTool):TaskTool{
    if(!active.size)return tool;
    const fn=tool.schema.function,params=fn.parameters;
    const entries=options(tool,[...active.keys()]);
    if(!entries.length||!isObject(params)||!isObject(params.properties))return tool;
    const properties={...params.properties};
    for(const {key,rule,reference} of entries)properties[key]={anyOf:[rule,reference]};
    const schema={...tool.schema,function:{...fn,parameters:{...params,properties}}};
    function resolve(args:TaskArgs,used?:UsedField[]){
      const out={...args};
      for(const {key,rule,choices,reference} of entries){
        const value=args[key];
        if(typeof value!=='string'||!/^@(?:field|code)/.test(value))continue;
        const field=active.get(value);
        if(!field||!reference.enum.includes(value)||!fits(rule,field.value))
          throw new AgentError('forbidden','引用值与工具选项不符，未发送');
        out[key]=field.value;
        used?.push({...field,key,choices});
      }
      // 外部回执代号由内层依赖校验展开。请求发送前再合并检查两类未解析代号。
      if(localReference(out))throw new AgentError('forbidden','字段引用未获准，未发送');
      return out;
    }
    return {...tool,schema,
      identity:args=>{
        const actual=resolve(args);
        return tool.identity?.(actual)??[fn.name,actual];
      },
      validate:(args,batch)=>tool.validate?.(resolve(args),batch),
      async run(args,signal,retry){
        // 只登记真正执行的这一个参数对象，预检、相同字面量、迟到回调均不能充当回执。
        const request={used:[] as UsedField[],approved:false};
        const params=resolve(args,request.used);
        if(!request.used.length)return tool.run(params,signal,retry);
        running.set(params,request);
        try{
          const result=await tool.run(params,signal,retry);
          if(request.approved&&!signal.aborted&&'value' in result&&isObject(result.value)&&
            (result.value.status==='received'||result.value.status==='partial'))
            for(const field of request.used){
              delivered.set(field.id,field.line);
              if(typeof field.value==='string')concealedOptions.add(field.value);
              for(const choice of field.choices)concealedOptions.add(choice);
            }
          return result;
        }finally{running.delete(params);}
      }};
  }
  return {project,additionalRefs,activate,bind,forDisplay,sanitize,approval,confirmed,localText,redacted,unresolved,
    get available(){return active.size>0;}};
}
