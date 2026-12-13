import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import type { Keepsake, KeepsakeCollection } from '../../core/keepsake';
import { buildMuseum, museumPeriod, type MuseumPiece, type MuseumTheme } from '../../core/lifeMuseum';
import { observeKeepsakes, setKeepsakeFlag } from '../../core/repo/keepsakeRepo';
import { openPickList } from '../../shared/pickList';
import { openSubpage, registerSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { showToast } from '../shell/toast';
import { openKeepsakeDetail } from './keepsakeDetail';
import { wishIcons } from './wishSheets';
import './lifeMuseum.css';

export function openLifeMuseum(): void {
  registerSubpage('sp-life-museum', { title: '人生博物馆', render: body => renderMuseum(body, false) });
  openSubpage('sp-life-museum');
}

const batch = 24;
const gallery = `<svg class="lm-gallery" aria-hidden="true" viewBox="0 0 116 94" fill="none">
  <circle cx="86" cy="30" r="22" fill="var(--accent)" opacity=".32"/>
  <path d="M12 83V41a34 34 0 0 1 68 0v42" fill="var(--surface)"/>
  <path d="M22 83V41a24 24 0 0 1 48 0v42" fill="var(--accent-soft)"/>
  <path d="M22 72V48l11-7 19 15 18-15v31" fill="currentColor" opacity=".16"/>
  <path d="M22 78V66l26-16 22 16v12" fill="currentColor" opacity=".24"/>
  <g stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">
    <path d="M12 81V41a34 34 0 0 1 68 0v40M22 76V41a24 24 0 0 1 48 0v35M12 82h68M4 88h105M22 76h48"/>
    <path d="M86 82V62h18v20zM95 61V40m0 13c-8 0-9-6-9-9 5 0 9 4 9 9zm0-5c8 0 11-6 11-11-7 1-11 4-11 11z"/>
  </g>
  <circle cx="48" cy="33" r="6" fill="var(--accent)"/>
</svg>`;

function cover(theme: MuseumTheme): string {
  const period = museumPeriod(theme.pieces);
  return `<button class="card lm-cover" data-museum-select aria-haspopup="dialog">
    <span>
      <span class="lm-caption">主题展 ${iconHtml('ic-right', 14)}</span>
      <strong>${esc(theme.id === 'all' ? '全部展品' : theme.name)}</strong>
      <span class="sub num">${theme.pieces.length} 件展品${period ? ' · ' + esc(period) : ''}</span>
    </span>${gallery}
  </button>`;
}

function excerpt(text: string): string {
  const short = Array.from(text.slice(0, 200)).slice(0, 96).join('');
  return short.length < text.length ? short + '…' : short;
}

function pieceLabel({ moments }: MuseumPiece): string {
  const item = moments[0];
  const icon = item.category ? wishIcons[item.category] : item.photos.length ? 'ic-camera' : 'ic-pen';
  const untitled = item.source === 'diary' && (!item.title || item.title === '日记' || item.title === '照片记录');
  const title = untitled && item.text ? excerpt(item.text) : item.title;
  const meta = item.source === 'wish'
    ? [item.who && item.who + '推荐', item.category, moments.length + ' 次体验']
    : [item.date, item.mood, item.photos.length ? item.photos.length + ' 张照片' : ''];
  return `<span class="lm-icon">${iconHtml(icon, 21)}</span><span class="lm-label">
    <strong>${esc(title)}</strong><span class="sub">${esc(meta.filter(Boolean).join(' · '))}</span>
  </span>`;
}

function momentButton(item: Keepsake, index: number): string {
  const isWish = item.source === 'wish';
  const when = isWish ? item.date || '日期待补' : '查看原记录';
  const cost = item.free ? '没有花钱' : item.bills.length ? `${item.bills.length} 笔账单` : '';
  return `<button class="lm-moment" data-museum-moment="${index}">
    <span><span class="lm-caption num">${esc(when)}${cost ? ' · ' + cost : ''}</span>
      ${item.text && item.text !== item.title && (isWish || !['日记', '照片记录'].includes(item.title)) ? `<span class="lm-excerpt">${esc(excerpt(item.text))}</span>` : ''}
    </span>${iconHtml('ic-right', 17)}
  </button>`;
}

function timeline(piece: MuseumPiece, count: number): string {
  const { moments } = piece;
  const first = moments[0];
  const note = first.source === 'wish' && first.note;
  return `${note ? `<p class="lm-note"><span class="lm-caption">最初的心愿</span>${esc(excerpt(note))}</p>` : ''}
    <div class="lm-timeline">${moments.slice(0, count).map(momentButton).join('')}</div>
    ${moments.length > count ? '<button class="lm-link" data-museum-earlier>更多体验</button>' : ''}
    <div class="lm-actions"><button class="lm-link" data-museum-remove>移出展览</button></div>`;
}

function renderMuseum(body: HTMLElement, retired: boolean) {
  const page = body.closest<HTMLElement>('.subpage')!;
  const head = page.querySelector<HTMLElement>('.sub-head')!;
  const removedButton = document.createElement('button');
  removedButton.className = 'lm-link';
  removedButton.dataset.museumRemoved = '';
  removedButton.hidden = true;
  if (!retired) head.appendChild(removedButton);
  removedButton.onclick = () => {
    registerSubpage('sp-museum-removed', { title: '已移出展览', render: el => renderMuseum(el, true) });
    openSubpage('sp-museum-removed');
  };

  let museum: ReturnType<typeof buildMuseum>;
  let selected = 'all', limit = batch, saving = false;
  const expanded = new Map<string, number>();
  let pieces: MuseumPiece[] = [];

  function selectTheme(id: string) {
    selected = id;
    limit = batch;
    expanded.clear();
    draw(true);
  }

  function draw(reset = false) {
    const theme = museum.themes.find(t => t.id === selected) ?? museum.themes[0];
    selected = theme.id;
    pieces = retired ? museum.retired : theme.pieces;
    removedButton.hidden = museum.retired.length === 0;
    removedButton.textContent = `已移出 ${museum.retired.length}`;
    if (!pieces.length) {
      const hint = retired ? '没有已移出的展品' : museum.retired.length ? '可从右上角的「已移出」重新展出' : '写下日记、留下照片或完成心愿后，再来逛逛。';
      body.innerHTML = `<div class="card lm-empty" role="status">${gallery}${hint}</div>`;
      return;
    }
    const left = body.querySelector('.lm-themes')?.scrollLeft ?? 0;
    const top = reset ? 0 : body.scrollTop;
    const choices = museum.themes.slice(0, 20);
    if (!choices.includes(theme)) choices.splice(1, 0, theme);
    body.innerHTML = `${retired ? '' : `${cover(theme)}
      <div class="lm-themes" role="group" aria-label="切换主题展">
        ${choices.map(t => `<button data-museum-theme="${esc(t.id)}" aria-pressed="${t === theme}">${esc(t.name)}</button>`).join('')}
        ${museum.themes.length > choices.length ? '<button data-museum-select>更多主题</button>' : ''}
      </div>`}
      <div class="card lm-pieces">${pieces.slice(0, limit).map((p, i) => {
        const count = expanded.get(p.id);
        return `<article class="lm-piece" data-lm-index="${i}">
          ${retired ? `${pieceLabel(p)}<button class="lm-link" data-museum-restore>重新展出</button>`
            : `<button class="lm-piece-head" data-museum-piece aria-expanded="${!!count}">
                ${pieceLabel(p)}${iconHtml('ic-right', 17)}
              </button>
              <div data-lm-detail>${count ? timeline(p, count) : ''}</div>`}
        </article>`;
      }).join('')}</div>
      ${pieces.length > limit ? `<button class="btn neutral" data-museum-more>更多展品（剩余 ${pieces.length - limit} 件）</button>` : ''}`;
    const nav = body.querySelector<HTMLElement>('.lm-themes');
    if (nav) {
      nav.scrollLeft = left;
      if (reset) {
        const current = nav.querySelector<HTMLButtonElement>('[aria-pressed="true"]')!;
        current.focus({ preventScroll: true });
        current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    body.scrollTop = top;
  }

  body.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!b || b.disabled || saving) return;
    if (b.hasAttribute('data-museum-select')) {
      openPickList({
        container: page, title: '选择主题展', selected,
        items: museum.themes.map(t => ({ value: t.id, label: t.name, note: t.pieces.length + ' 件' })),
        onPick: value => selectTheme(String(value)),
      });
      return;
    }
    if (b.dataset.museumTheme) { selectTheme(b.dataset.museumTheme); return; }
    if (b.hasAttribute('data-museum-more')) {
      const next = limit;
      limit += batch;
      draw();
      body.querySelectorAll<HTMLButtonElement>('[data-museum-piece],[data-museum-restore]')[next]?.focus();
      return;
    }
    const article = b.closest<HTMLElement>('[data-lm-index]');
    if (!article) return;
    const piece = pieces[Number(article.dataset.lmIndex)];
    if (b.hasAttribute('data-museum-remove') || b.hasAttribute('data-museum-restore')) {
      saving = true;
      b.disabled = true;
      void setKeepsakeFlag(piece.moments.map(m => m.key), 'removed', !retired)
        .then(() => {
          expanded.delete(piece.id);
          showToast(retired ? '已重新展出' : '已移出展览，原记录已保留');
        })
        .catch(() => showToast('没有保存，请重试'))
        .finally(() => { saving = false; b.disabled = false; });
    } else if (b.hasAttribute('data-museum-piece') || b.hasAttribute('data-museum-earlier')) {
      const before = expanded.get(piece.id) ?? 0;
      const count = b.hasAttribute('data-museum-earlier') ? before + batch : before ? 0 : batch;
      const detail = article.querySelector<HTMLElement>('[data-lm-detail]')!;
      if (count) expanded.set(piece.id, count); else expanded.delete(piece.id);
      article.querySelector('[data-museum-piece]')!.setAttribute('aria-expanded', String(!!count));
      detail.innerHTML = count ? timeline(piece, count) : '';
      if (count > batch) detail.querySelectorAll<HTMLButtonElement>('[data-museum-moment]')[before]?.focus();
    } else if (b.dataset.museumMoment !== undefined) {
      openKeepsakeDetail(piece.moments[Number(b.dataset.museumMoment)]);
    }
  });

  let subscription: { unsubscribe(): void };
  function subscribe() {
    body.innerHTML = '<p class="sub" role="status">正在读取展品…</p>';
    subscription = observeKeepsakes().subscribe({
      next(data: KeepsakeCollection) { museum = buildMuseum(data); draw(); },
      error() {
        removedButton.hidden = true;
        body.innerHTML = '<div class="card lm-empty" role="alert">展品暂时无法读取<button class="chip">重试</button></div>';
        body.querySelector('button')!.onclick = subscribe;
      },
    });
  }
  subscribe();
  page.addEventListener(SUBPAGE_CLOSE_EVENT, () => subscription.unsubscribe(), { once: true });
}
