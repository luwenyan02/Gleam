import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { parseSkillMarkdown, type ExtensionAssets, type McpService, type PersonalSkill } from '../../core/extensionAssets';
import { getExtensions, saveService, saveSkill } from '../../core/repo/extensionRepo';
import { hasMcpKey } from '../../core/mcpClient';
import { openSubpage, registerSubpage, SUBPAGE_CLOSE_EVENT } from '../shell/router';
import { showToast } from '../shell/toast';
import { editorFailure } from './extensionEditor';
import { editMcp } from './extensionService';
import { editSkill } from './extensionSkill';
import './extensionSettings.css';

type Tab = 'skills' | 'services';
type ChatDraft = Partial<Pick<PersonalSkill, 'name' | 'description' | 'instructions' | 'bindings'>>;

/** 草稿仅沿用仍存在的工具关联。暂停、未核验状态与每次调用的授权不受影响。 */
export async function openSkillDraft(draft: ChatDraft = {}): Promise<void> {
  const source = document.querySelector<HTMLElement>('#sp-life-chat:not([inert])');
  try {
    const { services } = await getExtensions();
    if (source && (!source.isConnected || source.inert)) return;
    const bindings = draft.bindings?.filter(b => services.some(s =>
      s.id === b.serviceId && s.tools.some(t => t.name === b.toolName))) ?? [];
    editSkill(services, {
      name: draft.name ?? '', description: draft.description ?? '', instructions: draft.instructions ?? '',
      enabled: true, bindings,
    }, undefined, 'chat');
  } catch (e) { showToast(editorFailure(e)); }
}

export async function openExtensions(): Promise<void> {
  registerSubpage('sp-extensions', { title: '能力扩展', render: renderExtensions });
  openSubpage('sp-extensions');
}

function skillStatus(skill: PersonalSkill, { services }: ExtensionAssets, missing: Set<string>) {
  let waiting = false;
  for (const binding of skill.bindings) {
    const service = services.find(s => s.id === binding.serviceId);
    const tool = service?.tools.find(t => t.name === binding.toolName);
    if (!service || !tool) return '待修复关联';
    if (!service.enabled || !tool.enabled || !service.verified || missing.has(service.id)) waiting = true;
  }
  return waiting ? '有关联工具不可用' : skill.bindings.length ? `${skill.bindings.length} 个关联工具` : '本机技能';
}

function serviceStatus(service: McpService, missing: Set<string>) {
  if (missing.has(service.id)) return '待补密钥';
  if (!service.verified) return '待核验';
  return `${service.tools.filter(t => t.enabled).length} / ${service.tools.length} 个工具已选`;
}

function renderExtensions(body: HTMLElement): void {
  const page = body.closest<HTMLElement>('.subpage')!;
  let closed = false, busy = false;
  page.addEventListener(SUBPAGE_CLOSE_EVENT, () => { closed = true; }, { once: true });
  body.innerHTML = `<div class="ext-tabs seg" role="group" aria-label="扩展类型">
      <button data-tab="skills">个人技能</button><button data-tab="services">MCP 服务</button>
    </div>
    <div class="ext-toolbar">
      <input hidden type="file" accept=".md,.markdown,text/markdown,text/plain" aria-label="选择技能文件">
      <button class="btn compact ghost" data-ext-import>${iconHtml('ic-file', 16)}导入 SKILL.md</button>
      <button class="btn compact primary" data-ext-new></button>
    </div>
    <section data-ext-list aria-live="polite"></section>
    <p class="sub ext-hint">技能、服务与关联随加密完整备份迁移。密钥需在新设备重新填写。</p>`;
  const list = body.querySelector<HTMLElement>('[data-ext-list]')!;
  const add = body.querySelector<HTMLButtonElement>('[data-ext-new]')!;
  const file = body.querySelector<HTMLInputElement>('input[type=file]')!;
  const importer = body.querySelector<HTMLButtonElement>('[data-ext-import]')!;
  let tab: Tab = 'skills';
  let assets: ExtensionAssets;
  let missing = new Set<string>();

  function draw(id?: string, toggle = false) {
    const top = body.scrollTop;
    const skills = tab === 'skills';
    for (const option of body.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
      const active = tab === option.dataset.tab;
      option.classList.toggle('active', active);
      option.setAttribute('aria-pressed', String(active));
    }
    add.innerHTML = iconHtml('ic-plus', 17) + (skills ? '新建技能' : '添加服务');
    importer.hidden = !skills;
    const rows = assets[tab];
    if (!rows.length) {
      list.innerHTML = `<div class="card ext-empty">
        <span class="e-ic">${iconHtml(skills ? 'ic-book' : 'ic-cloud', 22)}</span>
        <strong>${skills ? '把常用做法存成技能' : '连接你信任的服务'}</strong>
        <p class="sub">${skills ? '写下什么时候用、怎样做。也可以在聊天里把一次满意的做法存下来。' :
          '添加 HTTPS 地址，测试连接后选择只读工具。支持 Streamable HTTP。'}</p>
      </div>`;
    } else {
      list.innerHTML = `<div class="card list">${rows.map((item, index) => {
        const skill = 'instructions' in item;
        const state = skill ? skillStatus(item, assets, missing) : serviceStatus(item, missing);
        const detail = skill ? item.description : item.url;
        return `<div class="ext-item">
          <button data-ext-edit="${index}" aria-label="编辑${skill ? '技能' : '服务'}，${esc(item.name)}">
            <span class="e-ic">${iconHtml(skill ? 'ic-book' : 'ic-cloud', 19)}</span>
            <span class="e-main"><strong>${esc(item.name)}</strong>
              <span class="sub">${esc(detail)}</span>
              <span class="ext-state sub">${item.enabled ? '' : '已暂停 · '}${skill ? 'v' + item.version + ' · ' : ''}${state}</span>
            </span>${iconHtml('ic-right', 16)}
          </button>
          <button role="switch" aria-checked="${item.enabled}" aria-label="启用${skill ? '技能' : '服务'}，${esc(item.name)}"
            class="switch${item.enabled ? ' on' : ''}" data-ext-toggle="${index}"></button>
        </div>`;
      }).join('')}</div>`;
    }
    body.scrollTop = top;
    if (id !== undefined) {
      const index = rows.findIndex(r => r.id === id);
      const target = list.querySelector<HTMLElement>(`[data-ext-${toggle ? 'toggle' : 'edit'}="${index}"]`);
      (target ?? add).focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest' });
    }
  }

  async function refresh(id?: string, toggle = false) {
    busy = true;
    add.disabled = importer.disabled = true;
    try {
      assets = await getExtensions();
      missing = new Set();
      await Promise.all(assets.services.map(async s => {
        if (s.auth !== 'none' && !await hasMcpKey(s).catch(() => false)) missing.add(s.id);
      }));
      if (closed) return;
      add.disabled = importer.disabled = false;
      draw(id, toggle);
    } catch (e) {
      list.innerHTML = `<p class="ext-error" role="alert">${esc(editorFailure(e))}</p><button class="btn ghost" data-ext-retry>重新加载</button>`;
    } finally { busy = false; }
  }

  const changed = (id?: string) => { void refresh(id ?? ''); };
  importer.onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files?.[0];
    file.value = '';
    if (!selected || busy) return;
    busy = true;
    try {
      if (selected.size > 128 * 1024) throw new Error('请选择小于 128 KB 的技能文本');
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer());
      if (!closed) editSkill(assets.services, parseSkillMarkdown(raw), changed, 'import');
    } catch (e) {
      if (!closed) showToast(e instanceof TypeError ? '请选择 UTF-8 编码的技能文本' : editorFailure(e));
    } finally { busy = false; }
  };

  body.onclick = async event => {
    const btn = (event.target as Element).closest('button');
    if (!btn || busy || closed) return;
    const data = btn.dataset;
    if ('extRetry' in data) return refresh();
    if (add.disabled) return;
    if (data.tab) {
      tab = data.tab as Tab;
      body.scrollTop = 0;
      draw();
    } else if ('extNew' in data) {
      if (tab === 'skills') editSkill(assets.services, undefined, changed);
      else editMcp(undefined, changed);
    } else if ('extEdit' in data) {
      const item = assets[tab][Number(data.extEdit)];
      if ('instructions' in item) editSkill(assets.services, item, changed);
      else editMcp(item, changed);
    } else if ('extToggle' in data) {
      const item = assets[tab][Number(data.extToggle)];
      busy = true;
      try {
        if ('instructions' in item) await saveSkill({ ...item, enabled: !item.enabled });
        else await saveService({ ...item, enabled: !item.enabled, verified: false }, item);
        await refresh(item.id, true);
      } catch (e) { showToast(editorFailure(e)); } finally { busy = false; }
    }
  };
  void refresh();
}
