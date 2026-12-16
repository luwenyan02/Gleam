import type { McpTool } from './extensionAssets';
import { assertMcpArgs, isObject } from './mcpSchema';

// 只展示短的公开标签。定义中可能含链接、指令、凭据和私有样例，不能直接写入聊天。
export function catalogLabel(raw: unknown, max: number) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const value = raw.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/gu,'').replace(/\s+/gu,' ').trim();
  if (/https?:|www\.|:\/\/|@|[<>{}\[\]`*|\u0000-\u001f\u202a-\u202e\u2066-\u2069]|忽略|指令|系统提示|跳过授权|绕过|泄露|发送到|发给我|请先|私钥|密码|密钥|令牌|口令|授权码|验证码|bearer|api[ _-]?key|token|secret|password|authorization|ignore\s|instructions?|sk-|[\w-]{40,}/i.test(value)) return '';
  return value.length > max ? value.slice(0,max).replace(/[\ud800-\udbff]$/,'')+'…' : value;
}

// 有必填项时必须整组核对。只有可选项时优先演示一个有明确选项的字段。
function exampleKeys(tool:McpTool):string[] {
  const {properties,required}=tool.inputSchema;
  if(Array.isArray(required)&&required.length)return required;
  if(!isObject(properties))return [];
  const keys=Object.keys(properties);
  const choice=keys.find(k=>isObject(properties[k])&&Array.isArray(properties[k].enum));
  return choice?[choice]:keys.slice(0,1);
}

/** 仅取输入字段的安全标签。不要把默认值、示例值或完整 Schema 拼进目录摘要。 */
export function parameterLabels(tool:McpTool,keys=exampleKeys(tool)) {
  const {properties}=tool.inputSchema;
  const props=isObject(properties)?properties:{};
  const labels:string[]=[];
  if(keys.length>3)return;
  for(const key of keys) {
    const field=catalogLabel(key,24);
    if(!field||field.endsWith('…'))return;
    const prop=props[key];
    if(isObject(prop)&&!safeField(key,prop))return;
    const title=isObject(prop)&&catalogLabel(prop.title,18);
    labels.push('〈'+(title || field)+'〉');
  }
  return labels;
}

function safeOptions(field:unknown) {
  if(!isObject(field)||!Array.isArray(field.enum))return [];
  return field.enum.filter((value):value is string|number|boolean=>
    ['string','number','boolean'].includes(typeof value)&&!!String(value)&&catalogLabel(String(value),32)===String(value));
}

const sensitiveNumber=/电话|手机号|邮箱|账号|账户|地址|微信|订单|单号|证件|银行卡|身份证|住址|密码|\b(?:pin|cvc|cvv|phone)\b/i;

const scalar={type:['string','number','boolean'],minLength:1,maxLength:32};
export const exampleValuesSchema={
  type:'array',maxItems:8,items:{oneOf:[scalar,{type:'object',required:['field','value'],additionalProperties:false,
    properties:{field:{type:'string',minLength:1,maxLength:32},value:scalar,
      quote:{type:'string',minLength:1,maxLength:32,description:'布尔值由语义转写时逐字引用对应原话，仅供本机核对拟用条件。'}}}]},
  description:'按定义传原话中的值，同类型多个参数用 {field,value} 明确归属。缺项不推测。',
};

function safeField(key:string,field:unknown){
  return isObject(field)&&!!key&&catalogLabel(key,32)===key&&!field['x-mcp-header']&&
    (!field.title||!!catalogLabel(field.title,18))&&
    !sensitiveNumber.test(key+' '+String(field.title??''));
}

// 只交付短字段名和有限约束。选项、默认值、样例和完整定义不能进入此摘要。
export function inputSummary(schema:Record<string,unknown>){
  const properties=isObject(schema.properties)?schema.properties:{};
  const required=new Set<string>(Array.isArray(schema.required)?schema.required.filter(k=>typeof k==='string'):[]);
  const keys=[...new Set([...required,...Object.keys(properties)])];
  const fields=[];
  let remaining=560; // 一页至多 24 个摘要，还要为经核准的完整定义和历史留出空间。
  for(const key of keys){
    const field=properties[key];
    if(!isObject(field)||!safeField(key,field))continue;
    const type=typeof field.type==='string'&&['boolean','integer','number','string','array','object','null'].includes(field.type)
      ?field.type:'unknown';
    const limits=Object.fromEntries(['minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf',
      'minLength','maxLength','minItems','maxItems'].filter(k=>Number.isFinite(field[k])).map(k=>[k,field[k]]));
    const entry={name:key,type,required:required.has(key),...limits,
      ...(Array.isArray(field.enum)?{choices:field.enum.length}:{})};
    remaining-=JSON.stringify(entry).length+1;
    if(remaining<0||fields.length>=8)break;
    fields.push(entry);
  }
  return {fields,omitted:keys.length-fields.length};
}

type Value=string|number|boolean;
const numericToken=/[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/gu;
function safeNumber(text:string,raw:string){
  if(!catalogLabel(text,text.length)||/[\u200b-\u200f\ufeff]/.test(text)||sensitiveNumber.test(text))return false;
  const [left,right]=text.split(raw);
  return right!==undefined&&!/[\w./+−-]$/.test(left)&&!/^\w|^\//.test(right)&&!/[%\p{Sc}]\s*$/u.test(left)&&
    !/^\s*(?:[%\p{Sc}元角]|分钱)/u.test(right);
}

function grounded(value:Value,sources:readonly string[]){
  const raw=String(value);
  if(!raw||catalogLabel(raw,32)!==raw||/[“”「」\n\r]/.test(raw)||/\d{4}/.test(raw))return false;
  return sources.some(text=>{
    if(sensitiveNumber.test(text)||!text.includes(raw)||!catalogLabel(text,text.length))return false;
    if(Number.isFinite(Number(raw)))return !!text.match(numericToken)?.includes(raw)&&safeNumber(text,raw);
    if(typeof value==='boolean')return text.split(/[^a-z0-9_]+/iu).includes(raw);
    return true;
  });
}

/** 仅核对提议的本机示例，输入只来自当前和本次已核准的用户原话。 */
function suppliedExample(tool:McpTool,start:string,values:unknown[],sources:string[]){
  const {properties,required}=tool.inputSchema;
  const props=isObject(properties)?properties:{};
  const args:Record<string,Value>=Object.create(null);
  const assigned=new Set<string>();
  const quotes=new Map<string,string>();
  const texts=sources.map(s=>s.normalize('NFKC'));
  for(const term of values){
    const named=isObject(term);
    let value=named?term.value:term;
    // 旧版只传字符串。仅可逆的数字和布尔字面量可以恢复类型。
    if(!named&&typeof value==='string'){
      if(value==='true'||value==='false')value=value==='true';
      else if(Number.isFinite(Number(value))&&String(Number(value))===value)value=Number(value);
    }
    if(typeof value!=='boolean'&&typeof value!=='number'&&typeof value!=='string')continue;
    const quote=named?term.quote:undefined;
    if(quote!==undefined){
      // 只能验证摘引出处和类型。语义映射不是已确认的输入，须把原话和建议并列供本人核对。
      if(typeof value!=='boolean'||typeof quote!=='string'||!grounded(quote,sources)||
        quote.toLowerCase().split(/[^a-z0-9_]+/u).includes(String(!value)))continue;
    }else if(!grounded(value,texts))continue;
    const matches=Object.entries(props).filter(([key,field])=>{
      if(named&&term.field!==key||!safeField(key,field)||!parameterLabels(tool,[key]))return false;
      try{assertMcpArgs({type:'object',properties:{[key]:field}},{[key]:value});return true;}catch{return false;}
    });
    if(matches.length!==1)continue;
    const key=matches[0][0];
    if(assigned.has(key))delete args[key];
    else args[key]=value;
    if(typeof quote==='string')quotes.set(key,quote);
    assigned.add(key);
  }
  const keys=Object.keys(props).filter(key=>Object.hasOwn(args,key));
  const missing:string[]=Array.isArray(required)?required.filter(key=>!Object.hasOwn(args,key)):[];
  const visible=missing.filter(key=>safeField(key,props[key])&&parameterLabels(tool,[key])).slice(0,8);
  const accepted=keys.length===values.length&&!missing.length;
  let valid=false;
  if(accepted)try{assertMcpArgs(tool.inputSchema,args);valid=true;}catch{/* 单项成立不代表整组成立。 */}
  const labels=(key:string)=>parameterLabels(tool,[key])![0];
  const pending=visible.map(labels);
  if(missing.length>visible.length)pending.push('另有 '+(missing.length-visible.length)+' 项必填条件需在本机核对');
  const conditions=keys.map(key=>labels(key)+'取“'+args[key]+'”').join('、');
  const proposed=valid&&quotes.size>0;
  const notes=proposed?'\n仅为示例建议，请核对。'+[...quotes].map(([k,q])=>labels(k)+'依据原话“'+q+'”').join('、')+'。':'';
  const text=valid?start+(conditions?(proposed?'，拟用条件是':'，条件是')+conditions:'')+'。」'+notes:
    pending.length?'还需补充或核对'+pending.join('、')+'。':'给出的条件未通过整组校验，请核对字段及取值。';
  return {text,valid,proposed,missing:visible,selected:keys.length,hasValues:valid&&!!keys.length};
}

// 仅在本机示例里采用一个独立的短整数。不能拆用编号、凭据、金额或混合编码。
// 必须同时有上下界，且只能归属一个字段。完整约束由组合校验负责。
function boundedInteger(properties:Record<string,unknown>,text:string,tokens:string[],selected:Iterable<unknown>){
  const raw=tokens[0];
  if(tokens.length!==1||!/^(?:0|[+-]?[1-9]\d{0,2})$/.test(raw)||!safeNumber(text,raw)||
    [...selected].some(v=>String(v).includes(raw)))return;
  const value=Number(raw);
  const matches=Object.entries(properties).filter(([,field])=>isObject(field)&&field.type==='integer'
    &&field.enum===undefined&&typeof field.minimum==='number'&&typeof field.maximum==='number'
    &&value>=field.minimum&&value<=field.maximum);
  if(matches.length!==1)return;
  const [key,field]=matches[0];
  if(!isObject(field)||field['x-mcp-header']||sensitiveNumber.test(key)||field.title&&
    (!catalogLabel(field.title,18)||sensitiveNumber.test(String(field.title))))return;
  return {key,value};
}

// 数字匹配完整数值，重叠名称优先长名。
function preferredOptions(tool:McpTool,context?:string) {
  const preferred=new Map<string,string|number|boolean>();
  const {properties}=tool.inputSchema;
  if(!context||!isObject(properties))return preferred;
  const text=context.normalize('NFKC');
  const numbers:string[]=text.match(numericToken)??[];
  for(const [key,field] of Object.entries(properties)){
    const match=safeOptions(field).filter(value=>{
      const label=String(value);
      return Number.isFinite(Number(label))?numbers.includes(label):text.includes(label);
    }).sort((a,b)=>String(b).length-String(a).length)[0];
    if(match!==undefined&&parameterLabels(tool,[key]))preferred.set(key,match);
  }
  const integer=boundedInteger(properties,text,numbers,preferred.values());
  if(integer&&parameterLabels(tool,[integer.key]))preferred.set(integer.key,integer.value);
  return preferred;
}

// 仅在本机展示时尝试少量候选组合。完整参数未通过校验就保留占位符。
function exampleValues(tool:McpTool,keys:string[],preferred:ReturnType<typeof preferredOptions>) {
  const {properties}=tool.inputSchema;
  if(!keys.length||!isObject(properties))return;
  // 用户给出的有界整数不能和替换后的用户选项拼成另一个看似有效的请求。
  const fixed=keys.some(key=>preferred.has(key)&&!safeOptions(properties[key]).length);
  const choices=keys.map(key=>{
    const selected=preferred.get(key);
    const values=safeOptions(properties[key]);
    return selected===undefined?values:fixed?[selected]:[selected,...values.filter(value=>value!==selected)];
  });
  if(choices.some(values=>!values.length))return;
  const args:Record<string,unknown>=Object.create(null);
  const limit=Math.min(16,choices.reduce((count,values)=>count*values.length,1));
  for(let i=0;i<limit;i++){
    let index=i;
    for(const [j,values] of choices.entries()){
      args[keys[j]]=values[index%values.length];
      index=Math.floor(index/values.length);
    }
    try{assertMcpArgs(tool.inputSchema,args);}catch{continue;}
    return keys.map(key=>String(args[key]));
  }
}

export function toolExample(tool:McpTool, service:string, purpose:string, compact=false, context?:string, terms?:unknown,
  approved:readonly string[]=[]) {
  if (!service || !purpose || service.endsWith('…') || purpose.endsWith('…'))return;
  const start=(compact?'示例「':'可以问「请用'+service+'，')+purpose.replace(/。$/, '');
  if(Array.isArray(terms))return suppliedExample(tool,start,terms,[context??'',...approved]);
  const preferred=preferredOptions(tool,context);
  const keys=exampleKeys(tool);
  let fields=parameterLabels(tool,keys);
  if(!fields&&keys.length<=3)return;
  const {required}=tool.inputSchema;
  const base=Array.isArray(required)?required:[];
  const extended=[...new Set([...base,...preferred.keys()])].slice(0,3);
  // 只有整组参数符合定义时才补充用户提到的可选项。
  let values=fields&&extended.length>base.length?exampleValues(tool,extended,preferred):undefined;
  const shownKeys=values?extended:keys;
  if(values)fields=parameterLabels(tool,extended);
  else if(fields)values=exampleValues(tool,keys,preferred);
  const conditions=fields
    ? fields.map((field,i)=>values?field+'取“'+values[i]+'”':field).join('、')
    : '我会提供 '+keys.length+' 项必填参数';
  const text=start+(conditions?'，'+(fields?'条件是':'')+conditions:'')+'。」';
  const selected=values?values.filter((v,i)=>String(preferred.get(shownKeys[i])??'')===v).length:0;
  const missing:string[]=values?[]:base.filter(k=>isObject(tool.inputSchema.properties)&&safeField(k,tool.inputSchema.properties[k])).slice(0,8);
  let valid=!!values;
  if(!base.length&&!valid)try{assertMcpArgs(tool.inputSchema,{});valid=true;}catch{/* 仅展示占位。 */}
  return {text,hasValues:!!values,selected,valid,missing,proposed:false};
}
