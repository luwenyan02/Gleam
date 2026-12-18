import './settings.css';
import { esc } from '../../core/esc';
import { emit, on } from '../../core/store';
import { getSetting, setSetting } from '../../core/repo/settingsRepo';
import { testAiConnection, listAiModels, verifyNativeTools } from '../../core/repo/aiRepo';
import { nativeToolEndpoint, rememberToolMode, restoreToolMode, toolProbeEndpoint } from '../../core/aiChatOptions';
import { formatModelDestination } from '../../core/aiModels';
import { AI_PROVIDERS, buildModelChoices, matchProviderId, modelPreset } from './providers';
import { registerSubpage, openSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { showToast } from '../shell/toast';
import { openExtensions } from '../life/extensionSettings';
import { iconHtml } from '../../assets/icons';
import { openPickList } from '../../shared/pickList';
import { canRememberAi, isAiRemembered } from '../../core/repo/browserAiVault';
import { initializeAiProviderProfiles, setRememberAi, setAiBaseUrl, setAiConfigField, switchAiProvider, testAndSaveAiProvider } from '../../core/repo/aiProviderRepo';
import { bailianVoiceSettingsHtml, handleVoiceSettingsChange, handleVoiceSettingsInput, handleVoiceSettingsClick, isVoiceKeyWritePending } from './bailianVoiceSettings';
import { getVoiceSettingsEpoch, invalidateVoiceConnectionTest, mountVoiceConnectionTest, syncVoiceConnectionTest } from './bailianVoiceTestSettings';
import { aiKeyInputHtml, getAiKeySettingsEpoch, handleAiKeyChange, handleAiKeyInput, preserveAiKeyDraft, waitForAiKeyWrites } from './aiKeySettings';

let body: HTMLElement | undefined;
let settingsRefreshToken = 0;
let customModel = false;
let aiActionPending = false;
let pendingSettingWrites: Promise<void> = Promise.resolve();
const failedSettingWrites = new Set<string>();
function syncAiAction(el: HTMLElement): void {
  const card = el.querySelector<HTMLElement>('[aria-label="AI 记账"]');
  card?.setAttribute('aria-busy', String(aiActionPending));
  card?.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach(control => { control.disabled = aiActionPending; });
}
async function aiAction(el: HTMLElement, operation: () => Promise<void>, forgetting = false): Promise<void> {
  if (aiActionPending) return;
  aiActionPending = true; syncAiAction(el);
  try {
    await pendingSettingWrites;
    if (forgetting) {
      await waitForAiKeyWrites().catch(() => {});
      await operation();
      return;
    }
    if (failedSettingWrites.size) throw new Error('AI 配置保存失败，请重新填写后重试');
    await waitForAiKeyWrites(); await operation();
  }
  catch (error) { showToast(error instanceof Error ? error.message : 'AI 配置操作失败，请重试', 3600); }
  finally { aiActionPending = false; void refresh(); }
}

function rememberAi(el: HTMLElement, enabled: boolean): void {
  void aiAction(el, async () => {
    await setRememberAi(enabled);
    emit('settings-changed', { key: 'ai.apiKey' });
    showToast(enabled ? '已开启，下次打开可继续使用' : '已清除本浏览器保存的 AI 密钥和平台配置');
  }, !enabled);
}

/** 直接叠放在来源页面上，关闭后保留来源草稿与焦点。 */
export function openAiSettings(): void { openSubpage('sp-ai-settings'); }

async function refresh(): Promise<void> {
  const el = body;
  if (!el?.isConnected) return;
  const token = ++settingsRefreshToken;
  const voiceEpoch = getVoiceSettingsEpoch();
  const aiKeyEpoch = getAiKeySettingsEpoch();
  const voiceSettings = await bailianVoiceSettingsHtml();
  if (token !== settingsRefreshToken || !el.isConnected) return;
  // [AI] AI 记账配置（OpenAI 兼容接口 + 自动入账阈值）
  const loaded = await Promise.all([
    initializeAiProviderProfiles(), getSetting('ai.modelCatalogCache'), isAiRemembered(), getSetting('life.agentLite'),
  ]).catch(() => undefined);
  if (!loaded) {
    const saved = await isAiRemembered().catch(() => false);
    if (token !== settingsRefreshToken || !el.isConnected) return;
    el.innerHTML = `<section class="card"><h3 class="card-title">AI 记账</h3><p role="alert">平台配置暂时无法读取或保存，原设置未清除，请重试。</p><button class="chip" data-act="ai-reload">重新加载</button>
      ${saved ? '<button class="chip" data-act="ai-forget">清除本浏览器保存的全部 AI 密钥并重新配置</button>' : ''}</section>${voiceSettings}`;
    syncVoiceConnectionTest(el);
    return;
  }
  const [config, modelCache, remembered, agentLite] = loaded;
  const { baseUrl: aiBase, model: aiModel, apiKey: aiKey, threshold: aiThreshold, providerId } = config;
  if (!el.isConnected) return;

  // [AI] 平台回显（按 baseUrl 前缀匹配，匹配不上=自定义）
  await restoreToolMode({baseUrl:aiBase,model:aiModel});
  const providerLabel = providerId !== 'custom'
    ? (AI_PROVIDERS.find((p) => p.id === providerId)?.name ?? '自定义')
    : '自定义';
  const modelLabel = aiModel || '选择模型';
  const selectedModel = modelPreset(aiBase, aiModel);
  const showCustomModel = customModel || !!aiModel && !buildModelChoices(aiBase, '', modelCache).some(model => model.value.toLowerCase() === aiModel.toLowerCase());

  if (token !== settingsRefreshToken || !el.isConnected) return;
  // A slow settings read must never restore stale readiness, consent, or test success.
  if (voiceEpoch !== getVoiceSettingsEpoch()) { void refresh(); return; }
  if (aiKeyEpoch !== getAiKeySettingsEpoch()) { void refresh(); return; }
  const restoreAiKeyDraft = el.dataset.aiProvider === providerId && el.dataset.aiBase === aiBase ? preserveAiKeyDraft(el) : () => {};
  el.dataset.aiProvider = providerId;
  el.dataset.aiBase = aiBase;
  el.dataset.aiModel = aiModel;
  const nativeTools = !!nativeToolEndpoint(aiBase,aiModel);
  const probeEndpoint = toolProbeEndpoint(aiBase);
  const voiceWorkspaceInput = el.querySelector<HTMLInputElement>('#voice-bailian-workspace');
  const voiceWorkspaceDraft = voiceWorkspaceInput?.dataset.voiceDirty ? voiceWorkspaceInput.value : undefined;
  const voiceKeyDraft = isVoiceKeyWritePending() ? '' : el.querySelector<HTMLInputElement>('#voice-bailian-key')?.value ?? '';
  const voiceRegionInput = el.querySelector<HTMLElement>('#voice-bailian-region');
  const voiceRegionDraft = voiceRegionInput?.dataset.voiceDirty ? voiceRegionInput.dataset.region : undefined;
  const voiceSourceInput = el.querySelector<HTMLInputElement>('#voice-key-shared');
  const voiceSourceDraft = voiceSourceInput?.dataset.voiceDirty ? voiceSourceInput.checked : undefined;
  const expandedDetails = new Set([...el.querySelectorAll<HTMLDetailsElement>('details[data-settings-detail][open]')].map(detail => detail.dataset.settingsDetail));
  el.innerHTML = `
    <section class="card" aria-label="AI 记账">
      <h3 class="card-title">AI 记账</h3>
      <div class="ai-set">
        <label>平台
          <button id="ai-provider" class="ai-pick-btn" type="button">${esc(providerLabel)}</button>
        </label>
        <label>API 地址<input id="ai-base" type="url" value="${esc(aiBase)}" placeholder="https://api.openai.com（OpenAI 兼容）" autocomplete="off"></label>
        <label>选择模型
          <button id="ai-model-pick" class="ai-pick-btn" type="button">${esc(modelLabel)}</button>
        </label>
        <label id="ai-custom-model"${showCustomModel ? '' : ' hidden'}>自定义模型名<input id="ai-model" type="text" value="${esc(aiModel)}" placeholder="如 qwen3.8-flash / kimi-k3" autocomplete="off"></label>
        <div class="field"><span>识别类型</span><span class="sub" id="ai-model-capability">${selectedModel ? selectedModel.vision ? '图片、文字' : '文字' : '以接口为准'}</span></div>
        <label>API Key${aiKeyInputHtml(aiKey, { providerId, baseUrl: aiBase })}</label>
        ${canRememberAi() ? `
          <div class="ai-opt-block">
            <label class="ai-check"><input type="checkbox" id="ai-remember" aria-describedby="ai-remember-note"${remembered ? ' checked' : ''}><span>在此浏览器记住 AI 配置</span></label>
            <p class="ai-hint" id="ai-remember-note">${remembered
              ? '关闭后将清除本浏览器保存的密钥与配置。'
              : '仅当前标签页有效；开启后在本机加密保存。'}</p>
          </div>` : ''}
        <label>自动入账阈值
          <div class="ai-thres"><input id="ai-thres" type="range" min="50" max="100" step="5" value="${aiThreshold}"><span class="num" id="ai-thres-val">${aiThreshold}%</span></div>
        </label>
        <p class="ai-hint">识别达到阈值且分类、账户完整时自动入账。</p>
      </div>
      <div class="field ai-section-sep"><span>连接测试</span>
        <div class="ai-actions">
          <button class="chip" data-act="ai-models">获取模型列表</button>
          <button class="chip" data-act="ai-test">测试连接</button>
        </div>
      </div>
      <details class="settings-details ai-section-sep" data-settings-detail="agent-tools">
        <summary>工具调用 · ${nativeTools ? '原生模式' : '兼容模式'}</summary>
        ${probeEndpoint && aiModel.trim() ? `
          <p class="ai-hint" data-probe-endpoint="${esc(probeEndpoint)}" title="${esc(probeEndpoint)}">${nativeTools
            ? `当前标签页已启用（${esc(formatModelDestination({ baseUrl: aiBase, model: aiModel }))}），仅发测试题核验。`
            : `当前标签页未核验（${esc(formatModelDestination({ baseUrl: aiBase, model: aiModel }))}），核验仅发测试题。`}</p>
          <div class="ai-actions">
            ${nativeTools ? '<button class="chip" data-act="ai-tools-off">改用兼容模式</button>' : ''}
            <button class="chip" data-act="ai-test-tools">${nativeTools ? '重新核验' : '核验原生工具'}</button>
          </div>` : '<p class="ai-hint">请先配置 HTTPS 地址和模型。</p>'}
      </details>
      <div class="ai-opt-block ai-section-sep">
        <label class="ai-check"><input type="checkbox" id="ai-agent-lite" aria-describedby="ai-agent-lite-note"${agentLite ? ' checked' : ''}><span>精简智能体（实验）</span></label>
        <p class="ai-hint" id="ai-agent-lite-note">${agentLite && !nativeTools
          ? '尚未核验原生工具协议，暂沿用旧模式，请先在上方核验。'
          : agentLite
          ? '已启用，同会话免重复授权（不含扩展技能）。'
          : '开启后同会话免重复授权，需先核验原生工具。'}</p>
      </div>
    </section>

    ${voiceSettings}`;

  restoreAiKeyDraft();
  for (const detail of el.querySelectorAll<HTMLDetailsElement>('details[data-settings-detail]')) detail.open = expandedDetails.has(detail.dataset.settingsDetail);
  const voiceInput = el.querySelector<HTMLInputElement>('#voice-bailian-key');
  if (voiceInput && !voiceInput.disabled) voiceInput.value = voiceKeyDraft;
  const regionInput = el.querySelector<HTMLElement>('#voice-bailian-region');
  if (regionInput && voiceRegionDraft) { regionInput.dataset.region = voiceRegionDraft; regionInput.dataset.voiceDirty = 'true'; regionInput.textContent = voiceRegionDraft === 'singapore' ? '新加坡' : '北京'; }
  const sourceInput = el.querySelector<HTMLInputElement>('#voice-key-shared');
  if (sourceInput && voiceSourceDraft !== undefined) {
    sourceInput.checked = voiceSourceDraft; sourceInput.dataset.voiceDirty = 'true';
    if (voiceInput) {
      voiceInput.readOnly = voiceSourceDraft;
      const test = el.querySelector<HTMLElement>('[data-voice-test]');
      voiceInput.placeholder = (voiceSourceDraft ? test?.dataset.maskedMainKey : test?.dataset.keySource === 'shared' ? undefined : test?.dataset.maskedKey) || (voiceSourceDraft ? '请先填写 API Key' : '输入语音 Key');
    }
  }
  const workspaceInput = el.querySelector<HTMLInputElement>('#voice-bailian-workspace');
  if (workspaceInput && voiceWorkspaceDraft !== undefined) { workspaceInput.value = voiceWorkspaceDraft; workspaceInput.dataset.voiceDirty = 'true'; }
  syncVoiceConnectionTest(el);
  syncAiAction(el);
}

export function initAiSettings(): void {
  registerSubpage('sp-ai-settings', {
    title: 'AI 配置',
    render(el) {
      const head = el.closest('.subpage')!.querySelector<HTMLElement>('.sub-head')!;
      head.insertAdjacentHTML('beforeend', `<button data-extensions>${iconHtml('ic-bolt', 18)}能力扩展</button>`);
      head.querySelector<HTMLButtonElement>('[data-extensions]')!.onclick = openExtensions;
      body = el;
      customModel = false;
      mountVoiceConnectionTest(el);
      let probe: AbortController | undefined;
      el.closest('.subpage')?.addEventListener(SUBPAGE_CLOSE_EVENT, () => {
        probe?.abort();
        if (body === el) { body = undefined; settingsRefreshToken++; }
      }, { once: true });
      el.addEventListener('click', (e) => {
        const t = e.target as HTMLElement;
        if (handleVoiceSettingsClick(t, el)) return;
        const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'ai-reload') { void refresh(); }
        else if (act === 'ai-forget') { rememberAi(el, false); }
        else if (act === 'ai-test-tools' || act === 'ai-tools-off') {
          if (probe) { probe.abort(); return; }
          if (aiActionPending) return;
          const destination = { baseUrl: el.dataset.aiBase!.trim(), model: el.dataset.aiModel!.trim() };
          if (act === 'ai-tools-off') {
            void rememberToolMode(destination,false).then(()=>{
              if(body===el){showToast('已改用兼容模式');void refresh();}
            });
            return;
          }
          // 使用已展示的地址与型号，等待输入保存后再次核对，防止在旧表单上误测其他目的地。
          const controller = new AbortController();
          probe = controller;
          const button = t.closest<HTMLButtonElement>('[data-act]')!;
          void aiAction(el, async () => {
            if (controller.signal.aborted || body !== el) return;
            await verifyNativeTools(destination,controller.signal).catch(error=>{
              if (!controller.signal.aborted) throw error;
            });
            if (body === el) showToast(controller.signal.aborted ? '已停止核验' : '已通过核验，当前标签页启用原生工具');
          }).finally(()=>{ probe = undefined; });
          button.disabled = false;
          button.textContent = '停止核验';
        }
        else if (act === 'ai-test') {
          // [AI] 发一次最小请求验证 baseUrl/model/apiKey 可用
          const btn = t.closest<HTMLButtonElement>('[data-act]')!;
          if (btn.disabled) return;
          btn.disabled = true;
          btn.textContent = '测试中…';
          const expected = { providerId: el.dataset.aiProvider!, baseUrl: el.dataset.aiBase! };
          void aiAction(el, async () => {
            await testAndSaveAiProvider(testAiConnection, expected);
            showToast('连接成功，已保存此平台配置');
          });
        } else if (act === 'ai-models') {
          // [AI] 拉取平台 /models：成功后存 'ai.recentModels' 并重渲染进下拉；失败 toast 引导
          const btn = t.closest<HTMLButtonElement>('[data-act]')!;
          if (btn.disabled) return;
          btn.disabled = true;
          btn.textContent = '获取中…';
          const currentBase = el.querySelector<HTMLInputElement>('#ai-base')?.value ?? '';
          void listAiModels(buildModelChoices(currentBase, '', null).map(model => model.value))
           .then((ms) => showToast(ms.length ? `已获取 ${ms.length} 个模型，请点击「选择模型」查看` : '该平台未返回可用模型，请手动填写模型名'))
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)))
            .finally(() => void refresh());
        } else if (t.closest('#ai-provider')) {
          // Restore a complete profile; never combine a new address with another platform's key.
          const curBase = el.querySelector<HTMLInputElement>('#ai-base')?.value ?? '';
          const curPid = el.dataset.aiProvider || matchProviderId(curBase);
          openPickList({
            container: el,
            title: '选择平台',
            items: [
              { value: 'custom', label: '自定义' },
              ...AI_PROVIDERS.map((p) => ({ value: p.id, label: p.name })),
            ],
            selected: curPid,
            onPick(value) {
              void aiAction(el, async () => {
                await switchAiProvider(String(value));
                customModel = false;
              });
            },
          });
        } else if (t.closest('#ai-model-pick')) {
          // [AI] 模型 pickList：选模型 → 填 model → dispatchEvent change；选"自定义"→ 聚焦手输
          void (async () => {
            await pendingSettingWrites;
            const [curBase, curModel, cache] = await Promise.all([
              getSetting('ai.baseUrl'), getSetting('ai.model'), getSetting('ai.modelCatalogCache'),
            ]);
            if (body !== el || !el.isConnected) return;
            const opts = buildModelChoices(curBase, curModel, cache);
            openPickList({
              // Saving the endpoint may still re-render the form while the model picker is open.
              container: el.closest<HTMLElement>('.subpage') ?? el,
              title: '选择模型',
              items: [
                { value: '__custom__', label: '自定义输入…' },
                ...opts,
              ],
              selected: curModel || undefined,
              searchable: true,
              onPick(value, label) {
                const btn = el.querySelector<HTMLButtonElement>('#ai-model-pick');
                const input = el.querySelector<HTMLInputElement>('#ai-model');
                if (!input) return;
                if (value === '__custom__') {
                  customModel = true;
                  input.closest<HTMLElement>('label')!.hidden = false;
                  // Picker teardown restores its opener on the next frame; focus the revealed editor afterwards.
                  requestAnimationFrame(() => { if (input.isConnected && !el.closest('[inert]')) input.focus(); });
                  return;
                }
                customModel = false;
                if (btn) btn.textContent = label;
                input.value = String(value);
                input.dispatchEvent(new Event('change', { bubbles: true }));
              },
            });
          })();
        }
      });
      // [AI] AI 记账配置：change 即持久化（settings-changed 重渲染后值不丢）；滑块拖动时实时回显百分比
      el.addEventListener('change', (e) => {
        const t = e.target as HTMLInputElement;
        if (t.id === 'ai-remember') { rememberAi(el, t.checked); return; }
        if (t.id === 'ai-agent-lite') {
          void setSetting('life.agentLite', t.checked).then(() => {
            emit('settings-changed', { key: 'life.agentLite' });
            showToast(t.checked ? '已开启 agent-lite 实验模式' : '已关闭 agent-lite 实验模式');
          });
          return;
        }
        if (handleVoiceSettingsChange(t)) return;
        if (handleAiKeyChange(t)) return;
        const value = t.value.trim();
        if (t.id === 'ai-base' || t.id === 'ai-model' || t.id === 'ai-thres') {
          const key = t.id === 'ai-base' ? 'ai.baseUrl' : t.id === 'ai-model' ? 'ai.model' : 'ai.autoConfirmThreshold';
          const expected = { providerId: el.dataset.aiProvider!, baseUrl: el.dataset.aiBase! };
          pendingSettingWrites = pendingSettingWrites.then(async () => {
            if (key === 'ai.baseUrl') await setAiBaseUrl(value, expected);
            else await setAiConfigField(key, key === 'ai.model' ? value : Number(value), expected);
            failedSettingWrites.delete(key);
          }).catch(() => { failedSettingWrites.add(key); showToast('AI 配置保存失败，请重试'); });
        }
      });
      // A renderer-induced change can consume the browser's native change flag.
      // The next real blur still commits our dirty draft; the editor deduplicates both events.
      el.addEventListener('focusout', (e) => {
        handleAiKeyChange(e.target as HTMLInputElement);
      });
      el.addEventListener('input', (e) => {
        const t = e.target as HTMLInputElement;
        if (handleVoiceSettingsInput(t)) return;
        if (handleAiKeyInput(t)) {
          invalidateVoiceConnectionTest('主 API Key 输入已变化，请重新测试');
          return;
        }
        if (t.id !== 'ai-thres') return;
        const label = el.querySelector('#ai-thres-val');
        if (label) label.textContent = `${t.value}%`;
      });
      void refresh();
    },
    onShow() { void refresh(); },
  });

  // aiAction refreshes once after committing the profile, including all of its settings.
  on('settings-changed', () => { if (!aiActionPending) void refresh(); });
}
