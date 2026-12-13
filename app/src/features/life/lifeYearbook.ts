import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import type { Keepsake } from '../../core/keepsake';
import { buildLifeYearbook, type LifeYearbook } from '../../core/lifeYearbook';
import { formatFenCny } from '../../core/money';
import { observeKeepsakes, setKeepsakeAmountsHidden } from '../../core/repo/keepsakeRepo';
import { openSubpage, registerSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { showToast } from '../shell/toast';
import { openKeepsakeDetail } from './keepsakeDetail';
import './lifeYearbook.css';

const chapters = {
  first: ['初次体验', 'ic-gift'],
  again: ['重温的心愿', 'ic-repeat'],
  diary: ['写下和拍下的日子', 'ic-book'],
  unknown: ['日期未知的体验', 'ic-cal'],
} as const;
type Chapter = keyof typeof chapters;
const initialRows = 4;

function cover(report: LifeYearbook): string {
  const { year, dayCount, monthlyDays, visitCount, wishCount, freeCount, diary, photoCount } = report;
  if (!dayCount) return `<section class="card yb-empty" data-yb-empty role="status">
    ${iconHtml('ic-book', 28)}<h3>${year} 年还没有可回顾的片段</h3></section>`;
  const peak = Math.max(...monthlyDays);
  const description = monthlyDays.map((n, i) => n ? `${i + 1} 月 ${n} 天` : '').filter(Boolean).join('、');
  const months = monthlyDays.map((n, i) => `<span aria-hidden="true">
    <b>${n || ''}</b><i style="height:${n ? Math.max(4, Math.round(n / peak * 38)) : 0}px"></i>${i ? i + 1 : '1月'}</span>`).join('');
  const figures = [
    visitCount ? `${wishCount} 个心愿 · ${visitCount} 次体验` : '', freeCount ? `${freeCount} 次免费` : '',
    diary.length ? `${diary.length} 条生活记录` : '', photoCount ? `${photoCount} 张照片` : '',
  ].filter(Boolean);
  return `<section class="card yb-cover" data-yb-summary>
    <h3><strong class="num">${year}</strong><span>有 ${dayCount} 天留下了回忆</span></h3>
    <div class="yb-months num" role="img" aria-label="每月记录天数，${description}">${months}</div>
    <p class="yb-counts">${figures.map(n => `<span>${n}</span>`).join('')}</p>
  </section>`;
}

function bills(report: LifeYearbook, hidden: boolean): string {
  if (!report.billCount) return '';
  const { expense, income, transfers, loans } = report.totals;
  const amount = (fen: number) => hidden ? '••••' : formatFenCny(fen);
  const figures = [
    expense !== null ? '净支出 ' + amount(expense) : '',
    income !== null ? '收入 ' + amount(income) : '',
    transfers ? `转账 ${transfers} 笔` : '',
    loans ? `借贷 ${loans} 笔` : '',
  ].filter(Boolean);
  return `<section class="card yb-bills" data-yb-bills>
    <div class="yb-heading">
      <h3>关联账单 · ${report.billCount} 笔</h3>
      <button data-yb-amounts aria-pressed="${!hidden}">
        <svg class="ic" aria-hidden="true"><use href="#ic-eye"/>${hidden ? '<path d="M4 4 20 20"/>' : ''}</svg>
        ${hidden ? '显示' : '隐藏'}账单金额
      </button>
    </div>
    <p class="num">${figures.map(f => `<span>${f}</span>`).join('')}</p>
    <p class="sub">按回忆发生年份统计，同一笔账只计一次。</p>
  </section>`;
}

function row(item: Keepsake, hidden: boolean): string {
  const { date, who, photos, mood } = item;
  const info = [
    date ? `${Number(date.slice(5, 7))} 月 ${Number(date.slice(8))} 日` : item.category,
    item.free ? '免费体验' : item.bills.length ? `关联 ${item.bills.length} 笔账单` : '',
    photos.length ? `${photos.length} 张照片` : mood,
  ].filter(Boolean);
  const text = !hidden && item.text && item.text !== item.title
    ? Array.from(item.text.slice(0, 240)).slice(0, 100).join('') : '';
  return `<button class="yb-row" data-yb-row="${esc(item.key)}">
    <span class="yb-meta">${esc(info.join(' · '))}</span>
    <strong>${esc(item.title)}</strong>
    ${who ? `<span class="yb-by">${esc(who)} 推荐</span>` : ''}
    ${text ? `<span class="yb-text">${esc(text)}${text.length < item.text.length ? '…' : ''}</span>` : ''}
    ${iconHtml('ic-right', 16)}
  </button>`;
}

function recurringHighlight({ firstDate, lastDate, times, title }: NonNullable<LifeYearbook['recurring']>) {
  const day = (when: string) => Number(when.slice(5, 7)) + ' 月 ' + Number(when.slice(8)) + ' 日';
  const span = firstDate === lastDate ? day(firstDate) : '从 ' + day(firstDate) + ' 到 ' + day(lastDate);
  return `${span}，你记下了 ${times} 次「${title}」的体验。`;
}

function chapter(report: LifeYearbook, id: Chapter, limit: number, hidden: boolean): string {
  const items = report[id];
  if (!items.length) return '';
  const [label, icon] = chapters[id];
  const note = id === 'unknown' ? `所有年份中未填实际日期的体验，不计入 ${report.year} 年。`
    : id === 'first' ? '以每个心愿最早有日期的体验为准。'
    : id === 'again' && report.recurring ? recurringHighlight(report.recurring)
    : id === 'diary' && report.topic ? `有 ${report.topic.days} 天，你写到了「${report.topic.tag}」。` : '';
  return `<section class="card yb-chapter" data-yb-chapter="${id}">
    <div class="yb-heading"><h3>${iconHtml(icon, 18)}${label}</h3><span class="sub">${items.length} ${id === 'diary' ? '条' : '次'}</span></div>
    ${note ? `<p class="sub">${esc(note)}</p>` : ''}
    ${items.slice(0, limit).map(item => row(item, hidden)).join('')}
    ${items.length > limit ? `<button data-yb-more="${id}">查看更多（剩余 ${items.length - limit} 条）</button>` : ''}
  </section>`;
}

function renderYearbook(el: HTMLElement, year: number) {
  let report: LifeYearbook | undefined;
  let hidden = true, saving = false;
  const limits: Partial<Record<Chapter, number>> = {};
  let subscription: { unsubscribe(): void } | undefined;
  el.closest('.subpage')!.addEventListener(SUBPAGE_CLOSE_EVENT, () => subscription?.unsubscribe(), { once: true });

  function render() {
    if (!report) return;
    const top = el.scrollTop;
    const focusAmount = el.querySelector('[data-yb-amounts]') === document.activeElement;
    const snapshot = report;
    el.innerHTML = cover(snapshot) + bills(snapshot, hidden) + (Object.keys(chapters) as Chapter[])
      .map(id => chapter(snapshot, id, limits[id] ?? initialRows, hidden)).join('');
    el.scrollTop = top;
    if (focusAmount) el.querySelector<HTMLElement>('[data-yb-amounts]')?.focus({ preventScroll: true });
  }

  function error() {
    report = undefined;
    el.innerHTML = '<div class="card yb-empty" role="alert">暂时无法读取年度报告<button class="chip" data-yb-retry>重试</button></div>';
  }

  function load() {
    subscription?.unsubscribe();
    el.innerHTML = '<p class="sub" role="status">正在整理这一年…</p>';
    subscription = observeKeepsakes().subscribe({
      next(data) {
        try {
          report = buildLifeYearbook(year, data);
          hidden = data.hideAmounts;
          render();
        } catch { error(); }
      },
      error,
    });
  }

  el.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest('button');
    if (!button || button.disabled) return;
    if (button.hasAttribute('data-yb-retry')) { load(); return; }
    if (!report) return;
    const id = button.closest<HTMLElement>('[data-yb-chapter]')?.dataset.ybChapter as Chapter | undefined;
    if (button.hasAttribute('data-yb-amounts')) {
      if (saving) return;
      saving = true;
      void setKeepsakeAmountsHidden(!hidden)
        .catch(() => showToast('金额显示设置保存失败，请重试'))
        .finally(() => { saving = false; });
    } else if (id && button.dataset.ybMore) {
      const index = limits[id] ?? initialRows;
      limits[id] = index + 16;
      render();
      el.querySelectorAll<HTMLElement>(`[data-yb-chapter="${id}"] [data-yb-row]`)[index]?.focus();
    } else if (id && button.dataset.ybRow) {
      const item = report[id].find(row => row.key === button.dataset.ybRow);
      if (item) openKeepsakeDetail(item);
    }
  });
  load();
}

export function openLifeYearbook(year: number): void {
  registerSubpage('sp-life-yearbook', { title: '年度人生报告', render: body => renderYearbook(body, year) });
  openSubpage('sp-life-yearbook');
}
