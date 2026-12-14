import {evidencePreview,evidenceLimitMessage} from '../ledgerEvidence';
import {db} from '../db';
import {parseQueries,queryTool,QueryPlanError,type LedgerRequest} from '../ledgerPlan';
import {recordTool} from '../recordPlan';
import {lifeTool,parseLifePlan} from '../lifeSearchPlan';
import type {Destination} from './readPlanner';
import {readTaskLedger, type QueryReview} from './ledgerPlanner';
import {readTaskLife,type LifeReview} from './lifePlanner';
import {executeQueries} from './ledgerExecutor';
import {isLifeResultCurrent,taskLifeProjection,type LifeSource} from './lifeEvidence';

const sources:LifeSource[]=['diary','wish','memory','ledger'];
export const taskSchemas=[queryTool,recordTool,lifeTool(sources),{type:'function',function:{
  name:'query_habits',description:'按打卡天数列出习惯，未指定主题时 terms 填空数组。',
  parameters:{type:'object',required:['from','to','terms'],additionalProperties:false,properties:{
    from:{type:'string',description:'YYYY-MM-DD 或 all'},to:{type:'string',description:'截止日 YYYY-MM-DD'},
    terms:{type:'array',maxItems:12,items:{type:'string',maxLength:32}},
  }}
}}];
export interface TaskData {
  label:string; local:string; payload:unknown; verify:(signal?:AbortSignal)=>Promise<void>;
  ledger?:QueryReview;life?:LifeReview;
  /** 仅供本机按当时显示顺序回指习惯，不作为请求字段。 */
  subjects?:string[];
}
function changed():never { throw new Error('本机依据已变化，请重新查询'); }
function bad():never { throw new QueryPlanError(); }
function windowOf(input:Record<string,unknown>,today:string){
  const {from,to}=input;
  return parseQueries(JSON.stringify({queries:[{from,to,types:['expense'],where:[],limit:1}]}),today)[0];
}
async function habits(input:Record<string,unknown>,today:string,signal?:AbortSignal){
  signal?.throwIfAborted();
  if(Object.keys(input).some(k=>!['from','to','terms'].includes(k))) bad();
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
    return data.sort((a,b)=>b.days-a.days||a.id-b.id);
  });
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
    return {label:'习惯打卡',local:lines.join('\n')||'未找到相应习惯。',subjects:items.map(h=>h.name),
      payload:{items,omitted},verify:async current=>{
        if(snapshot!==JSON.stringify(await habits(args,q.today,current))) changed();
      }};
  }
  if(name==='query_life'){
    // 允许用户明确授权的整份列表。日期、主题、来源和模式仍经过与单源查询相同的校验。
    const all=args.from==='all' && Array.isArray(args.terms) && !args.terms.length;
    const linked=args.mode==='linked';
    const normalized={...args,...(all?{mode:args.mode??'browse'}:{})};
    const plan=parseLifePlan(JSON.stringify(normalized),{...q,sources},sources);
    const request={...q,sources:plan.sources,...(linked?{linked:true as const}:{})};
    const {reply,lifeResult:life}=await readTaskLife(request,plan,destination,signal);
    const result=life.result!;
    return {label:'生活记录',local:reply,life,payload:taskLifeProjection(result),
      verify:async current=>{
        current?.throwIfAborted();
        if(!await isLifeResultCurrent(result)) changed();
        current?.throwIfAborted();
      }};
  }
  if(name!=='query_ledger' && name!=='query_records') bad();
  const records=name==='query_records';
  const {reply,queryResult:ledger}=await readTaskLedger({...q,...(records?{source:'records' as const}:{})},raw,destination,signal);
  // 不同组独立选取证据级别。复核仅给去重线索，逐笔模式复用账本白名单。
  const payload=ledger.results.map((result,i)=>{
    const plan=ledger.plans[i],mode=plan.analysis??'summary';
    if(mode==='summary')return result.summary;
    const group={...ledger,plans:[plan],results:[result]};
    const limit=evidenceLimitMessage(group,mode);
    if(limit)return {summary:result.summary,omitted:limit};
    const preview=evidencePreview(group,mode);
    if(mode==='detail')return {summary:result.summary,rows:JSON.parse(preview.bodies[0]).queries[0].rows};
    return {summary:result.summary,clues:preview.bodies.flatMap(b=>JSON.parse(b).groups)};
  });
  const scope=payload.some(p=>'rows' in p)?' · 含逐笔明细':payload.some(p=>'clues' in p)?' · 含复核线索':'';
  return {label:records?'活动与消费':'账单'+scope,local:reply,ledger,payload,
    verify:async current=>{if(JSON.stringify(await executeQueries(ledger.plans,current))!==JSON.stringify(ledger.results)) changed();}};
}
