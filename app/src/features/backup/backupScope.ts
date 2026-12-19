import { extensionSummary, type ExtensionAssets } from '../../core/extensionAssets';
import type { LocalCounts } from '../../core/repo/backupRepo';
import { esc } from '../../core/esc';

/** 本地、云盘与邮箱加密备份统一口令下限 */
export const MIN_BACKUP_PASSWORD_LENGTH = 8;

/** 校验新建加密备份的口令；不限制旧包解密口令长度以保持向后兼容 */
export function validateBackupPassword(p1: string, p2: string): string | undefined {
  if (p1.length < MIN_BACKUP_PASSWORD_LENGTH) return `口令至少 ${MIN_BACKUP_PASSWORD_LENGTH} 位`;
  if (p1 !== p2) return '两次输入的口令不一致';
  return undefined;
}

/** 每次打开本地或云盘备份都默认加密。本次手动关闭不影响下次备份。 */
export function showBackupScope(el: HTMLElement, summary: string, passwordId: string): void {
  const button = el.querySelector<HTMLButtonElement>('[data-act="enc"]')!;
  const password = el.querySelector<HTMLElement>('#' + passwordId)!;
  const notice = el.querySelector<HTMLElement>('[data-backup-scope]')!;
  const update = (encrypted: boolean) => {
    password.hidden = !encrypted;
    button.classList.toggle('on',encrypted);
    button.setAttribute('aria-checked',String(encrypted));
    notice.textContent = encrypted
      ? '包含记忆' + (summary ? '、' + summary : '和能力扩展') + '，不含密钥。'
      : '明文包不含记忆、技能和 MCP 配置。账单、聊天和生活记录仍可直接读取。';
  };
  update(true);
  button.onclick = () => update(password.hidden);
}

export function beforeExtensionRestore(current: ExtensionAssets, incoming?: ExtensionAssets): string {
  const present = current.skills.length + current.services.length;
  if (!incoming) return present ? '保留本机技能与 MCP 配置。' : '';
  if (!incoming.skills.length && !incoming.services.length) {
    return present ? '将清空本机的 ' + extensionSummary(current) + '。' : '';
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

const labels: Record<keyof LocalCounts, string> = {
  liveEntries: '有效账单', deletedEntries: '回收站账单', accounts: '账户',
  liveLifeNotes: '生活记录', wishes: '心愿', plans: '待办', habitChecks: '打卡', memories: '记忆',
  habits: '习惯', drafts: '草稿', editions: '周刊', attachments: '附件', deletedLifeNotes: '已删生活记录',
};

/** 只展示有数据的项目。条数相同也会替换，不按新增或减少推断实际内容。 */
export function restorePreview(local: LocalCounts, incoming: LocalCounts, extensionNotice: string): HTMLElement {
  const preview = document.createElement('div');
  preview.className = 'bk-preview';
  // 小屏上先展示会清空的项目，不用滚到表格末尾才发现。
  const keys = Object.keys(labels) as (keyof LocalCounts)[];
  const rows = [...keys.filter(key => local[key] && !incoming[key]), ...keys.filter(key => incoming[key])];
  const notice = extensionNotice ? `<p class="sub">${esc(extensionNotice)}</p>` : '';
  preview.innerHTML = notice + (rows.length ? `<table data-restore-counts aria-label="恢复前后数量">
    <thead><tr><th scope="col">项目</th><th scope="col">本机</th><th scope="col">恢复后</th></tr></thead>
    <tbody>${rows.map(key => `<tr><th scope="row">${labels[key]}</th>
      <td>${local[key].toLocaleString('zh-CN')}</td>
      <td>${incoming[key] ? incoming[key].toLocaleString('zh-CN') : '<strong>清空</strong>'}</td></tr>`).join('')}</tbody>
    </table>` : '');
  return preview;
}
