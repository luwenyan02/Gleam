import { esc } from '../../core/esc';
import type { FinanceInsights, FinanceRow } from '../../core/financeInsights';
import { formatFen, formatFenCny } from '../../core/money';
import { focusTrialEntry } from '../../core/repo/ledgerRecheck';
import { checkEvidence, type QueryReview } from '../../core/repo/ledgerPlanner';
import { openEntryDetail } from '../detail/entrySwipe';
import { closeSheet, openSheet } from '../shell/sheet';
import './financeInsights.css';

type Mode='trend'|'breakdown';
const periods={day:'每日',month:'月度',year:'年度'};
const pageSize={trend:12,breakdown:4};
const amount=(data:FinanceInsights,n:number)=>data.unit==='fen'?formatFenCny(n):n.toLocaleString('zh-CN')+' 笔';
const change=(data:FinanceInsights,n:number)=>n===0?'持平':(n>0?'增加 ':'减少 ')+amount(data,Math.abs(n));
const latestStart=(data:FinanceInsights)=>Math.max(0,data.trend.length-pageSize.trend);

// 趋势从最近一期向前分页。全图共用一个零点和比例，切页时可直接比较长短。
export function financeChartHtml(data:FinanceInsights,mode:Mode,start:number,disabled:boolean){
  const groups=data[mode],size=pageSize[mode],trend=mode==='trend';
  const end=Math.min(groups.length,trend && start===0?groups.length%size||size:start+size);
  const low=groups.reduce((v,g)=>Math.min(v,g.value),0);
  const high=groups.reduce((v,g)=>Math.max(v,g.value),0);
  const range=high-low||1;
  const zero=(trend?high:-low)/range*100;
  const shortDay=trend && data.period==='day' && groups[0]?.label.slice(0,4)===groups.at(-1)?.label.slice(0,4);
  const bars=groups.slice(start,end).map((g,i)=>{
    const width=Math.abs(g.value)/range*100;
    const negative=g.value<0;
    const offset=(trend?!negative:negative)?Math.max(0,zero-width):zero;
    const value=trend && data.unit==='fen'?formatFen(g.value):amount(data,g.value);
    const label=esc(g.label);
    const axis=shortDay?label.slice(5).replace('-','/'):label.replace(/（(.+)）$/,'<small>$1</small>');
    const plot=`<span class="finance-track" aria-hidden="true"><i style="--size:${width}%;--offset:${offset}%"></i></span>`;
    return `<button data-finance-bar="${mode}" data-finance-index="${start+i}" ${disabled?'disabled':''}
      aria-label="${label}，${esc(data.metric)} ${amount(data,g.value)}，核对 ${g.rows.length} 条账单"${negative?' class="negative"':''}>
      ${trend?`<b class="num">${value}</b>${plot}<span>${axis}</span>`
        :`<span class="finance-pair"><span>${label}</span><b class="num">${value}</b></span>${plot}`}</button>`;
  }).join('');
  const nav=groups.length<=size?'':`<div class="finance-pagination">
    <button data-finance-page="${Math.max(0,start-size)}" ${!start||disabled?'disabled':''}>上一页</button>
    <small>${start+1}–${end} / ${groups.length}</small>
    <button data-finance-page="${end}" ${end>=groups.length||disabled?'disabled':''}>下一页</button></div>`;
  return `<div class="finance-${mode}" style="--zero:${zero}%">${bars}</div>${nav}`;
}

function changesHtml(data:FinanceInsights,start:number,disabled:boolean){
  const changes=data.comparison!.contributions;
  const lock=disabled?'disabled':'';
  const next=start+(start?12:3);
  return changes.slice(start,next).map((g,i)=>`<button class="finance-pair" data-finance-contribution data-finance-index="${start+i}" ${lock}>
    <span>${esc(g.label)}</span><b class="num">${g.value>0?'+':''}${amount(data,g.value)}</b></button>`).join('')
    +(changes.length>next?`<button data-more-changes="${next}" ${lock}>更多${esc(data.dimension)}变化（${next}/${changes.length}）</button>`:'');
}

export function financeInsightsHtml(data:FinanceInsights|undefined,disabled:boolean){
  if(!data) return '';
  const {comparison:c,anomalies,metric,dimension}=data;
  const hasChart=data.trend.length>0 && data.breakdown.length>0;
  if(!hasChart && !c && !anomalies.length) return '';
  const lock=disabled?'disabled':'';
  const mode:Mode=data.trend.length<2 && data.breakdown.length>1?'breakdown':'trend';
  const toggle=(key:Mode,label:string)=>`<button data-finance-mode="${key}" aria-pressed="${mode===key}"
    class="${mode===key?'active':''}" ${lock}>${esc(label)}</button>`;
  const chart=hasChart?`<details class="finance-chart" open>
    <summary>${esc(metric)}${data.unit==='fen'?'（元）':''}<span>点图表核对账单</span></summary>
    <div class="seg" role="group" aria-label="图表类型">${toggle('trend',periods[data.period]+'趋势')}${toggle('breakdown',dimension+'对比')}</div>
    <div data-finance-plot aria-live="polite">${financeChartHtml(data,mode,mode==='trend'?latestStart(data):0,disabled)}</div>
    <small data-finance-scroll hidden>左右滑动查看更多</small>
  </details>`:'';
  const complete=c && /^\d{4}-\d{2}$/.test(c.current.label) && /^\d{4}-\d{2}$/.test(c.previous.label);
  const comparison=c?`<div data-finance-change>
    <strong>${esc(metric)}${change(data,c.delta)}</strong>${complete?'<small>按完整月对比</small>':''}
    <div class="finance-periods">${(['previous','current'] as const).map(key=>
      `<button data-finance-period="${key}" ${lock}><small>${esc(c[key].label)}</small><b class="num">${amount(data,c[key].value)}</b></button>`
    ).join('')}</div>
    ${changesHtml(data,0,disabled)}
  </div>`:'';
  const unusual=anomalies.map((g,i)=>`<button data-finance-anomaly data-finance-index="${i}" ${lock}>
    <span class="finance-pair"><strong>${esc(g.label)}</strong><b class="num">${amount(data,g.value)}</b></span>
    <small>${esc(g.reason)}</small></button>`).join('');
  return `<div data-finance>${chart}${comparison}${unusual}</div>`;
}

interface Selection { title:string; sections:{query:number;label:string;rows:number[]}[] }

// 点击只引用当前查询快照的行号，跨组对比还要保留前一期所属的查询。
export function financeSelection(data:FinanceInsights,query:number,kind:string,index:number):Selection|undefined{
  const c=data.comparison;
  if(kind==='contribution' && c){
    const item=c.contributions[index];
    if(!item) return;
    return {title:item.label+' · '+change(data,item.value),sections:[
      {query,label:c.current.label,rows:item.rows},
      {query:c.previousQuery,label:c.previous.label,rows:item.previousRows},
    ]};
  }
  const item=kind==='current'||kind==='previous'?c?.[kind]
    :kind==='trend'||kind==='breakdown'?data[kind][index]
    :kind==='anomaly'?data.anomalies[index]:undefined;
  if(item) return {title:item.label,sections:[{
    query:kind==='previous'?c!.previousQuery:query,label:data.metric+' '+amount(data,item.value),rows:item.rows,
  }]};
}

export function financeRowHtml(data:FinanceInsights,row:FinanceRow,index:number){
  const value=data.unit==='fen'?row.value:row.amount;
  const original=value!==row.amount?`<small>原额 ${formatFenCny(row.amount)}</small>`
    :data.unit==='count' && !row.value?'<small>退款不重复计笔</small>':'';
  return `<button class="life-ledger-evidence-row" data-finance-row="${index}">
    <span><b>${esc(row.label)}</b><small>${esc(row.date)} · ${esc(row.kind)}</small>${original}</span>
    <b>${formatFenCny(value)}</b></button>`;
}

function openFinanceRows(review:QueryReview,selection:Selection,opener:HTMLElement,active:()=>boolean){
  let closed=false;
  let detail:HTMLElement;
  openSheet({ariaLabel:'核对原账单',opener,onClose:()=>{
    closed=true;
    // 抽屉是复用容器，退出动画后释放明细节点与事件引用，避免保留上一会话的账单。
    setTimeout(()=>detail.remove(),320);
  },render(sheet){
    sheet.innerHTML=`<div class="sheet-head"><h3>核对原账单</h3><button class="icon-btn" data-finance-close aria-label="关闭账单明细">×</button></div>
      <div class="sheet-scroll" data-finance-detail><strong>${esc(selection.title)}</strong>
      <p class="sub" role="status">正在本机核对…</p></div>`;
    sheet.querySelector('[data-finance-close]')!.addEventListener('click',closeSheet);
    detail=sheet.querySelector<HTMLElement>('[data-finance-detail]')!;
    const status=detail.querySelector<HTMLElement>('[role=status]')!;
    const error=(e:unknown)=>{
      if(closed) return;
      detail.querySelectorAll('section').forEach(group=>group.remove());
      status.textContent=e instanceof Error?e.message:'账本已变化，请重新查询';
    };
    const show=async()=>{
      const first=selection.sections.find(section=>section.rows.length);
      if(first) await checkEvidence(review,first.query,first.rows[0]);
      if(closed || !active()) return;
      status.textContent='仅在本机核对，点按查看原账单。';
      for(const {query,label,rows} of selection.sections){
        const result=review.results[query].insights!;
        const group=document.createElement('section');
        const subtotal=selection.sections.length>1?' · '+amount(result,rows.reduce((s,i)=>s+result.rows[i].value,0)):'';
        group.innerHTML=`<div class="finance-pair"><b>${esc(label)}${subtotal}</b><small>${rows.length} 条</small></div>
          <div data-finance-list></div><button class="btn ghost" data-finance-more>查看更多</button>`;
        const list=group.querySelector<HTMLElement>('[data-finance-list]')!;
        const more=group.querySelector<HTMLButtonElement>('[data-finance-more]')!;
        let shown=0;
        const load=()=>{
          const items=rows.slice(shown,shown+30);
          list.insertAdjacentHTML('beforeend',items.map(index=>financeRowHtml(result,result.rows[index],index)).join(''));
          shown+=items.length;
          more.hidden=shown===rows.length;
        };
        more.onclick=load;
        load();
        list.onclick=async event=>{
          const button=(event.target as HTMLElement).closest('button');
          if(!button || closed || !active() || button.disabled) return;
          button.disabled=true;
          try{
            const id=await checkEvidence(review,query,Number(button.dataset.financeRow));
            if(closed || !active()) return;
            closeSheet();
            opener.focus({preventScroll:true});
            focusTrialEntry(review,id);
            openEntryDetail(id);
          }catch(e){error(e);}
          finally{button.disabled=false;}
        };
        detail.append(group);
      }
    };
    void show().catch(error);
  }});
}

export function bindFinanceInsights(section:HTMLElement,review:QueryReview,query:number,active:()=>boolean){
  const root=section.querySelector<HTMLElement>('[data-finance]');
  const data=review.results[query].insights;
  if(!root || !data) return;
  const chart=root.querySelector<HTMLDetailsElement>('.finance-chart');
  const position=()=>{
    const trend=root.querySelector<HTMLElement>('.finance-trend');
    const hint=root.querySelector<HTMLElement>('[data-finance-scroll]')!;
    hint.hidden=!trend || trend.scrollWidth<=trend.clientWidth;
    if(trend) trend.scrollLeft=trend.scrollWidth;
  };
  if(chart){
    position();
    chart.ontoggle=()=>{if(chart.open) position();};
  }
  root.onclick=event=>{
    const button=(event.target as HTMLElement).closest('button');
    if(!active() || !button || button.disabled) return;
    const d=button.dataset;
    if(d.moreChanges){
      button.insertAdjacentHTML('afterend',changesHtml(data,Number(d.moreChanges),false));
      (button.nextElementSibling as HTMLElement)?.focus({preventScroll:true});
      button.remove();
      return;
    }
    if(d.financeMode || d.financePage!=null){
      const mode=d.financeMode || root.querySelector<HTMLElement>('[data-finance-mode][aria-pressed=true]')!.dataset.financeMode;
      if(mode!=='trend' && mode!=='breakdown') return;
      for(const choice of root.querySelectorAll<HTMLButtonElement>('[data-finance-mode]')){
        const selected=choice.dataset.financeMode===mode;
        choice.classList.toggle('active',selected);
        choice.setAttribute('aria-pressed',String(selected));
      }
      const start=d.financePage!=null?Number(d.financePage):mode==='trend'?latestStart(data):0;
      const plot=root.querySelector<HTMLElement>('[data-finance-plot]')!;
      plot.innerHTML=financeChartHtml(data,mode,start,false);
      position();
      if(d.financePage!=null) plot.querySelector<HTMLButtonElement>('[data-finance-bar]')?.focus();
      return;
    }
    const kind=d.financeBar || d.financePeriod || (d.financeContribution!=null?'contribution':'anomaly');
    const selection=financeSelection(data,query,kind,Number(d.financeIndex??0));
    if(selection) openFinanceRows(review,selection,button,active);
  };
}
