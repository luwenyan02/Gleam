import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { insightKinds, insightLabels, type LifeInsight } from '../../core/lifeInsights';
import { claimInsight, currentInsight, insightFeedback, insightPreferences, observeInsight,
  restoreTopics, setInsightCategory } from '../../core/repo/lifeInsightRepo';
import { getKeepsake } from '../../core/repo/keepsakeRepo';
import { listWishes } from '../../core/repo/wishRepo';
import { openEntryDetail } from '../detail/entrySwipe';
import { SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { closeSheet, openSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';
import { openKeepsakeDetail } from './keepsakeDetail';
import { openKeepsakeChat, openQuestionDraft } from './lifeChatLazy';
import { openLifeNotePreview } from './lifeNotePreview';
import { editVisit } from './wishSheets';
import './lifeInsights.css';

function insightCard(card: LifeInsight) {
  const wish = card.kind === 'wish';
  return `<article class="card lr-insight" data-insight="${card.kind}">
    <div class="li-row"><b>${iconHtml('ic-sun',18)}本周发现</b><button data-li-skip>略过</button></div>
    <h3>${esc(card.title)}</h3>
    <div class="li-actions">
      ${wish ? '<button data-li-fill>补记体验</button>' : ''}
      <button data-li-ask>${card.kind === 'expense' ? '聊聊最近的回忆' : '问问拾光'}</button>
      <button data-li-why aria-expanded="false">为什么推荐${iconHtml('ic-right',15)}</button>
    </div>
    <div data-li-evidence hidden>
      <p>${esc(card.reason)}</p>
      <div data-li-sources></div>
      <div class="li-actions">
        ${card.kind === 'expense' ? '' : '<button data-li-mute>不再提示这个主题</button>'}
        <button data-li-disable>关闭此类提示</button>
      </div>
    </div>
  </article>`;
}

function showSettings(opener: HTMLElement, revisit: () => void) {
  openSheet({ ariaLabel:'生活洞察', opener, render(el) {
    el.innerHTML = `<div class="sheet-head"><h3>生活洞察</h3><button class="icon-btn" data-li-close aria-label="关闭">${iconHtml('ic-close',18)}</button></div>
      <div class="sheet-scroll li-settings">
        <p class="sub">在本机回看最近 90 天。每周最多提醒一次，只在生活回顾里出现。</p>
        <button data-li-revisit hidden>再看本周发现 ${iconHtml('ic-right',16)}</button>
        ${insightKinds.map(k=>`<div class="li-row"><span>${insightLabels[k]}</span>
          <button class="switch" role="switch" disabled aria-label="${insightLabels[k]}" data-li-kind="${k}"></button></div>`).join('')}
        <button data-li-restore hidden>恢复已忽略的主题</button>
      </div>`;
    const settings = el.querySelector<HTMLElement>('.li-settings')!;
    const review = el.querySelector<HTMLButtonElement>('[data-li-revisit]')!;
    const restore = el.querySelector<HTMLButtonElement>('[data-li-restore]')!;
    el.querySelector<HTMLButtonElement>('[data-li-close]')!.onclick = closeSheet;
    review.onclick = () => { closeSheet(); revisit(); };
    let pending = false;
    async function refresh(update?: () => Promise<void>) {
      if (pending) return;
      pending = true;
      try {
        await update?.();
        const [prefs,item] = await Promise.all([insightPreferences(),currentInsight()]);
        if (!settings.isConnected) return;
        review.hidden = !item;
        restore.hidden = !prefs.muted.length;
        for (const kind of insightKinds) {
          const button = settings.querySelector<HTMLButtonElement>('[data-li-kind="'+kind+'"]')!;
          const on = !prefs.disabled.includes(kind);
          button.disabled = false;
          button.classList.toggle('on',on);
          button.setAttribute('aria-checked',String(on));
          button.onclick = () => void refresh(() => setInsightCategory(kind,!on));
        }
      } catch { showToast('暂时无法更新生活洞察'); }
      finally { pending = false; }
    }
    restore.onclick = () => void refresh(restoreTopics);
    void refresh();
  }});
}

export function mountInsights(page: HTMLElement) {
  const host = page.querySelector<HTMLElement>('[data-insight-host]')!;
  const header = page.querySelector<HTMLElement>('[data-lr-hidden]')!;
  header.insertAdjacentHTML('beforebegin','<button class="lr-manage" data-li-settings aria-label="生活洞察与偏好">洞察</button>');
  const settings = page.querySelector<HTMLButtonElement>('[data-li-settings]')!;
  let disposed = false, busy = false;
  let sub: {unsubscribe():void} | undefined;
  let card: LifeInsight | undefined;
  let limit = 5;
  function renderSources(item: LifeInsight) {
    const panel = host.querySelector<HTMLElement>('[data-li-sources]')!;
    panel.innerHTML = item.sources.slice(0,limit).map((s,index)=>
      `<button data-li-source="${index}"><small>${esc(s.date || '待补日期')}</small>
        <span>${esc(s.label)}</span>${iconHtml('ic-right',15)}</button>`).join('')
      + (item.sources.length > limit ? `<button data-li-more>更多依据（余 ${item.sources.length-limit} 条）</button>` : '');
  }
  function display(item?: LifeInsight) {
    if (disposed) return;
    if (item?.id === card?.id) { card = item; return; }
    card = item;
    host.innerHTML = item ? insightCard(item) : '';
  }
  function watch(revisit = false) {
    if (disposed) return;
    sub?.unsubscribe();
    sub = observeInsight().subscribe({
      next(item) {
        display(item);
        if (revisit) {
          if (item) host.scrollIntoView({block:'nearest'});
          else showToast('本周发现已失效');
          revisit = false;
        }
      },
      error() { display(); },
    });
  }
  settings.onclick = () => showSettings(settings,()=>watch(true));
  page.addEventListener(SUBPAGE_CLOSE_EVENT,()=>{ disposed = true; sub?.unsubscribe(); }, {once:true});
  void claimInsight().then(fresh=>{ if (fresh) watch(); }).catch(()=>display());
  host.onclick = async event => {
    const button = (event.target as Element).closest('button');
    if (!button || !card || disposed || busy) return;
    const d = button.dataset, shown = card;
    busy = true;
    try {
      const item = await currentInsight();
      if (disposed || page.inert) return;
      if (!item || item.id !== shown.id || item.id !== card?.id) {
        display(); showToast('依据已变化，请重新查看'); return;
      }
      if ('liWhy' in d) {
        const evidence = host.querySelector<HTMLElement>('[data-li-evidence]')!;
        evidence.hidden = !evidence.hidden;
        button.setAttribute('aria-expanded',String(!evidence.hidden));
        if (!evidence.hidden) { limit = 5; renderSources(item); }
      } else if ('liMore' in d) {
        const next = limit;
        limit += 20;
        renderSources(item);
        host.querySelector<HTMLButtonElement>('[data-li-source="'+next+'"]')?.focus();
      } else if ('liSource' in d) {
        const source = item.sources[Number(d.liSource)];
        if (source.bill) openEntryDetail(source.bill.id);
        else if (source.item) openKeepsakeDetail(source.item);
        else if (source.noteId) openLifeNotePreview(source.noteId,button);
      } else if ('liAsk' in d) {
        if (item.question) await openQuestionDraft(item.question);
        else if (item.sources[0].item) {
          // 关闭支出提示后本地候选不读取账本。用户主动追问时再复核原件与关联。
          const source = item.sources[0].item;
          const actual = await getKeepsake(source.key);
          if (disposed || page.inert) return;
          if (!actual || actual.updatedAt !== source.updatedAt) { showToast('记录已变化，请重新查看'); return; }
          await openKeepsakeChat(actual);
        }
      } else if ('liFill' in d) {
        const ref = item.sources[0].item;
        const wish = (await listWishes()).find(w=>w.id === ref?.id && !w.archived && w.updatedAt === ref.updatedAt);
        const visit = wish?.visits.find(v=>v.id === ref?.visitId);
        if (disposed || page.inert) return;
        if (!wish || !visit || card?.id !== item.id) { showToast('心愿已变化，请重新查看'); return; }
        editVisit(wish,visit);
      } else if ('liSkip' in d || 'liMute' in d || 'liDisable' in d) {
        const action = 'liSkip' in d ? 'skip' : 'liMute' in d ? 'mute' : 'disable';
        await insightFeedback(item,action);
        if (disposed) return;
        display();
        settings.focus({preventScroll:true});
        showToast(action === 'skip' ? '本周不再提示' : '已关闭，可在「洞察」中恢复');
      }
    } catch { showToast('操作未完成，请重试'); }
    finally { busy = false; }
  };
}
