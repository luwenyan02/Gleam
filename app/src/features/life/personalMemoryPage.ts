/**
 * 拾光 · 个人记忆全屏管理页（sp-memory）
 * 承载我的页「个人记忆」与聊天抽屉「管理全部」：
 * - 顶部低频自动设置折叠收起，首屏优先展示记忆列表；
 * - 支持关键词搜索、分类横滑筛选、紧凑行展开操作（置顶/编辑/删除）；
 * - 集成「整理聊天」与「去重瘦身」两项批处理维护，均支持预览勾选与一键撤销。
 */
import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import {
  inferMemoryCategory,
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_LABELS,
  type MemoryCategory,
} from '../../core/memoryGuard';
import {
  candidatesToAutoOps,
  consolidateExistingMemories,
  getPendingMemoryTurnCount,
  organizeMemoriesFromHistory,
  subscribeAutoMemorySynced,
  type OrganizedMemoryCandidate,
} from '../../core/repo/memoryExtractor';
import {
  applyAutoMemoryOps,
  clearPersonalMemories,
  deletePersonalMemory,
  getLastAutoMemoryUndo,
  listPersonalMemories,
  MEMORY_LIMIT,
  MEMORY_TEXT_LIMIT,
  savePersonalMemory,
  subscribeAutoMemoryUndo,
  togglePinPersonalMemory,
  undoAutoMemoryBatch,
  type PersonalMemory,
} from '../../core/repo/personalMemoryRepo';
import type { LifeAiDestination } from '../../core/repo/lifeAiStatus';
import { getSetting, setSetting } from '../../core/repo/settingsRepo';
import { on } from '../../core/store';
import { confirmDialog } from '../shell/dialog';
import { openSubpage, registerSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { showToast } from '../shell/toast';
import './personalMemoryPage.css';

const SWITCHES = [
  { key: 'life.autoRemember', title: '自动记忆', hint: '从普通聊天提炼偏好与常用账户习惯，不存金额与隐私' },
  { key: 'life.autoDiary', title: '自动写日记', hint: '把聊天里的日常经历存为「聊天随记」' },
  { key: 'life.autoRecall', title: '自动使用', hint: '发文字时按主题带入相关记忆，置顶优先' },
] as const;

const DELETION_HINT = '仅删除本机记忆，不影响已有聊天、日记、快照或备份。';

const OP_LABELS: Record<OrganizedMemoryCandidate['op'], string> = {
  add: '新增',
  update: '更新',
  merge: '合并',
  delete: '清理',
};

type ReviewMode = 'organize' | 'consolidate';

function confirmMemoryAi(mode: ReviewMode, destination: LifeAiDestination): Promise<boolean> {
  const material = mode === 'consolidate' ? '已有记忆' : '筛选后的近期普通聊天、已有记忆和常用账户名';
  const details = document.createElement('p');
  details.className = 'sub mp-ai-confirm';
  details.textContent = `${destination.model} · ${destination.baseUrl}\n本次会发送${material}。整理建议由你确认后保存，自动设置保持不变。`;
  return confirmDialog({
    title: '开启生活 AI？', details,
    okText: mode === 'consolidate' ? '开启并去重' : '开启并整理',
    cancelText: '仅用本机',
  });
}

function failure(error: unknown): void {
  showToast(error instanceof Error ? error.message : '记忆操作失败，请稍后重试');
}

function itemCategory(item: PersonalMemory): MemoryCategory {
  return item.category ?? inferMemoryCategory(item.text);
}

function renderMemoryPage(el: HTMLElement): void {
  const subpage = el.closest<HTMLElement>('.subpage')!;
  const head = subpage.querySelector<HTMLElement>('.sub-head')!;
  const headAdd = document.createElement('button');
  headAdd.type = 'button';
  headAdd.className = 'btn compact primary mp-head-add';
  headAdd.setAttribute('data-memory-new', '');
  headAdd.innerHTML = `${iconHtml('ic-plus', 15)}新增`;
  head.appendChild(headAdd);

  el.innerHTML = `<div class="mp-page">
    <section class="card mp-editor" hidden aria-label="编辑个人记忆">
      <div class="mp-bar">
        <strong data-memory-label>新增记忆</strong>
        <span class="sub num" data-memory-length>0 / ${MEMORY_TEXT_LIMIT}</span>
      </div>
      <textarea class="note" rows="4" data-memory-text aria-label="记忆内容"
        placeholder="例如：居住在北京，平时问天气默认查北京；不吃香菜；日常买菜常用微信零钱"></textarea>
      <div class="mp-cat-picker" role="group" aria-label="记忆分类">
        ${MEMORY_CATEGORIES.map(({ key, label }) =>
          `<button type="button" class="mp-pill-btn" data-memory-cat="${key}" aria-pressed="false"><span>${label}</span></button>`).join('')}
      </div>
      <div class="mp-bar">
        <button type="button" class="btn compact ghost" data-memory-cancel>取消</button>
        <button type="button" class="btn compact primary" data-memory-save>保存</button>
      </div>
    </section>

    <section class="card mp-review" hidden aria-label="记忆整理预览">
      <div class="mp-bar">
        <strong data-memory-review-title>整理聊天</strong>
        <button type="button" class="btn compact ghost" data-memory-review-cancel>返回</button>
      </div>
      <p class="sub" data-memory-review-status role="status"></p>
      <button type="button" class="btn compact ghost" data-memory-review-config hidden>前往 AI 配置</button>
      <div class="mp-candidate-list" data-memory-review-list></div>
      <div class="mp-bar">
        <button type="button" class="btn compact ghost" data-memory-review-retry hidden>重新扫描</button>
        <button type="button" class="btn compact primary" data-memory-review-apply hidden>保存已选</button>
      </div>
    </section>

    <div class="mp-browse">
      <div class="mp-undo-bar" data-memory-undo-bar hidden>
        <span data-memory-undo-label></span>
        <button type="button" class="mp-undo-btn" data-memory-undo>撤销</button>
      </div>

      <details class="card mp-fold" data-memory-settings-fold>
        <summary class="mp-fold-sum">
          <span class="mp-fold-title">自动设置</span>
          <span class="mp-fold-right">
            <span data-memory-settings-summary>读取中…</span>
            <span class="mp-fold-chev" aria-hidden="true">${iconHtml('ic-right', 15)}</span>
          </span>
        </summary>
        <div class="mp-fold-body">
          ${SWITCHES.map(({ key, title, hint }) => `<div class="mp-switch-row">
            <div><strong>${title}</strong><p id="mp-hint-${key}" class="sub">${hint}</p></div>
            <button type="button" class="switch" role="switch" aria-checked="false" aria-label="${title}"
              aria-describedby="mp-hint-${key}" disabled data-memory-toggle="${key}"></button>
          </div>`).join('')}
        </div>
      </details>

      <div class="mp-search">
        <span class="mp-search-ic" aria-hidden="true">${iconHtml('ic-search', 16)}</span>
        <input type="search" data-memory-search placeholder="搜索记忆内容…" aria-label="搜索记忆">
        <button type="button" class="mp-search-clear" data-memory-search-clear aria-label="清空搜索" hidden>${iconHtml('ic-close', 16)}</button>
      </div>

      <div class="mp-tools">
        <button type="button" class="mp-tool-btn" data-memory-organize>
          <span class="mp-tool-ic" aria-hidden="true">${iconHtml('ic-ai', 16)}</span>
          <span>整理聊天</span>
          <span class="mp-tool-badge" data-memory-pending-badge hidden></span>
        </button>
        <button type="button" class="mp-tool-btn" data-memory-consolidate>
          <span class="mp-tool-ic" aria-hidden="true">${iconHtml('ic-bolt', 16)}</span>
          <span>去重瘦身</span>
        </button>
      </div>

      <div class="mp-tabs" data-memory-tabs hidden role="group" aria-label="按分类筛选"></div>
      <div class="card mp-list" data-memory-list hidden></div>
      <div class="card mp-empty" data-memory-empty hidden></div>

      <div class="mp-footer">
        <span class="sub num" data-memory-count role="status">读取中…</span>
        <button type="button" class="mp-clear-btn" data-memory-clear hidden>清空全部</button>
      </div>
    </div>
  </div>`;

  const browse = el.querySelector<HTMLElement>('.mp-browse')!;
  const editor = el.querySelector<HTMLElement>('.mp-editor')!;
  const review = el.querySelector<HTMLElement>('.mp-review')!;
  const undoBar = el.querySelector<HTMLElement>('[data-memory-undo-bar]')!;
  const undoLabel = el.querySelector<HTMLElement>('[data-memory-undo-label]')!;
  const settingsSummary = el.querySelector<HTMLElement>('[data-memory-settings-summary]')!;
  const searchInput = el.querySelector<HTMLInputElement>('[data-memory-search]')!;
  const searchClear = el.querySelector<HTMLButtonElement>('[data-memory-search-clear]')!;
  const pendingBadge = el.querySelector<HTMLElement>('[data-memory-pending-badge]')!;
  const tabs = el.querySelector<HTMLElement>('[data-memory-tabs]')!;
  const list = el.querySelector<HTMLElement>('[data-memory-list]')!;
  const emptyBox = el.querySelector<HTMLElement>('[data-memory-empty]')!;
  const count = el.querySelector<HTMLElement>('[data-memory-count]')!;
  const clearBtn = el.querySelector<HTMLButtonElement>('[data-memory-clear]')!;
  const text = editor.querySelector<HTMLTextAreaElement>('[data-memory-text]')!;
  const lengthEl = editor.querySelector<HTMLElement>('[data-memory-length]')!;
  const saveBtn = editor.querySelector<HTMLButtonElement>('[data-memory-save]')!;
  const cancelBtn = editor.querySelector<HTMLButtonElement>('[data-memory-cancel]')!;
  const reviewTitle = review.querySelector<HTMLElement>('[data-memory-review-title]')!;
  const reviewStatus = review.querySelector<HTMLElement>('[data-memory-review-status]')!;
  const reviewList = review.querySelector<HTMLElement>('[data-memory-review-list]')!;
  const reviewCancel = review.querySelector<HTMLButtonElement>('[data-memory-review-cancel]')!;
  const reviewConfig = review.querySelector<HTMLButtonElement>('[data-memory-review-config]')!;
  const reviewRetry = review.querySelector<HTMLButtonElement>('[data-memory-review-retry]')!;
  const reviewApply = review.querySelector<HTMLButtonElement>('[data-memory-review-apply]')!;
  const organizeBtn = el.querySelector<HTMLButtonElement>('[data-memory-organize]')!;
  const consolidateBtn = el.querySelector<HTMLButtonElement>('[data-memory-consolidate]')!;
  const undoBtn = el.querySelector<HTMLButtonElement>('[data-memory-undo]')!;

  let disposed = false;
  let busy = false;
  let allItems: PersonalMemory[] = [];
  let visibleItems: PersonalMemory[] = [];
  let activeFilter: 'all' | MemoryCategory = 'all';
  let query = '';
  let expandedId: string | undefined;
  let editingItem: PersonalMemory | undefined;
  let editorCategory: MemoryCategory | undefined;
  let reviewMode: ReviewMode = 'organize';
  let candidates: OrganizedMemoryCandidate[] = [];
  let reviewController: AbortController | undefined;
  let browseScrollTop = 0;

  const toggleState: Record<(typeof SWITCHES)[number]['key'], boolean> = {
    'life.autoRemember': false,
    'life.autoDiary': false,
    'life.autoRecall': false,
  };

  function paintSettingsSummary(): void {
    const enabledCount = SWITCHES.filter(({ key }) => toggleState[key]).length;
    settingsSummary.textContent = enabledCount === 0
      ? '全部关闭'
      : `已开 ${enabledCount}/${SWITCHES.length}`;
  }

  function paintUndoBar(): void {
    const snap = getLastAutoMemoryUndo();
    undoBar.hidden = !snap;
    if (snap) undoLabel.textContent = snap.label;
  }

  function paintPendingBadge(): void {
    const n = getPendingMemoryTurnCount();
    pendingBadge.hidden = n <= 0;
    if (n > 0) pendingBadge.textContent = String(n);
  }

  function paintEditorCategory(): void {
    const effective = editorCategory ?? (text.value.trim() ? inferMemoryCategory(text.value) : undefined);
    editor.querySelectorAll<HTMLButtonElement>('[data-memory-cat]').forEach(btn => {
      const active = btn.dataset.memoryCat === effective;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function updateLength(): void {
    lengthEl.textContent = `${text.value.length} / ${MEMORY_TEXT_LIMIT}`;
    saveBtn.disabled = !text.value.trim() || text.value.length > MEMORY_TEXT_LIMIT;
    text.setAttribute('aria-invalid', String(text.value.length > MEMORY_TEXT_LIMIT));
    if (!editorCategory) paintEditorCategory();
  }

  function paintTabs(): void {
    if (!allItems.length) {
      tabs.hidden = true;
      tabs.innerHTML = '';
      activeFilter = 'all';
      return;
    }
    const counts = new Map<MemoryCategory, number>();
    for (const item of allItems) {
      const cat = itemCategory(item);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    if (activeFilter !== 'all' && !counts.has(activeFilter)) activeFilter = 'all';
    const shownCats = MEMORY_CATEGORIES.filter(({ key }) => counts.has(key));
    if (shownCats.length <= 1) {
      tabs.hidden = true;
      tabs.innerHTML = '';
      return;
    }
    tabs.hidden = false;
    tabs.innerHTML = [
      `<button type="button" class="mp-pill-btn${activeFilter === 'all' ? ' is-active' : ''}" data-memory-filter="all" aria-pressed="${activeFilter === 'all'}"><span>全部 ${allItems.length}</span></button>`,
      ...shownCats.map(({ key, label }) => {
        const active = activeFilter === key;
        return `<button type="button" class="mp-pill-btn${active ? ' is-active' : ''}" data-memory-filter="${key}" aria-pressed="${active}"><span>${label} ${counts.get(key)}</span></button>`;
      }),
    ].join('');
  }

  function paintList(): void {
    const needle = query.trim().toLowerCase();
    visibleItems = allItems.filter(item => {
      if (activeFilter !== 'all' && itemCategory(item) !== activeFilter) return false;
      if (!needle) return true;
      const catLabel = MEMORY_CATEGORY_LABELS[itemCategory(item)].toLowerCase();
      return item.text.toLowerCase().includes(needle) || catLabel.includes(needle);
    });

    if (expandedId && !visibleItems.some(item => item.id === expandedId)) {
      expandedId = undefined;
    }

    if (!allItems.length) {
      count.textContent = '还没有记忆';
      clearBtn.hidden = true;
      list.hidden = true;
      list.innerHTML = '';
      emptyBox.hidden = false;
      emptyBox.innerHTML = `<strong>还没有个人记忆</strong>
        <p>聊到的长期偏好和习惯会自动沉淀在这里，也可以点右上角「新增」或上方「整理聊天」。</p>`;
      return;
    }

    clearBtn.hidden = false;
    const filtering = activeFilter !== 'all' || !!needle;
    count.textContent = filtering
      ? `匹配 ${visibleItems.length} / 共 ${allItems.length} 条`
      : `已记住 ${allItems.length} / ${MEMORY_LIMIT} 条`;

    if (!visibleItems.length) {
      list.hidden = true;
      list.innerHTML = '';
      emptyBox.hidden = false;
      emptyBox.innerHTML = `<strong>没有匹配的记忆</strong>
        <p>换个关键词试试，或清除当前筛选条件。</p>
        <button type="button" class="btn compact ghost" data-memory-reset-filter>清除筛选</button>`;
      return;
    }

    emptyBox.hidden = true;
    emptyBox.innerHTML = '';
    list.hidden = false;
    list.innerHTML = visibleItems.map((item, i) => {
      const catLabel = MEMORY_CATEGORY_LABELS[itemCategory(item)];
      const expanded = item.id === expandedId;
      return `<article class="mp-row${item.pinned ? ' is-pinned' : ''}${expanded ? ' is-expanded' : ''}" data-memory-item="${i}">
        <button type="button" class="mp-row-main" data-memory-expand aria-expanded="${expanded}">
          <div class="mp-row-body">
            <p class="mp-row-text" dir="auto">${esc(item.text)}</p>
            <div class="mp-row-meta">
              <span class="mp-chip">${catLabel}</span>
              ${item.pinned ? '<span class="mp-chip pin">置顶</span>' : ''}
              ${item.source === 'auto' ? '<span class="mp-chip auto">自动</span>' : ''}
            </div>
          </div>
          <span class="mp-row-chev" aria-hidden="true">${iconHtml('ic-right', 15)}</span>
        </button>
        <div class="mp-row-tray"${expanded ? '' : ' hidden'}>
          <button type="button" data-memory-pin aria-pressed="${Boolean(item.pinned)}">${item.pinned ? '取消置顶' : '置顶'}</button>
          <button type="button" data-memory-edit>编辑</button>
          <button type="button" data-memory-delete>删除</button>
        </div>
      </article>`;
    }).join('');
  }

  function showBrowse(focusTarget?: HTMLElement | null): void {
    editor.hidden = true;
    review.hidden = true;
    browse.hidden = false;
    headAdd.hidden = false;
    el.scrollTop = browseScrollTop;
    focusTarget?.focus({ preventScroll: true });
  }

  function startEdit(item?: PersonalMemory): void {
    editingItem = item;
    editorCategory = item?.category;
    browseScrollTop = el.scrollTop;
    browse.hidden = true;
    review.hidden = true;
    headAdd.hidden = true;
    editor.hidden = false;
    editor.querySelector('[data-memory-label]')!.textContent = item ? '编辑记忆' : '新增记忆';
    text.value = item?.text ?? '';
    updateLength();
    paintEditorCategory();
    text.focus();
  }

  function stopEdit(): void {
    const editedId = editingItem?.id;
    editingItem = undefined;
    editorCategory = undefined;
    text.value = '';
    const idx = editedId ? visibleItems.findIndex(item => item.id === editedId) : -1;
    showBrowse(idx >= 0 ? list.querySelector<HTMLElement>(`[data-memory-item="${idx}"] [data-memory-expand]`) : headAdd);
  }

  function paintCandidates(): void {
    const selectedCount = candidates.filter(c => c.selected).length;
    reviewApply.hidden = candidates.length === 0;
    reviewApply.disabled = selectedCount === 0;
    const verb = reviewMode === 'consolidate' ? '应用已选' : '保存已选';
    reviewApply.textContent = selectedCount ? `${verb} (${selectedCount})` : verb;
    reviewList.innerHTML = candidates.map((c, i) => `<label class="mp-candidate">
      <input type="checkbox" data-candidate-check="${i}" ${c.selected ? 'checked' : ''}>
      <div class="mp-candidate-body">
        <div class="mp-row-meta">
          <span class="mp-chip op-${c.op}">${OP_LABELS[c.op]}</span>
          <span class="mp-chip">${MEMORY_CATEGORY_LABELS[c.category]}</span>
        </div>
        ${c.op === 'delete'
          ? `<div class="mp-diff-old">${esc(c.beforeTexts[0] ?? c.text)}</div>
             ${c.reason ? `<div class="mp-candidate-reason">原因：${esc(c.reason)}</div>` : ''}`
          : `${c.beforeTexts.length ? `<div class="mp-diff-old">原：${esc(c.beforeTexts.join(' / '))}</div>` : ''}
             <div class="mp-candidate-text">${esc(c.text)}</div>`}
      </div>
    </label>`).join('');
  }

  function closeReview(): void {
    reviewController?.abort();
    reviewController = undefined;
    candidates = [];
    reviewList.innerHTML = '';
    showBrowse(reviewMode === 'consolidate' ? consolidateBtn : organizeBtn);
  }

  async function startReview(mode: ReviewMode): Promise<void> {
    if (busy || disposed) return;
    reviewMode = mode;
    browseScrollTop = el.scrollTop;
    browse.hidden = true;
    editor.hidden = true;
    headAdd.hidden = true;
    review.hidden = false;
    candidates = [];
    reviewList.innerHTML = '';
    reviewApply.hidden = true;
    reviewRetry.hidden = true;
    reviewConfig.hidden = true;
    reviewTitle.textContent = mode === 'consolidate' ? '去重瘦身' : '整理聊天';
    reviewRetry.textContent = mode === 'consolidate' ? '重新扫描' : '重新整理';
    reviewStatus.textContent = mode === 'consolidate'
      ? '正在检查重复、冗余与一次性动作记录…'
      : '正在扫描近期普通对话并过滤账单与隐私…';

    reviewController?.abort();
    const controller = new AbortController();
    reviewController = controller;

    try {
      const options = {
        signal: controller.signal,
        confirmEnable: (destination: LifeAiDestination) => confirmMemoryAi(mode, destination),
      };
      const res = mode === 'consolidate'
        ? await consolidateExistingMemories(options)
        : await organizeMemoriesFromHistory(options);
      if (disposed || controller.signal.aborted) return;
      candidates = res.candidates;
      reviewRetry.hidden = false;
      reviewConfig.hidden = !res.configureAi;
      const source = res.mode === 'local' ? '本机' : 'AI';
      const reason = res.note ? res.note + '。' : '';
      if ('totalCount' in res) {
        const filtered = res.filteredCount ? `，已拦截 ${res.filteredCount} 条异常建议` : '';
        reviewStatus.textContent = res.totalCount < 2 && res.note ? res.note
          : candidates.length ? `${reason}${source}检查了 ${res.totalCount} 条记忆，发现 ${candidates.length} 项建议${filtered}，勾选后应用。`
          : `${reason}${source}暂未发现可合并或清理的记忆。`;
      } else {
        const filtered = res.filteredCount ? `，已拦截 ${res.filteredCount} 条含金额或敏感内容` : '';
        reviewStatus.textContent = !res.scannedTurns && res.note ? res.note
          : candidates.length ? `${reason}${source}从近期 ${res.scannedTurns} 轮对话整理出 ${candidates.length} 条建议${filtered}，勾选后保存。`
          : `${reason}${source}扫描了 ${res.scannedTurns} 轮对话，暂未发现新的长期记忆。`;
      }
      paintCandidates();
    } catch (error) {
      if (disposed || controller.signal.aborted) return;
      reviewRetry.hidden = false;
      reviewStatus.textContent = error instanceof Error ? error.message : '整理失败，请稍后重试。';
    } finally {
      if (reviewController === controller) reviewController = undefined;
    }
  }

  async function refresh(): Promise<void> {
    const [rows, ...switchValues] = await Promise.all([
      listPersonalMemories(),
      ...SWITCHES.map(({ key }) => getSetting(key)),
    ]);
    if (disposed) return;
    SWITCHES.forEach(({ key }, i) => {
      const checked = switchValues[i] === true;
      toggleState[key] = checked;
      const btn = el.querySelector<HTMLButtonElement>(`[data-memory-toggle="${key}"]`);
      if (btn) {
        btn.classList.toggle('on', checked);
        btn.setAttribute('aria-checked', String(checked));
        btn.disabled = false;
      }
    });
    paintSettingsSummary();
    allItems = [...rows].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt);
    paintPendingBadge();
    paintUndoBar();
    paintTabs();
    paintList();
  }

  async function run(action: () => Promise<void>): Promise<void> {
    if (busy || disposed) return;
    busy = true;
    try { await action(); }
    catch (error) {
      if (!disposed) {
        failure(error);
        await refresh().catch(() => { count.textContent = '读取失败，请重试'; });
      }
    } finally { busy = false; }
  }

  async function changed(message: string): Promise<void> {
    if (disposed) return;
    showToast(message);
    await refresh();
  }

  for (const { key } of SWITCHES) {
    const toggle = el.querySelector<HTMLButtonElement>(`[data-memory-toggle="${key}"]`)!;
    toggle.onclick = () => void run(async () => {
      const next = !toggle.classList.contains('on');
      await setSetting(key, next);
      if (disposed) return;
      toggleState[key] = next;
      toggle.classList.toggle('on', next);
      toggle.setAttribute('aria-checked', String(next));
      paintSettingsSummary();
    });
  }

  headAdd.onclick = () => { if (!busy) startEdit(); };
  cancelBtn.onclick = () => { if (!busy) stopEdit(); };
  text.oninput = updateLength;
  editor.addEventListener('click', event => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-memory-cat]');
    if (!btn) return;
    editorCategory = btn.dataset.memoryCat as MemoryCategory;
    paintEditorCategory();
  });
  saveBtn.onclick = () => void run(async () => {
    text.readOnly = true;
    try {
      const saveOpts = editorCategory || editingItem?.category !== undefined || editingItem?.source === 'auto' || editingItem?.pinned
        ? {
            category: editorCategory ?? editingItem?.category ?? inferMemoryCategory(text.value),
            source: 'manual' as const,
            pinned: editingItem?.pinned,
          }
        : undefined;
      await savePersonalMemory(text.value, editingItem, saveOpts);
    } finally { text.readOnly = false; }
    if (!disposed) stopEdit();
    await changed('已保存记忆');
  });

  searchInput.oninput = () => {
    query = searchInput.value;
    searchClear.hidden = !query;
    paintList();
  };
  searchClear.onclick = () => {
    query = '';
    searchInput.value = '';
    searchClear.hidden = true;
    paintList();
    searchInput.focus();
  };

  tabs.addEventListener('click', event => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-memory-filter]');
    if (!btn) return;
    activeFilter = btn.dataset.memoryFilter as 'all' | MemoryCategory;
    paintTabs();
    paintList();
  });

  emptyBox.addEventListener('click', event => {
    if (!(event.target as HTMLElement).closest('[data-memory-reset-filter]')) return;
    query = '';
    searchInput.value = '';
    searchClear.hidden = true;
    activeFilter = 'all';
    paintTabs();
    paintList();
  });

  organizeBtn.onclick = () => { void startReview('organize'); };
  consolidateBtn.onclick = () => { void startReview('consolidate'); };
  reviewCancel.onclick = closeReview;
  reviewConfig.onclick = () => openSubpage('sp-ai-settings');
  reviewRetry.onclick = () => { void startReview(reviewMode); };
  reviewList.onchange = event => {
    const input = (event.target as HTMLElement).closest<HTMLInputElement>('[data-candidate-check]');
    if (!input) return;
    const idx = Number(input.dataset.candidateCheck);
    if (candidates[idx]) {
      candidates[idx].selected = input.checked;
      paintCandidates();
    }
  };
  reviewApply.onclick = () => void run(async () => {
    const ops = candidatesToAutoOps(candidates);
    if (!ops.length) return;
    const applied = await applyAutoMemoryOps(ops, { mode: 'manual-confirm', recordUndo: true });
    if (disposed) return;
    const total = applied.added.length + applied.updated.length + applied.merged.length + applied.deleted.length;
    const wasConsolidate = reviewMode === 'consolidate';
    closeReview();
    await changed(total
      ? (wasConsolidate ? `已完成 ${total} 项瘦身更新` : `已保存 ${total} 条记忆更新`)
      : '所选记忆已是最优状态，无需重复更新');
  });

  undoBtn.onclick = () => void run(async () => {
    const res = await undoAutoMemoryBatch();
    await changed(res.undone ? '已撤销上次批量更新' : '上次更新已被手动修改，无需撤销');
  });

  clearBtn.onclick = () => void run(async () => {
    const ok = await confirmDialog({
      title: `清空全部 ${allItems.length} 条记忆？`,
      message: DELETION_HINT,
      danger: true,
      okText: '清空',
    });
    if (!ok || disposed) return;
    await clearPersonalMemories(allItems);
    expandedId = undefined;
    await changed('已清空个人记忆');
  });

  list.onclick = event => {
    const target = (event.target as HTMLElement).closest('button');
    const row = target?.closest<HTMLElement>('[data-memory-item]');
    if (!target || !row || busy) return;
    const item = visibleItems[Number(row.dataset.memoryItem)];
    if (!item) return;

    if (target.hasAttribute('data-memory-expand')) {
      expandedId = expandedId === item.id ? undefined : item.id;
      paintList();
      const idx = visibleItems.findIndex(v => v.id === item.id);
      if (idx >= 0) {
        list.querySelector<HTMLElement>(`[data-memory-item="${idx}"] [data-memory-expand]`)?.focus({ preventScroll: true });
      }
      return;
    }
    if (target.hasAttribute('data-memory-edit')) {
      startEdit(item);
      return;
    }
    if (target.hasAttribute('data-memory-pin')) {
      void run(async () => {
        const next = await togglePinPersonalMemory(item);
        await changed(next.pinned ? '已置顶核心记忆' : '已取消置顶');
      });
      return;
    }
    if (target.hasAttribute('data-memory-delete')) {
      void run(async () => {
        const ok = await confirmDialog({
          title: '删除这条记忆？',
          message: DELETION_HINT,
          danger: true,
          okText: '删除',
        });
        if (!ok || disposed) return;
        await deletePersonalMemory(item);
        if (expandedId === item.id) expandedId = undefined;
        await changed('已删除记忆');
      });
    }
  };

  const offUndo = subscribeAutoMemoryUndo(() => { if (!disposed) paintUndoBar(); });
  const offSynced = subscribeAutoMemorySynced(() => { if (!disposed && !busy) void refresh(); });
  const offSettings = on('settings-changed', () => { if (!disposed && !busy) void refresh(); });

  subpage.addEventListener(SUBPAGE_CLOSE_EVENT, () => {
    disposed = true;
    reviewController?.abort();
    offUndo();
    offSynced();
    offSettings();
  }, { once: true });

  void run(refresh);
}

/** 注册个人记忆全屏管理子页（懒加载入口）。 */
export function initPersonalMemoryPage(): void {
  registerSubpage('sp-memory', {
    title: '个人记忆',
    render: renderMemoryPage,
  });
}
