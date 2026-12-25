import {localOnly} from '../../core/outbound';
import {turnScope,scopes} from '../../core/agentTurn';
import {taskEvidence} from './lifeChatSession';
import {authorizeLiteSend,getLiteSendWindow,getLiteSendSources,revokeLiteSend,getGrantedLiteSources,resetLiteSession,revokeLiteSessionConsent} from '../../core/agentLite/runLiteTask';
import {nativeToolEndpoint,restoreToolMode} from '../../core/aiChatOptions';
import {formatModelDestination} from '../../core/aiModels';
import {receipt,referredLife,recheckHistory} from './taskHistory';
import {browseCatalog,reviewTask,chooseOrigin,showDirections} from './taskPanel';
import { openAssistantAction } from './assistantAction';
import { openExtensions,openSkillDraft } from './extensionSettings';
import { taskMenu,type TaskMode } from './taskPanel';
import { recheckLedgerTurn } from './ledgerQueryView';
import type { Keepsake } from '../../core/keepsake';
import { isKeepsakeCurrent } from '../../core/repo/keepsakeRepo';
import { keepsakeComposer, keepsakeWelcome } from './keepsakeChat';
import { openMomentDiary } from './momentDiary';
import { grantMemoryTurn, recallTopic } from '../../core/repo/memoryTurn';
import { lifeFragments } from '../../core/lifeFragments';
import { undoAutoMemoryBatch, type PersonalMemory } from '../../core/repo/personalMemoryRepo';
import { subscribeAutoMemorySynced } from '../../core/repo/memoryExtractor';
import { openPersonalMemorySheet } from './personalMemorySheet';
import { esc } from '../../core/esc';
import { lifeDraftPhotos } from '../../core/lifeDraftPhotos';
import { prepareLifeSummary } from '../../core/lifeSummaryContext';
import { VoiceDraftCheckpoint } from '../../core/voiceTranscript';
import type { LifeChatMessage, LifeDraft, LifeNote } from '../../core/types';
import { getAttachment, getLifeNote } from '../../core/repo/lifeRepo';
import { claimLegacyLifeChatDraft, getLifeDraft, listLifeChatSessions, migrateLifeDraft, saveLifeDraft, newLifeChatDraft, reconcileLifeChatDraft, recoverLifeChatDraft, type LifeChatSourceState, type LifeChatSession } from '../../core/repo/lifeDraftRepo';
import { formatLifeVoiceReply, generateLifeSummary, getLifeAiDestination } from '../../core/repo/lifeAiRepo';
import { on } from '../../core/store';
import { getSetting } from '../../core/repo/settingsRepo';
import { prepareReceipt } from '../entry/receiptEditor';
import { confirmLifeAi, getLifeChatDestination } from './lifeAiConsent';
import { registerSubpage, openSubpage, closeSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { closeSheet, openSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';
import { openLifeSummarySheet } from './lifeSummarySheet';
import './lifeAi.css';
import './lifeChat.css';
import { renderChatText } from './chatText';
import { openLifeVoice } from './lifeVoice';
import { VoiceReplyLayouts } from './voiceReplyLayout';
import { chatIcon } from './chatIcons';
import { formatChatReplyTime } from './chatReplyTime';
import { openAiSettings } from '../settings/settings';
import { AiConfigError } from '../../core/repo/aiRepo';
import { type LifeLedgerReview, type LifeLedgerScope } from '../../core/repo/lifeLedgerContextRepo';
import { confirmLifeLedgerAi } from './lifeLedgerConsent';
import { planLedgerLookup } from '../../core/ledgerLookupPlan';
import { dayKey } from '../../core/repo/entryRepo';
import { ledgerRequest as planRequest } from '../../core/ledgerPlan';
import { lifeRequest } from '../../core/lifeSearchPlan';
import { browseText, localLifeRead } from '../../core/repo/lifeBrowse';
import { prepareLife, approveLife, type LifeGrant } from '../../core/repo/lifePlanner';
import { bindLifeResults, chooseLifeFocus, confirmLifeSearch, lifeResultsHtml } from './lifeEvidenceView';
import { prepareQuery, queryModelConfigured, type QueryGrant } from '../../core/repo/ledgerPlanner';
import { bindQueryResults, confirmQuery, queryResultsHtml } from './ledgerQueryView';
import { bindLookupResults, lookupResultsHtml } from './ledgerLookupResults';
import { getActiveChatReply, lifeEvidence, queryEvidence, reportEvidence, persistChatDraft, stageChatDraft, startChatReply, unsavedChatDrafts, type ChatReply } from './lifeChatSession';
import { bindLifeLedgerResults, lifeLedgerResultHtml } from './lifeLedgerResult';
import { parseChatChartResponse, validateChatChart, type ChatChart } from '../../core/chatChart';
import { chatChartHtml, bindChatCharts, chatChartPng } from './chatChart';
import { openChatImagePreview } from './chatImagePreview';
import { saveImageFile, shareImageFile } from '../../shared/imageExport';
import './chatChart.css';

const needsAiConfig = (error: unknown): boolean => error instanceof AiConfigError
  || (error instanceof Error && error.message === '请先在设置中配置 AI 接口和模型');

interface Launch { task?:boolean; keepsake?: Keepsake; draft: LifeDraft; existing?: LifeNote; sessionVersion: number; sourceState: LifeChatSourceState; }
let pendingLaunch: Launch | undefined;
const chatSessionVersions = new Map<string, number>();

function nextSessionVersion(key: string): number {
  const version = (chatSessionVersions.get(key) ?? 0) + 1;
  chatSessionVersions.set(key, version);
  return version;
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('照片读取失败'));
    reader.readAsDataURL(blob);
  });
}


function messageChart(message: LifeChatMessage): ChatChart | undefined {
  try { return message.role === 'assistant' && message.chart ? validateChatChart(message.chart) : undefined; }
  catch { return undefined; } // 损坏的旧附件不阻断原对话。
}

// memoryContext 是保留在消息上的隐私边界，重总结不能擦掉它或据此声称再次发过记忆。
function memoryLabel(message: LifeChatMessage): string {
  if (!message.memoryContext) return '';
  const task = taskEvidence.get(message);
  if (task?.summaryMemoryUsed === false) return '';
  if (!task && (message.agent?.state === 'task' || message.agent?.state === 'partial')) return ' · 本轮涉及记忆';
  return ' · 已参考记忆';
}

function replyText(message: LifeChatMessage): string {
  const review = lifeEvidence.get(message);
  const text = (!taskEvidence.has(message) && review ? browseText(review) : undefined) ?? message.voiceDisplay ?? message.content;
  return messageChart(message) ? parseChatChartResponse(text).text.trim() : text;
}

/** 绘图数据留给本机组件；流式正文照常显示，失败时仍能查看原始片段。 */
function streamingReplyText(text: string): string {
  const parsed = parseChatChartResponse(text);
  if (parsed.chart) return parsed.text;
  const start = text.search(/^[ \t]*```gleam-chart[ \t]*\r?\n/m);
  return start < 0 ? text : text.slice(0, start);
}

const validPhotoData = (url: string) => /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]*={0,2}$/.test(url);

function photoBlob(dataUrl: string): Blob {
  if (!validPhotoData(dataUrl)) throw new Error('图片格式不可用');
  const [header, body] = dataUrl.split(',');
  return new Blob([Uint8Array.from(atob(body), char => char.charCodeAt(0))], { type: header.slice(5).split(';')[0] });
}

/** 注册独立全屏聊天子页。 */
export function initLifeChat(): void {
  registerSubpage('sp-life-chat', { title: '和拾光聊聊', render(el) {
    const launch = pendingLaunch;
    pendingLaunch = undefined;
    if (!launch) { el.innerHTML = '<p class="sub">对话暂时没有打开。</p>'; return; }
    renderChat(el, launch);
  } });
}

// 原件只在本次页面中引用。进入时不写草稿，不复用或覆盖上一次会话。
export async function openKeepsakeChat(item: Keepsake): Promise<void> {
  try {
    if (!await isKeepsakeCurrent(item)) throw new Error('回忆已变化或不可用，请返回重新选择');
    const key = `chat:session:${crypto.randomUUID()}`;
    const draft = await newLifeChatDraft(key);
    pendingLaunch = { draft, keepsake: item, sourceState:'ready', sessionVersion:nextSessionVersion(key) };
    openSubpage('sp-life-chat');
  } catch (error) { showToast(error instanceof Error ? error.message : '暂时无法打开这段回忆'); }
}

/** 洞察只预填问题。用户可以改写、取消或切换任务，再决定是否发送。 */
export async function openQuestionDraft(text:string):Promise<void> {
  const key='chat:session:'+crypto.randomUUID();
  const draft=await newLifeChatDraft(key);
  draft.pendingReply=text.slice(0,8000);
  pendingLaunch={draft,task:true,sourceState:'ready',sessionVersion:nextSessionVersion(key)};
  openSubpage('sp-life-chat');
}

/** 新会话使用 chat:new；已有记录的会话始终以完整 conversation 为基线。 */
export async function openLifeChat(options: { noteId?: number } = {}): Promise<void> {
  try {
    let existing = options.noteId == null ? undefined : await getLifeNote(options.noteId);
    if (options.noteId != null && (!existing || existing.deletedAt)) throw new Error('这条记录已不在当前生活时间流中');
    const latest = existing ? undefined : (await listLifeChatSessions({ limit: 1, draftsOnly: true }))[0];
    const key = existing ? `chat:note:${existing.id}` : latest?.key ?? 'chat:new';
    const stored = unsavedChatDrafts.get(key) ?? await getLifeDraft(key) ?? await claimLegacyLifeChatDraft(key, existing ? [`note:${existing.id}`] : ['new']);
    const active = getActiveChatReply(key);
    if (!existing && (stored?.noteId ?? latest?.noteId) != null) existing = await getLifeNote((stored?.noteId ?? latest?.noteId)!);
    const draft = active?.draft ?? (stored ? migrateLifeDraft(stored) : await newLifeChatDraft(key, existing));
    const sourceState = await reconcileLifeChatDraft(draft, existing, !!active?.running);
    pendingLaunch = { draft, existing, sourceState, sessionVersion: nextSessionVersion(key) };
    openSubpage('sp-life-chat');
  } catch (error) { showToast(error instanceof Error ? error.message : '对话暂时打不开'); }
}

const LITE_RESET_SETTING_KEYS = new Set(['ai.providerId', 'ai.baseUrl', 'ai.model', 'ai.apiKey', 'life.aiEnabled']);
export function shouldResetLiteOnSettingChange(key?: string): boolean {
  return !!key && LITE_RESET_SETTING_KEYS.has(key);
}

function renderChat(host: HTMLElement, launch: Launch): void {
  const { draft, sessionVersion } = launch;
  let existing = launch.existing;
  let keepsake = launch.keepsake;
  const referenced = new WeakMap<LifeChatMessage, boolean>();
  let sourceState = launch.sourceState;
  // 存储失败后重开的内存快照仍待落盘，不能视作只读的已保存会话。
  let dirtyVersion = unsavedChatDrafts.has(draft.key) ? 1 : 0, savedVersion = 0;
  const sessionKey = draft.key;
  let disposed = false;
  let sending = false;
  let readyToSummarize = !!draft.summaryProposal;
  let summaryCardHidden = false;
  let saved = false;
  let failedMessageIndex: number | undefined;
  let failedRegenerate = false;
  const cancelledTurns = new Map<LifeChatMessage, { question: LifeChatMessage; regenerate: boolean; text: string }>();
  let controller: AbortController | undefined;
  // 用户停止任务可保留本页已查资料。页面关闭或授权撤销仍中止整个会话请求。
  let taskStop: AbortController | undefined;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let streamedReply = '';
  let paintedReply = '';
  let replyPaint: number | undefined;
  let streamBubble: HTMLElement | undefined;
  let composerState = '';
  let stopVoice: (() => void) | undefined;
  let voiceOpen = false;
  let voicePaint: number | undefined;
  const voiceNodes = new WeakMap<LifeChatMessage, HTMLElement>();
  const voiceDirty = new Set<LifeChatMessage>();
  const voiceIndices = new WeakMap<LifeChatMessage, number>();
  const voiceEpochs = new WeakMap<LifeChatMessage, number>();
  let nextVoiceEpoch = 0;
  let voiceStructureChanged = false;
  const messagePhotoUrls = new Map<number, string>();
  const ledgerResults = new Map<number, LifeLedgerReview>();
  const ledgerScopes = new Map<number, LifeLedgerScope>();
  const isCurrentSession = () => chatSessionVersions.get(sessionKey) === sessionVersion;
  const voiceLayouts = new VoiceReplyLayouts({
    format: input => formatLifeVoiceReply({ ...input, noteId: draft.noteId, sourceUpdatedAt: draft.sourceUpdatedAt }),
    isCurrent: message => !disposed && !saved && !document.hidden && isCurrentSession() && !draft.aiExcluded && !existing?.aiExcluded && draft.messages.includes(message),
    onChange: message => {
      if (voiceNodes.get(message)?.isConnected && draft.messages.includes(message)) { voiceDirty.add(message); scheduleVoicePaint(); voiceCheckpoint.changed(); if (!voiceOpen) voiceCheckpoint.flush(); }
      else { persistQuiet(); render(false); }
    },
    onError: () => showToast('文字排版暂不可用，已保留原文'),
  });
  const stopLayoutsInBackground = () => { if (document.hidden) voiceLayouts.cancel(); };
  document.addEventListener('visibilitychange', stopLayoutsInBackground);
  let replyTask: ChatReply | undefined;
  let offReply: (() => void) | undefined;
  const stageDraft = () => { dirtyVersion++; stageChatDraft(draft); };
  const persist = async (changed = true): Promise<void> => {
    if (!isCurrentSession() || saved) return;
    if (changed) dirtyVersion++;
    if (dirtyVersion === savedVersion) return;
    const version = dirtyVersion;
    await persistChatDraft(draft);
    savedVersion = Math.max(savedVersion, version);
    if (!disposed && lifeDraftPhotos(draft).some(photo => photo.attachmentId != null && !messagePhotoUrls.has(photo.attachmentId))) void loadMessagePhotos();
    if (!disposed) host.querySelector<HTMLElement>('#life-chat-draft-status')!.textContent = '本地草稿已保存';
  };
  const persistQuiet = () => {
    if (!isCurrentSession() || saved) return;
    stageDraft();
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => { void persist(false).catch(() => {
      if (!disposed) host.querySelector<HTMLElement>('#life-chat-draft-status')!.textContent = '草稿待保存';
      showToast('草稿暂存在当前页面，请勿刷新；可重新打开重试保存');
    }); }, 220);
  };
  const voiceCheckpoint = new VoiceDraftCheckpoint(() => persist().catch(() => {
    showToast('草稿暂存在当前页面，请勿刷新；可重新打开重试保存');
  }));
  const flushVoice = () => voiceCheckpoint.flush();
  const hiddenVoice = () => { if (document.hidden) flushVoice(); };
  document.addEventListener('visibilitychange', hiddenVoice);
  window.addEventListener('pagehide', flushVoice);
  const observer = new MutationObserver(() => { if (!host.isConnected && !disposed) dispose(); });
  observer.observe(document.body, { childList: true, subtree: true });
  const subpage = host.closest('.subpage');
  subpage?.addEventListener(SUBPAGE_CLOSE_EVENT, dispose, { once: true });
  const off = on('settings-changed', (change) => {
    const key=(change as {key?:string})?.key;
    if (shouldResetLiteOnSettingChange(key)) {
      resetLiteSession(sessionKey);
      paintLiteConsent();
    }
    if (key==='life.autoRecall') void getSetting('life.autoRecall').then(enabled=>{
      if(!enabled&&!disposed){ revokeLiteSend(sessionKey,'memory',draft.messages.length);paintLiteConsent(); }
    });
    void refreshRecipient();
    void getSetting('life.aiEnabled').then(enabled => {
      if (!enabled) {
        controller?.abort();
        voiceLayouts.cancel();
        stopVoice?.();
        resetLiteSession(sessionKey);
        if (!disposed) paintLiteConsent();
      }
    });
  });
  const offSource = on('life-changed', () => { void refreshSource().catch(() => {}); });
  const offAutoMemory = subscribeAutoMemorySynced(result => {
    if (disposed || !result.undoSnapshot) return;
    const snap = result.undoSnapshot;
    showToast(snap.label, {
      duration: 4200,
      actionText: '撤销',
      onAction: () => {
        void undoAutoMemoryBatch(snap).then(res => {
          showToast(res.undone ? '已撤销自动记忆更新' : '记忆已手动调整，无需撤销');
        });
      },
    });
  });

  host.classList.add('life-chat-page');
  const header = host.parentElement!.querySelector('.sub-head')!;
  header.querySelector('.chat-head-actions')?.remove();
  header.querySelector('h2')!.innerHTML = '<span class="chat-brand"><span class="chat-brand-name">拾光</span><em>AI</em></span>';
  header.insertAdjacentHTML('beforeend', `<div class="chat-head-actions"><button data-chat-start aria-label="新聊天" title="新聊天">${chatIcon('compose')}<span>新聊天</span></button><button data-chat-settings aria-label="AI 设置" title="AI 设置">${chatIcon('settings')}<span>AI 设置</span></button><button data-chat-history aria-label="历史会话" title="历史会话">${chatIcon('history')}<span>会话</span></button></div>`);
  host.innerHTML = `<div class="life-chat" aria-label="和拾光聊聊">
    <div class="chat-source-notice" data-chat-source hidden><p></p><button class="btn ghost" data-chat-reload>保留副本并重新载入</button></div>
    <div id="life-chat-messages" class="life-chat-messages" aria-live="polite"></div>
    <button class="chat-jump" data-chat-jump hidden aria-label="回到最新消息" title="回到最新消息">${chatIcon('down')}</button>
    <p id="life-chat-draft-status" class="life-chat-draft-status sr-only">本地草稿</p><p id="life-chat-status" class="life-chat-status" role="status"></p>
    <button class="chat-config-link" data-chat-config-error hidden>${chatIcon('settings')}<span>配置 AI 接口</span></button>
    <div class="life-chat-input-wrap">
      <div class="chat-compose-fields">
      <div class="chat-compose-meta">
        <small class="agent-dest" data-agent-dest></small>
        <button type="button" class="chat-lite-consent" data-lite-revoke-consent hidden aria-label="撤回本会话资料授权"><span class="chat-lite-consent-pill"><span data-lite-consent-text></span><b aria-hidden="true">撤回</b></span></button>
      </div>
      <div class="life-chat-photos" id="life-chat-photos"></div>
      <input id="lchat-file" type="file" accept="image/jpeg,image/png,image/webp" multiple hidden>
      <button type="button" class="chat-memory-pick" data-chat-unpick hidden aria-label="取消本次指定的记忆"><span></span><b aria-hidden="true">×</b></button>
      ${keepsake ? keepsakeComposer(keepsake) : ''}
      <button class="task-mode" data-task-mode hidden aria-label="取消指定任务"><span></span> ×</button><label class="sr-only" for="life-chat-input">和拾光说说</label><textarea id="life-chat-input" rows="1" maxlength="8000" placeholder="想说什么，都可以…"></textarea>
      <div class="chat-compose-tools"><button data-life-chat-photo aria-label="添加照片" title="添加照片">${chatIcon('photo')}<span>照片</span></button><button data-chat-voice aria-label="实时语音" title="实时语音">${chatIcon('voice')}<span>语音聊</span></button><button data-chat-memory aria-label="个人记忆" title="个人记忆">${chatIcon('idea')}<span>记忆</span></button><button data-chat-organize aria-label="整理成记录" title="整理成记录">${chatIcon('bookmark')}<span>整理</span></button><button data-chat-task aria-label="任务与技能" title="任务与技能">${chatIcon('spark')}<span>任务</span></button><button class="btn primary life-chat-send" data-life-chat-send aria-label="发送" title="发送">${chatIcon('send')}</button><button class="btn ghost life-chat-stop" data-life-chat-stop aria-label="停止" title="停止" hidden>${chatIcon('stop')}</button></div>
      </div>
    </div>
  </div>`;
  const messagesEl = host.querySelector<HTMLElement>('#life-chat-messages')!;
  const composerResize = new ResizeObserver(() => {
    const chat = host.querySelector<HTMLElement>('.life-chat')!;
    chat.style.setProperty('--chat-composer-height', `${chat.clientHeight - messagesEl.offsetHeight}px`);
  });
  composerResize.observe(messagesEl);
  const input = host.querySelector<HTMLTextAreaElement>('#life-chat-input')!;
  input.value = draft.pendingReply ?? '';
  const taskBadge=host.querySelector<HTMLButtonElement>('[data-task-mode]')!;
  const panelController=new AbortController();
  const turnModes=new WeakMap<LifeChatMessage,TaskMode>();
  let mode:TaskMode|undefined;
  const recipient=host.querySelector<HTMLElement>('[data-agent-dest]')!;
  const liteRevokeBtn=host.querySelector<HTMLButtonElement>('[data-lite-revoke-consent]')!;
  let currentDestination: { baseUrl: string; model: string } | undefined;
  const LITE_SOURCE_LABELS: Record<string, string> = {
    ledger: '账单', diary: '日记', habits: '打卡', wish: '心愿', memory: '记忆', plans: '安排',
  };
  function paintLiteConsent(){
    if(disposed)return;
    const granted=currentDestination?getGrantedLiteSources(sessionKey,currentDestination):[];
    const auto=currentDestination?getLiteSendSources(sessionKey,currentDestination):[];
    const local=granted.filter(s=>!auto.includes(s));
    const labels=[auto.length?'自动发送：'+auto.map(s=>LITE_SOURCE_LABELS[s]).join('、'):'',
      local.length?'本机读取：'+local.map(s=>LITE_SOURCE_LABELS[s]).join('、'):''].filter(Boolean).join(' · ');
    liteRevokeBtn.hidden=!labels;
    const compact=auto.length>1||auto.length&&local.length
      ? '自动发送 '+auto.length+' 项'+(local.length?' · 本机读取 '+local.length+' 项':'') : labels;
    liteRevokeBtn.querySelector('[data-lite-consent-text]')!.textContent=compact;
    liteRevokeBtn.title=labels+'（点击全部撤回）';
    liteRevokeBtn.setAttribute('aria-label',labels+'，撤回本会话资料授权');
  }
  liteRevokeBtn.onclick=()=>{
    revokeLiteSessionConsent(sessionKey, draft.messages.length);
    paintLiteConsent();
    showToast('已撤回本会话资料授权');
  };
  let address='',addressTitle='',requestVersion=0;
  function paintRecipient(){
    const local=['local','trial','lookup'].includes(mode?.scope??'')||localOnly(input.value)||navigator.onLine===false;
    const text=local?'仅在本机处理':address;
    recipient.textContent=text;
    recipient.title=local?'仅在本机处理':addressTitle||text;
    recipient.hidden=!text;
    paintLiteConsent();
  }
  async function refreshRecipient(){
    const version=++requestVersion;
    const dest=await getLifeAiDestination().catch(()=>undefined);
    if(disposed||version!==requestVersion)return;
    if(currentDestination && (currentDestination.model!==dest?.model || currentDestination.baseUrl!==dest?.baseUrl))
      resetLiteSession(sessionKey);
    currentDestination=dest;
    address='';
    addressTitle='';
    if(dest){
      await restoreToolMode(dest);
      if(disposed||version!==requestVersion)return;
      try{
        const hostName=new URL(dest.baseUrl).host;
        address=formatModelDestination(dest);
        addressTitle=`${address}（${hostName}）`;
      }catch{
        address='请检查 AI 接口地址';
        addressTitle=address;
      }
    }
    paintRecipient();
  }
  void refreshRecipient();
  window.addEventListener('online',paintRecipient,{signal:panelController.signal});
  window.addEventListener('offline',paintRecipient,{signal:panelController.signal});
  function selectMode(value?:TaskMode){
    mode=value;
    paintRecipient();
    taskBadge.hidden=!value;
    taskBadge.querySelector('span')!.textContent=value?'本次 · '+value.name:'';
    input.focus();
  }
  function clearAutoSendIfActive(){
    if(currentDestination&&getLiteSendSources(sessionKey,currentDestination).length){
      revokeLiteSessionConsent(sessionKey,draft.messages.length);
      paintLiteConsent();
      showToast('已关闭本会话自动发送');
    }
  }
  if(launch.task)selectMode({name:'综合任务'});
  taskBadge.onclick=()=>{ clearAutoSendIfActive(); selectMode(); };
  const recentRecipe=()=>{
    const pair=draft.messages.filter(m=>!m.unanswered).slice(-2);
    return pair.map(m=>m.content).join('\n\n').slice(0,16000);
  };
  const openAction=(text:string)=>openAssistantAction({text,sessionKey,signal:panelController.signal,onSaved:notice=>{
    if(!disposed)status(notice);
  }});
  host.querySelector<HTMLButtonElement>('[data-chat-task]')!.onclick=async()=>{
    if(sending||voiceOpen||disposed||keepsake)return;
    try{
      const dest=currentDestination;
      const includePlans=!!dest && !!nativeToolEndpoint(dest.baseUrl,dest.model);
      const target=includePlans&&await getSetting('life.aiEnabled') ? formatModelDestination(dest)+' · '+new URL(dest.baseUrl).host : undefined;
      const choice=await taskMenu(panelController.signal,{hasMode:!!mode,selectedSources:mode?.sources,includePlans,target,
        memoryOff:!await getSetting('life.autoRecall'),autoWindow:dest?getLiteSendWindow(sessionKey,dest):undefined,
        autoSources:dest?getLiteSendSources(sessionKey,dest):[],
        revoke(source){revokeLiteSend(sessionKey,source,draft.messages.length);paintLiteConsent();showToast('已撤回该项自动发送');}});
      if(!choice||disposed||sending)return;
      if(choice==='catalog'){await browseCatalog(panelController.signal);return;}
      if(choice==='settings')return await openExtensions();
      if(choice==='action')return await openAction(input.value.trim());
      if(choice==='draft')return await openSkillDraft({instructions:input.value.trim()||recentRecipe()});
      if(choice!=='normal'&&choice.sources){
        const {sources,name,sendRange}=choice;
        if(sendRange&&dest&&target){
          if(dest!==currentDestination)throw new Error('AI 设置已变化，请重新选择');
          const to=dayKey(Date.now());
          const from=sendRange==='all'?'all':sendRange==='month'?to.slice(0,7)+'-01':to;
          await authorizeLiteSend(sessionKey,dest,sources,{from,to},draft.messages.length);
          if(disposed){resetLiteSession(sessionKey);return;}
        }else if(dest&&getLiteSendSources(sessionKey,dest).length){
          revokeLiteSessionConsent(sessionKey,draft.messages.length);
          showToast('已关闭本会话自动发送');
        }
        selectMode({sources,name});
      }else{
        clearAutoSendIfActive();
        selectMode(choice==='normal'?undefined:choice);
      }
    }catch(error){showToast(error instanceof Error?error.message:'任务暂不可用');}
  };
  const related = host.querySelector<HTMLInputElement>('[data-chat-linked]');
  host.querySelector('[data-chat-keepsake]')?.addEventListener('click', () => {
    if (sending || disposed) return;
    keepsake = undefined;
    host.querySelector('.chat-reference')?.remove();
    status('');
    syncComposer(true); render(false); input.focus();
  });
  let selectedMemory: PersonalMemory | undefined;
  let skipRecallOnce = false;
  const selected = host.querySelector<HTMLButtonElement>('[data-chat-unpick]')!;
  function chooseMemory(item?: PersonalMemory): void {
    selectedMemory = item;
    if (item) skipRecallOnce = false;
    selected.hidden = !item;
    selected.querySelector('span')!.textContent = item ? '本次参考 · ' + item.text : '';
  }
  selected.onclick = () => {
    chooseMemory();
    skipRecallOnce = true;
    showToast('下一条消息不使用记忆');
    input.focus();
  };
  host.querySelector('[data-chat-memory]')!.addEventListener('click', () => {
    if (disposed || sending || voiceOpen || sourceState !== 'ready') return;
    openPersonalMemorySheet({
      prompt: input.value,
      onChanged: () => chooseMemory(),
      onPick: item => {
        if (disposed || !isCurrentSession()) return;
        chooseMemory(item);
        input.focus();
      },
    });
  });
  let statusText: string | undefined;
  let statusConfigure: boolean | undefined;
  const status = (text: string, configure = false) => {
    if (disposed) return;
    if (text !== statusText) host.querySelector<HTMLElement>('#life-chat-status')!.textContent = text;
    if (configure !== statusConfigure) host.querySelector<HTMLButtonElement>('[data-chat-config-error]')!.hidden = !configure;
    statusText = text; statusConfigure = configure;
  };

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    panelController.abort();
    voiceLayouts.cancel();
    document.removeEventListener('visibilitychange', stopLayoutsInBackground);
    clearTimeout(persistTimer);
    voiceCheckpoint.flush();
    document.removeEventListener('visibilitychange', hiddenVoice);
    window.removeEventListener('pagehide', flushVoice);
    cancelReplyPaint();
    if (voicePaint != null) cancelAnimationFrame(voicePaint);
    controller?.abort();
    offReply?.();
    stopVoice?.();
    observer.disconnect();
    subpage?.removeEventListener(SUBPAGE_CLOSE_EVENT, dispose);
    composerResize.disconnect();
    off();
    offSource();
    offAutoMemory();
    for (const url of messagePhotoUrls.values()) URL.revokeObjectURL(url);
    messagePhotoUrls.clear();
    if (!replyTask?.running || (currentDestination && getLiteSendSources(sessionKey,currentDestination).length))
      resetLiteSession(sessionKey);
    if (!saved) void persist(!!replyTask?.running).catch(() => {});
  }

  function syncSourceNotice(): void {
    if (disposed) return;
    const notice = host.querySelector<HTMLElement>('[data-chat-source]')!;
    notice.hidden = sourceState === 'ready';
    notice.querySelector('p')!.textContent = sourceState === 'conflict'
      ? '原记录已更新，当前文字和照片仍保留。重新载入前会将当前会话完整保留为副本。'
      : sourceState === 'excluded' ? '原记录已排除 AI，当前会话仅保留在本机。'
        : '原记录已删除，当前草稿仍保留，不能发送或覆盖原记录。';
    const reload = notice.querySelector<HTMLButtonElement>('[data-chat-reload]')!;
    reload.hidden = sourceState !== 'conflict';
    reload.disabled = sending || voiceOpen;
    syncComposer(true);
  }

  async function refreshSource(): Promise<boolean> {
    if (disposed || !isCurrentSession() || draft.noteId == null) return !disposed;
    const note = await getLifeNote(draft.noteId);
    if (disposed || !isCurrentSession()) return false;
    const messages = draft.messages;
    const state = await reconcileLifeChatDraft(draft, note, !!replyTask?.running || voiceOpen);
    if (disposed || !isCurrentSession()) return false;
    existing = note; sourceState = state;
    if (state !== 'ready') { voiceLayouts.cancel(); stopVoice?.(); }
    if (state === 'excluded' || state === 'unavailable') { replyTask?.stop(); controller?.abort(); }
    syncSourceNotice();
    if (messages !== draft.messages) { render(false); void loadMessagePhotos(); }
    return state === 'ready';
  }
  function render(forceBottom = true, updatedTask?: number): void {
    if (disposed) return;
    cancelReplyPaint();
    const scrollTop = messagesEl.scrollTop;
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 100;
    const welcome = !draft.messages.length && keepsake ? keepsakeWelcome(keepsake) : !draft.messages.length ? `<section class="chat-welcome"><div class="chat-welcome-heading"><div class="chat-emblem" aria-hidden="true">${chatIcon('spark')}</div><div><div class="chat-eyebrow">一处随时能坐坐的地方</div><h3>你好，我是拾光</h3></div></div><p>今天有什么小事、想法，或查查账单和记录？</p><div class="chat-starters"><button data-chat-prompt="今天有件小事，想和你聊聊。"><i>${chatIcon('chat')}</i>聊聊今天</button><button data-chat-prompt="我有一个想法，想请你帮我一起想想。"><i>${chatIcon('idea')}</i>帮我想想</button><button data-chat-prompt="我有个问题，想请你解释一下："><i>${chatIcon('question')}</i>解答问题</button><button data-agent-report data-chat-prompt="帮我分析一下我这个月的消费情况。"><i>${chatIcon('ledger')}</i>分析消费</button></div><p class="chat-auto-note">偏好与随记默认自动保存，可在「记忆」中调整。</p></section>` : '';
    const messages = draft.messages.map((message, index) => {
      const sources = [...(message.photos ?? []).map(photo => ({ src: photo.dataUrl || messagePhotoUrls.get(photo.attachmentId!), ref: photo.attachmentId })), ...(message.photoRefs ?? []).map(ref => ({ src: messagePhotoUrls.get(ref), ref }))];
      const chart = messageChart(message);
      const review = lifeEvidence.get(message);
      const result = review?.result;
      const replyTime = formatChatReplyTime(message.repliedAt);
      const cancelled = cancelledTurns.get(message);
      const retryIndex = cancelled ? draft.messages.indexOf(cancelled.question) : failedMessageIndex;
      const retryRegenerate = cancelled?.regenerate ?? failedRegenerate;
      const failure = (cancelled || failedMessageIndex === index) && retryIndex != null && retryIndex >= 0
        ? `<div class="life-chat-failed" data-chat-message-index="${index}" ${cancelled ? 'data-chat-cancelled' : ''}><span>${esc(cancelled?.text ?? '未完成')}</span><button class="chip" data-life-chat-retry="${retryIndex}" data-retry-regenerate="${retryRegenerate}">重试</button></div>` : '';
      const actions = message.role === 'assistant' ? `<div class="chat-message-actions"><button data-chat-copy="${index}" aria-label="复制第 ${index + 1} 条消息" title="复制">${chatIcon('copy')}</button>${index === draft.messages.length - 1 && !taskEvidence.get(message)?.retrySummary ? `<button data-chat-regenerate aria-label="重新回答" title="重新回答">${chatIcon('retry')}</button>` : ''}${replyTime ? `<time class="chat-reply-time" datetime="${new Date(message.repliedAt!).toISOString()}" title="${esc(new Date(message.repliedAt!).toLocaleString())}" aria-label="回复时间 ${replyTime}">${replyTime}</time>` : ''}</div>` : '';
      return `<article class="life-chat-bubble ${message.role}">${message.role === 'assistant' ? `<div class="chat-speaker"><i aria-hidden="true">${chatIcon('spark')}</i>拾光 AI${memoryLabel(message)}</div>` : ''}<div class="chat-message-content"><div class="chat-message-text">${message.role === 'user' ? esc(message.content) : renderChatText(replyText(message))}</div>${chart ? `<div data-chat-chart>${chatChartHtml(chart)}${message.ledgerAnalysis ? '<p class="sub chat-chart-source">本机账本快照 · 本次确认范围</p>' : ''}<div class="chat-chart-actions"><button class="chip" data-chat-chart-save="${index}">保存 PNG</button><button class="chip" data-chat-chart-share="${index}">分享图表</button></div></div>` : ''}${sources.length ? `<div class="life-chat-message-photos">${sources.map(({ src, ref }, photoIndex) => `<button class="chat-image-link" data-chat-image="${index}:${photoIndex}" aria-label="查看第 ${photoIndex + 1} 张图片">${src ? `<img src="${esc(src)}" alt="本轮照片 ${photoIndex + 1}">` : `<span>图片加载中</span><img hidden data-chat-photo-ref="${ref}" alt="本轮照片 ${photoIndex + 1}">`}</button>`).join('')}</div>` : ''}</div>${result?lifeResultsHtml(result,index,sending,!review?.showRecords):''}${lookupResultsHtml(message,index,sending)}${queryResultsHtml(message,index,sending,index===draft.messages.length-1)}${ledgerResults.has(index) ? lifeLedgerResultHtml(ledgerResults.get(index)!, index, sending) : ''}${receipt(message,index,sending)}${actions}</article>${failure}`;
    }).join('');
    const proposalStale = !!draft.summaryProposal && (draft.summaryProposal.sourceMessageCount < draft.messages.length || draft.photos.length > 0);
    const card = !summaryCardHidden && (readyToSummarize || draft.summaryProposal) ? `<section class="life-summary-card"><strong>${proposalStale ? '已有建议稿，对话已有新内容' : draft.summaryProposal ? '已有一版建议稿' : '已经有一个值得留下的片段了'}</strong><p>${proposalStale ? '建议稿不会自动覆盖你的修改；需要时可手动重新整理。' : '想把这段话整理成一条记录吗？'}</p><div><button class="btn primary" data-life-chat-summary>${draft.summaryProposal ? '查看建议稿' : '生成记录'}</button><button class="btn ghost" data-life-chat-continue>再聊聊</button></div></section>` : '';
    messagesEl.innerHTML = `${welcome}${messages}${streamedReply ? `<article class="life-chat-bubble assistant ${sending ? 'chat-streaming' : 'chat-incomplete'}" aria-label="${sending ? '正在回复' : '未完成的回复'}"><div class="chat-speaker"><i aria-hidden="true">${chatIcon('spark')}</i>拾光 AI</div><div class="chat-message-content"><div class="chat-message-text">${renderChatText(sending ? streamingReplyText(streamedReply) : streamedReply)}</div></div>${!sending ? `<div class="chat-message-actions"><button data-chat-copy="incomplete" aria-label="复制未完成的回复" title="复制">${chatIcon('copy')}</button></div>` : ''}</article>` : ''}${card}`;
    if (!sending && !voiceOpen && sourceState === 'ready' && !draft.aiExcluded && !existing?.aiExcluded) {
      const fragments = lifeFragments(draft.messages);
      if (fragments.length) {
        const count = draft.messages.length;
        const last = draft.messages.at(-1);
        const button = document.createElement('button');
        button.className = 'chat-fragments';
        button.dataset.chatFragments = '';
        button.innerHTML = chatIcon('bookmark') + '查看 ' + fragments.length + ' 个生活片段';
        button.onclick = () => {
          const isValid = () => !disposed && !saved && isCurrentSession() && !sending && !voiceOpen
            && sourceState === 'ready' && !draft.aiExcluded && !existing?.aiExcluded
            && draft.messages.length === count && draft.messages.at(-1) === last;
          if (!isValid()) return;
          openMomentDiary({
            fragments, occurredAt: last?.repliedAt ?? draft.occurredAt ?? Date.now(), draftOwner: draft,
            isValid, noteId: draft.noteId, sourceUpdatedAt: draft.sourceUpdatedAt,
            onRemember: text => openPersonalMemorySheet({ initialText: text }),
            onSaved: () => showToast('日记已保存到拾光'),
          });
        };
        messagesEl.append(button);
      }
    }
    streamBubble = messagesEl.querySelector<HTMLElement>('.chat-streaming,.chat-incomplete') ?? undefined;
    paintedReply = streamedReply;
    // 尾行保留操作区宽度，按钮在气泡内右对齐，不再单独占据气泡外的一行。
    messagesEl.querySelectorAll<HTMLElement>('.chat-message-actions').forEach(actions => {
      const content = actions.parentElement!.querySelector<HTMLElement>('.chat-message-content')!;
      const text = content.querySelector<HTMLElement>('.chat-message-text')!;
      const slot = document.createElement('span');
      slot.className = 'chat-action-slot';
      slot.setAttribute('aria-hidden', 'true');
      slot.style.width = `${actions.querySelectorAll('button').length * 44 + (actions.querySelector('.chat-reply-time') ? 52 : 0) + 8}px`;
      let tail = text.lastElementChild as HTMLElement | null;
      while (tail?.matches('ul,ol,li') && tail.lastElementChild?.matches('ul,ol,li,p')) tail = tail.lastElementChild as HTMLElement;
      if (content.querySelector('.life-chat-message-photos,[data-chat-chart]') || tail?.matches('pre,.chat-table-scroll,hr')) {
        slot.classList.add('chat-action-slot-block');
        // 导出入口下方为回复操作保留完整触控行，避免命中区域互相覆盖。
        if (content.querySelector('[data-chat-chart]')) slot.style.height = '44px';
        content.append(slot);
      } else if (actions.parentElement!.classList.contains('user')) text.append(slot);
      else (tail ?? text).append(slot);
      content.append(actions);
    });
    messagesEl.querySelectorAll<HTMLButtonElement>('[data-chat-prompt]').forEach(button => button.onclick = () => { if (related && keepsake) related.checked=button.hasAttribute('data-include-related'); if(!keepsake)selectMode(button.hasAttribute('data-agent-report')?{scope:'report',name:scopes.report}:undefined); input.value = button.dataset.chatPrompt!; input.dispatchEvent(new Event('input')); input.focus(); });
    messagesEl.querySelectorAll<HTMLButtonElement>('[data-chat-copy]').forEach(button => button.onclick = () => {
      const message = draft.messages[Number(button.dataset.chatCopy)];
      let text = button.dataset.chatCopy === 'incomplete' ? streamedReply : message ? replyText(message) || `图表：${message.chart?.title ?? ''}` : undefined;
      if (text == null) return;
      const task=message&&taskEvidence.get(message);
      if(task?.showResults)text+='\n\n'+task.sources.map(s=>s.label+'\n'+s.text).join('\n\n');
      void navigator.clipboard.writeText(text).then(() => {
        button.innerHTML = chatIcon('check'); button.title = '已复制'; showToast('已复制');
        setTimeout(() => { if (button.isConnected) { button.innerHTML = chatIcon('copy'); button.title = '复制'; } }, 1600);
      }).catch(() => showToast('复制失败，可长按选择文字'));
    });
    bindChatCharts(messagesEl);
    bindArtifacts();
    messagesEl.querySelectorAll<HTMLButtonElement>('[data-offline-catalog]').forEach(button=>{
      button.onclick=()=>void browseCatalog(panelController.signal).catch(()=>showToast('目录暂不可用'));
    });
    messagesEl.querySelectorAll<HTMLButtonElement>('[data-task-retry]').forEach(button=>{
      button.onclick=()=>void retryTaskSummary(Number(button.dataset.taskRetry));
    });
    messagesEl.querySelectorAll<HTMLButtonElement>('[data-task-nav],[data-task-plan],[data-task-recipe]').forEach(b=>b.onclick=async()=>{
      const i=Number(b.dataset.taskNav??b.dataset.taskPlan??b.dataset.taskRecipe);
      const task=taskEvidence.get(draft.messages[i]);
      if(!task||disposed||sending||sourceState!=='ready')return;
      const text=draft.messages[i-1]?.content??'';
      if(b.dataset.taskNav&&task.place)return showDirections(task.place);
      if(b.dataset.taskPlan)return openAssistantAction({text,...(task.proposal??{kind:'plan',title:text.slice(0,150),note:task.reply}),sessionKey,signal:panelController.signal,onSaved:notice=>status(notice)});
      await openSkillDraft({bindings:task.bindings,description:text.slice(0,500),instructions:task.skillDraft??[text,...task.steps].join('\n')});
    });
    bindLifeResults(messagesEl,index=>!disposed && !sending && !voiceOpen && sourceState==='ready'
      ? lifeEvidence.get(draft.messages[index])?.result : undefined);
    bindQueryResults(messagesEl,draft.messages,() => !disposed && !sending && !voiceOpen && sourceState==='ready',status,
      () => void sendLedgerFollowup('复核刚才这些记录，哪些可能和原本要查的项目无关？'));
    bindLookupResults(messagesEl,draft.messages,() => !disposed && !sending && !voiceOpen && sourceState==='ready',status);
    bindLifeLedgerResults(messagesEl, ledgerResults, {
      isActive: () => !disposed && !sending,
      onError: message => status(message),
      onFollowup: (question, scope) => { void sendLedgerFollowup(question, scope); },
    });
    messagesEl.querySelector('[data-chat-regenerate]')?.addEventListener('click', () => { void requestTurn(draft.messages.length - 2, true); });
    messagesEl.querySelectorAll<HTMLButtonElement>('[data-life-chat-retry]').forEach(button => button.onclick = () => {
      const index = Number(button.dataset.lifeChatRetry);
      if (Number.isSafeInteger(index) && draft.messages[index]?.role === 'user') void requestTurn(index, button.dataset.retryRegenerate === 'true');
    });
    messagesEl.querySelector('[data-life-chat-summary]')?.addEventListener('click', () => { if (draft.summaryProposal) openSummary(); else void summarize(); });
    messagesEl.querySelector('[data-life-chat-continue]')?.addEventListener('click', () => { readyToSummarize = false; summaryCardHidden = true; render(); });
    bindVoiceNodes();
    syncComposer(true);
    // 长任务应从答案开始阅读，不要让依据卡片把结论顶出视口。普通续绘保留用户的滚动位置。
    const index = updatedTask ?? draft.messages.length - 1;
    const state = draft.messages[index]?.agent?.state;
    const isTask = !draft.chatReply && (state === 'partial' || state === 'task' || state === 'catalog');
    messagesEl.classList.toggle('chat-task-answer', isTask);
    if (updatedTask != null || forceBottom || nearBottom) {
      const answer = isTask
        ? messagesEl.querySelector(`[data-chat-copy="${index}"]`)?.closest('.assistant') : undefined;
      messagesEl.scrollTop = answer
        ? messagesEl.scrollTop + answer.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top - parseFloat(getComputedStyle(messagesEl).paddingTop)
        : messagesEl.scrollHeight;
    } else messagesEl.scrollTop = scrollTop;
    host.querySelector<HTMLButtonElement>('[data-chat-jump]')!.hidden =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 100;
  }
  function bindArtifacts(): void {
    messagesEl.querySelectorAll<HTMLButtonElement>('[data-chat-image]').forEach(button => button.onclick = () => {
      const [messageIndex, photoIndex] = button.dataset.chatImage!.split(':').map(Number);
      const message = draft.messages[messageIndex];
      if (!message || disposed) return;
      const photo = message.photos?.[photoIndex];
      const ref = message.photoRefs?.[photoIndex - (message.photos?.length ?? 0)];
      openChatImagePreview({ name: photo?.name || `拾光图片-${messageIndex + 1}-${photoIndex + 1}.png`, opener: button,
        load: async () => photo?.dataUrl ? photoBlob(photo.dataUrl) : (photo?.attachmentId ?? ref) == null ? undefined : (await getAttachment((photo?.attachmentId ?? ref)!))?.blob });
    });
    messagesEl.querySelectorAll<HTMLButtonElement>('[data-chat-chart-save],[data-chat-chart-share]').forEach(button => button.onclick = async () => {
      if (button.disabled || disposed) return;
      const index = Number(button.dataset.chatChartSave ?? button.dataset.chatChartShare);
      const chart = draft.messages[index] && messageChart(draft.messages[index]);
      if (!chart) return;
      button.disabled = true;
      try {
        const blob = await chatChartPng(chart);
        if (disposed) return;
        const feedback = button.hasAttribute('data-chat-chart-share')
          ? await shareImageFile(blob, `${chart.title}.png`) : await saveImageFile(blob, `${chart.title}.png`);
        if (!disposed) showToast(feedback);
      } catch (error) { if (!disposed) showToast(error instanceof Error ? error.message : '图表图片暂时无法导出'); }
      finally { if (button.isConnected) button.disabled = false; }
    });
  }
  function bindVoiceNodes(): void {
    messagesEl.querySelectorAll<HTMLElement>('.life-chat-bubble').forEach((node, index) => {
      const message = draft.messages[index];
      if (message) { voiceNodes.set(message, node); voiceIndices.set(message, index); }
    });
  }
  function voiceActionSlot(bubble: HTMLElement): void {
    bubble.querySelectorAll('.chat-action-slot').forEach(slot => slot.remove());
    const actions = bubble.querySelector('.chat-message-actions'); if (!actions) return;
    const content = bubble.querySelector('.chat-message-content')!, text = content.querySelector('.chat-message-text')!;
    const slot = document.createElement('span'); slot.className = 'chat-action-slot'; slot.setAttribute('aria-hidden', 'true');
    slot.style.width = `${actions.querySelectorAll('button').length * 44 + (actions.querySelector('.chat-reply-time') ? 52 : 0) + 8}px`;
    let tail = text.lastElementChild;
    while (tail?.matches('ul,ol,li') && tail.lastElementChild?.matches('ul,ol,li,p')) tail = tail.lastElementChild;
    if (content.querySelector('.life-chat-message-photos') || tail?.matches('pre,.chat-table-scroll,hr')) { slot.classList.add('chat-action-slot-block'); content.append(slot); }
    else (tail ?? text).append(slot);
  }
  function scheduleVoicePaint(): void {
    if (voicePaint == null) voicePaint = requestAnimationFrame(() => { voicePaint = undefined; paintVoice(); });
  }
  function paintVoice(): void {
    if (disposed) return;
    const scrollTop = messagesEl.scrollTop;
    const nearBottom = messagesEl.scrollHeight - scrollTop - messagesEl.clientHeight < 100;
    messagesEl.querySelector('.chat-welcome')?.remove();
    for (const message of voiceDirty) {
      const index = voiceIndices.get(message) ?? -1;
      let bubble = voiceNodes.get(message);
      if (index < 0) { bubble?.remove(); continue; }
      if (!bubble?.isConnected) {
        bubble = document.createElement('article'); bubble.className = `life-chat-bubble ${message.role}`;
        bubble.innerHTML = `${message.role === 'assistant' ? `<div class="chat-speaker"><i aria-hidden="true">${chatIcon('spark')}</i>拾光 AI</div>` : ''}<div class="chat-message-content"><div class="chat-message-text"></div></div>`;
        voiceNodes.set(message, bubble);
      }
      const text = bubble.querySelector<HTMLElement>('.chat-message-text')!;
      const tableScroll = Array.from(text.querySelectorAll('.chat-table-scroll'), el => el.scrollLeft);
      text.innerHTML = message.role === 'user' ? esc(message.content) : renderChatText(message.voiceDisplay ?? message.content);
      text.querySelectorAll('.chat-table-scroll').forEach((el, i) => { el.scrollLeft = tableScroll[i] ?? 0; });
      if (message.role === 'assistant' && !bubble.querySelector('.chat-message-actions')) {
        const actions = document.createElement('div'); actions.className = 'chat-message-actions';
        const copy = document.createElement('button'); copy.innerHTML = chatIcon('copy'); copy.title = '复制';
        copy.onclick = () => { void navigator.clipboard.writeText(message.voiceDisplay ?? message.content).then(() => showToast('已复制')).catch(() => showToast('复制失败，可长按选择文字')); };
        actions.append(copy); bubble.querySelector('.chat-message-content')!.append(actions);
      }
      voiceActionSlot(bubble);
      if (!bubble.isConnected) {
        const following = draft.messages.slice(index + 1).map(item => voiceNodes.get(item)).find(node => node?.isConnected);
        messagesEl.insertBefore(bubble, following ?? messagesEl.querySelector('.life-summary-card'));
      }
    }
    voiceDirty.clear();
    // Structural updates are per new turn; fragments only touch their own body.
    if (voiceStructureChanged) draft.messages.forEach((message, index) => {
      const bubble = voiceNodes.get(message); if (!bubble) return;
      const copy = bubble.querySelector<HTMLButtonElement>('.chat-message-actions button');
      if (copy) { copy.dataset.chatCopy = String(index); copy.setAttribute('aria-label', `复制第 ${index + 1} 条消息`); }
    });
    if (voiceStructureChanged) {
      messagesEl.querySelectorAll('[data-chat-regenerate]').forEach(button => { const bubble = button.closest<HTMLElement>('.life-chat-bubble'); button.remove(); if (bubble) voiceActionSlot(bubble); });
      const last = draft.messages.at(-1), actions = last && voiceNodes.get(last)?.querySelector('.chat-message-actions');
      if (last?.role === 'assistant' && actions) {
        const retry = document.createElement('button'); retry.disabled = sending || voiceOpen; retry.dataset.chatRegenerate = ''; retry.title = '重新回答'; retry.setAttribute('aria-label', '重新回答'); retry.innerHTML = chatIcon('retry');
        retry.onclick = () => { void requestTurn(draft.messages.indexOf(last) - 1, true); }; actions.append(retry); voiceActionSlot(actions.closest<HTMLElement>('.life-chat-bubble')!);
      }
      voiceStructureChanged = false;
    }
    syncComposer(); messagesEl.scrollTop = nearBottom ? messagesEl.scrollHeight : scrollTop;
    host.querySelector<HTMLButtonElement>('[data-chat-jump]')!.hidden = nearBottom;
  }
  function cancelReplyPaint(): void {
    if (replyPaint != null) cancelAnimationFrame(replyPaint);
    replyPaint = undefined;
  }
  function paintStream(): void {
    if (disposed || paintedReply === streamedReply) return;
    const scrollTop = messagesEl.scrollTop;
    const nearBottom = messagesEl.scrollHeight - scrollTop - messagesEl.clientHeight < 100;
    if (!streamedReply) {
      streamBubble?.remove();
      streamBubble = undefined;
    } else {
      if (!streamBubble?.isConnected) {
        streamBubble = document.createElement('article');
        streamBubble.className = 'life-chat-bubble assistant chat-streaming';
        streamBubble.setAttribute('aria-label', '正在回复');
        streamBubble.innerHTML = `<div class="chat-speaker"><i aria-hidden="true">${chatIcon('spark')}</i>拾光 AI</div><div class="chat-message-content"><div class="chat-message-text"></div></div>`;
        messagesEl.insertBefore(streamBubble, messagesEl.querySelector('.life-summary-card'));
      }
      streamBubble.querySelector('.chat-message-text')!.innerHTML = renderChatText(sending ? streamingReplyText(streamedReply) : streamedReply);
    }
    paintedReply = streamedReply;
    messagesEl.scrollTop = nearBottom ? messagesEl.scrollHeight : scrollTop;
    host.querySelector<HTMLButtonElement>('[data-chat-jump]')!.hidden = nearBottom;
  }
  function scheduleReplyPaint(): void {
    if (replyPaint != null || paintedReply === streamedReply) return;
    replyPaint = requestAnimationFrame(() => { replyPaint = undefined; paintStream(); });
  }
  async function loadMessagePhotos(): Promise<void> {
    const refs = [...new Set([...draft.messages.flatMap(message => message.photoRefs ?? []),
      ...lifeDraftPhotos(draft).flatMap(photo => photo.attachmentId == null ? [] : [photo.attachmentId])])];
    for (const ref of refs) {
      if (disposed || messagePhotoUrls.has(ref)) continue;
      const attachment = await getAttachment(ref);
      if (disposed) return;
      if (attachment?.blob) messagePhotoUrls.set(ref, URL.createObjectURL(attachment.blob));
      messagesEl.querySelectorAll<HTMLImageElement>(`[data-chat-photo-ref="${ref}"]`).forEach(img => {
        const src = messagePhotoUrls.get(ref);
        if (src) { img.src = src; img.hidden = false; img.previousElementSibling?.remove(); }
        else if (img.previousElementSibling) img.previousElementSibling.textContent = '图片不可用';
      });
    }
    if (!disposed) renderPhotos();
  }
  function renderPhotos(): void {
    if (disposed) return;
    syncComposer();
    host.querySelector('#life-chat-photos')!.innerHTML = draft.photos.map((photo, index) => `<div><img src="${esc(photo.dataUrl || messagePhotoUrls.get(photo.attachmentId!) || '')}" alt="待发送照片 ${index + 1}"><button class="chip" data-life-chat-remove-photo="${index}" aria-label="移除待发送照片 ${index + 1}">移除</button></div>`).join('');
    host.querySelectorAll<HTMLButtonElement>('[data-life-chat-remove-photo]').forEach(button => button.onclick = () => {
      draft.photos.splice(Number(button.dataset.lifeChatRemovePhoto), 1);
      draft.summaryProposal = undefined; readyToSummarize = false; status('照片已移除，旧建议稿已清除。'); persistQuiet(); renderPhotos(); render();
    });
  }
  function setBusy(value: boolean): void {
    if (sending === value) return;
    sending = value;
    if (disposed) return;
    host.querySelector<HTMLButtonElement>('[data-chat-config-error]')!.disabled = value;
    host.classList.toggle('is-chat-busy', value);
    host.querySelector<HTMLButtonElement>('[data-life-chat-stop]')!.hidden = !value;
    syncComposer();
    host.querySelector<HTMLButtonElement>('[data-chat-reload]')!.disabled = value || voiceOpen;
  }
  async function addPhotos(files: FileList | null): Promise<void> {
    if (!files?.length || sending || voiceOpen) return;
    const sentPhotoCount = draft.messages.reduce((count, message) => count + (message.photos?.length ?? 0), 0);
    if (files.length + draft.photos.length + draft.existingPhotoRefs.length + sentPhotoCount > 9) { showToast('这条记录最多保留 9 张照片'); return; }
    try {
      for (const file of Array.from(files)) { await prepareReceipt(file); draft.photos.push({ name: file.name, dataUrl: await dataUrl(file) }); }
      const hadProposal = !!draft.summaryProposal;
      draft.summaryProposal = undefined; readyToSummarize = false;
      await persist(); await loadMessagePhotos(); renderPhotos(); render();
      if (hadProposal) status('已添加照片，旧建议稿已清除。');
    } catch (error) { status(error instanceof Error ? error.message : '照片添加失败'); }
  }
  function sourcePreview(photos: string[]): string {
    return [
      ...(draft.messages.some(message => message.plannedLife) ? ['本次会发送以下会话文字，其中含先前的本机查询回答。不会重新读取原始记录。']
        : draft.messages.some(message => message.ledgerAnalysis) ? ['本次会发送以下会话文字，其中含先前的账本分析；不会重新读取账本。'] : []),
      ...draft.messages.map(message => `${message.role === 'user' ? '我' : '拾光'}：${message.content}`), `照片：${photos.length} 张${photos.length ? '（仅本条消息附件）' : '，不发送图片'}`].join('\n');
  }
  async function send(): Promise<void> {
    if (sending || voiceOpen || disposed || sourceState !== 'ready' || (!input.value.trim() && !draft.photos.length)) return;
    if (draft.aiExcluded || existing?.aiExcluded) { status('这条记录已排除 AI，不能发送对话。'); return; }
    const text = input.value.trim() || '（一张照片）';
    const photos = draft.photos.map(photo => ({ ...photo }));
    const message:LifeChatMessage = { role: 'user', content: text, unanswered: true, photos: photos.length ? photos : undefined };
    if(mode){
      if(photos.length&&mode.scope!=='report'){status('综合任务目前只支持文字，请移除照片或取消任务。');return;}
      turnModes.set(message,mode);
      if(mode.scope)message.agent={v:1,id:crypto.randomUUID(),scope:mode.scope,state:'pending'};
      selectMode();
    }
    if (keepsake) {
      message.plannedLife = message.ledgerAnalysis = true;
      referenced.set(message, !!related?.checked);
    }
    draft.messages.push(message);
    draft.photos = [];
    input.value = '';
    paintRecipient();
    resizeInput();
    draft.pendingReply = undefined;
    readyToSummarize = false; summaryCardHidden = false;
    failedMessageIndex = undefined;
    renderPhotos(); render();
    // 同步取得请求锁，再异步保存草稿，避免连续点击插入未配对的问题。
    const turn = requestTurn(draft.messages.length - 1, false, Date.now());
    try { await persist(); }
    catch { status('草稿暂存在当前页面，请勿刷新；可重试保存。'); }
    await turn;
  }
  async function sendLedgerFollowup(question: string, scope?: LifeLedgerScope): Promise<void> {
    if (sending || voiceOpen || disposed || draft.aiExcluded || existing?.aiExcluded) return;
    const messageIndex = draft.messages.length;
    draft.messages.push({ role: 'user', content: question, unanswered: true });
    draft.messages[messageIndex].agent={v:1,id:crypto.randomUUID(),scope:scope?'report':'ledger',state:'pending'};
    if (scope) ledgerScopes.set(messageIndex, { ...scope });
    else turnModes.set(draft.messages[messageIndex],{name:scopes.ledger,scope:'ledger'});
    failedMessageIndex = undefined;
    readyToSummarize = false; summaryCardHidden = false;
    render();
    const turn = requestTurn(messageIndex);
    try { await persist(); } catch { status('草稿暂存在当前页面，请勿刷新；可重试保存。'); }
    await turn;
  }
  async function retryTaskSummary(index:number){
    const message=draft.messages[index];
    const task=taskEvidence.get(message);
    if(!task?.retrySummary||sending||voiceOpen||disposed||sourceState!=='ready'||draft.aiExcluded||existing?.aiExcluded)return;
    controller=new AbortController();
    const {signal}=controller;
    setBusy(true);
    status('正在核对已查结果…');
    let updated: number | undefined;
    try{
      const text=await task.retrySummary(signal);
      if(disposed||signal.aborted||!isCurrentSession()||draft.messages[index]!==message)return;
      status('');
      if(!text)return;
      message.content=task.reply=text;
      updated=index;
      if(message.agent?.state==='partial'&&!task.partial)message.agent={...message.agent,state:'task'};
      message.repliedAt=Date.now();
      delete task.retrySummary;
      delete task.showResults;
      try{await persist();}catch{status('总结暂存在当前页面，未能保存。');}
    }catch(error){
      if(!disposed)status(signal.aborted?'已停止总结，仍可查看已查结果。':error instanceof Error?error.message:'未能重新总结。');
    }finally{
      controller=undefined;
      if(!disposed){setBusy(false);render(false,updated);}
    }
  }
  async function requestTurn(messageIndex: number, regenerate = false, captureAt?: number): Promise<void> {
    if (sending || voiceOpen || disposed) return;
    if (draft.aiExcluded || existing?.aiExcluded) { status('这条记录已排除 AI，不能发送对话。'); return; }
    controller = new AbortController();
    const pickedMemory=captureAt?selectedMemory:undefined;
    const skipRecall = skipRecallOnce || !!selectedMemory || !captureAt;
    if(captureAt){chooseMemory();skipRecallOnce=false;}
    failedRegenerate = regenerate;
    const signal = controller.signal;
    const photos: string[] = [];
    setBusy(true);
    try {
      if (!await refreshSource()) return;
      for (const photo of draft.messages[messageIndex]?.photos ?? []) {
        if (photo.dataUrl) photos.push(photo.dataUrl);
        else {
          const attachment = photo.attachmentId == null ? undefined : await getAttachment(photo.attachmentId);
          if (!attachment?.blob) throw new Error('照片不存在，请重新添加后发送');
          photos.push(await dataUrl(attachment.blob));
        }
      }
      const message = draft.messages[messageIndex];
      if (!keepsake && referenced.has(message)) throw new Error('引用已移除，请返回回忆重新提问');
      const reference = keepsake && referenced.has(message) ? {item:keepsake,related:!!referenced.get(message)} : undefined;
      const history = draft.messages.slice(0,messageIndex+1);
      // 移除后不延续带引用的查询条件或提问。
      if (!reference && lifeEvidence.get(history.at(-2)!)?.result?.keepsake) history.splice(0,messageIndex);
      const forced=turnModes.get(message);
      // 明示的来源范围只对本次有效。自由输入没有基于内容的业务路由。
      const explicit=forced?.scope??message.agent?.scope??(ledgerScopes.has(messageIndex)?'report':undefined);
      const scope=turnScope(message.content,explicit);
      const offline=localOnly(message.content)||navigator.onLine===false;
      const today=dayKey(Date.now());
      const check = async()=>{
        signal.throwIfAborted();
        if (disposed || !isCurrentSession() || draft.aiExcluded || !await refreshSource()) {
          throw new Error('当前会话已变化，查询已停止');
        }
      };
      if(scope==='local'&&!reference){
        if(!explicit)message.agent={v:1,id:crypto.randomUUID(),state:'pending',scope:'local'};
        await check();
        const answer:LifeChatMessage={role:'assistant',content:'这次没有联网。可在「任务」查看本机能力目录，或选择本机查账、生活检索和试算。',repliedAt:Date.now()};
        message.agent={v:1,id:crypto.randomUUID(),state:'task',scope:'local'};
        answer.agent={...message.agent};
        if(regenerate)draft.messages.splice(messageIndex+1);
        delete message.unanswered;
        draft.messages.push(answer);
        draft.chatReply=undefined; failedMessageIndex=undefined;streamedReply='';cancelledTurns.clear();
        status('');render();await persist();return;
      }
      if(scope==='trial'){
        const review=await recheckLedgerTurn(await recheckHistory(history,signal),signal);
        await check();
        if(!review)throw new Error('请先在本机选取一组账单结果，再指定试算范围。');
        const answer:LifeChatMessage={role:'assistant',content:review.reply,repliedAt:Date.now(),ledgerAnalysis:true,plannedLedger:true};
        delete message.unanswered;
        message.ledgerAnalysis=message.plannedLedger=true;
        if(regenerate)draft.messages.splice(messageIndex+1);
        draft.messages.push(answer);
        if(review.queryResult)queryEvidence.set(answer,review.queryResult);
        draft.chatReply=undefined;failedMessageIndex=undefined;streamedReply='';cancelledTurns.clear();
        status('');render();await persist();return;
      }
      const selection=scope==='life'&&!reference?await referredLife(history,today,signal):undefined;
      const pointer=selection&&'request' in selection?selection:undefined;
      const life = pointer?.request??(reference ? {question:message.content.trim(),today,context:[],sources:[]}
        : scope==='life'?lifeRequest(history,today):undefined);
      const lastLife = pointer?.previous??lifeEvidence.get(history.at(-2)!);
      const onDevice = !!life && !reference && localLifeRead(life,lastLife);
      if(!life&&scope==='life')throw new Error('请指定需要查找的生活记录。本次没有发送。');
      if(!reference&&scope==='life'&&offline&&!onDevice)
        throw new Error('当前不会发送问题或记录。生活检索需要模型规划，请在拾光里直接查看记录。');
      const selectedQuery=scope==='ledger'||scope==='records';
      const request=selectedQuery?planRequest(history,today)??{question:message.content.trim(),today,context:[]}:undefined;
      if(request)request.source=scope==='records'?'records':undefined;
      const localLookup=scope==='lookup';
      if(localLookup&&!planLedgerLookup(history))throw new Error('请用月份和关键词指定本机查找条件。');
      const ledgerRequest=scope==='report';
      const ledger=ledgerRequest ? await confirmLifeLedgerAi(message.content,signal,{
        scope:ledgerScopes.get(messageIndex),onScopeChange:scope=>ledgerScopes.set(messageIndex,scope),
      }) : undefined;
      const privateOnly = onDevice || !!reference&&(offline||!await queryModelConfigured());
      let expectedDestination = privateOnly
        ? {baseUrl:(await getSetting('ai.baseUrl')).trim(),model:(await getSetting('ai.model')).trim()}
        : localLookup ? undefined : ledgerRequest
        ? (ledger ? ledger.expectedDestination : false) : await getLifeChatDestination(signal);
      let lifeGrant:LifeGrant|undefined;
      let queryGrant:QueryGrant|undefined;
      let queryStarted=false;
      const previous = queryEvidence.get(history[messageIndex-1]);
      if (life && expectedDestination && !disposed && isCurrentSession()) {
        const review = await prepareLife(life,expectedDestination,signal,{
          keepsake:reference, previous:lastLife, choose:chooseLifeFocus, ledger: previous, onStep: step=>status(step), check,
        });
        queryStarted = true;
        const choice = review.cancelled ? false : review.localRead ? 'local' : review.result ? await confirmLifeSearch(review.result,signal,{...expectedDestination,question:life.question,localOnly:privateOnly}) : 'local';
        if (!choice) expectedDestination = false;
        else lifeGrant = approveLife(review,choice==='analyze');
      } else if (request && !localLookup && expectedDestination && !disposed && isCurrentSession()) {
        const review = await prepareQuery(request,expectedDestination,signal,{previous,report: reportEvidence.get(history[messageIndex-1]),onStep:step=>status(step),check});
        queryStarted = true;
        const grant = await confirmQuery(review,signal);
        if (!grant) expectedDestination = false;
        else queryGrant = grant;
      }
      // 其他标签页修改配置时不会触发本页的 settings-changed。先同步地址，避免用旧地址重绘授权时取消新会话。
      if (expectedDestination && !privateOnly && !signal.aborted && !disposed && isCurrentSession() &&
          (currentDestination?.baseUrl !== expectedDestination.baseUrl || currentDestination.model !== expectedDestination.model)) {
        await refreshRecipient();
      }
      if (disposed || !isCurrentSession()) return;
      if (expectedDestination === false || signal.aborted) {
        const question = draft.messages[messageIndex];
        if (question?.role !== 'user') return;
        const answer = draft.messages[messageIndex + 1];
        const target = regenerate && answer?.role === 'assistant' ? answer : question;
        cancelledTurns.set(target, { question, regenerate, text: queryStarted ? '已取消分析，未发送本机查询结果。' : regenerate ? '已取消重新回答，原回复保留。'
          : draft.chatReply?.messageIndex === messageIndex ? '已取消重试，已有内容保留。'
            : photos.length ? '未发送，消息和照片仍保存在本机。' : '未发送，消息仍保存在本机。' });
        failedMessageIndex = undefined;
        status(''); render(); return;
      }
      status(onDevice ? '正在核对本机记录…' : localLookup ? '正在核对本机账单…' : '拾光正在想…');
      // 前台文字发送已确认后，让出低优先级的语音排版请求。
      voiceLayouts.cancel();
      const question = draft.messages[messageIndex].content;
      const useAgent=scope==='agent'&&!reference&&!photos.length;
      const sourcesRestricted=!!forced?.sources?.length;
      const allowMemory=!sourcesRestricted||forced!.sources!.includes('memory');
      const memoryGrant=useAgent&&(!forced||(sourcesRestricted&&allowMemory))&&expectedDestination&&pickedMemory&&recallTopic(question)
        ? grantMemoryTurn(pickedMemory,question,expectedDestination) : undefined;
      if(useAgent)taskStop=new AbortController();
      const task = startChatReply(draft, messageIndex, regenerate, {
        agent:useAgent?{auto:!forced||sourcesRestricted,skillId:forced?.id,allowedSources:forced?.sources,today,stopSignal:taskStop?.signal,
          origin:chooseOrigin,confirm:async(info,s)=>{
            if(disposed||!isCurrentSession())return false;
            const value=await reviewTask(info,s);
            if(disposed||!isCurrentSession())return false;
            return value;
          }}:undefined,
        captureAt, memoryGrant, skipRecall:skipRecall||(!!forced&&!sourcesRestricted)||!allowMemory,
        photos: ledger ? [] : photos, ledgerGrant: ledger ? ledger.ledgerGrant : undefined,
        expectedDestination, localLookup, queryGrant, lifeGrant, ledgerAnalysis: !!ledger || localLookup || !!queryGrant || !!lifeGrant, ledgerReview: ledger ? ledger.review : undefined,
      });
      cancelledTurns.clear();
      // 从这里起请求归会话持有；页面销毁只解除订阅，不中止已确认的发送。
      controller = undefined;
      watchReply(task);
      // 新请求改变了取消/失败提示；只在开始时同步一次结构，后续 delta 局部绘制。
      render(false);
      await task.done;
      if (disposed) return;
      if (!draft.chatReply) {
        if (regenerate) {
          for (const key of ledgerResults.keys()) if (key > messageIndex) ledgerResults.delete(key);
          for (const key of ledgerScopes.keys()) if (key > messageIndex) ledgerScopes.delete(key);
        }
        if (ledger) ledgerResults.set(draft.messages.length - 1, ledger.review);
        readyToSummarize = false;
        renderPhotos(); render();
      }
    } catch (error) {
      failedMessageIndex = messageIndex;
      status(signal.aborted ? '已停止，消息仍保留在本机。' : error instanceof Error ? error.message : '发送失败，可重试。', !signal.aborted && needsAiConfig(error));
      render();
    } finally {
      if (!disposed) { setBusy(false); render(false); }
      taskStop = undefined;
      controller = undefined;
    }
  }

  function watchReply(task: ChatReply): void {
    offReply?.();
    replyTask = task;
    const refresh = () => {
      if (disposed) return;
      const checkpoint = draft.chatReply;
      streamedReply = checkpoint?.content ?? '';
      failedMessageIndex = task.running ? undefined : checkpoint?.messageIndex;
      failedRegenerate = checkpoint?.regenerate ?? false;
      if (!task.running && !checkpoint && task.ledgerReview) ledgerResults.set(draft.messages.length - 1, task.ledgerReview);
      const text = task.running ? (task.agentStep || (streamedReply ? '正在回复…' : '拾光正在想…'))
        : task.saveFailed ? '回复暂存在本次运行中，请勿关闭应用；可重新打开重试保存。'
          : task.cancelled ? '已取消本次任务，消息仍保留在本机。'
            : checkpoint?.status === 'stopped' ? '已停止，已收到的内容仍保留在本机。'
              : checkpoint ? task.error instanceof Error ? task.error.message : '回复中断，可重试。' : task.agentNotice || '';
      status(text, !task.running && needsAiConfig(task.error));
      paintLiteConsent();
      setBusy(task.running);
      if (task.running) {
        if (streamBubble?.classList.replace('chat-incomplete', 'chat-streaming')) streamBubble.setAttribute('aria-label', '正在回复');
        scheduleReplyPaint();
      }
      else {
        if (task.captureFeedback) {
          const undo = task.captureUndo;
          if (undo) {
            showToast(task.captureFeedback, {
              duration: 4200,
              actionText: '撤销',
              onAction: () => {
                void undoAutoMemoryBatch(undo).then(res => {
                  showToast(res.undone ? '已撤销刚才的自动记忆' : '记忆已手动调整，无需撤销');
                });
              },
            });
          } else {
            showToast(task.captureFeedback);
          }
        }
        render(false); // 完成、失败和停止不等待下一帧，保留最后一段文字。
        if (sourceState !== 'ready') void refreshSource().catch(() => {});
      }
    };
    offReply = task.subscribe(refresh);
    refresh();
  }

  async function switchSession(key: string, noteId?: number): Promise<void> {
    if (sending || voiceOpen || disposed) return;
    try {
      await persist(false);
      const note = noteId == null ? undefined : await getLifeNote(noteId);
      if (noteId != null && (!note || note.deletedAt)) throw new Error('记录已删除');
      const stored = unsavedChatDrafts.get(key) ?? await getLifeDraft(key);
      if (disposed || voiceOpen) return;
      const active = getActiveChatReply(key);
      const nextDraft = active?.draft ?? (stored ? migrateLifeDraft(stored) : await newLifeChatDraft(key, note));
      const nextState = await reconcileLifeChatDraft(nextDraft, note, !!active?.running);
      if (disposed) return;
      dispose();
      renderChat(host, { draft: nextDraft, existing: note, sourceState: nextState, sessionVersion: nextSessionVersion(key) });
    } catch { showToast('会话切换失败，当前内容仍保留'); }
  }

  async function showHistory(): Promise<void> {
    try {
      await persist(false);
      if (disposed || voiceOpen) return;
      let closed = false;
      openSheet({ ariaLabel: '历史会话', onClose: () => { closed = true; }, render(el) {
        el.innerHTML = `<div class="sheet-head"><h3>历史会话</h3><button class="icon-btn" data-history-close aria-label="关闭历史会话">×</button></div><div class="sheet-scroll chat-history"><label class="sr-only" for="chat-history-search">搜索会话</label><input id="chat-history-search" class="note" placeholder="搜索会话标题"><div id="chat-history-list"></div><div class="chat-history-pages"><button class="btn ghost" data-history-prev>上一页</button><span data-history-page role="status"></span><button class="btn ghost" data-history-next>下一页</button></div></div>`;
        const list = el.querySelector('#chat-history-list')!;
        let query = '', generation = 0, page = 0;
        let cursors: Array<LifeChatSession | undefined> = [undefined];
        let matches: LifeChatSession[] = [];
        const previous = el.querySelector<HTMLButtonElement>('[data-history-prev]')!;
        const next = el.querySelector<HTMLButtonElement>('[data-history-next]')!;
        const paint = async () => {
          const request = ++generation;
          previous.disabled = true; next.disabled = true;
          try {
            const rows = await listLifeChatSessions({ query, before: cursors[page], limit: 31 });
            if (closed || request !== generation) return;
            matches = rows.slice(0, 30);
            previous.disabled = page === 0; next.disabled = rows.length <= 30;
            el.querySelector('[data-history-page]')!.textContent = `第 ${page + 1} 页`;
            list.innerHTML = matches.length ? matches.map((session, index) => `<button class="chat-history-row" data-history-index="${index}" ${session.key === draft.key ? 'aria-current="true"' : ''}><strong>${esc(session.title)}</strong><small>${new Date(session.updatedAt).toLocaleDateString('zh-CN')} · ${session.key.startsWith('chat:recovered:') ? '保留的会话副本' : session.saved ? '已整理成记录' : '本地会话'}</small></button>`).join('') : '<p class="sub">没有匹配的会话</p>';
            list.querySelectorAll<HTMLButtonElement>('[data-history-index]').forEach(button => button.onclick = () => { const session = matches[Number(button.dataset.historyIndex)]; closeSheet(); void switchSession(session.key, session.noteId); });
            el.querySelector('.sheet-scroll')!.scrollTop = 0;
          } catch { if (!closed && request === generation) list.innerHTML = '<p class="sub">暂时无法读取会话，请重新打开。</p>'; }
        };
        previous.onclick = () => { page--; void paint(); };
        next.onclick = () => { cursors[++page] = matches.at(-1); void paint(); };
        el.querySelector('[data-history-close]')!.addEventListener('click', closeSheet);
        el.querySelector<HTMLInputElement>('#chat-history-search')!.oninput = event => { query = (event.target as HTMLInputElement).value.trim(); page = 0; cursors = [undefined]; void paint(); };
        void paint();
      } });
    } catch { showToast('暂时无法读取历史会话'); }
  }

  function syncComposer(force = false): void {
    const blocked = sending || voiceOpen;
    const hasInput = !!input.value.trim() || draft.photos.length > 0;
    const canOrganize = draft.messages.some(message => message.role === 'user');
    const nextState = `${sending}:${voiceOpen}:${hasInput}:${canOrganize}:${!!draft.summaryProposal}:${sourceState}`;
    if (!force && composerState === nextState) return;
    composerState = nextState;
    host.querySelector<HTMLButtonElement>('[data-chat-config-error]')!.disabled = blocked;
    host.querySelector<HTMLButtonElement>('[data-life-chat-send]')!.hidden = sending;
    host.querySelector<HTMLButtonElement>('[data-life-chat-send]')!.disabled = blocked || sourceState !== 'ready' || !hasInput;
    input.disabled = blocked;
    host.querySelectorAll<HTMLButtonElement>('[data-life-chat-photo],[data-chat-voice],[data-chat-memory],[data-chat-task],[data-task-mode]').forEach(button => { button.disabled = blocked || sourceState !== 'ready' || !!keepsake; });
    host.querySelectorAll<HTMLInputElement|HTMLButtonElement>('[data-chat-keepsake],[data-chat-linked]').forEach(control => { control.disabled=blocked; });
    host.querySelector('[data-chat-voice]')!.setAttribute('aria-expanded', String(voiceOpen));
    header.querySelectorAll<HTMLButtonElement>('button:not([data-act="back"])').forEach(button => { button.disabled = blocked; });
    messagesEl.querySelectorAll<HTMLButtonElement>('[data-chat-prompt],[data-chat-regenerate],[data-task-retry],[data-offline-catalog],[data-life-chat-retry],[data-life-chat-summary],[data-life-chat-continue],[data-ledger-evidence],[data-ledger-followup],[data-life-expand],[data-life-hit],[data-more-life]').forEach(button => { button.disabled = blocked; });
    const organize = host.querySelector<HTMLButtonElement>('[data-chat-organize]')!;
    organize.disabled = blocked || sourceState !== 'ready' || !canOrganize;
    organize.querySelector('span')!.textContent = draft.summaryProposal ? '草稿' : '整理';
    organize.title = draft.summaryProposal ? '查看记录草稿' : '整理成记录';
    organize.setAttribute('aria-label', organize.title);
  }
  function resizeInput(): void { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 150)}px`; syncComposer(); }
  host.querySelector<HTMLButtonElement>('[data-chat-reload]')!.onclick = () => { void (async () => {
    if (sending || voiceOpen || disposed || sourceState !== 'conflict') return;
    setBusy(true); clearTimeout(persistTimer);
    try {
      await persist();
      const recovered = await recoverLifeChatDraft(draft);
      if (disposed || !isCurrentSession()) return;
      saved = true;
      unsavedChatDrafts.delete(sessionKey);
      dispose();
      renderChat(host, { draft: recovered.draft, existing: recovered.note,
        sourceState: recovered.note.aiExcluded ? 'excluded' : 'ready', sessionVersion: nextSessionVersion(sessionKey) });
      showToast('已重新载入；旧文字和照片可在历史会话的副本中查看');
    } catch (error) { status(error instanceof Error ? error.message : '恢复失败，当前草稿仍保留'); }
    finally { if (!disposed) setBusy(false); }
  })(); };
  header.querySelector<HTMLButtonElement>('[data-chat-history]')!.onclick = () => { void showHistory(); };
  header.querySelector('[data-chat-start]')!.addEventListener('click', () => { resetLiteSession(draft.key); void switchSession(`chat:session:${crypto.randomUUID()}`); });
  header.querySelector('[data-chat-settings]')!.addEventListener('click', openAiSettings);
  host.querySelector('[data-chat-organize]')!.addEventListener('click', () => { if (draft.summaryProposal) openSummary(); else void summarize(); });
  host.querySelector('[data-chat-config-error]')!.addEventListener('click', openAiSettings);
  host.querySelector('[data-chat-jump]')!.addEventListener('click', () => { messagesEl.scrollTop = messagesEl.scrollHeight; host.querySelector<HTMLButtonElement>('[data-chat-jump]')!.hidden = true; });
  messagesEl.addEventListener('scroll', () => { host.querySelector<HTMLButtonElement>('[data-chat-jump]')!.hidden = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 100; });
  host.querySelector('[data-chat-voice]')!.addEventListener('click', () => {
    if (sending || voiceOpen || draft.aiExcluded || existing?.aiExcluded) return;
    // Keep message identities: a completed reply may finish layout after voice is ended.
    const prefix = new Set(draft.messages);
    const voiceEpoch = ++nextVoiceEpoch;
    const ownedMessages = new Set<LifeChatMessage>();
    const voiceMessages = new Map<string, LifeChatMessage>();
    const voiceOrder = new Map<string, number>();
    bindVoiceNodes();
    voiceOpen = true; syncComposer();
    stopVoice = openLifeVoice({ container: host.querySelector('.life-chat-input-wrap')!,
      onTranscript: (messages, destination, mode) => {
        if (disposed || !isCurrentSession()) return;
        if (cancelledTurns.size && messages.some(message => message.role === 'assistant' && message.content.trim())) {
          cancelledTurns.clear(); status('');
          messagesEl.querySelectorAll('[data-chat-cancelled]').forEach(notice => notice.remove());
        }
        let structureChanged = mode !== 'upsert';
        const current = messages.map((snapshot, index) => {
          const id = snapshot.id ?? `legacy:${index}`;
          let message = voiceMessages.get(id);
          if (!message || message.role !== snapshot.role) {
            message = { role: snapshot.role, content: '' }; voiceMessages.set(id, message);
            ownedMessages.add(message); voiceEpochs.set(message, voiceEpoch);
          }
          voiceOrder.set(id, snapshot.order ?? index);
          if (!!message.content.trim() !== !!snapshot.content.trim()) structureChanged = true;
          if (message.content !== snapshot.content) { message.content = snapshot.content; delete message.voiceDisplay; voiceDirty.add(message); }
          if (snapshot.role === 'assistant' && snapshot.search) message.search = structuredClone(snapshot.search);
          return message;
        });
        if (structureChanged) {
          const previousMessages = draft.messages;
          const ordered = mode === 'upsert'
            ? [...voiceMessages.entries()].sort(([a], [b]) => voiceOrder.get(a)! - voiceOrder.get(b)!).map(([, message]) => message)
            : current;
          // A final native flush can arrive after this overlay closes. Merge only its own block
          // into the current draft so later text replies and another voice session survive.
          let anchor = 0;
          let foundOwned = false;
          const remaining: LifeChatMessage[] = [];
          for (const message of previousMessages) {
            if (ownedMessages.has(message)) {
              if (!foundOwned) { anchor = remaining.length; foundOwned = true; }
            } else {
              remaining.push(message);
              if (!foundOwned && (prefix.has(message) || (voiceEpochs.get(message) ?? Infinity) < voiceEpoch)) anchor = remaining.length;
            }
          }
          remaining.splice(anchor, 0, ...ordered.filter(message => message.content.trim()));
          draft.messages = remaining;
          const included = new Set(draft.messages);
          for (const message of previousMessages) if (!included.has(message)) { voiceDirty.add(message); voiceIndices.delete(message); }
          draft.messages.forEach((message, index) => voiceIndices.set(message, index));
          voiceStructureChanged = true;
        }
        if (destination) messages.forEach((snapshot, index) => { if (snapshot.id && snapshot.complete === true) voiceLayouts.add(current[index], destination); });
        voiceCheckpoint.changed();
        if (!voiceOpen || document.hidden || messages.some(message => message.complete === true)) voiceCheckpoint.flush();
        scheduleVoicePaint();
      },
      onClose() {
        voiceOpen = false; stopVoice = undefined;
        if (!disposed) {
          if (voicePaint != null) { cancelAnimationFrame(voicePaint); voicePaint = undefined; paintVoice(); }
          voiceCheckpoint.flush(); syncComposer();
        }
      },
    });
  });
  async function summarize(): Promise<void> {
    if (sending || voiceOpen || disposed) return;
    if (draft.aiExcluded || existing?.aiExcluded) { status('这条记录已排除 AI，不能生成摘要。'); return; }
    controller = new AbortController();
    const signal = controller.signal;
    setBusy(true);
    try {
      if (!await refreshSource()) return;
      const messages = structuredClone(draft.messages);
      const plan = prepareLifeSummary('', messages);
      const description = plan.sources.length > 1
        ? `完整会话：${messages.length} 条消息，${plan.characters.toLocaleString('zh-CN')} 字。将分 ${plan.sources.length} 段依次整理，再合并为一条建议稿；用时和调用次数会增加。原始对话完整保留。\n\n`
        : '';
      const expectedDestination = await confirmLifeAi(description + sourcePreview([]), signal);
      if (!expectedDestination || disposed || signal.aborted) return;
      status('正在整理成一条记录…');
      const proposal = await generateLifeSummary({ body: '', messages, signal, noteId: draft.noteId, sourceUpdatedAt: draft.sourceUpdatedAt, expectedDestination,
        onSummaryProgress: progress => status(progress.stage === 'segments' ? `正在整理第 ${progress.current}/${progress.total} 段…`
          : progress.stage === 'merge' ? `正在合并素材 ${progress.current}/${progress.total}…` : '正在生成记录草稿…'),
      });
      if (disposed || signal.aborted || !isCurrentSession()) return;
      draft.summaryProposal = proposal;
      await persist();
      if (!disposed && !signal.aborted && isCurrentSession()) openSummary();
    } catch (error) { status(signal.aborted ? '已停止，原始对话仍保留。' : error instanceof Error ? error.message : '暂时无法整理，请重试', !signal.aborted && needsAiConfig(error)); }
    finally { if (!disposed) setBusy(false); controller = undefined; }
  }
  function openSummary(): void {
    openLifeSummarySheet({
      draft,
      persist,
      onReturn: () => { if (!disposed) render(); },
      regenerate: async () => { await summarize(); },
      save: async () => {
        clearTimeout(persistTimer);
        await persist();
        if (!await refreshSource()) throw new Error('原记录已有变化，请先回到聊天处理');
        await persist();
        await saveLifeDraft(draft.key);
        saved = true;
        unsavedChatDrafts.delete(draft.key);
        if (isCurrentSession()) chatSessionVersions.set(draft.key, sessionVersion + 1);
        closeSheet();
        closeSubpage();
        showToast('这一刻，留下了');
      },
    });
  }

  host.querySelector('[data-life-chat-photo]')!.addEventListener('click', () => host.querySelector<HTMLInputElement>('#lchat-file')!.click());
  host.querySelector<HTMLInputElement>('#lchat-file')!.onchange = event => { void addPhotos((event.target as HTMLInputElement).files); };
  host.querySelector('[data-life-chat-send]')!.addEventListener('click', () => { void send(); });
  host.querySelector('[data-life-chat-stop]')!.addEventListener('click', () => { if(taskStop) taskStop.abort(); else if (replyTask?.running) replyTask.stop(); else controller?.abort(); });
  input.oninput = () => { paintRecipient(); draft.pendingReply = input.value; persistQuiet(); resizeInput(); };
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); void send(); } });
  const activeReply = getActiveChatReply(draft.key);
  if (activeReply) watchReply(activeReply);
  else if (draft.chatReply) {
    streamedReply = draft.chatReply.content;
    failedMessageIndex = draft.chatReply.messageIndex;
    failedRegenerate = draft.chatReply.regenerate;
    status(draft.chatReply.status === 'stopped' ? '已停止，已收到的内容仍保留在本机。' : '上次回复未完成，已保留收到的内容，可重试。');
  } else if (draft.messages.at(-1)?.role === 'user') {
    failedMessageIndex = draft.messages.length - 1;
    status('上次消息尚未完成回复，可重试。');
  }
  syncSourceNotice();
  renderPhotos();
  render();
  void loadMessagePhotos();
  requestAnimationFrame(resizeInput);
}
