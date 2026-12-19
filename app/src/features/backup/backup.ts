/**
 * 拾光 · 备份与恢复子页（features/backup，PRD 4.15 Web 适配版，覆盖 sp-backup）
 * 信息架构：立即备份 → 云端配置 → 恢复与历史 → Excel 导入导出。
 * 云端备份见 cloudBackup.ts；导入向导见 features/import。
 * 生成 .skbak 走 skbak.ts（可选口令加密）；恢复五步：
 * 选文件 → 校验 → 自动快照 → 事务化整库替换 → 完成报告。
 */
import './backup.css';
import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { on } from '../../core/store';
import {
  countLocalStats, countBackupStats, createSnapshot, exportAll,
  listSnapshots, restoreAll, sanitizeDumpForBackup, undoSnapshot,
} from '../../core/repo/backupRepo';
import { getSetting, setSetting } from '../../core/repo/settingsRepo';
import { registerSubpage } from '../shell/router';
import { openSheet, closeSheet } from '../shell/sheet';
import { confirmDialog } from '../shell/dialog';
import { showToast } from '../shell/toast';
import { backupFileName, buildSkbak, parseSkbak, sniffEncrypted, type SkbakManifest } from './skbak';
import { saveBlobFile } from './download';
import { exportMonthExcel } from './excel';
import { mountCloudBackup } from './cloudBackup';
import { getLastLocalBackupAt, listBackupHistory, readBackupFile, recordBackupFile } from './backupHistory';
import type { ImportSource } from '../import/wacai';
import { openMonthWheel } from '../../shared/dateTimeWheel';
import type { Entry } from '../../core/types';
import { restoredEntryRange, restoreFailureMessage } from './restoreStatus';
import { getExtensions } from '../../core/repo/extensionRepo';
import { extensionSummary, type ExtensionAssets } from '../../core/extensionAssets';
import { afterExtensionRestore, beforeExtensionRestore, MIN_BACKUP_PASSWORD_LENGTH, restorePreview, showBackupScope, validateBackupPassword } from './backupScope';
import { openRestoreProgress } from './restoreProgress';

/* ── 模块状态 ── */
let body: HTMLElement | undefined;
let refreshToken = 0;
/** 覆盖确认、读取和写入；子页销毁或重建都不能释放正在运行的操作。 */
let restoreRunning = false;
/** #sheet 复用容器：重开抽屉前废止上次绑定 */
let sheetAbort: AbortController | undefined;
/** Excel 导出月份状态（年+月），切换时由 openMonthWheel 更新 */
let exMonth = { year: new Date().getFullYear(), month: new Date().getMonth() + 1 };
const fmtMonth = (ym: { year: number; month: number }) =>
  `${ym.year}年${String(ym.month).padStart(2, '0')}月`;

function sheetSignal(): AbortSignal {
  sheetAbort?.abort();
  sheetAbort = new AbortController();
  return sheetAbort.signal;
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtSize(bytes: number): string {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function updateRestoreControls(): void {
  for (const button of body?.querySelectorAll<HTMLButtonElement>('[data-act="restore"], [data-history-file], [data-undo]') ?? []) {
    button.disabled = restoreRunning;
  }
}

function beginRestore(): boolean {
  if (restoreRunning) { showToast('正在恢复，请稍候'); return false; }
  restoreRunning = true;
  updateRestoreControls();
  return true;
}

function finishRestore(): void {
  restoreRunning = false;
  updateRestoreControls();
}

/* ── 页面渲染 ── */

async function refresh(): Promise<void> {
  const el = body;
  if (!el?.isConnected) return;
  const token = ++refreshToken;
  // [R09] 计数改走 countLocalStats（db 直接 count），避免每次刷新都全量导出附件 Blob
  const [counts, lastAt, records, snapshots, extensions] = await Promise.all([
    countLocalStats(), getLastLocalBackupAt(),
    listBackupHistory(), listSnapshots(), getExtensions(),
  ]);
  if (token !== refreshToken || !el.isConnected) return;

  const summary = extensions.skills.length || extensions.services.length ? extensionSummary(extensions) : '';
  const curMonth = (() => {
    const d = new Date();
    return { year: d.getFullYear(), month: d.getMonth() + 1 };
  })();
  exMonth = curMonth;

  el.innerHTML = `
    <h3 class="bk-group-title">立即备份</h3>
    <section class="card backup-status" aria-label="立即备份">
      <div class="bs-summary"><span class="bs-ic">${iconHtml('ic-cloud', 24)}</span><div>
      <p class="big num">${counts.liveEntries.toLocaleString('zh-CN')} <small>笔有效账单</small></p>
      <p class="sub">上次备份 <b>${lastAt ? fmtTime(lastAt) : '尚未备份'}</b></p></div></div>
      <div class="bs-stats" aria-label="本地数据概览">
        <span>回收站账单 <b class="num">${counts.deletedEntries.toLocaleString('zh-CN')}</b></span>
        <span>账户 <b class="num">${counts.accounts.toLocaleString('zh-CN')}</b></span>
        <span>生活记录 <b class="num">${counts.liveLifeNotes.toLocaleString('zh-CN')}</b></span>
      </div>
      <div class="bs-life" data-life-counts>
        <span>心愿 <b class="num">${counts.wishes.toLocaleString('zh-CN')}</b></span>
        <span>待办 <b class="num">${counts.plans.toLocaleString('zh-CN')}</b></span>
        <span>打卡 <b class="num">${counts.habitChecks.toLocaleString('zh-CN')}</b></span>
        <span>记忆 <b class="num">${counts.memories.toLocaleString('zh-CN')}</b></span>
      </div>
      ${summary ? `<p class="sub" data-extension-summary>${esc(summary)}</p>` : ''}
      <button class="btn primary" data-act="backup">立即备份（下载 .skbak）</button>
      <p class="tiny" style="margin-top:8px">仅加密备份包含记忆和能力扩展。</p>
    </section>

    <h3 class="bk-group-title">云端配置</h3>
    <section class="card list" id="cloud-backup" aria-label="云端备份"></section>

    <h3 class="bk-group-title">恢复与历史</h3>
    <section class="card list" aria-label="备份历史">
      <div class="bk-history-head"><h3 class="card-title">备份与恢复</h3><button class="btn ghost" data-act="restore">选择备份文件</button></div>
      ${records.length ? records.map(r => `
        <div class="row bk-history-row">
          <span class="e-ic neutral">${iconHtml(r.encrypted ? 'ic-lock' : 'ic-file', 18)}</span>
          <div class="e-main"><p class="e-title" title="${esc(r.fileName)}">${esc(r.fileName)}</p><p class="e-meta"><span>${fmtTime(r.createdAt)}</span> · <span>${fmtSize(r.size)}</span> · <span>${r.entryCount} 条账单</span>${r.encrypted ? ' · <span>已加密</span>' : ''}</p><p class="e-meta">${r.provider === 'email' ? '邮件服务器已接收' : r.provider === 'webdav' ? '已上传 WebDAV' : r.provider === 's3' ? '已上传 S3' : '已导出到本机'} · ${r.fileId ? '本机副本可用' : '需选择备份文件'}</p></div>
          <button class="restore-link" ${r.fileId ? `data-history-file="${esc(r.fileId)}"` : 'data-act="restore" aria-label="选文件恢复"'}>${r.fileId ? '恢复' : '选文件'}</button>
        </div>`).join('') : '<p class="sub cb-list-state">可从备份文件恢复。</p>'}
      <p class="bk-history-note">恢复会覆盖本机数据。<span class="bk-phrase">7 天内可撤销。</span></p>
      <details class="backup-details"><summary>本机副本说明</summary><p>本机最多保留 10 份，总计不超过 100 MB。更早的备份请从文件恢复。</p><p>卸载或清除应用数据会丢失本机副本。</p></details>
    </section>

    ${snapshots.length ? `
    <section class="card list" aria-label="可撤销快照">
      <h3 class="card-title" style="padding:10px 2px 0">可撤销快照（保留 7 天）</h3>
      ${snapshots.map((s) => `
        <div class="row"><span class="e-ic neutral">${iconHtml('ic-repeat', 18)}</span>
          <div class="e-main"><p class="e-title">${esc(s.label)}</p><p class="e-meta">${fmtTime(s.createdAt)} · ${s.counts.entries ?? 0} 条账单</p></div>
          <button class="restore-link" data-undo="${s.id}">撤销到此</button>
        </div>`).join('')}
      <p class="bk-history-note">撤销后，所有数据将回到所选时间。</p>
    </section>` : ''}

    <h3 class="bk-group-title">Excel 导入导出</h3>
    <section class="card" aria-label="Excel 导出">
      <h3 class="card-title">按月导出</h3>
      <div class="bk-month">
        <button class="chip" id="bk-month" data-act="month-pick">${fmtMonth(exMonth)}</button>
        <button class="btn ghost" data-act="excel">导出 Excel</button>
      </div>
      <p class="tiny" style="margin-top:8px">Excel 可能丢失退款关联。<span class="bk-phrase">迁移请用加密备份。</span></p>
    </section>

    <section class="card" id="migrate-block" aria-label="账单导入">
      <div class="bk-import-head">
        <h3 class="card-title">导入账单</h3>
        <span class="tiny" id="bk-import-formats">${importFormats()}</span>
      </div>
      <div class="flt-row" role="tablist" aria-label="导入来源">
        ${importTab('wacai', '挖财 Excel')}
        ${importTab('wechat', '微信账单')}
        ${importTab('alipay', '支付宝账单')}
      </div>
      <p class="tiny" id="bk-import-desc">${IMPORT_COPY[importSource].desc}</p>
      <div class="btn-row">
        <button class="btn ghost" data-act="pick-import" id="bk-import-pick">选择文件</button>
        <button class="btn primary" disabled>开始导入</button>
      </div>
      <p class="tiny">导入前自动备份，7 天内可撤销。</p>
    </section>`;

  // 事务提交的关联事件可能重绘本页，此时入口仍需保持禁用。
  updateRestoreControls();
  // [R06] 云端备份区挂载（内部自行异步加载配置与云端列表）
  const cloudHost = el.querySelector<HTMLElement>('#cloud-backup');
  if (cloudHost) {
    mountCloudBackup(cloudHost, {
      onChanged: () => void refresh(),
      restoreFile: runRestore,
      summary,
    });
  }
}

/* ── 备份生成（可选口令） ── */

function openBackupSheet(summary: string): void {
  openSheet({
    ariaLabel: '生成备份',
    onClose: () => sheetAbort?.abort(),
    render(el) {
      el.innerHTML = `
        <div class="sheet-head">
          <p class="sheet-title">生成备份包</p>
          <button class="icon-btn" data-act="close" aria-label="关闭">${iconHtml('ic-close')}</button>
        </div>
        <div class="sheet-scroll bk-form">
          <div class="field"><span>口令加密</span><button class="switch on" role="switch" aria-checked="true" data-act="enc" aria-label="口令加密"></button></div>
          <div id="bk-pwd">
            <input class="note" type="password" id="bk-p1" placeholder="设置口令（至少 ${MIN_BACKUP_PASSWORD_LENGTH} 位）" autocomplete="new-password">
            <input class="note" type="password" id="bk-p2" placeholder="再次输入口令" autocomplete="new-password">
            <p class="tiny" style="margin-bottom:8px">请记住口令，忘记后无法恢复。</p>
          </div>
          <p class="sub" role="status" data-backup-scope></p>
          <button class="btn primary" data-act="gen">生成并下载</button>
        </div>`;
      showBackupScope(el, summary, 'bk-pwd');
      el.addEventListener('click', (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
        if (!act) return;
        if (act === 'close') closeSheet();
        else if (act === 'gen') {
          void (async () => {
            let password: string | undefined;
            if (el.querySelector('[data-act="enc"]')!.classList.contains('on')) {
              const p1 = el.querySelector<HTMLInputElement>('#bk-p1')!.value;
              const p2 = el.querySelector<HTMLInputElement>('#bk-p2')!.value;
              const err = validateBackupPassword(p1, p2);
              if (err) { showToast(err); return; }
              password = p1;
            }
            const btn = el.querySelector<HTMLButtonElement>('[data-act="gen"]')!;
            btn.disabled = true;
            btn.textContent = '正在生成…';
            try {
              const dump = sanitizeDumpForBackup(await exportAll());
              const blob = await buildSkbak(dump, password);
              const name = backupFileName();
              const savedTip = await saveBlobFile(blob, name);
              const cached = await recordBackupFile({
                fileName: name, size: blob.size, provider: 'local',
                entryCount: (dump.entries ?? []).length, encrypted: !!password,
              }, blob);
              await setSetting('backup.lastBackupAt', Date.now());
              closeSheet();
              showToast((savedTip || `备份已生成：${name}`) + (cached ? '' : '；本机副本未保留，恢复时请选择文件'), 3600);
              void refresh();
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
              btn.disabled = false;
              btn.textContent = '生成并下载';
            }
          })();
        }
      }, { signal: sheetSignal() });
    },
  });
}

/* ── 恢复五步 ── */

/** 加密包口令输入抽屉 */
function askPassword(): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    openSheet({
      ariaLabel: '输入备份口令',
      onClose: () => { sheetAbort?.abort(); if (!settled) { settled = true; resolve(undefined); } },
      render(el) {
        el.innerHTML = `
          <div class="sheet-head">
            <p class="sheet-title">该备份包已加密</p>
            <button class="icon-btn" data-act="close" aria-label="关闭">${iconHtml('ic-close')}</button>
          </div>
          <div class="sheet-scroll bk-form">
            <input class="note" type="password" id="rp-pwd" placeholder="输入备份口令" autocomplete="off">
            <p class="tiny" style="margin-bottom:8px">请输入备份时设置的口令，忘记后无法找回。</p>
            <button class="btn primary" data-act="ok">解密并继续</button>
          </div>`;
        el.addEventListener('click', (e) => {
          const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
          if (act === 'close') closeSheet();
          else if (act === 'ok') {
            const v = el.querySelector<HTMLInputElement>('#rp-pwd')!.value;
            if (!v) { showToast('请输入口令'); return; }
            settled = true;
            closeSheet();
            resolve(v);
          }
        }, { signal: sheetSignal() });
      },
    });
  });
}

/** 恢复完成报告（时点 / 条数 / 时间范围） */
async function showRestoreReport(manifest: SkbakManifest, range: string, extensions?: ExtensionAssets): Promise<void> {
  await confirmDialog({
    title: '恢复完成',
    message: `备份于 ${fmtTime(manifest.generatedAt)}。账单 ${manifest.counts.entries ?? 0} 条（${range}），账户 ${manifest.counts.accounts ?? 0} 个，生活记录 ${manifest.counts.lifeNotes ?? 0} 条。\n${afterExtensionRestore(extensions)}7 天内可在本页撤销。`,
    okText: '好的',
    cancelText: '关闭',
  });
}

/** 恢复主流程：选文件 → 校验 → 快照 → 整库替换 → 报告 */
function pickRestoreFile(): void {
  if (restoreRunning) { showToast('正在恢复，请稍候'); return; }
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.skbak,application/octet-stream,application/zip';
  input.onchange = () => {
    const file = input.files?.[0];
    if (file) void runRestore(file);
  };
  input.click();
}

async function runRestore(source: File | string): Promise<void> {
  if (!beginRestore()) return;
  let committed = false;
  let progress: ReturnType<typeof openRestoreProgress> | undefined;
  try {
    progress = openRestoreProgress('读取备份文件…');
    const file = typeof source === 'string' ? await readBackupFile(source) : source;
    if (!file) {
      showToast('本机副本已不可用，请选择备份文件');
      await refresh();
      return;
    }
    const buf = await file.arrayBuffer();
    let password: string | undefined;
    if (sniffEncrypted(buf)) {
      progress.close();
      password = await askPassword();
      if (password === undefined) return; // 用户取消
      progress = openRestoreProgress('校验备份文件…');
    }
    // 第二步：校验（校验值 + schemaVersion + 口令）
    progress.update('校验备份文件…');
    const { manifest, dump, extensions } = await parseSkbak(buf, password);
    const [current, local] = await Promise.all([getExtensions(), countLocalStats()]);
    const extensionNotice = beforeExtensionRestore(current, extensions);
    const range = restoredEntryRange((dump.entries ?? []) as Entry[]);
    progress.close();
    const ok = await confirmDialog({
      title: '确认恢复此备份？',
      message: `${new Date(manifest.generatedAt).getFullYear()}年${fmtTime(manifest.generatedAt)} 的备份将替换本机数据。7 天内可撤销。`,
      details: restorePreview(local, countBackupStats(dump), extensionNotice),
      okText: '确认恢复',
      danger: true,
    });
    if (!ok) return;
    // 第三步：自动快照
    progress = openRestoreProgress('保留恢复前的数据快照…');
    await createSnapshot('restore', `恢复「${file.name}」前`);
    // 第四步：事务化整库替换（失败由 Dexie 回滚）
    await restoreAll(dump, values => progress?.update('正在写入账本…', values), current);
    committed = true;
    progress.close();
    // 第五步：完成报告
    await showRestoreReport(manifest, range, extensions);
    await refresh();
  } catch (err) {
    progress?.close();
    const failure = restoreFailureMessage(committed);
    await confirmDialog({
      title: failure.title,
      message: `${failure.message}\n${err instanceof Error ? err.message : String(err)}`,
      okText: '知道了',
      cancelText: '关闭',
    });
  } finally {
    progress?.close();
    finishRestore();
  }
}

async function runUndoSnapshot(id: number): Promise<void> {
  if (!beginRestore()) return;
  let committed = false;
  let progress: ReturnType<typeof openRestoreProgress> | undefined;
  try {
    const ok = await confirmDialog({
      title: '撤销到该快照？',
      message: '全部数据将回滚到快照时点。之后新增的账单、记录、个人记忆和扩展配置将丢失。服务需重新核验。',
      okText: '撤销',
      danger: true,
    });
    if (!ok) return;
    progress = openRestoreProgress('读取快照…', '撤销到快照');
    const result = await undoSnapshot(id, values => progress?.update('正在恢复快照…', values));
    committed = true;
    progress.close();
    if (!result.snapshotDeleted) {
      await confirmDialog({
        title: '数据已恢复，快照清理未完成',
        message: `账本已恢复至所选快照时点。快照仍保留，请勿重复撤销。\n${result.cleanupError instanceof Error ? result.cleanupError.message : String(result.cleanupError)}`,
        okText: '知道了',
        cancelText: '关闭',
      });
    } else {
      showToast('已撤销到快照时点');
    }
    await refresh();
  } catch (err) {
    progress?.close();
    await confirmDialog({
      title: committed ? '数据已恢复' : '撤销未完成',
      message: `${committed ? '结果页面未能显示，请重新打开账本检查，请勿重复撤销。' : '原数据未被替换。请检查快照是否仍可用后重试。'}\n${err instanceof Error ? err.message : String(err)}`,
      okText: '知道了',
      cancelText: '关闭',
    });
    // 确认期间快照可能已被清理；移除失效入口，刷新失败也不掩盖上面的结果。
    await refresh().catch(() => undefined);
  } finally {
    progress?.close();
    finishRestore();
  }
}

/* ── 导入入口 ── */

/** 当前选择的导入来源；微信/支付宝走本地导出适配器 */
let importSource: ImportSource = 'wacai';

const PAYMENT_FILE = {
  desc: '默认跳过划转、退款和未完成交易',
  accept: '.csv,.xls,.xlsx',
};
const IMPORT_COPY: Record<ImportSource, { desc: string; accept: string }> = {
  wacai: { desc: '核对分类和账户后确认导入。', accept: '.xls,.xlsx' },
  wechat: PAYMENT_FILE,
  alipay: PAYMENT_FILE,
};

function importTab(source: ImportSource, label: string): string {
  const selected = source === importSource;
  return `<button class="chip${selected ? ' active' : ''}" data-src="${source}" role="tab" aria-selected="${selected}">${label}</button>`;
}

function importFormats(): string {
  return IMPORT_COPY[importSource].accept.split(',').join(' / ');
}

function pickImportFile(source: ImportSource): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = IMPORT_COPY[source].accept;
  input.onchange = () => {
    const file = input.files?.[0];
    if (file) {
      void import('../import/import').then((m) => {
        m.initImport();
        return m.openImportWizardFor(file, source);
      });
    }
  };
  input.click();
}

/* ── 装配 ── */

/** 注册备份与恢复子页（sp-backup），main.ts 调用一次 */
export function initBackup(): void {
  registerSubpage('sp-backup', {
    title: '备份与恢复',
    render(el) {
      body = el;
      el.addEventListener('click', (e) => {
        const t = e.target as HTMLElement;
        const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
        const historyFile = t.closest<HTMLElement>('[data-history-file]')?.dataset.historyFile;
        const undoId = t.closest<HTMLElement>('[data-undo]')?.dataset.undo;
        if (historyFile) {
          void runRestore(historyFile);
        } else if (undoId) {
          void runUndoSnapshot(Number(undoId));
        } else if (act === 'backup') openBackupSheet(el.querySelector('[data-extension-summary]')?.textContent ?? '');
        else if (act === 'restore') pickRestoreFile();
        else if (act === 'wifi') {
          void (async () => {
            const cur = await getSetting('backup.wifiOnly');
            await setSetting('backup.wifiOnly', !cur);
            void refresh();
          })();
        } else if (act === 'excel') {
          void (async () => {
            const month = `${exMonth.year}-${String(exMonth.month).padStart(2, '0')}`;
            if (!month) { showToast('请选择导出月份'); return; }
            try {
              const n = await exportMonthExcel(month);
              showToast(n ? `已导出 ${n} 条账单` : '该月没有账单，已导出空表');
            } catch (err) {
              showToast(err instanceof Error ? err.message : '导出失败，请重试');
            }
          })();
        } else if (act === 'month-pick') {
          const today = new Date();
          const panel = openMonthWheel({
            initial: { year: exMonth.year, month: exMonth.month },
            maxDate: { year: today.getFullYear(), month: today.getMonth() + 1 },
            onConfirm(r) {
              exMonth = r;
              const chip = el.querySelector('#bk-month');
              if (chip) chip.textContent = fmtMonth(exMonth);
            },
          });
          document.body.appendChild(panel);
        } else if (act === 'pick-import') pickImportFile(importSource);
        const src = t.closest<HTMLElement>('[data-src]')?.dataset.src as ImportSource | undefined;
        if (src && src !== importSource) {
          importSource = src;
          for (const chip of el.querySelectorAll<HTMLElement>('[data-src]')) {
            const on = chip.dataset.src === importSource;
            chip.classList.toggle('active', on);
            chip.setAttribute('aria-selected', String(on));
          }
          el.querySelector<HTMLElement>('#bk-import-formats')!.textContent = importFormats();
          el.querySelector<HTMLElement>('#bk-import-desc')!.textContent = IMPORT_COPY[importSource].desc;
        }
      });
      void refresh();
    },
    onShow() { void refresh(); },
  });

  // 数据变化时若备份页在前台则刷新统计
  on('entries-changed', () => void refresh());
  on('settings-changed', () => void refresh());
}
