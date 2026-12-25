/**
 * 拾光 · 生活记录（features/life，PRD 4.14）
 * 一级页 page-life：日记、照片记录和习惯打卡统一按时间排序；照片 Blob 的 object URL
 * 统一回收。按月浏览；底部 #fab-life 始终提供 AI 对话入口。
 * 打卡时 checkHabit + addLifeNote 双写：打卡记录同时进首页时间线混排；
 * kind='habit' 的打卡记录用于重建连续天数，时间流由可操作的习惯卡呈现，避免重复展示。
 * 视觉结构与原型 index.html #page-life（L611-677）一致；数据一律经 lifeRepo。
 */
import './life.css';
import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { on } from '../../core/store';
import { formatFen, parseYuanToFen } from '../../core/money';
import { dayKey } from '../../core/repo/entryRepo';
import { ledgerEntriesInRange } from '../../core/repo/statsRepo';
import { getSetting } from '../../core/repo/settingsRepo';
import { summarizeLedgerEntries } from '../../core/ledgerQuery';
import {
  addAttachment, addHabit, addLifeNote, checkHabit, deleteAttachments, deleteHabit, getAttachment,
  habitStreak, isCheckedToday, listHabits, listLifeNotes, renameHabit,
  softDeleteLifeNote, purgeLifeNote, uncheckHabit, updateLifeNote, type NewLifeNote,
} from '../../core/repo/lifeRepo';
import { MAX_RECEIPT_BYTES } from '../../core/repo/entryAttachmentRepo';
import { registerPage } from '../shell/router';
import { openSheet, closeSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';
import { confirmDialog } from '../shell/dialog';
import type { Habit, LifeNote } from '../../core/types';
import { openLifeComposer } from './lifeComposer';
import { openLifeChat, preloadLifeChat } from './lifeChatLazy';
import { openLifeLists } from './lifeLists';
import { groupAssistantPlans } from '../../core/assistantPlanGroups';
import { listAssistantPlans, observeAssistantPlans, type AssistantPlan } from '../../core/repo/assistantActionRepo';
import { renderLifeRevisits } from './lifeExtras';
import './lifeAi.css';
import { openMonthWheel } from '../../shared/dateTimeWheel';

/** 抽屉监听器控制：#sheet 为复用容器，重开前必须废止上一次绑定 */
let sheetAbort: AbortController | undefined;

function sheetSignal(): AbortSignal {
  sheetAbort?.abort();
  sheetAbort = new AbortController();
  return sheetAbort.signal;
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const MOODS = ['开心', '平静', '充实', '疲惫', '难过'];

/** 卡片日期行：今天 · 8月7日 / 8月6日 · 周四 */
function lnDate(ts: number): string {
  const d = new Date(ts);
  const label = `${d.getMonth() + 1}月${d.getDate()}日`;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (ts >= today.getTime()) return `今天 · ${label}`;
  if (ts >= today.getTime() - 86400000) return `昨天 · ${label}`;
  return `${label} · 周${WEEK[d.getDay()]}`;
}

function hm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/* ── 页面状态（一级页常驻 DOM，模块级持有） ── */
let root: HTMLElement | undefined;
/** 浏览月份（当月 1 日 0 点） */
let viewMonth = startOfMonth(Date.now());
/** 本轮渲染创建的照片 object URL（下一轮渲染前统一 revoke） */
let photoUrls: string[] = [];
/** 最近一次渲染的记录 / 习惯（点击回取） */
let notes: LifeNote[] = [];
let habits: Habit[] = [];
let refreshVersion = 0;
let plansSub: { unsubscribe(): void } | undefined;

function paintListBadge(el: HTMLElement, rows: readonly AssistantPlan[]): void {
  const button = el.querySelector<HTMLButtonElement>('[data-life-lists]');
  if (!button) return;
  const badge = button.querySelector<HTMLElement>('[data-list-due]')!;
  const { counts } = groupAssistantPlans(rows, dayKey(Date.now()));
  const due = counts.today + counts.overdue;
  badge.hidden = !due;
  badge.textContent = due > 99 ? '99+' : due ? String(due) : '';
  button.toggleAttribute('data-has-plans', counts.all > 0);
  const summary = [
    counts.today && `今天 ${counts.today}`, counts.overdue && `已过期 ${counts.overdue}`,
    counts.upcoming && `近期 ${counts.upcoming}`, counts.undated && `未定日期 ${counts.undated}`,
  ].filter(Boolean).join('，');
  button.setAttribute('aria-label', summary ? '待办与心愿，' + summary : '待办与心愿');
  button.title = summary || '待办与心愿';
}

function startOfMonth(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function endOfMonth(monthStart: number): number {
  const d = new Date(monthStart);
  return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() - 1;
}

let editionReady: Promise<typeof import('./lifeEdition')> | undefined;
function openLazyLifeEdition(): void {
  editionReady ??= import('./lifeEdition').then((mod) => {
    mod.initLifeEdition();
    return mod;
  }).catch((err) => {
    editionReady = undefined;
    throw err;
  });
  void editionReady.then((mod) => mod.openLifeEdition());
}

/** 注册生活一级页（覆盖 page-life 占位），main.ts 调用一次 */
export function initLife(): void {
  // 底部对话入口（shell 挂载，mountShell 先于本函数）：直接绑定，
  // shell 不感知 life 模块；节点常驻，一次绑定永久有效
  document.getElementById('fab-life')?.addEventListener('click', () => { void openLifeChat(); });

  registerPage('page-life', {
    render(el) {
      root = el;
      el.innerHTML = `
        <header class="page-head lf-header">
          <div class="lf-heading">
            <h2 class="brand sm">拾光</h2>
            <p class="lf-tagline">拾起生活的点点滴滴</p>
          </div>
          <div class="lf-month-nav" aria-label="浏览月份">
            <button id="lf-prev" aria-label="查看上一月">${iconHtml('ic-left', 16)}</button>
            <button id="lf-month" aria-label="选择拾光月份" aria-haspopup="dialog" title="点击选择月份"><span id="lf-sub"></span></button>
            <button id="lf-next" aria-label="查看下一月">${iconHtml('ic-right', 16)}</button>
          </div>
        </header>
        <div class="lf-tools" aria-label="拾光工具">
          <button data-life-capture>${iconHtml('ic-pen', 19)}<span>快速记录</span></button>
          <button data-life-edition>${iconHtml('ic-book', 19)}<span>拾光周刊</span></button>
          <button data-life-review>${iconHtml('ic-chart', 19)}<span>生活回顾</span></button>
          <button data-life-lists aria-label="待办与心愿"><span class="lf-list-icon">${iconHtml('ic-cal', 19)}<small data-list-due aria-hidden="true" hidden></small></span><span>待办·心愿</span></button>
        </div>
        <div id="lf-revisits"></div>
        <p class="sub" id="lf-today-sum" style="padding:0 4px 12px"></p>
        <div id="lf-feed"></div>
        <button class="lf-more-records" id="lf-types" data-life-types>照片与习惯 ${iconHtml('ic-right', 14)}</button>`;

      el.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('[data-life-capture]')) { void openLifeComposer(); return; }
        if (target.closest('[data-life-chat]')) { void openLifeChat(); return; }
        if (target.closest('[data-life-review]')) { void import('./lifeReview').then((m) => m.openLifeReview(viewMonth)); return; }
        if (target.closest('[data-life-edition]')) { openLazyLifeEdition(); return; }
        const lists = target.closest('[data-life-lists]');
        if (lists) { openLifeLists(lists.hasAttribute('data-has-plans')); return; }
        if (target.closest('#lf-prev')) { shiftMonth(-1); return; }
        if (target.closest('#lf-next')) { shiftMonth(1); return; }
        if (target.closest('#lf-month')) {
          const date = new Date(viewMonth);
          const now = new Date();
          document.body.appendChild(openMonthWheel({
            title: '选择拾光月份',
            initial: { year: date.getFullYear(), month: date.getMonth() + 1 },
            maxDate: { year: now.getFullYear(), month: now.getMonth() + 1 },
            onConfirm(result) {
              viewMonth = new Date(result.year, result.month - 1, 1).getTime();
              void refresh();
            },
          }));
          return;
        }
        if (target.closest('[data-life-types]')) { openTypeSheet(); return; }
        const check = target.closest<HTMLElement>('[data-check]');
        if (check) {
          const habit = habits.find((h) => h.id === Number(check.dataset.check));
          if (habit) void toggleCheck(habit);
          return;
        }
        const habitCard = target.closest<HTMLElement>('[data-habit]');
        if (habitCard) {
          const habit = habits.find((h) => h.id === Number(habitCard.dataset.habit));
          if (habit) openHabitEdit(habit);
          return;
        }
        const noteCard = target.closest<HTMLElement>('[data-note]');
        if (noteCard) {
          const note = notes.find((n) => n.id === Number(noteCard.dataset.note));
          if (note?.kind === 'habit') {
            const habit = habits.find(h => h.id === note.habitId);
            if (habit) openHabitEdit(habit);
          } else if (note) void openLifeComposer({ noteId: note.id });
        }
      });
      el.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const actionable = (event.target as HTMLElement).closest<HTMLElement>('[data-note], [data-habit]');
        if (!actionable || event.target instanceof HTMLButtonElement) return;
        event.preventDefault();
        actionable.click();
      });
      plansSub?.unsubscribe();
      plansSub = observeAssistantPlans().subscribe({
        next: (rows) => { if (el.isConnected) paintListBadge(el, rows); },
        error: () => { if (el.isConnected) paintListBadge(el, []); },
      });
    },
    onShow() { needsRefresh = false; void preloadLifeChat().catch(() => {}); void refresh(); },
    onReveal() { if (needsRefresh) { needsRefresh = false; void refresh(); } },
  });

  // 记录/账单变化时仅当前页可见才立即刷新，后台仅标脏，避免每记一笔就重建全部生活照片 URL
  for (const ev of ['life-changed', 'entries-changed'] as const) {
    on(ev, () => {
      if (!root?.isConnected) return;
      if (root.classList.contains('is-active')) void refresh();
      else needsRefresh = true;
    });
  }
}

let needsRefresh = false;
let pendingFocusNoteId: number | undefined;

function shiftMonth(delta: number): void {
  const d = new Date(viewMonth);
  viewMonth = new Date(d.getFullYear(), d.getMonth() + delta, 1).getTime();
  if (viewMonth > startOfMonth(Date.now())) viewMonth = startOfMonth(Date.now());
  void refresh();
}

/** 搜索命中生活记录时定位：切到记录所在月份，若「拾光」页尚未渲染则挂起，待渲染完成后滚动并高亮。 */
export function focusLifeRecord(noteId: number, occurredAt: number): void {
  viewMonth = startOfMonth(occurredAt);
  pendingFocusNoteId = noteId;
  if (root?.isConnected && root.classList.contains('is-active')) {
    void refresh();
  }
}

async function refresh(): Promise<void> {
  const version = ++refreshVersion;
  const el = root;
  if (!el?.isConnected) return;
  const isCurrent = viewMonth === startOfMonth(Date.now());
  const from = viewMonth;
  const to = endOfMonth(viewMonth);

  const [monthNotes, habitList, planRows] = await Promise.all([
    listLifeNotes({ from, to }),
    listHabits(),
    listAssistantPlans().catch(() => [] as AssistantPlan[]),
  ]);
  if (!el.isConnected || version !== refreshVersion) return;
  paintListBadge(el, planRows);
  habits = habitList;
  notes = monthNotes.filter(n => n.kind !== 'habit' || !isCurrent
    || dayKey(n.occurredAt) !== dayKey(Date.now()) || !habits.some(h => h.id === n.habitId));

  el.querySelector('#lf-sub')!.textContent = `${new Date(viewMonth).getFullYear()}年${new Date(viewMonth).getMonth() + 1}月`;
  await renderLifeRevisits(el.querySelector<HTMLElement>('#lf-revisits')!, isCurrent, () => version === refreshVersion);
  if (!el.isConnected || version !== refreshVersion) return;
  el.querySelector<HTMLButtonElement>('#lf-next')!.disabled = isCurrent;

  /* 今日支出摘要（仅当月视图） */
  const sumEl = el.querySelector<HTMLElement>('#lf-today-sum')!;
  if (isCurrent) {
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
    const countAsIncome = await getSetting('reimburse.countAsIncome');
    const todays = (await ledgerEntriesInRange(dayStart.getTime(), dayEnd.getTime(), countAsIncome))
      .filter((entry) => entry.type === 'expense');
    if (!el.isConnected || version !== refreshVersion) return;
    const total = summarizeLedgerEntries(todays, {
      reimburseMode: countAsIncome ? 'income' : 'offset',
    }).expense;
    sumEl.hidden = !todays.length;
    sumEl.textContent = todays.length ? `今天共花了 ¥${formatFen(total)} · ${todays.length} 笔` : '';
  } else {
    sumEl.hidden = true;
  }

  /* 习惯、日记、照片统一进入同一个时间流。 */
  const streaks = await Promise.all(habits.map(h => habitStreak(h.id)));
  if (!el.isConnected || version !== refreshVersion) return;
  const habitItems: { at: number; html: string }[] = [];
  if (isCurrent && habits.length) {
    const dotFrom = new Date(); dotFrom.setHours(0, 0, 0, 0);
    dotFrom.setDate(dotFrom.getDate() - 6);
    const habitNotes = await listLifeNotes({ kind: 'habit', from: dotFrom.getTime() });
    if (!el.isConnected || version !== refreshVersion) return;
    const cards = await Promise.all(habits.map(async (h, i) => {
      const checkedDays = new Set(habitNotes.filter((n) => n.habitId === h.id).map((n) => dayKey(n.occurredAt)));
      const todayNote = habitNotes.find((n) => n.habitId === h.id && dayKey(n.occurredAt) === dayKey(Date.now()));
      const checked = await isCheckedToday(h.id);
      const dots = Array.from({ length: 7 }, (_, k) => {
        const d = new Date(dotFrom.getTime()); d.setDate(d.getDate() + k);
        return `<span${checkedDays.has(dayKey(d.getTime())) ? ' class="done"' : ''}></span>`;
      }).join('');
      return { at: todayNote?.occurredAt ?? Date.now() - i, html: `
        <section class="card habit" data-habit="${h.id}" role="button" tabindex="0" aria-label="习惯：${esc(h.name)}">
          <span class="e-ic life">${iconHtml('ic-pulse')}</span>
          <div>
            <p class="e-title">${esc(h.name)}</p>
            <p class="e-meta">已连续 ${streaks[i]} 天 · ${checked ? `今天 ${todayNote ? hm(todayNote.occurredAt) : ''} 完成` : '今天还没打卡'}</p>
          </div>
          <div class="streak" aria-label="近 7 天打卡">${dots}</div>
          <button class="lf-check${checked ? ' on' : ''}" data-check="${h.id}">${checked ? '已打卡' : '打卡'}</button>
        </section>` };
    }));
    if (!el.isConnected || version !== refreshVersion) return;
    habitItems.push(...cards);
  }

  /* 时间线（日记 + 照片 + 习惯） */
  const feed = el.querySelector<HTMLElement>('#lf-feed')!;
  const nextPhotoUrls: string[] = [];
  const noteItems = await Promise.all(notes.map(async (n) => {
    if (n.kind === 'habit') {
      const exists = habits.some(h => h.id === n.habitId);
      return {at:n.occurredAt, html:`<article class="card habit-history" data-note="${n.id}"${exists ? ' role="button" tabindex="0"' : ''}>
        <p class="ln-date">${lnDate(n.occurredAt)} · ${hm(n.occurredAt)}</p>
        <h3 class="ln-title">${esc(n.title ?? '习惯打卡')}</h3><p class="sub">已完成打卡</p></article>`};
    }
    if (n.kind === 'photo' || n.photoRefs?.length) {
      const photos = await Promise.all((n.photoRefs ?? []).map((id) => getAttachment(id)));
      const imgs = photos.filter((p) => !!p).map((p) => {
        const url = URL.createObjectURL(p.blob);
        nextPhotoUrls.push(url);
        return `<img class="photo" src="${url}" alt="${esc(p.name ?? '照片')}">`;
      }).join('');
      return { at: n.occurredAt, html: `
        <article class="card" data-note="${n.id}" role="button" tabindex="0">
          <p class="ln-date">${lnDate(n.occurredAt)}</p>
          ${n.title ? `<h3 class="ln-title">${esc(n.title)}</h3>` : ''}
          <div class="photo-row">${imgs}</div>
          ${n.body ? `<p class="ln-body sm">${esc(n.body)}</p>` : ''}
        </article>` };
    }
    const tags = [
      n.mood ? `<span class="chip tag">心情 · ${esc(n.mood)}</span>` : '',
      ...(n.tags ?? []).map((t) => `<span class="chip tag">${esc(t)}</span>`),
      n.linkedAmount ? `<span class="chip tag num">关联支出 ¥${formatFen(n.linkedAmount)}</span>` : '',
    ].join('');
    return { at: n.occurredAt, html: `
      <article class="card" data-note="${n.id}" role="button" tabindex="0">
        <p class="ln-date">${lnDate(n.occurredAt)}</p>
        ${n.title ? `<h3 class="ln-title">${esc(n.title)}</h3>` : ''}
        ${n.body ? `<p class="ln-body">${esc(n.body)}</p>` : ''}
        ${tags ? `<p class="ln-tags">${tags}</p>` : ''}
      </article>` };
  }));
  if (!el.isConnected || version !== refreshVersion) {
    nextPhotoUrls.forEach(url => URL.revokeObjectURL(url));
    return;
  }
  photoUrls.forEach(url => URL.revokeObjectURL(url));
  photoUrls = nextPhotoUrls;
  const timeline = [...habitItems, ...noteItems].sort((a, b) => b.at - a.at);
  const fab = document.getElementById('fab-life');
  if (fab) fab.hidden = !el.classList.contains('is-active');
  if (!timeline.length) {
    feed.innerHTML = `<section class="lf-quiet-empty"><span class="life-chat-mark" aria-hidden="true">✦</span><h3>${new Date(viewMonth).getMonth() + 1}月还没有留下片段</h3><p>不用补写，想记的时候再来</p></section>`;
    return;
  }
  feed.innerHTML = timeline.map((item) => item.html).join('');
  if (pendingFocusNoteId != null) {
    const targetId = pendingFocusNoteId;
    pendingFocusNoteId = undefined;
    const card = el.querySelector<HTMLElement>(`[data-note="${targetId}"]`);
    if (card) {
      card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      card.classList.add('lf-focus');
      setTimeout(() => card.classList.remove('lf-focus'), 1600);
    }
  }
}

/* ── 习惯打卡 ─────────────────── */

/** 打卡 / 取消打卡（checkHabit + kind='habit' 记录双写，时间线可混排） */
async function toggleCheck(habit: Habit): Promise<void> {
  const checked = await isCheckedToday(habit.id);
  if (checked) {
    await uncheckHabit(habit.id, dayKey(Date.now()));
    // 连带移除今天的打卡记录（软删后物理清除，不留回收站噪音）
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const todayNotes = await listLifeNotes({ kind: 'habit', from: dayStart.getTime() });
    for (const n of todayNotes.filter((x) => x.habitId === habit.id)) {
      await softDeleteLifeNote(n.id);
      await purgeLifeNote(n.id);
    }
    showToast(`已取消「${habit.name}」今天的打卡`);
  } else {
    await checkHabit(habit.id);
    await addLifeNote({ kind: 'habit', habitId: habit.id, title: `${habit.name} 打卡`, occurredAt: Date.now() });
    const streak = await habitStreak(habit.id);
    showToast(`「${habit.name}」已打卡 · 连续 ${streak} 天`);
  }
}

/* ── 抽屉：类型选择 / 日记 / 照片 / 习惯 ── */

/** 生活页主操作：选择记录类型 */
function openTypeSheet(): void {
  openSheet({
    ariaLabel: '写一条生活记录',
    onClose: () => sheetAbort?.abort(),
    render(el) {
      el.innerHTML = `
        <div class="lf-sheet-head">
          <p class="sheet-title">写一条生活记录</p>
          <button class="icon-btn" data-act="close" aria-label="关闭">${iconHtml('ic-close')}</button>
        </div>
        <div class="card list" style="margin-top:6px">
          <button class="row lf-type-row" data-type="diary"><span class="e-ic life">${iconHtml('ic-pen', 18)}</span><div class="e-main"><p class="e-title">写日记</p><p class="e-meta">标题、正文、心情、标签，可关联今天的支出</p></div></button>
          <button class="row lf-type-row" data-type="photo"><span class="e-ic life">${iconHtml('ic-camera', 18)}</span><div class="e-main"><p class="e-title">记照片</p><p class="e-meta">选几张照片，配一句话</p></div></button>
          <button class="row lf-type-row" data-type="habit"><span class="e-ic life">${iconHtml('ic-pulse', 18)}</span><div class="e-main"><p class="e-title">新建习惯</p><p class="e-meta">每天打卡，累计连续天数</p></div></button>
        </div>`;
      el.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('[data-act="close"]')) { closeSheet(); return; }
        const type = target.closest<HTMLElement>('[data-type]')?.dataset.type;
        if (type === 'diary') openNoteForm('diary');
        else if (type === 'photo') openNoteForm('photo');
        else if (type === 'habit') openHabitForm();
      }, { signal: sheetSignal() });
    },
  });
}

/** 日记 / 照片的新建与编辑（edit 传入原记录） */
function openNoteForm(kind: 'diary' | 'photo', edit?: LifeNote): void {
  let mood = edit?.mood ?? '';
  /** 新选择的照片文件（仅照片新建；编辑不支持改图，记录在遗留事项） */
  const files: File[] = [];
  const previews: string[] = [];

  openSheet({
    ariaLabel: kind === 'diary' ? '写日记' : '记照片',
    onClose: () => {
      sheetAbort?.abort();
      for (const u of previews) URL.revokeObjectURL(u);
    },
    render(el) {
      el.innerHTML = `
        <div class="lf-sheet-head">
          <p class="sheet-title">${edit ? '编辑' : ''}${kind === 'diary' ? '日记' : '照片记录'}</p>
          <button class="icon-btn" data-act="close" aria-label="关闭">${iconHtml('ic-close')}</button>
        </div>
        <div class="sheet-scroll">
          <div class="field"><span>标题</span><input class="note" id="lf-title" maxlength="30" placeholder="${kind === 'diary' ? '如 立秋后的第一场雨' : '如 傍晚的晚霞（可不填）'}" value="${esc(edit?.title ?? '')}" style="margin-bottom:0;flex:1"></div>
          ${kind === 'photo' && !edit ? `
          <p class="tiny" style="padding:6px 0 0">选择照片（可多张）</p>
          <div class="lf-photo-grid" id="lf-photos"><button class="lf-photo-add" data-act="pick" aria-label="添加照片">${iconHtml('ic-plus', 20)}</button></div>
          <input type="file" id="lf-file" accept="image/*" multiple hidden>` : ''}
          <p class="tiny" style="padding:6px 0 4px">${kind === 'diary' ? '正文' : '配一句话'}</p>
          <textarea class="note" id="lf-body" placeholder="${kind === 'diary' ? '今天发生了什么…' : '这一刻想说点什么…'}">${esc(edit?.body ?? '')}</textarea>
          ${kind === 'diary' ? `
          <div class="field"><span>心情</span>
            <div class="chip-group" id="lf-mood">
              ${MOODS.map((m) => `<button class="chip${m === mood ? ' active' : ''}" data-mood="${m}">${m}</button>`).join('')}
            </div>
          </div>
          <div class="field"><span>标签</span><input class="note" id="lf-tags" placeholder="逗号分隔，如 下雨,散步" value="${esc((edit?.tags ?? []).join(','))}" style="margin-bottom:0;flex:1"></div>
          <div class="field"><span>关联当日支出</span><input class="note num" id="lf-amt" inputmode="decimal" placeholder="如 20（可不填）" value="${edit?.linkedAmount ? formatFen(edit.linkedAmount).replace(/,/g, '') : ''}" style="margin-bottom:0;width:120px;text-align:right"></div>` : ''}
          <button class="btn primary" data-act="save" style="margin-top:14px">${edit ? '保存修改' : '记下来'}</button>
          ${edit ? '<button class="btn ghost" data-act="del" style="margin-top:10px;color:var(--over)">删除这条记录</button>' : ''}
        </div>`;

      el.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const moodChip = target.closest<HTMLElement>('[data-mood]');
        if (moodChip) {
          mood = mood === moodChip.dataset.mood ? '' : moodChip.dataset.mood!;
          for (const c of el.querySelectorAll<HTMLElement>('[data-mood]')) c.classList.toggle('active', c.dataset.mood === mood);
          return;
        }
        const act = target.closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'close') closeSheet();
        else if (act === 'pick') el.querySelector<HTMLInputElement>('#lf-file')!.click();
        else if (act === 'save') void save();
        else if (act === 'del' && edit) void remove(edit);
      }, { signal: sheetSignal() });

      el.querySelector('#lf-file')?.addEventListener('change', (e) => {
        const input = e.target as HTMLInputElement;
        let skipped = 0;
        for (const f of input.files ?? []) {
          if (f.size <= 0 || f.size > MAX_RECEIPT_BYTES) {
            skipped += 1;
            continue;
          }
          files.push(f);
          const url = URL.createObjectURL(f);
          previews.push(url);
          el.querySelector('#lf-photos')!.insertAdjacentHTML('afterbegin', `<img src="${url}" alt="${esc(f.name)}">`);
        }
        if (skipped > 0) showToast('已跳过空文件或超过 10 MB 的照片');
        input.value = '';
      });

      let saving = false;
      async function save(): Promise<void> {
        if (saving) return;
        const title = el.querySelector<HTMLInputElement>('#lf-title')!.value.trim();
        const body = el.querySelector<HTMLTextAreaElement>('#lf-body')!.value.trim();
        const patch: Partial<NewLifeNote> = { title: title || undefined, body: body || undefined };
        if (kind === 'diary') {
          const tagsRaw = el.querySelector<HTMLInputElement>('#lf-tags')!.value.trim();
          patch.tags = tagsRaw ? tagsRaw.split(/[,，]/).map((t) => t.trim()).filter(Boolean) : undefined;
          patch.mood = mood || undefined;
          const amtRaw = el.querySelector<HTMLInputElement>('#lf-amt')!.value.trim();
          try {
            patch.linkedAmount = amtRaw ? parseYuanToFen(amtRaw) : undefined;
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err));
            return;
          }
          if (!title && !body) { showToast('写点什么再记下来吧'); return; }
        }
        if (kind === 'photo' && !edit && !files.length) {
          showToast('先选几张照片');
          return;
        }
        saving = true;
        const saveBtn = el.querySelector<HTMLButtonElement>('[data-act="save"]');
        if (saveBtn) saveBtn.disabled = true;
        const refs: number[] = [];
        try {
          if (edit) {
            await updateLifeNote(edit.id, patch);
            closeSheet();
            showToast('已保存修改');
            return;
          }
          if (kind === 'photo') {
            for (const f of files) refs.push(await addAttachment(f, f.name));
            await addLifeNote({ kind: 'photo', ...patch, photoRefs: refs, occurredAt: Date.now() });
          } else {
            await addLifeNote({ kind: 'diary', ...patch, occurredAt: Date.now() });
          }
          closeSheet();
          showToast(kind === 'photo' ? '照片已记下 · 也会出现在首页时间线' : '日记已记下 · 也会出现在首页时间线');
        } catch (err) {
          if (refs.length) await deleteAttachments(refs).catch(() => {});
          showToast(err instanceof Error ? err.message : '保存失败，请稍后重试');
        } finally {
          saving = false;
          if (saveBtn) saveBtn.disabled = false;
        }
      }
    },
  });
}

/** 删除记录（软删进回收站，30 天可恢复） */
async function remove(note: LifeNote): Promise<void> {
  const ok = await confirmDialog({
    title: `删除「${note.title || (note.kind === 'photo' ? '照片记录' : '日记')}」？`,
    message: '移入回收站，30 天内可恢复。',
    okText: '删除',
    danger: true,
  });
  if (!ok) return;
  await softDeleteLifeNote(note.id);
  closeSheet();
  showToast('已删除 · 可在回收站找回');
}

/** 新建习惯 */
function openHabitForm(): void {
  openSheet({
    ariaLabel: '新建习惯',
    onClose: () => sheetAbort?.abort(),
    render(el) {
      el.innerHTML = `
        <div class="lf-sheet-head">
          <p class="sheet-title">新建习惯</p>
          <button class="icon-btn" data-act="close" aria-label="关闭">${iconHtml('ic-close')}</button>
        </div>
        <div class="sheet-scroll">
          <div class="field"><span>名称</span><input class="note" id="lf-hname" maxlength="12" placeholder="如 晨跑打卡" style="margin-bottom:0;flex:1"></div>
          <p class="tiny" style="padding:6px 0 0">打卡进度显示在习惯卡上</p>
          <button class="btn primary" data-act="save" style="margin-top:14px">创建</button>
        </div>`;
      el.addEventListener('click', (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'close') closeSheet();
        else if (act === 'save') {
          const name = el.querySelector<HTMLInputElement>('#lf-hname')!.value.trim();
          if (!name) { showToast('请填写习惯名称'); return; }
          void addHabit(name).then(() => { closeSheet(); showToast(`习惯「${name}」已创建 · 今天就打个卡吧`); });
        }
      }, { signal: sheetSignal() });
    },
  });
}

/** 编辑习惯：改名 / 删除 */
function openHabitEdit(habit: Habit): void {
  openSheet({
    ariaLabel: `编辑习惯：${habit.name}`,
    onClose: () => sheetAbort?.abort(),
    render(el) {
      el.innerHTML = `
        <div class="lf-sheet-head">
          <p class="sheet-title">编辑习惯「${esc(habit.name)}」</p>
          <button class="icon-btn" data-act="close" aria-label="关闭">${iconHtml('ic-close')}</button>
        </div>
        <div class="sheet-scroll">
          <div class="field"><span>名称</span><input class="note" id="lf-hname" maxlength="12" value="${esc(habit.name)}" style="margin-bottom:0;flex:1"></div>
          <button class="btn primary" data-act="save" style="margin-top:14px">保存修改</button>
          <button class="btn ghost" data-act="del" style="margin-top:10px;color:var(--over)">删除习惯</button>
          <p class="tiny" style="text-align:center;margin-top:10px">删除将同时清空打卡记录</p>
        </div>`;
      el.addEventListener('click', (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'close') closeSheet();
        else if (act === 'save') {
          const name = el.querySelector<HTMLInputElement>('#lf-hname')!.value.trim();
          if (!name) { showToast('请填写习惯名称'); return; }
          void renameHabit(habit.id, name).then(() => { closeSheet(); showToast('已保存修改'); });
        } else if (act === 'del') {
          void confirmDialog({
            title: `删除习惯「${habit.name}」？`,
            message: '同时清空打卡记录，不可恢复。',
            okText: '删除',
            danger: true,
          }).then(async (ok) => {
            if (!ok) return;
            await deleteHabit(habit.id);
            closeSheet();
            showToast(`已删除习惯「${habit.name}」`);
          });
        }
      }, { signal: sheetSignal() });
    },
  });
}
