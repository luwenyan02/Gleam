import {evidencePreview,evidenceLimitMessage,clueText} from '../ledgerEvidence';
import {db} from '../db';
import {assertMcpArgs} from '../mcpSchema';
import {parseQueries,taskQueryTool,QueryPlanError,type LedgerRequest} from '../ledgerPlan';
import {recordTool,parseRecordPlan} from '../recordPlan';
import {lifeTool,parseLifePlan} from '../lifeSearchPlan';
import type {Entry} from '../types';
import type {Destination} from './readPlanner';
import {readTaskLedger, type QueryReview} from './ledgerPlanner';
import {readTaskLife,type LifeReview} from './lifePlanner';
import {executeQueries} from './ledgerExecutor';
import {trialFor} from './ledgerRecheck';
import {isLifeResultCurrent,taskLifeProjection,type LifeResult,type LifeSource} from './lifeEvidence';
import {listWishes} from './wishRepo';

const sources:LifeSource[]=['diary','wish','memory','ledger'];
export function taskLifeTool(allowedSources:readonly LifeSource[]=sources,allowLinked=true){
  const base=lifeTool([...allowedSources],allowLinked);
  return {...base,function:{...base.function,
    description:'检索本机生活记录和关联证据（只读）。查看心愿或日记已明确关联的账单时，设 mode="linked"、from="all"（除非用户限定账单日期）且 sources 同时包含 "wish"/"diary" 与 "ledger"；未包含 ledger 时 related 为空不代表无关联账单。',
  }};
}
export const taskSchemas=[taskQueryTool,recordTool,taskLifeTool(sources),{type:'function',function:{
  name:'query_habits',description:'按打卡天数列出习惯，未指定主题时 terms 填空数组。',
  parameters:{type:'object',required:['from','to','terms'],additionalProperties:false,properties:{
    from:{type:'string',description:'YYYY-MM-DD 或 all'},to:{type:'string',description:'截止日 YYYY-MM-DD'},
    order:{type:'string',enum:['asc','desc'],description:'按打卡天数升序或降序，默认降序。'},
    terms:{type:'array',maxItems:12,items:{type:'string',maxLength:32}},
  }}
}}];
export interface TaskData {
  label:string; local:string; payload:unknown; verify:(signal?:AbortSignal)=>Promise<void>;
  ledger?:QueryReview;life?:LifeReview;
  /** 当前查询实际涉及的本机资源。仅供本机续问时限制候选，不代表授权。 */
  sourceIds?:string[];
  /** 仅供本机按当时显示顺序回指习惯，不作为请求字段。 */
  subjects?:string[];
  period?:{from:string;to:string};
}
function changed():never { throw new Error('本机依据已变化，请重新查询'); }
function bad():never { throw new QueryPlanError(); }
function windowOf(input:Record<string,unknown>,today:string){
  const {from,to}=input;
  return parseQueries(JSON.stringify({queries:[{from,to,types:['expense'],where:[],limit:1}]}),today)[0];
}
function validateHabitKeys(input:Record<string,unknown>){
  if(Object.keys(input).some(k=>!['from','to','terms','order'].includes(k))
    ||(input.order!==undefined&&input.order!=='asc'&&input.order!=='desc'))bad();
}
async function habits(input:Record<string,unknown>,today:string,signal?:AbortSignal){
  signal?.throwIfAborted();
  validateHabitKeys(input);
  const {from,to}=windowOf(input,today);
  if(!Array.isArray(input.terms)||input.terms.length>12) bad();
  const terms=input.terms.map(t=>typeof t==='string'&&t.trim()&&t.length<=32?t.trim().toLowerCase():bad());
  return db.transaction('r',[db.habits,db.habitChecks],async()=>{
    const list=(await db.habits.toArray()).filter(h=>!terms.length||terms.some(t=>h.name.toLowerCase().includes(t)));
    const data=[];
    let remaining=50000;
    for(const h of list){
      signal?.throwIfAborted();
      const rows=await db.habitChecks.where('[habitId+day]').between([h.id,from==='all'?'':from],[h.id,to],true,true).limit(remaining+1).toArray();
      remaining-=rows.length;
      if(remaining<0) throw new Error('打卡较多，请缩小时间范围');
      const days=[...new Set(rows.map(r=>r.day))];
      // 首末日和天数相同也可能是换过的原件。只在本机留存身份与版本。
      const checks=rows.map(r=>[r.id,r.day,r.checkAt,r.createdAt,r.updatedAt]);
      data.push({name:h.name,days:days.length,first:days[0],latest:days.at(-1),id:h.id,createdAt:h.createdAt,updatedAt:h.updatedAt,checks});
    }
    signal?.throwIfAborted();
    return data.sort((a,b)=>(input.order==='asc'?a.days-b.days:b.days-a.days)||a.id-b.id);
  });
}
// 附加统计仅控制获准的投影字段，不改取数范围和旧账本协议。
function ledgerInput(input:Record<string,unknown>){
  const {statistics,...query}=input;
  if(statistics!==undefined){
    const properties=taskQueryTool.function.parameters.properties;
    try{assertMcpArgs({type:'object',properties:{statistics:properties.statistics}},{statistics});}
    catch{bad();}
  }
  return {raw:JSON.stringify(query),statistics:new Set<string>(Array.isArray(statistics)?statistics:[])};
}

// 预检、范围比较和实际读取共用解析，避免过滤泛指词后把主题检索变成全量浏览。
function lifePlan(args:Record<string,unknown>,today:string){
  const normalized=args.from==='all'&&Array.isArray(args.terms)&&!args.terms.length
    ?{...args,mode:args.mode??(Array.isArray(args.sources)&&args.sources.includes('ledger')?'linked':'browse')}
    :args;
  return parseLifePlan(JSON.stringify(normalized),{today,question:'',context:[],sources},sources);
}

// 同批请求先做不访问数据库的全量预检，保证后项无效时前项不会执行。
export function validateTaskArgs(name:string,args:Record<string,unknown>,today:string){
  const raw=JSON.stringify(args);
  const q={today,question:'',context:[]};
  if(name==='query_ledger')return parseQueries(ledgerInput(args).raw,today,undefined,'task');
  if(name==='query_records')return parseRecordPlan(raw,q,null);
  if(name==='query_life')return lifePlan(args,today);
  if(name!=='query_habits')bad();
  validateHabitKeys(args);
  windowOf(args,today);
  if(!Array.isArray(args.terms)||args.terms.length>12||args.terms.some(t=>typeof t!=='string'||!t.trim()||t.length>32))bad();
}

/** 只有同源的收窄查询能沿用本轮检索范围。先走真实计划解析，避免空主题、泛指词或 OR 并集绕过限制。 */
export function widensLifeSearch(args:Record<string,unknown>,today:string,records:readonly TaskData[]){
  const prior=records.flatMap(r=>r.life?.result?[r.life.result]:[]);
  if(!prior.length)return false;
  let next:ReturnType<typeof lifePlan>;
  try{next=lifePlan(args,today);}catch(error){
    if(error instanceof QueryPlanError)return true;
    throw error;
  }
  const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\ufeff]/gu,'');
  return prior.some(({plan,focus,anchors,keepsake})=>{
    if(!plan.sources.some(s=>s!=='ledger'&&next.sources.includes(s)))return false;
    if(focus||anchors||keepsake)return true;
    if(plan.terms.length&&(!next.terms.length||next.terms.some(term=>
      !plan.terms.some(old=>normalize(term).includes(normalize(old))))))return true;
    if(plan.exclude?.some(old=>!next.exclude?.some(term=>normalize(old).includes(normalize(term)))))return true;
    return plan.from!=='all'&&(next.from==='all'||next.from<plan.from)||next.to>plan.to||
      next.mode!==plan.mode&&!!next.mode&&next.mode!=='linked'&&next.sources.includes('diary')||
      next.sources.includes('ledger')&&!plan.sources.includes('ledger')&&next.mode!=='linked';
  });
}

export async function enrichLifeTaskPayload(result:LifeResult,basePayload:Record<string,unknown>){
  const baseItems=Array.isArray(basePayload.items)?(basePayload.items as Array<Record<string,unknown>>):[];
  let enrichedItems=baseItems;
  let linkedTotals:{expenseFen?:number;incomeFen?:number;transferFen?:number;loanFen?:number}|undefined;
  let linkedBillsNote:string|undefined;

  if(!result.plan.sources.includes('ledger')){
    const hasWish=baseItems.some(item=>item.source==='wish');
    const hasDiary=baseItems.some(item=>item.source==='diary');
    let anyLinkedRef=false;
    if(hasWish){
      const wishById=new Map((await listWishes()).map(w=>[w.id,w]));
      enrichedItems=baseItems.map(item=>{
        if(item.source!=='wish'||typeof item.ref!=='number')return item;
        const row=result.rows[item.ref-1];
        if(!row||row.source!=='wish')return item;
        const wish=wishById.get(String(row.id));
        const refs=row.visitId?wish?.visits.find(v=>v.id===row.visitId)?.bills:wish?.bills;
        if(refs?.length){
          anyLinkedRef=true;
          return {...item,linkedBillCount:refs.length};
        }
        return item;
      });
    }
    if(hasWish||hasDiary){
      linkedBillsNote=anyLinkedRef
        ?'本次未包含 ledger 来源，仅标注心愿自身记录的关联账单引用数（linkedBillCount），未展开账单明细；查看关联账单详情与金额请调用 query_life(mode="linked", from="all", sources=["wish","ledger"])。'
        :'本次未包含 ledger 来源，尚未核对关联账单；如用户询问关联账单，请调用 query_life(mode="linked", from="all", sources=["wish"或"diary","ledger"])，切勿在未查 ledger 时断言无关联账单。';
    }
  }else{
    const ledgerIds=baseItems
      .filter(item=>item.source==='ledger'&&typeof item.ref==='number')
      .map(item=>Number(result.rows[(item.ref as number)-1]?.id))
      .filter(id=>Number.isSafeInteger(id)&&id>0);
    if(ledgerIds.length){
      const [entries,accounts]=await db.transaction('r',[db.entries,db.accounts],()=>
        Promise.all([db.entries.bulkGet(ledgerIds),db.accounts.toArray()]));
      const entryById=new Map(entries.filter((e):e is Entry=>!!e).map(e=>[e.id,e]));
      const accountNames=accounts.map(a=>a.name);
      enrichedItems=baseItems.map(item=>{
        if(item.source!=='ledger'||typeof item.ref!=='number')return item;
        const row=result.rows[item.ref-1];
        if(!row||row.source!=='ledger')return item;
        const raw=entryById.get(Number(row.id));
        const safeNote=raw?.note?clueText(raw.note,accountNames):undefined;
        return {
          ...item,
          ...(safeNote?{note:safeNote}:{}),
          ...(row.netFen!==undefined&&row.netFen!==item.amountFen?{netFen:row.netFen}:{}),
        };
      });
    }
    if(result.totals){
      const {expense,income,transfers,loans}=result.totals;
      const totalsObj={
        ...(expense!=null?{expenseFen:expense}:{}),
        ...(income!=null?{incomeFen:income}:{}),
        ...(transfers?{transferFen:transfers}:{}),
        ...(loans?{loanFen:loans}:{}),
      };
      if(Object.keys(totalsObj).length)linkedTotals=totalsObj;
    }
    if(result.plan.mode==='linked'&&result.plan.from!=='all'&&baseItems.some(item=>item.source==='wish')){
      const wishById=new Map((await listWishes()).map(w=>[w.id,w]));
      const truncated=baseItems.some(item=>{
        if(item.source!=='wish'||typeof item.ref!=='number')return false;
        const row=result.rows[item.ref-1];
        if(!row||row.source!=='wish')return false;
        const wish=wishById.get(String(row.id));
        const refs=row.visitId?wish?.visits.find(v=>v.id===row.visitId)?.bills:wish?.bills;
        return !!refs?.length&&refs.length>row.related.length;
      });
      if(truncated)linkedBillsNote='所选日期范围之外还有关联账单未纳入，如需全部关联账单请将 from 设为 "all"。';
    }
  }

  return {
    ...basePayload,
    items:enrichedItems,
    ...(linkedTotals?{linkedTotals}:{}),
    ...(linkedBillsNote?{linkedBillsNote}:{}),
  };
}

export async function readTaskData(name:string,input:object,q:LedgerRequest,destination:Destination,signal:AbortSignal):Promise<TaskData>{
  const args=input as Record<string,unknown>;
  const raw=JSON.stringify(input);
  if(name==='query_habits'){
    const all=await habits(args,q.today,signal);
    const items=all.slice(0,30).map(({name,days,first,latest})=>({name,days,first,latest}));
    const snapshot=JSON.stringify(all),omitted=all.length-items.length;
    const lines=items.map((h,i)=>(i+1)+'. '+h.name+' · '+h.days+' 天');
    if(omitted) lines.push('另有 '+omitted+' 项未展示，可指定习惯名称查询。');
    return {label:'习惯打卡',sourceIds:['habits'],period:{from:String(args.from),to:String(args.to)},local:lines.join('\n')||'未找到相应习惯。',subjects:items.map(h=>h.name),
      payload:{items,omitted},verify:async current=>{
        if(snapshot!==JSON.stringify(await habits(args,q.today,current))) changed();
      }};
  }
  if(name==='query_life'){
    // 允许用户明确授权的整份列表。日期、主题、来源和模式仍经过与单源查询相同的校验。
    const plan=lifePlan(args,q.today);
    const linked=plan.mode==='linked';
    const request={...q,sources:plan.sources,...(linked?{linked:true as const}:{})};
    const {reply,lifeResult:life}=await readTaskLife(request,plan,destination,signal);
    const result=life.result!;
    return {label:'生活记录',sourceIds:[...plan.sources],period:{from:plan.from,to:plan.to},local:reply,life,payload:taskLifeProjection(result),
      verify:async current=>{
        current?.throwIfAborted();
        if(!await isLifeResultCurrent(result)) changed();
        current?.throwIfAborted();
      }};
  }
  if(name!=='query_ledger' && name!=='query_records') bad();
  const records=name==='query_records';
  const options=records?{raw,statistics:undefined}:ledgerInput(args);
  const {reply,queryResult:ledger}=await readTaskLedger({...q,...(records?{source:'records' as const}:{})},options.raw,destination,signal);
  const payload=ledgerProjection(ledger,options.statistics);
  const snapshot=JSON.stringify(payload);
  const scope=payload.some(p=>'rows' in p)?' · 含逐笔明细':payload.some(p=>'clues' in p)?' · 含复核线索':'';
  const empty=ledger.results.flatMap((r,i)=>{
    if(r.summary.matched)return [];
    const {from,to}=ledger.plans[i];
    return [(from==='all'?'截至 '+to:from===to?from:from+' 至 '+to)+' 没有匹配账单，无法据此确认金额。'];
  });
  const local=empty.length?[...empty,reply].join('\n'):reply;
  return {sourceIds:records?['ledger','diary','habits']:['ledger'],label:records?'活动与消费':'账单'+scope,local,ledger,payload,
    verify:async current=>{
      if(JSON.stringify(await executeQueries(ledger.plans,current))!==JSON.stringify(ledger.results)||
        JSON.stringify(payload)!==snapshot)changed();
    }};
}

export function ledgerProjection(ledger:QueryReview,statistics?:ReadonlySet<string>){
  // 不同组独立选取证据级别。复核仅给去重线索，逐笔模式复用账本白名单。
  return ledger.results.map((result,i)=>{
    const plan=ledger.plans[i],mode=plan.analysis??'summary';
    // 空集不产生零金额证据。保留模型已经提交的范围，复核线索仍不附日期。
    if(!result.summary.matched)return {status:'empty',...(mode==='audit'?{}:{from:plan.from,to:plan.to}),
      ...(result.summary.recordDays==null?{}:{recordDays:result.summary.recordDays})};
    if(mode==='summary'){
      if(!statistics)return result.summary;
      const {largestFen,smallestFen,averageFen,first,latest,averageGapDays,groups,...base}=result.summary;
      // 未选交易类型的零占位没有证明力。保留实际抵扣与净额口径。
      const selected=(values:object)=>Object.fromEntries(Object.entries(values).filter(([key,v])=>{
        const kind=plan.types.find(t=>key===t+'Fen'||key===t+'Count');
        return kind||v!==0||!/(Fen|Count)$/.test(key);
      }));
      return {...selected(base),...(groups?{groups:groups.map(selected)}:{}),
        ...(statistics.has('extremes')?{largestFen,smallestFen}:{}),
        ...(statistics.has('mean')?{averageFen}:{}),
        ...(statistics.has('timing')?{first,latest,averageGapDays}:{})};
    }
    const group={...ledger,plans:[plan],results:[result]};
    const limit=evidenceLimitMessage(group,mode);
    if(limit)return {summary:result.summary,omitted:limit};
    const preview=evidencePreview(group,mode);
    if(mode==='detail'){
      const rows=JSON.parse(preview.bodies[0]).queries[0].rows;
      const retained=trialFor(ledger)?.rows[i].flatMap((r,j)=>r.excluded?[]:[j+1]);
      // 仅扩充本轮的逐笔授权预览。保持原查账协议、摘要和去重线索的白名单不变。
      result.rows.forEach(({netFen,reimburseStatus},index)=>{
        if(retained){
          rows[index].number=retained[index];
          if(rows[index].refundFor!=null)rows[index].refundFor=retained[rows[index].refundFor-1];
        }
        if(netFen!==undefined)rows[index].netFen=netFen;
        if(reimburseStatus)rows[index].reimburseStatus=reimburseStatus;
      });
      return {summary:result.summary,rows};
    }
    return {summary:result.summary,clues:preview.bodies.flatMap(b=>JSON.parse(b).groups)};
  });
}
