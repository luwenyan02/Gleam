import { parseChatChartResponse, type ChatChart } from '../../core/chatChart';
import { esc } from '../../core/esc';
import type { LifeLedgerReview } from '../../core/repo/lifeLedgerContextRepo';
import type { LifeChatMessage, LifeDraft } from '../../core/types';
import { chatChartHtml } from './chatChart';
import { chatIcon } from './chatIcons';
import { renderChatText } from './chatText';
import { queryResultsHtml } from './ledgerQueryView';
import { lookupResultsHtml } from './ledgerLookupResults';
import { lifeEvidence, taskEvidence } from './lifeChatSession';
import { lifeLedgerResultHtml } from './lifeLedgerResult';
import { lifeResultsHtml } from './lifeEvidenceView';
import { receipt } from './taskHistory';

/** 绘图数据留给本机组件；流式正文照常显示，失败时仍能查看原始片段。 */
export function streamingReplyText(text: string): string {
  const parsed = parseChatChartResponse(text);
  if (parsed.chart) return parsed.text;
  const start = text.search(/^[ \t]*```gleam-chart[ \t]*\r?\n/m);
  return start < 0 ? text : text.slice(0, start);
}

export interface CancelledTurnInfo {
  question: LifeChatMessage;
  regenerate: boolean;
  text: string;
}

export interface ChatMessagesRenderInput {
  draft: LifeDraft;
  sending: boolean;
  streamedReply: string;
  failedMessageIndex?: number;
  failedRegenerate: boolean;
  cancelledTurns: WeakMap<LifeChatMessage, CancelledTurnInfo>;
  messagePhotoUrls: Map<number, string>;
  ledgerResults: Map<number, LifeLedgerReview>;
  messageChart: (message: LifeChatMessage) => ChatChart | undefined;
  replyText: (message: LifeChatMessage) => string;
  memoryLabel: (message: LifeChatMessage) => string;
  formatReplyTime: (ts?: number) => string;
  keepsakeWelcomeHtml?: string;
  summaryCardHidden: boolean;
  readyToSummarize: boolean;
}

export function buildChatWelcomeHtml(): string {
  return [
    '<section class="chat-welcome">',
    `<div class="chat-welcome-heading"><div class="chat-emblem" aria-hidden="true">${chatIcon('spark')}</div>`,
    '<div><div class="chat-eyebrow">一处随时能坐坐的地方</div><h3>你好，我是拾光</h3></div></div>',
    '<p>今天有什么小事、想法，或查查账单和记录？</p>',
    '<div class="chat-starters">',
    `<button data-chat-prompt="今天有件小事，想和你聊聊。"><i>${chatIcon('chat')}</i>聊聊今天</button>`,
    `<button data-chat-prompt="我有一个想法，想请你帮我一起想想。"><i>${chatIcon('idea')}</i>帮我想想</button>`,
    `<button data-chat-prompt="我有个问题，想请你解释一下："><i>${chatIcon('question')}</i>解答问题</button>`,
    `<button data-agent-report data-chat-prompt="帮我分析一下我这个月的消费情况。"><i>${chatIcon('ledger')}</i>分析消费</button>`,
    '</div>',
    '<p class="chat-auto-note">偏好与随记默认自动保存，可在「记忆」中调整。</p>',
    '</section>',
  ].join('');
}

export function buildSummaryCardHtml(draft: LifeDraft, hidden: boolean, ready: boolean): string {
  if (hidden || (!ready && !draft.summaryProposal)) return '';
  const stale = !!draft.summaryProposal
    && (draft.summaryProposal.sourceMessageCount < draft.messages.length || draft.photos.length > 0);
  const title = stale
    ? '已有建议稿，对话已有新内容'
    : draft.summaryProposal ? '已有一版建议稿' : '已经有一个值得留下的片段了';
  const desc = stale
    ? '建议稿不会自动覆盖你的修改；需要时可手动重新整理。'
    : '想把这段话整理成一条记录吗？';
  const primary = draft.summaryProposal ? '查看建议稿' : '生成记录';
  return [
    '<section class="life-summary-card">',
    `<strong>${title}</strong>`,
    `<p>${desc}</p>`,
    `<div><button class="btn primary" data-life-chat-summary>${primary}</button><button class="btn ghost" data-life-chat-continue>再聊聊</button></div>`,
    '</section>',
  ].join('');
}

export function buildStreamingBubbleHtml(streamedReply: string, sending: boolean): string {
  if (!streamedReply) return '';
  const cls = sending ? 'chat-streaming' : 'chat-incomplete';
  const aria = sending ? '正在回复' : '未完成的回复';
  const textHtml = renderChatText(sending ? streamingReplyText(streamedReply) : streamedReply);
  const actions = !sending
    ? `<div class="chat-message-actions"><button data-chat-copy="incomplete" aria-label="复制未完成的回复" title="复制">${chatIcon('copy')}</button></div>`
    : '';
  return `<article class="life-chat-bubble assistant ${cls}" aria-label="${aria}"><div class="chat-speaker"><i aria-hidden="true">${chatIcon('spark')}</i>拾光 AI</div><div class="chat-message-content"><div class="chat-message-text">${textHtml}</div></div>${actions}</article>`;
}

export function renderChatMessagesHtml(input: ChatMessagesRenderInput): string {
  const { draft, sending, streamedReply, failedMessageIndex, failedRegenerate, cancelledTurns } = input;
  const welcome = !draft.messages.length
    ? (input.keepsakeWelcomeHtml ?? buildChatWelcomeHtml())
    : '';

  const messagesHtml = draft.messages.map((message, index) => {
    const sources = [
      ...(message.photos ?? []).map((photo) => ({
        src: photo.dataUrl || input.messagePhotoUrls.get(photo.attachmentId!),
        ref: photo.attachmentId,
      })),
      ...(message.photoRefs ?? []).map((ref) => ({ src: input.messagePhotoUrls.get(ref), ref })),
    ];
    const chart = input.messageChart(message);
    const review = lifeEvidence.get(message);
    const result = review?.result;
    const replyTime = input.formatReplyTime(message.repliedAt);
    const cancelled = cancelledTurns.get(message);
    const retryIndex = cancelled ? draft.messages.indexOf(cancelled.question) : failedMessageIndex;
    const retryRegenerate = cancelled?.regenerate ?? failedRegenerate;

    const failure = (cancelled || failedMessageIndex === index) && retryIndex != null && retryIndex >= 0
      ? `<div class="life-chat-failed" data-chat-message-index="${index}" ${cancelled ? 'data-chat-cancelled' : ''}><span>${esc(cancelled?.text ?? '未完成')}</span><button class="chip" data-life-chat-retry="${retryIndex}" data-retry-regenerate="${retryRegenerate}">重试</button></div>`
      : '';

    const regenBtn = index === draft.messages.length - 1 && !taskEvidence.get(message)?.retrySummary
      ? `<button data-chat-regenerate aria-label="重新回答" title="重新回答">${chatIcon('retry')}</button>`
      : '';
    const timeTag = replyTime
      ? `<time class="chat-reply-time" datetime="${new Date(message.repliedAt!).toISOString()}" title="${esc(new Date(message.repliedAt!).toLocaleString())}" aria-label="回复时间 ${replyTime}">${replyTime}</time>`
      : '';
    const actions = message.role === 'assistant'
      ? `<div class="chat-message-actions"><button data-chat-copy="${index}" aria-label="复制第 ${index + 1} 条消息" title="复制">${chatIcon('copy')}</button>${regenBtn}${timeTag}</div>`
      : '';

    const speaker = message.role === 'assistant'
      ? `<div class="chat-speaker"><i aria-hidden="true">${chatIcon('spark')}</i>拾光 AI${input.memoryLabel(message)}</div>`
      : '';
    const textHtml = message.role === 'user' ? esc(message.content) : renderChatText(input.replyText(message));
    const chartHtml = chart
      ? `<div data-chat-chart>${chatChartHtml(chart)}${message.ledgerAnalysis ? '<p class="sub chat-chart-source">本机账本快照 · 本次确认范围</p>' : ''}<div class="chat-chart-actions"><button class="chip" data-chat-chart-save="${index}">保存 PNG</button><button class="chip" data-chat-chart-share="${index}">分享图表</button></div></div>`
      : '';
    const photosHtml = sources.length
      ? `<div class="life-chat-message-photos">${sources.map(({ src, ref }, photoIndex) => (
          `<button class="chat-image-link" data-chat-image="${index}:${photoIndex}" aria-label="查看第 ${photoIndex + 1} 张图片">${
            src
              ? `<img src="${esc(src)}" alt="本轮照片 ${photoIndex + 1}">`
              : `<span>图片加载中</span><img hidden data-chat-photo-ref="${ref}" alt="本轮照片 ${photoIndex + 1}">`
          }</button>`
        )).join('')}</div>`
      : '';

    const extras = [
      result ? lifeResultsHtml(result, index, sending, !review?.showRecords) : '',
      lookupResultsHtml(message, index, sending),
      queryResultsHtml(message, index, sending, index === draft.messages.length - 1),
      input.ledgerResults.has(index) ? lifeLedgerResultHtml(input.ledgerResults.get(index)!, index, sending) : '',
      receipt(message, index, sending),
    ].join('');

    return `<article class="life-chat-bubble ${message.role}">${speaker}<div class="chat-message-content"><div class="chat-message-text">${textHtml}</div>${chartHtml}${photosHtml}</div>${extras}${actions}</article>${failure}`;
  }).join('');

  const streaming = buildStreamingBubbleHtml(streamedReply, sending);
  const card = buildSummaryCardHtml(draft, input.summaryCardHidden, input.readyToSummarize);
  return `${welcome}${messagesHtml}${streaming}${card}`;
}

/** 尾行保留操作区宽度，按钮在气泡内右对齐，不再单独占据气泡外的一行。 */
export function attachMessageActionSlots(messagesEl: HTMLElement): void {
  messagesEl.querySelectorAll<HTMLElement>('.chat-message-actions').forEach((actions) => {
    const content = actions.parentElement!.querySelector<HTMLElement>('.chat-message-content')!;
    const text = content.querySelector<HTMLElement>('.chat-message-text')!;
    const slot = document.createElement('span');
    slot.className = 'chat-action-slot';
    slot.setAttribute('aria-hidden', 'true');
    slot.style.width = `${actions.querySelectorAll('button').length * 44 + (actions.querySelector('.chat-reply-time') ? 52 : 0) + 8}px`;
    let tail = text.lastElementChild as HTMLElement | null;
    while (tail?.matches('ul,ol,li') && tail.lastElementChild?.matches('ul,ol,li,p')) {
      tail = tail.lastElementChild as HTMLElement;
    }
    if (content.querySelector('.life-chat-message-photos,[data-chat-chart]') || tail?.matches('pre,.chat-table-scroll,hr')) {
      slot.classList.add('chat-action-slot-block');
      // 导出入口下方为回复操作保留完整触控行，避免命中区域互相覆盖。
      if (content.querySelector('[data-chat-chart]')) slot.style.height = '44px';
      content.append(slot);
    } else if (actions.parentElement!.classList.contains('user')) {
      text.append(slot);
    } else {
      (tail ?? text).append(slot);
    }
    content.append(actions);
  });
}
