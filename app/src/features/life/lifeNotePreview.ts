import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { formatFenCny } from '../../core/money';
import type { LifeNote } from '../../core/types';
import { getAttachment, getLifeNote } from '../../core/repo/lifeRepo';
import { openSheet, closeSheet } from '../shell/sheet';
import { getKeepsake, keepsakeKey, setKeepsakeFlag } from '../../core/repo/keepsakeRepo';
import { confirmDialog } from '../shell/dialog';
import { showToast } from '../shell/toast';
import { openLifeChat, openKeepsakeChat } from './lifeChatLazy';
import './lifeNotePreview.css';

export const confirmHideKeepsake = () => confirmDialog({
  title:'隐藏这段回忆？', message:'生活回顾和聊天里的生活检索都将跳过这段回忆。原记录会保留，可在生活回顾的「已隐藏」中恢复。', okText:'隐藏',
});

const KIND_LABEL: Record<LifeNote['kind'], string> = { diary: '日记', photo: '照片记录', habit: '习惯打卡' };

/** 只读查看正式记录；不打开编辑器、不生成草稿，也不调用 AI。 */
export function openLifeNotePreview(noteId: number, opener: HTMLElement, fromReview = false): void {
  let disposed = false;
  let content: HTMLElement;
  const urls: string[] = [];
  openSheet({
    ariaLabel: '拾光记录预览',
    opener,
    onClose() { disposed = true; urls.splice(0).forEach(url => URL.revokeObjectURL(url)); },
    render(el) {
      el.innerHTML = `<div class="sheet-head life-preview-head"><p class="sheet-title">拾光记录</p><button class="icon-btn" data-life-preview-close aria-label="关闭记录预览">${iconHtml('ic-close')}</button></div><div class="sheet-scroll life-preview-content" data-life-preview-content><p class="sub" role="status">正在读取记录…</p></div>`;
      el.querySelector('[data-life-preview-close]')!.addEventListener('click', closeSheet);
      content = el.querySelector<HTMLElement>('[data-life-preview-content]')!;
      void load();
    },
  });

  async function load(): Promise<void> {
    try {
      const note = Number.isSafeInteger(noteId) && noteId > 0 ? await getLifeNote(noteId) : undefined;
      if (disposed) return;
      if (!note || note.deletedAt) { content.innerHTML = '<p class="sub" role="status">这条记录已删除或不存在</p>'; return; }
      const tags = [note.mood ? `心情 · ${note.mood}` : '', ...(note.tags ?? [])].filter(Boolean);
      content.innerHTML = `<p class="life-preview-date">${esc(KIND_LABEL[note.kind])} · ${esc(new Date(note.occurredAt).toLocaleString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }))}</p>
        <h2 class="life-preview-title">${esc(note.title || KIND_LABEL[note.kind])}</h2>
        ${tags.length ? `<p class="life-preview-tags">${tags.map(tag => `<span class="chip tag">${esc(tag)}</span>`).join('')}</p>` : ''}
        ${note.body ? `<p class="life-preview-body">${esc(note.body)}</p>` : note.kind === 'habit' ? '<p class="life-preview-body">已完成打卡</p>' : ''}
        ${note.linkedAmount ? `<p class="sub">关联支出 ${formatFenCny(note.linkedAmount)}</p>` : ''}
        ${note.conversation?.length || note.originalBody ? `<div class="life-preview-original"><span>原始对话</span>${note.conversation?.length
          ? `<button class="life-preview-chat" data-life-preview-chat aria-label="查看原始对话">查看对话 ${iconHtml('ic-right')}</button>`
          : '<span class="sub">未保留原始对话</span>'}</div>` : ''}
        ${fromReview && !note.aiExcluded && note.kind !== 'habit' ? '<div class="life-preview-actions"><button class="btn ghost" data-lr-ask>问问拾光</button><button class="btn ghost" data-lr-hide>隐藏这段回忆</button></div>' : ''}
        ${note.photoRefs?.length ? '<div class="life-preview-photos" data-life-preview-photos><p class="sub" role="status">正在读取照片…</p></div>' : ''}`;
      content.querySelector('.life-preview-actions')?.addEventListener('click', async event => {
        const button = (event.target as HTMLElement).closest('button');
        if (!button || disposed) return;
        const hide = button.hasAttribute('data-lr-hide');
        if (hide && !await confirmHideKeepsake()) return;
        const item = await getKeepsake(keepsakeKey('diary', note.id, note.createdAt)).catch(() => undefined);
        if (disposed) return;
        if (!item || item.updatedAt !== note.updatedAt) { showToast('记录已变化，请重新打开'); return; }
        if (hide) {
          try { await setKeepsakeFlag([item.key], 'hidden', true); }
          catch { showToast('隐藏失败，请重试'); return; }
          if (!disposed) closeSheet();
          showToast('已隐藏，原记录仍保留');
          return;
        }
        closeSheet();
        opener.focus({ preventScroll: true });
        void openKeepsakeChat(item);
      });
      content.querySelector('[data-life-preview-chat]')?.addEventListener('click', () => {
        closeSheet();
        // 子页返回仍回到原日志入口，不把已关闭抽屉中的按钮当作返回焦点。
        opener.focus({ preventScroll: true });
        void openLifeChat({ noteId: note.id });
      });
      const photos = await Promise.allSettled((note.photoRefs ?? []).map(id => getAttachment(id)));
      if (disposed) return;
      const host = content.querySelector<HTMLElement>('[data-life-preview-photos]');
      if (!host) return;
      host.innerHTML = photos.map((result, index) => {
        if (result.status === 'fulfilled' && result.value) {
          try {
            const url = URL.createObjectURL(result.value.blob); urls.push(url);
            return `<img src="${esc(url)}" alt="${esc(result.value.name || `照片 ${index + 1}`)}">`;
          } catch { /* 损坏的附件不影响其他照片和正文。 */ }
        }
        return '<p class="sub">照片不可用</p>';
      }).join('');
    } catch {
      if (!disposed) content.innerHTML = '<p class="sub" role="status">记录暂时无法读取，请稍后重试</p>';
    }
  }
}
