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
  getPendingMemoryTurnCount,
  organizeMemoriesFromHistory,
  type OrganizedMemoryCandidate,
} from '../../core/repo/memoryExtractor';
import { rankMemories } from '../../core/repo/memoryTurn';
import {
  applyAutoMemoryOps,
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
import { closeSheet, openSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';
import './personalMemorySheet.css';

interface MemorySheetOptions {
  initialText?: string;
  prompt?: string;
  onPick?: (memory: PersonalMemory) => void;
  onChanged?: () => void;
}

const switches = [
  { key: 'life.autoRemember', title: '自动记忆', hint: '自动提炼偏好与常用账户习惯，不存金额与隐私。' },
  { key: 'life.autoDiary', title: '自动写日记', hint: '把聊天里的日常经历存为「聊天随记」。' },
  { key: 'life.autoRecall', title: '自动使用', hint: '发文字时按主题带入相关记忆（置顶优先）。' },
] as const;

const deletionHint = '仅删除本机记忆，不影响已有聊天、日记、快照或备份。';

const OP_LABELS: Record<OrganizedMemoryCandidate['op'], string> = {
  add: '新增',
  update: '更新',
  merge: '合并',
};

function failure(error: unknown): void {
  showToast(error instanceof Error ? error.message : '记忆操作失败，请稍后重试');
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
  let organizeController: AbortController | undefined;
  let offUndo: (() => void) | undefined;

  openSheet({
    ariaLabel: '个人记忆',
    onClose() {
      closed = true;
      organizeController?.abort();
      offUndo?.();
    },
    render(el) {
      el.innerHTML = `<div class="sheet-head">
        <h3 class="sheet-title">个人记忆</h3>
        <button class="icon-btn" data-memory-close aria-label="关闭个人记忆">${iconHtml('ic-close')}</button>
      </div>
      <div class="sheet-scroll personal-memory">
        ${switches.map(({ key, title, hint }) => `<div class="memory-setting">
          <div><strong>${title}</strong><p id="hint-${key}" class="sub">${hint}</p></div>
          <button class="switch" role="switch" aria-checked="false" aria-label="${title}"
            aria-describedby="hint-${key}" disabled data-memory-toggle="${key}"></button>
        </div>`).join('')}

        <div class="memory-editor" hidden>
          <label><strong data-memory-label></strong>
            <textarea class="note" rows="3" data-memory-text placeholder="例如：不吃香菜；日常买菜常用微信零钱"></textarea>
          </label>
          <div class="memory-cat-picker" role="group" aria-label="记忆分类">
            ${MEMORY_CATEGORIES.map(({ key, label }) =>
              `<button type="button" class="memory-tab" data-memory-cat="${key}" aria-pressed="false">${label}</button>`).join('')}
          </div>
          <div class="memory-actions">
            <span class="sub num" data-memory-length></span>
            <button class="btn compact ghost" data-memory-cancel>取消</button>
            <button class="btn compact primary" data-memory-save>保存</button>
          </div>
        </div>

        <div class="memory-organize" hidden>
          <div class="memory-actions">
            <strong>历史对话整理</strong>
            <button class="btn compact ghost" data-memory-organize-cancel>返回</button>
          </div>
          <p class="sub" data-memory-organize-status role="status"></p>
          <div class="memory-candidate-list" data-memory-organize-list></div>
          <div class="memory-actions">
            <button class="btn compact ghost" data-memory-organize-retry hidden>重新整理</button>
            <button class="btn compact primary" data-memory-organize-apply hidden>保存已选</button>
          </div>
        </div>

        <div class="memory-browse">
          <div class="memory-undo-bar" data-memory-undo-bar hidden>
            <span data-memory-undo-label></span>
            <button type="button" class="memory-undo-btn" data-memory-undo>撤销</button>
          </div>
          <div class="memory-organize-bar">
            <div>
              <strong>历史对话整理</strong>
              <span class="sub" data-memory-organize-hint>偏好与居住地聊完即记，历史对话可一键整理</span>
            </div>
            <button type="button" class="btn compact ghost" data-memory-organize>从近期聊天整理</button>
          </div>
          <div class="memory-actions">
            <strong data-memory-count role="status">读取中…</strong>
            <button data-memory-clear hidden>清空</button>
            <button class="btn compact primary" data-memory-new>${iconHtml('ic-plus', 16)}新增</button>
          </div>
          <div class="memory-tabs" data-memory-tabs hidden role="group" aria-label="按分类筛选"></div>
          <div data-memory-list></div>
        </div>
      </div>`;

      const panel = el.querySelector<HTMLElement>('.personal-memory')!;
      const browse = panel.querySelector<HTMLElement>('.memory-browse')!;
      const list = panel.querySelector<HTMLElement>('[data-memory-list]')!;
      const tabs = panel.querySelector<HTMLElement>('[data-memory-tabs]')!;
      const count = panel.querySelector<HTMLElement>('[data-memory-count]')!;
      const undoBar = panel.querySelector<HTMLElement>('[data-memory-undo-bar]')!;
      const undoLabel = panel.querySelector<HTMLElement>('[data-memory-undo-label]')!;
      const editor = panel.querySelector<HTMLElement>('.memory-editor')!;
      const text = editor.querySelector<HTMLTextAreaElement>('[data-memory-text]')!;
      const length = editor.querySelector<HTMLElement>('[data-memory-length]')!;
      const organizePanel = panel.querySelector<HTMLElement>('.memory-organize')!;
      const organizeStatus = organizePanel.querySelector<HTMLElement>('[data-memory-organize-status]')!;
      const organizeList = organizePanel.querySelector<HTMLElement>('[data-memory-organize-list]')!;
      const button = (name: string) => el.querySelector<HTMLButtonElement>(`[data-memory-${name}]`)!;
      const save = button('save');
      const clear = button('clear');
      const organizeApply = button('organize-apply');
      const organizeRetry = button('organize-retry');

      let allItems: PersonalMemory[] = [];
      let visibleItems: PersonalMemory[] = [];
      let candidates: OrganizedMemoryCandidate[] = [];
      let browseTop = 0;

      function itemCategory(item: PersonalMemory): MemoryCategory {
        return item.category ?? inferMemoryCategory(item.text);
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
        length.textContent = `${text.value.length} / ${MEMORY_TEXT_LIMIT}`;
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
          `<button type="button" class="memory-tab${activeFilter === 'all' ? ' is-active' : ''}" data-memory-filter="all" aria-pressed="${activeFilter === 'all'}">全部 ${allItems.length}</button>`,
          ...shownCats.map(({ key, label }) => {
            const active = activeFilter === key;
            return `<button type="button" class="memory-tab${active ? ' is-active' : ''}" data-memory-filter="${key}" aria-pressed="${active}">${label} ${counts.get(key)}</button>`;
          }),
        ].join('');
      }

      function paintList(): void {
        visibleItems = activeFilter === 'all'
          ? allItems
          : allItems.filter(item => itemCategory(item) === activeFilter);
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
              ${options.onPick ? '<button data-memory-pick>用于下一条</button>' : ''}
              <button data-memory-pin aria-pressed="${Boolean(item.pinned)}">${item.pinned ? '取消置顶' : '置顶'}</button>
              <button data-memory-edit>编辑</button>
              <button data-memory-delete>删除</button>
            </div>
          </article>`;
        }).join('');
      }

      function edit(item?: PersonalMemory): void {
        previous = item;
        editorCategory = item?.category;
        browseTop = panel.scrollTop;
        browse.hidden = true;
        organizePanel.hidden = true;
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

      function paintCandidates(): void {
        const selectedCount = candidates.filter(c => c.selected).length;
        organizeApply.hidden = candidates.length === 0;
        organizeApply.disabled = selectedCount === 0;
        organizeApply.textContent = selectedCount ? `保存已选 (${selectedCount})` : '保存已选';
        organizeList.innerHTML = candidates.map((c, i) => `<label class="memory-candidate">
          <input type="checkbox" data-candidate-check="${i}" ${c.selected ? 'checked' : ''}>
          <div class="memory-candidate-body">
            <div class="memory-meta">
              <span class="memory-chip op-${c.op}">${OP_LABELS[c.op]}</span>
              <span class="memory-chip">${MEMORY_CATEGORY_LABELS[c.category]}</span>
            </div>
            ${c.beforeTexts.length ? `<div class="memory-diff-old">原：${esc(c.beforeTexts.join(' / '))}</div>` : ''}
            <div class="memory-candidate-text">${esc(c.text)}</div>
          </div>
        </label>`).join('');
      }

      function closeOrganize(): void {
        organizeController?.abort();
        organizeController = undefined;
        candidates = [];
        organizeList.innerHTML = '';
        organizePanel.hidden = true;
        browse.hidden = false;
        panel.scrollTop = browseTop;
        button('organize').focus({ preventScroll: true });
      }

      async function startOrganize(): Promise<void> {
        if (busy || closed) return;
        browseTop = panel.scrollTop;
        browse.hidden = true;
        editor.hidden = true;
        organizePanel.hidden = false;
        candidates = [];
        organizeList.innerHTML = '';
        organizeApply.hidden = true;
        organizeRetry.hidden = true;
        organizeStatus.textContent = '正在扫描近期普通对话并过滤账单与隐私…';
        organizeController?.abort();
        const controller = new AbortController();
        organizeController = controller;
        try {
          const res = await organizeMemoriesFromHistory({ signal: controller.signal });
          if (closed || controller.signal.aborted) return;
          candidates = res.candidates;
          organizeRetry.hidden = false;
          if (!candidates.length) {
            organizeStatus.textContent = res.note
              ?? (res.scannedTurns
                ? `已扫描近期 ${res.scannedTurns} 轮对话，暂未发现新的长期记忆。`
                : '近期还没有可整理的普通对话。');
            paintCandidates();
            return;
          }
          const filteredTip = res.filteredCount ? `，已拦截 ${res.filteredCount} 条含金额或敏感内容` : '';
          const modeTip = res.mode === 'local' ? '（本机规则提炼）' : '';
          organizeStatus.textContent = `从近期 ${res.scannedTurns} 轮对话整理出 ${candidates.length} 条建议${modeTip}${filteredTip}，勾选后保存。`;
          paintCandidates();
        } catch (error) {
          if (closed || controller.signal.aborted) return;
          organizeRetry.hidden = false;
          organizeStatus.textContent = error instanceof Error ? error.message : '整理失败，请稍后重试。';
        } finally {
          if (organizeController === controller) organizeController = undefined;
        }
      }

      async function refresh(): Promise<void> {
        const rows = await listPersonalMemories();
        if (closed) return;
        allItems = options.prompt
          ? rankMemories(rows, options.prompt)
          : [...rows].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt);
        count.textContent = allItems.length ? `已记住 ${allItems.length} 条` : '还没有记忆';
        clear.hidden = !allItems.length;
        const pendingCount = getPendingMemoryTurnCount();
        const organizeHint = panel.querySelector<HTMLElement>('[data-memory-organize-hint]');
        if (organizeHint) {
          organizeHint.textContent = pendingCount
            ? `有 ${pendingCount} 轮新对话待提炼，可点此立即整理`
            : '偏好与居住地聊完即记，历史对话可一键整理';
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

      for (const { key } of switches) {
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
      button('new').onclick = () => { if (!busy) edit(); };
      button('cancel').onclick = () => { if (!busy) stopEditing(); };
      button('organize').onclick = () => { void startOrganize(); };
      button('organize-cancel').onclick = closeOrganize;
      organizeRetry.onclick = () => { void startOrganize(); };
      organizeApply.onclick = () => void run(async () => {
        const ops = candidatesToAutoOps(candidates);
        if (!ops.length) return;
        const applied = await applyAutoMemoryOps(ops, { mode: 'manual-confirm', recordUndo: true });
        if (closed) return;
        const total = applied.added.length + applied.updated.length + applied.merged.length;
        closeOrganize();
        await changed(total ? `已保存 ${total} 条记忆更新` : '所选记忆已存在，无需重复保存');
      });
      organizeList.onchange = event => {
        const input = (event.target as HTMLElement).closest<HTMLInputElement>('[data-candidate-check]');
        if (!input) return;
        const idx = Number(input.dataset.candidateCheck);
        if (candidates[idx]) {
          candidates[idx].selected = input.checked;
          paintCandidates();
        }
      };

      button('undo').onclick = () => void run(async () => {
        const res = await undoAutoMemoryBatch();
        await changed(res.undone ? '已撤销上次自动更新' : '上次自动记忆已被手动修改，无需撤销');
      });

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
        const ok = await confirmDialog({ title: `清空全部 ${allItems.length} 条记忆？`, message: deletionHint, danger: true, okText: '清空' });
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
          const ok = await confirmDialog({ title: '删除这条记忆？', message: deletionHint, danger: true, okText: '删除' });
          if (!ok || closed) return;
          await deletePersonalMemory(item);
          await changed('已删除记忆');
        });
      };
      void run(refresh);
    },
  });
}
