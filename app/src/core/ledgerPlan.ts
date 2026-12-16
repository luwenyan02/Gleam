import type { LifeChatMessage } from './types';
import { personalRecords, recordClarification, sourceCorrection } from './recordIntent';

/** 只判断是否在问本人的记录。项目名称、日期、过滤方式和统计意图交给查询规划器。 */
export interface LedgerRequest { question:string; context:string[]; today:string; source?:'records' }
const ledgerSource = /查账|账本|账单|账目|账簿|账务|流水|记账(?:数据|记录|明细|里|中)|我的账|消费记录|支付记录|收支明细/;
const money = /财务|消费|开销|支出|收入|收支|花了|花费|花过|我.{0,20}多少钱|开支|付过|支付|付款|扣款|缴费|商家|转账|借贷|退款|报销|余额|账上|交易/;
const ask = /增长|涨幅|降幅|同比|环比|波动|变化|异常|比.{0,24}[多高低少贵]|趋势|图表|画成|画图|折线图|柱状图|占比|付没付|交没交|付了没|交了没|过吗|查|搜|找|翻翻|看看|看下|看一下|统计|算|对比|分析|比较|列出|按.{1,12}(?:排|分|看|汇总)|有哪些|有没有|几笔|多少|多久|哪[里天家次笔]|最[贵多高低大少后]|什么时候|上次|是否|几次|[?？]/;
// 入口只识别数据来源、意图和隐私边界，不在此处提取商户、品类和时间。
export {noSend} from './outbound';
import {noSend} from './outbound';
const avoid = [
  noSend,
  /(?:不(?:要|用|准|必|允许|想)|先不|请勿|别|禁止|无需)(?:再|去|帮我|给我|向|把|看|读取)*(?:查|看|翻|找|读|用|访问|分析)|不要把|别把/,
  /(?:删除|修改|清空|新增|写入|导入|导出|恢复|同步|创建|撤销).{0,12}(?:账单|流水|账目|账本|记录)|记一笔/,
  /翻译|润色|改写|造句|代码|脚本|开发|提示词|(?:怎么|如何|怎样).{0,18}(?:导出|导入|设置|添加|查账|查我的|查询|查找|记账)|示例|举例|假设|虚构/,
  /换个话题|换话题|聊聊|随便聊|(?:我|刚|昨天|今天).{0,8}(?:查了|看了|翻了).{0,5}(?:账单|账本|流水)/,
  /消费(?:观|主义|者|市场|指数|水平|税)|国内生产|全国|人均|(?:工资|收入|消费|支出)(?:概念|定义)|(?:朋友|同事|父母|别人|他人|同学|公司|他|她)的(?:账|流水|收支|消费)/,
  /日记|聊天记录|通话记录|浏览记录|历史消息|天气|新闻|股价|汇率|联网|上网|验证码|密码/,
  /(?:手机|运动app|健康app|其他app).{0,16}(?:记录|数据)|拾光.{0,12}(?:怎么|如何|怎样).{0,18}(?:记录|数据)/i,
];
const compact=(s:string)=>s.normalize('NFKC').replace(/\s+/g,'');
const shortRecord = (text:string) => /(?:记录|明细)呢[。?？]?$/.test(text);
const records = (text:string) => /记录|明细/.test(text) && (ask.test(text) || shortRecord(text));

export type AnalysisMode='summary'|'audit'|'detail';
const reference=/(?:这|那)(?:些|笔|份|几|批|组|里面|里边)|其中|里面|里边|上(?:轮|次|面|一轮|一批)|刚才|前面|刚刚/;
// 只用来建议核对的方式，不能作为发送许可。新主题及时间、金额等条件仍由规划器处理。
export function inspection(question:string):AnalysisMode|undefined{
  if(/复核|核对|误(?:匹配|命中|判|算)|混[进去入]|不(?:是|属于|相关|符合|相干)|无关|错算|算错|不该|误计|可疑|漏算|异类/.test(question)) return 'audit';
  if(/逐笔|逐条|逐个|每[笔次一]|明细分析|具体(?:日期|时间|商家|店名)|(?:列|展示|看看|提供).{0,24}(?:日期|时间|商家|店名|明细)/.test(question)) return 'detail';
}
export function refersToResult(question:string){
  return reference.test(question) || /^(?:请|帮我|给我|再|能不能)*(?:复核|核对|逐条|逐笔|哪些|有没有误)/.test(question);
}
const financial = (text:string) => ledgerSource.test(text) || (money.test(text) && ask.test(text));
const continuation = /^(?:那|再|在帮|还有|接着|继续|换成|换为|改成|把|将|只|光看|去掉|排除|除了|按|算|加上|列|分别|最大|最高|最低|最贵|具体|上次|这几|这些|这笔|其中|哪|相隔|平均|间隔)|呢[?？。]?$|(?:间隔|几次|多久|多少钱|哪天|几笔|前几|对比|分组)/;
// 已完成查询后的操作意图，与记录的主题、分类、商户无关。
export const queryContinuation=(text:string)=>continuation.test(text)
  || /^(?:请|帮我|再|重新|接着|继续)*(?:剔除|扣掉|过滤|缩小|放大|拆开|下钻|展开|追溯|细分|细看|分开|分别|占比|同比|环比|画|图表|走势|趋势|异常|波动|高峰|涨幅|变动|增加|减少|跟|和.{0,20}比|为什么.{0,18}[涨降多少高低贵]|上个?月|去年|今年|本月|改为|分[年月周日]|看看这些)/.test(text);
export function continuesRecords(question:string){
  const text=compact(question);
  return !financial(text) && queryContinuation(text);
}
function plain(m?:LifeChatMessage):m is LifeChatMessage {
  return !!m && m.role==='user' && !m.plannedLife && !m.photos?.length && !m.photoRefs?.length && !!m.content.trim()
    && m.content.length<=1200 && !avoid.some(pattern=>pattern.test(compact(m.content)));
}

export function ledgerRequest(messages:readonly LifeChatMessage[],today:string):LedgerRequest|undefined {
  const last=messages.at(-1);
  if (!plain(last)) return;
  const question=last.content.trim(), text=compact(question);
  const previous=messages.at(-2), original=messages.at(-3);
  const adjacent = previous?.role==='assistant' && !previous.memoryContext && plain(original) && !original.unanswered;
  const prior = adjacent && (previous.ledgerAnalysis || original.ledgerAnalysis);
  const clarifying=prior && previous.content===recordClarification;
  const followup = prior && (clarifying || queryContinuation(text) || previous.content===clarification
    || (refersToResult(text) && (!!inspection(text) || ask.test(text))));
  const sourceOnly=sourceCorrection(text);
  const personal=personalRecords(text);
  const correction = sourceOnly || (ledgerSource.test(text) && /找|查|搜|看|翻|用|从|数据/.test(text));
  if (!last.plannedLedger && !(financial(text) || records(text) || followup || personal)) return;
  if (!personal && !ask.test(text) && !shortRecord(text) && !/查账|[中里]|记账数据|(?:账单|账本|流水)[:：]/.test(text) && !last.plannedLedger && !followup) return;
  const context:string[]=[];
  if (adjacent && (correction || followup || records(text))) {
    for(let i=messages.length-3; i>=0 && context.length<3; i-=2){
      const prompt=messages[i], answer=messages[i+1];
      if (!plain(prompt) || prompt.unanswered || prompt.content.length>400 || answer.role!=='assistant' || answer.memoryContext) break;
      const q=prompt.content.trim();
      // “在账本里找”可修正刚才一次未成功的查找。绝不转发旧回答、照片、记忆或无关聊天。
      const lookup=records(q) || financial(q) || personalRecords(q) || (/上次|哪天|什么时候|几次|多久|哪年|几号/.test(q) && /我|以前|最近|之前/.test(q));
      if (!prompt.ledgerAnalysis && !(i===messages.length-3 && correction && lookup)) break;
      context.unshift(q);
      if (!prompt.ledgerAnalysis || (!queryContinuation(q) && !ledgerSource.test(q) && !sourceCorrection(compact(q)) && !(refersToResult(q) && inspection(q)))) break;
    }
  }
  const subject=sourceOnly||followup?context.find(q=>!sourceCorrection(compact(q))):undefined;
  const inherited=subject && personalRecords(compact(subject)) && !financial(compact(subject));
  const useRecords=!financial(text) && (sourceOnly ? !subject || !financial(compact(subject))
    : clarifying || personal || inherited);
  return {question,context,today,...(useRecords?{source:'records' as const}:{})};
}

// 固定周期的整体报表走原有可调月份、图表和分类预览。出现报表以外的条件，由模型规划。
export function plainLedgerReport(question:string){
  const remaining=compact(question).replace(/[\s,.!?。啊吧呢嘛呀]/g,'')
    .replace(/最近|近|过去|[本上这去前今]一?|自然月|财务月|[0-9一二三四五六七八九十两-]+|个|整|月|年/g,'')
    .replace(/帮忙|帮|给|麻烦|请问|请|那|你|我|本人|个人|的|再|一下|下|和|并|分析|分|按|把|画成|画|柱状图|折线图|图表|趋势|生成|看|查|总结|总|统计|盘点|汇总|对比|比较|比|算|收支|消费|财务|收入|支出|记录|花销|开支|开销|花费|情况|状况|多少|钱|花了|表|图/g,'');
  return !remaining;
}

export function localOnlyLedger(text:string){
  const query=compact(text);
  return noSend.test(query) && (financial(query)||records(query)||personalRecords(query.replace(noSend,'')));
}

export const clarification='想在拾光里查哪一类记录？可以补充项目、时段或条件，例如「查账，去年周末超过 50 元的消费」。';
export const queryTypes=['expense','income','transfer','loan','refund','reimbursement'] as const;
export const queryFields=['any','note','category','merchant','account','fromAccount','toAccount','tag','loanKind','reimburseStatus'] as const;
const ops=['contains','equals','excludes'] as const;
const groups=['none','day','month','year','weekday','category','type','merchant','account'] as const;
const taskGroups=[...groups,'note'] as const;
const orders=['newest','oldest','largest','smallest'] as const;
type Filter={field:typeof queryFields[number];op:typeof ops[number];values:string[]};
export interface LedgerPlan {
  /** 只由本机校验过的 query_records 计划设置，模型的账本工具无权指定。 */
  records?:true;
  from:string; to:string; types:(typeof queryTypes[number])[]; where:Filter[];
  analysis?:AnalysisMode;
  offset?:number; weekdays?:number[]; startHour?:number; endHour?:number;
  minFen?:number; maxFen?:number; groupBy:typeof taskGroups[number]; order:typeof orders[number]; limit?:number;
}

const strings=(values:readonly string[])=>({type:'string',enum:values});
const modes=['summary','audit','detail'] as const;
const properties={
  analysis:{...strings(modes),description:'建议的证据范围。一般统计 summary，语义复核误匹配 audit，逐笔时间、金额和商家分析 detail。仅建议，用户另行授权。'},
  from:{type:'string',description:'本地起始日期 YYYY-MM-DD，未指定时间时填 all'},
  to:{type:'string',description:'含截止日 YYYY-MM-DD，不晚于今天'},
  types:{type:'array',items:strings(queryTypes),minItems:1,maxItems:queryTypes.length},
  where:{type:'array',description:'条件之间为且。一个条件中 values 为或。无过滤填 []。',maxItems:8,items:{
    type:'object',additionalProperties:false,required:['field','op','values'],
    properties:{field:strings(queryFields),op:strings(ops),values:{type:'array',items:{type:'string',maxLength:64},minItems:1,maxItems:12}},
  }},
  minFen:{type:'integer',minimum:0,description:'金额下限，含，单位分'},maxFen:{type:'integer',minimum:0,description:'金额上限，含，单位分'},
  weekdays:{type:'array',items:{type:'integer',minimum:1,maximum:7},minItems:1,maxItems:7,description:'当地星期，周一为 1，周日为 7'},
  startHour:{type:'integer',minimum:0,maximum:23,description:'当地小时，含'},endHour:{type:'integer',minimum:1,maximum:24,description:'当地小时，不含'},
  offset:{type:'integer',minimum:0,maximum:50,description:'按指定顺序排除前 N 笔，再截取 limit 笔'},
  groupBy:strings(groups),order:strings(orders),limit:{type:'integer',minimum:1,maximum:50,description:'仅最近一笔、最大 N 笔等明确取样才填，先排序取样再汇总'},
};
export function ledgerTool(previous?:LedgerPlan[]){
  if(!previous?.length || previous.some(p=>p.records)) return queryTool;
  const items=queryTool.function.parameters.properties.queries.items;
  return {...queryTool,function:{...queryTool.function,parameters:{
    ...queryTool.function.parameters,properties:{queries:{...queryTool.function.parameters.properties.queries,
      items:{...items,required:[],properties:{...items.properties,
        inherit:{type:'integer',minimum:1,maximum:previous.length,description:'沿用 previousPlan 第几组（从 1 起），只需写变化的字段'},
        andWhere:{...properties.where,description:'追加到继承的过滤条件，不替换原条件。与 where 互斥'},
      }},
    }},
  }}};
}
export const queryTool={type:'function',function:{name:'query_ledger',description:'查询用户在拾光已记的交易，支持同时比较三个不同范围。只读。',
  parameters:{type:'object',required:['queries'],additionalProperties:false,properties:{
    queries:{type:'array',minItems:1,maxItems:3,items:{type:'object',additionalProperties:false,properties,required:['from','to','types','where']}},
  }},
}};

// 仅在支持本机分组别名还原的任务通道发布备注分组。旧查询协议继续使用原白名单。
const taskQueries=queryTool.function.parameters.properties.queries;
export const taskQueryTool={...queryTool,function:{...queryTool.function,parameters:{...queryTool.function.parameters,
  properties:{
    statistics:{type:'array',maxItems:3,uniqueItems:true,items:strings(['extremes','mean','timing']),
      description:'额外指标，默认省略。仅在用户明确要求时选择，extremes 最大最小，mean 平均单笔，timing 首次、最近时间和平均间隔。'},
    queries:{...taskQueries,items:{...taskQueries.items,properties:{...properties,
    groupBy:{...strings(taskGroups),description:'按同一字段汇总用分组。note 按备注分组，返回代号，本机将代号替换成组名。'},
    order:{...strings(orders),description:'按金额从低到高用 smallest，从高到低用 largest。备注分组时按合计排序。'},
  }}}},
}}};

export const planningPrompt=[
  '你是拾光账本的查询规划器。根据当前问题和相邻的用户查账问题编制只读查询，一次提交完整计划。只查询个人账单。不要回答金额、模拟结果、联网或写代码。',
  '你有权生成本机记账查询。用户问有没有某项目的记录，默认指拾光已记的该项交易。更正数据源时从 context 恢复刚才要查的项目，不能要求用户上传账单。不会查询银行或外部平台。',
  '询问是否混入无关记录、是否误判，用 analysis=audit，保留原查询的全部候选，不能把否定问句变成排除条件。需要了解每笔交易或结合时间金额推理时用 analysis=detail。复核之前只按原条件查，不擅自缩小候选范围。',
  '逻辑表 ledger 是已排除回收站的有效流水。entries.occurredAt 是设备当地日期，amount 是人民币整数分。已连接 categories 分类及父类、merchants 商家、accounts 账户、entryTags 和 tags 标签。只能使用下列逻辑字段，无需手写 JOIN。',
  'type 取 expense 支出、income 收入、loan 借贷、transfer 转账、refund 退款、reimbursement 报销到账。转账与借贷不算收支。expense 自动扣除范围内关联退款和按账本设置冲抵的报销，income 按设置含报销收入。只有单查退款或报销才单列其类型。',
  'note 备注，category 分类，merchant 商家，account 账户，fromAccount 转出，toAccount 转入，tag 标签，loanKind 借入/借出/还款/收款，reimburseStatus 未报销/待报销/已报销。any 同时检索分类、商家、备注、标签和账户。',
  '同一个消费主题请主动生成常见近义词、缩写和口语记法，放在同一 any contains 条件。不要扩充为无关的上位类别。多个独立限制用不同条件，排除用 excludes。多个需要比较的主题或时段分别给出 queries。遇到追问时，previousPlan 是上轮已执行的筛选条件，保留本轮未修改的条件。换项目时替换主题和别名，单独提出新问题时不要套用旧条件。',
  '无时间且没有可继承范围时用 all 到今天。实际日期按 today 推算，不编造缺失的月份。金额严格大于需加 1 分。按月等按需 groupBy，默认 none。间隔、首次、最近一次、最大额由本机计算，频率问题不要截断样本。',
  '如果工具提供 inherit，连续追问只填 inherit（上一轮第几组，从 1 开始）和变化字段，andWhere 可追加条件，where 会替换全部过滤条件。沿用多个范围须逐组继承。新查询必须给 from、to、types、where。修改排序取样时确保 offset、limit 含义仍正确，必要时改用完整计划。',
  '给多期比较按时间从早到晚排列。同环比优先取同样的已过天数，明确要求整期时尊重原范围。用 groupBy 给出需要解释的维度；本机会另外生成趋势、对比和异常线索。分析差异时不要预先过滤掉异常项。',
  '排序可用 newest、oldest、largest、smallest。要排除最贵一笔时用 largest 和 offset=1。按 weekday 指定周几用 weekdays。时段是左闭右开，当天 0 至 24。跨午夜分成两个条件组。',
  '若没有明确的本人记账查询、条件不足、要写账或读其他数据，返回 {"clarify":true}。不得扩大为无条件全账本查询。',
].join('\n');

export class QueryPlanError extends Error {
  constructor(){super('查询条件不完整或超出范围，请补充想查的项目或时段。');}
}
function invalid():never { throw new QueryPlanError(); }
function object(value:unknown,allowed:string[]):Record<string,unknown> {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).some(k=>!allowed.includes(k))) invalid();
  return value as Record<string,unknown>;
}
function choose<T extends string>(value:unknown,allowed:readonly T[]):T {
  if (typeof value!=='string'||!allowed.includes(value as T)) invalid();
  return value as T;
}
function array(value:unknown,max:number,min=1):unknown[] {
  if (!Array.isArray(value)||value.length<min||value.length>max) invalid();
  return value;
}
function integer(value:unknown,max=Number.MAX_SAFE_INTEGER,min=0):number {
  if (typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max) invalid();
  return value;
}
function date(value:unknown):string {
  if (typeof value!=='string'||!/^(?:19|20|21)\d\d-\d\d-\d\d$/.test(value)) invalid();
  const d=new Date(value+'T00:00:00Z');
  if (!Number.isFinite(+d)||d.toISOString().slice(0,10)!==value) invalid();
  return value;
}

function expandQuery(item:unknown,previous?:LedgerPlan[]){
  const input=object(item,[...Object.keys(properties),'inherit','andWhere']);
  const {inherit,andWhere,...patch}=input;
  if(inherit===undefined){
    if(andWhere!==undefined) invalid();
    return patch;
  }
  if(!previous?.length || previous.some(p=>p.records)) invalid();
  const base=previous[integer(inherit,previous.length,1)-1];
  if(andWhere!==undefined && patch.where!==undefined) invalid();
  // 只允许从本机已执行计划补齐字段。继承后仍完整走字段、范围和最大条件数校验。
  const merged:Record<string,unknown>={...base,analysis:undefined,...patch};
  if(andWhere!==undefined) merged.where=[...base.where,...array(andWhere,8)];
  return merged;
}

export function parseQueries(raw:string,today:string,previous?:LedgerPlan[],mode?:'task'):LedgerPlan[] {
  if (typeof raw!=='string'||raw.length>12000) invalid();
  let value:unknown;
  try { value=JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1')); } catch { invalid(); }
  const root=object(value,['queries']);
  return array(root.queries,3).map(item=>{
    const q=expandQuery(item,previous);
    const from=q.from==='all'?'all':date(q.from),to=date(q.to);
    if ((from!=='all'&&from>to)||to>date(today)) invalid();
    const types=Array.from(new Set(array(q.types,queryTypes.length).map(t=>choose(t,queryTypes))));
    const where=array(q.where,8,0).map(row=>{
      const f=object(row,['field','op','values']);
      const values=array(f.values,12).map(v=>{
        if (typeof v!=='string'||!v.trim()||v.length>64||/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(v)) invalid();
        return v.trim();
      });
      return {field:choose(f.field,queryFields),op:choose(f.op,ops),values:[...new Set(values)]};
    });
    const minFen=q.minFen===undefined ? undefined : integer(q.minFen);
    const maxFen=q.maxFen===undefined ? undefined : integer(q.maxFen);
    if (minFen!=null&&maxFen!=null&&minFen>maxFen) invalid();
    const weekdays=q.weekdays===undefined?undefined:[...new Set(array(q.weekdays,7).map(v=>integer(v,7,1)))];
    const startHour=q.startHour===undefined?undefined:integer(q.startHour,23);
    const endHour=q.endHour===undefined?undefined:integer(q.endHour,24,1);
    if((startHour??0)>=(endHour??24)) invalid();
    const offset=q.offset===undefined?undefined:integer(q.offset,50);
    const limit=q.limit===undefined?undefined:integer(q.limit,50,1);
    if (from==='all'&&!where.length&&!limit&&!weekdays&&startHour==null&&endHour==null&&minFen==null&&maxFen==null) invalid();
    const analysis=q.analysis===undefined?undefined:choose(q.analysis,modes);
    return {from,to,types,where,analysis,minFen,maxFen,limit,offset,weekdays,startHour,endHour,groupBy:choose(q.groupBy===undefined?'none':q.groupBy,mode==='task'?taskGroups:groups),
      order:choose(q.order===undefined?'newest':q.order,orders)};
  });
}
