import {MCP_TOOL_BUDGET} from '../agentCatalog';
import {isActionDay} from '../actionProposal';
import {isMaskedValue} from './agentQuantities';
import {catalogLabel} from '../mcpCatalog';
import {assertMcpArgs,isObject} from '../mcpSchema';
import {AgentError,parseTaskObject,type TaskArgs,type TaskTool} from '../taskLoop';

type Scalar=string|number|boolean;
type Period={from:string;to:string};
export interface DependencyReceipt {
  ref:string; name:string; args:TaskArgs; text:string;
  source?:string; version?:number; status?:string; partial?:boolean; expired?:boolean;
  units?:Record<string,string>; object?:string; period?:Period;
}
type Scope={unit?:string;object?:string;period?:Period;rows?:Record<string,string>};
type Field=Scope&{
  ref:string; source:string; path:string; revision:number; version:number; value:Scalar; type:'integer'|'string'|'boolean';
  key?:string; input?:boolean; alias:string; unchanged:()=>boolean;
};
type Edge={target:string;field:Field};
const scopeKeys=new Set(['unit','单位','period','subject','expired','partial','omitted','truncated']);
const safeKey=(key:string)=>!!key&&catalogLabel(key,64)===key;
const safeValue=(v:unknown):v is Scalar=>typeof v==='boolean'||Number.isSafeInteger(v)||
  typeof v==='string'&&!!v&&catalogLabel(v,80)===v&&!isMaskedValue(v);
const pointer=(key:string)=>'/'+key.replaceAll('~','~0').replaceAll('/','~1');

// 共用严格解码器，重复键、原型字段、非有限数和过深的对象均不能产生回执字段。
function decode(text:string){
  if(text.length>6000)return;
  try{
    const wrapper=parseTaskObject('{"value":'+text+'}');
    if(Object.keys(wrapper).length===1)return wrapper.value;
  }catch{/* 非结构化内容不作为字段来源。 */}
}

// 短代号仅用于同一投影的可重放选择。授权依据是本次登记的完整回执与实参，绝不依赖摘要。
function prefix(seed:string){
  let hash=2166136261;
  for(let i=0;i<seed.length;i++)hash=Math.imul(hash^seed.charCodeAt(i),16777619);
  return '@src'+(hash>>>0).toString(16).padStart(8,'0')+'.';
}

function scopeOf(value:TaskArgs,parent:Scope):Scope|undefined{
  if(value.partial||value.expired||value.omitted||value.truncated)return;
  const {unit=parent.unit,单位:other=unit,subject=parent.object,period=parent.period}=value;
  if(unit!==undefined&&(typeof unit!=='string'||!safeKey(unit))||
    other!==undefined&&(typeof other!=='string'||!safeKey(other))||
    unit!==undefined&&unit!==other||parent.unit!==undefined&&parent.unit!==other||
    subject!==undefined&&(typeof subject!=='string'||!safeKey(subject))||
    parent.object!==undefined&&parent.object!==subject)return;
  if(period===undefined)return {...parent,unit:other,object:subject};
  if(!isObject(period)||typeof period.from!=='string'||typeof period.to!=='string'||
    !isActionDay(period.from)||!isActionDay(period.to)||period.from>period.to||
    parent.period&&(parent.period.from!==period.from||parent.period.to!==period.to))return;
  return {...parent,unit:other,object:subject,period:{from:period.from,to:period.to}};
}

function readFields(item:DependencyReceipt,revision:number,question:string){
  const {ref,name,source=name,version=revision,text,period,object}=item;
  const outputs:Field[]=[],inputs:Field[]=[];
  if(item.partial||item.expired||item.status!==undefined&&item.status!=='received'||text.length>6000||
    !/^E[1-6]$/.test(ref)||!safeKey(source)||!Number.isSafeInteger(version)||version<1)return {inputs,outputs};
  const snapshot=JSON.stringify(item),unchanged=()=>snapshot===JSON.stringify(item);
  const tag=prefix(JSON.stringify([question,revision,snapshot]))+ref[1];
  function visit(value:unknown,path:string,scope:Scope,key?:string,input=false){
    if(isObject(value)||Array.isArray(value)){
      if(input)return;
      if(Array.isArray(value)){
        value.forEach((v,i)=>visit(v,path+'/'+i,{...scope,rows:{...scope.rows,[path]:String(i)}}));
        return;
      }
      const nested=scopeOf(value,scope);
      // 量纲、范围和完整性标志约束数值，不能把标签自身当作同量纲值。
      if(nested)for(const [k,v] of Object.entries(value))if(safeKey(k)&&!scopeKeys.has(k))visit(v,path+pointer(k),nested,!path?k:undefined);
    }else if(path&&safeValue(value)){
      const unit=input?undefined:item.units?.[path]??scope.unit;
      if(unit!==undefined&&!safeKey(unit)||scope.unit!==undefined&&unit!==scope.unit)return;
      (input?inputs:outputs).push({...scope,ref,source,version,revision,path,key,input,unit,value,unchanged,
        alias:tag+(outputs.length+1),
        type:typeof value==='number'?'integer':typeof value==='boolean'?'boolean':'string'});
    }
  }
  const scope=scopeOf({subject:object,period},{});
  if(!scope)return {inputs,outputs};
  visit(decode(text),'',scope);
  for(const [k,v] of Object.entries(item.args))if(safeKey(k))visit(v,pointer(k),scope,k,true);
  return {inputs,outputs};
}

// 旧版历史仅保留顶层、已经展示过的短字符串。嵌套字段的本轮可用性不扩大历史投影。
export function linkedFields(text:string){
  const data=decode(text);
  return isObject(data)?Object.entries(data).flatMap(([k,v])=>
    safeKey(k)&&typeof v==='string'&&v.length>1&&safeValue(v)?[v]:[]):[];
}

const required=['target','ref','source','path','version'];
// 旧轨迹按原有规则校验，不再给模型展示五列映射。
const mapping={type:'array',minItems:1,maxItems:16,
  items:{type:'object',additionalProperties:false,required,properties:{
    target:{type:'string'},ref:{type:'string'},source:{type:'string'},path:{type:'string'},version:{type:'integer',minimum:1},
  }}};

function compatible(rule:TaskArgs,f:Field){
  const period=rule['x-period'];
  return (rule.type===f.type||f.type==='integer'&&rule.type==='number')&&
    !('x-mcp-header' in rule)&&rule['x-unit']===f.unit&&
    (rule['x-object']===undefined||rule['x-object']===f.object)&&
    (period===undefined||isObject(period)&&!!f.period&&period.from===f.period.from&&period.to===f.period.to);
}

function conflicts(a:Field,b:Field){
  return a===b||a.ref===b.ref&&(
    a.object!==undefined&&b.object!==undefined&&a.object!==b.object||
    a.period&&b.period&&(a.period.from!==b.period.from||a.period.to!==b.period.to)||
    Object.entries(a.rows??{}).some(([path,i])=>b.rows?.[path]!==undefined&&b.rows[path]!==i));
}

// 只展示目标确实接受的标量来源，不复制原值。过大的组合保持原工具定义，不给不完整候选。
function choicesFor(properties:TaskArgs,outputs:Field[]){
  const targets=Object.entries(properties);
  if(!outputs.length||Object.hasOwn(properties,'__from')||outputs.length*targets.length>1024)return;
  const offered=new Map<string,Field>();
  const choices:TaskArgs={};
  for(const [key,rule] of targets){
    if(!safeKey(key)||!isObject(rule))continue;
    const ids:string[]=[];
    for(const f of outputs){
      if(!compatible(rule,f))continue;
      try{assertMcpArgs({type:'object',properties:{v:rule}},{v:f.value});}catch{continue;}
      offered.set(f.alias,f);
      ids.push(f.alias);
    }
    if(ids.length)choices[key]={type:'string',enum:ids};
  }
  if(!offered.size)return;
  const labels=[...offered.values()].map(f=>f.alias+' ← '+f.ref+' '+f.path);
  const schema={type:'object',additionalProperties:false,minProperties:1,maxProperties:16,properties:choices,
    description:'用来源代号代替同名参数，不重复填原值。'+labels.join('；')};
  return {schema,offered};
}

export const hasDependencyRef=(value:unknown)=>/@src[0-9a-f]{8}\.\d+/i.test(JSON.stringify(value));

/** 只登记上一批已核准的完整回执。映射是待验证的提议，不颁发授权，不读取调用估算。 */
export function dependencyIndex(question:string,revision:()=>number,manual:boolean){
  const outputs:Field[]=[],inputs:Field[]=[];
  const seen=new Map<string,Field[]>(),running=new WeakMap<TaskArgs,Edge[]>();
  const fresh=(field:Field)=>field.revision===revision()&&field.unchanged();
  function add(items:DependencyReceipt[]){
    let linked=false;
    for(const item of items){
      if(seen.has(item.ref))throw new AgentError('stale','来源回执重复');
      const fields=readFields(item,revision(),question);
      seen.set(item.ref,fields.outputs);
      outputs.push(...fields.outputs);
      inputs.push(...fields.inputs);
      if(fields.outputs.length)linked=true;
    }
    return linked;
  }

  function resolve(name:string,parameters:unknown,args:TaskArgs,links?:unknown):Edge[]|undefined{
    if(hasDependencyRef(args))return;
    if(links===undefined&&!seen.size)return [];
    // 指定任务有用户单独核准的范围。没有引用既有回执的独立输入仍由原始工具完整校验。
    if(manual&&links===undefined&&!Object.entries(args).some(([k,v])=>
      outputs.some(f=>f.value===v)||inputs.some(f=>f.key===k&&f.source!==name&&f.value===v)))return [];
    const properties=isObject(parameters)&&isObject(parameters.properties)?parameters.properties:{};
    const proposed=new Map<string,TaskArgs>();
    try{
      assertMcpArgs(parameters,args);
      if(links!==undefined){
        assertMcpArgs({type:'object',properties:{links:mapping}},{links});
        for(const row of links as TaskArgs[]){
          const key=String(row.target);
          if(proposed.has(key)||!Object.hasOwn(args,key))return;
          proposed.set(key,row);
        }
      }
    }catch{return;}
    const edges:Edge[]=[];
    let independent=false;
    for(const [target,value] of Object.entries(args)){
      const rule=properties[target];
      if(!safeKey(target)||!safeValue(value)||!Object.hasOwn(properties,target)||!isObject(rule))return;
      const link=proposed.get(target);
      const possible=outputs.filter(f=>f.value===value);
      let field:Field|undefined;
      if(link){
        field=possible.find(f=>f.ref===link.ref&&f.path===link.path&&f.source===link.source&&f.version===link.version);
        if(!field)return;
      }else if(possible.length){
        // 兼容旧的直接传值。仅顶层唯一字段可省略映射；异名还须在来源中类型唯一、无同名冲突。
        const only=possible[0];
        if(possible.length!==1||!only.key||only.key!==target&&(
          Object.hasOwn(properties,only.key)||outputs.some(f=>f.ref===only.ref&&f!==only&&(f.key===target||f.type===only.type))))return;
        field=only;
      }else{
        const same=inputs.filter(f=>f.key===target&&f.source!==name&&f.value===value);
        if(same.length>1)return;
        field=same[0];
        if(!field){
          if(typeof value==='string'&&value.length>1&&question.includes(value))continue;
          // 可分别核准同一输入栏的不同对象。独立输入不能夹在有依赖的请求中。
          if(!rule.enum&&inputs.some(f=>f.key===target&&typeof value===typeof f.value)){
            independent=true;continue;
          }
          return;
        }
      }
      if(!fresh(field)||!compatible(rule,field)||edges.some(e=>conflicts(e.field,field)))return;
      edges.push({target,field});
    }
    if(independent&&edges.length)return;
    return edges;
  }

  function assertDependencies(args:TaskArgs){
    if(running.get(args)?.some(({field,target})=>args[target]!==field.value||!fresh(field)))
      throw new AgentError('stale','来源或参数已发生变化，请重新核对');
  }
  function dependencies(name:string,params:unknown,args:TaskArgs,links?:unknown){
    assertDependencies(args);
    const edges=running.get(args)??resolve(name,params,args,links);
    if(edges)return [...new Set(edges.map(e=>e.field.ref))];
  }
  const validDependency=(name:string,params:unknown,args:TaskArgs,links?:unknown)=>!!dependencies(name,params,args,links);

  function withDependencies(tool:TaskTool,continuation:boolean):TaskTool{
    const fn=tool.schema.function,p=fn.parameters;
    if(!isObject(p))return tool;
    const properties=isObject(p.properties)?p.properties:{};
    const reserved=!Object.hasOwn(properties,'__from');
    const plannedOption=(args:TaskArgs)=>Object.entries(args).some(([key,v])=>{
      const rule=properties[key];
      const choices=isObject(rule)&&Array.isArray(rule.enum)?rule.enum:[];
      return typeof v==='string'&&question.includes(v)&&choices.includes(v)&&inputs.some(f=>
        f.source===fn.name&&f.key===key&&f.value!==v&&choices.includes(f.value)&&question.includes(String(f.value)));
    });
    // 一个来源只比对一次完整快照。旧引用即使在审批期间失效，也会在实际调用前重验。
    const choices=choicesFor(properties,[...seen.values()].filter(group=>group.length&&fresh(group[0])).flat());
    const required=Array.isArray(p.required)?p.required.filter(k=>!choices||!Object.hasOwn(choices.schema.properties,k)):undefined;
    const extended={...tool.schema,function:{...fn,parameters:{...p,...(required?{required}:{}),
      properties:{...properties,__from:choices?.schema}}}};
    const expose=choices&&JSON.stringify(extended).length<=MCP_TOOL_BUDGET;
    const invalid=():never=>{throw new AgentError('forbidden','请核对来源回执、字段路径、类型和版本');};
    function unpack(args:TaskArgs){
      const plain={...args};
      let links:unknown;
      if(reserved&&Object.hasOwn(plain,'__from')){
        if(!choices||!expose)return invalid();
        const source=plain.__from;
        delete plain.__from;
        if(isObject(source)){
          try{assertMcpArgs(choices.schema,source);}catch{return invalid();}
          links=Object.entries(source).map(([target,alias])=>{
            const field=choices.offered.get(String(alias));
            if(!field||Object.hasOwn(plain,target))return invalid();
            plain[target]=field.value;
            return {target,ref:field.ref,path:field.path,source:field.source,version:field.version};
          });
        }else if(Array.isArray(source))links=source;
        else return invalid();
      }
      return {plain:Object.fromEntries(Object.keys(plain).sort().map(key=>[key,plain[key]])),links};
    }
    function check(args:TaskArgs,batch:boolean){
      const {plain,links}=unpack(args);
      if(!tool.validate){
        try{assertMcpArgs(p,plain);}catch{throw new AgentError('arguments','工具参数与定义不符');}
      }
      const edges=resolve(fn.name,p,plain,links);
      if(!edges)return invalid();
      if(continuation&&!edges.length&&!plannedOption(plain))throw new AgentError('budget','新增字段只能用于关联的后续查询');
      if(batch&&edges.length)throw new AgentError('combination','依赖已有回执的查询请单独核对');
      return {plain,edges};
    }
    return {...tool,schema:expose?extended:tool.schema,
      identity:args=>{
        const {plain}=unpack(args);
        return tool.identity?.(plain)??[fn.name,plain];
      },
      validate(args,batch){
        const {plain,edges}=check(args,batch);
        running.set(plain,edges);
        try{tool.validate?.(plain,batch);}finally{running.delete(plain);}
      },
      async run(args,signal,retry){
        const {plain,edges}=check(args,false);
        // 复用受保护字段绑定的同一执行对象。服务本身声明 __from 时保留原参数。
        if(reserved&&Object.hasOwn(args,'__from')){
          delete args.__from;
          Object.assign(args,plain);
        }
        running.set(args,edges);
        try{return await tool.run(args,signal,retry);}finally{running.delete(args);}
      }};
  }

  function dependencyApproval(args:TaskArgs){
    assertDependencies(args);
    const rows=running.get(args)?.map(({target,field:f})=>
      target+' ← '+f.ref+' · '+f.source+' v'+f.version+' '+(f.input?'输入':'结果')+f.path+(f.unit?' · '+f.unit:''));
    return rows?.length?'\n核对参数来源\n'+rows.join('\n')+'\n':'';
  }
  return {add,dependencies,validDependency,withDependencies,dependencyApproval,assertDependencies};
}
