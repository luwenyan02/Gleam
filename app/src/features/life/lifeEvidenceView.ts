import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { formatFenCny } from '../../core/money';
import { isLifeResultCurrent, isLifeRowCurrent, type LifeResult, type LifeRow } from '../../core/repo/lifeEvidence';
import { openEntryDetail } from '../detail/entrySwipe';
import { SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { closeSheet, openSheet } from '../shell/sheet';
import { openLifeNotePreview } from './lifeNotePreview';
import { openWish } from './wishes';
import './lifeEvidenceView.css';

interface Destination { baseUrl:string; model:string; question:string; localOnly?:boolean }
type Choice = 'local'|'analyze'|false;
const names = { diary:'日记', memory:'记忆', wish:'心愿', ledger:'账单' };
const pageSize = 5;

function range(result:LifeResult) {
  const {from,to,sources,terms,exclude} = result.plan;
  const period = from === 'all' ? '全部记录至 '+to : from+' 至 '+to;
  if (result.keepsake) return `<div class="life-ledger-result-scope">本次引用和直接关联账单${result.keepsake.related ? ' · 已联查相关心愿、日记'+(result.memoryOff?'':'与记忆') : ''}</div>`;
  if (result.plan.mode && (result.focus || !terms.length)) {
    const scope = sources.filter(s=>s!=='ledger').map(s=>s==='diary' && result.plan.noteKind==='photo'?'照片记录':names[s]).join('、');
    const linked = result.plan.mode==='linked'?'及其直接关联的账单':'';
    return `<div class="life-ledger-result-scope">${result.focus?'上轮选中的':''}${esc(scope)}${linked} · ${esc(period)}</div>`;
  }
  if (result.focus) return `<div class="life-ledger-result-scope">所选${names[result.focus.source]}的直接关联账单<br>${esc(period)}</div>`;
  const dates = result.anchors ? '上轮账单 · '+period : period;
  const words = [terms.join('、'), exclude?.length ? '排除「'+exclude.join('、')+'」' : ''].filter(Boolean);
  return `<div class="life-ledger-result-scope">${esc(dates)}<br>${esc([sources.map(s=>names[s]).join('、'),...words].join(' · '))}</div>`;
}

function reference(item:LifeResult['model']['items'][number] | LifeRow, focus=false) {
  const refs = item.related.slice(0,4).map(n=>'['+n+']').join('、')
    + (item.related.length>4 ? '等 '+item.related.length+' 条' : '');
  const link = focus ? '' : item.relation==='sameDay' ? '仅同日，待核实 '+refs
    : refs ? '已关联 '+refs : item.relation==='linked' ? '已关联' : '';
  const date = !item.date ? '体验日期不详' : item.source==='memory' ? item.date+' 更新'
    : item.source==='wish' && item.kind==='待完成心愿' ? item.date+' 记下' : item.date;
  const description = item.source==='ledger' ? '账单 · '+item.kind
    : item.source==='wish' && item.kind==='已完成体验' ? '心愿 · 已完成体验' : item.kind;
  return `<small><strong>[${item.ref}] ${esc(description)}</strong> · ${esc(date)}${item.connection?' · '+esc(item.connection):''}${link?' · '+esc(link):''}</small>`;
}

function reviewContent(result:LifeResult,target:Destination) {
  const {summary,items,omitted} = result.model;
  const contents = JSON.stringify({question:target.question,...result.model});
  return `<div class="life-ledger-preview"><div class="life-ledger-year-preview">
    ${range(result)}<p>${esc(summary)}</p>
    ${result.memoryOff?'<small>「自动使用」已关闭，本次未查个人记忆。</small>':''}
    ${items.length && !target.localOnly?`<details data-life-payload>
      <summary tabindex="0">核对待发内容 · ${items.length} 条线索</summary>
      <p>${esc(target.question)}</p>
      ${items.map(item=>`<div class="life-evidence-clue">${reference(item)}
        ${esc([item.category,item.excerpt,item.amountFen!=null?formatFenCny(item.amountFen):''].filter(Boolean).join(' · '))}</div>`).join('')}
      <details><summary tabindex="0">完整发送内容</summary><pre>${esc(contents)}</pre></details>
    </details>`:''}</div></div>
    ${target.localOnly ? '<p class="sub">此次仅在本机查看，不向模型发送内容。</p>' : items.length?`<p class="sub">同意后仅本次发送问题、汇总和线索，可能包含日期、金额和摘录。完整记录留在本机。${omitted?'另有 '+omitted+' 条线索仅在本机查看。':''}</p>
      <p class="life-ledger-destination">模型 · ${esc(target.model)}<br>${esc(target.baseUrl)}</p>`
    :'<p class="sub">没有可发送的线索。可调整日期或关键词后再查。</p>'}`;
}

async function ask<T>(title:string,signal:AbortSignal,body:string,
  bind:(el:HTMLElement,finish:(choice:T)=>void)=>void):Promise<T|false> {
  if (signal.aborted || !document.getElementById('sheet') || !document.getElementById('scrim')) return false;
  return new Promise(resolve=>{
    let settled = false;
    const finish = (choice:T|false, close=true) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort',cancel);
      if (close) closeSheet();
      resolve(signal.aborted ? false : choice);
    };
    const cancel = () => finish(false);
    signal.addEventListener('abort',cancel,{once:true});
    openSheet({ariaLabel:title, onClose:()=>finish(false,false), render(el) {
      el.innerHTML = `<div class="sheet-head"><h3>${esc(title)}</h3>
        <button class="icon-btn" data-life-close aria-label="关闭生活检索">${iconHtml('ic-close')}</button></div>${body}`;
      el.querySelector<HTMLButtonElement>('[data-life-close]')!.onclick = cancel;
      bind(el,finish);
    }});
  });
}

export function confirmLifeSearch(result:LifeResult,signal:AbortSignal,target:Destination):Promise<Choice> {
  const canSend = !target.localOnly && result.model.items.length > 0;
  return ask<Choice>('本机生活记录',signal,`
    <div class="sheet-scroll life-ledger-review" data-life-review>${reviewContent(result,target)}</div>
    <div class="life-ledger-actions"><button class="btn ghost" data-life-local>只看本机</button>
    ${canSend?'<button class="btn primary" data-life-approve>同意并分析</button>':''}</div>`,(el,finish)=>{
    el.querySelector<HTMLButtonElement>('[data-life-local]')!.onclick = () => finish('local');
    if (canSend) el.querySelector<HTMLButtonElement>('[data-life-approve]')!.onclick = () => finish('analyze');
  });
}

export async function chooseLifeFocus(result:LifeResult,signal:AbortSignal,includeMemory=false):Promise<LifeRow|false> {
  const choices = result.rows.filter(row=>row.source==='diary'||row.source==='wish'||(includeMemory && row.source==='memory'));
  if (!choices.length) return false;
  return ask<LifeRow>('想查哪条记录？',signal,`
    <p class="sub">上次找到了多条记录，选一条继续看。</p>
    <div class="sheet-scroll" data-life-focus-list>${page(choices,0,true)}</div>`,(el,finish)=>{
    const list = el.querySelector<HTMLElement>('[data-life-focus-list]')!;
    list.onclick = event => {
      const button = (event.target as HTMLElement).closest('button');
      if (!button) return;
      if (button.dataset.moreLife) return more(list,button,choices,true);
      const chosen = choices.find(row=>row.ref===Number(button.dataset.lifeFocus));
      if (chosen) finish(chosen);
    };
  });
}

// 本机卡片直接回答推荐人问题。只读本轮已校验的记录，不把姓名写进可发送的对话历史。
function localRecommendations(result:LifeResult) {
  if (!result.keepsake) return '';
  const who = result.rows.find(row => row.connection === '引用的回忆')?.recommender;
  if (!who) return '';
  const others = new Map(result.rows.filter(row => row.connection === '同一推荐人').map(row => [row.id, row.title]));
  const titles = [...others.values()].slice(0, 3).map(title => '「'+title+'」').join('、');
  const more = others.size > 3 ? '等 '+others.size+' 个心愿' : '';
  return `<div class="life-ledger-result-scope" data-life-recommender>${esc(who)} 推荐${titles ? ' · 还推荐了'+esc(titles)+more : ''}</div>`;
}

// 只有完成核对的会话结果才在本机补上名称。模型、聊天草稿和确认弹窗仍只用各自的投影。
function localSubjects(result:LifeResult) {
  const labels=new Map<string,string>();
  for(const row of result.rows){
    if(row.source!=='diary' && row.source!=='wish') continue;
    if(!row.title || row.title===row.kind) continue;
    const who=row.recommender?' · '+row.recommender+'推荐':'';
    labels.set(row.source+':'+row.id,'「'+row.title+'」'+who);
    if(labels.size===3) break;
  }
  return labels.size?`<div class="life-ledger-result-scope" data-life-subjects>${esc([...labels.values()].join('、'))}</div>`:'';
}

export function lifeResultsHtml(result:LifeResult,index:number,disabled:boolean,showSubjects=false) {
  if (!result.rows.length) return '';
  return `<section class="life-ledger-result" data-life-results="${index}">
    <button data-life-expand aria-expanded="false" ${disabled?'disabled':''}>
      <strong>查看本机来源 · ${result.rows.length} 条</strong>${iconHtml('ic-right',17)}</button>
    ${showSubjects && !result.keepsake ? localSubjects(result) : ''}${localRecommendations(result)}${range(result)}
    <div data-life-items hidden></div>
    <small data-life-state role="status"></small>
  </section>`;
}

function page(all:LifeRow[],start:number,focus=false) {
  const rows = all.slice(start,start+pageSize);
  const end = start + rows.length;
  return rows.map(row=>`<button class="life-ledger-evidence-row" ${focus?'data-life-focus':'data-life-hit'}="${row.ref}" data-life-source="${row.source}">
    <span>${reference(row,focus)}
      <b>${esc(row.source==='memory'?row.detail:row.title)}</b>
      ${row.detail && row.source!=='memory' && row.title!==row.detail?`<small>${esc(row.detail)}</small>`:''}
    </span>
    ${row.amountFen!=null?`<b>${formatFenCny(row.amountFen)}</b>`:iconHtml('ic-right',16)}
  </button>`).join('') + (end<all.length?`<button class="btn ghost" data-more-life="${end}">查看更多来源</button>`:'');
}

function more(list:HTMLElement,button:HTMLButtonElement,rows:LifeRow[],focus=false) {
  const start = Number(button.dataset.moreLife);
  button.outerHTML = page(rows,start,focus);
  list.querySelectorAll<HTMLButtonElement>('.life-ledger-evidence-row')[start]?.focus();
}

function openMemory(row:LifeRow,opener:HTMLElement) {
  openSheet({ariaLabel:'个人记忆原文',opener,render(el) {
    el.innerHTML = `<div class="sheet-head"><h3>个人记忆</h3><button class="icon-btn" data-life-memory-close aria-label="关闭记忆原文">${iconHtml('ic-close')}</button></div>
      <div class="sheet-scroll life-preview-content"><p class="life-preview-date">${esc(row.date)} 更新</p>
      <p class="life-preview-body" dir="auto">${esc(row.detail)}</p></div>`;
    el.querySelector<HTMLButtonElement>('[data-life-memory-close]')!.onclick = closeSheet;
  }});
}

export function bindLifeResults(root:HTMLElement,resolve:(index:number)=>LifeResult|undefined) {
  for (const section of root.querySelectorAll<HTMLElement>('[data-life-results]')) {
    const index = Number(section.dataset.lifeResults);
    const expand = section.querySelector<HTMLButtonElement>('[data-life-expand]')!;
    const list = section.querySelector<HTMLElement>('[data-life-items]')!;
    const status = section.querySelector<HTMLElement>('[data-life-state]')!;
    const hide = (message='') => {
      expand.setAttribute('aria-expanded','false');
      list.hidden = true;
      list.replaceChildren();
      status.textContent = message;
    };
    const stale = '来源或查询范围已变化，请重新查询。';
    const failure = '暂时无法读取本机记录，请重试。';
    let busy = false;
    section.onclick = async event => {
      const button = (event.target as HTMLElement).closest('button');
      const result = resolve(index);
      if (!button || button.disabled || busy || !result) return;
      if (button===expand && !list.hidden) return hide();
      const row = result.rows.find(r=>r.ref===Number(button.dataset.lifeHit));
      if (!row && button!==expand && !button.dataset.moreLife) return;
      const active = () => section.isConnected && resolve(index)===result;
      busy = true;
      try {
        const current = row ? await isLifeRowCurrent(result,row) : await isLifeResultCurrent(result);
        if (!active() || section.closest('[inert]')) return;
        if (!current) return hide(stale);
        status.textContent = '';
        if (button===expand) {
          list.innerHTML = page(result.rows,0);
          list.hidden = false;
          expand.setAttribute('aria-expanded','true');
          expand.scrollIntoView({block:'start'});
        } else if (button.dataset.moreLife) {
          more(list,button,result.rows);
        } else if (row) {
          if (row.source==='diary') return openLifeNotePreview(Number(row.id),button);
          if (row.source==='memory') return openMemory(row,button);
          if (row.source==='wish') openWish(String(row.id));
          else openEntryDetail(Number(row.id));
          // 心愿与原账可以直接编辑，返回时不再显示改动前的记录。
          const detail = document.querySelector(row.source==='wish'?'#sp-wish':'#sp-entry-view');
          detail?.addEventListener(SUBPAGE_CLOSE_EVENT,async()=>{
            try { if (!await isLifeResultCurrent(result) && active()) hide(stale); }
            catch { if (active()) hide(failure); }
          },{once:true});
        }
      } catch { if (active()) hide(failure); }
      finally { busy = false; }
    };
  }
}
