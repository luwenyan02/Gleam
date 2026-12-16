import { esc } from '../../core/esc';
import { supportsMcpSchema } from '../../core/mcpSchema';
import type { McpService, McpTool } from '../../core/extensionAssets';
import { saveService, deleteService } from '../../core/repo/extensionRepo';
import { discoverMcp, normalizeMcpUrl, saveMcpKey, forgetMcpKey, hasMcpKey, sameMcpDefinition } from '../../core/mcpClient';
import { secretStore } from '../../core/secretStore';
import { openPickList } from '../../shared/pickList';
import { confirmDialog } from '../shell/dialog';
import { editExtension, filterTools } from './extensionEditor';

const authentication = [
  { value: 'none', label: '无认证' },
  { value: 'bearer', label: 'Bearer 密钥' },
  { value: 'X-API-Key', label: 'X-API-Key' },
  { value: 'Api-Key', label: 'Api-Key' },
];

async function clearOldKey(previous?: McpService) {
  if (previous?.credentialId) {
    try { await forgetMcpKey(previous); }
    catch { return '。旧密钥清理失败，请在服务端撤销'; }
  }
  return '';
}

function toolHtml(tool: McpTool, index: number) {
  const props = tool.inputSchema.properties;
  const fields = props && typeof props === 'object' ? Object.keys(props) : [];
  const compatible=supportsMcpSchema(tool.inputSchema);
  const state=!compatible ? '参数约束不兼容，暂不可调用' : tool.readOnlyHint ? '服务声明只读' : '未声明只读，使用前需核对';
  return `<div class="ext-tool">
    <label class="ext-check">
      <input type="checkbox" data-tool="${index}" ${tool.enabled ? 'checked' : ''} ${!compatible && !tool.enabled ? 'disabled' : ''}>
      <span>${esc(tool.name)}<small class="sub">${state}</small><small class="sub">${esc(tool.description.slice(0, 180))}${tool.description.length > 180 ? '…' : ''}</small></span>
    </label>
    ${fields.length || tool.description.length > 180 ? `<details><summary>查看定义</summary>
      ${tool.description.length > 180 ? `<p class="sub">${esc(tool.description)}</p>` : ''}
      <p class="sub">参数　${esc(fields.join('、') || '无')}</p></details>` : ''}
  </div>`;
}

export function editMcp(previous?: McpService, onSaved?: (id?: string) => void) {
  const id = previous?.id ?? crypto.randomUUID();
  const initialAuth = previous?.keyHeader ?? previous?.auth ?? 'none';
  let auth = initialAuth;
  let tools = previous?.tools.map(t => ({ ...t })) ?? [];
  let verified = previous?.verified ?? false;
  let keepKey = !!previous?.credentialId;
  let checking: AbortController | undefined;
  editExtension({
    title: previous ? '编辑 MCP 服务' : '添加 MCP 服务',
    name: previous?.name ?? '', placeholder: '如，公共馆藏', onSaved,
    content: `<label class="ext-label">服务地址 · Streamable HTTP
        <input id="ext-url" type="url" autocomplete="off" autocapitalize="off" spellcheck="false"
          maxlength="2048" value="${esc(previous?.url)}" placeholder="https://example.com/mcp">
      </label>
      <div class="ext-between ext-auth"><span>认证方式</span><button class="pick-trigger" data-ext-auth></button></div>
      <div data-ext-credential>
        <label class="ext-label">独立密钥
          <input id="ext-key" type="password" autocomplete="new-password" spellcheck="false" placeholder="填写此服务的密钥">
        </label>
        <div class="ext-between"><span class="sub">${secretStore.kind === 'session' ? '密钥仅在当前标签页有效。' : '密钥在本机加密保存。'}</span>
          <button class="ext-clear" data-ext-clear hidden>清除密钥</button></div>
      </div>
      <button class="btn ghost" data-ext-connect>测试连接并查看工具</button>
      <p class="sub ext-note" data-ext-status role="status"></p>
      <div data-ext-tools></div>
      <label class="ext-check"><input type="checkbox" id="ext-enabled" ${previous?.enabled !== false ? 'checked' : ''}>启用此服务</label>
      ${previous ? '<button class="ext-delete" data-ext-delete>删除服务</button>' : ''}`,
  }, ({ el, signal, field, save, commit, error }) => {
    const address = field('url');
    const key = field('key');
    const authPicker = el.querySelector<HTMLButtonElement>('[data-ext-auth]')!;
    const connect = el.querySelector<HTMLButtonElement>('[data-ext-connect]')!;
    const removeKey = el.querySelector<HTMLButtonElement>('[data-ext-clear]')!;
    const status = el.querySelector<HTMLElement>('[data-ext-status]')!;
    const list = el.querySelector<HTMLElement>('[data-ext-tools]')!;
    const resetButton = () => {
      connect.textContent = checking ? '正在连接 · 取消' : previous ? '重新连接并核验工具' : '测试连接并查看工具';
    };
    const drawTools = () => {
      list.innerHTML = tools.length ? `<h4>选择工具 · ${tools.length}</h4>
        <p class="sub">只勾选确认可信的只读工具。已跳过声明写入的工具。</p>
        ${tools.map(toolHtml).join('')}` : '';
      list.querySelectorAll<HTMLInputElement>('[data-tool]').forEach((input, i) => {
        input.onchange = () => { tools[i].enabled = input.checked; };
      });
      filterTools(list, '搜索工具名称或说明');
    };
    const onEndpoint = () => !!previous && auth === initialAuth && address.value.trim() === previous.url;
    function updateAuth() {
      authPicker.textContent = authentication.find(a => a.value === auth)!.label;
      el.querySelector<HTMLElement>('[data-ext-credential]')!.hidden = auth === 'none';
      removeKey.hidden = !keepKey;
      key.placeholder = keepKey ? '留空沿用本机密钥' : '填写此服务的密钥';
    }
    function invalidate(endpointChanged: boolean) {
      error(null);
      verified = false;
      if (endpointChanged) {
        // 防止改地址、改认证头后把旧密钥带给其他接收方。
        key.value = '';
        keepKey = false;
        tools = [];
        updateAuth();
        drawTools();
      }
      status.textContent = '可先保存配置。核验工具前，不会调用服务。';
    }
    address.oninput = () => invalidate(true);
    key.oninput = () => invalidate(false);
    removeKey.onclick = () => {
      keepKey = false;
      key.value = '';
      updateAuth();
      invalidate(false);
      status.textContent = '保存后清除本机密钥。取消编辑可保留。';
    };
    authPicker.onclick = () => openPickList({
      container: el, title: '认证方式', items: authentication, selected: auth,
      onPick(value) {
        if (auth === value || signal.aborted) return;
        auth = value as typeof auth;
        invalidate(true);
      },
    });

    function draft(): McpService {
      const url = normalizeMcpUrl(address.value.trim());
      const name = field('name').value.trim();
      if (!name) throw new Error('请填写服务名称');
      const service: McpService = {
        id, name, url, verified: verified && field('enabled').checked, tools, enabled: field('enabled').checked,
        auth: auth === 'none' ? 'none' : 'bearer',
      };
      if (auth === 'Api-Key' || auth === 'X-API-Key') service.keyHeader = auth;
      if (service.auth === 'bearer') {
        if (key.value.trim()) service.credentialId = crypto.randomUUID();
        else if (keepKey && onEndpoint() && url === previous?.url) service.credentialId = previous.credentialId;
      }
      return service;
    }
    signal.addEventListener('abort', () => checking?.abort(), { once: true });
    connect.onclick = async () => {
      if (checking) { checking.abort(); return; }
      const controller = new AbortController();
      checking = controller;
      error(null);
      resetButton();
      const inputs = [...el.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
        '.ext-form input,.ext-form button:not([data-ext-connect]),[data-ext-save]',
      )].filter(input=>!input.disabled);
      inputs.forEach(i => { i.disabled = true; });
      try {
        const service = draft();
        if (service.auth === 'bearer' && !service.credentialId) throw new Error('请填写此服务的密钥');
        const next = await discoverMcp(service, key.value.trim() || undefined, controller.signal);
        if (signal.aborted || controller.signal.aborted) return;
        // 只保留同一个服务下定义未变的原有选择。拒绝自动启用新工具。
        const retained = tools.filter(t => t.enabled);
        tools = next.map(t => ({ ...t, enabled: retained.some(old => sameMcpDefinition(t, old)) }));
        verified = true;
        status.textContent = tools.length ? '已连接。勾选工具并保存后，聊天才可选用。' : '已连接，未发现兼容的只读工具。';
        drawTools();
      } catch (e) {
        if (signal.aborted) return;
        if (controller.signal.aborted) status.textContent = '连接已取消，原配置不变。';
        else error(e);
      } finally {
        checking = undefined;
        inputs.forEach(i => { i.disabled = false; });
        resetButton();
      }
    };

    save.onclick = () => commit(async () => {
      const next = draft();
      if (previous && !onEndpoint() && !await confirmDialog({
        title: '更改服务连接？', message: '旧密钥会被清除。与此服务关联的技能将使用新配置，请核对地址与工具。', okText: '确认更改',
      })) return;
      if (signal.aborted) return;
      const newKey = next.auth === 'bearer' ? key.value.trim() : '';
      try {
        if (newKey) await saveMcpKey(next, newKey);
        await saveService(next, previous ?? null);
      } catch (e) {
        if (newKey) await clearOldKey(next);
        throw e;
      }
      const warning = previous?.credentialId !== next.credentialId ? await clearOldKey(previous) : '';
      const message = !next.enabled ? '服务已暂停' : next.verified ? '已保存服务' : '已保存配置，待核验';
      return { id, message: message + warning };
    });
    if (previous) el.querySelector<HTMLButtonElement>('[data-ext-delete]')!.onclick = () => commit(async () => {
      if (!await confirmDialog({
        title: '删除此服务？', message: '将清除本机密钥，保留技能。相关工具需要在技能中重新关联。', okText: '删除', danger: true,
      }) || signal.aborted) return;
      await deleteService(previous.id, previous);
      return { message: '已删除服务' + await clearOldKey(previous) };
    });
    if (previous && keepKey) void hasMcpKey(previous).catch(() => false).then(has => {
      if (!signal.aborted && keepKey && !has) {
        keepKey = false;
        updateAuth();
        status.textContent = '请补填密钥，再重新连接。';
      }
    });
    status.textContent = verified ? '已核验。工具有变化时，请重新连接。' : '可离线保存配置。测试时仅核验连接并读取工具目录。';
    updateAuth();
    resetButton();
    drawTools();
  });
}
