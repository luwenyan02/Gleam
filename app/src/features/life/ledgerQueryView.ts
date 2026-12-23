import { esc } from '../../core/esc';
import { formatDeliveryStatus, formatTurnDeliverySummary, type DeliveryRecord } from '../../core/deliveryState';
import { formatFenCny } from '../../core/money';
import { evidenceLimitMessage, evidencePreview, type Decision, type EvidencePreview, type QueryAudit } from '../../core/ledgerEvidence';
import type { AnalysisMode, LedgerPlan } from '../../core/ledgerPlan';
import type { QueryResult } from '../../core/repo/ledgerExecutor';
import { approveQuery, checkEvidence, hasQueryData, localSummary, type QueryReview, type QueryGrant } from '../../core/repo/ledgerPlanner';
import type { LifeChatMessage } from '../../core/types';
import { openEntryDetail } from '../detail/entrySwipe';
import { closeSheet, openSheet } from '../shell/sheet';
import { bindFinanceInsights, financeInsightsHtml } from './financeInsightsView';
import { focusTrialEntry, trialFor } from '../../core/repo/ledgerRecheck';
import { bindTrial, trialList, trialHeadline } from './ledgerRecheckView';
export { recheckLedgerTurn } from './ledgerRecheckView';
import { queryEvidence, taskEvidence } from './lifeChatSession';

const fields={any:'关键词',category:'分类',merchant:'商家',account:'账户',tag:'标签',note:'备注',
  fromAccount:'转出账户',toAccount:'转入账户',loanKind:'借贷类型',reimburseStatus:'报销状态'};
const kinds={expense:'支出',income:'收入',loan:'借贷',transfer:'转账',refund:'退款',reimbursement:'报销到账'};
const groups={none:'',month:'月份',year:'年份',day:'日期',weekday:'星期',type:'类型',category:'分类',account:'账户',merchant:'商家',note:'备注'};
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
  if(q.records) return [dates,...conditions].join(' · ');
  return [dates,q.types.map(t=>kinds[t]).join('、'),...conditions].join(' · ');
}

function breakdown(q:LedgerPlan,result:QueryResult){
  const {groups:rows,groupCount}=result.summary;
  if(!rows?.length) return '';
  return `<details class="life-ledger-months"><summary>按${groups[q.groupBy]}查看 · ${rows.length} 组</summary>${rows.map(g=>{
    const label=result.labels[g.key];
    const days=g.recordDays;
    const parts=days?['账单 '+g.count+' 笔']: [g.count+' 笔'];
    if(q.types.includes('expense')&&(!days||g.expenseFen||g.refundCount)) parts.push('净支出 '+formatFenCny(g.expenseFen));
    if(q.types.includes('income')&&(!days||g.incomeFen)) parts.push('收入 '+formatFenCny(g.incomeFen));
    if(q.types.includes('transfer')&&(!days||g.transferFen)) parts.push('转账 '+formatFenCny(g.transferFen));
    if(g.loanFen!=null) parts.push('借贷 '+formatFenCny(g.loanFen));
    if(g.refundCount) parts.push('退款 '+formatFenCny(g.refundFen));
    if(g.reimbursementFen!=null) parts.push('报销 '+formatFenCny(g.reimbursementFen));
    const sources=days?`<small>记账 ${days.ledger} 天 · 打卡 ${days.habit} 天 · 日记提及 ${days.diary} 天</small>`:'';
    return `<p>${esc(label===g.key?label:g.key+' · '+label)}<small>${esc(parts.join(' · '))}</small>${sources}</p>`;
  }).join('')}${groupCount!>rows.length?`<small>共 ${groupCount} 组，仅展示 ${rows.length} 组，合计包含所有组。</small>`:''}</details>`;
}

function readablePreview(review:QueryReview,batches:EvidencePreview['batches']){
  const rowText=(query:number,index:number,count?:number)=>{
    const row=review.results[query].rows[index],c=row.clue;
    const parts=[review.results.length>1?'第 '+(query+1)+' 组':undefined,
      count?count+' 条':row.date+' · '+formatFenCny(row.amount),row.kind,c.category,c.merchant,c.snippet,c.tag,
      c.term?'命中「'+c.term+'」':undefined];
    return `<small>${esc(parts.filter(Boolean).join(' · '))}</small>`;
  };
  const rows=batches.length?batches.flat().map(({members})=>rowText(members[0].query,members[0].row,members.length))
    :review.results.flatMap((result,q)=>result.rows.map((_,i)=>rowText(q,i)));
  const questions=[...review.request.context,review.request.question];
  return `<div data-query-clues>${questions.map(q=>`<div>${esc(q)}</div>`).join('')}${rows.join('')}</div>`;
}

export async function confirmQuery(review:QueryReview,signal:AbortSignal):Promise<QueryGrant|false>{
  if(signal.aborted) return false;
  if(!review.results.some(hasQueryData)) return approveQuery(review,false);
  const records=review.plans.some(q=>q.records);
  const title=review.reused?'核对上次查询':records?'拾光记录':'本机查账结果';
  const bills=review.results.some(r=>r.totalRows);
  if(!document.getElementById('sheet')) return false;
  let mode=review.suggested;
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
    openSheet({ariaLabel:title,onClose:()=>finish(null,false),render(el){
      el.innerHTML=`<div class="sheet-head"><h3>${title}</h3><button class="icon-btn" data-query-close aria-label="关闭查账结果">×</button></div>
        <div class="sheet-scroll life-ledger-review">
          <div class="life-ledger-period" role="group" aria-label="分析方式" ${bills?'':'hidden'}>
            <button class="chip" data-query-mode="summary">仅汇总</button>
            <button class="chip" data-query-mode="audit">复核匹配</button>
            <button class="chip" data-query-mode="detail">逐笔分析</button>
          </div>
          <div class="life-ledger-preview" data-query-preview><div class="life-ledger-year-preview">
          ${review.results.map((r,i)=>`<section class="ledger-query-summary">
            <small>${review.results.length>1?'第 '+(i+1)+' 组 · ':''}${esc(scope(review.plans[i]))}</small>
            <p>${esc(localSummary(review.plans[i],r))}</p>${breakdown(review.plans[i],r)}</section>`).join('')}
          <details data-query-payload><summary></summary><div data-query-content></div></details>
          </div></div>
          <p class="sub" data-query-info aria-live="polite"></p>
          <p class="life-ledger-destination">模型 · ${esc(review.destination.model)}<br>${esc(review.destination.baseUrl)}</p>
        </div>
        <div class="life-ledger-actions"><button class="btn ghost" data-query-local>只看结果</button><button class="btn primary" data-query-approve></button></div>`;
      const buttons=el.querySelectorAll<HTMLButtonElement>('[data-query-mode]');
      const approve=el.querySelector<HTMLButtonElement>('[data-query-approve]')!;
      const payload=el.querySelector<HTMLDetailsElement>('[data-query-payload]')!;
      const info=el.querySelector<HTMLElement>('[data-query-info]')!;
      const refresh=()=>{
        for(const button of buttons){
          const active=button.dataset.queryMode===mode;
          button.classList.toggle('active',active);
          button.setAttribute('aria-pressed',String(active));
        }
        const warning=evidenceLimitMessage(review,mode);
        approve.disabled=!!warning;
        approve.textContent=mode==='summary'?'同意并分析':mode==='audit'?'同意发线索':'同意发明细';
        payload.hidden=!!warning;
        payload.open=false;
        const content=payload.querySelector<HTMLElement>('[data-query-content]')!;
        content.replaceChildren();
        if(warning){info.textContent=warning;return;}
        const {bodies,batches,size}=evidencePreview(review,mode);
        const clues=batches.reduce((n,b)=>n+b.length,0);
        payload.querySelector('summary')!.textContent=mode==='summary'?'核对将发送的问题、条件和汇总'
          :mode==='audit'?'查看待发内容 · '+clues+' 组线索':'查看待发内容 · '+size+' 条明细';
        const raw=esc(bodies.map(b=>JSON.stringify(JSON.parse(b),null,2)).join('\n\n'));
        content.innerHTML=mode==='summary'?`<p>${raw}</p>`:readablePreview(review,batches)
          +`<details><summary>查看完整请求数据</summary><p>${raw}</p></details>`;
        info.textContent=mode==='summary'?(records?'同意后发送问题、条件、账单汇总及打卡和日记提及天数。习惯名和日记原文留在本机。':'同意后仅发送问题、筛选条件和汇总。选「只看结果」可在本机查看原账单。')
          :mode==='audit'?'复核 '+size+' 条记录，分 '+bodies.length+' 次发送相关提问、类型、分类、商家、命中词及命中的备注或标签片段。不附逐笔日期和金额，复核只做试算。'
          :'同意后会发送相关提问、条件、汇总和 '+size+' 条账单明细，包括日期、金额、类型、分类、商家和命中片段。请核对可能涉及隐私的内容。';
        if(records && mode==='detail') info.textContent+='汇总含打卡和日记提及天数。';
      };
      for(const button of buttons) button.onclick=()=>{mode=button.dataset.queryMode as AnalysisMode;refresh();};
      refresh();
      el.querySelector<HTMLButtonElement>('[data-query-close]')!.onclick=abort;
      el.querySelector<HTMLButtonElement>('[data-query-local]')!.onclick=()=>finish(false);
      approve.onclick=()=>finish(true);
    }});
  });
  return send===null||signal.aborted?false:approveQuery(review,send,mode);
}

type Verdict=Decision['verdict'];
function evidence(r:QueryResult,start:number,disabled:boolean,audit?:QueryAudit,verdict?:Verdict){
  const all=r.rows.map((h,i)=>({h,i})).filter(({i})=>!verdict||audit?.rows[i].verdict===verdict);
  const items=all.slice(start,start+5);
  const end=start+items.length;
  return items.map(({h,i})=>{
    const reason=audit?.rows[i].reason;
    const term=h.clue.term;
    const label=audit?(h.clue.snippet||h.clue.merchant||h.clue.tag||h.label):h.label;
    return `<button class="life-ledger-evidence-row" data-query-hit="${i}" ${disabled?'disabled':''}>
      <span><b>${esc(label)}</b><small>${esc(h.date)} · ${esc(h.kind)}${term && audit?' · 命中「'+esc(term)+'」':''}</small>
      ${reason?`<small class="ledger-audit-reason">${esc(reason)}</small>`:''}</span><b>${formatFenCny(h.amount)}</b></button>`;
  }).join('')
    +(end<all.length?`<button class="btn ghost" data-more-query="${end}" ${disabled?'disabled':''}>查看更多</button>`
    :!audit && end<r.totalRows?`<small>仅展示前 ${end} 条原账单，汇总包含全部匹配结果。</small>`:'');
}

function auditGroups(r:QueryResult,audit:QueryAudit,disabled:boolean){
  const titles={exclude:'疑似无关',unsure:'待核实',keep:'可能相关'};
  return (['exclude','unsure','keep'] as const).map(v=>{
    const count=audit.rows.filter(d=>d.verdict===v).length;
    if(!count) return '';
    return `<details class="life-ledger-months" data-decision="${v}" ${v==='keep'?'':'open'}>
      <summary>${titles[v]} · ${count} 条</summary>${evidence(r,0,disabled,audit,v)}</details>`;
  }).join('');
}

function queryDetails(q:LedgerPlan,r:QueryResult,disabled:boolean){
  const rows=evidence(r,0,disabled);
  const bills=r.insights && r.totalRows>2
    ?`<details class="life-ledger-months"><summary>核对原账单 · ${r.totalRows} 条</summary>${rows}</details>`
    :rows;
  return financeInsightsHtml(r.insights,disabled)+breakdown(q,r)+bills;
}

function resolveReviewDelivery(review:QueryReview,index:number):Omit<DeliveryRecord,'label'>|undefined{
  if(review.delivery?.groupIndex===index)return review.delivery;
  const original=trialFor(review)?.original??review;
  const delivery=review.priorTrialDeliveries?.[index]??original.delivery;
  if(delivery)return delivery;
  if(original.sentMode){
    return {level:original.sentMode,phase:'delivered'};
  }
  return undefined;
}

export function queryResultsHtml(message:LifeChatMessage,index:number,disabled:boolean,latest:boolean){
  const review=queryEvidence.get(message);
  if(!review) return '';
  const task=taskEvidence.get(message);
  const liteTrials=task?.liteTrials;
  const turnDeliverySummary=task?.deliveryRecords && task.deliveryRecords.length>1
    ? formatTurnDeliverySummary(task.deliveryRecords)
    : '';
  return review.results.map((r,i)=>{
    const deliveryText=formatDeliveryStatus(resolveReviewDelivery(review,i),i);
    const q=review.plans[i],audit=review.audit?.[i];
    const trial=trialFor(review);
    const liteTrial=liteTrials?.find(t=>t.group===i+1&&t.review.plans===review.plans);
    const action=!trial && latest && i===review.results.length-1 && review.results.some(x=>x.totalRows>0) && !audit;
    const title=liteTrial?(liteTrial.changed?'本机试算 · 试算已调整':'本机试算 · 仅查看 · 未调整')+(review.results.length>1?' · 第 '+(i+1)+' 组':''):trial?'本机试算'+(review.results.length>1?' · 第 '+(i+1)+' 组':''):review.results.length>1?'第 '+(i+1)+' 组':audit?'账单复核结果':q.records?'拾光记录':'本机查询';
    const heading=trial || q.records&&!audit?title:title+' · '+r.totalRows+' 条记录';
    const cardAttr=liteTrial?`data-lite-trial-card="${liteTrial.changed?'adjusted':'inspected'}"`:'';
    const badge=liteTrial?`<span class="lite-trial-badge">${liteTrial.changed?'试算已调整':'仅查看 · 未调整'}</span>`:'';
    const liteTotals=liteTrial?`<small>当前试算净支出 ${formatFenCny(liteTrial.totalFen)}（原合计 ${formatFenCny(liteTrial.originalTotalFen)}）</small>`:'';
    const trialNote=audit||trial?'<small data-trial-note>仅作试算，原账单未改动</small>':'';
    const multiNote=i===review.results.length-1&&turnDeliverySummary
      ? `<small data-turn-delivery>${esc(turnDeliverySummary)}</small>`
      : '';
    return `<section class="life-ledger-result" data-query-results="${index}" data-query-group="${i}" ${audit?'data-query-audit':''} ${cardAttr}>
      <div class="life-ledger-result-head"><strong>${heading}</strong>
      ${badge}
      ${action?`<button class="chip" data-audit-previous ${disabled?'disabled':''}>复核匹配</button>`:''}</div>
      <small data-delivery-status>${esc(deliveryText)}</small>
      ${trialNote}
      ${multiNote}
      ${liteTotals}
      ${trial?`<div class="life-ledger-result-scope">${esc(scope(q))}</div>${trialHeadline(review,i)}
        ${financeInsightsHtml(r.insights,disabled)}${breakdown(q,r)}
        <div data-trial-list>${trialList(review,i,disabled)}</div>`:audit?auditGroups(r,audit,disabled):`<div class="life-ledger-result-scope">${esc(scope(q))}</div>
      ${hasQueryData(r) && !message.content.includes(localSummary(q,r))?`<p>${esc(localSummary(q,r))}</p>`:''}
      ${queryDetails(q,r,disabled)}`}
      ${trial||!r.totalRows?'':`<button data-trial-start ${disabled?'disabled':''}>本机试算 · 排除或恢复账单</button>`}
      <span role="status" data-trial-error></span></section>`;
  }).join('');
}

function sectionScroll(node:HTMLElement){
  for(let e=node.parentElement;e;e=e.parentElement){
    if(/auto|scroll/.test(getComputedStyle(e).overflowY)&&e.scrollHeight>e.clientHeight) return e;
  }
}

export function bindQueryResults(container:HTMLElement,messages:LifeChatMessage[],active:()=>boolean,status:(text:string)=>void,onAudit:()=>void,
  sections=Array.from(container.querySelectorAll<HTMLElement>('[data-query-results]'))){
  for(const section of sections){
    const review=queryEvidence.get(messages[Number(section.dataset.queryResults)]);
    const group=Number(section.dataset.queryGroup);
    if(!review?.results[group]) continue;
    bindFinanceInsights(section,review,group,active);
    const index=Number(section.dataset.queryResults);
    const message=messages[index];
    bindTrial(section,message,group,review,active,(next,focus)=>{
      if(messages[index]!==message) return;
      queryEvidence.set(message,next);
      const siblings=Array.from(section.parentElement!.querySelectorAll<HTMLElement>(`[data-query-results="${index}"]`));
      const temp=document.createElement('div');
      temp.innerHTML=queryResultsHtml(message,index,false,index===messages.length-1);
      const cards=Array.from(temp.querySelectorAll<HTMLElement>('[data-query-results]'));
      const nextSection=temp.children[group] as HTMLElement;
      const target=nextSection.querySelector<HTMLElement>(focus)??nextSection.querySelector<HTMLElement>('[data-trial-list] [aria-pressed=true]');
      const offset=focus.startsWith('[data-trial-toggle')?section.querySelector(focus)?.getBoundingClientRect().top:undefined;
      siblings[0].before(...Array.from(temp.children));
      for(const row of siblings) row.remove();
      bindQueryResults(container,messages,active,status,onAudit,cards);
      if(target){
        target.tabIndex=target.tagName==='BUTTON'?0:-1;
        target.focus({preventScroll:true});
        const scroll=sectionScroll(nextSection);
        if(offset!=null && scroll) scroll.scrollTop+=target.getBoundingClientRect().top-offset;
        else target.scrollIntoView({block:'nearest'});
      }
    });
    section.onclick=async event=>{
      const button=(event.target as HTMLElement).closest('button');
      if(!active()||!button||button.disabled) return;
      if(button.hasAttribute('data-audit-previous')){
        if(Number(section.dataset.queryResults)===messages.length-1) onAudit();
        return;
      }
      if(button.dataset.moreQuery){
        const verdict=button.closest<HTMLElement>('[data-decision]')?.dataset.decision as Verdict|undefined;
        button.outerHTML=evidence(review.results[group],Number(button.dataset.moreQuery),false,review.audit?.[group],verdict);
        return;
      }
      if(button.dataset.queryHit==null) return;
      const row=Number(button.dataset.queryHit);
      button.disabled=true;
      try{
        const id=await checkEvidence(review,group,row);
        if(active() && button.isConnected){focusTrialEntry(review,id);openEntryDetail(id);}
      }catch(e){if(active()) status(e instanceof Error?e.message:'账本暂时无法读取');}
      finally{button.disabled=false;}
    };
  }
}
