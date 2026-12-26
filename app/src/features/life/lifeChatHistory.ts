import { esc } from '../../core/esc';
import { listLifeChatSessions, type LifeChatSession } from '../../core/repo/lifeDraftRepo';
import { closeSheet, openSheet } from '../shell/sheet';

export interface ChatHistorySheetOptions {
  currentKey: string;
  onSelect: (session: LifeChatSession) => void;
}

/** 历史会话抽屉：支持标题搜索与游标分页切换会话。 */
export function openChatHistorySheet(options: ChatHistorySheetOptions): void {
  let closed = false;
  openSheet({
    ariaLabel: '历史会话',
    onClose: () => { closed = true; },
    render(el) {
      el.innerHTML = `
        <div class="sheet-head">
          <h3>历史会话</h3>
          <button class="icon-btn" data-history-close aria-label="关闭历史会话">×</button>
        </div>
        <div class="sheet-scroll chat-history">
          <label class="sr-only" for="chat-history-search">搜索会话</label>
          <input id="chat-history-search" class="note" placeholder="搜索会话标题">
          <div id="chat-history-list"></div>
          <div class="chat-history-pages">
            <button class="btn ghost" data-history-prev>上一页</button>
            <span data-history-page role="status"></span>
            <button class="btn ghost" data-history-next>下一页</button>
          </div>
        </div>`;

      const list = el.querySelector('#chat-history-list')!;
      let query = '';
      let generation = 0;
      let page = 0;
      let cursors: Array<LifeChatSession | undefined> = [undefined];
      let matches: LifeChatSession[] = [];
      const previous = el.querySelector<HTMLButtonElement>('[data-history-prev]')!;
      const next = el.querySelector<HTMLButtonElement>('[data-history-next]')!;

      const paint = async () => {
        const request = ++generation;
        previous.disabled = true;
        next.disabled = true;
        try {
          const rows = await listLifeChatSessions({ query, before: cursors[page], limit: 31 });
          if (closed || request !== generation) return;
          matches = rows.slice(0, 30);
          previous.disabled = page === 0;
          next.disabled = rows.length <= 30;
          el.querySelector('[data-history-page]')!.textContent = `第 ${page + 1} 页`;
          list.innerHTML = matches.length
            ? matches.map((session, index) => {
                const tag = session.key.startsWith('chat:recovered:')
                  ? '保留的会话副本'
                  : session.saved ? '已整理成记录' : '本地会话';
                const current = session.key === options.currentKey ? 'aria-current="true"' : '';
                return `<button class="chat-history-row" data-history-index="${index}" ${current}><strong>${esc(session.title)}</strong><small>${new Date(session.updatedAt).toLocaleDateString('zh-CN')} · ${tag}</small></button>`;
              }).join('')
            : '<p class="sub">没有匹配的会话</p>';
          list.querySelectorAll<HTMLButtonElement>('[data-history-index]').forEach((button) => {
            button.onclick = () => {
              const session = matches[Number(button.dataset.historyIndex)];
              closeSheet();
              options.onSelect(session);
            };
          });
          el.querySelector('.sheet-scroll')!.scrollTop = 0;
        } catch {
          if (!closed && request === generation) {
            list.innerHTML = '<p class="sub">暂时无法读取会话，请重新打开。</p>';
          }
        }
      };

      previous.onclick = () => { page--; void paint(); };
      next.onclick = () => { cursors[++page] = matches.at(-1); void paint(); };
      el.querySelector('[data-history-close]')!.addEventListener('click', closeSheet);
      el.querySelector<HTMLInputElement>('#chat-history-search')!.oninput = (event) => {
        query = (event.target as HTMLInputElement).value.trim();
        page = 0;
        cursors = [undefined];
        void paint();
      };
      void paint();
    },
  });
}
