import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { closeSheet, openSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';

interface EditorOptions {
  title: string;
  name: string;
  placeholder: string;
  content: string;
  onSaved?: (id?: string) => void;
}

export interface ExtensionEditor {
  el: HTMLElement;
  signal: AbortSignal;
  save: HTMLButtonElement;
  field: (id: string) => HTMLInputElement;
  error: (error: unknown) => void;
  commit: (operation: () => Promise<{ id?: string; message: string } | undefined>) => Promise<void>;
}

export function editorFailure(error: unknown): string {
  return error instanceof Error && error.name === 'Error' ? error.message : '操作失败，请重试';
}

/** 筛选只控制可见性，不改勾选值和未提交的参数说明。 */
export function filterTools(panel: HTMLElement, label: string) {
  const rows = [...panel.querySelectorAll<HTMLElement>('.ext-tool')];
  if (rows.length < 8) return;
  const keys = rows.map(row => row.textContent!.toLowerCase());
  const query = document.createElement('input');
  query.type = 'search';
  query.dataset.extFilter = '';
  query.placeholder = label;
  query.setAttribute('aria-label', label);
  const empty = document.createElement('p');
  empty.dataset.extEmpty = '';
  empty.className = 'sub ext-note';
  empty.hidden = true;
  empty.textContent = '未找到匹配工具';
  rows[0].before(query, empty);
  query.oninput = () => {
    const search = query.value.trim().toLowerCase();
    rows.forEach((row, i) => { row.hidden = !keys[i].includes(search); });
    empty.hidden = rows.some(row => !row.hidden);
  };
}

/** 保存、回退、删除共用提交保护。异步回调不能关闭后来打开的抽屉。 */
export function editExtension(opts: EditorOptions, mount: (editor: ExtensionEditor) => void): void {
  const life = new AbortController();
  openSheet({
    ariaLabel: opts.title,
    onClose: () => life.abort(),
    render(el) {
      el.innerHTML = `<div class="sheet-head">
        <h3 class="sheet-title">${esc(opts.title)}</h3>
        <button class="icon-btn" data-ext-cancel aria-label="关闭">${iconHtml('ic-close')}</button>
      </div><div class="sheet-scroll ext-form">
        <label class="ext-label">名称<input id="ext-name" maxlength="80" autocomplete="off"
          placeholder="${esc(opts.placeholder)}" value="${esc(opts.name)}"></label>
        ${opts.content}
      </div>
      <p class="ext-error sub" role="alert" hidden></p>
      <div class="ext-submit">
        <button class="btn ghost" data-ext-discard>取消</button>
        <button class="btn primary" data-ext-save>保存</button>
      </div>`;
      const save = el.querySelector<HTMLButtonElement>('[data-ext-save]')!;
      const notice = el.querySelector<HTMLElement>('.ext-error')!;
      const { signal } = life;
      let busy = false;
      const error = (e: unknown) => {
        if (signal.aborted) return;
        notice.hidden = !e;
        notice.textContent = e ? editorFailure(e) : '';
      };
      for (const button of el.querySelectorAll<HTMLButtonElement>('[data-ext-cancel],[data-ext-discard]')) {
        button.onclick = closeSheet;
      }
      const field = (id: string) => el.querySelector<HTMLInputElement>('#ext-' + id)!;
      const panel = el.querySelector<HTMLElement>('.ext-form')!;
      signal.addEventListener('abort', () => {
        const key = field('key');
        if (key) key.value = '';
        // 抽屉实例复用，退场后释放草稿和监听器。
        window.setTimeout(() => { if (panel.parentElement === el) el.replaceChildren(); }, 350);
      }, { once: true });
      async function commit(operation: Parameters<ExtensionEditor['commit']>[0]) {
        if (busy || signal.aborted || save.disabled) return;
        busy = true;
        error(null);
        save.disabled = true;
        panel.inert = true;
        try {
          const result = await operation();
          if (!result) return;
          if (!signal.aborted) closeSheet();
          opts.onSaved?.(result.id);
          showToast(result.message);
        } catch (e) {
          error(e);
        } finally {
          busy = false;
          panel.inert = false;
          save.disabled = false;
        }
      }
      mount({ el, signal, save, field, error, commit });
    },
  });
}
