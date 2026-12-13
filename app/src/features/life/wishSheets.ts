import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { formatFenCny } from '../../core/money';
import { dayKey } from '../../core/repo/entryRepo';
import {
  createWish, pickableBills, suggestWishCategory, updateWish, wishCategories, wishTotals,
  type BillRef, type Visit, type Wish, type WishBill, type WishCategory, type WishDraft,
} from '../../core/repo/wishRepo';
import { openDateWheel } from '../../shared/dateTimeWheel';
import { openSheet, closeSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';

export const wishIcons: Record<WishCategory,string> = {
  想吃:'ic-bowl', 想读:'ic-book', 电影:'ic-film', 追剧:'ic-eye', 想去:'ic-plane', 想买:'ic-cart', 其他:'ic-tag',
};

export function wishError(reason: unknown): void {
  showToast(reason instanceof Error ? reason.message : '没有保存，请重试');
}

function sheet(title: string, body: string, init: (el: HTMLElement, save: HTMLButtonElement) => () => Promise<void>,
  onDismiss?: (discard: boolean) => void) {
  let discard = false;
  openSheet({ ariaLabel: title, onClose: () => onDismiss?.(discard), render(el) {
    el.innerHTML = `<div class="sheet-head"><h3>${title}</h3><button data-wish-close class="icon-btn" aria-label="关闭">${iconHtml('ic-close',18)}</button></div>
      <div class="sheet-scroll ws-form">${body}</div>
      <button class="btn primary" data-wish-save>保存</button>`;
    const save = el.querySelector<HTMLButtonElement>('[data-wish-save]')!;
    const submit = init(el,save);
    el.querySelector<HTMLButtonElement>('[data-wish-close]')!.onclick = () => { discard = true; closeSheet(); };
    save.onclick = async () => {
      save.disabled = true;
      try { await submit(); discard = true; if (save.isConnected && !el.inert) closeSheet(); }
      catch (reason) { save.disabled = false; wishError(reason); }
    };
  } });
}

export interface WishEditorState { draft?: WishDraft; manual?: boolean; expanded?: boolean }
export function editWish(item?: Wish, afterCreate?: () => void, state?: WishEditorState) {
  const initial = item ?? state?.draft;
  let category = initial?.category ?? '其他';
  let manual = !!item || !!state?.manual;
  let read: () => WishDraft;
  let details: HTMLDetailsElement;
  sheet(item ? '编辑心愿' : '记心愿', `<label>想做什么
      <input class="ws-input" maxlength="160" data-wish-title placeholder="一本书、一家店，或者想去的地方" value="${esc(initial?.title ?? '')}"></label>
    <div class="ws-choices" role="group" aria-label="心愿分类">${wishCategories.map(k =>
      `<button class="chip" data-wish-kind="${k}">${iconHtml(wishIcons[k],16)}${k}</button>`).join('')}</div>
    <details ${state?.expanded || item?.who || item?.note ? 'open':''}><summary data-wish-more>推荐人、来源与备注</summary>
      <label>谁推荐的<input class="ws-input" maxlength="64" data-wish-who placeholder="选填" value="${esc(initial?.who ?? '')}"></label>
      <label>来源与备注<textarea class="ws-input" data-wish-note maxlength="1000" rows="3" placeholder="在哪里看到的，哪一点打动了你？">${esc(initial?.note ?? '')}</textarea></label>
    </details>`, (el,save) => {
    const title = el.querySelector<HTMLInputElement>('[data-wish-title]')!;
    const kinds = el.querySelectorAll<HTMLButtonElement>('[data-wish-kind]');
    details = el.querySelector('details')!;
    read = () => ({ title:title.value, category,
      who:el.querySelector<HTMLInputElement>('[data-wish-who]')!.value,
      note:el.querySelector<HTMLTextAreaElement>('[data-wish-note]')!.value });
    function refresh() {
      save.disabled = !title.value.trim();
      for (const b of kinds) {
        const active = category === b.dataset.wishKind;
        b.classList.toggle('active',active); b.setAttribute('aria-pressed',String(active));
      }
    }
    title.oninput = () => {
      if (!manual) category = suggestWishCategory(title.value);
      refresh();
    };
    for (const b of kinds) b.onclick = () => {
      manual = true; category = b.dataset.wishKind as WishCategory; refresh();
    };
    title.onkeydown = e => { if (!e.isComposing && e.key === 'Enter') { e.preventDefault(); save.click(); } };
    refresh();
    if (!item) requestAnimationFrame(() => { if (title.isConnected && !el.inert) title.focus({preventScroll:true}); });
    return async () => {
      const values = read();
      const draft = { title:values.title.trim(), category, who:values.who.trim(), note:values.note.trim() };
      if (item) await updateWish(item,draft);
      else { await createWish(draft); afterCreate?.(); }
      showToast(item ? '心愿已更新' : '已记入心愿清单');
    };
  }, discard => {
    if (!state) return;
    // 仅在当前清单页保留，明确关闭或保存后清空，不落库。
    state.draft = discard ? undefined : read();
    state.manual = !discard && manual;
    state.expanded = !discard && details.open;
  });
}

function patchVisit(w: Wish, visit: Visit, patch: Partial<Visit>) {
  return updateWish(w,{ visits:w.visits.map(v => v.id === visit.id ? {...v,...patch} : v) });
}

export function editVisit(w: Wish, v: Visit) {
  let date = v.date;
  sheet('补充这次体验', `<strong>${esc(w.title)}</strong>
    <div class="field"><span>实际日期</span><button class="pick-trigger" data-visit-date></button></div>
    <div class="ws-between"><span class="sub">${dayKey(v.markedAt)} 勾选</span><button data-visit-clear class="ws-action">记不清了</button></div>
    <label>感受<textarea class="ws-input" data-visit-text maxlength="1000" rows="3" placeholder="有什么想留下的？">${esc(v.text)}</textarea></label>
    ${v.bills.length ? '<p class="sub">已关联账单，可在详情中调整。</p>' :
      `<label class="ws-free"><input type="checkbox" data-visit-free ${v.free?'checked':''}>这次没有花钱</label>`}`, el => {
    const dateBtn = el.querySelector<HTMLButtonElement>('[data-visit-date]')!;
    const clear = el.querySelector<HTMLButtonElement>('[data-visit-clear]')!;
    function showDate() { dateBtn.textContent = date || '暂不填写'; clear.hidden = !date; }
    showDate();
    clear.onclick = () => { date = ''; showDate(); dateBtn.focus(); };
    dateBtn.onclick = () => {
      const [year,month,day] = (date || dayKey(Date.now())).split('-').map(Number);
      document.body.appendChild(openDateWheel({ initial:{year,month,day}, onConfirm(d) {
        const chosen = dayKey(new Date(d.year,d.month-1,d.day).getTime());
        if (chosen > dayKey(Date.now())) { showToast('实际日期不能晚于今天'); return; }
        date = chosen; showDate();
      } }));
    };
    return async () => {
      const text = el.querySelector<HTMLTextAreaElement>('[data-visit-text]')!.value.trim();
      const free = !!el.querySelector<HTMLInputElement>('[data-visit-free]')?.checked;
      await patchVisit(w,v,{text,date,free}); showToast('已保存这次体验');
    };
  });
}

export function billLine(b: WishBill) {
  const title = b.kind === b.label ? b.kind : b.kind+' · '+b.label;
  const net = b.type === 'expense' && b.fen !== b.amount && !b.refundOfEntryId
    ? `<small>净额 ${formatFenCny(b.fen)}</small>` : '';
  return `<span class="ws-copy"><strong>${esc(title)}</strong><small>${b.date}${b.detail ? ' · '+esc(b.detail) : ''}</small></span><b class="amt">${formatFenCny(b.amount)}${net}</b>`;
}

export function chooseBills(w: Wish, v?: Visit) {
  const original = v?.bills ?? w.bills;
  const types = {all:'全部',expense:'支出',income:'收入',transfer:'转账',loan:'借贷'};
  sheet('关联账单', `<input type="search" class="ws-input" data-wish-find aria-label="查找账单" placeholder="搜备注、账户、分类、日期或金额">
    <div class="ws-filters" role="group" aria-label="账单类型">${Object.entries(types).map(([key,title]) =>
      `<button class="${key==='all'?'active':''}" data-bill-type="${key}" aria-pressed="${key==='all'}">${title}</button>`).join('')}</div>
    <div data-wish-options>正在读取本机账单…</div>`, (el,save) => {
    const options = el.querySelector<HTMLElement>('[data-wish-options]')!;
    const search = el.querySelector<HTMLInputElement>('[data-wish-find]')!;
    const selected = new Map(original.map(r => [r.id,r]));
    let bills = new Map<number,WishBill>();
    let limit = 40;
    let filter = 'all';
    const filters = el.querySelectorAll<HTMLButtonElement>('[data-bill-type]');
    save.disabled = true;
    function update() {
      const {expense,income,transfers,loans} = wishTotals([...selected.values()],bills);
      const cost = income !== null || transfers || loans ? null : expense;
      save.textContent = selected.size ? '保存关联 · '+selected.size+' 笔'+(cost === null ? '' : '  '+formatFenCny(cost)) :
        original.length ? '解除关联' : '选择账单';
      save.disabled = !selected.size && !original.length;
    }
    function render() {
      const q = search.value.trim().toLowerCase();
      const rows = Array.from(bills.values()).filter(b => (filter === 'all' || b.type === filter) &&
        (!q || [types[b.type],b.kind,b.label,b.detail,b.date,b.amount/100,b.fen/100,formatFenCny(b.amount)]
          .join(' ').toLowerCase().includes(q)));
      const missing = original.filter(r => bills.get(r.id)?.createdAt !== r.createdAt);
      options.innerHTML = missing.map(r => `<button data-wish-bill="${r.id}" class="ws-bill" aria-pressed="${selected.has(r.id)}">原账单已失效 · 点此解绑</button>`).join('') +
        rows.slice(0,limit).map(b => `<button class="ws-bill" data-wish-bill="${b.id}" aria-pressed="${selected.has(b.id)}">${billLine(b)}<span class="ws-mark"></span></button>`).join('') +
        (rows.length > limit ? '<button class="ws-action" data-bill-next>显示更多</button>' : '') +
        (!rows.length ? `<p class="ws-empty">${q ? '没有找到匹配的账单' : '暂无可关联的账单'}</p>` : '');
      update();
    }
    void pickableBills(original).then(items => {
      if (!options.isConnected) return;
      const sorted = items.filter(b => !selected.has(b.id) || selected.get(b.id)?.createdAt === b.createdAt)
        .sort((a,b) => Number(selected.has(b.id))-Number(selected.has(a.id)));
      bills = new Map(sorted.map(b => [b.id,b]));
      render();
      search.oninput = () => { limit = 40; render(); };
      for (const tab of filters) tab.onclick = () => {
        filter = tab.dataset.billType!;
        for (const option of filters) {
          option.classList.toggle('active',option === tab);
          option.setAttribute('aria-pressed',String(option === tab));
        }
        limit = 40;
        render();
      };
      options.onclick = event => {
        const btn = (event.target as HTMLElement).closest('button');
        if (!btn) return;
        if (btn.hasAttribute('data-bill-next')) { limit += 40; render(); return; }
        const id = Number(btn.dataset.wishBill);
        if (selected.has(id)) selected.delete(id);
        else {
          const b = bills.get(id) ?? original.find(r => r.id === id);
          if (b) selected.set(id,{id,createdAt:b.createdAt});
        }
        btn.setAttribute('aria-pressed',String(selected.has(id))); update();
      };
    }).catch(() => { options.textContent = '读取账单失败，请重新打开'; });
    return async () => {
      const refs: BillRef[] = [...selected.values()];
      if (v) await patchVisit(w,v,{bills:refs,free:false});
      else await updateWish(w,{bills:refs});
      showToast(refs.length ? '已更新关联' : '已解除关联，原账单保留');
    };
  });
}
