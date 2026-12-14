import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import {
  observeLifeReview, REVIEW_START_YEAR,
  type LifeReviewResult, type ReviewMoment, type ReviewPeriod,
} from '../../core/repo/lifeReviewRepo';
import { openMonthWheel } from '../../shared/dateTimeWheel';
import { openPickList } from '../../shared/pickList';
import { openSubpage, registerSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { openLifeNotePreview } from './lifeNotePreview';
import { openKeepsakeBox, openHiddenKeepsakes } from './keepsakeDetail';
import { openLifeMuseum } from './lifeMuseum';
import { openLifeYearbook } from './lifeYearbook';
import { mountInsights } from './lifeInsights';
import './lifeReview.css';

const labels = { month: '月度回顾', year: '年度回顾', today: '往年今日' } as const;
const batchSize = 24;

export function openLifeReview(initialMonth = Date.now()): void {
  registerSubpage('sp-life-review', { title: '生活回顾', render: body => renderReview(body, initialMonth) });
  openSubpage('sp-life-review');
}

function momentButton(note: ReviewMoment, today: boolean): string {
  const date = new Date(note.occurredAt);
  const when = today ? `${date.getFullYear()}年` : `${date.getMonth() + 1}月${date.getDate()}日`;
  const meta = [when, note.mood, note.photoCount ? `${note.photoCount} 张照片` : ''].filter(Boolean).join(' · ');
  const title = note.title || (!note.text ? '照片记录' : '');
  return `<button data-lr-note="${note.id}" class="lr-item">
    <span class="lr-meta">${esc(meta)}</span>
    ${title ? `<strong>${esc(title)}</strong>` : ''}
    ${note.text && note.text !== title ? `<span class="lr-text">${esc(note.text)}</span>` : ''}
    <span class="sr-only">查看原记录</span>${iconHtml('ic-right', 17)}
  </button>`;
}

function renderReview(body: HTMLElement, initialMonth: number): void {
  const page = body.closest<HTMLElement>('.subpage')!;
  const now = new Date(), maxYear = now.getFullYear(), maxMonth = now.getMonth() + 1;
  const start = new Date(Math.min(initialMonth, now.getTime()));
  let year = Math.max(REVIEW_START_YEAR, start.getFullYear()), month = start.getMonth() + 1;
  let mode: ReviewPeriod['mode'] = 'month';
  let data: LifeReviewResult | undefined;
  let showAll = false, limit = batchSize;
  let subscription: { unsubscribe(): void } | undefined;
  page.addEventListener(SUBPAGE_CLOSE_EVENT, () => subscription?.unsubscribe(), { once: true });
  page.querySelector('.sub-head')!.insertAdjacentHTML('beforeend',
    '<button data-lr-hidden class="lr-manage">已隐藏</button>');
  page.querySelector<HTMLButtonElement>('[data-lr-hidden]')!.onclick = openHiddenKeepsakes;
  body.innerHTML = `<div class="lr-discover">
    <button data-lr-box>${iconHtml('ic-gift', 21)}<span>回忆盲盒</span></button>
    <button data-lr-museum>
      <svg class="ic" width="21" height="21" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2 8 12 3l10 5H2Zm3 3v6m5-6v6m4-6v6m5-6v6M3 20h18"/>
      </svg><span>人生博物馆</span>
    </button>
    </div>
    <div data-insight-host></div>
    <div class="lr-controls">
    <div class="seg lr-modes" role="group" aria-label="回顾范围">${Object.entries(labels).map(([value, name]) =>
      `<button data-lr-mode="${value}">${name}</button>`).join('')}</div>
    <div class="lr-nav">
      <button class="icon-btn" data-lr-prev>${iconHtml('ic-left', 18)}</button>
      <button data-lr-period aria-haspopup="dialog"></button>
      <strong data-lr-date hidden>${maxMonth}月${now.getDate()}日</strong>
      <button class="icon-btn" data-lr-next>${iconHtml('ic-right', 18)}</button>
    </div></div>
    <button data-lr-yearbook hidden>${iconHtml('ic-book', 22)}<strong></strong>${iconHtml('ic-right',17)}</button>
    <div data-lr-content></div>`;
  body.querySelector<HTMLButtonElement>('[data-lr-box]')!.onclick = openKeepsakeBox;
  body.querySelector<HTMLButtonElement>('[data-lr-museum]')!.onclick = openLifeMuseum;
  const yearbook = body.querySelector<HTMLButtonElement>('[data-lr-yearbook]')!;
  yearbook.onclick = () => openLifeYearbook(year);
  const content = body.querySelector<HTMLElement>('[data-lr-content]')!;
  const prev = body.querySelector<HTMLButtonElement>('[data-lr-prev]')!;
  const next = body.querySelector<HTMLButtonElement>('[data-lr-next]')!;
  const period = body.querySelector<HTMLButtonElement>('[data-lr-period]')!;
  const date = body.querySelector<HTMLElement>('[data-lr-date]')!;

  function render(): void {
    if (!data) return;
    const { picks, notes, topic, photoCount, dayCount } = data;
    if (!notes.length) {
      const hint = mode === 'today' ? '往年的这一天还没有片段' : '这段时间还没有可回顾的片段';
      content.innerHTML = `<div class="card lr-empty" data-lr-empty role="status">${iconHtml('ic-book', 26)}${hint}</div>`;
      return;
    }
    const yearsAgo = maxYear - new Date(notes[0].occurredAt).getFullYear();
    const caption = mode === 'today'
      ? (dayCount === 1 ? `${yearsAgo} 年前的今天` : `有 ${dayCount} 年，记下了这一天`)
      : `${dayCount} 天的记录`;
    const subset = picks.length < notes.length;
    const rows = showAll ? notes : picks;
    const group = mode === 'year' ? '每月精选' : '本月精选';
    content.innerHTML = `<section class="card lr-overview" role="status">
      <h3>${caption}</h3>
      <p class="sub">${notes.length} 条片段${photoCount ? ` · ${photoCount} 张照片` : ''}</p>
      ${topic ? `<p class="lr-topic">${iconHtml('ic-tag', 16)}<span>${topic.days} 天都写到了「${esc(topic.tag)}」</span></p>` : ''}
    </section>
    <div class="lr-heading"><h3>${subset && !showAll ? group : '生活片段'}</h3>
      ${subset ? `<button data-lr-toggle>${showAll ? '只看精选' : `查看全部 ${notes.length} 条`}</button>` : ''}
    </div>
    <div class="card lr-list">${rows.slice(0, limit).map(row => momentButton(row, mode === 'today')).join('')}</div>
    ${rows.length > limit ? `<button class="btn neutral" data-lr-more>加载更多（剩余 ${rows.length - limit} 条）</button>` : ''}`;
  }

  function load(): void {
    subscription?.unsubscribe();
    data = undefined;
    showAll = false;
    limit = batchSize;
    body.scrollTop = 0;
    for (const tab of body.querySelectorAll<HTMLButtonElement>('[data-lr-mode]')) {
      const active = tab.dataset.lrMode === mode;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-pressed', String(active));
    }
    yearbook.hidden = mode !== 'year';
    yearbook.querySelector('strong')!.textContent = year + ' 年度人生报告';
    const monthly = mode === 'month', unit = monthly ? '月' : '年';
    prev.hidden = next.hidden = period.hidden = mode === 'today';
    date.hidden = mode !== 'today';
    prev.disabled = year === REVIEW_START_YEAR && (!monthly || month === 1);
    next.disabled = year === maxYear && (!monthly || month === maxMonth);
    prev.setAttribute('aria-label', '上一' + unit);
    next.setAttribute('aria-label', '下一' + unit);
    period.innerHTML = `${year}年${monthly ? month + '月' : ''}${iconHtml('ic-cal', 17)}`;
    content.innerHTML = '<p class="sub" role="status">正在读取片段…</p>';
    const range: ReviewPeriod = mode === 'month' ? { mode, year, month }
      : mode === 'year' ? { mode, year } : { mode };
    subscription = observeLifeReview(range).subscribe({
      next(result) { data = result; render(); },
      error() {
        content.innerHTML = '<div class="card lr-empty" role="alert">暂时无法读取片段<button class="chip" data-lr-retry>重试</button></div>';
      },
    });
  }

  function select(y: number, m: number): void {
    year = y;
    month = y === maxYear ? Math.min(m, maxMonth) : m;
    load();
  }

  function shift(step: number): void {
    if (mode === 'year') { select(year + step, month); return; }
    const date = new Date(year, month - 1 + step, 1);
    select(date.getFullYear(), date.getMonth() + 1);
  }

  prev.onclick = () => shift(-1);
  next.onclick = () => shift(1);
  period.onclick = () => {
    if (mode === 'month') {
      document.body.appendChild(openMonthWheel({
        title: '选择回顾月份', initial: { year, month },
        minDate: { year: REVIEW_START_YEAR, month: 1 }, maxDate: { year: maxYear, month: maxMonth },
        onConfirm: value => select(value.year, value.month),
      }));
    } else {
      openPickList({
        container: page, title: '选择回顾年份', selected: year,
        items: Array.from({ length: maxYear - REVIEW_START_YEAR + 1 }, (_, i) =>
          ({ label: `${maxYear - i}年`, value: maxYear - i })),
        onPick: value => select(Number(value), month),
      });
    }
  };
  body.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!button || button.disabled) return;
    const selected = button.dataset.lrMode as ReviewPeriod['mode'] | undefined;
    if (selected && selected !== mode) { mode = selected; load(); }
    else if (button.hasAttribute('data-lr-retry')) load();
    else if (button.dataset.lrNote) openLifeNotePreview(Number(button.dataset.lrNote), button, true);
    else if (button.hasAttribute('data-lr-toggle')) {
      showAll = !showAll; limit = batchSize;
      render();
      content.querySelector<HTMLElement>('[data-lr-toggle]')?.focus({ preventScroll: true });
    } else if (button.hasAttribute('data-lr-more')) {
      const index = limit;
      limit += batchSize;
      render();
      content.querySelectorAll<HTMLElement>('[data-lr-note]')[index]?.focus();
    }
  });
  load();
  mountInsights(page);
}
