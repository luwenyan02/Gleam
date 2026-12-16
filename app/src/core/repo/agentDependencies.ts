import {MCP_TOOL_BUDGET} from '../agentCatalog';
import {isMaskedValue} from './agentQuantities';
import {catalogLabel} from '../mcpCatalog';
import {assertMcpArgs,isObject} from '../mcpSchema';
import {AgentError,parseTaskObject,type TaskArgs,type TaskTool} from '../taskLoop';

type Scalar=string|number|boolean;
type Period={from:string;to:string};
export interface DependencyReceipt {
  ref:string; name:string; args:TaskArgs; text:string;
  source?:string; version?:number; status?:string; partial?:boolean;
  units?:Record<string,string>; object?:string; period?:Period;
}
type Field={
  ref:string; source:string; path:string; revision:number; version:number; value:Scalar; type:'integer'|'string'|'boolean';
  unit?:string; object?:string; period?:Period; key?:string; input?:boolean;
};
type Edge={target:string;field:Field};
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

function readFields(item:DependencyReceipt,revision:number){
  const {ref,name,source=name,version=revision,text,period,object}=item;
  const outputs:Field[]=[],inputs:Field[]=[];
  if(item.partial||item.status!==undefined&&item.status!=='received'||text.length>6000||
    !/^E[1-6]$/.test(ref)||!safeKey(source)||!Number.isSafeInteger(version)||version<1)return {inputs,outputs};
  function visit(value:unknown,path:string,key?:string,input=false){
    if(isObject(value)||Array.isArray(value)){
      if(input)return;
      for(const [k,v] of Object.entries(value))if(safeKey(k))visit(v,path+pointer(k),!path&&!Array.isArray(value)?k:undefined);
    }else if(path&&safeValue(value)){
      const unit=input?undefined:item.units?.[path];
      if(unit!==undefined&&!safeKey(unit))return;
      (input?inputs:outputs).push({ref,source,version,revision,path,key,input,unit,object,period:period&&{...period},value,
        type:typeof value==='number'?'integer':typeof value==='boolean'?'boolean':'string'});
    }
  }
  visit(decode(text),'');
  for(const [k,v] of Object.entries(item.args))if(safeKey(k))visit(v,pointer(k),k,true);
  return {inputs,outputs};
}

// 旧版历史仅保留顶层、已经展示过的短字符串。嵌套字段的本轮可用性不扩大历史投影。
export function linkedFields(text:string){
  const data=decode(text);
  return isObject(data)?Object.entries(data).flatMap(([k,v])=>
    safeKey(k)&&typeof v==='string'&&v.length>1&&safeValue(v)?[v]:[]):[];
}

const required=['target','ref','source','path','version'];
const mapping={type:'array',minItems:1,maxItems:16,description:'引用嵌套、同值或改名字段时标明实际参数名 target、回执 ref、来源工具代号 source、JSON Pointer 路径 path 和版本 version。参数仍填原值。',
  items:{type:'object',additionalProperties:false,required,properties:{
    target:{type:'string'},ref:{type:'string'},source:{type:'string'},path:{type:'string'},version:{type:'integer',minimum:1},
  }}};

function compatible(rule:TaskArgs,f:Field){
  const period=rule['x-period'];
  return !('x-mcp-header' in rule)&&rule['x-unit']===f.unit&&
    (rule['x-object']===undefined||rule['x-object']===f.object)&&
    (period===undefined||isObject(period)&&!!f.period&&period.from===f.period.from&&period.to===f.period.to);
}

/** 只登记上一批已核准的完整回执。映射是待验证的提议，不颁发授权，不读取调用估算。 */
export function dependencyIndex(question:string,revision:()=>number,manual:boolean){
  const outputs:Field[]=[],inputs:Field[]=[];
  const seen=new Set<string>(),running=new WeakMap<TaskArgs,Edge[]>();
  function add(items:DependencyReceipt[]){
    let linked=false;
    for(const item of items){
      if(seen.has(item.ref))throw new AgentError('stale','来源回执重复');
      seen.add(item.ref);
      const fields=readFields(item,revision());
      outputs.push(...fields.outputs);
      inputs.push(...fields.inputs);
      if(fields.outputs.length)linked=true;
    }
    return linked;
  }

  function resolve(name:string,parameters:unknown,args:TaskArgs,links?:unknown):Edge[]|undefined{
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
      if(field.revision!==revision()||!compatible(rule,field)||edges.some(e=>e.field===field))return;
      edges.push({target,field});
    }
    if(independent&&edges.length)return;
    return edges;
  }

  function dependencies(name:string,params:unknown,args:TaskArgs,links?:unknown){
    const edges=running.get(args)??resolve(name,params,args,links);
    if(edges)return [...new Set(edges.map(e=>e.field.ref))];
  }
  const validDependency=(name:string,params:unknown,args:TaskArgs,links?:unknown)=>!!dependencies(name,params,args,links);

  function withDependencies(tool:TaskTool,continuation:boolean):TaskTool{
    const fn=tool.schema.function,p=fn.parameters;
    if(!isObject(p))return tool;
    const properties=isObject(p.properties)?p.properties:{};
    let local='__from';
    while(Object.hasOwn(properties,local))local+='_';
    const plannedOption=(args:TaskArgs)=>Object.entries(args).some(([key,v])=>{
      const rule=properties[key];
      const choices=isObject(rule)&&Array.isArray(rule.enum)?rule.enum:[];
      return typeof v==='string'&&question.includes(v)&&choices.includes(v)&&inputs.some(f=>
        f.source===fn.name&&f.key===key&&f.value!==v&&choices.includes(f.value)&&question.includes(String(f.value)));
    });
    const extended={...tool.schema,function:{...fn,parameters:{...p,properties:{...properties,[local]:mapping}}}};
    const expose=outputs.length>0&&Object.keys(properties).length>0&&JSON.stringify(extended).length<=MCP_TOOL_BUDGET;
    function check(args:TaskArgs,batch:boolean){
      const {[local]:links,...plain}=args;
      if(!tool.validate){
        try{assertMcpArgs(p,plain);}catch{throw new AgentError('arguments','工具参数与定义不符');}
      }
      const edges=links!==undefined&&!expose?undefined:resolve(fn.name,p,plain,links);
      if(!edges)throw new AgentError('forbidden','请核对来源回执、字段路径、类型和版本');
      if(continuation&&!edges.length&&!plannedOption(plain))throw new AgentError('budget','新增字段只能用于关联的后续查询');
      if(batch&&edges.length)throw new AgentError('combination','依赖已有回执的查询请单独核对');
      return {plain,edges};
    }
    return {...tool,schema:expose?extended:tool.schema,
      identity:({[local]:_,...args})=>tool.identity?.(args)??[fn.name,args],
      validate(args,batch){
        const {plain,edges}=check(args,batch);
        running.set(plain,edges);
        try{tool.validate?.(plain,batch);}finally{running.delete(plain);}
      },
      async run(args,signal,retry){
        const {edges}=check(args,false);
        // 复用本机受保护字段绑定的同一执行对象，仅移除本机映射，绝不发给服务。
        delete args[local];
        running.set(args,edges);
        try{return await tool.run(args,signal,retry);}finally{running.delete(args);}
      }};
  }

  function dependencyApproval(args:TaskArgs){
    const rows=running.get(args)?.map(({target,field:f})=>
      target+' ← '+f.ref+' · '+f.source+' v'+f.version+' '+(f.input?'输入':'结果')+f.path+(f.unit?' · '+f.unit:''));
    return rows?.length?'\n核对参数来源\n'+rows.join('\n')+'\n':'';
  }
  return {add,dependencies,validDependency,withDependencies,dependencyApproval};
}
