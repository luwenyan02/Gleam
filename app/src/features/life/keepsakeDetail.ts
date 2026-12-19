import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import type { Keepsake, KeepsakeCollection } from '../../core/keepsake';
import { KeepsakeDeck, keepsakeClue } from '../../core/keepsakeDeck';
import { formatFenCny } from '../../core/money';
import { getAttachment } from '../../core/repo/lifeRepo';
import {
  isKeepsakeCurrent, observeKeepsake, observeKeepsakes, setKeepsakeFlag, setKeepsakeAmountsHidden,
} from '../../core/repo/keepsakeRepo';
import { wishTotals } from '../../core/repo/wishRepo';
import { openEntryDetail } from '../detail/entrySwipe';
import { closeSubpage, openSubpage, registerSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { showToast } from '../shell/toast';
import { openKeepsakeChat } from './lifeChatLazy';
import { confirmHideKeepsake, openLifeNotePreview } from './lifeNotePreview';
import { openWish } from './wishes';
import './keepsakeDetail.css';

const empty = (text: string) => `<div class="card ks-empty" data-ks-empty role="status">${iconHtml('ic-book',28)}${esc(text)}</div>`;
const dateLabel = (item: Keepsake) => item.date ? item.date.replace(/^(\d+)-0?(\d+)-0?(\d+)$/, '$1 年 $2 月 $3 日') : '体验日期待补';
const sourceLabel = (item: Keepsake) => item.source === 'wish' ? '心愿清单' : item.photos.length ? '照片与日记' : '日记';
const postmark = `<svg class="ks-stamp" viewBox="0 0 114 69" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="78" cy="34" r="32" stroke-dasharray="1.8 3.6"/><circle cx="78" cy="34" r="28"/>
  <path d="M2 29q12-6 24 0t24 0m-44 7q12-6 24 0t20 0M4 43q12-6 24 0t24 0"/>
  <g transform="rotate(-12 78 34)"><circle cx="84" cy="24" r="5" fill="currentColor" stroke="none"/>
  <path d="M56 39l13-14 14 14m-7-6 3-2 4 3 7-5 9 10H56Zm9 6h27m-21 5h15"/></g>
</svg>`;

function cover(item: Keepsake): string {
  const date = item.date ? item.date.slice(0,4)+' 年 · ' : '';
  return `<section class="ks-envelope card">
    <div class="ks-envelope-top"><span>${date}${sourceLabel(item)}</span>${postmark}</div>
    <div class="ks-message"><span aria-hidden="true">“</span><p data-ks-clue>${esc(keepsakeClue(item))}</p></div>
    <div class="ks-tear"></div>
    <button class="btn primary" data-ks-reveal>揭开回忆${iconHtml('ic-right',18)}</button>
  </section>`;
}

function billSection(item: Keepsake, collection: KeepsakeCollection): string {
  if (!item.bills.length) return '';
  const {bills, hideAmounts} = collection;
  const {expense, income, transfers, loans} = wishTotals(item.bills, bills);
  const totals = [
    expense != null && '净支出 '+formatFenCny(expense),
    income != null && '收入 '+formatFenCny(income),
    transfers > 0 && '转账 '+transfers+' 笔',
    loans > 0 && '借贷 '+loans+' 笔',
  ].filter(Boolean);
  return `<section class="card ks-ledger">
    <div class="ks-line"><h3>关联账单 · ${item.bills.length} 笔</h3>
      <button data-ks-amounts aria-pressed="${!hideAmounts}">${hideAmounts ? '显示' : '隐藏'}账单金额</button>
    </div>
    ${item.bills.map(ref => {
      const bill = bills.get(ref.id);
      if (!bill || bill.createdAt !== ref.createdAt) return '';
      return `<button class="ks-bill" data-ks-bill="${bill.id}">
        <span>${esc(hideAmounts ? bill.kind : bill.label)}<small>${esc(bill.date)}${hideAmounts ? '' : ' · '+esc(bill.kind)}</small></span>
        <b class="num">${hideAmounts ? '••••' : formatFenCny(bill.amount)}</b>${iconHtml('ic-right',16)}
      </button>`;
    }).join('')}
    ${!hideAmounts && totals.length ? `<div class="ks-totals num">${totals.map(s=>`<span>${s}</span>`).join('')}</div>` : ''}
  </section>`;
}

function detail(item: Keepsake, collection: KeepsakeCollection): string {
  const wish = item.source === 'wish';
  const labels = [item.mood, item.category, ...item.tags, item.free ? '没有花钱' : ''].filter(Boolean);
  return `<article class="card ks-story">
    <div class="ks-date">${esc(dateLabel(item))}</div>
    <h3>${esc(item.title)}</h3>
    ${labels.length ? `<div class="ks-tags">${labels.map(t=>`<span>${esc(t)}</span>`).join('')}</div>` : ''}
    ${item.text ? `<p>${esc(item.text)}</p>` : ''}
    ${item.photos.length ? '<div class="ks-photos" data-ks-photos></div>' : ''}
    ${item.who || item.note ? `<div class="ks-origin"><strong>${item.who ? esc(item.who)+' 推荐' : '当时记下的话'}</strong>
      ${item.note ? `<p>${esc(item.note)}</p>` : ''}</div>` : ''}
    <button class="ks-original" data-ks-original>${wish ? '查看原心愿' : '查看原记录'}${iconHtml('ic-right',16)}</button>
  </article>${billSection(item, collection)}
  <button class="btn primary ks-ask" data-ks-ask>${iconHtml('ic-ai',19)}问问拾光</button>`;
}

function renderMoment(body: HTMLElement, key?: string) {
  const page = body.closest<HTMLElement>('.subpage')!;
  const deck = new KeepsakeDeck();
  const urls: string[] = [];
  let selected = key, revealed = !!key, disposed = false, busy = false;
  let data: KeepsakeCollection | undefined;
  const active = () => data?.items.find(item => item.key === selected);
  const release = () => { urls.splice(0).forEach(url => URL.revokeObjectURL(url)); };
  const unavailable = '这段回忆已隐藏或原记录不再可用';
  function draw() {
    selected = data && deck.draw(data.items)?.key;
    revealed = false;
    body.scrollTop = 0;
  }
  function paint() {
    if (!data || disposed) return;
    release();
    if (!key && !active()) draw();
    const item = active();
    if (!item) {
      body.innerHTML = empty(key ? unavailable : '还没有可抽取的回忆。记一篇日记，或完成一个心愿后再来吧。');
      return;
    }
    body.innerHTML = (revealed ? detail(item, data) : cover(item)) + `<div class="ks-actions">
      ${!key && data.items.length > 1 ? `<button data-ks-next>${iconHtml('ic-repeat',17)}${revealed ? '再抽一张' : '换一张'}</button>` : ''}
      <button data-ks-hide>隐藏这段回忆</button></div>`;
    const host = body.querySelector<HTMLElement>('[data-ks-photos]');
    if (!host) return;
    for (const id of item.photos.slice(0,3)) {
      const photo = document.createElement('img');
      photo.alt = '回忆照片';
      host.appendChild(photo);
      void getAttachment(id).then(file => {
        if (disposed || !host.isConnected || !file) { photo.remove(); return; }
        const url = URL.createObjectURL(file.blob);
        urls.push(url);
        photo.onerror = () => photo.remove();
        photo.src = url;
      }).catch(() => photo.remove());
    }
  }
  const sub = (key ? observeKeepsake(key) : observeKeepsakes()).subscribe({
    next(collection) { data = collection; paint(); },
    error() { data = undefined; release(); body.innerHTML = empty('回忆暂时无法读取，请重新打开'); },
  });
  page.addEventListener(SUBPAGE_CLOSE_EVENT, () => { disposed = true; sub.unsubscribe(); release(); }, {once:true});
  body.addEventListener('click', async event => {
    const button = (event.target as HTMLElement).closest('button');
    const item = active();
    if (!item || !button || disposed || busy || !data) return;
    const d = button.dataset;
    busy = true;
    try {
      if ('ksNext' in d) { draw(); paint(); return; }
      if ('ksAmounts' in d) { await setKeepsakeAmountsHidden(!data.hideAmounts); return; }
      if ('ksHide' in d && !await confirmHideKeepsake()) return;
      const current = await isKeepsakeCurrent(item);
      if (disposed || page.inert) return;
      if (!current || selected !== item.key) { showToast('记录已变化，请重新查看'); return; }
      if ('ksReveal' in d) { revealed = true; paint(); body.scrollTop = 0; }
      else if ('ksHide' in d) {
        await setKeepsakeFlag([item.key], 'hidden', true);
        if (key && !disposed && !page.inert) closeSubpage();
        showToast('已隐藏，原记录仍保留');
      } else if ('ksAsk' in d) await openKeepsakeChat(item);
      else if ('ksOriginal' in d) {
        if (item.source === 'wish') openWish(String(item.id));
        else openLifeNotePreview(Number(item.id), button);
      } else if (d.ksBill && item.bills.some(r => r.id === Number(d.ksBill))) openEntryDetail(Number(d.ksBill));
    } catch { showToast('操作未完成，请重试'); }
    finally { busy = false; }
  });
}

export function openKeepsakeBox(): void {
  registerSubpage('sp-keepsake-box', {title:'回忆盲盒', render:body => renderMoment(body)});
  openSubpage('sp-keepsake-box');
}

export function openKeepsakeDetail(item: Keepsake): void {
  registerSubpage('sp-keepsake-detail', {title:'回忆详情', render:body => renderMoment(body,item.key)});
  openSubpage('sp-keepsake-detail');
}

export function openHiddenKeepsakes(): void {
  registerSubpage('sp-keepsake-hidden', {title:'已隐藏的回忆',render(body) {
    let items: Keepsake[] = [];
    let limit = 30;
    function paint() {
      body.innerHTML = items.length ? `<div class="card ks-hidden">${items.slice(0,limit).map((item, i) =>
        `<div class="ks-line"><span>${esc(item.title)}<small>${esc(dateLabel(item))} · ${sourceLabel(item)}</small>
          ${item.text ? `<small class="ks-snippet">${esc(item.text.slice(0,120))}</small>` : ''}</span>
          <button data-ks-restore="${i}">恢复</button></div>`).join('')}</div>
        ${items.length > limit ? '<button class="btn neutral" data-ks-more>加载更多</button>' : ''}` : empty('没有隐藏的回忆');
    }
    const sub = observeKeepsakes().subscribe({
      next(collection) { items = collection.hidden; paint(); },
      error() { body.innerHTML = empty('暂时无法读取，请重新打开'); },
    });
    body.closest('.subpage')!.addEventListener(SUBPAGE_CLOSE_EVENT, () => sub.unsubscribe(), {once:true});
    body.onclick = async event => {
      const button = (event.target as HTMLElement).closest('button');
      if (!button || button.disabled) return;
      if ('ksMore' in button.dataset) { limit += 30; paint(); return; }
      const item = items[Number(button.dataset.ksRestore)];
      if (!item) return;
      button.disabled = true;
      try { await setKeepsakeFlag([item.key], 'hidden', false); showToast('这段回忆已恢复'); }
      catch { showToast('恢复失败，请重试'); button.disabled = false; }
    };
  }});
  openSubpage('sp-keepsake-hidden');
}
