import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { rankMemories } from '../../core/repo/memoryTurn';
import {
  assertPersonalMemoryFresh, clearPersonalMemories, deletePersonalMemory, listPersonalMemories,
  MEMORY_TEXT_LIMIT, savePersonalMemory, type PersonalMemory,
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
  { key: 'life.autoRemember', title: '自动记忆', hint: '在本机从你的聊天原话中提取并保存偏好。' },
  { key: 'life.autoDiary', title: '自动写日记', hint: '把你在聊天中说到的经历，以原话存为「聊天随记」。' },
  { key: 'life.autoRecall', title: '自动使用', hint: '发送文字时，将一条相关记忆随问题发给你配置的 AI。' },
] as const;

const deletionHint = '仅删除本机记忆，不影响已有聊天、日记、快照或备份。';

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
  openSheet({
    ariaLabel: '个人记忆',
    onClose() { closed = true; },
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
            <textarea class="note" rows="3" data-memory-text placeholder="例如，我喜欢沿着河边散步"></textarea>
          </label>
          <div class="memory-actions">
            <span class="sub num" data-memory-length></span>
            <button class="btn compact ghost" data-memory-cancel>取消</button>
            <button class="btn compact primary" data-memory-save>保存</button>
          </div>
        </div>
        <div class="memory-browse">
          <div class="memory-actions">
            <strong data-memory-count role="status">读取中…</strong>
            <button data-memory-clear hidden>清空</button>
            <button class="btn compact primary" data-memory-new>${iconHtml('ic-plus', 16)}新增</button>
          </div>
          <div data-memory-list></div>
        </div>
      </div>`;

      const panel = el.querySelector<HTMLElement>('.personal-memory')!;
      const browse = panel.querySelector<HTMLElement>('.memory-browse')!;
      const list = panel.querySelector<HTMLElement>('[data-memory-list]')!;
      const count = panel.querySelector<HTMLElement>('[data-memory-count]')!;
      const editor = panel.querySelector<HTMLElement>('.memory-editor')!;
      const text = editor.querySelector<HTMLTextAreaElement>('[data-memory-text]')!;
      const length = editor.querySelector<HTMLElement>('[data-memory-length]')!;
      const button = (name: string) => el.querySelector<HTMLButtonElement>(`[data-memory-${name}]`)!;
      const save = button('save'), clear = button('clear');
      let items: PersonalMemory[] = [];
      let browseTop = 0;

      function updateLength(): void {
        length.textContent = `${text.value.length} / ${MEMORY_TEXT_LIMIT}`;
        save.disabled = !text.value.trim() || text.value.length > MEMORY_TEXT_LIMIT;
        text.setAttribute('aria-invalid', String(text.value.length > MEMORY_TEXT_LIMIT));
      }

      function edit(item?: PersonalMemory): void {
        previous = item;
        browseTop = panel.scrollTop;
        browse.hidden = true;
        editor.hidden = false;
        editor.querySelector('[data-memory-label]')!.textContent = item ? '编辑记忆' : '新增记忆';
        text.value = item?.text ?? '';
        updateLength();
        text.focus();
      }

      function stopEditing(): void {
        const index = items.findIndex(item => item.id === previous?.id);
        previous = undefined;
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
        items = options.prompt ? rankMemories(rows, options.prompt) : rows;
        count.textContent = items.length ? `已记住 ${items.length} 条` : '还没有记忆';
        clear.hidden = !items.length;
        list.innerHTML = items.map((item, i) => `<article data-memory-item="${i}">
          <p dir="auto">${esc(item.text)}</p>
          <div class="memory-actions">
            ${options.onPick ? '<button data-memory-pick>用于下一条</button>' : ''}
            <button data-memory-edit>编辑</button>
            <button data-memory-delete>删除</button>
          </div>
        </article>`).join('');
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
      button('close').onclick = closeSheet;
      button('new').onclick = () => { if (!busy) edit(); };
      button('cancel').onclick = () => { if (!busy) stopEditing(); };
      text.oninput = updateLength;
      save.onclick = () => void run(async () => {
        text.readOnly = true;
        try { await savePersonalMemory(text.value, previous); }
        finally { text.readOnly = false; }
        if (!closed) stopEditing();
        await changed('已保存记忆');
      });
      clear.onclick = () => void run(async () => {
        const ok = await confirmDialog({ title: `清空全部 ${items.length} 条记忆？`, message: deletionHint, danger: true, okText: '清空' });
        if (!ok || closed) return;
        await clearPersonalMemories(items);
        await changed('已清空个人记忆');
      });
      list.onclick = event => {
        const target = (event.target as HTMLElement).closest('button');
        const row = target?.closest<HTMLElement>('[data-memory-item]');
        if (!target || !row || busy) return;
        const item = items[Number(row.dataset.memoryItem)];
        if (target.hasAttribute('data-memory-edit')) edit(item);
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
