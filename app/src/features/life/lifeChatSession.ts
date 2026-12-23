import {deliveryOnStop} from '../../core/deliveryState';
import {getLifeNote} from '../../core/repo/lifeRepo';
import {requestToolTurn,ToolSupportError} from '../../core/repo/aiRepo';
import {runLiteTask,resetLiteSession,type LitePriorChatTurn} from '../../core/agentLite/runLiteTask';
import {nativeToolEndpoint,restoreToolMode} from '../../core/aiChatOptions';
import {runPersonalTask,type AgentOptions,type TaskAnswer} from '../../core/repo/taskAgent';
import {getExtensions} from '../../core/repo/extensionRepo';
import {isolated,canReviewText,newTurn,waitingForInput} from '../../core/agentTurn';
import {localOnly} from '../../core/outbound';
import type {PriorTurn} from '../../core/repo/agentContext';
import {consumeMemoryTurn,assertTurnFresh,formatMemoryTurnText,automaticMemoryTurn} from '../../core/repo/memoryTurn';
import { captureLifeTurn } from '../../core/repo/lifeCaptureRepo';
import { getLastAutoMemoryUndo, type AutoMemoryUndoSnapshot } from '../../core/repo/personalMemoryRepo';
import { recordTurnAndMaybeAutoSync } from '../../core/repo/memoryExtractor';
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
export const taskEvidence=new WeakMap<LifeChatMessage,TaskAnswer>();
const owners=new WeakMap<TaskAnswer,string>();
const hasMaterial=(m:LifeChatMessage)=>!!(m.photos?.length||m.photoRefs?.length||m.memoryContext||m.ledgerAnalysis||
  m.plannedLedger||m.plannedLife||m.localLedger||m.agent?.scope);
// 刷新后只能重新确认已显示的任务文字。不能重建原件、工具、权限、证据或位置。
function canRetainHistoryText(task:TaskAnswer){
  return !task.localOnly&&!task.records.length&&!task.cited?.length&&!task.references?.length&&!task.usedOrigin&&
    !task.localAppendix&&!task.place&&!task.proposal&&!task.skillDraft&&!task.skill&&!task.cancelled;
}
function agentHistory(messages:LifeChatMessage[],owner:string) {
  const history:PriorTurn[]=[];
  for(let i=messages.length-1;i>=0&&history.length<15;){
    const message=messages[i--];
    if(message.role==='user'){
      if(!message.unanswered||message.agent?.state!=='pending'||!canReviewText(message.agent)||
         hasMaterial(message)||localOnly(message.content))break;
      history.unshift({question:message.content,answer:{reply:'',sources:[],records:[],steps:[]},
        private:true,historical:true,unanswered:true});
      continue;
    }
    const user=messages[i--];
    if(user?.role!=='user'||user.unanswered||localOnly(user.content)||user.agent?.id!==message.agent?.id)break;
    const saved=taskEvidence.get(message);
    if(saved&&(owners.get(saved)!==owner||saved.reply!==message.content||saved.usedOrigin))break;
    if(message.memoryContext||user.memoryContext)break;
    const protectedText=hasMaterial(message)||hasMaterial(user);
    const sensitive=protectedText||isolated(message)||isolated(user);
    if(!saved&&sensitive&&(protectedText||!canReviewText(message.agent)||!canReviewText(user.agent)||
       user.agent?.state==='pending'&&!waitingForInput(user.agent)||message.agent?.state==='pending'&&!waitingForInput(message.agent)))break;
    const answer=saved??{reply:message.content,clarify:waitingForInput(message.agent),
      partial:message.agent?.state==='partial',sources:[],records:[],steps:[]};
    history.unshift({question:user.content,answer,private:sensitive,historical:sensitive&&!saved});
  }
  return history;
}

/**
 * 仅提取当前会话中纯文字普通聊天轮次，用于在离开聊天页或刷新后重建 agent-lite 上下文。
 * 严格排除任何含账单、日记、个人记忆、图片或限定任务范围的敏感轮次，绝不绕过撤回与隐私边界。
 */
function litePlainChatHistory(messages: LifeChatMessage[]): LitePriorChatTurn[] {
  const turns: LitePriorChatTurn[] = [];
  let chars = 0;
  for (let i = messages.length - 1; i >= 1 && turns.length < 12; ) {
    const assistant = messages[i];
    const user = messages[i - 1];
    if (assistant.role !== 'assistant' || user.role !== 'user') {
      i -= 1;
      continue;
    }
    i -= 2;
    if (user.unanswered || !assistant.content.trim() || localOnly(user.content)) continue;
    if (hasMaterial(user) || hasMaterial(assistant) || isolated(user) || isolated(assistant)) continue;
    if (user.agent?.id && assistant.agent?.id && user.agent.id !== assistant.agent.id) continue;
    const size = user.content.length + assistant.content.length;
    if (chars + size > 8_000 && turns.length > 0) break;
    chars += size;
    turns.unshift({ turnCursor: i + 1, user: user.content, assistant: assistant.content });
  }
  return turns;
}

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
  captureUndo?: AutoMemoryUndoSnapshot;
  agentStep?: string;
  agentNotice?: string;
  cancelled?: boolean;
  ledgerReview?: LifeLedgerReview;
  done: Promise<void>;
  stop(): void;
  subscribe(listener: () => void): () => void;
}

export function getActiveChatReply(key: string): ChatReply | undefined { return active.get(key); }

/** 仅在本次素材/目的地已获确认后启动。持有请求的是会话，而非聊天页面。 */
export function startChatReply(
  draft: LifeDraft, messageIndex: number, regenerate: boolean,
  options: {agent?:Pick<AgentOptions,'auto'|'today'|'origin'|'confirm'|'stopSignal'|'skillId'|'allowedSources'>} & Pick<LifeAiInput, 'photos' | 'localLookup' | 'lifeGrant' | 'queryGrant' | 'ledgerGrant' | 'memoryGrant' | 'expectedDestination'> & { captureAt?: number; skipRecall?: boolean; ledgerAnalysis?: boolean; ledgerReview?: LifeLedgerReview },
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
    void getSetting('life.aiEnabled').then(enabled => {
      if (!enabled) {
        resetLiteSession(draft.key);
        controller.abort();
      }
    });
  });
  active.set(draft.key, reply);
  const previous = draft.chatReply;
  draft.chatReply = { messageIndex, regenerate, status: 'waiting',
    content: previous?.messageIndex === messageIndex && previous.regenerate === regenerate ? previous.content : '',
    ...(options.ledgerAnalysis ? { ledgerAnalysis: true } : {}) };
  reply.done = (async () => {
    // 先保存用户消息和请求状态，再发送；保存失败时仍在内存中保留完整草稿。
    await persist();
    let failedQuestion:LifeChatMessage|undefined;
    try {
      if (signal.aborted) throw new Error('已停止');
      const question = draft.messages[messageIndex].content;
      const capture = !regenerate && options.captureAt != null && !options.ledgerAnalysis
        && !options.ledgerGrant && !options.queryGrant && !options.lifeGrant && !options.localLookup && !draft.aiExcluded && !draft.messages[messageIndex].ledgerAnalysis;
      const directQuery = draft.messages[messageIndex].agent?.scope==='search';
      const memoryAllowed = !options.agent?.allowedSources?.length || options.agent.allowedSources.includes('memory');
      const memoryGrant = options.memoryGrant ?? (capture && memoryAllowed && !directQuery && (!options.agent||options.agent.auto) && !options.skipRecall && options.expectedDestination && !options.photos?.length
        ? await automaticMemoryTurn(question, options.expectedDestination, draft.messages.slice(0,messageIndex)).catch(() => undefined) : undefined);
      const input: LifeAiInput = {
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
      };
      const destination=options.expectedDestination;
      const owner=JSON.stringify([draft.key,destination]);
      const agent=options.agent;
      const runAgent=async()=>{
        if(!destination||!agent)throw new Error('请先配置模型');
        const memory=memoryGrant?await consumeMemoryTurn(memoryGrant,question,destination):undefined;
        const before=draft.messages.slice(0,messageIndex);
        const history=agentHistory(before,owner);
        const saved=before.slice(-30).map(m=>({m,text:m.content,agent:JSON.stringify(m.agent)}));
        const check=async()=>{
          if(draft.aiExcluded||draft.messages[messageIndex]?.content!==question||
             saved.some(({m,text,agent},i)=>draft.messages[messageIndex-saved.length+i]!==m||
              m.content!==text||JSON.stringify(m.agent)!==agent))throw new Error('会话已变化');
          if(draft.noteId!=null){
            const note=await getLifeNote(draft.noteId);
            if(!note||note.deletedAt||note.aiExcluded||note.updatedAt!==draft.sourceUpdatedAt)throw new Error('原件已变化');
          }
          if(memory)await assertTurnFresh(memory);
        };
        await restoreToolMode(destination);
        const user=draft.messages[messageIndex];
        if(user.unanswered&&!regenerate&&!memory&&!hasMaterial(user)&&!options.ledgerAnalysis&&!options.photos?.length&&
          !localOnly(question)&&!draft.aiExcluded)failedQuestion=user;
        const memoryText = memory ? formatMemoryTurnText(memory) : undefined;
        // 普通聊天默认走本机智能体。显式综合任务和指定技能仍需完整的扩展目录。
        if (agent.auto !== false && !agent.skillId && nativeToolEndpoint(destination.baseUrl, destination.model)) {
          let requests = 0;
          try {
            return await runLiteTask({
              ...agent, signal, sessionKey:draft.key, turnCursor:messageIndex, regenerate,
              question, destination, check, memory:memoryText, initialTurns:litePlainChatHistory(before),
              onStep:input.onAgentStep, onSearch:input.onSearch,
              autoRecall:!memoryAllowed || options.skipRecall ? false : undefined,
              requestFn:(target,request) => {
                requests++;
                return requestToolTurn(target,request);
              },
            });
          } catch (error) {
            if (requests!==1 || !(error instanceof ToolSupportError && error.unsupported)) throw error;
            signal.throwIfAborted();
            agent.stopSignal?.throwIfAborted();
            resetLiteSession(draft.key);
            reply.agentNotice='当前模型不支持部分工具，已自动调整。';
          }
        }
        const assets=await getExtensions();
        return runPersonalTask({...agent,question,signal,destination,check,assets,history,memory:memoryText,
          manualMemory:memory?.automatic===false,onDelta:input.onDelta,onStep:input.onAgentStep});
      };
      const task=agent?await runAgent():undefined;
      failedQuestion=undefined;
      if(task?.cancelled){
        reply.cancelled=!signal.aborted&&!agent?.stopSignal?.aborted;
        throw new DOMException('已取消本次任务','AbortError');
      }
      const turn=task?{...task,lifeResult:[...task.records].reverse().find(r=>r.life)?.life,
        queryResult:[...task.records].reverse().find(r=>r.ledger)?.ledger,lookupResult:undefined}:await continueLifeChat(input);
      if (signal.aborted) throw new Error('已停止');
      if (regenerate) draft.messages.splice(messageIndex + 1);
      const answered = draft.messages[messageIndex];
      delete answered.unanswered;
      if (options.ledgerAnalysis||turn.lifeResult||turn.queryResult) answered.ledgerAnalysis = true;
      if (turn.lifeResult&&!turn.queryResult) answered.plannedLife = true;
      if (turn.queryResult) answered.plannedLedger = true;
      if (turn.lookupResult) answered.localLedger = true;
      // 多条取消后若仅重试较早的问题，让它和本次回答成对，不把后续未发送内容当作已获回复。
      if (messageIndex < draft.messages.length - 1) {
        draft.messages.splice(messageIndex, 1);
        draft.messages.push(answered);
      }
      if(task){
        const phase=task.state?.phase;
        const sensitive=!!(task.localOnly||task.steps.length||task.sources.length||task.catalog||task.skill||task.place||
          task.localAppendix||task.references?.length||task.usedOrigin||task.usedSessionLocalData||task.state?.pending);
        const state=task.localOnly?'task':phase==='waiting'||!phase&&task.clarify?'clarify':
          phase==='partial'||!phase&&task.partial?'partial':task.proposal||task.skillDraft?'proposal':
          task.sources.length||task.bindings?.length?'task':task.catalog?'catalog':sensitive?'task':'chat';
        const historical=state!=='chat'&&(state!=='clarify'||sensitive)&&canRetainHistoryText(task)&&
          !memoryGrant&&!options.ledgerAnalysis&&!hasMaterial(answered)&&!options.photos?.length;
        const parent=draft.messages.at(-2)?.agent;
        answered.agent=newTurn(state,waitingForInput(parent)?parent?.id:undefined,historical,sensitive);
      }else if(answered.agent)answered.agent={...answered.agent,state:'task'};
      const parsed = parseChatChartResponse(turn.reply);
      const chart = options.ledgerAnalysis ? options.ledgerReview && ledgerChatChart(options.ledgerReview) : parsed.chart;
      const chartUnavailable = options.ledgerReview && isChatChartQuestion(options.ledgerReview.question) && !chart;
      const text = options.ledgerAnalysis && parsed.chart ? parsed.text.trim() || '图表来自本次确认的本机汇总。' : turn.reply;
      draft.messages.push({ role: 'assistant', content: text + (chartUnavailable ? '\n\n图表暂时无法绘制，已保留文字回复。' : ''), repliedAt: Date.now(),
        ...(chart ? { chart } : {}),
        ...(memoryGrant ? { memoryContext: true } : {}),
        ...(turn.search ? { search: structuredClone(turn.search) } : {}),
        ...(answered.agent?{agent:{...answered.agent}}:{}),
        ...(turn.lifeResult&&!turn.queryResult ? {plannedLife:true} : {}),
        ...(turn.queryResult ? {plannedLedger:true} : {}),
        ...(turn.lookupResult ? {localLedger:true} : {}),
        ...(answered.ledgerAnalysis ? { ledgerAnalysis: true } : {}) });
      if(task){
        taskEvidence.set(draft.messages.at(-1)!,task);
        owners.set(task,owner);
      }
      if (options.ledgerReview && options.expectedDestination) reportEvidence.set(draft.messages.at(-1)!,{
        review:options.ledgerReview,destination:{...options.expectedDestination},
      });
      if (turn.lifeResult) lifeEvidence.set(draft.messages.at(-1)!,turn.lifeResult);
      if (turn.queryResult) queryEvidence.set(draft.messages.at(-1)!,turn.queryResult);
      if (turn.lookupResult) localEvidence.set(draft.messages.at(-1)!,turn.lookupResult);
      draft.chatReply = undefined;
      if (capture && !directQuery && (!task||answered.agent?.state==='chat')) {
        // 附加保存失败也必须保留已收到的正常回复。
        const beforeUndoId = getLastAutoMemoryUndo()?.id;
        reply.captureFeedback = await captureLifeTurn(draft, question, options.captureAt!, signal)
          .catch(() => signal.aborted ? '已停止自动保存' : '自动保存未完成，原话仍在聊天中');
        const afterUndo = getLastAutoMemoryUndo();
        if (afterUndo && afterUndo.id !== beforeUndoId) {
          reply.captureUndo = afterUndo;
        } else if (!signal.aborted && !options.photos?.length) {
          void recordTurnAndMaybeAutoSync({
            text: question,
            at: options.captureAt!,
            destination: options.expectedDestination,
          }).catch(() => {});
        }
      }
    } catch (error) {
      reply.error = error;
      const stopped=signal.aborted||options.agent?.stopSignal?.aborted||error instanceof DOMException&&error.name==='AbortError';
      const notice = deliveryOnStop(signal);
      if (notice) draft.chatReply!.content = [draft.chatReply!.content,notice].filter(Boolean).join('\n');
      draft.chatReply!.status = stopped ? 'stopped' : 'failed';
      // 只保留用户发起且确实中断的任务。检查点和失败原因均不参与后续回读。
      if(failedQuestion&&failedQuestion===draft.messages[messageIndex]&&!draft.aiExcluded){
        if(!stopped)failedQuestion.agent=newTurn('pending',undefined,true);
        else if(canReviewText(failedQuestion.agent))delete failedQuestion.agent;
      }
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
      const detached = listeners.size === 0;
      notify();
      listeners.clear();
      if (detached) resetLiteSession(draft.key);
    }
  })();
  return reply;
}
