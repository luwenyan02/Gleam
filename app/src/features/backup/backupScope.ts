import { extensionSummary, type ExtensionAssets } from '../../core/extensionAssets';

/** 只显示数量。首次创建扩展后，默认选择能带走全部配置的加密包。 */
export function showBackupScope(el: HTMLElement, summary: string, passwordId: string): void {
  const button = el.querySelector<HTMLButtonElement>('[data-act="enc"]')!;
  const password = el.querySelector<HTMLElement>('#' + passwordId)!;
  const notice = el.querySelector<HTMLElement>('[data-backup-scope]')!;
  const update = (encrypted: boolean) => {
    password.hidden = !encrypted;
    button.classList.toggle('on',encrypted);
    button.setAttribute('aria-checked',String(encrypted));
    notice.textContent = encrypted
      ? '包含个人记忆' + (summary ? '、' + summary : '和能力扩展') + '。不含密钥。'
      : '明文包不含个人记忆、个人技能、MCP 服务与关联。';
  };
  update(!!summary);
  button.onclick = () => update(password.hidden);
}

export function beforeExtensionRestore(current: ExtensionAssets, incoming?: ExtensionAssets): string {
  if (!incoming) return '此包不含扩展资产，保留本机技能与 MCP 配置。';
  const present = current.skills.length + current.services.length;
  if (!incoming.skills.length && !incoming.services.length) {
    return present ? '此包的扩展清单为空，将清空本机的 ' + extensionSummary(current) + '。' : '';
  }
  return '恢复' + (present ? '并替换现有扩展，共 ' : ' ') + extensionSummary(incoming) + '。';
}

export function afterExtensionRestore(incoming?: ExtensionAssets): string {
  if (!incoming) return '已保留本机技能与 MCP 配置。';
  if (!incoming.skills.length && !incoming.services.length) return '';
  const keys = incoming.services.filter(s => s.auth === 'bearer').length;
  const broken = incoming.skills.filter(skill => skill.bindings.some(b =>
    !incoming.services.find(s => s.id === b.serviceId)?.tools.some(t => t.name === b.toolName))).length;
  return '已恢复 ' + extensionSummary(incoming) + '。'
    + (incoming.services.length ? '服务待核验，未自动连接。' : '')
    + (keys ? keys + ' 项服务待补密钥。' : '') + (broken ? broken + ' 个技能待修复关联。' : '')
    + (incoming.services.length || broken ? '请到「AI 设置 → 能力扩展」核对。' : '');
}
