import {createCatalog,MCP_TOOL_BUDGET,type BuiltinCapability,type Capability} from '../agentCatalog';
import type {ExtensionAssets,PersonalSkill} from '../extensionAssets';
import {hasMcpKey} from '../mcpClient';
import {AgentError} from '../taskLoop';
import {webSearchEndpoint} from '../chatWebSearch';
import type {Destination} from './readPlanner';
import {taskSchemas} from './taskData';

// 按发生日统计的来源。长期资料（如记忆）无需共享事件的日期边界。
export const datedResources:ReadonlySet<string>=new Set(['ledger','diary','habits']);
export const resources=[
  ['ledger','账本','已记录的交易、分类与期间汇总，金额在本机核算。'],
  ['diary','日记','检索可见日记，不读取已排除的记录或照片内容。'],
  ['wish','心愿','浏览心愿、体验与明确关联的账单。'],
  ['memory','个人记忆','查看可用记忆，引用需核对。'],
  ['habits','习惯打卡','按本地日期汇总打卡天数。'],
];

export async function loadCatalog(assets:ExtensionAssets,destination?:Destination){
  const credentials=new Map<string,boolean>();
  await Promise.all(assets.services.filter(s=>s.auth!=='none').map(async s=>{
    credentials.set(s.id,await hasMcpKey(s).catch(()=>false));
  }));
  const builtins:BuiltinCapability[]=[
    ...taskSchemas.map(({function:f})=>({kind:'builtin' as const,id:f.name,name:f.description.split(/[，。]/)[0],
      description:f.description,inputSchema:f.parameters})),
    ...resources.map(([id,name,description])=>({kind:'resource' as const,id,name,description})),
    {kind:'builtin',id:'open_records',name:'个人资料检索方式',description:'查看账本、打卡、日记、心愿和记忆检索选项，不读取记录。'},
    {kind:'builtin',id:'find_tools',name:'发现外部工具',description:'按本机目录查看外部工具的用途与参数，需要执行时另行核对。'},
    {kind:'builtin',id:'trial',name:'账单试算',description:'在已核对的结果中排除或恢复项目，不修改原账。'},
    {kind:'builtin',id:'period',name:'周期分析',description:'按用户选定的周期汇总比较，需在本机核对。'},
    {kind:'device',id:'get_origin',name:'本次出发地',description:'可手填，也可选择一次前台定位。'},
    {kind:'device',id:'suggest_destination',name:'导航建议',description:'准备目的地，用户点击后打开地图。'},
    {kind:'proposal',id:'prepare_action',name:'代办草稿',description:'可准备新建心愿、未来安排、完成心愿并补体验、关联已有账单的草稿，需自行确认提交。'},
    {kind:'proposal',id:'prepare_skill',name:'技能草稿',description:'把做法存为可编辑的个人技能草稿。'},
    {kind:'search',id:'web_search',name:'联网检索',description:'检索公开资料，使用独立的查询条件。',
      enabled:!!destination&&!!webSearchEndpoint(destination.baseUrl,destination.model)},
  ];
  return createCatalog(assets,builtins,credentials);
}
export const toolEntries=(catalog:Capability[])=>catalog.filter(c=>c.tool&&c.ready);
export function definition(item:Capability){
  return {type:'function',function:{name:item.id,description:[item.serviceName,item.name,item.description].join(' · '),
    parameters:item.tool!.inputSchema}};
}

/** 只展示完整定义。过长定义不会被截成约束不全的可执行工具。 */
export function visibleTools(items:Capability[]){
  let left=MCP_TOOL_BUDGET;
  return items.filter(item=>item.ready&&item.tool).map(definition).filter(schema=>{
    const size=JSON.stringify(schema).length;
    if(size>left)return false;
    left-=size;
    return true;
  });
}

const segment=8000;
export function skillSection(skill:PersonalSkill,entries:Capability[],page:number){
  const text=skill.instructions+'\n'+(skill.references??'');
  const pages=Math.ceil(text.length/segment);
  if(!Number.isSafeInteger(page)||page<1||page>pages)throw new AgentError('arguments','没有这段技能资料');
  const bindings=skill.bindings.map(b=>{
    const match=entries.find(c=>c.service?.id===b.serviceId&&c.tool?.name===b.toolName);
    return match?{name:match.id,mapping:b.mapping}:{missing:b.toolName};
  });
  let left=4000;
  const tools=bindings.filter(b=>{
    const size=JSON.stringify(b).length;
    if(size>left)return false;
    left-=size;
    return true;
  });
  return {name:skill.name,page,pages,steps:text.slice((page-1)*segment,page*segment),tools,omitted:bindings.length-tools.length};
}
