/**
 * 拾光 · 备份仓库（backupRepo）[M3 新增]
 * 三块能力：
 * 1. 全库导出 / 恢复：exportAll 在单只读事务内导出全部表；restoreAll 在单写事务内
 *    清空全部表后写入（保留原 id），失败由 Dexie 事务整体回滚；
 * 2. 快照：恢复 / 导入前的自动快照存放在**独立库 GleamSnapshotDB**（若存主库，
 *    整库替换时会被一并清掉），保留 7 天，可一键撤销（undoSnapshot = 用快照恢复主库）；
 * 3. 备份历史：backupRecords 表的增查。
 *
 * 注意：restoreAll / undoSnapshot 完成后广播全部数据事件，UI 各模块自行刷新。
 */
import Dexie, { type EntityTable } from 'dexie';
import { db, now } from '../db';
import { emit, type AppEvent } from '../store';
import { SETTING_DEFAULTS, type BackupRecord, type Setting } from '../types';
import { WISH_KEY } from './wishRepo';
import { PLAN_KEY } from './assistantActionRepo';
import { PERSONAL_MEMORY_KEY } from './personalMemoryRepo';
import { EXTENSION_KEY, extensionRow, portableExtensions, storedExtensions, type McpService, type ExtensionAssets } from '../extensionAssets';
import { forgetMcpKey } from '../mcpCredentials';

/** 主库全部表名（与 db.ts schema 一一对应，导出/恢复按此清单遍历） */
export const TABLE_NAMES = [
  'entries', 'entryTags', 'accounts', 'categories', 'loanContacts',
  'budgets', 'categoryBudgets', 'recurringRules', 'quickTemplates',
  'tags', 'merchants', 'lifeNotes', 'habits', 'habitChecks',
  'backupRecords', 'importBatches', 'attachments', 'settings',
  'creditStatements', 'creditPayments', 'entryAttachments',
  'lifeDrafts', 'lifeEditions',
] as const;
export type TableName = (typeof TABLE_NAMES)[number];

/** 全库导出结果：表名 → 行数组（attachments 行内含 Blob，IndexedDB 结构化克隆可直存） */
export type TableDump = Record<TableName, unknown[]>;

/** 快照保留天数（PRD/方案文档约定 7 天） */
export const SNAPSHOT_RETENTION_DAYS = 7;

/* ── 全库导出 / 恢复 ── */

/** 在单只读事务内导出全部表（保证时点一致性） */
export async function exportAll(): Promise<TableDump> {
  const tables = TABLE_NAMES.map((n) => db.table(n));
  return db.transaction('r', tables, async () => {
    const dump = {} as TableDump;
    for (const name of TABLE_NAMES) dump[name] = await db.table(name).toArray();
    return dump;
  });
}

/** 各表条数统计（manifest / 完成报告用） */
export function countDump(dump: TableDump): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of TABLE_NAMES) counts[name] = (dump[name] ?? []).length;
  return counts;
}

/**
 * 备份包脱敏：云凭证与 AI Key 不进 .skbak（未加密包会明文扩散到网盘/云端）。
 * 置空旧版设置中的 WebDAV 密码、S3 Access/Secret Key 和 AI Key，其余设置原样；
 * 恢复后凭证为空，用户重填即可。仅供备份生成路径使用，本地快照不脱敏。
 * 不修改入参 dump（settings 行浅拷贝后替换 value）。
 */
export function sanitizeDumpForBackup(dump: TableDump): TableDump {
  const settings = (dump.settings ?? [])
    .filter((row) => {
      const key = (row as { key?: string })?.key;
      return key !== 'life.agentLite' && key !== 'security.pin' && key !== 'security.webauthn';
    })
    .map((row) => {
    const r = row as { key: string; value: unknown };
    if (r.key === 'cloud.email.token' || r.key === 'cloud.email.authCode') return { ...r, value: '' };
    if (r.key === 'cloud.email') {
      const cfg = r.value as Record<string, unknown> | null;
      return { ...r, value: { username: typeof cfg?.username === 'string' ? cfg.username : '', recipient: typeof cfg?.recipient === 'string' ? cfg.recipient : '' } };
    }
    if (r.key === 'ai.apiKey' || r.key === 'voice.bailian.apiKey') return { ...r, value: '' };
    if (r.key === 'life.aiEnabled') return { ...r, value: false };
    if (r.key === 'cloud.webdav') return { ...r, value: { ...(r.value as Record<string, unknown>), password: '' } };
    if (r.key === 'cloud.s3') return { ...r, value: { ...(r.value as Record<string, unknown>), accessKey: '', secretKey: '' } };
    return row;
  });
  const backupRecords = (dump.backupRecords ?? []).map(row => {
    const { localFileId: _local, ...record } = row as Record<string, unknown>;
    return record;
  });
  return { ...dump, settings, backupRecords };
}

/**
 * 事务化整库替换：清空全部表后按 dump 写回（bulkAdd 保留原 id）。
 * 任何一步失败由 Dexie 事务整体回滚，主库保持替换前状态。
 * 完成后广播全部数据事件。
 */
export interface RestoreProgress { completed: number; total: number }

let restoreRunning = false;

/** 拒绝重叠恢复，避免事务排队后用另一份数据覆盖刚恢复的账本。 */
async function withRestoreOperation<T>(operation: () => Promise<T>): Promise<T> {
  if (restoreRunning) throw new Error('正在恢复，请稍候');
  restoreRunning = true;
  try { return await operation(); }
  finally { restoreRunning = false; }
}

export async function restoreAll(dump: Partial<TableDump>, onProgress?: (progress: RestoreProgress) => void,
  expectedExtensions?: ExtensionAssets): Promise<void> {
  await withRestoreOperation(() => applyRestore(dump, onProgress, false, expectedExtensions));
}

const EXTERNAL_RESTORE_STRIP_KEYS = new Set([
  'voice.bailian.apiKey',
  'cloud.email.token',
  'cloud.email.authCode',
  'life.agentLite',
  'security.pin',
  'security.webauthn',
]);

type ExternalRestoreResetKey = 'ai.apiKey' | 'cloud.provider' | 'cloud.webdav' | 'cloud.s3' | 'cloud.email';
const EXTERNAL_RESTORE_RESET_KEYS = new Set<string>([
  'ai.apiKey',
  'cloud.provider',
  'cloud.webdav',
  'cloud.s3',
  'cloud.email',
]);

function safeDefaultValue(key: ExternalRestoreResetKey): unknown {
  const val = SETTING_DEFAULTS[key];
  return val && typeof val === 'object' ? { ...val } : val;
}

async function applyRestore(dump: Partial<TableDump>, onProgress?: (progress: RestoreProgress) => void,
  snapshotIncludesExtensions = false, expectedExtensions?: ExtensionAssets): Promise<void> {
  const incoming = extensionRow(dump.settings ?? []);
  const replaceExtensions = !!incoming || snapshotIncludesExtensions;
  const retired: McpService[] = [];
  const rawSettings = incoming ? dump.settings!.map(row =>
    (row as {key:string}).key === EXTENSION_KEY
      ? { ...incoming, value: portableExtensions(incoming.value) }
      : row,
  ) : dump.settings;
  const settings = snapshotIncludesExtensions || !rawSettings
    ? rawSettings
    : rawSettings.flatMap(row => {
      const rec = row as { key?: string; value?: unknown; updatedAt?: number };
      const key = rec?.key;
      if (typeof key !== 'string' || EXTERNAL_RESTORE_STRIP_KEYS.has(key)) return [];
      if (EXTERNAL_RESTORE_RESET_KEYS.has(key)) {
        return [{ ...rec, value: safeDefaultValue(key as ExternalRestoreResetKey) }];
      }
      return [row];
    });
  const tables = TABLE_NAMES.map((n) => db.table(n));
  const total = TABLE_NAMES.reduce((sum, name) => sum + (dump[name]?.length ?? 0), 0);
  let completed = 0;
  const report = () => {
    // 界面已关闭或绘制失败不能改变账本事务的结果。
    try { onProgress?.({ completed, total }); } catch { /* progress is best effort */ }
  };
  report();
  await db.transaction('rw', tables, async () => {
    // 在写事务内读取，避免确认期间或另一标签页对扩展与设备锁的修改被旧包覆盖。
    const local = await db.settings.get(EXTENSION_KEY);
    const [localPin, localWebauthn] = snapshotIncludesExtensions
      ? [undefined, undefined]
      : await Promise.all([db.settings.get('security.pin'), db.settings.get('security.webauthn')]);
    if (replaceExtensions) {
      const previous = local ? extensionRow([local])!.value : {skills:[], services:[]};
      if (expectedExtensions && JSON.stringify(previous) !== JSON.stringify(storedExtensions(expectedExtensions))) {
        throw new Error('本机技能或服务已变化，请重新核对恢复范围');
      }
      retired.push(...previous.services.filter(s => s.credentialId));
    }
    for (const name of TABLE_NAMES) {
      await db.table(name).clear();
      const rows = name === 'settings' ? settings : dump[name];
      // 保持同一事务，限制同时排队的 IDB 请求；任一批失败仍整库回滚。
      for (let offset = 0; rows && offset < rows.length; offset += 1000) {
        const batch = rows.slice(offset, offset + 1000);
        await db.table(name).bulkAdd(batch as never[]);
        completed += batch.length;
        report();
      }
    }
    if (!replaceExtensions && local) await db.settings.put(local);
    // 空清单是包内的覆盖语义，不在未使用扩展的本机额外创建设置行。
    if (incoming && !incoming.value.skills.length && !incoming.value.services.length) await db.settings.delete(EXTENSION_KEY);
    await db.settings.put({ key: 'life.aiEnabled', value: false, updatedAt: now() });
    // 外部恢复绝不从备份迁移明文密钥或覆盖本机设备锁，也不沿用未信任的云端连接配置。
    if (!snapshotIncludesExtensions) {
      if (localPin) await db.settings.put(localPin);
      if (localWebauthn) await db.settings.put(localWebauthn);
      await db.settings.put({ key: 'security.secretsMigrated', value: true, updatedAt: now() });
    }
  });
  // 调用身份已在主库中解除。仅于事务提交后回收旧密钥，失败不冒充整库恢复失败。
  await Promise.allSettled(retired.map(service => forgetMcpKey(service)));
  const events: AppEvent[] = [
    'entries-changed', 'accounts-changed', 'categories-changed',
    'budgets-changed', 'life-changed', 'settings-changed',
  ];
  for (const ev of events) emit(ev);
}

/* ── 快照（独立库，避免整库替换时被清掉） ── */

/** 旧版完整快照；摘要和正文从 v2 起分表存放。 */
export interface SnapshotRow {
  id: number;
  createdAt: number;
  /** 触发原因：恢复、导入或分类合并前 */
  reason: 'restore' | 'import' | 'category-merge';
  /** 展示用说明，如「恢复备份 xx.skbak 前」 */
  label: string;
  /** 各表条数 */
  counts: Record<string, number>;
  tables: TableDump;
}

type SnapshotMetadata = Omit<SnapshotRow, 'tables'>;
type SnapshotContents = Pick<SnapshotRow, 'id' | 'tables'> & { includesExtensions?: boolean };

const snapDb = new Dexie('GleamSnapshotDB') as Dexie & {
  snapshots: EntityTable<SnapshotMetadata, 'id'>;
  snapshotContents: EntityTable<SnapshotContents, 'id'>;
};
snapDb.version(1).stores({ snapshots: '++id, createdAt' });
snapDb.version(2).stores({
  snapshots: '++id, createdAt',
  snapshotContents: 'id',
}).upgrade(async transaction => {
  const snapshots = transaction.table<SnapshotRow, number>('snapshots');
  const contents = transaction.table<SnapshotContents, number>('snapshotContents');
  // 仅聚合轻量主键，逐条读写大正文；任何失败都回滚整个版本升级，保留 v1 原件。
  const ids = await snapshots.toCollection().primaryKeys();
  for (const id of ids) {
    const row = await snapshots.get(id);
    if (!row) throw new Error('快照升级时原始记录缺失');
    const { tables, ...metadata } = row;
    await contents.add({ id, tables });
    await transaction.table('snapshots').put(metadata);
  }
});

/**
 * 创建当前数据快照（恢复 / 导入 / 分类合并前调用）。
 * @returns 快照 id
 */
export async function createSnapshot(reason: SnapshotRow['reason'], label: string): Promise<number> {
  const dump = await exportAll();
  const row = extensionRow(dump.settings);
  if (row) dump.settings = dump.settings.map(setting =>
    (setting as {key:string}).key === EXTENSION_KEY ? { ...row, value: portableExtensions(row.value) } : setting);
  return snapDb.transaction('rw', snapDb.snapshots, snapDb.snapshotContents, async () => {
    const id = await snapDb.snapshots.add({ createdAt: now(), reason, label, counts: countDump(dump) });
    await snapDb.snapshotContents.add({ id, tables: dump, includesExtensions: true });
    return id;
  });
}

/** 快照列表（不含 tables 大对象），createdAt 倒序 */
export async function listSnapshots(): Promise<Omit<SnapshotRow, 'tables'>[]> {
  return snapDb.snapshots.orderBy('createdAt').reverse().toArray();
}

/**
 * 一键撤销：用快照内容整库替换主库，成功后删除该快照。
 * 仅主库提交前的失败抛错；独立快照库清理失败不能冒充账本回滚。
 */
export type UndoSnapshotResult =
  | { restored: true; snapshotDeleted: true }
  | { restored: true; snapshotDeleted: false; cleanupError: unknown };

export async function undoSnapshot(id: number, onProgress?: (progress: RestoreProgress) => void): Promise<UndoSnapshotResult> {
  return withRestoreOperation(async () => {
    const snap = await snapDb.snapshotContents.get(id);
    if (!snap) throw new Error('快照不存在或已过期清理');
    await applyRestore(snap.tables, onProgress, snap.includesExtensions);
    try {
      await deleteSnapshot(id);
      return { restored: true, snapshotDeleted: true };
    } catch (cleanupError) {
      return { restored: true, snapshotDeleted: false, cleanupError };
    }
  });
}

/** 删除单个快照 */
export async function deleteSnapshot(id: number): Promise<void> {
  await snapDb.transaction('rw', snapDb.snapshots, snapDb.snapshotContents, async () => {
    await snapDb.snapshots.delete(id);
    await snapDb.snapshotContents.delete(id);
  });
}

/**
 * 清理超保留期快照（scheduler 补跑时调用）。
 * @returns 清理条数
 */
export async function purgeSnapshots(retentionDays = SNAPSHOT_RETENTION_DAYS): Promise<number> {
  const cutoff = now() - retentionDays * 86400000;
  return snapDb.transaction('rw', snapDb.snapshots, snapDb.snapshotContents, async () => {
    const ids = await snapDb.snapshots.where('createdAt').below(cutoff).primaryKeys();
    if (ids.length) {
      await snapDb.snapshots.bulkDelete(ids);
      await snapDb.snapshotContents.bulkDelete(ids);
    }
    return ids.length;
  });
}

/* ── 备份历史 ── */

/** 记录一次备份（生成 .skbak 成功后调用） */
export async function addBackupRecord(
  input: Omit<BackupRecord, 'id' | 'createdAt' | 'updatedAt'>,
  recordedAt = now(),
): Promise<number> {
  return db.backupRecords.add({ ...input, createdAt: recordedAt, updatedAt: recordedAt } as BackupRecord);
}

/** 备份历史，createdAt 倒序 */
export async function listBackupRecords(limit = 20): Promise<BackupRecord[]> {
  return db.backupRecords.orderBy('createdAt').reverse().limit(limit).toArray();
}

/* ── [R09] 备份状态计数 ── */

// 设置表中的一行可能是整个清单，不能用行数代替项目数。
const listKeys = [WISH_KEY, PLAN_KEY, PERSONAL_MEMORY_KEY];

function listCounts(settings: readonly unknown[]) {
  const size = (key: string) => {
    const row = settings.find(item => (item as Setting | undefined)?.key === key) as Setting | undefined;
    return Array.isArray(row?.value) ? row.value.length : 0;
  };
  return { wishes: size(WISH_KEY), plans: size(PLAN_KEY), memories: size(PERSONAL_MEMORY_KEY) };
}

/** 从校验、脱敏后的实际恢复内容计数，旧包和明文包按实际可恢复的项目显示。 */
export function countBackupStats(dump: TableDump) {
  const live = (rows: unknown[]) => rows.reduce<number>(
    (n, row) => n + Number((row as { deletedAt?: number })?.deletedAt === 0), 0);
  const liveEntries = live(dump.entries);
  const liveLifeNotes = live(dump.lifeNotes);
  return {
    liveEntries, deletedEntries: dump.entries.length - liveEntries, accounts: dump.accounts.length,
    liveLifeNotes, deletedLifeNotes: dump.lifeNotes.length - liveLifeNotes,
    habits: dump.habits.length, habitChecks: dump.habitChecks.length,
    attachments: dump.attachments.length, drafts: dump.lifeDrafts.length, editions: dump.lifeEditions.length,
    ...listCounts(dump.settings),
  };
}

export type LocalCounts = ReturnType<typeof countBackupStats>;

/** 单次只读事务，只读取索引计数和三项清单，不加载账单正文或附件。 */
export async function countLocalStats(): Promise<LocalCounts> {
  const tables = [db.entries, db.accounts, db.lifeNotes, db.habits, db.habitChecks,
    db.attachments, db.lifeDrafts, db.lifeEditions, db.settings];
  return db.transaction('r', tables, async () => {
    const [entries, liveEntries, accounts, notes, liveLifeNotes, habits, habitChecks, attachments, drafts, editions, lists] =
      await Promise.all([
        db.entries.count(), db.entries.where('deletedAt').equals(0).count(), db.accounts.count(),
        db.lifeNotes.count(), db.lifeNotes.where('deletedAt').equals(0).count(),
        db.habits.count(), db.habitChecks.count(), db.attachments.count(),
        db.lifeDrafts.count(), db.lifeEditions.count(), db.settings.bulkGet(listKeys),
      ]);
    return {
      liveEntries, deletedEntries: entries - liveEntries, accounts,
      liveLifeNotes, deletedLifeNotes: notes - liveLifeNotes, habits, habitChecks, attachments, drafts, editions,
      ...listCounts(lists),
    };
  });
}
