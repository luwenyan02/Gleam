import type { ExtensionAssets, McpService, McpTool, PersonalSkill } from './extensionAssets';
import { assertMcpArgs, isObject, supportsMcpSchema } from './mcpSchema';
import { catalogLabel, exampleValuesSchema, inputSummary, parameterLabels, toolExample } from './mcpCatalog';
export {exampleValuesSchema};

export const CATALOG_PAGE_SIZE=8;
// 聊天目录按小页展示。经核准的候选摘要可跨展示页，完整工具定义另受独立字符预算约束。
const PLAN_PAGE_SIZE=3*CATALOG_PAGE_SIZE;
export const MCP_TOOL_BUDGET=12_000;
const titles={
  skill:'个人技能',service:'MCP 服务',tool:'MCP 工具',builtin:'内置工具',resource:'数据资源',
  search:'联网搜索',device:'设备能力',proposal:'草稿与提议',all:'能力',
};
export type CapabilityKind=Exclude<keyof typeof titles,'all'>;
// 各项能力使用时可能需要的核对范围。这里只说明要求，不发放任何许可。
const permissions:Record<CapabilityKind,readonly string[]>={
  tool:['service','result'],service:['service','result'],skill:['skill'],resource:['read','result'],
  device:['user'],proposal:['user'],search:['search'],builtin:[],
};
export interface BuiltinCapability {
  kind:Exclude<CapabilityKind,'skill'|'service'|'tool'>;
  id:string; name:string; description:string;
  enabled?:boolean; status?:string; example?:string; inputSchema?:Record<string,unknown>;
}
interface CapabilitySummary {
  kind:CapabilityKind; id:string; name:string; description:string;
  enabled:boolean; ready:boolean; status:string;
  serviceId?:string; serviceName?:string;
  version?:number; inputs?:ReturnType<typeof inputSummary>;
  output?:'unknown'; risk?:'declared_read_only'|'unknown'; permissions?:readonly string[];
}
/** 原件只在本次本机目录中有效。对外可核对的白名单投影是 CatalogPage.summary。 */
export interface Capability extends CapabilitySummary {
  service?:McpService; tool?:McpTool; skill?:PersonalSkill; example?:string; inputSchema?:Record<string,unknown>;
}
interface Discovery {
  mode?:'show'|'plan'|'observe'; kind?:keyof typeof titles;
  kinds?:CapabilityKind[]; compare?:boolean; choose?:boolean; values?:unknown[];
  state?:'all'|'enabled'|'disabled'|'ready';
  query?:string; name?:string; service?:string; id?:string; page?:number;
}
interface Page {page:number; pages:number; total:number; pageSize?:number}
interface Coverage {
  status:'matched'|'empty'|'out_of_range'|'invalid_id'|'ambiguous'|'partial';
  missingKinds:CapabilityKind[]; nextPage?:number;
}
export interface CatalogPage extends Page {
  mode:NonNullable<Discovery['mode']>; items:Capability[]; text:string; displayIds?:string[];
  coverage:Coverage;
  summary:Page & {items:CapabilitySummary[];coverage:Coverage;check?:{id:string;valid:boolean;missing:string[];proposed?:true};
    alternatives?:Pick<CapabilitySummary,'kind'|'id'|'name'|'serviceName'>[]};
}

const idPattern=/^[a-zA-Z0-9_-]{1,64}$/;
export const discoverSchema={type:'function',function:{
  name:'discover',
  description:'查看本机能力与输入条件。show 在本机展示，observe 经核准返回摘要和覆盖情况供下一步选择。示例不会执行。',
  parameters:{type:'object',additionalProperties:false,
    not:{required:['mode','values'],properties:{mode:{enum:['plan']}}},
    properties:{
    mode:{type:'string',enum:['show','observe','plan'],description:'show 本机交付目录或示例。observe 核准摘要后选择。plan 申请候选工具定义和技能，执行另行核准。'},
    kind:{type:'string',enum:Object.keys(titles),description:'resource 个人数据来源，builtin 本机内置工具，proposal 草稿与提议，skill 个人技能，service MCP 服务，tool 外部工具，device 设备，search 联网。all 跨类别。'},
    kinds:{type:'array',minItems:1,maxItems:8,uniqueItems:true,items:{type:'string',enum:Object.keys(titles).filter(k=>k!=='all')},
      description:'跨类别比较时指定要覆盖的类别，代替 kind。'},
    values:{...exampleValuesSchema,description:'仅限 show 和 observe。'+exampleValuesSchema.description},
    choose:{type:'boolean',description:'只有用户需要从同名工具中选定一个才能继续时填 true。查看、比较、举例一律省略。'},
    compare:{type:'boolean',description:'按确切名称对照同名项。'},
    state:{type:'string',enum:['all','enabled','disabled','ready'],description:'已添加用 all（默认），ready 仅表示具备本机条件，仍需授权。'},
    name:{type:'string',minLength:1,maxLength:128,description:'核对一项确切名称是否已添加及其状态，只填配置名，不含类型词。名称不确定或列举时省略。'},
    query:{type:'string',minLength:1,maxLength:128,description:'本机目录的精确子串筛选，不是语义检索。一般省略，尤其不要传入业务参数。'},
    id:{type:'string',minLength:1,maxLength:64,description:'查看本轮条目短标识。服务项会展开工具。'},
    service:{type:'string',minLength:1,maxLength:80,description:'仅限定单个服务时用服务短标识或准确名称。比较多家时省略。'},
    page:{type:'integer',minimum:1,maximum:10000,description:'页码从 1 开始。show 和 observe 每页 '+CATALOG_PAGE_SIZE+' 项，其他模式每页最多 '+PLAN_PAGE_SIZE+' 项。'},
  }},
}};

function makeService(service:McpService,id:string,name:string,credential:boolean|undefined,offset:number) {
  const auth=service.auth==='none' ? '' : !service.credentialId || credential===false ? '缺少密钥'
    : credential===true ? '' : '密钥待核对';
  const state=!service.enabled ? '已暂停' : !service.verified ? '尚未核验' : auth;
  const tools:Capability[]=service.tools.map((tool,i)=>{
    const shortId='mcp_'+(offset+i+1);
    const title=catalogLabel(tool.name,128)||'工具名称已隐藏';
    const brief=catalogLabel(tool.description,96);
    const description=brief||(tool.description.trim() ? '请在本机核对用途' : '目录未提供用途说明');
    const definition={name:shortId,description:[name,title,description].join(' · '),parameters:tool.inputSchema};
    const reason=state || (!tool.enabled ? '未勾选' : !supportsMcpSchema(tool.inputSchema) ? '参数约束不兼容'
      : JSON.stringify({type:'function',function:definition}).length>MCP_TOOL_BUDGET ? '工具定义过长，暂不可调用' : '');
    const risk=tool.readOnlyHint ? '服务声明只读' : '未声明只读，需核对';
    return {
      kind:'tool',id:shortId,name:title,description,service,tool,serviceName:name,serviceId:id,
      status:(reason||'已勾选')+' · '+risk,
      enabled:service.enabled&&tool.enabled,ready:!reason,
    };
  });
  const selected=tools.filter(t=>t.tool?.enabled);
  const counts=!tools.length ? '没有已保存的工具' : !selected.length ? '尚未勾选工具'
    : '已勾选 '+selected.length+' 个工具，共 '+tools.length+' 个';
  const uses=[...new Set(tools.map(t=>t.description.replace(/[。]+$/u,'')))].slice(0,3);
  const item:Capability={
    kind:'service',id,name,service,enabled:service.enabled,ready:tools.some(t=>t.ready),
    status:state||'已启用，目录已核验',description:[counts,...uses].join('。'),
  };
  return {item,tools};
}

function makeSkill(skill:PersonalSkill,i:number,bindings:Map<string,Capability>):Capability {
  const linked=skill.bindings.map(b=>bindings.get(b.serviceId+':'+b.toolName));
  const missing=linked.filter(t=>!t).length;
  const pending=linked.filter(t=>t&&!t.ready).length;
  const details=[skill.enabled?'已启用':'已停用','第 '+skill.version+' 版'];
  if(missing)details.push(missing+' 项绑定缺失');
  if(pending)details.push(pending+' 项工具暂不可用');
  if(linked.length&&!missing&&!pending)details.push('已关联 '+linked.length+' 个工具');
  const owners=[...new Set(linked.flatMap(t=>t?.serviceName?[t.serviceName]:[]))];
  if(owners.length)details.push('依赖服务 '+owners.slice(0,4).join('、')+(owners.length>4?'等':''));
  if(skill.references)details.push('参考资料 '+skill.references.length+' 字符');
  return {
    kind:'skill',id:'skill_'+(i+1),name:catalogLabel(skill.name,80)||'技能名称已隐藏',skill,
    description:catalogLabel(skill.description,120)||'请在本机核对用途',
    status:details.join(' · '),enabled:skill.enabled,ready:skill.enabled&&!missing&&!pending,
  };
}

/** 纯本机快照。短标识按完整目录建立，不随筛选、启停或分页变化，跨轮使用前须核对原件。 */
export function createCatalog(assets:ExtensionAssets,builtins:readonly BuiltinCapability[]=[],
  credentials?:ReadonlyMap<string,boolean>):Capability[] {
  const tools:Capability[]=[];
  const bindings=new Map<string,Capability>();
  const names=assets.services.map(s=>catalogLabel(s.name,80)||'名称已隐藏的服务');
  const services=assets.services.map((s,i)=>{
    const duplicate=names.indexOf(names[i])!==names.lastIndexOf(names[i]);
    const name=names[i]+(duplicate?'（同名 '+(i+1)+'）':'');
    const service=makeService(s,'service_'+(i+1),name,credentials?.get(s.id),tools.length);
    tools.push(...service.tools);
    for(const t of service.tools)bindings.set(s.id+':'+t.tool!.name,t);
    return service.item;
  });
  const skills=assets.skills.map((s,i)=>makeSkill(s,i,bindings));
  const internal=builtins.map(({kind,id,name,description,enabled=true,status,example,inputSchema})=>({
    kind,id,name,description,example,inputSchema,enabled,ready:enabled,status:status||(enabled?'可用':'未启用'),
  }));
  const items=[...skills,...services,...internal,...tools];
  if(items.some(item=>!idPattern.test(item.id))||new Set(items.map(i=>i.id)).size!==items.length)
    throw new Error('能力目录标识无效或重复');
  return items;
}

const normalized=(value:string)=>value.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\ufeff]/gu,'');
function matches(item:Capability,query:string) {
  if(!query)return true;
  const labels=[item.name,item.serviceName,item.description];
  if(item.tool){
    labels.push(...parameterLabels(item.tool)??[]);
    const props=item.tool.inputSchema.properties;
    if(isObject(props))labels.push(...Object.keys(props).map(key=>catalogLabel(key,64)));
  }
  return labels.some(label=>label&&normalized(label).includes(query));
}

/** 每次只投影一页。任何后续扩展的本机字段均不会自动进入可发送内容。 */
function project(item:Capability):CapabilitySummary {
  const {kind,id,name,description,enabled,ready,status,serviceId,serviceName,tool,skill}=item;
  const schema=tool?.inputSchema??item.inputSchema;
  return {kind,id,name,description,enabled,ready,status,serviceId,serviceName,
    inputs:schema?inputSummary(schema):undefined,output:'unknown',
    permissions:kind==='builtin'&&schema?permissions.resource:permissions[kind],
    ...(skill?{version:skill.version}:{}),risk:tool?.readOnlyHint?'declared_read_only':'unknown'};
}

export function localExample(item:Capability,compact=false,context?:string,values?:unknown,approved?:readonly string[]){
  if(!item.tool||!item.ready||!item.serviceName)return;
  const purpose=catalogLabel(item.tool.description,96);
  const byName=!purpose||purpose.endsWith('…');
  const name=catalogLabel(item.tool.name,128);
  if(byName&&!name)return;
  const example=toolExample(item.tool,item.serviceName,byName?'调用 '+name:purpose,compact,context,values,approved);
  return example&&{...example,byName};
}

function present(items:Capability[],heading:string,info:Page & {coverage?:Coverage},context?:string,others:Capability[]=[],serviceMatches?:Capability[],
  check?:ReturnType<typeof localExample>) {
  const lines=[heading];
  let examples=0;
  const mixed=new Set([...items,...others].map(item=>item.kind)).size>1;
  function append(item:Capability) {
    const name=item.serviceName ? item.serviceName+' · '+item.name : item.name;
    const example=context===undefined?undefined:check&&items[0]===item?check:localExample(item,examples>=2,context);
    const reference=info.coverage?.status==='ambiguous'?' · '+item.id:'';
    lines.push('- **'+(mixed?titles[item.kind]+' · ':'')+name+'**'+reference+'　'+item.status);
    if(item.kind==='service'&&serviceMatches?.some(t=>t.serviceId===item.id)){
      // 服务的用途与真实工具名一起列出。只在本机展开，不把工具名称加入待发送的服务摘要。
      lines.push('  '+item.description.split('。')[0]);
      const details=serviceMatches.filter(t=>t.serviceId===item.id);
      for(const t of details.slice(0,3))lines.push('  '+t.name+' · '+t.status+' · '+t.description);
      if(details.length>3)lines.push('  更多工具请查看此服务的工具清单。');
    }else if(!example||example.byName||check&&!check.valid)lines.push('  '+item.description);
    if(example){lines.push('  '+example.text);examples++;}
    else if(context!==undefined&&item.example)lines.push('  '+item.example);
  }
  items.forEach(append);
  if(others.length){
    lines.push(mixed?'其他类别中还有以下同名项，未计入匹配项。':'同类中还有以下用途，未计入匹配项。');
    others.forEach(append);
  }
  if(info.pages>1)lines.push('第 '+info.page+' / '+info.pages+' 页，每页最多 '+(info.pageSize??CATALOG_PAGE_SIZE)+' 项。');
  const boundary='依据本机目录，未测试实时连接，未调用外部服务。';
  if(context!==undefined&&items.length>1)lines.unshift(boundary);
  else lines.push(boundary);
  return lines.join('\n');
}

const choices=(items:Capability[])=>items.map(t=>t.id+' · '+titles[t.kind]+' · '+[t.serviceName,t.name].filter(Boolean).join(' · ')).join('\n');
const named=(item:Capability,exact:string)=>normalized(item.name)===exact||
  !item.service&&!item.skill&&normalized(item.id)===exact||
  item.kind==='service'&&normalized(catalogLabel(item.service?.name,80))===exact;

/** 目录范围仅由结构化参数决定。原话仅在本机核对示例，摘要不含输入值。 */
export function discover(catalog:readonly Capability[],args:unknown,exampleContext?:string,approved?:readonly string[]):CatalogPage {
  assertMcpArgs(discoverSchema.function.parameters,args);
  const {mode:requested='show',state='all',query='',page:requestedPage,id,service,name,kinds,compare,choose,values}=args as Discovery;
  const page=requestedPage??1;
  let {kind='all'}=args as Discovery;
  if(id && (!idPattern.test(id)&&!catalogLabel(id,64)||service) || service && !normalized(service))throw new Error('目录引用无效');
  if(kinds&&(kind!=='all'||id||service))throw new Error('请分别核对类别与指定条目');
  const exact=name&&normalized(name);
  if(name&&(!exact||id||query||!catalogLabel(name,128)))throw new Error('目录名称无效');
  if(compare&&exact&&!service&&requested==='show')kind='all';
  const search=normalized(query);
  const target=id?catalog.find(t=>t.id===id):undefined;
  let scope=target?.kind==='service' ? target : undefined;
  let candidates=catalog;
  let heading='';
  if(id&&!target)heading='这项目录短标识无效或已失效，请重新核对。';
  if(service) {
    const ref=normalized(service);
    const owners=catalog.filter(t=>t.kind==='service' && (t.id===service || normalized(t.name)===ref ||
      normalized(catalogLabel(t.service?.name,80))===ref));
    if(owners.length===1)scope=owners[0];
    else {
      candidates=owners;
      kind='service';
      heading=owners.length?'有同名服务，请先指定其中一项。':'本机目录中没有找到这项服务「'+catalogLabel(service,80)+'」。';
    }
  }
  if(scope)kind='tool';
  else if(target)kind=target.kind;
  const unresolved=!!heading;
  const allowed=(item:Capability)=>state==='all'||(state==='ready'?item.ready:state==='enabled'?item.enabled:!item.enabled);
  const filtered=candidates.filter(item=>{
    if(scope ? item.serviceId!==scope.id : id ? item!==target : kinds ? !kinds.includes(item.kind) : kind!=='all'&&item.kind!==kind)return false;
    if(!allowed(item))return false;
    if(unresolved)return true;
    if(exact)return named(item,exact);
    return matches(item,search)||item.kind==='service'&&kind==='service'&&catalog.some(t=>t.serviceId===item.id&&matches(t,search));
  });
  const total=filtered.length;
  const needsChoice=total>1&&(!!choose||!!exact&&(!kinds||new Set(filtered.map(t=>t.kind)).size<total));
  const ambiguous=!!service&&unresolved&&candidates.length>1||needsChoice&&!compare;
  const local=unresolved||requested==='plan'&&total>1&&(!!exact||!!choose);
  const size=requested==='show'||requested==='observe'||local?CATALOG_PAGE_SIZE:PLAN_PAGE_SIZE;
  const info={page,total,pages:Math.max(1,Math.ceil(total/size)),...(size===CATALOG_PAGE_SIZE?{}:{pageSize:size})};
  const items=filtered.slice((page-1)*size,page*size);
  const mode=requested!=='observe'&&local?'show':requested;
  const context=requested==='show'&&!values?exampleContext??'':undefined;
  const expected=kinds??(kind==='all'?[]:[kind]);
  const missingKinds=expected.filter(k=>!filtered.some(t=>t.kind===k));
  const coverage:Coverage={
    status:id&&!target?'invalid_id':page>info.pages?'out_of_range':ambiguous?'ambiguous':!total?'empty':
      missingKinds.length||info.pages>1?'partial':'matched',
    missingKinds,...(info.pages>page?{nextPage:page+1}:{}),
  };
  const check=values&&total===1&&items.length
    ?localExample(items[0],false,exampleContext,values,approved):undefined;
  const summary={...info,coverage,items:items.map(project),...(check?
    {check:{id:items[0].id,missing:check.missing,valid:check.valid,...(check.proposed?{proposed:true as const}:{})}}:{})};
  const result={...info,items,mode,coverage,summary};
  const extension=kind==='service'||kind==='skill';
  const subject=scope?scope.name+' · '+scope.status+'，':'';
  if(!heading){
    if(page>info.pages)heading='超出目录页数，共 '+info.pages+' 页。';
    else if(name)heading=total?'找到 '+total+' 项同名'+titles[kind]+'。':'本机目录没有找到'+(state==='all'?'':'符合筛选条件的')+titles[kind]+'「'+catalogLabel(name,128)+'」。';
    else if(search||state!=='all')heading=total?'找到 '+total+' 项'+titles[kind]+'。':'没有找到符合条件的'+titles[kind]+'。';
    else if(!total)heading=(extension?'本机还没有添加':'当前没有')+titles[kind]+'。';
    else heading=(extension?'本机已添加 ':'共 ')+total+' 项'+titles[kind]+'。';
  }
  if(coverage.status==='invalid_id'){
    // 无效标识仅给出核对选项。经批准的摘要不带正文，选项绝不计为匹配或解锁。
    const pool=catalog.filter(c=>(kind==='all'||c.kind===kind)&&allowed(c));
    const same=pool.filter(c=>named(c,normalized(id!)));
    const shown=(same.length||!search?same:pool.filter(c=>matches(c,search))).slice(0,CATALOG_PAGE_SIZE);
    const alternatives=shown.map(({id,name,kind,serviceName})=>({id,name,kind,...(serviceName?{serviceName}:{})}));
    return {...result,text:heading+(shown.length?'\n可核对以下短标识。\n'+choices(shown):''),
      summary:{...summary,alternatives},displayIds:shown.map(c=>c.id)};
  }
  if(ambiguous&&items.length)heading+='\n请按短标识区分候选项。';
  if(kinds&&missingKinds.length)heading+='\n本次未匹配的类别有'+missingKinds.map(k=>titles[k]).join('、')+'。';
  if(values&&!check)heading+='\n请先指定一项可用工具，再核对条件。';
  if(requested==='observe'&&check)heading+='\n'+(check.proposed?'拟用条件符合定义，仍需核对原意。':check.valid?'已核对指定条件。':check.text);
  // 本机名册和按页核准的详情分开。仅名册可跨页，序号与实际列出的行一一对应。
  let displayIds:string[]|undefined;
  if(requested==='show'&&!unresolved&&!values&&!choose&&items.length>1&&
    (total>size||items.some(t=>t.skill||t.service))){
    const rows=requestedPage||kind==='all'?items:filtered.slice(0,3*CATALOG_PAGE_SIZE);
    displayIds=rows.map(t=>t.id);
    const list=rows.map((t,i)=>{
      const sameName=items.some(c=>c!==t&&c.name===t.name);
      const label=(t.serviceName&&!scope?t.serviceName+' · ':'')+t.name;
      const status=sameName&&t.skill?t.status:t.status.split(' · ')[0];
      const purpose=i<size&&(t.tool||sameName&&t.skill)?' · '+catalogLabel(t.description,20):'';
      return (i+1)+'．'+label+'　'+status+purpose;
    });
    if(requestedPage&&info.pages>1)heading+=' 当前第 '+page+' 页。';
    else if(rows.length<total)heading+=' 已列前 '+rows.length+' 项，余下从第 '+(rows.length/size+1)+' 页查看。';
    heading+='\n'+list.join('\n')+'\n可按序号查看详情。';
  }
  if(kind==='all'&&!kinds&&mode==='show'&&!search&&!exact&&!requestedPage&&!id&&state==='all'){
    const overview=(Object.keys(titles) as (keyof typeof titles)[]).flatMap(part=>{
      const rows=catalog.filter(t=>t.kind===part);
      if(!rows.length)return [];
      const names=rows.slice(0,CATALOG_PAGE_SIZE).map(t=>catalogLabel(t.name,32)).join('、');
      return [titles[part]+'（'+rows.length+'）'+names+(rows.length>CATALOG_PAGE_SIZE?'…':'')];
    });
    if(!items.some(t=>t.tool&&t.ready)){
      let sample='';
      for(const tool of catalog.filter(t=>t.tool&&t.ready).slice(0,CATALOG_PAGE_SIZE)){
        const example=localExample(tool,false,context);
        if(!example)continue;
        if(!sample||example.hasValues)sample='外部工具用法 · '+tool.name+'，'+example.text;
        if(example.hasValues)break;
      }
      if(sample)overview.push(sample);
    }
    if(overview.length)heading+='\n'+overview.join('\n')+'\n以下按目录顺序列出详情。';
  }
  // 仅补充本页服务的示例。按定义逐项校验参数，不改变筛选、顺序或出站摘要。
  if(context&&!kinds&&mode==='show'&&(kind==='service'||kind==='all')&&!exact&&!search&&!id&&state==='all'){
    const owners=new Set(items.filter(t=>t.kind==='service').map(t=>t.id));
    const examples=catalog.filter(t=>t.serviceId&&owners.has(t.serviceId)&&!items.includes(t)).flatMap(t=>{
      const example=localExample(t,false,context);
      return example?.selected?[{name:t.name,...example}]:[];
    });
    const shown=examples.sort((a,b)=>b.selected-a.selected).slice(0,CATALOG_PAGE_SIZE);
    if(shown.length)heading+='\n'+shown.map(t=>t.name+' · '+t.text).join('\n');
  }
  // 分类和名称矛盾时仅给出本机的同名候选，不能凭同名就跨类别授权。
  if(requested!=='observe'&&exact&&(!total||requested==='show'&&!values&&total<CATALOG_PAGE_SIZE)&&
    !unresolved&&!id&&!scope&&state==='all'&&page===1&&kind!=='all'){
    const others=catalog.filter(t=>t.kind!==kind&&named(t,exact));
    if(others.length){
      const shown=others.slice(0,CATALOG_PAGE_SIZE-total);
      if(total)return {...result,text:present(items,heading,result,context,shown),displayIds:[...items,...shown].map(t=>t.id)};
      const alternative=shown.length===1?discover(catalog,{id:shown[0].id},context):undefined;
      const note=heading+'\n其他类别中有同名项目，请核对。';
      const text=alternative?note+'\n'+titles[shown[0].kind]+' · '+alternative.text:present(shown,note,info,context);
      return {...result,mode:'show',text,displayIds:alternative?.displayIds??(alternative?.items??shown).map(t=>t.id)};
    }
  }
  // 未命中保留空集。仅在用户本机展示同类参考项，不进入选择、授权和待发送摘要。
  if(mode==='show'&&!kinds&&!total&&!unresolved&&!id&&!scope&&page===1&&(search||exact)&&state==='all'){
    const pool=catalog.filter(t=>kind==='all'||t.kind===kind||
      kind==='builtin'&&['proposal','device','search'].includes(t.kind));
    const similar=pool.filter(t=>matches(t,exact||search)||!t.service&&!t.skill&&normalized(t.id)===exact||
      !!exact&&normalized(t.name).length>=2&&exact.includes(normalized(t.name)));
    const alternatives=similar.length?similar:pool;
    if(alternatives.length){
      const shown=alternatives.slice(0,CATALOG_PAGE_SIZE);
      const note=similar.length?'以下是名称或说明相近的候选，未计入匹配。':'以下是同类参考，未计入匹配。';
      const text=present(shown,heading+'\n'+note+(shown.length<alternatives.length?'这里只列前 '+shown.length+' 项。':''),info,context);
      return {...result,text,displayIds:shown.map(t=>t.id)};
    }
  }
  if(mode==='show'&&kind==='builtin'&&!id&&!exact&&!search&&state==='all'&&page===1){
    for(const part of ['proposal','device','search'] as const){
      const group=catalog.filter(t=>t.kind===part);
      if(group.length)heading+='\n'+titles[part]+' · '+group.map(t=>t.name+'（'+t.status+'）'+t.description).join(' ');
    }
  }
  if(mode==='show'&&!values&&!ambiguous&&search&&total>0&&total<CATALOG_PAGE_SIZE&&page===1&&state==='all'&&!id&&!service&&
    (kind==='builtin'||kind==='tool'||kind==='resource'||kind==='proposal')){
    const others=catalog.filter(t=>t.kind===kind&&!items.includes(t));
    if(others.length&&others.length+total<=CATALOG_PAGE_SIZE){
      const text=present(items,heading,info,context,others);
      return {...result,text,displayIds:[...items,...others].map(t=>t.id)};
    }
  }
  const serviceMatches=mode==='show'&&kind==='service'&&search&&total>1
    ?catalog.filter(t=>t.serviceId&&matches(t,search)):undefined;
  const text=present(items,subject+heading,result,check&&mode==='show'?'':context,[],serviceMatches,check);
  if(mode==='show'&&!values&&kind==='service'&&total===1&&items.length&&(exact||search)){
    const owner=items[0];
    const detail=discover(catalog,requestedPage?{id:owner.id,page}:{id:owner.id},context);
    if(detail.total)return {...result,text:detail.text,displayIds:detail.displayIds??detail.items.map(t=>t.id)};
  }
  return {...result,text,displayIds};
}
