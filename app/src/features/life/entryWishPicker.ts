import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { dayKey } from '../../core/repo/entryRepo';
import { listWishes, sameWishTarget, type WishChoice, type WishTarget } from '../../core/repo/wishRepo';
import { manageOverlay } from '../../shared/overlay';
import '../../shared/pickList.css';
import './entryWishPicker.css';

export function renderEntryWishButton(button: HTMLButtonElement, choice: WishChoice | null) {
  button.classList.toggle('active',!!choice);
  button.setAttribute('aria-pressed',String(!!choice));
  button.setAttribute('aria-label',choice ? '关联心愿，已选'+choice.title : '关联心愿');
  button.title = choice?.title ?? '';
  button.querySelector('span')!.textContent = choice?.title ?? '关联心愿';
}

interface Option extends WishTarget {
  group: string;
  detail: string;
  keywords: string;
}

/** 只返回选择，由调用方决定随账单保存，或从账单详情立即更新。 */
export function pickEntryWish(container: HTMLElement, selected: WishChoice | null,
  onChoose: (choice: WishChoice | null) => void) {
  if (!container.isConnected || container.closest('[inert]') || container.querySelector('[data-wish-picker]')) return;
  const mask = document.createElement('div');
  mask.className = 'picker-mask';
  mask.dataset.wishPicker = '';
  mask.setAttribute('aria-label','关联心愿');
  mask.innerHTML = `<div class="picker-panel">
    <div class="picker-title"><h4>关联心愿</h4>
      ${selected ? '<button type="button" data-unlink-wish>解除关联</button>' : ''}
      <button type="button" class="icon-btn" aria-label="关闭" data-dismiss-wish>${iconHtml('ic-close',18)}</button>
    </div>
    ${selected ? `<p class="ew-current">已选 · ${esc(selected.title)}</p>` : ''}
    <div class="picker-search"><input type="search" aria-label="搜索心愿或输入新心愿" placeholder="搜索心愿或输入新心愿" maxlength="160"></div>
    <div class="picker-list"><p class="ew-empty">正在读取心愿…</p></div>
  </div>`;
  container.append(mask);
  function close() { release(); mask.remove(); }
  const release = manageOverlay(mask,close);
  requestAnimationFrame(() => mask.querySelector('.picker-panel')!.classList.add('open'));
  const search = mask.querySelector('input')!;
  const list = mask.querySelector<HTMLElement>('.picker-list')!;
  const options: Option[] = [];
  const titles = new Set<string>();
  const normalize = (s: string) => s.trim().normalize('NFKC').replace(/\s+/gu,' ').toLowerCase();
  function render() {
    const title = search.value.trim();
    const q = normalize(title);
    let group = '', html = '';
    for (const [i,option] of options.entries()) {
      if (!option.keywords.includes(q)) continue;
      if (group !== option.group) {
        group = option.group;
        html += `<div class="picker-group-title">${group}</div>`;
      }
      const checked = !!selected && 'wishId' in selected && sameWishTarget(selected,option);
      html += `<button type="button" class="picker-item${checked ? ' selected' : ''}" aria-pressed="${checked}"
        data-choose-wish="${i}" ${option.visitId ? `data-visit-id="${option.visitId}"` : ''}>
        <span class="ew-title">${esc(option.title)}<small>${esc(option.detail)}</small></span>
        ${checked ? '<span class="picker-item-check">✓</span>' : ''}</button>`;
    }
    if (q && !titles.has(q)) {
      html += `<button type="button" class="picker-item" data-wish-create>${iconHtml('ic-plus',18)}
        <span class="ew-title">新建心愿「${esc(title)}」</span></button>`;
    }
    list.innerHTML = html || `<p class="ew-empty">${q ? '该心愿已收起或体验标为没有花钱，请先在清单里调整' : '输入名称，就能在这里新建心愿'}</p>`;
    list.scrollTop = 0;
  }
  void listWishes().then(items => {
    if (!mask.isConnected) return;
    const visits: Option[] = [];
    for (const w of items) {
      titles.add(normalize(w.title));
      if (w.archived) continue;
      const target = {wishId:w.id,title:w.title};
      const detail = [w.category,w.who && w.who+' 推荐'].filter(Boolean).join(' · ');
      const keywords = normalize([w.title,detail,w.note].join(' '));
      if (w.planned) options.push({...target,group:'想做的',detail,keywords});
      w.visits.forEach((v,i) => {
        if (v.free) return;
        const date = v.date || dayKey(v.markedAt)+' 勾选';
        visits.push({...target,visitId:v.id,group:'已完成',detail:date+' · 第 '+(w.visits.length-i)+' 次',
          keywords:keywords+' '+date+' '+normalize(v.text)});
      });
    }
    options.push(...visits);
    search.oninput = render;
    render();
  }).catch(() => { list.innerHTML = '<p class="ew-empty">心愿读取失败，请重新打开</p>'; });
  mask.onclick = event => {
    const btn = (event.target as HTMLElement).closest('button');
    if (event.target === mask || btn?.hasAttribute('data-dismiss-wish')) return close();
    if (!btn) return;
    let choice: WishChoice | null;
    if (btn.hasAttribute('data-unlink-wish')) choice = null;
    else if (btn.hasAttribute('data-wish-create')) choice = {create:true,title:search.value.trim()};
    else {
      const option = options[Number(btn.dataset.chooseWish)];
      if (!option) return;
      const {wishId,title,visitId} = option;
      choice = {wishId,title,visitId};
    }
    close();
    onChoose(choice);
  };
}
