import { chatLookup } from '../../core/chatLookup';
import { automaticMemoryTurn } from '../../core/repo/memoryTurn';
import { captureLifeTurn } from '../../core/repo/lifeCaptureRepo';
import type { LifeDraft, LifeChatMessage } from '../../core/types';
import type { LifeReview } from '../../core/repo/lifePlanner';
import type { QueryReview, ReportBase } from '../../core/repo/ledgerPlanner';
import type { LedgerLookupResult } from '../../core/repo/ledgerLookup';
import { continueLifeChat, type LifeAiInput } from '../../core/repo/lifeAiRepo';
import { putLifeDraft } from '../../core/repo/lifeDraftRepo';
import { getSetting } from '../../core/repo/settingsRepo';
import { on } from '../../core/store';
import type { LifeLedgerReview } from '../../core/repo/lifeLedgerContextRepo';
import { parseChatChartResponse } from '../../core/chatChart';
import { isChatChartQuestion, ledgerChatChart } from '../../core/lifeChatChart';
import { copyLifeDraft, lifeDraftPhotos } from '../../core/lifeDraftPhotos';

// 只标记当前页面中已完成的本机读取，无原始参数或模型思考内容，刷新后随核对卡一起释放。
export const lifeEvidence = new WeakMap<LifeChatMessage,LifeReview>();
export const queryEvidence = new WeakMap<LifeChatMessage,QueryReview>();
export const localEvidence = new WeakMap<LifeChatMessage,LedgerLookupResult>();
export const reportEvidence = new WeakMap<LifeChatMessage,ReportBase>();
export const ledgerSteps = new WeakMap<LifeLedgerReview, string[]>();
export const unsavedChatDrafts = new Map<string, LifeDraft>();
interface DraftWrite {
  copy: LifeDraft;
  photoSources: ReturnType<typeof lifeDraftPhotos>;
  waiters: Array<{ resolve(): void; reject(error: unknown): void }>;
}
interface DraftWrites { pending?: DraftWrite; }
const writes = new Map<string, DraftWrites>();
const active = new Map<string, ChatReply>();
const CHECKPOINT_INTERVAL = 1000;

export function stageChatDraft(draft: LifeDraft): LifeDraft {
  draft.chatUpdatedAt = Math.max(Date.now(), (draft.chatUpdatedAt ?? 0) + 1);
  const copy = { ...draft };
  unsavedChatDrafts.set(draft.key, copy);
  return copy;
}

async function writeChatDrafts(key: string, queue: DraftWrites): Promise<void> {
  try {
    while (queue.pending) {
      const batch = queue.pending;
      queue.pending = undefined;
      try {
        const pictures = lifeDraftPhotos(batch.copy);
        pictures.forEach((photo, index) => {
          const original = batch.photoSources[index];
          if (original.attachmentId != null) Object.assign(photo, original);
        });
        await putLifeDraft(batch.copy);
        pictures.forEach((photo, index) => {
          if (photo.attachmentId != null) Object.assign(batch.photoSources[index], photo);
        });
        if (unsavedChatDrafts.get(key) === batch.copy) unsavedChatDrafts.delete(key);
        for (const waiter of batch.waiters) waiter.resolve();
      } catch (error) {
        for (const waiter of batch.waiters) waiter.reject(error);
      }
    }
  } finally {
    if (writes.get(key) === queue) writes.delete(key);
  }
}

/** 在途写入不取消；后续调用合并为最新快照，落盘后才结算对应调用。 */
export function persistChatDraft(draft: LifeDraft): Promise<void> {
  stageChatDraft(draft);
  const copy = copyLifeDraft(draft);
  const photoSources = lifeDraftPhotos(draft);
  unsavedChatDrafts.set(copy.key, copy);
  const key = copy.key;
  const queue = writes.get(key) ?? {};
  const start = !writes.has(key);
  if (start) writes.set(key, queue);
  const current = new Promise<void>((resolve, reject) => {
    if (queue.pending) {
      queue.pending.copy = copy;
      queue.pending.photoSources = photoSources;
      queue.pending.waiters.push({ resolve, reject });
    } else queue.pending = { copy, photoSources, waiters: [{ resolve, reject }] };
  });
  if (start) void Promise.resolve().then(() => writeChatDrafts(key, queue));
  return current;
}

export interface ChatReply {
  draft: LifeDraft;
  running: boolean;
  error?: unknown;
  saveFailed: boolean;
  captureFeedback?: string;
  agentStep?: string;
  ledgerReview?: LifeLedgerReview;
  done: Promise<void>;
  stop(): void;
  subscribe(listener: () => void): () => void;
}

export function getActiveChatReply(key: string): ChatReply | undefined { return active.get(key); }

/** 仅在本次素材/目的地已获确认后启动。持有请求的是会话，而非聊天页面。 */
export function startChatReply(
  draft: LifeDraft, messageIndex: number, regenerate: boolean,
  options: Pick<LifeAiInput, 'photos' | 'localLookup' | 'lifeGrant' | 'queryGrant' | 'ledgerGrant' | 'memoryGrant' | 'expectedDestination'> & { captureAt?: number; skipRecall?: boolean; ledgerAnalysis?: boolean; ledgerReview?: LifeLedgerReview },
): ChatReply {
  const running = active.get(draft.key);
  if (running) return running;
  const controller = new AbortController();
  const signal = controller.signal;
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reply: ChatReply = {
    draft, running: true, saveFailed: false, ledgerReview: options.ledgerReview, done: Promise.resolve(),
    stop: () => {
      if (!reply.running || signal.aborted) return;
      controller.abort();
      if (draft.chatReply) draft.chatReply.status = 'stopped';
      flush();
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const notify = () => { for (const listener of listeners) listener(); };
  const persist = async () => {
    try { await persistChatDraft(draft); reply.saveFailed = false; }
    catch { reply.saveFailed = true; }
  };
  const flush = () => { clearTimeout(timer); timer = undefined; void persist(); };
  const scheduleSave = () => { if (timer == null) timer = setTimeout(flush, CHECKPOINT_INTERVAL); };
  const onHidden = () => { if (document.visibilityState === 'hidden') flush(); };
  // 浏览器/系统可能终止进程；尽量提前落盘，重启只恢复检查点，不自动调用付费接口。
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onHidden);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', flush);
  const off = on('settings-changed', () => {
    void getSetting('life.aiEnabled').then(enabled => { if (!enabled) controller.abort(); });
  });
  active.set(draft.key, reply);
  const previous = draft.chatReply;
  draft.chatReply = { messageIndex, regenerate, status: 'waiting',
    content: previous?.messageIndex === messageIndex && previous.regenerate === regenerate ? previous.content : '',
    ...(options.ledgerAnalysis ? { ledgerAnalysis: true } : {}) };
  reply.done = (async () => {
    // 先保存用户消息和请求状态，再发送；保存失败时仍在内存中保留完整草稿。
    await persist();
    try {
      if (signal.aborted) throw new Error('已停止');
      const question = draft.messages[messageIndex].content;
      const capture = !regenerate && options.captureAt != null && !options.ledgerAnalysis
        && !options.ledgerGrant && !options.queryGrant && !options.lifeGrant && !options.localLookup && !draft.aiExcluded && !draft.messages[messageIndex].ledgerAnalysis;
      const lookup = !options.photos?.length && chatLookup(draft.messages.slice(Math.max(0, messageIndex - 2), messageIndex + 1));
      const directQuery = lookup && lookup.kind !== 'offline';
      const memoryGrant = options.memoryGrant ?? (capture && !directQuery && !options.skipRecall && options.expectedDestination && !options.photos?.length
        ? await automaticMemoryTurn(question, options.expectedDestination, draft.messages.slice(0,messageIndex)).catch(() => undefined) : undefined);
      const turn = await continueLifeChat({
        memoryGrant,
        body: '', messages: structuredClone(draft.messages.slice(0, messageIndex + 1)
          .filter((message, index) => index === messageIndex || !message.unanswered)),
        photos: options.photos, lifeGrant: options.lifeGrant, queryGrant: options.queryGrant, localLookup: options.localLookup, ledgerGrant: options.ledgerGrant, expectedDestination: options.expectedDestination,
        signal, noteId: draft.noteId, sourceUpdatedAt: draft.sourceUpdatedAt,
        onAgentStep: step => {
          if (signal.aborted || !reply.running) return;
          reply.agentStep = '正在' + step + '…';
          if (options.ledgerReview) {
            const steps = ledgerSteps.get(options.ledgerReview) ?? [];
            steps.push(step);
            ledgerSteps.set(options.ledgerReview,steps);
          }
          notify();
        },
        onSearch: search => {
          if (signal.aborted || !reply.running) return;
          draft.chatReply!.search = structuredClone(search);
          scheduleSave();
          notify();
        },
        onDelta: content => {
          if (signal.aborted || !reply.running || content.length > 12_000) return;
          draft.chatReply!.content = content;
          draft.chatReply!.status = 'streaming';
          // 固定间隔而非防抖，连续长回复也会定期保存。
          scheduleSave();
          notify();
        },
      });
      if (signal.aborted) throw new Error('已停止');
      if (regenerate) draft.messages.splice(messageIndex + 1);
      const answered = draft.messages[messageIndex];
      delete answered.unanswered;
      if (options.ledgerAnalysis) answered.ledgerAnalysis = true;
      if (turn.lifeResult) answered.plannedLife = true;
      if (turn.queryResult) answered.plannedLedger = true;
      if (turn.lookupResult) answered.localLedger = true;
      // 多条取消后若仅重试较早的问题，让它和本次回答成对，不把后续未发送内容当作已获回复。
      if (messageIndex < draft.messages.length - 1) {
        draft.messages.splice(messageIndex, 1);
        draft.messages.push(answered);
      }
      const parsed = parseChatChartResponse(turn.reply);
      const chart = options.ledgerAnalysis ? options.ledgerReview && ledgerChatChart(options.ledgerReview) : parsed.chart;
      const chartUnavailable = options.ledgerReview && isChatChartQuestion(options.ledgerReview.question) && !chart;
      const text = options.ledgerAnalysis && parsed.chart ? parsed.text.trim() || '图表来自本次确认的本机汇总。' : turn.reply;
      draft.messages.push({ role: 'assistant', content: text + (chartUnavailable ? '\n\n图表暂时无法绘制，已保留文字回复。' : ''), repliedAt: Date.now(),
        ...(chart ? { chart } : {}),
        ...(memoryGrant ? { memoryContext: true } : {}),
        ...(turn.search ? { search: structuredClone(turn.search) } : {}),
        ...(turn.lifeResult ? {plannedLife:true} : {}),
        ...(turn.queryResult ? {plannedLedger:true} : {}),
        ...(turn.lookupResult ? {localLedger:true} : {}),
        ...(options.ledgerAnalysis ? { ledgerAnalysis: true } : {}) });
      if (options.ledgerReview && options.expectedDestination) reportEvidence.set(draft.messages.at(-1)!,{
        review:options.ledgerReview,destination:{...options.expectedDestination},
      });
      if (turn.lifeResult) lifeEvidence.set(draft.messages.at(-1)!,turn.lifeResult);
      if (turn.queryResult) queryEvidence.set(draft.messages.at(-1)!,turn.queryResult);
      if (turn.lookupResult) localEvidence.set(draft.messages.at(-1)!,turn.lookupResult);
      draft.chatReply = undefined;
      if (capture && !directQuery) {
        // 附加保存失败也必须保留已收到的正常回复。
        reply.captureFeedback = await captureLifeTurn(draft, question, options.captureAt!, signal)
          .catch(() => signal.aborted ? '已停止自动保存' : '自动保存未完成，原话仍在聊天中');
      }
    } catch (error) {
      reply.error = error;
      draft.chatReply!.status = signal.aborted ? 'stopped' : 'failed';
      if (['enabled', 'searching'].includes(draft.chatReply!.search?.status ?? '')) {
        draft.chatReply!.search = { status: 'failed', sources: [] };
      }
    } finally {
      clearTimeout(timer);
      off();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onHidden);
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', flush);
      await persist();
      reply.running = false;
      active.delete(draft.key);
      notify();
      listeners.clear();
    }
  })();
  return reply;
}
