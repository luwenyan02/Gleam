import {assertAgentTurn} from '../../core/agentTurn';
/**
 * 拾光 · .skbak 备份包格式（features/backup/skbak）
 * 包结构（明文）：zip（JSZip）内含
 *   - manifest.json：appVersion / schemaVersion / 各表条数 / 生成时间 / data.json 的 SHA-256；
 *   - data.json：各表导出（明文包排除个人记忆和能力扩展，attachments 行剥离 blob）；
 *   - attachments/{id}：照片 Blob 按附件 id 存文件。
 * 加密包（可选口令）：自定义头 MAGIC(8B ascii) + salt(16B) + iv(12B) + AES-256-GCM 密文（整 zip）。
 * 密钥派生：PBKDF2(SHA-256, 150000 迭代)。口令不存储、不可找回。
 * jszip 按需动态 import（类型保留 import type），Vite 自动拆为独立 chunk。
 */
import type JSZipType from 'jszip';
import { migrateV1Account } from '../../core/accountMigration';
import { countDump, TABLE_NAMES, type TableDump } from '../../core/repo/backupRepo';
import { AI_ITEM_SOURCES, AI_ITEM_STATUSES, type Attachment, type LifeDraft, type LifeEdition } from '../../core/types';
import { validateLifeDraft } from '../../core/repo/lifeDraftRepo';
import { lifeDraftAttachmentRefs } from '../../core/lifeDraftPhotos';
import { validateChatChart } from '../../core/chatChart';
import { validateLifeEdition } from '../../core/repo/lifeEditionRepo';
import { KEEPSAKE_KEY, validateKeepsakeSettings } from '../../core/repo/keepsakeRepo';
import { validateAssistantPlans } from '../../core/repo/assistantActionRepo';
import { WISH_KEY, validateWishes } from '../../core/repo/wishRepo';
import { PERSONAL_MEMORY_KEY, validatePersonalMemories } from '../../core/repo/personalMemoryRepo';
import { isValidIconId } from '../../assets/icons';
import { EXTENSION_KEY, extensionRow, portableExtensions, type ExtensionAssets } from '../../core/extensionAssets';

/** 按需加载 JSZip（仅备份/恢复时才需要） */
async function loadJSZip(): Promise<typeof JSZipType> {
  return (await import('jszip')).default;
}

/** 应用版本（构建时从 package.json 注入，也是 Android versionName 的唯一来源） */
export const APP_VERSION = __APP_VERSION__;
/** v6 的加密包明确包含扩展资产。旧客户端无法安全地再次导出这些数据。 */
export const SKBAK_SCHEMA_VERSION = 6;
/** 旧版加密包头 magic（8 字节 ASCII，固定 150k PBKDF2-SHA256） */
const MAGIC_V1 = 'SKBAK1E:';
/** 新版可升级加密包头 magic（8B magic + 1B kdf + 1B reserved + 4B uint32BE iterations + 16B salt + 12B iv） */
const MAGIC_V2 = 'SKBAK2E:';
const KDF_PBKDF2_SHA256 = 1;
const PBKDF2_ITERATIONS_V1 = 150_000;
const PBKDF2_ITERATIONS_V2 = 600_000;
const MIN_KDF_ITERATIONS = 100_000;
const MAX_KDF_ITERATIONS = 5_000_000;

/** manifest.json 结构 */
export interface SkbakManifest {
  app: string;
  appVersion: string;
  schemaVersion: number;
  /** 生成时间（毫秒时间戳） */
  generatedAt: number;
  /** 各表记录条数 */
  counts: Record<string, number>;
  /** data.json 文本的 SHA-256（十六进制） */
  checksum: string;
  attachmentChecksums?: Record<string, string>;
}

/* ── Web Crypto 工具 ── */

async function sha256Hex(text: string | ArrayBuffer): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', typeof text === 'string' ? new TextEncoder().encode(text) : text);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** PBKDF2(SHA-256) 派生 AES-256-GCM 密钥 */
async function deriveKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** 备份文件名：拾光备份_YYYYMMDD_HHmm.skbak */
export function backupFileName(d = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `拾光备份_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.skbak`;
}

/** .skbak 解压字节上限（防 Zip Bomb 触发移动端 OOM） */
export interface SkbakParseLimits {
  maxManifestBytes?: number;
  maxDataJsonBytes?: number;
  maxAttachmentBytes?: number;
  maxTotalBytes?: number;
}

export const DEFAULT_SKBAK_LIMITS: Required<SkbakParseLimits> = {
  maxManifestBytes: 1 * 1024 * 1024,
  maxDataJsonBytes: 128 * 1024 * 1024,
  maxAttachmentBytes: 16 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
};

function isCompressedImageMime(mime: string | undefined): boolean {
  const lower = (mime ?? '').toLowerCase();
  return lower === 'image/jpeg' || lower === 'image/jpg' || lower === 'image/png' || lower === 'image/webp';
}

type StreamableZipObject = JSZipType.JSZipObject & {
  internalStream: (type: 'uint8array') => {
    on(event: 'data', cb: (chunk: Uint8Array) => void): ReturnType<StreamableZipObject['internalStream']>;
    on(event: 'error', cb: (err: unknown) => void): ReturnType<StreamableZipObject['internalStream']>;
    on(event: 'end', cb: () => void): ReturnType<StreamableZipObject['internalStream']>;
    pause(): void;
    resume(): void;
  };
};

function readZipEntryBytes(
  file: JSZipType.JSZipObject,
  maxBytes: number,
  budget: { total: number; maxTotal: number },
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let settled = false;
    const stream = (file as StreamableZipObject).internalStream('uint8array');
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try { stream.pause(); } catch { /* ignore */ }
      reject(err);
    };
    stream
      .on('data', (chunk: Uint8Array) => {
        if (settled) return;
        size += chunk.byteLength;
        budget.total += chunk.byteLength;
        if (size > maxBytes || budget.total > budget.maxTotal) {
          fail(new Error('备份包体积超出安全上限，已中止解析'));
          return;
        }
        chunks.push(chunk);
      })
      .on('error', (err: unknown) => {
        fail(err instanceof Error ? err : new Error('备份包解压失败'));
      })
      .on('end', () => {
        if (settled) return;
        settled = true;
        const out = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
        resolve(out);
      })
      .resume();
  });
}

async function readZipEntryText(
  file: JSZipType.JSZipObject,
  maxBytes: number,
  budget: { total: number; maxTotal: number },
): Promise<string> {
  const bytes = await readZipEntryBytes(file, maxBytes, budget);
  return new TextDecoder().decode(bytes);
}

/* ── 打包 ── */

/**
 * 把全库导出打包为 .skbak Blob。
 * @param dump backupRepo.exportAll() 结果
 * @param password 可选口令；传入时输出加密包
 */
export async function buildSkbak(
  dump: TableDump,
  password?: string,
  limits: SkbakParseLimits = {},
): Promise<Blob> {
  const maxManifestBytes = limits.maxManifestBytes ?? DEFAULT_SKBAK_LIMITS.maxManifestBytes;
  const maxDataJsonBytes = limits.maxDataJsonBytes ?? DEFAULT_SKBAK_LIMITS.maxDataJsonBytes;
  const maxAttachmentBytes = limits.maxAttachmentBytes ?? DEFAULT_SKBAK_LIMITS.maxAttachmentBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_SKBAK_LIMITS.maxTotalBytes;
  const mb = (bytes: number) => Math.max(1, Math.round(bytes / (1024 * 1024)));

  const JSZip = await loadJSZip();
  // attachments 剥离 blob：行内 blob 置空，Blob 单独存 attachments/{id}
  const atts = (dump.attachments ?? []) as Attachment[];
  const dataDump: Record<string, unknown[]> = {};
  for (const name of TABLE_NAMES) dataDump[name] = dump[name] ?? [];
  dataDump.attachments = atts.map((a) => ({ ...a, blob: null }));

  // 本地、云盘及邮件共用此入口。明文包排除整项，密文包独立标识“明确为空”。
  dataDump.settings = dataDump.settings.filter(row => !isExtensionRow(row) && !isMcpSecret(row));
  if (!password) dataDump.settings = dataDump.settings.filter(row => !isMemoryRow(row));
  else {
    const current = extensionRow(dump.settings);
    dataDump.settings.push({
      key: EXTENSION_KEY,
      value: current ? portableExtensions(current.value) : { skills: [], services: [] },
      updatedAt: current?.updatedAt ?? Date.now(),
    });
  }
  const dataJson = JSON.stringify(dataDump);
  const dataJsonBytes = new TextEncoder().encode(dataJson).byteLength;
  if (dataJsonBytes > maxDataJsonBytes) {
    throw new Error(`备份数据体积超过 ${mb(maxDataJsonBytes)} MB 安全上限，无法生成可恢复的备份包`);
  }
  let totalUncompressed = dataJsonBytes;
  if (totalUncompressed > maxTotalBytes) {
    throw new Error(`备份数据与附件总体积超过 ${mb(maxTotalBytes)} MB 恢复上限，无法生成可恢复的完整备份`);
  }
  for (const a of atts) {
    const size = a.blob?.size ?? a.size;
    if (size > maxAttachmentBytes) {
      throw new Error(`单份附件体积超过 ${mb(maxAttachmentBytes)} MB 安全上限，无法生成可恢复的备份包，请清理超大照片后重试`);
    }
    totalUncompressed += size;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(`备份数据与附件总体积超过 ${mb(maxTotalBytes)} MB 恢复上限，请先清理部分照片或导出账本报表`);
    }
  }

  // 串行读取附件计算哈希，避免移动端大账本打包时 Promise.all 并发把全部图片同时读入内存。
  const zip = new JSZip();
  const folder = zip.folder('attachments')!;
  const attachmentChecksums: Record<string, string> = {};
  const canStreamBlob = typeof FileReader !== 'undefined';
  let actualTotal = dataJsonBytes;
  for (const a of atts) {
    const buf = await a.blob.arrayBuffer();
    if (buf.byteLength > maxAttachmentBytes) {
      throw new Error(`单份附件体积超过 ${mb(maxAttachmentBytes)} MB 安全上限，无法生成可恢复的备份包，请清理超大照片后重试`);
    }
    actualTotal += buf.byteLength;
    if (actualTotal > maxTotalBytes) {
      throw new Error(`备份数据与附件总体积超过 ${mb(maxTotalBytes)} MB 恢复上限，请先清理部分照片或导出账本报表`);
    }
    attachmentChecksums[String(a.id)] = await sha256Hex(buf);
    const compression = isCompressedImageMime(a.mime) ? 'STORE' : 'DEFLATE';
    folder.file(String(a.id), canStreamBlob ? a.blob : new Uint8Array(buf), { compression });
  }
  const manifest: SkbakManifest = {
    app: '拾光',
    appVersion: APP_VERSION,
    schemaVersion: SKBAK_SCHEMA_VERSION,
    generatedAt: Date.now(),
    counts: countDump({ ...dump, settings: dataDump.settings }),
    checksum: await sha256Hex(dataJson),
    attachmentChecksums,
  };
  const manifestJson = JSON.stringify(manifest, null, 2);
  const manifestBytes = new TextEncoder().encode(manifestJson).byteLength;
  if (manifestBytes > maxManifestBytes || actualTotal + manifestBytes > maxTotalBytes) {
    throw new Error(`备份数据与附件总体积超过 ${mb(maxTotalBytes)} MB 恢复上限，请先清理部分照片或导出账本报表`);
  }

  zip.file('manifest.json', manifestJson, { compression: 'DEFLATE' });
  zip.file('data.json', dataJson, { compression: 'DEFLATE' });
  const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  if (!password) return zipBlob;

  // 加密包 v2：MAGIC_V2(8B) + kdf(1B) + reserved(1B) + iterations(4B BE) + salt(16B) + iv(12B) + AES-GCM(zip)
  const kdfHeader = new Uint8Array(6);
  const view = new DataView(kdfHeader.buffer);
  view.setUint8(0, KDF_PBKDF2_SHA256);
  view.setUint8(1, 0);
  view.setUint32(2, PBKDF2_ITERATIONS_V2, false);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ITERATIONS_V2);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource }, key, await zipBlob.arrayBuffer(),
  );
  return new Blob([new TextEncoder().encode(MAGIC_V2), kdfHeader, salt, iv, cipher], { type: 'application/octet-stream' });
}

/* ── 解析 ── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMemoryRow(row: unknown): row is Record<string, unknown> {
  return isRecord(row) && row.key === PERSONAL_MEMORY_KEY;
}

function isExtensionRow(row: unknown) {
  return isRecord(row) && row.key === EXTENSION_KEY;
}

function isMcpSecret(row: unknown) {
  return isRecord(row) && typeof row.key === 'string' && row.key.startsWith('mcp.service.');
}

function parseManifest(text: string): SkbakManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('manifest.json 结构损坏');
  }
  if (
    !isRecord(value)
    || typeof value.app !== 'string' || value.app.length === 0
    || typeof value.appVersion !== 'string' || value.appVersion.length === 0
    || typeof value.schemaVersion !== 'number' || !Number.isSafeInteger(value.schemaVersion)
    || typeof value.generatedAt !== 'number' || !Number.isSafeInteger(value.generatedAt) || value.generatedAt < 0
    || !isRecord(value.counts)
    || typeof value.checksum !== 'string' || !/^[0-9a-f]{64}$/i.test(value.checksum)
  ) {
    throw new Error('manifest.json 结构损坏');
  }
  for (const name of TABLE_NAMES) {
    const count = value.counts[name];
    if (count === undefined && value.schemaVersion < 4 && (name === 'lifeDrafts' || name === 'lifeEditions')) continue;
    if (count === undefined && value.schemaVersion < 3 && name === 'entryAttachments') continue;
    // v1 旧包 manifest 没有信用卡新表计数
    if (count === undefined && value.schemaVersion < 2 && (name === 'creditStatements' || name === 'creditPayments')) continue;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`manifest.json 结构损坏：数据表 ${name} 计数无效`);
    }
  }
  return value as unknown as SkbakManifest;
}

function parseTableDump(text: string, manifest: SkbakManifest): TableDump {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('data.json 结构损坏');
  }
  if (!isRecord(value)) throw new Error('data.json 结构损坏');
  for (const name of TABLE_NAMES) {
    const rows = value[name];
    if (rows === undefined && manifest.schemaVersion < 4 && (name === 'lifeDrafts' || name === 'lifeEditions')) {
      value[name] = [];
      continue;
    }
    if (rows === undefined && manifest.schemaVersion < 3 && name === 'entryAttachments') {
      value[name] = [];
      continue;
    }
    // v1 旧包没有信用卡账单表：补空集合，历史转账不自动认领为还款
    if (rows === undefined && manifest.schemaVersion < 2 && (name === 'creditStatements' || name === 'creditPayments')) {
      value[name] = [];
      continue;
    }
    if (!Array.isArray(rows)) throw new Error(`data.json 数据表 ${name} 缺失或不是数组`);
    if ((manifest.counts[name] ?? 0) !== rows.length) {
      throw new Error(`manifest 计数与数据表 ${name} 实际条数不一致`);
    }
  }
  return value as TableDump;
}

/** 是否为加密包（兼容 SKBAK1E: 与 SKBAK2E: 前 8 字节 magic） */
export function sniffEncrypted(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 8 + 16 + 12) return false;
  const magic = new TextDecoder().decode(buf.slice(0, 8));
  if (magic === MAGIC_V1) return true;
  if (magic === MAGIC_V2) return buf.byteLength >= 8 + 6 + 16 + 12;
  return false;
}

/**
 * 解析 .skbak：解密（如需）→ 解 zip → 校验 checksum 与 schemaVersion → 还原 attachments Blob。
 * @throws Error 口令错误 / 校验不符 / 版本不符 / 结构损坏时抛出，message 面向用户
 */
export async function parseSkbak(
  buf: ArrayBuffer,
  password?: string,
  limits: SkbakParseLimits = {},
): Promise<{ manifest: SkbakManifest; dump: TableDump; memoryCount: number; extensions?: ExtensionAssets }> {
  const maxManifestBytes = limits.maxManifestBytes ?? DEFAULT_SKBAK_LIMITS.maxManifestBytes;
  const maxDataJsonBytes = limits.maxDataJsonBytes ?? DEFAULT_SKBAK_LIMITS.maxDataJsonBytes;
  const maxAttachmentBytes = limits.maxAttachmentBytes ?? DEFAULT_SKBAK_LIMITS.maxAttachmentBytes;
  const budget = { total: 0, maxTotal: limits.maxTotalBytes ?? DEFAULT_SKBAK_LIMITS.maxTotalBytes };

  let zipData = buf;
  const encrypted = sniffEncrypted(buf);
  if (encrypted) {
    if (!password) throw new Error('该备份包已加密，请输入口令');
    const magic = new TextDecoder().decode(buf.slice(0, 8));
    let iterations = PBKDF2_ITERATIONS_V1;
    let salt: Uint8Array;
    let iv: Uint8Array;
    let cipherSlice: ArrayBuffer;
    if (magic === MAGIC_V2) {
      const view = new DataView(buf);
      const kdfAlg = view.getUint8(8);
      const reserved = view.getUint8(9);
      iterations = view.getUint32(10, false);
      if (kdfAlg !== KDF_PBKDF2_SHA256 || reserved !== 0 || iterations < MIN_KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) {
        throw new Error('备份包加密头损坏或参数不受支持');
      }
      salt = new Uint8Array(buf.slice(14, 30));
      iv = new Uint8Array(buf.slice(30, 42));
      cipherSlice = buf.slice(42);
    } else {
      salt = new Uint8Array(buf.slice(8, 24));
      iv = new Uint8Array(buf.slice(24, 36));
      cipherSlice = buf.slice(36);
    }
    const key = await deriveKey(password, salt, iterations);
    try {
      zipData = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, cipherSlice);
    } catch {
      throw new Error('口令错误或备份包已损坏');
    }
  }

  let zip: JSZipType;
  try {
    zip = await (await loadJSZip()).loadAsync(zipData);
  } catch {
    throw new Error('文件不是有效的拾光备份包（.skbak）');
  }
  const manifestFile = zip.file('manifest.json');
  const dataFile = zip.file('data.json');
  if (!manifestFile || !dataFile) throw new Error('备份包缺少 manifest.json / data.json');
  const manifest = parseManifest(await readZipEntryText(manifestFile, maxManifestBytes, budget));
  if (manifest.schemaVersion > SKBAK_SCHEMA_VERSION) {
    throw new Error(`备份包来自更新的数据版本（v${manifest.schemaVersion}），请先升级应用`);
  }
  if (manifest.schemaVersion < 1) {
    throw new Error(`备份包使用不支持的数据版本（v${manifest.schemaVersion}）`);
  }
  const dataJson = await readZipEntryText(dataFile, maxDataJsonBytes, budget);
  if ((await sha256Hex(dataJson)) !== manifest.checksum) {
    throw new Error('校验值不符，备份包可能已损坏，已中止恢复');
  }

  const dump = parseTableDump(dataJson, manifest);
  // 校验核心账务表基本类型与引用完整性，防止损坏/篡改的数据直接写入主库（兼容精简历史记录）。
  const accountIds = new Set<number>();
  for (const account of dump.accounts) {
    if (
      !isRecord(account)
      || typeof account.id !== 'number' || !Number.isSafeInteger(account.id)
      || (account.name !== undefined && typeof account.name !== 'string')
      || (account.balance !== undefined && (typeof account.balance !== 'number' || !Number.isSafeInteger(account.balance)))
    ) {
      throw new Error('备份包账户记录结构损坏');
    }
    accountIds.add(account.id);
  }
  const categoryIds = new Set<number>();
  for (const cat of dump.categories) {
    if (
      !isRecord(cat)
      || typeof cat.id !== 'number' || !Number.isSafeInteger(cat.id)
      || (cat.name !== undefined && typeof cat.name !== 'string')
      || (cat.kind !== undefined && cat.kind !== 'expense' && cat.kind !== 'income')
      || (cat.icon !== undefined && (typeof cat.icon !== 'string' || !/^[a-z0-9_-]{0,48}$/i.test(cat.icon)))
      || (cat.iconOverride !== undefined && typeof cat.iconOverride !== 'boolean')
      || (cat.iconOverride === true && !isValidIconId(cat.icon))
    ) {
      throw new Error('备份包分类记录结构损坏');
    }
    categoryIds.add(cat.id);
  }
  const entryIdsForRef = new Set<number>();
  for (const entry of dump.entries) {
    if (
      !isRecord(entry)
      || typeof entry.id !== 'number' || !Number.isSafeInteger(entry.id)
      || (entry.type !== undefined && entry.type !== 'expense' && entry.type !== 'income' && entry.type !== 'transfer' && entry.type !== 'loan')
      || (entry.amount !== undefined && (typeof entry.amount !== 'number' || !Number.isSafeInteger(entry.amount)))
      || (entry.occurredAt !== undefined && (typeof entry.occurredAt !== 'number' || !Number.isFinite(entry.occurredAt)))
      || (entry.deletedAt !== undefined && (typeof entry.deletedAt !== 'number' || !Number.isFinite(entry.deletedAt)))
      || (entry.accountId !== undefined && (typeof entry.accountId !== 'number' || !Number.isSafeInteger(entry.accountId)))
      || (entry.fromAccountId !== undefined && (typeof entry.fromAccountId !== 'number' || !Number.isSafeInteger(entry.fromAccountId)))
      || (entry.toAccountId !== undefined && (typeof entry.toAccountId !== 'number' || !Number.isSafeInteger(entry.toAccountId)))
      || (entry.reimburseAccountId !== undefined && (typeof entry.reimburseAccountId !== 'number' || !Number.isSafeInteger(entry.reimburseAccountId)))
      || (entry.categoryId !== undefined && (typeof entry.categoryId !== 'number' || !Number.isSafeInteger(entry.categoryId)))
      || (entry.refundOfEntryId !== undefined && (typeof entry.refundOfEntryId !== 'number' || !Number.isSafeInteger(entry.refundOfEntryId)))
    ) {
      throw new Error('备份包账单记录结构损坏');
    }
    entryIdsForRef.add(entry.id);
  }
  for (const entry of dump.entries as Array<Record<string, unknown>>) {
    if (accountIds.size > 0) {
      for (const field of ['accountId', 'fromAccountId', 'toAccountId', 'reimburseAccountId'] as const) {
        const ref = entry[field];
        if (typeof ref === 'number' && !accountIds.has(ref)) {
          throw new Error('备份包账单引用了不存在的账户');
        }
      }
    }
    if (categoryIds.size > 0 && typeof entry.categoryId === 'number' && !categoryIds.has(entry.categoryId)) {
      throw new Error('备份包账单引用了不存在的分类');
    }
    if (typeof entry.refundOfEntryId === 'number') {
      if (entry.refundOfEntryId === entry.id || !entryIdsForRef.has(entry.refundOfEntryId)) {
        throw new Error('备份包退款记录引用无效');
      }
    }
  }
  // 恢复写入已升级的数据库，不会触发 Dexie 的 v1 → v2 升级。
  if (manifest.schemaVersion === 1) {
    const includeHidden = dump.settings.some(row => isRecord(row) && row.key === 'netWorth.includeHidden' && row.value === true);
    for (const account of dump.accounts) {
      migrateV1Account(account as Record<string, unknown>, includeHidden);
    }
  }
  // 即使旧包或明文文件被人工加入扩展字段，也不能覆盖本机选择。
  const withExtensions = encrypted && manifest.schemaVersion >= 6;
  dump.settings = dump.settings.filter(row => !isMcpSecret(row) && (withExtensions || !isExtensionRow(row)));
  const extensions = extensionRow(dump.settings, true)?.value;
  if (withExtensions && !extensions) throw new Error('备份包缺少技能和 MCP 配置');
  validateAssistantPlans(dump.settings);
  const wishes = dump.settings.filter((r): r is Record<string, unknown> => isRecord(r) && r.key === WISH_KEY);
  if (wishes.length > 1) throw new Error('备份包心愿清单重复');
  if (wishes.length) validateWishes(wishes[0].value);
  const keepsakes = dump.settings.filter((r): r is Record<string, unknown> => isRecord(r) && r.key === KEEPSAKE_KEY);
  if (keepsakes.length > 1) throw new Error('备份包生活回顾设置重复');
  if (keepsakes.length) {
    const row = keepsakes[0];
    if (Object.keys(row).length !== 3 || !Number.isSafeInteger(row.updatedAt)) throw new Error('备份包生活回顾设置损坏');
    validateKeepsakeSettings(row.value);
  }
  for (const key of ['life.autoRemember', 'life.autoDiary', 'life.autoRecall']) {
    const settings = dump.settings.filter((row): row is Record<string, unknown> => isRecord(row) && row.key === key);
    if (settings.length > 1 || (settings.length && typeof settings[0].value !== 'boolean')) {
      throw new Error('备份包生活自动化设置损坏');
    }
  }
  // 校验原包完整性后再处理记忆。即使明文包被人为补入记忆，也不接受。
  let memoryCount = 0;
  if (!encrypted) dump.settings = dump.settings.filter(row => !isMemoryRow(row));
  else {
    const rows = dump.settings.filter(isMemoryRow);
    if (rows.length > 1) throw new Error('备份包个人记忆重复');
    const row = rows[0];
    if (row) {
      if (Object.keys(row).length !== 3 || !Number.isSafeInteger(row.updatedAt)) throw new Error('备份包个人记忆损坏');
      validatePersonalMemories(row.value);
      memoryCount = row.value.length;
    }
  }
  // 还原附件 Blob（按 id 对应 attachments/ 下文件）
  const atts = (dump.attachments ?? []) as Attachment[];
  const restored: Array<{ attachment: Attachment; blob: Blob }> = [];
  for (const a of atts) {
    if (
      !isRecord(a)
      || typeof a.id !== 'number' || !Number.isSafeInteger(a.id) || a.id < 0
      || typeof a.mime !== 'string'
      || typeof a.size !== 'number' || !Number.isSafeInteger(a.size) || a.size < 0
    ) {
      throw new Error('备份包附件记录结构损坏');
    }
    if (a.size > maxAttachmentBytes) {
      throw new Error('备份包体积超出安全上限，已中止解析');
    }
    const f = zip.file(`attachments/${a.id}`);
    if (!f) throw new Error(`备份包附件 ${a.id} 文件缺失`);
    const u8 = await readZipEntryBytes(f, maxAttachmentBytes, budget);
    const bytes = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
    if (bytes.byteLength !== a.size) {
      throw new Error(`备份包附件 ${a.id} 大小与声明不一致`);
    }
    if (manifest.schemaVersion >= 3 && manifest.attachmentChecksums?.[String(a.id)] !== await sha256Hex(bytes)) {
      throw new Error(`备份包附件 ${a.id} 校验不符`);
    }
    restored.push({ attachment: a, blob: new Blob([bytes], { type: a.mime }) });
  }
  for (const item of restored) item.attachment.blob = item.blob;
  const entryIds = new Set((dump.entries as Array<{ id: number }>).map(entry => entry.id));
  const attachmentIds = new Set(atts.map(attachment => attachment.id));
  const relationKeys = new Set<string>();
  const relationIds = new Set<number>();
  for (const relation of dump.entryAttachments) {
    if (!isRecord(relation) || !Number.isSafeInteger(relation.id) || Number(relation.id) <= 0
      || !Number.isSafeInteger(relation.entryId) || !entryIds.has(relation.entryId as number)
      || !Number.isSafeInteger(relation.attachmentId) || !attachmentIds.has(relation.attachmentId as number)
      || !Number.isSafeInteger(relation.sortOrder) || Number(relation.sortOrder) < 0) {
      throw new Error('备份包账单凭证关联损坏');
    }
    const key = `${relation.entryId}:${relation.attachmentId}`;
    if (relationKeys.has(key) || relationIds.has(relation.id as number)) throw new Error('备份包账单凭证关联重复');
    relationKeys.add(key);
    relationIds.add(relation.id as number);
  }
  const draftKeys = new Set<string>();
  for (const note of dump.lifeNotes) {
    if (!isRecord(note) || !Array.isArray(note.conversation)) continue;
    for (const message of note.conversation) {
      if (!isRecord(message)) continue;
      assertAgentTurn(message.agent);
      if (message.chart == null) continue;
      try {
        if (message.role !== 'assistant') throw new Error('非助手图表');
        validateChatChart(message.chart);
      } catch { throw new Error('备份包对话图表损坏'); }
    }
  }
  for (const row of dump.lifeDrafts) {
    try {
      const draft = row as LifeDraft;
      validateLifeDraft(draft);
      if (draftKeys.has(draft.key) || lifeDraftAttachmentRefs(draft).some(id => !attachmentIds.has(id))) throw new Error('重复或缺少照片');
      draftKeys.add(draft.key);
    } catch { throw new Error('备份包生活草稿损坏'); }
  }
  const editionKeys = new Set<string>(), editionIds = new Set<number>();
  for (const row of dump.lifeEditions) {
    try {
      const edition = row as LifeEdition;
      validateLifeEdition(edition);
      if (!Number.isSafeInteger(edition.id) || edition.id! <= 0 || editionIds.has(edition.id!)
        || editionKeys.has(edition.weekKey) || !Number.isFinite(edition.createdAt) || !Number.isFinite(edition.updatedAt)
        || (edition.coverAttachmentId != null && !attachmentIds.has(edition.coverAttachmentId))) throw new Error('重复或字段无效');
      editionKeys.add(edition.weekKey); editionIds.add(edition.id!);
    } catch { throw new Error('备份包生活周刊损坏'); }
  }
  const pendingRows = dump.settings.filter((row): row is Record<string, unknown> => isRecord(row) && row.key === 'ai.pendingItems');
  if (pendingRows.length > 1) throw new Error('备份包 AI 待确认队列重复');
  if (pendingRows.length === 1) {
    const list = pendingRows[0].value;
    if (!Array.isArray(list)) throw new Error('备份包 AI 待确认队列损坏');
    const seenIds = new Set<string>();
    const optStr = (v: unknown) => v === undefined || typeof v === 'string';
    for (const item of list) {
      if (
        !isRecord(item)
        || typeof item.tempId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(item.tempId) || seenIds.has(item.tempId)
        || typeof item.status !== 'string' || !(AI_ITEM_STATUSES as readonly string[]).includes(item.status)
        || typeof item.source !== 'string' || !(AI_ITEM_SOURCES as readonly string[]).includes(item.source)
        || (item.type !== undefined && item.type !== 'expense' && item.type !== 'income')
        || (item.amount !== undefined && (typeof item.amount !== 'number' || !Number.isSafeInteger(item.amount)))
        || (item.confidence !== undefined && (typeof item.confidence !== 'number' || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 100))
        || (item.occurredAt !== undefined && (typeof item.occurredAt !== 'number' || !Number.isFinite(item.occurredAt)))
        || typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt)
        || (item.attachmentId !== undefined && (typeof item.attachmentId !== 'number' || !Number.isSafeInteger(item.attachmentId) || !attachmentIds.has(item.attachmentId)))
        || !optStr(item.categoryName) || !optStr(item.accountName) || !optStr(item.merchantName)
        || !optStr(item.note) || !optStr(item.rawText) || !optStr(item.error)
      ) {
        throw new Error('备份包 AI 待确认队列损坏');
      }
      seenIds.add(item.tempId);
    }
  }
  return { manifest, dump, memoryCount, extensions };
}
