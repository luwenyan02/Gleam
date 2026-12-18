import './wishes.css';
import './assistantPlans.css';
import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import {
  PLAN_FILTERS, classifyPlanBucket, formatPlanDate, groupAssistantPlans,
  type PlanBucket, type PlanFilter,
} from '../../core/assistantPlanGroups';
import {
  MANUAL_PLAN_SESSION, commitAction, observeAssistantPlans, undoAction,
  type ActionReceipt, type AssistantPlan,
} from '../../core/repo/assistantActionRepo';
import { dayKey } from '../../core/repo/entryRepo';
import { openDateWheel } from '../../shared/dateTimeWheel';
import { confirmDialog } from '../shell/dialog';
import { openSubpage, registerSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { closeSheet, openSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';

interface PlanDraftState {
  title: string;
  date: string;
  note: string;
}

const EMPTY_LABELS: Record<PlanFilter, string> = {
  all: '还没有安排',
  today: '今天还没有安排',
  upcoming: '近期还没有安排',
  undated: '没有未定日期的安排',
  overdue: '没有已过期的安排',
};

export function openPlans(): void {
  registerSubpage('sp-plans', { title: '我的安排', render: renderPlans });
  openSubpage('sp-plans');
}

function renderPlanRow(plan: AssistantPlan, today: string, bucket: PlanBucket): string {
  const metaParts = [
    formatPlanDate(plan.date, today),
    plan.sessionKey !== MANUAL_PLAN_SESSION ? '来自聊天' : '',
    plan.note ? plan.note.replace(/\s+/g, ' ').trim() : '',
  ].filter(Boolean);
  return `<div class="ws-row">
    <button data-plan-edit="${esc(plan.id)}">
      <span class="pl-icon pl-icon-${bucket}">${iconHtml('ic-cal', 20)}</span>
      <span class="ws-copy"><strong>${esc(plan.title)}</strong><small>${esc(metaParts.join(' · '))}</small></span>
      ${iconHtml('ic-right', 16)}
    </button>
  </div>`;
}

function openPlanEditor(options: {
  plan?: AssistantPlan;
  draftState?: { draft?: PlanDraftState };
  onSaved?: (savedTitle: string, targetDate: string) => void;
  onDeleted?: (receipt: ActionReceipt) => void;
}): void {
  const { plan, draftState, onSaved, onDeleted } = options;
  let title = plan?.title ?? draftState?.draft?.title ?? '';
  let date = plan?.date ?? draftState?.draft?.date ?? '';
  let note = plan?.note ?? draftState?.draft?.note ?? '';
  let discard = false;
  let busy = false;
  let closed = false;

  openSheet({
    ariaLabel: plan ? '编辑安排' : '新建安排',
    onClose() {
      closed = true;
      if (!plan && draftState) {
        draftState.draft = discard ? undefined : { title, date, note };
      }
    },
    render(el) {
      el.innerHTML = `
        <div class="sheet-head">
          <h3>${plan ? '编辑安排' : '新建安排'}</h3>
          <button type="button" data-plan-close class="icon-btn" aria-label="关闭">${iconHtml('ic-close', 18)}</button>
        </div>
        <div class="sheet-scroll ws-form pl-form">
          <label>安排标题
            <input class="ws-input" data-plan-title maxlength="160" placeholder="如 周六整理书架、阅读计划" value="${esc(title)}">
          </label>
          <div class="field">
            <span>安排日期</span>
            <div class="pl-date-actions">
              <button type="button" class="pick-trigger" data-plan-date>${esc(date || '暂不填写')}</button>
              <button type="button" class="ws-action" data-plan-clear${date ? '' : ' hidden'}>清除</button>
            </div>
          </div>
          <label>安排内容
            <textarea class="ws-input" data-plan-note maxlength="10000" rows="4" placeholder="补充细节、步骤或注意事项（选填）">${esc(note)}</textarea>
          </label>
        </div>
        <div class="pl-editor-footer">
          <p class="sub">保存在本机，不计入已发生的记录</p>
          <button type="button" class="btn primary" data-plan-save>${plan ? '保存修改' : '确认保存'}</button>
          ${plan ? '<button type="button" class="ws-delete" data-plan-remove>删除这份安排</button>' : ''}
        </div>`;

      const titleInput = el.querySelector<HTMLInputElement>('[data-plan-title]')!;
      const dateBtn = el.querySelector<HTMLButtonElement>('[data-plan-date]')!;
      const clearBtn = el.querySelector<HTMLButtonElement>('[data-plan-clear]')!;
      const noteInput = el.querySelector<HTMLTextAreaElement>('[data-plan-note]')!;
      const saveBtn = el.querySelector<HTMLButtonElement>('[data-plan-save]')!;
      const removeBtn = el.querySelector<HTMLButtonElement>('[data-plan-remove]');

      function syncState(): void {
        saveBtn.disabled = busy || !title.trim();
        dateBtn.textContent = date || '暂不填写';
        clearBtn.hidden = !date;
      }

      syncState();
      if (!plan) {
        requestAnimationFrame(() => {
          if (titleInput.isConnected && !el.inert) titleInput.focus({ preventScroll: true });
        });
      }

      el.querySelector<HTMLButtonElement>('[data-plan-close]')!.onclick = () => {
        discard = true;
        closeSheet();
      };

      titleInput.oninput = () => {
        title = titleInput.value;
        syncState();
      };
      noteInput.oninput = () => {
        note = noteInput.value;
      };
      titleInput.onkeydown = (e) => {
        if (!e.isComposing && e.key === 'Enter') {
          e.preventDefault();
          saveBtn.click();
        }
      };

      dateBtn.onclick = () => {
        if (busy) return;
        const [year, month, day] = (date || dayKey(Date.now())).split('-').map(Number);
        document.body.appendChild(openDateWheel({
          initial: { year, month, day },
          onConfirm(d) {
            if (closed) return;
            date = dayKey(new Date(d.year, d.month - 1, d.day).getTime());
            syncState();
          },
        }));
      };

      clearBtn.onclick = () => {
        if (busy) return;
        date = '';
        syncState();
        dateBtn.focus({ preventScroll: true });
      };

      saveBtn.onclick = async () => {
        if (busy || !title.trim()) return;
        busy = true;
        syncState();
        try {
          const receipt = await commitAction({
            kind: 'plan',
            title,
            date,
            note,
            sessionKey: plan?.sessionKey ?? MANUAL_PLAN_SESSION,
            original: plan,
          });
          discard = true;
          onSaved?.(title.trim(), date);
          if (!closed && saveBtn.isConnected && !el.inert) closeSheet();
          showToast(receipt.message);
        } catch (err) {
          busy = false;
          syncState();
          showToast(err instanceof Error ? err.message : '没有保存，请重试');
        }
      };

      if (removeBtn && plan) {
        removeBtn.onclick = async () => {
          if (busy) return;
          const ok = await confirmDialog({
            title: '删除这份安排？',
            message: plan.title,
            okText: '删除',
            danger: true,
          });
          if (!ok || closed) return;
          busy = true;
          syncState();
          try {
            const receipt = await commitAction({ kind: 'removePlan', original: plan });
            discard = true;
            if (!closed && removeBtn.isConnected && !el.inert) closeSheet();
            onDeleted?.(receipt);
          } catch (err) {
            busy = false;
            syncState();
            showToast(err instanceof Error ? err.message : '删除失败，请重试');
          }
        };
      }
    },
  });
}

function renderPlans(body: HTMLElement): void {
  const page = body.closest<HTMLElement>('.subpage')!;
  const head = page.querySelector<HTMLElement>('.sub-head')!;
  head.insertAdjacentHTML(
    'beforeend',
    `<button class="icon-btn" data-plan-search aria-label="搜索安排" aria-expanded="false">${iconHtml('ic-search', 19)}</button>
     <button class="ws-action" data-plan-add>${iconHtml('ic-plus', 17)}新建安排</button>`,
  );
  body.innerHTML = `<div class="pl-controls">
    <input type="search" class="ws-input" data-plan-query hidden aria-label="搜索安排" placeholder="搜标题、内容或日期">
    <div class="pl-filters" role="group" aria-label="按安排日期筛选">${PLAN_FILTERS.map(
      (f) => `<button data-plan-filter="${f.key}">${f.label}</button>`,
    ).join('')}</div>
  </div><div data-plan-list></div>`;

  page.insertAdjacentHTML(
    'beforeend',
    `<div class="ws-notice" hidden role="status"><span>已删除安排</span><button data-plan-undo>撤销</button></div>`,
  );

  const list = body.querySelector<HTMLElement>('[data-plan-list]')!;
  const query = body.querySelector<HTMLInputElement>('[data-plan-query]')!;
  const search = head.querySelector<HTMLButtonElement>('[data-plan-search]')!;
  const notice = page.querySelector<HTMLElement>('.ws-notice')!;
  const undoBtn = notice.querySelector<HTMLButtonElement>('[data-plan-undo]')!;

  let filter: PlanFilter = 'all';
  let plans: AssistantPlan[] | undefined;
  let lastDeleted: ActionReceipt | undefined;
  let timer = 0;
  let busy = false;
  const draftState: { draft?: PlanDraftState } = {};

  function hideNotice(): void {
    window.clearTimeout(timer);
    notice.hidden = true;
    lastDeleted = undefined;
  }

  function showUndoNotice(receipt: ActionReceipt): void {
    hideNotice();
    lastDeleted = receipt;
    notice.hidden = false;
    timer = window.setTimeout(hideNotice, 7500);
  }

  function draw(reset = false): void {
    if (!plans) return;
    const today = dayKey(Date.now());
    const { counts, groups } = groupAssistantPlans(plans, today, query.value);
    for (const btn of body.querySelectorAll<HTMLButtonElement>('[data-plan-filter]')) {
      const key = btn.dataset.planFilter as PlanFilter;
      const meta = PLAN_FILTERS.find((f) => f.key === key)!;
      const active = key === filter;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
      const count = counts[key];
      btn.innerHTML = count > 0 ? `${meta.label}<small>${count}</small>` : meta.label;
    }

    const visibleGroups =
      filter === 'all'
        ? groups.filter((g) => g.items.length > 0)
        : groups.filter((g) => g.key === filter && g.items.length > 0);

    const y = body.scrollTop;
    if (!visibleGroups.length) {
      const hasQuery = !!query.value.trim();
      const emptyTitle = hasQuery ? '没有找到匹配的安排' : EMPTY_LABELS[filter];
      const showCta = !hasQuery && filter === 'all' && plans.length === 0;
      list.innerHTML = `<div class="card ws-empty">${iconHtml('ic-cal', 26)}<strong>${emptyTitle}</strong>
        ${showCta ? '<p>和拾光聊到的计划，或自己记下的日程，都会留在这里</p><button class="btn compact primary" data-plan-first>新建第一条安排</button>' : ''}</div>`;
      body.scrollTop = reset ? 0 : y;
      return;
    }

    list.innerHTML = visibleGroups
      .map(
        (g) => `<section class="pl-group pl-group-${g.key}" data-plan-group="${g.key}">
          <h4 class="pl-group-title"><span>${g.label}</span><span>${g.items.length}</span></h4>
          <div class="card ws-list">${g.items.map((p) => renderPlanRow(p, today, classifyPlanBucket(p.date, today))).join('')}</div>
        </section>`,
      )
      .join('');
    body.scrollTop = reset ? 0 : y;
  }

  function addPlan(): void {
    hideNotice();
    openPlanEditor({
      draftState,
      onSaved(_, targetDate) {
        const targetBucket = classifyPlanBucket(targetDate, dayKey(Date.now()));
        if (filter !== 'all' && filter !== targetBucket) filter = 'all';
        if (query.value) {
          query.value = '';
          query.hidden = true;
          search.setAttribute('aria-expanded', 'false');
        }
        draw(true);
      },
    });
  }

  head.querySelector<HTMLButtonElement>('[data-plan-add]')!.onclick = addPlan;
  search.onclick = () => {
    query.hidden = !query.hidden;
    search.setAttribute('aria-expanded', String(!query.hidden));
    if (query.hidden) query.value = '';
    else query.focus();
    draw(true);
  };
  query.oninput = () => draw(true);

  const sub = observeAssistantPlans().subscribe({
    next(rows) {
      plans = rows;
      draw();
    },
    error() {
      list.textContent = '安排清单暂时无法读取，请重新打开';
    },
  });

  page.addEventListener(
    SUBPAGE_CLOSE_EVENT,
    () => {
      sub.unsubscribe();
      hideNotice();
    },
    { once: true },
  );

  body.onclick = (event) => {
    const btn = (event.target as HTMLElement).closest('button');
    if (!btn || busy) return;
    if (btn.dataset.planFilter) {
      filter = btn.dataset.planFilter as PlanFilter;
      btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      draw(true);
      return;
    }
    if (btn.hasAttribute('data-plan-first')) {
      addPlan();
      return;
    }
    const id = btn.dataset.planEdit;
    if (!id || !plans) return;
    const target = plans.find((p) => p.id === id);
    if (!target) return;
    hideNotice();
    openPlanEditor({
      plan: target,
      onDeleted(receipt) {
        if (page.classList.contains('open')) showUndoNotice(receipt);
      },
    });
  };

  undoBtn.onclick = async () => {
    if (!lastDeleted || busy) return;
    busy = true;
    try {
      await undoAction(lastDeleted);
      hideNotice();
      showToast('已恢复安排');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '恢复失败，请重试');
    } finally {
      busy = false;
    }
  };
}
