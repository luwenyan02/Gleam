import type { Keepsake } from '../../core/keepsake';
import { esc } from '../../core/esc';
import { chatIcon } from './chatIcons';
import './keepsakeChat.css';

export function keepsakeComposer(item:Keepsake) {
  const date = item.date || '日期不详';
  return `<div class="chat-reference">
    <button type="button" class="chat-memory-pick" data-chat-keepsake aria-label="移除回忆引用">
      <span>${esc(date)} · ${esc(item.title)}</span><b aria-hidden="true">×</b>
    </button>
    <label><input type="checkbox" data-chat-linked>联查相关心愿、日记与记忆</label>
  </div>`;
}

export function keepsakeWelcome(item:Keepsake) {
  const related = item.who ? '同一位推荐人还推荐过什么？' : '其他记录里还有类似的经历吗？';
  const first = item.bills.length ? '这次有哪些关联账单，花了多少？' : '这段回忆里有哪些细节？';
  return `<section class="chat-welcome">
    <div class="chat-welcome-heading"><div class="chat-emblem" aria-hidden="true">${chatIcon('spark')}</div>
      <div><div class="chat-eyebrow">问问拾光</div><h3>聊聊这段回忆</h3></div></div>
    <p>先在本机核对这条记录和关联账单。移除引用，就能回到普通聊天。</p>
    <div class="chat-starters">
      <button data-chat-prompt="${first}"><i>${chatIcon(item.bills.length?'ledger':'question')}</i>${item.bills.length?'核对花费':'回看细节'}</button>
      <button data-chat-prompt="${related}" data-include-related><i>${chatIcon('idea')}</i>${item.who?'其他推荐':'类似经历'}</button>
    </div>
    <p class="chat-auto-note">引用只在本次会话中有效。每次提问都可以选择只看本机，或核对摘录后交给模型分析。</p>
  </section>`;
}
