import { esc } from '../../core/esc';
import type { McpService, PersonalSkill, SkillDraft, SkillBinding } from '../../core/extensionAssets';
import { saveSkill, deleteSkill, rollbackSkill } from '../../core/repo/extensionRepo';
import { confirmDialog } from '../shell/dialog';
import { editExtension, filterTools } from './extensionEditor';
import { mountRefinement, type ReviewedText } from './extensionRefine';

interface Candidate {
  binding: SkillBinding;
  label: string;
  status: string;
  params: string[];
  checked: boolean;
}

/** 保留失效的旧关联供核对，不能按名称自动把它换成另一项服务。 */
function choices(services: McpService[], bindings: SkillBinding[]): Candidate[] {
  const rows: Candidate[] = [];
  const chosen = new Map(bindings.map(b => [b.serviceId + ':' + b.toolName, b]));
  for (const s of services) {
    for (const tool of s.tools) {
      const key = s.id + ':' + tool.name;
      const linked = chosen.get(key);
      const status = !s.enabled ? '服务已暂停' : !s.verified ? '待核验' : !tool.enabled ? '工具未启用' : '';
      if (status && !linked) continue;
      chosen.delete(key);
      const label = services.some(o => o.name === s.name && o.id !== s.id) ? s.name + ' · ' + s.url : s.name;
      const props = tool.inputSchema.properties;
      const mapping = Object.keys(linked?.mapping ?? {});
      const available = props && typeof props === 'object' ? Object.keys(props).filter(k => k && k.length <= 100) : [];
      rows.push({
        binding: linked ?? { serviceId: s.id, toolName: tool.name }, label, status, checked: !!linked,
        params: [...new Set([...mapping, ...available])].slice(0, 64),
      });
    }
  }
  for (const binding of chosen.values()) {
    const service = services.find(s => s.id === binding.serviceId);
    rows.push({
      binding, checked: true, params: Object.keys(binding.mapping ?? {}),
      label: service?.name ?? '原服务已移除', status: '待修复，取消勾选可解除',
    });
  }
  return rows;
}

function bindPicker(panel: HTMLElement, rows: Candidate[]) {
  panel.innerHTML = rows.map((item, i) => `<div class="ext-tool">
    <label class="ext-check">
      <input type="checkbox" data-binding="${i}" ${item.checked ? 'checked' : ''}>
      <span>${esc(item.binding.toolName)}
      <small class="sub">${esc(item.label)}${item.status ? ' · ' + item.status : ''}</small></span>
    </label>
    ${item.params.length ? '<details data-ext-map><summary>参数说明（可选）</summary></details>' : ''}
  </div>`).join('') || '<p class="sub">当前可使用拾光本机能力。需要外部工具时，可先在「MCP 服务」里选择工具。</p>';
  filterTools(panel, '搜索服务或工具名称');
  const inputs = [...panel.querySelectorAll<HTMLInputElement>('[data-binding]')];
  // 按需展开映射，未展开时保留原有内容。
  inputs.forEach((input, i) => {
    const details = input.closest('.ext-tool')!.querySelector('details');
    if (!details) return;
    const row = rows[i];
    const update = () => { details.hidden = !input.checked; };
    update();
    input.onchange = update;
    details.ontoggle = () => {
      if (!details.open || details.querySelector('input')) return;
      details.insertAdjacentHTML('beforeend', `<p class="sub">告诉模型从哪里取值。请勿填写密钥。</p>${row.params.map(k =>
        `<label class="ext-label">${esc(k)}<textarea rows="1" data-param maxlength="500" placeholder="如，从心愿名称提取">${esc(row.binding.mapping?.[k])}</textarea></label>`).join('')}`);
    };
  });
  return () => inputs.flatMap((input, i) => {
    if (!input.checked) return [];
    const { binding, params } = rows[i];
    const fields = [...input.closest('.ext-tool')!.querySelectorAll<HTMLTextAreaElement>('[data-param]')];
    if (!fields.length) return [binding];
    const mapping = Object.fromEntries(fields.map((field, j) => [params[j], field.value.trim()]).filter(([, v]) => v));
    const { serviceId, toolName } = binding;
    return [{ serviceId, toolName, ...(Object.keys(mapping).length ? { mapping } : {}) }];
  });
}

function historyHtml(skill: PersonalSkill) {
  if (!skill.history.length) return '';
  return `<details data-ext-history>
    <summary>历史版本 · ${skill.history.length}</summary>
    ${skill.history.map(rev => `<div class="ext-revision">
      <strong>v${rev.version} · ${esc(rev.name)}</strong>
      <p class="sub">${esc(rev.description)}</p>
      <p class="ext-excerpt">${esc(rev.instructions)}</p>
      <div class="ext-between"><span class="sub">${rev.enabled ? '已启用' : '已暂停'} · ${rev.bindings.length} 项关联</span>
      <button class="chip" data-ext-rollback="${rev.version}">恢复此版</button></div>
    </div>`).join('')}
  </details>`;
}

export function editSkill(
  services: McpService[],
  draft?: PersonalSkill | SkillDraft,
  onSaved?: (id?: string) => void,
  origin: 'local' | 'import' | 'chat' = 'local',
  approved?: ReviewedText,
) {
  const imported = origin === 'import';
  const previous = draft && 'id' in draft ? draft : undefined;
  editExtension({
    title: previous ? '编辑技能 · v' + previous.version : imported ? '导入技能' : '新建技能',
    name: draft?.name ?? '', placeholder: '如，周末借书', onSaved,
    content: `<label class="ext-label">什么时候用
        <textarea id="ext-description" rows="2" maxlength="500" placeholder="如，想从心愿清单里挑一本书">${esc(draft?.description)}</textarea>
      </label>
      <label class="ext-label">怎样做
        <textarea id="ext-instructions" rows="4" maxlength="16000" placeholder="先看我的待读清单，按兴趣推荐两本并说明原因。">${esc(draft?.instructions)}</textarea>
      </label>
      <details><summary>参考资料${draft?.references ? ' · 已添加' : '（可选）'}</summary>
        <textarea aria-label="参考资料" id="ext-references" rows="4" maxlength="64000" placeholder="粘贴文字资料，随加密备份迁移">${esc(draft?.references)}</textarea>
      </details>
      <label class="ext-check"><input type="checkbox" id="ext-enabled" ${draft?.enabled !== false ? 'checked' : ''}>允许聊天选用</label>
      ${imported ? '<p class="sub ext-note">已导入文字，未运行附带脚本。请先检查内容，再选择是否启用。</p>' : ''}
      <h4>关联工具</h4>
      <div data-ext-bindings></div>
      ${previous ? historyHtml(previous) + '<button class="ext-delete" data-ext-delete>删除技能</button>' : ''}`,
  }, editor => {
    const { el, signal, field, save, commit } = editor;
    const readBindings = bindPicker(el.querySelector('[data-ext-bindings]')!, choices(services, draft?.bindings ?? []));
    function snapshot(): SkillDraft {
      const references = field('references').value;
      return {
        name: field('name').value,
        description: field('description').value, instructions: field('instructions').value,
        enabled: field('enabled').checked, bindings: readBindings(), ...(references ? { references } : {}),
      };
    }
    if (origin === 'chat') mountRefinement(editor, snapshot,
      (data, request) => editSkill(services, data, onSaved, origin, request), approved);
    save.onclick = () => commit(async () => {
      const saved = await saveSkill({ id: previous?.id, version: previous?.version, ...snapshot() });
      return { id: saved.id, message: saved.enabled ? '已保存技能' : '技能已保存，暂未启用' };
    });
    if (!previous) return;
    el.querySelector<HTMLButtonElement>('[data-ext-delete]')!.onclick = () => commit(async () => {
      if (!await confirmDialog({ title: '删除此技能？', message: '将同时删除历史版本，已配置的服务不受影响。', okText: '删除', danger: true }) || signal.aborted) return;
      await deleteSkill(previous.id, previous);
      return { message: '已删除技能' };
    });
    for (const btn of el.querySelectorAll<HTMLButtonElement>('[data-ext-rollback]')) {
      btn.onclick = () => commit(async () => {
        const version = Number(btn.dataset.extRollback);
        if (!await confirmDialog({
          title: '恢复到 v' + version + '？', message: '同时恢复文字、启用状态与工具关联。未保存的修改将丢弃。', okText: '恢复',
        }) || signal.aborted) return;
        await rollbackSkill(previous.id, version, previous);
        return { id: previous.id, message: '已恢复为所选内容' };
      });
    }
  });
}
