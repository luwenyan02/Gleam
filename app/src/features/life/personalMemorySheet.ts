/**
 * 拾光 · 聊天快捷记忆抽屉（personalMemorySheet）
 * 定位为聊天页内的轻量快捷面板：
 * - 单行紧凑三开关条（自动记忆 / 自动日记 / 自动使用），直接可见可点；
 * - 按当前输入相关性优先展示最相关记忆，支持一键「用于下一条」及快速增删改；
 * - 完整搜索、历史对话整理与去重瘦身统一由全屏页「个人记忆（sp-memory）」承载。
 */
import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import {
  inferMemoryCategory,
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_LABELS,
  type MemoryCategory,
} from '../../core/memoryGuard';
import { rankMemories } from '../../core/repo/memoryTurn';
import {
  assertPersonalMemoryFresh,
  clearPersonalMemories,
  deletePersonalMemory,
  getLastAutoMemoryUndo,
  listPersonalMemories,
  MEMORY_TEXT_LIMIT,
  savePersonalMemory,
  subscribeAutoMemoryUndo,
  togglePinPersonalMemory,
  undoAutoMemoryBatch,
  type PersonalMemory,
} from '../../core/repo/personalMemoryRepo';
import { getSetting, setSetting } from '../../core/repo/settingsRepo';
import { confirmDialog } from '../shell/dialog';
import { openSubpage } from '../shell/router';
import { closeSheet, openSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';
import './personalMemorySheet.css';

interface MemorySheetOptions {
  initialText?: string;
  prompt?: string;
  onPick?: (memory: PersonalMemory) => void;
  onChanged?: () => void;
}

const SWITCHES = [
  { key: 'life.autoRemember', label: '自动记忆', aria: '自动记忆' },
  { key: 'life.autoDiary', label: '自动日记', aria: '自动写日记' },
  { key: 'life.autoRecall', label: '自动使用', aria: '自动使用记忆' },
] as const;

const MAX_QUICK_ITEMS = 8;
const QUICK_SEARCH_THRESHOLD = 6;
const DELETION_HINT = '仅删除本机记忆，不影响已有聊天、日记、快照或备份。';

function failure(error: unknown): void {
  showToast(error instanceof Error ? error.message : '记忆操作失败，请稍后重试');
}

function itemCategory(item: PersonalMemory): MemoryCategory {
  return item.category ?? inferMemoryCategory(item.text);
}

export function openPersonalMemorySheet(options: MemorySheetOptions = {}): void {
  // 片段上的「记住」本身就是保存操作，不替换正在编辑的日记抽屉。
  if (options.initialText !== undefined) {
    void savePersonalMemory(options.initialText).then(() => {
      showToast('已加入个人记忆');
      options.onChanged?.();
    }, failure);
    return;
  }

  let closed = false;
  let busy = false;
  let previous: PersonalMemory | undefined;
  let editorCategory: MemoryCategory | undefined;
  let activeFilter: 'all' | MemoryCategory = 'all';
  let query = '';
  let offUndo: (() => void) | undefined;

  openSheet({
    ariaLabel: '个人记忆',
    onClose() {
      closed = true;
      offUndo?.();
    },
    render(el) {
      el.innerHTML = `<div class="sheet-head ms-head">
        <h3 class="sheet-title">个人记忆</h3>
        <button type="button" class="ms-manage-link" data-memory-manage>管理全部${iconHtml('ic-right', 14)}</button>
        <button type="button" class="icon-btn" data-memory-close aria-label="关闭个人记忆">${iconHtml('ic-close')}</button>
      </div>
      <div class="sheet-scroll personal-memory">
        <div class="ms-switches" role="group" aria-label="记忆自动开关">
          ${SWITCHES.map(({ key, label, aria }) => `<button type="button" class="ms-sw" role="switch"
            aria-checked="false" aria-label="${aria}" disabled data-memory-toggle="${key}">
            <i class="ms-sw-dot" aria-hidden="true"></i><span>${label}</span>
          </button>`).join('')}
        </div>

        <div class="memory-editor" hidden>
          <label><strong data-memory-label></strong>
            <textarea class="note" rows="3" data-memory-text placeholder="例如：不吃香菜；日常买菜常用微信零钱"></textarea>
          </label>
          <div class="memory-cat-picker" role="group" aria-label="记忆分类">
            ${MEMORY_CATEGORIES.map(({ key, label }) =>
              `<button type="button" class="memory-tab" data-memory-cat="${key}" aria-pressed="false"><span>${label}</span></button>`).join('')}
          </div>
          <div class="memory-actions">
            <span class="sub num" data-memory-length></span>
            <button type="button" class="btn compact ghost" data-memory-cancel>取消</button>
            <button type="button" class="btn compact primary" data-memory-save>保存</button>
          </div>
        </div>

        <div class="memory-browse">
          <div class="memory-undo-bar" data-memory-undo-bar hidden>
            <span data-memory-undo-label></span>
            <button type="button" class="memory-undo-btn" data-memory-undo>撤销</button>
          </div>
          <div class="memory-actions">
            <strong data-memory-count role="status">读取中…</strong>
            <button type="button" data-memory-clear hidden>清空</button>
            <button type="button" class="btn compact primary" data-memory-new>${iconHtml('ic-plus', 15)}新增</button>
          </div>
          <div class="ms-search" data-memory-search-wrap hidden>
            <span class="ms-search-ic" aria-hidden="true">${iconHtml('ic-search', 15)}</span>
            <input type="search" data-memory-search placeholder="快速筛选记忆…" aria-label="快速筛选记忆">
          </div>
          <div class="memory-tabs" data-memory-tabs hidden role="group" aria-label="按分类筛选"></div>
          <div data-memory-list></div>
          <button type="button" class="ms-more-btn" data-memory-manage-more hidden></button>
        </div>
      </div>`;

      const panel = el.querySelector<HTMLElement>('.personal-memory')!;
      const browse = panel.querySelector<HTMLElement>('.memory-browse')!;
      const list = panel.querySelector<HTMLElement>('[data-memory-list]')!;
      const tabs = panel.querySelector<HTMLElement>('[data-memory-tabs]')!;
      const count = panel.querySelector<HTMLElement>('[data-memory-count]')!;
      const undoBar = panel.querySelector<HTMLElement>('[data-memory-undo-bar]')!;
      const undoLabel = panel.querySelector<HTMLElement>('[data-memory-undo-label]')!;
      const searchWrap = panel.querySelector<HTMLElement>('[data-memory-search-wrap]')!;
      const searchInput = panel.querySelector<HTMLInputElement>('[data-memory-search]')!;
      const moreBtn = panel.querySelector<HTMLButtonElement>('[data-memory-manage-more]')!;
      const editor = panel.querySelector<HTMLElement>('.memory-editor')!;
      const text = editor.querySelector<HTMLTextAreaElement>('[data-memory-text]')!;
      const lengthEl = editor.querySelector<HTMLElement>('[data-memory-length]')!;
      const button = (name: string) => el.querySelector<HTMLButtonElement>(`[data-memory-${name}]`)!;
      const save = button('save');
      const clear = button('clear');

      let allItems: PersonalMemory[] = [];
      let visibleItems: PersonalMemory[] = [];
      let browseTop = 0;

      function openFullPage(): void {
        if (closed) return;
        options.onChanged?.();
        closeSheet();
        try {
          openSubpage('sp-memory');
        } catch {
          showToast('个人记忆页暂不可用，请稍后重试');
        }
      }

      function paintUndoBar(): void {
        const snap = getLastAutoMemoryUndo();
        undoBar.hidden = !snap;
        if (snap) undoLabel.textContent = snap.label;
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
        save.disabled = !text.value.trim() || text.value.length > MEMORY_TEXT_LIMIT;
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
          `<button type="button" class="memory-tab${activeFilter === 'all' ? ' is-active' : ''}" data-memory-filter="all" aria-pressed="${activeFilter === 'all'}"><span>全部 ${allItems.length}</span></button>`,
          ...shownCats.map(({ key, label }) => {
            const active = activeFilter === key;
            return `<button type="button" class="memory-tab${active ? ' is-active' : ''}" data-memory-filter="${key}" aria-pressed="${active}"><span>${label} ${counts.get(key)}</span></button>`;
          }),
        ].join('');
      }

      function paintList(): void {
        const needle = query.trim().toLowerCase();
        const matched = allItems.filter(item => {
          if (activeFilter !== 'all' && itemCategory(item) !== activeFilter) return false;
          if (!needle) return true;
          const catLabel = MEMORY_CATEGORY_LABELS[itemCategory(item)].toLowerCase();
          return item.text.toLowerCase().includes(needle) || catLabel.includes(needle);
        });
        const truncated = !needle && activeFilter === 'all' && matched.length > MAX_QUICK_ITEMS;
        visibleItems = truncated ? matched.slice(0, MAX_QUICK_ITEMS) : matched;

        list.innerHTML = visibleItems.map((item, i) => {
          const catLabel = MEMORY_CATEGORY_LABELS[itemCategory(item)];
          return `<article data-memory-item="${i}"${item.pinned ? ' class="is-pinned"' : ''}>
            <div class="memory-meta">
              <span class="memory-chip">${catLabel}</span>
              ${item.pinned ? '<span class="memory-chip pin">置顶</span>' : ''}
              ${item.source === 'auto' ? '<span class="memory-chip auto">自动</span>' : ''}
            </div>
            <p dir="auto">${esc(item.text)}</p>
            <div class="memory-actions">
              ${options.onPick ? '<button type="button" data-memory-pick>用于下一条</button>' : ''}
              <button type="button" data-memory-pin aria-pressed="${Boolean(item.pinned)}">${item.pinned ? '取消置顶' : '置顶'}</button>
              <button type="button" data-memory-edit>编辑</button>
              <button type="button" data-memory-delete>删除</button>
            </div>
          </article>`;
        }).join('');

        moreBtn.hidden = !truncated;
        if (truncated) {
          moreBtn.innerHTML = `查看全部 ${allItems.length} 条 · 整理与去重${iconHtml('ic-right', 14)}`;
        }
      }

      function edit(item?: PersonalMemory): void {
        previous = item;
        editorCategory = item?.category;
        browseTop = panel.scrollTop;
        browse.hidden = true;
        editor.hidden = false;
        editor.querySelector('[data-memory-label]')!.textContent = item ? '编辑记忆' : '新增记忆';
        text.value = item?.text ?? '';
        updateLength();
        paintEditorCategory();
        text.focus();
      }

      function stopEditing(): void {
        const index = visibleItems.findIndex(item => item.id === previous?.id);
        previous = undefined;
        editorCategory = undefined;
        text.value = '';
        editor.hidden = true;
        browse.hidden = false;
        panel.scrollTop = browseTop;
        const opener = list.querySelector<HTMLButtonElement>(`[data-memory-item="${index}"] [data-memory-edit]`);
        (opener ?? button('new')).focus({ preventScroll: true });
      }

      async function refresh(): Promise<void> {
        const rows = await listPersonalMemories();
        if (closed) return;
        allItems = options.prompt
          ? rankMemories(rows, options.prompt)
          : [...rows].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt);
        count.textContent = allItems.length ? `已记住 ${allItems.length} 条` : '还没有记忆';
        clear.hidden = !allItems.length;
        searchWrap.hidden = allItems.length < QUICK_SEARCH_THRESHOLD;
        if (searchWrap.hidden && query) {
          query = '';
          searchInput.value = '';
        }
        paintUndoBar();
        paintTabs();
        paintList();
      }

      // 同一时刻只执行一个操作。保留失败的编辑稿，但重新读取跨窗口变化后的清单。
      async function run(action: () => Promise<void>): Promise<void> {
        if (busy || closed) return;
        busy = true;
        try { await action(); }
        catch (error) {
          if (!closed) {
            failure(error);
            await refresh().catch(() => { count.textContent = '读取失败，请重试'; });
          }
        } finally { busy = false; }
      }

      async function changed(message: string): Promise<void> {
        options.onChanged?.();
        if (closed) return;
        showToast(message);
        await refresh();
        if (!closed && !el.contains(document.activeElement)) button('new').focus({ preventScroll: true });
      }

      for (const { key } of SWITCHES) {
        const toggle = panel.querySelector<HTMLButtonElement>(`[data-memory-toggle="${key}"]`)!;
        const setChecked = (checked: boolean) => {
          toggle.classList.toggle('on', checked);
          toggle.setAttribute('aria-checked', String(checked));
          toggle.disabled = false;
        };
        void getSetting(key).then(value => { if (!closed) setChecked(value === true); }, failure);
        toggle.onclick = () => void run(async () => {
          const value = !toggle.classList.contains('on');
          await setSetting(key, value);
          if (!closed) setChecked(value);
          options.onChanged?.();
        });
      }

      offUndo = subscribeAutoMemoryUndo(() => { if (!closed) paintUndoBar(); });

      button('close').onclick = closeSheet;
      button('manage').onclick = openFullPage;
      moreBtn.onclick = openFullPage;
      button('new').onclick = () => { if (!busy) edit(); };
      button('cancel').onclick = () => { if (!busy) stopEditing(); };

      button('undo').onclick = () => void run(async () => {
        const res = await undoAutoMemoryBatch();
        await changed(res.undone ? '已撤销上次自动更新' : '上次自动记忆已被手动修改，无需撤销');
      });

      searchInput.oninput = () => {
        query = searchInput.value;
        paintList();
      };

      editor.addEventListener('click', event => {
        const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-memory-cat]');
        if (!btn) return;
        editorCategory = btn.dataset.memoryCat as MemoryCategory;
        paintEditorCategory();
      });

      tabs.addEventListener('click', event => {
        const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-memory-filter]');
        if (!btn) return;
        activeFilter = btn.dataset.memoryFilter as 'all' | MemoryCategory;
        paintTabs();
        paintList();
      });

      text.oninput = updateLength;
      save.onclick = () => void run(async () => {
        text.readOnly = true;
        try {
          const saveOpts = editorCategory || previous?.category !== undefined || previous?.source === 'auto' || previous?.pinned
            ? {
                category: editorCategory ?? previous?.category ?? inferMemoryCategory(text.value),
                source: 'manual' as const,
                pinned: previous?.pinned,
              }
            : undefined;
          await savePersonalMemory(text.value, previous, saveOpts);
        } finally { text.readOnly = false; }
        if (!closed) stopEditing();
        await changed('已保存记忆');
      });
      clear.onclick = () => void run(async () => {
        const ok = await confirmDialog({ title: `清空全部 ${allItems.length} 条记忆？`, message: DELETION_HINT, danger: true, okText: '清空' });
        if (!ok || closed) return;
        await clearPersonalMemories(allItems);
        await changed('已清空个人记忆');
      });
      list.onclick = event => {
        const target = (event.target as HTMLElement).closest('button');
        const row = target?.closest<HTMLElement>('[data-memory-item]');
        if (!target || !row || busy) return;
        const item = visibleItems[Number(row.dataset.memoryItem)];
        if (!item) return;
        if (target.hasAttribute('data-memory-edit')) edit(item);
        else if (target.hasAttribute('data-memory-pin')) void run(async () => {
          const next = await togglePinPersonalMemory(item);
          await changed(next.pinned ? '已置顶核心记忆' : '已取消置顶');
        });
        else if (target.hasAttribute('data-memory-pick')) void run(async () => {
          await assertPersonalMemoryFresh(item);
          if (closed) return;
          closeSheet();
          options.onPick?.(item);
        });
        else if (target.hasAttribute('data-memory-delete')) void run(async () => {
          const ok = await confirmDialog({ title: '删除这条记忆？', message: DELETION_HINT, danger: true, okText: '删除' });
          if (!ok || closed) return;
          await deletePersonalMemory(item);
          await changed('已删除记忆');
        });
      };
      void run(refresh);
    },
  });
}
