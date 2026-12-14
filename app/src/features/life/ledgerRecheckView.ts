import { esc } from '../../core/esc';
import { formatFenCny } from '../../core/money';
import type { LifeChatMessage } from '../../core/types';
import type { QueryReview } from '../../core/repo/ledgerPlanner';
import { focusedEdit, focusTrialEntry, originalEntry, recheck, trialFor, trialSummary, recheckIntent, fromReport, fromLookup, type TrialEdit } from '../../core/repo/ledgerRecheck';
import { openEntryDetail } from '../detail/entrySwipe';
import { queryEvidence, reportEvidence, localEvidence } from './lifeChatSession';
import './ledgerRecheck.css';

type Tab='all'|'unsure'|'removed';
interface ListView { tab:Tab; page:number }
const pageSize=12;
const defaults=():ListView=>({tab:'all',page:0});
const listState=new WeakMap<QueryReview,ListView[]>();
function viewFor(review:QueryReview,group:number){
  if(!listState.has(review)) listState.set(review,review.plans.map(defaults));
  return listState.get(review)![group];
}

function concerns(review:QueryReview,group:number){
  const state=trialFor(review)!;
  const audit=state.original.audit?.[group]?.rows;
  return state.rows[group].map((row,i)=>{
    const hint=audit?.[i];
    const reason=hint&&hint.verdict!=='keep'?hint.reason??'模型建议核对':row.reason;
    return {i,row,reason};
  });
}

function summaryText(review:QueryReview,group:number){
  const rows=concerns(review,group);
  const count=rows.filter(r=>r.reason&&!r.row.excluded).length;
  const excluded=rows.length-review.results[group].totalRows;
  const header='核对 '+rows.length+' 条'+(excluded?'，排除 '+excluded+' 条':'');
  const summary=trialSummary(review,group);
  const note=count?'还有 '+count+' 条需核实用途，暂时计入。':'用途以原账为准。';
  return header+'。'+summary+(summary.endsWith('。')?'':'。')+note;
}

/** 只有上一张可见且能重新核验的卡片能提供本机编号，历史回复文本不能补造原件。 */
export async function recheckLedgerTurn(history:readonly LifeChatMessage[],signal:AbortSignal){
  const message=history.at(-1),answer=history.at(-2);
  if(!message||message.role!=='user'||message.photos?.length||message.photoRefs?.length||answer?.role!=='assistant') return;
  const intent=recheckIntent(message.content);
  if(!intent) return;
  const report=reportEvidence.get(answer);
  const lookup=localEvidence.get(answer);
  const review=queryEvidence.get(answer)??(report?await fromReport(report,signal)
    :lookup?.hits.length?await fromLookup(lookup,signal):undefined);
  if(!review?.results.length) return;
  const edit=intent.op==='inspect'?focusedEdit(review,message.content)??intent:intent;
  const hasRows=trialFor(review)?.original.results??review.results;
  if(!hasRows.some(r=>r.totalRows)) return;
  const pick='index' in edit && !hasRows[edit.group??(hasRows.length===1?0:-1)]?.totalRows;
  const invalid='index' in edit && (pick||edit.index<0||edit.index>=hasRows[edit.group??0].totalRows);
  const queryResult=await recheck(review,invalid?{op:'inspect'}:edit,signal);
  const summary=queryResult.results.map((_,i)=>
    (hasRows.length>1?'第 '+(i+1)+' 组 · ':'')+summaryText(queryResult,i)).join('\n\n');
  const hint=invalid||(!('index' in edit)&&/[这那]笔/.test(message.content))?'请在原清单点「排除」或「恢复」，也可以告诉我组号和编号。':'';
  return {reply:summary+'\n\n'+hint+'只在本机试算，原账未改动。',queryResult};
}

export function trialList(review:QueryReview,group:number,disabled:boolean){
  const state=trialFor(review)!;
  const {tab,page}=viewFor(review,group);
  const rows=concerns(review,group);
  const removed=rows.filter(x=>x.row.excluded);
  const unsure=rows.filter(x=>x.reason&&!x.row.excluded);
  const items=tab==='all'?rows:tab==='removed'?removed:unsure;
  const first=Math.max(0,Math.min(page,Math.ceil(items.length/pageSize)-1))*pageSize;
  const lock=disabled?'disabled':'';
  const toggle=(key:Tab,label:string,count:number)=>`<button data-trial-tab="${key}" class="${tab===key?'active':''}"
    aria-pressed="${tab===key}" ${lock}>${label} ${count}</button>`;
  const segment=`<div class="seg" role="group" aria-label="原清单筛选">
    ${toggle('all','全部',rows.length)}${toggle('unsure','待核实',unsure.length)}${toggle('removed','已排除',removed.length)}</div>`;
  const list=items.slice(first,first+pageSize).map(({i,row,reason})=>{
    const label=row.excluded?'恢复':'排除';
    return `<div class="trial-line${row.excluded?' removed':''}">
      <button data-trial-origin="${i}" ${lock}><span><b>${i+1}. ${esc(row.label)}</b>
        <small>${esc(row.date)} · ${esc(row.kind)}${row.adjustment?' · '+esc(row.adjustment):''}</small>
        ${row.evidence?`<small>${esc(row.evidence)}</small>`:''}
        ${reason?`<small class="trial-flag">${esc(reason)}</small>`:''}</span>
        <strong class="num">${formatFenCny(row.amount)}</strong></button>
      <button data-trial-toggle="${i}" aria-label="${label}第 ${i+1} 条" ${lock}>${label}</button></div>`;
  }).join('');
  const nav=items.length<=pageSize?'':`<div class="finance-pagination">
    <button data-trial-page="${first/pageSize-1}" ${first===0?'disabled':lock}>上一页</button>
    <small>${first+1}–${Math.min(items.length,first+pageSize)} / ${items.length}</small>
    <button data-trial-page="${first/pageSize+1}" ${first+pageSize>=items.length?'disabled':lock}>下一页</button></div>`;
  const reset=state.removed.size?`<button data-trial-reset ${lock}>恢复全部${review.results.length>1?'组':''}</button>`:'';
  return `<div data-trial-caption><strong>原清单 · 按原额</strong>${reset}</div>
    <small>本次命中的原支出、关联退款和报销到账一起排除或恢复。点明细可查原账。重新查账时按原账计算。</small>
    ${segment}${list||'<small class="trial-empty">此处暂无记录</small>'}${nav}`;
}

export function trialHeadline(review:QueryReview,group:number){
  return `<p data-trial-summary role="status">${esc(summaryText(review,group))}</p>`;
}

// 不将试算结果写回原始聊天正文。卡片的本机状态仅存到对应结果，刷新后重新查询。
export function bindTrial(section:HTMLElement,message:LifeChatMessage,group:number,review:QueryReview,active:()=>boolean,
  onUpdate:(next:QueryReview,focus:string)=>void){
  const trial=trialFor(review);
  const panel=section.querySelector<HTMLElement>('[data-trial-list]');
  const live=()=>section.isConnected && active() && queryEvidence.get(message)===review;
  let waiting=false;
  section.addEventListener('click',async event=>{
    const button=(event.target as HTMLElement).closest('button');
    if(!button || waiting || button.disabled || !live()) return;
    const d=button.dataset;
    if(panel && (d.trialTab||d.trialPage!=null)){
      const view=viewFor(review,group);
      if(d.trialTab){view.tab=d.trialTab as Tab;view.page=0;}
      else view.page=Number(d.trialPage);
      panel.innerHTML=trialList(review,group,false);
      panel.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({preventScroll:!!d.trialTab});
      return;
    }
    if(!button.matches('[data-trial-start],[data-trial-origin],[data-trial-toggle],[data-trial-reset]')) return;
    const error=section.querySelector<HTMLElement>('[data-trial-error]')!;
    error.textContent='';
    waiting=true;
    button.disabled=true;
    try{
      if(d.trialOrigin!=null){
        const id=await originalEntry(review,group,Number(d.trialOrigin));
        if(live()){focusTrialEntry(review,id);openEntryDetail(id);}
        return;
      }
      const index=Number(d.trialToggle);
      const edit:TrialEdit=d.trialReset!=null?{op:'reset'}:d.trialToggle==null?{op:'inspect'}
        :{op:trial!.rows[group][index].excluded?'restore':'exclude',group,index};
      const next=await recheck(review,edit);
      if(!live()) return;
      if(trial && d.trialReset==null) listState.set(next,review.plans.map((_,i)=>({...viewFor(review,i)})));
      onUpdate(next,d.trialToggle!=null?`[data-trial-toggle="${index}"]`:'[data-trial-summary]');
    }catch(e){if(live()) error.textContent=e instanceof Error?e.message:'无法复核，请重新查询';}
    finally{button.disabled=false;waiting=false;}
  });
}
