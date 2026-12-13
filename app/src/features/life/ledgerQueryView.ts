import { esc } from '../../core/esc';
import { formatFenCny } from '../../core/money';
import type { LedgerPlan } from '../../core/ledgerPlan';
import type { QueryResult } from '../../core/repo/ledgerExecutor';
import { approveQuery, checkEvidence, localSummary, type QueryReview, type QueryGrant } from '../../core/repo/ledgerPlanner';
import type { LifeChatMessage } from '../../core/types';
import { openEntryDetail } from '../detail/entrySwipe';
import { closeSheet, openSheet } from '../shell/sheet';
import { queryEvidence } from './lifeChatSession';

const fields={any:'关键词',category:'分类',merchant:'商家',account:'账户',tag:'标签',note:'备注',
  fromAccount:'转出账户',toAccount:'转入账户',loanKind:'借贷类型',reimburseStatus:'报销状态'};
const kinds={expense:'支出',income:'收入',loan:'借贷',transfer:'转账',refund:'退款',reimbursement:'报销到账'};
const groups={none:'',month:'月份',year:'年份',day:'日期',weekday:'星期',type:'类型',category:'分类',account:'账户',merchant:'商家'};
const orders={newest:'从新到旧',oldest:'从早到晚',largest:'从高到低',smallest:'从低到高'};
function scope(q:LedgerPlan){
  const dates=q.from==='all'?'全部记录至 '+q.to:q.from+' 至 '+q.to;
  const conditions=q.where.map(f=>(f.op==='excludes'?'排除':'')+fields[f.field]+(f.op==='equals'?'等于':'含')+'「'+f.values.join('、')+'」');
  if(q.weekdays) conditions.push(q.weekdays.map(d=>'周'+'日一二三四五六日'[d]).join('、'));
  if(q.startHour!=null||q.endHour!=null) conditions.push((q.startHour??0)+' 点至 '+(q.endHour??24)+' 点前');
  if(q.minFen!=null) conditions.push('至少 '+formatFenCny(q.minFen));
  if(q.maxFen!=null) conditions.push('至多 '+formatFenCny(q.maxFen));
  if(q.groupBy!=='none') conditions.push('按'+groups[q.groupBy]+'分组');
  if(q.offset||q.limit||q.order!=='newest') conditions.push(orders[q.order]+(q.offset?'排除前 '+q.offset+' 笔':'')+(q.limit?'取前 '+q.limit+' 笔':''));
  return [dates,q.types.map(t=>kinds[t]).join('、'),...conditions].join(' · ');
}

function breakdown(q:LedgerPlan,result:QueryResult){
  const {groups:rows,groupCount}=result.summary;
  if(!rows?.length) return '';
  return `<details class="life-ledger-months"><summary>按${groups[q.groupBy]}查看 · ${rows.length} 组</summary>${rows.map(g=>{
    const label=result.labels[g.key];
    const parts=[g.count+' 笔'];
    if(q.types.includes('expense')) parts.push('净支出 '+formatFenCny(g.expenseFen));
    if(q.types.includes('income')) parts.push('收入 '+formatFenCny(g.incomeFen));
    if(q.types.includes('transfer')) parts.push('转账 '+formatFenCny(g.transferFen));
    if(g.loanFen!=null) parts.push('借贷 '+formatFenCny(g.loanFen));
    if(g.refundCount) parts.push('退款 '+formatFenCny(g.refundFen));
    if(g.reimbursementFen!=null) parts.push('报销 '+formatFenCny(g.reimbursementFen));
    return `<p>${esc(label===g.key?label:g.key+' · '+label)}<small>${esc(parts.join(' · '))}</small></p>`;
  }).join('')}${groupCount!>rows.length?`<small>共 ${groupCount} 组，仅展示 ${rows.length} 组，合计包含所有组。</small>`:''}</details>`;
}

export async function confirmQuery(review:QueryReview,signal:AbortSignal):Promise<QueryGrant|false>{
  if(signal.aborted) return false;
  if(!review.results.some(r=>r.totalRows)) return approveQuery(review,false);
  if(!document.getElementById('sheet')) return false;
  const send=await new Promise<boolean|null>(resolve=>{
    let settled=false;
    const finish=(choice:boolean|null,close=true)=>{
      if(settled) return;
      settled=true;
      signal.removeEventListener('abort',abort);
      if(close) closeSheet();
      resolve(choice);
    };
    const abort=()=>finish(null);
    signal.addEventListener('abort',abort,{once:true});
    openSheet({ariaLabel:'本机查账结果',onClose:()=>finish(null,false),render(el){
      el.innerHTML=`<div class="sheet-head"><h3>本机查账结果</h3><button class="icon-btn" data-query-close aria-label="关闭查账结果">×</button></div>
        <div class="sheet-scroll life-ledger-review">
          <div class="life-ledger-preview" data-query-preview><div class="life-ledger-year-preview">
          ${review.results.map((r,i)=>`<section class="ledger-query-summary">
            <small>${review.results.length>1?'第 '+(i+1)+' 组 · ':''}${esc(scope(review.plans[i]))}</small>
            <p>${esc(localSummary(review.plans[i],r))}</p>${breakdown(review.plans[i],r)}</section>`).join('')}
          <details><summary>核对将发送的问题、条件和汇总</summary><p>${esc(JSON.stringify(JSON.parse(review.projection),null,2))}</p></details>
          </div></div>
          <p class="sub">模型已根据你的提问生成查询条件。选「只看结果」可直接核对原账单。选「同意并分析」才会发送上方汇总，不附原始账单、日记或记忆。</p>
          <p class="life-ledger-destination">模型 · ${esc(review.destination.model)}<br>${esc(review.destination.baseUrl)}</p>
        </div>
        <div class="life-ledger-actions"><button class="btn ghost" data-query-local>只看结果</button><button class="btn primary" data-query-approve>同意并分析</button></div>`;
      el.querySelector<HTMLButtonElement>('[data-query-close]')!.onclick=abort;
      el.querySelector<HTMLButtonElement>('[data-query-local]')!.onclick=()=>finish(false);
      el.querySelector<HTMLButtonElement>('[data-query-approve]')!.onclick=()=>finish(true);
    }});
  });
  return send===null||signal.aborted?false:approveQuery(review,send);
}

function evidence(r:QueryResult,start:number,disabled:boolean){
  const items=r.rows.slice(start,start+5);
  const end=start+items.length;
  return items.map((h,i)=>`<button class="life-ledger-evidence-row" data-query-hit="${start+i}" ${disabled?'disabled':''}>
    <span><b>${esc(h.label)}</b><small>${esc(h.date)} · ${esc(h.kind)}</small></span><b>${formatFenCny(h.amount)}</b></button>`).join('')
    +(end<r.rows.length?`<button class="btn ghost" data-more-query="${end}" ${disabled?'disabled':''}>查看更多</button>`
    :end<r.totalRows?`<small>仅展示前 ${end} 条原账单，汇总包含全部匹配结果。</small>`:'');
}
export function queryResultsHtml(message:LifeChatMessage,index:number,disabled:boolean){
  const review=queryEvidence.get(message);
  if(!review) return '';
  return review.results.map((r,i)=>{
    const q=review.plans[i];
    return `<section class="life-ledger-result" data-query-results="${index}" data-query-group="${i}">
      <div class="life-ledger-result-head"><strong>${review.results.length>1?'第 '+(i+1)+' 组':'本机查询'} · ${r.totalRows} 条记录</strong><small>明细仅本机可见</small></div>
      <div class="life-ledger-result-scope">${esc(scope(q))}</div>
      ${r.totalRows && !message.content.includes(localSummary(q,r))?`<p>${esc(localSummary(q,r))}</p>`:''}
      ${breakdown(q,r)}${evidence(r,0,disabled)}</section>`;
  }).join('');
}

export function bindQueryResults(container:HTMLElement,messages:LifeChatMessage[],active:()=>boolean,status:(text:string)=>void){
  for(const section of container.querySelectorAll<HTMLElement>('[data-query-results]')){
    const review=queryEvidence.get(messages[Number(section.dataset.queryResults)]);
    const group=Number(section.dataset.queryGroup);
    if(!review?.results[group]) continue;
    section.onclick=async event=>{
      const button=(event.target as HTMLElement).closest('button');
      if(!active()||!button||button.disabled) return;
      if(button.dataset.moreQuery){
        button.outerHTML=evidence(review.results[group],Number(button.dataset.moreQuery),false);
        return;
      }
      button.disabled=true;
      try{
        const id=await checkEvidence(review,group,Number(button.dataset.queryHit));
        if(active() && button.isConnected) openEntryDetail(id);
      }catch(e){if(active()) status(e instanceof Error?e.message:'账本暂时无法读取');}
      finally{button.disabled=false;}
    };
  }
}
