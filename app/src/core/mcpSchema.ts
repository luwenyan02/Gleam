type Obj = Record<string,unknown>;
export function isObject(v:unknown):v is Obj {
  return !!v && typeof v==='object' && !Array.isArray(v)
    && (Object.getPrototypeOf(v)===Object.prototype || Object.getPrototypeOf(v)===null);
}

export function safeJson(value:unknown, depth=0):boolean {
  if (depth>24) return false;
  if (Array.isArray(value)) return value.every(v=>safeJson(v,depth+1));
  if (isObject(value)) return Object.entries(value).every(([key,v])=>
    !['prototype','constructor','__proto__'].includes(key) && safeJson(v,depth+1));
  return value===null || typeof value==='boolean'||typeof value==='string'||Number.isFinite(value);
}

function validType(t:unknown,value:unknown){
  switch(t){
    case 'integer': return Number.isSafeInteger(value);
    case 'number': return Number.isFinite(value);
    case 'null': return value===null;
    case 'boolean': case 'string': return typeof value===t;
    case 'array': return Array.isArray(value);
    case 'object': return isObject(value);
    default:return false;
  }
}

function within(n:number,min:unknown,max:unknown){
  return (min===undefined || (typeof min==='number' && n>=min))
    && (max===undefined || (typeof max==='number' && n<=max));
}

function resolve(root:Obj,ref:unknown) {
  if(typeof ref!=='string'|| !ref.startsWith('#/')) return;
  let value:unknown=root;
  for(const key of ref.slice(2).split('/')){
    const property=key.replaceAll('~1','/').replaceAll('~0','~');
    if(!isObject(value)||!Object.hasOwn(value,property)) return;
    value=value[property];
  }
  return value;
}

const unsupported=['$dynamicRef','patternProperties','unevaluatedProperties','dependentSchemas','dependentRequired',
  'propertyNames','if','prefixItems','contains','unevaluatedItems','pattern'];

/** 只检查会被解析为约束的节点。示例、标题和字段名本身不参与 JSON Schema 解释。 */
export function supportsMcpSchema(root:unknown):boolean {
  if(!isObject(root) || root.type!=='object' || !safeJson(root))return false;
  try {paramHeaders(root);}catch{return false;}
  let budget=8192;
  function accepts(shape:unknown,depth:number):boolean {
    if(--budget<0 || depth>24)return false;
    if(typeof shape==='boolean')return true;
    if(!isObject(shape) || unsupported.some(k=>Object.hasOwn(shape,k)))return false;
    const next=(rule:unknown)=>accepts(rule,depth+1);
    if(shape.$ref!==undefined && !next(resolve(root as Obj,shape.$ref)))return false;
    if(shape.properties!==undefined && (!isObject(shape.properties)||!Object.values(shape.properties).every(next)))return false;
    if(shape.required!==undefined && (!Array.isArray(shape.required)||!shape.required.every(k=>typeof k==='string')))return false;
    for(const k of ['oneOf','anyOf','allOf']) {
      const alternatives=shape[k];
      if(alternatives!==undefined && (!Array.isArray(alternatives)||!alternatives.length||!alternatives.every(next)))return false;
    }
    return ['not','items','additionalProperties'].every(k=>shape[k]===undefined||next(shape[k]));
  }
  return accepts(root,0);
}

/** Only inert JSON Schema constraints. Never fetch a reference, evaluate code, or run a server-supplied regexp. */
export function assertMcpArgs(schema:unknown,args:unknown):void {
  const invalid = new Error('工具参数不符合定义，或服务使用了暂不支持的约束');
  if (!isObject(schema) || !supportsMcpSchema(schema) || !isObject(args) ||
    !safeJson(args) || JSON.stringify(args).length>16_384) throw invalid;
  let remaining=8192;
  const accept=(shape:unknown,v:unknown,depth:number):boolean=>{
    if (--remaining<0 || depth>24) throw invalid;
    if(typeof shape==='boolean')return shape;
    if(!isObject(shape))return false;
    const check=(rule:unknown)=>accept(rule,v,depth+1);
    if(shape.$ref!==undefined && !check(resolve(schema,shape.$ref))) return false;
    if(shape.type!==undefined && !(Array.isArray(shape.type)?shape.type:[shape.type]).some(t=>validType(t,v)))return false;
    if(shape.enum!==undefined && (!Array.isArray(shape.enum)||!shape.enum.some(a=>JSON.stringify(a)===JSON.stringify(v))))return false;
    if(shape.const!==undefined && JSON.stringify(shape.const)!==JSON.stringify(v))return false;
    if(shape.oneOf!==undefined && (!Array.isArray(shape.oneOf)||shape.oneOf.filter(check).length!==1))return false;
    if(shape.anyOf!==undefined && (!Array.isArray(shape.anyOf)||!shape.anyOf.some(check)))return false;
    if(shape.allOf!==undefined && (!Array.isArray(shape.allOf)||!shape.allOf.every(check)))return false;
    if(shape.not!==undefined && check(shape.not))return false;
    if(typeof v==='number'){
      if(!within(v,shape.minimum,shape.maximum))return false;
      if(shape.exclusiveMinimum!==undefined && !(typeof shape.exclusiveMinimum==='number'&&v>shape.exclusiveMinimum))return false;
      if(shape.exclusiveMaximum!==undefined && !(typeof shape.exclusiveMaximum==='number'&&v<shape.exclusiveMaximum))return false;
      if(shape.multipleOf!==undefined && !(typeof shape.multipleOf==='number'&&shape.multipleOf>0&&Number.isInteger(v/shape.multipleOf)))return false;
    }
    if(typeof v==='string' && !within([...v].length,shape.minLength,shape.maxLength))return false;
    if(Array.isArray(v)){
      if(!within(v.length,shape.minItems,shape.maxItems))return false;
      if(shape.uniqueItems===true && new Set(v.map(x=>JSON.stringify(x))).size!==v.length)return false;
      if(shape.items!==undefined && !v.every(item=>accept(shape.items,item,depth+1)))return false;
    }
    if(isObject(v)){
      if(!within(Object.keys(v).length,shape.minProperties,shape.maxProperties))return false;
      if(shape.required!==undefined && (!Array.isArray(shape.required)||!shape.required.every(k=>typeof k==='string'&&Object.hasOwn(v,k))))return false;
      if(shape.properties!==undefined && !isObject(shape.properties))return false;
      const properties = shape.properties || {};
      for(const [name,item] of Object.entries(v)){
        if(Object.hasOwn(properties,name)){
          if(!accept(properties[name],item,depth+1))return false;
        }else if(shape.additionalProperties!==undefined){
          if(!accept(shape.additionalProperties,item,depth+1))return false;
        }else if(depth===0 && shape.properties!==undefined && !shape.allOf && !shape.anyOf && !shape.oneOf && !shape.$ref) return false;
      }
    }
    return true;
  };
  if(!accept(schema,args,0))throw invalid;
}

/** Encode only explicit user-approved arguments and names as Streamable HTTP metadata. */
export function headerValue(v:unknown){
  const raw=String(v);
  if(/^[ -~]+$/.test(raw) && raw===raw.trim() && !(raw.startsWith('=?base64?')&&raw.endsWith('?=')))return raw;
  return '=?base64?'+btoa(String.fromCharCode(...new TextEncoder().encode(raw)))+'?=';
}
export function paramHeaders(schema:Obj,args?:Obj):Record<string,string>{
  const headers:Record<string,string>={}, names=new Set<string>();
  const invalid=new Error('工具头字段不兼容');
  function visit(node:unknown,v:unknown,reachable:boolean){
    if(Array.isArray(node)){ for (const item of node)visit(item,undefined,false); return; }
    if(!isObject(node))return;
    const key=node['x-mcp-header'];
    if(key!==undefined){
      if(!reachable || typeof key!=='string'||!/^[A-Za-z0-9_.-]{1,80}$/.test(key)
        || !['string','boolean','integer'].includes(String(node.type))||names.has(key.toLowerCase())||names.size>=30) throw invalid;
      names.add(key.toLowerCase());
      if(v!==undefined && v!==null)headers['Mcp-Param-'+key]=headerValue(v);
    }
    for(const [k,rule] of Object.entries(node)){
      if(k==='properties' && (node===schema||reachable) && isObject(rule)){
        for (const [prop,child] of Object.entries(rule)){
          const value=isObject(v)&&Object.hasOwn(v,prop)?v[prop]:undefined;
          visit(child,value,true);
        }
      }else visit(rule,undefined,false);
    }
  }
  visit(schema,args,false);
  return headers;
}
