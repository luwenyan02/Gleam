/**
 * 拾光 · 云端备份区（features/backup/cloudBackup）[R06+R09]
 * 挂载进备份页：通道选择（无 / WebDAV / S3 / Android QQ 邮箱）、配置表单与测试连接、
 * 「上传到云端」（复用与本地备份完全相同的 .skbak 生成逻辑，含可选口令加密）、
 * 云端文件列表（下载恢复 / 删除）。
 * 红线：仅整包 .skbak 上传 / 下载 + 显式恢复，无任何增量同步；凭证仅存 SecretStore，
 * 不出现在日志与错误消息中。
 */
import { Capacitor } from '@capacitor/core';
import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { exportAll, sanitizeDumpForBackup } from '../../core/repo/backupRepo';
import { getSetting, setSetting } from '../../core/repo/settingsRepo';
import { secretStore } from '../../core/secretStore';
import { openSheet, closeSheet } from '../shell/sheet';
import { confirmDialog } from '../shell/dialog';
import { showToast } from '../shell/toast';
import { backupFileName, buildSkbak } from './skbak';
import { buildCurrentProvider, CloudError, type BackupProvider, type CloudFile } from './provider';
import { readS3Secrets, readWebdavPassword, saveS3Secrets, saveWebdavPassword } from './cloudSecrets';
import { MIN_BACKUP_PASSWORD_LENGTH, showBackupScope, validateBackupPassword } from './backupScope';
import { mountEmailBackup } from './emailBackup';
import { recordBackupFile } from './backupHistory';

/** 上传前警告阈值：50MB（原生桥 base64 转发的内存风险） */
const UPLOAD_WARN_BYTES = 50 * 1048576;
/** 云端列表最多展示条数 */
const LIST_LIMIT = 10;

/** 宿主注入的回调 */
export interface CloudBackupHooks {
  summary: string;
  /** 上传 / 删除成功后通知备份页刷新状态卡与备份历史 */
  onChanged(): void;
  /** 复用备份页现有恢复五步流程（校验 → 确认 → 快照 → 替换 → 报告） */
  restoreFile(file: File): Promise<void>;
}

/* ── 模块状态 ── */
let mountToken = 0;
let sheetAbort: AbortController | undefined;

function sheetSignal(): AbortSignal {
  sheetAbort?.abort();
  sheetAbort = new AbortController();
  return sheetAbort.signal;
}

function fmtTime(ts: number): string {
  if (!ts) return '时间未知';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtSize(bytes: number): string {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** CloudError 归一文案（其余异常统一兜底，不透传底层 message 以防泄露配置） */
function errText(err: unknown): string {
  if (err instanceof CloudError) return err.message;
  return '云端操作失败，请稍后重试';
}

function isJianguoyunWebdav(server: string): boolean {
  try { return new URL(server).hostname.toLowerCase() === 'dav.jianguoyun.com'; }
  catch { return false; }
}

/* ── 渲染 ── */

/** 表单字段描述：label + 设置对象内的字段名 */
const WEBDAV_FIELDS = [
  { key: 'server', label: '服务器地址', type: 'url', ph: '如 https://dav.jianguoyun.com/dav', secret: false },
  { key: 'username', label: '用户名', type: 'text', ph: '账号 / 邮箱', secret: false },
  { key: 'password', label: '密码', type: 'password', ph: '应用密码（坚果云需生成）', secret: true },
  { key: 'path', label: '备份目录', type: 'text', ph: '如 拾光备份', secret: false },
] as const;

const S3_FIELDS = [
  { key: 'endpoint', label: '服务地址', type: 'url', ph: '留空为 AWS；R2/MinIO/OSS 填自定义地址', secret: false },
  { key: 'region', label: 'Region', type: 'text', ph: '如 us-east-1 / auto', secret: false },
  { key: 'bucket', label: 'Bucket', type: 'text', ph: '存储桶名', secret: false },
  { key: 'accessKey', label: 'Access Key', type: 'password', ph: 'Access Key ID', secret: true },
  { key: 'secretKey', label: 'Secret Key', type: 'password', ph: 'Secret Access Key', secret: true },
  { key: 'prefix', label: '目录前缀', type: 'text', ph: '如 gleam-backup/', secret: false },
] as const;

export function cloudFieldRowsHtml(
  kind: 'webdav' | 's3',
  values: Record<string, string>,
  savedSecrets: Record<string, boolean> = {},
): string {
  const fields = kind === 'webdav' ? WEBDAV_FIELDS : S3_FIELDS;
  return fields.map((f) => {
    const val = f.secret ? '' : (values[f.key] ?? '');
    const ph = f.secret && savedSecrets[f.key] ? '已保存（留空沿用或重新输入）' : f.ph;
    return `
    <label class="cb-field">
      <span>${f.label}</span>
      <input class="note" type="${f.type}" data-cb-field="${f.key}" value="${esc(val)}"
        placeholder="${esc(ph)}" autocomplete="${f.secret ? 'new-password' : 'off'}"
        autocapitalize="off" spellcheck="false">
    </label>`;
  }).join('');
}

/**
 * 挂载云端备份区（backup.ts refresh 时调用；host 每次都是新节点，事件不重复绑定）。
 */
export function mountCloudBackup(host: HTMLElement, hooks: CloudBackupHooks): void {
  const token = ++mountToken;
  void (async () => {
    const [provKind, webdavCfg, s3Cfg] = await Promise.all([
      getSetting('cloud.provider'), getSetting('cloud.webdav'), getSetting('cloud.s3'),
    ]);
    const [webdavPassword, s3Secrets] = await Promise.all([
      readWebdavPassword(webdavCfg),
      readS3Secrets(s3Cfg),
    ]);
    if (token !== mountToken || !host.isConnected) return;

    const emailEnabled = Capacitor.getPlatform() === 'android';
    const kind = provKind === 'email' && !emailEnabled ? 'none' : provKind;
    const chip = (val: 'none' | 'webdav' | 's3' | 'email', label: string) =>
      `<button class="chip${kind === val ? ' active' : ''}" data-cb-prov="${val}">${label}</button>`;
    const webHint = !Capacitor.isNativePlatform() && kind === 'webdav'
      ? `<p class="tiny cb-hint">${isJianguoyunWebdav(webdavCfg.server)
        ? '坚果云不支持网页直连，请用安卓版。'
        : '需允许跨域访问（CORS）。'}</p>`
      : '';
    const form = provKind === 'webdav'
      ? cloudFieldRowsHtml('webdav', webdavCfg as unknown as Record<string, string>, { password: !!webdavPassword })
      : provKind === 's3'
        ? cloudFieldRowsHtml('s3', s3Cfg as unknown as Record<string, string>, { accessKey: !!s3Secrets.accessKey, secretKey: !!s3Secrets.secretKey })
        : '';

    host.innerHTML = `
      <h3 class="card-title" style="padding:10px 2px 0">云端备份</h3>
      ${webHint}
      <div class="chip-group cb-provs" role="tablist" aria-label="云备份通道">
        ${chip('none', '不启用')}${chip('webdav', 'WebDAV')}${chip('s3', 'S3 兼容')}${emailEnabled ? chip('email', 'QQ 邮箱') : ''}
      </div>
      ${kind === 'email' ? '<div id="email-backup"></div>' : kind === 'none' ? `
        <p class="cb-hint">选择服务后即可上传。</p>
        <details class="backup-details"><summary>服务与凭证说明</summary><p>WebDAV 支持群晖、Nextcloud 等。</p><p>坚果云请用安卓版。</p><p>S3 兼容 R2、MinIO 和 OSS。</p><p>${secretStore.kind === 'android-keystore' ? '凭证由 Android 系统加密保存。' : '凭证仅保存在当前标签页。'}</p></details>
      ` : `
        <div class="cb-form">${form}</div>
        <div class="btn-row cb-actions">
          <button class="btn ghost" data-cb-act="test">测试连接</button>
          <button class="btn primary" data-cb-act="upload">上传到云端</button>
        </div>
        <p class="cb-hint">点「测试连接」保存配置。</p>
        <details class="backup-details"><summary>上传与凭证说明</summary><p>记忆和能力扩展仅随加密备份迁移。</p><p>${secretStore.kind === 'android-keystore' ? '凭证由 Android 系统加密保存。' : '凭证仅保存在当前标签页。'}</p></details>
        <div class="cb-list" id="cb-list"><p class="sub cb-list-state">正在加载云端列表…</p></div>
      `}`;

    bindEvents(host, hooks);
    if (kind === 'email') mountEmailBackup(host.querySelector<HTMLElement>('#email-backup')!, hooks.onChanged, hooks.summary);
    else if (kind !== 'none') void loadList(host, token);
  })();
}

/** 读取表单当前值并持久化到 settings（测试 / 上传前调用），返回按表单构建的通道 */
async function saveFormAndBuild(host: HTMLElement): Promise<BackupProvider | undefined> {
  const kind = await getSetting('cloud.provider');
  const read = (key: string) =>
    host.querySelector<HTMLInputElement>(`[data-cb-field="${key}"]`)?.value.trim() ?? '';
  if (kind === 'webdav') {
    const server = read('server');
    const username = read('username');
    const path = read('path');
    const password = read('password') || (await readWebdavPassword({ server, username })) || '';
    const cfg = { server, username, password, path };
    if (!cfg.server || !cfg.username || !cfg.password) { showToast('请先填写服务器地址、用户名与应用密码'); return undefined; }
    await Promise.all([
      setSetting('cloud.webdav', { ...cfg, password: '' }),
      saveWebdavPassword(cfg, cfg.password),
    ]);
    const { createWebdavProvider } = await import('./providers/webdav');
    return createWebdavProvider(cfg);
  }
  if (kind === 's3') {
    const endpoint = read('endpoint');
    const region = read('region');
    const bucket = read('bucket');
    const prefix = read('prefix');
    const saved = await readS3Secrets({ endpoint, region, bucket });
    const accessKey = read('accessKey') || saved.accessKey || '';
    const secretKey = read('secretKey') || saved.secretKey || '';
    const cfg = { endpoint, region, bucket, accessKey, secretKey, prefix };
    if (!cfg.bucket || !cfg.accessKey || !cfg.secretKey) { showToast('请先填写 Bucket 与密钥'); return undefined; }
    await Promise.all([
      setSetting('cloud.s3', { ...cfg, accessKey: '', secretKey: '' }),
      saveS3Secrets(cfg, cfg.accessKey, cfg.secretKey),
    ]);
    const { createS3Provider } = await import('./providers/s3');
    return createS3Provider(cfg);
  }
  return undefined;
}

/* ── 云端列表 ── */

async function loadList(host: HTMLElement, token: number): Promise<void> {
  const box = host.querySelector<HTMLElement>('#cb-list');
  if (!box) return;
  try {
    const provider = await buildCurrentProvider();
    if (!provider) {
      if (token === mountToken && box.isConnected) {
        box.innerHTML = '<p class="sub cb-list-state">连接后可查看云端备份。</p>';
      }
      return;
    }
    const files = await provider.list();
    if (token !== mountToken || !box.isConnected) return;
    renderList(box, files);
  } catch (err) {
    if (token !== mountToken || !box.isConnected) return;
    box.innerHTML = `<p class="sub cb-list-state cb-err">${esc(errText(err))}</p>`;
  }
}

function renderList(box: HTMLElement, files: CloudFile[]): void {
  if (!files.length) {
    box.innerHTML = '<p class="sub cb-list-state">暂无云端备份。</p>';
    return;
  }
  const shown = files.slice(0, LIST_LIMIT);
  box.innerHTML = `
    <p class="tiny" style="padding:4px 2px">云端备份（最近 ${shown.length} 条${files.length > LIST_LIMIT ? ` / 共 ${files.length} 条` : ''}）</p>
    ${shown.map((f) => `
      <div class="row cb-file" data-cb-name="${esc(f.name)}">
        <span class="e-ic neutral">${iconHtml('ic-cloud', 18)}</span>
        <div class="e-main">
          <p class="e-title">${esc(f.name)}</p>
          <p class="e-meta">${fmtSize(f.size)} · ${fmtTime(f.lastModified)}</p>
        </div>
        <button class="restore-link" data-cb-dl>下载恢复</button>
        <button class="restore-link cb-del" data-cb-del aria-label="删除该云端备份">删除</button>
      </div>`).join('')}`;
}

/* ── 事件 ── */

function bindEvents(host: HTMLElement, hooks: CloudBackupHooks): void {
  host.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const prov = t.closest<HTMLElement>('[data-cb-prov]')?.dataset.cbProv as 'none' | 'webdav' | 's3' | 'email' | undefined;
    const act = t.closest<HTMLElement>('[data-cb-act]')?.dataset.cbAct;
    const fileRow = t.closest<HTMLElement>('[data-cb-name]');
    const name = fileRow?.dataset.cbName;
    if (prov) {
      // 切换通道：settings-changed 触发备份页整体刷新并重挂载对应表单
      void setSetting('cloud.provider', prov);
    } else if (act === 'test') {
      void runTest(host);
    } else if (act === 'upload') {
      void (async () => {
        const provider = await saveFormAndBuild(host);
        if (provider) openUploadSheet(provider, hooks);
      })();
    } else if (name && t.closest('[data-cb-dl]')) {
      void downloadRestore(name, hooks);
    } else if (name && t.closest('[data-cb-del]')) {
      void deleteCloudFile(name, host, hooks);
    }
  });
}

/** 测试连接：先按表单保存配置，再走通道 test()，按类别提示结果 */
async function runTest(host: HTMLElement): Promise<void> {
  const btn = host.querySelector<HTMLButtonElement>('[data-cb-act="test"]');
  if (btn?.disabled) return;
  if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
  try {
    const provider = await saveFormAndBuild(host);
    if (!provider) return;
    const result = await provider.test();
    if (result?.directoryReady === false) {
      showToast('连接成功，备份目录将在首次上传时创建');
      const box = host.querySelector<HTMLElement>('#cb-list');
      if (box) box.innerHTML = '<p class="sub cb-list-state">连接成功，首次上传时自动创建目录</p>';
    } else {
      showToast('连接成功，配置已保存');
      void loadList(host, mountToken);
    }
  } catch (err) {
    showToast(errText(err), 3200);
  } finally {
    if (btn?.isConnected) { btn.disabled = false; btn.textContent = '测试连接'; }
  }
}

/** 上传抽屉：与本地备份同一 .skbak 生成逻辑（可选口令），完成后写备份历史 */
function openUploadSheet(provider: BackupProvider, hooks: CloudBackupHooks): void {
  openSheet({
    ariaLabel: '上传备份到云端',
    onClose: () => sheetAbort?.abort(),
    render(el) {
      el.innerHTML = `
        <div class="sheet-head">
          <p class="sheet-title">上传备份到云端</p>
          <button class="icon-btn" data-act="close" aria-label="关闭">${iconHtml('ic-close')}</button>
        </div>
        <div class="sheet-scroll bk-form">
          <div class="field"><span>口令加密</span><button class="switch on" role="switch" aria-checked="true" data-act="enc" aria-label="口令加密"></button></div>
          <div id="cb-pwd">
            <input class="note" type="password" id="cb-p1" placeholder="设置口令（至少 ${MIN_BACKUP_PASSWORD_LENGTH} 位）" autocomplete="new-password">
            <input class="note" type="password" id="cb-p2" placeholder="再次输入口令" autocomplete="new-password">
            <p class="tiny" style="margin-bottom:8px">请记住口令，忘记后无法恢复。</p>
          </div>
          <p class="sub" role="status" data-backup-scope></p>
          <p class="tiny">备份包会覆盖云端同名文件。</p>
          <button class="btn primary" data-act="up">生成并上传</button>
        </div>`;
      showBackupScope(el, hooks.summary, 'cb-pwd');
      el.addEventListener('click', (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
        if (!act) return;
        if (act === 'close') closeSheet();
        else if (act === 'up') {
          void (async () => {
            let password: string | undefined;
            if (el.querySelector('[data-act="enc"]')!.classList.contains('on')) {
              const p1 = el.querySelector<HTMLInputElement>('#cb-p1')!.value;
              const p2 = el.querySelector<HTMLInputElement>('#cb-p2')!.value;
              const err = validateBackupPassword(p1, p2);
              if (err) { showToast(err); return; }
              password = p1;
            }
            const btn = el.querySelector<HTMLButtonElement>('[data-act="up"]')!;
            btn.disabled = true;
            btn.textContent = '正在生成…';
            try {
              const dump = sanitizeDumpForBackup(await exportAll());
              const blob = await buildSkbak(dump, password);
              if (blob.size > UPLOAD_WARN_BYTES) {
                if (provider.kind === 'webdav' && Capacitor.getPlatform() === 'android') {
                  btn.disabled = false;
                  btn.textContent = '生成并上传';
                  showToast('Android WebDAV 单个备份包最大支持 50 MB，请改用本地备份或减少照片附件', 3600);
                  return;
                }
                const go = await confirmDialog({
                  title: '备份包较大',
                  message: `备份包 ${fmtSize(blob.size)}（超过 50MB），上传可能耗时较长且占用较多内存，建议清理照片附件后再备份。仍要继续上传吗？`,
                  okText: '继续上传',
                });
                if (!go) { btn.disabled = false; btn.textContent = '生成并上传'; return; }
              }
              btn.textContent = '正在上传…';
              const name = backupFileName();
              await provider.upload(name, blob);
              const cached = await recordBackupFile({
                fileName: name, size: blob.size, provider: provider.kind,
                entryCount: (dump.entries ?? []).length, encrypted: !!password,
              }, blob);
              await setSetting('backup.lastBackupAt', Date.now());
              closeSheet();
              showToast(`已上传到云端：${name}${cached ? '' : '；本机副本未保留，恢复时请选择文件'}`, 3600);
              hooks.onChanged();
            } catch (err) {
              showToast(errText(err), 3200);
              btn.disabled = false;
              btn.textContent = '生成并上传';
            }
          })();
        }
      }, { signal: sheetSignal() });
    },
  });
}

/** 下载云端备份并交给现有恢复五步流程（流程内含二次确认与前置快照） */
async function downloadRestore(name: string, hooks: CloudBackupHooks): Promise<void> {
  try {
    const provider = await buildCurrentProvider();
    if (!provider) { showToast('云备份配置不完整，请先测试连接'); return; }
    showToast('正在下载云端备份…');
    const blob = await provider.download(name);
    await hooks.restoreFile(new File([blob], name, { type: 'application/octet-stream' }));
  } catch (err) {
    showToast(errText(err), 3200);
  }
}

/** 删除云端文件（二次确认；只删云端，不动本地备份历史） */
async function deleteCloudFile(name: string, host: HTMLElement, hooks: CloudBackupHooks): Promise<void> {
  const ok = await confirmDialog({
    title: '删除云端备份？',
    message: `将从云端删除「${name}」，此操作不可恢复（本机数据与本地备份不受影响）。`,
    okText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    const provider = await buildCurrentProvider();
    if (!provider) { showToast('云备份配置不完整，请先测试连接'); return; }
    await provider.delete(name);
    showToast('已删除云端备份');
    void loadList(host, mountToken);
    hooks.onChanged();
  } catch (err) {
    showToast(errText(err), 3200);
  }
}
