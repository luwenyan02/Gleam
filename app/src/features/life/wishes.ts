import type { Entry } from '../../core/types';
import { pickEntryWish } from './entryWishPicker';
import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { formatFenCny } from '../../core/money';
import { dayKey } from '../../core/repo/entryRepo';
import {
  changeEntryWish, deleteWish, observeWishForEntry, finishWish, observeWishes, undoFinish, updateWish, wishCategories, wishTotals,
  type Visit, type Wish, type WishBill,
} from '../../core/repo/wishRepo';
import { openEntryDetail } from '../detail/entrySwipe';
import { confirmDialog } from '../shell/dialog';
import { closeSubpage, openSubpage, registerSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { showToast } from '../shell/toast';
import { billLine, chooseBills, editVisit, editWish, wishError, wishIcons, type WishEditorState } from './wishSheets';
import './wishes.css';

const tabs = ['想做的','已完成','已收起'] as const;
type Tab = typeof tabs[number];
type Snapshot = { items: Wish[]; bills: Map<number,WishBill> };

export function openWishes() {
  registerSubpage('sp-wishes', { title:'心愿清单', render: renderList });
  openSubpage('sp-wishes');
}

function subscribe(body: HTMLElement, display: (s: Snapshot) => void) {
  const sub = observeWishes().subscribe({
    next: display,
    error: () => { body.textContent = '心愿清单暂时无法读取，请重新打开'; },
  });
  body.closest('.subpage')!.addEventListener(SUBPAGE_CLOSE_EVENT,() => sub.unsubscribe(),{once:true});
}

function cost(bills: Snapshot['bills'], v: Wish | Visit) {
  if ('free' in v && v.free) return '没有花钱';
  const {expense,income,transfers,loans} = wishTotals(v.bills,bills);
  const parts: string[] = [];
  if (expense !== null) {
    const prefix = income !== null || transfers || loans || expense < 0 ? '支出 ' : '';
    parts.push(prefix+formatFenCny(expense));
  }
  if (income !== null) parts.push('收入 '+formatFenCny(income));
  if (transfers) parts.push('转账 '+transfers+' 笔');
  if (loans) parts.push('借贷 '+loans+' 笔');
  return parts.join(' · ') || (v.bills.length ? '账单已失效' : '未关联账单');
}

function visitDate(v: Visit) { return v.date ? v.date+' 体验' : dayKey(v.markedAt)+' 勾选'; }
function badge(w: Wish) { return `<span class="ws-icon">${iconHtml(wishIcons[w.category],21)}</span>`; }

function renderList(body: HTMLElement) {
  const page = body.closest<HTMLElement>('.subpage')!;
  const head = page.querySelector<HTMLElement>('.sub-head')!;
  head.insertAdjacentHTML('beforeend',`<button class="icon-btn" data-wish-search aria-label="搜索心愿" aria-expanded="false">${iconHtml('ic-search',19)}</button>
    <button class="ws-action" data-wish-add>${iconHtml('ic-plus',17)}记心愿</button>`);
  body.innerHTML = `<div class="ws-controls">
    <input type="search" class="ws-input" data-wish-query hidden aria-label="搜索心愿" placeholder="搜心愿、推荐人、来源或感受">
    <div class="seg ws-tabs" role="group" aria-label="心愿状态">${tabs.map(t => `<button data-wish-tab="${t}">${t}</button>`).join('')}</div>
    <div class="ws-filters" role="group" aria-label="按分类筛选">${['全部',...wishCategories].map(c => `<button data-wish-filter="${c}">${c}</button>`).join('')}</div>
    </div><div data-wish-list></div>`;
  page.insertAdjacentHTML('beforeend',`<div class="ws-notice" hidden role="status"><span>已完成</span><button data-wish-supplement>补充记录</button><button data-wish-undo>撤销</button></div>`);
  const list = body.querySelector<HTMLElement>('[data-wish-list]')!;
  const notice = page.querySelector<HTMLElement>('.ws-notice')!;
  const query = body.querySelector<HTMLInputElement>('[data-wish-query]')!;
  const search = head.querySelector<HTMLButtonElement>('[data-wish-search]')!;
  let tab: Tab = '想做的', filter = '全部', snapshot: Snapshot | undefined;
  let last: Wish | undefined, timer = 0, busy = false, lastTap = -Infinity;
  function hide() { window.clearTimeout(timer); notice.hidden = true; last = undefined; }
  page.addEventListener(SUBPAGE_CLOSE_EVENT,hide,{once:true});
  function draw(reset = false) {
    if (!snapshot) return;
    const { items,bills } = snapshot;
    const q = query.value.trim().toLowerCase();
    const rows = items.filter(w => (tab === '已收起' ? w.archived : !w.archived && (tab === '想做的' ? w.planned : w.visits.length > 0))
      && (filter === '全部' || filter === w.category)
      && (!q || [w.title,w.who,w.note,w.category,...w.visits.map(v => v.text)].join(' ').toLowerCase().includes(q)));
    if (tab === '已完成') rows.sort((a,b) => b.visits[0].markedAt-a.visits[0].markedAt);
    for (const b of body.querySelectorAll<HTMLButtonElement>('[data-wish-tab],[data-wish-filter]')) {
      const active = b.dataset.wishTab === tab || b.dataset.wishFilter === filter;
      b.classList.toggle('active',active); b.setAttribute('aria-pressed',String(active));
    }
    const y = body.scrollTop;
    const empty = q || filter !== '全部' ? '没有找到匹配的心愿' : tab === '已收起' ? '还没有收起的心愿' :
      tab === '已完成' ? '勾选完成的心愿，会留在这里' : '有什么想做的事？';
    list.innerHTML = rows.length ? `<div class="card ws-list">${rows.map(w => {
      const v = tab === '已完成' ? w.visits[0] : undefined;
      const meta = v ? [visitDate(v),w.visits.length > 1 ? w.visits.length+' 次':'',cost(bills,v)] :
        [w.category,w.who && w.who+' 推荐',w.bills.length ? cost(bills,w) : '',w.visits.length ? '已体验 '+w.visits.length+' 次' : ''];
      return `<div class="ws-row">
        <button data-wish-view="${w.id}">${badge(w)}<span class="ws-copy"><strong>${esc(w.title)}</strong><small>${esc(meta.filter(Boolean).join(' · '))}</small></span>
        ${tab === '想做的' ? '' : iconHtml('ic-right',16)}</button>
        ${tab === '想做的' ? `<button data-wish-done="${w.id}" aria-label="标为已完成，${esc(w.title)}"><span class="ws-mark"></span></button>` : ''}</div>`;
    }).join('')}</div>` : `<div class="card ws-empty">${iconHtml('ic-tag',26)}<strong>${empty}</strong>
      ${!q && filter === '全部' && tab === '想做的' ? '<p>一本想读的书，一家朋友推荐的小店。</p><button class="btn compact primary" data-wish-first>记下第一个心愿</button>' : ''}</div>`;
    body.scrollTop = reset ? 0 : y;
  }
  const editor: WishEditorState = {};
  function add() {
    editWish(undefined,() => {
      tab = '想做的'; filter = '全部'; query.value = ''; query.hidden = true; search.setAttribute('aria-expanded','false');
      body.querySelector('.ws-filters')!.scrollLeft = 0; draw(true);
    },editor);
  }
  head.querySelector<HTMLButtonElement>('[data-wish-add]')!.onclick = add;
  search.onclick = () => {
    query.hidden = !query.hidden; search.setAttribute('aria-expanded',String(!query.hidden));
    if (query.hidden) query.value = ''; else query.focus();
    draw(true);
  };
  query.oninput = () => draw(true);
  subscribe(body, s => { snapshot = s; draw(); });
  body.onclick = async event => {
    const b = (event.target as HTMLElement).closest('button');
    if (!b || busy) return;
    const d = b.dataset;
    if (d.wishTab || d.wishFilter) {
      if (d.wishTab) tab = d.wishTab as Tab;
      if (d.wishFilter) { filter = d.wishFilter; b.scrollIntoView({block:'nearest',inline:'nearest'}); }
      draw(true); return;
    }
    if (b.hasAttribute('data-wish-first')) return add();
    const w = snapshot?.items.find(w => w.id === (d.wishView || d.wishDone));
    if (!w) return;
    if (d.wishView) { hide(); return openWish(w.id); }
    if (performance.now()-lastTap < 350) return;
    hide();
    busy = true; lastTap = performance.now();
    try {
      last = await finishWish(w);
      if (!page.classList.contains('open')) return;
      notice.hidden = false;
      timer = window.setTimeout(hide,7500);
    } catch (e) { wishError(e); } finally { busy = false; }
  };
  notice.querySelector<HTMLButtonElement>('[data-wish-undo]')!.onclick = async () => {
    if (!last || busy) return;
    busy = true;
    try { await undoFinish(last); hide(); showToast('已放回想做的'); }
    catch (e) { wishError(e); } finally { busy = false; }
  };
  notice.querySelector<HTMLButtonElement>('[data-wish-supplement]')!.onclick = () => {
    if (!last || busy) return;
    const w = last; hide(); openWish(w.id); editVisit(w,w.visits[0]);
  };
}

function billBlock(w: Wish, bills: Snapshot['bills'], v?: Visit) {
  const source = v || w;
  const title = v ? visitDate(v) : w.visits.length ? '下一次的账单' : '关联账单';
  return `<section class="card ws-block">
    <div class="ws-between"><strong>${title}</strong>${v ? `<button class="ws-action" data-wish-visit="${v.id}">${v.text || v.date ? '编辑体验':'补充记录'}</button>` : ''}</div>
    ${v?.text ? `<p>${esc(v.text)}</p>` : ''}
    ${source.bills.map(ref => {
      const bill = bills.get(ref.id);
      return bill?.createdAt === ref.createdAt ? `<button class="ws-bill" data-wish-entry="${bill.id}">${billLine(bill)}${iconHtml('ic-right',16)}</button>` : '<p class="sub">原账单已失效，未计入合计</p>';
    }).join('')}
    <div class="ws-between"><span data-wish-cost>${cost(bills,source).split(' · ').map(s => `<span>${esc(s)}</span>`).join('')}</span>
    ${v?.free ? '' : `<button class="ws-action" data-wish-link="${v?.id ?? ''}">${source.bills.length ? '管理关联':'关联账单'}</button>`}</div></section>`;
}

export function openWish(id: string) {
  registerSubpage('sp-wish',{title:'心愿详情',render(body) {
    const page = body.closest('.subpage')!;
    (page as HTMLElement).dataset.wishId = id;
    let item: Wish | undefined, busy = false;
    subscribe(body, ({items,bills}) => {
      item = items.find(w => w.id === id);
      const w = item;
      if (!w) { body.textContent = '这条心愿已删除'; return; }
      const latest = w.visits[0];
      body.innerHTML = `<section class="card ws-block">
        <div class="ws-between"><span class="ws-caption">${badge(w)}${w.category} · ${dayKey(w.createdAt)} 记下</span>
          <button class="ws-action" data-wish-edit>编辑</button></div>
        <h3>${esc(w.title)}</h3>${w.who ? `<p class="sub">${esc(w.who)} 推荐</p>` : ''}${w.note ? `<p>${esc(w.note)}</p>` : ''}
        <div class="ws-between ws-actions">${w.archived ? '' : w.planned ?
          '<button class="btn primary compact" data-wish-finish>标为已完成</button>' :
          '<button class="btn ghost compact" data-wish-repeat>还想再来</button>'}
          <button class="ws-action" data-wish-archive>${w.archived ? '放回清单':'收起心愿'}</button></div>
        ${!w.planned && latest && !latest.text && !latest.date && !latest.free ? '<button class="ws-action" data-wish-reverse>撤销上次勾选</button>' : ''}
        </section>
        ${w.planned ? billBlock(w,bills) : ''}
        ${w.visits.length ? `<h4 class="ws-count">体验过 ${w.visits.length} 次</h4>` : ''}
        ${w.visits.map(v => billBlock(w,bills,v)).join('')}
        <button data-wish-delete class="ws-delete">删除心愿</button>`;
    });
    body.onclick = async event => {
      const w = item, b = (event.target as HTMLElement).closest('button');
      if (!w || !b || busy) return;
      const d = b.dataset;
      if (d.wishEntry) {
        if ((page.previousElementSibling as HTMLElement | null)?.dataset.entryId === d.wishEntry) closeSubpage();
        else openEntryDetail(Number(d.wishEntry));
        return;
      }
      if ('wishEdit' in d) return editWish(w);
      if (d.wishVisit) return editVisit(w,w.visits.find(v => v.id === d.wishVisit)!);
      if ('wishLink' in d) return chooseBills(w,w.visits.find(v => v.id === d.wishLink));
      busy = true;
      try {
        if ('wishArchive' in d) { await updateWish(w,{archived:!w.archived}); showToast(w.archived ? '已放回清单':'已收起，体验和账单关联都保留'); }
        if ('wishFinish' in d) { await finishWish(w); showToast('已完成'); }
        if ('wishReverse' in d) { await undoFinish(w); showToast('已撤销，账单关联保留'); }
        if ('wishRepeat' in d) { await updateWish(w,{planned:true}); showToast('已放回想做的，过去的体验仍在'); }
        if ('wishDelete' in d && await confirmDialog({title:'删除这条心愿？',message:'同时删除这条心愿的体验记录。原始账单和日记保留。',okText:'删除'})) {
          await deleteWish(w); if (page.classList.contains('open')) closeSubpage(); showToast('心愿已删除');
        }
      } catch (e) { wishError(e); } finally { busy = false; }
    };
  } });
  openSubpage('sp-wish');
}

/** 账单已有的故事入口保持原样，挂接与反查心愿均不修改原始流水。 */
export function bindEntryWish(entry: Entry, page: HTMLElement, host: HTMLElement) {
  host.dataset.entryWishControls = '';
  let busy = false;
  const sub = observeWishForEntry(entry).subscribe({
    next(owner) {
      const choose = () => {
        if (busy) return;
        pickEntryWish(page,owner,async to => {
          if (!host.isConnected || busy) return;
          busy = true;
          try {
            await changeEntryWish(entry.id,{createdAt:entry.createdAt,from:owner,to});
            showToast(to ? '已关联心愿' : '已解除关联，原账单保留');
          } catch (error) { wishError(error); } finally { busy = false; }
        });
      };
      const btn = document.createElement('button');
      btn.className = 'chip'; btn.dataset.entryWish = '';
      btn.textContent = owner ? '心愿 · '+owner.title+' ›' : '关联心愿';
      host.replaceChildren(btn);
      if (!owner) { btn.onclick = choose; return; }
      btn.onclick = () => {
        if ((page.previousElementSibling as HTMLElement | null)?.dataset.wishId === owner.wishId) closeSubpage();
        else openWish(owner.wishId);
      };
      const change = document.createElement('button');
      change.className = 'chip'; change.dataset.changeWish = '';
      change.textContent = '更改'; change.setAttribute('aria-label','更改关联心愿');
      change.onclick = choose;
      host.append(change);
    },
    error: () => { host.textContent = '心愿清单暂时无法读取'; },
  });
  return () => sub.unsubscribe();
}
