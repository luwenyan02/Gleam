import Dexie from 'dexie';
import { db, now } from '../db';
import {
  inferMemoryCategory,
  isMemoryCategory,
  isMemorySource,
  validateMemoryCandidate,
  type MemoryCategory,
  type MemorySource,
} from '../memoryGuard';
import { reversesPreference } from '../memoryRecall';
import { getSetting } from './settingsRepo';
import { emitAfterCommit as emit } from './transactionEvents';

export type { MemoryCategory, MemorySource };

/** 手动与自动记忆只保存文字、标识、更新时间及可选分类/来源/置顶标记，不保存发送授权或会话上下文。 */
export interface PersonalMemory {
  id: string;
  text: string;
  updatedAt: number;
  category?: MemoryCategory;
  source?: MemorySource;
  pinned?: boolean;
}

export interface SaveMemoryOptions {
  category?: MemoryCategory;
  source?: MemorySource;
  pinned?: boolean;
}

export type AutoMemoryOp =
  | { op: 'add'; text: string; category?: MemoryCategory }
  | { op: 'update'; targetId: string; text: string; category?: MemoryCategory }
  | { op: 'merge'; mergeIds: string[]; text: string; category?: MemoryCategory }
  | { op: 'delete'; targetId: string; reason?: string };

export interface AutoMemoryUndoSnapshot {
  id: string;
  createdAt: number;
  label: string;
  restored: PersonalMemory[];
  createdIds: string[];
  afterStamps: Array<{ id: string; updatedAt: number }>;
}

export interface AutoMemoryBatchResult {
  added: PersonalMemory[];
  updated: Array<{ before: PersonalMemory; after: PersonalMemory }>;
  merged: Array<{ before: PersonalMemory[]; after: PersonalMemory }>;
  deleted: PersonalMemory[];
  rejected: Array<{ text: string; reason: string }>;
  undoSnapshot?: AutoMemoryUndoSnapshot;
}

export const PERSONAL_MEMORY_KEY = 'life.personalMemories';
export const MEMORY_TEXT_LIMIT = 240;
export const MEMORY_LIMIT = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STALE = '个人记忆已变化，请重新选择';
const INVALID = '个人记忆数据无效，请检查备份';
const ALLOWED_KEYS = new Set(['id', 'text', 'updatedAt', 'category', 'source', 'pinned']);

let lastAutoUndo: AutoMemoryUndoSnapshot | undefined;
const undoListeners = new Set<(snapshot: AutoMemoryUndoSnapshot | undefined) => void>();

export function getLastAutoMemoryUndo(): AutoMemoryUndoSnapshot | undefined {
  return lastAutoUndo;
}

export function setLastAutoMemoryUndo(snapshot: AutoMemoryUndoSnapshot | undefined): void {
  lastAutoUndo = snapshot;
  for (const listener of undoListeners) listener(snapshot);
}

export function subscribeAutoMemoryUndo(listener: (snapshot: AutoMemoryUndoSnapshot | undefined) => void): () => void {
  undoListeners.add(listener);
  return () => { undoListeners.delete(listener); };
}

function runAfterCommit(fn: () => void): void {
  let tx = Dexie.currentTransaction;
  if (!tx) { fn(); return; }
  while (tx.parent) tx = tx.parent;
  tx.on('complete', () => Dexie.ignoreTransaction(fn));
}

function validText(text: unknown): text is string {
  return typeof text === 'string' && text.length <= MEMORY_TEXT_LIMIT && text === text.trim()
    && /[^\s\u200b-\u200f]/u.test(text)
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text);
}

function normalized(text: string): string {
  return text.normalize('NFC').replace(/\s+/gu, ' ');
}

function buildItem(
  base: { id: string; text: string; updatedAt: number },
  meta?: SaveMemoryOptions,
): PersonalMemory {
  const item: PersonalMemory = { id: base.id, text: base.text, updatedAt: base.updatedAt };
  if (meta?.category !== undefined) item.category = meta.category;
  if (meta?.source !== undefined) item.source = meta.source;
  if (meta?.pinned === true) item.pinned = true;
  return item;
}

/** 恢复与日常读取共用严格检查，禁止把额外的授权或指令字段带入聊天。 */
export function validatePersonalMemories(value: unknown): asserts value is PersonalMemory[] {
  if (!Array.isArray(value) || value.length > MEMORY_LIMIT) throw new Error(INVALID);
  const ids = new Set<string>();
  const texts = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(INVALID);
    const item = raw as Record<string, unknown>;
    const keys = Object.keys(item);
    if (keys.length < 3 || keys.length > ALLOWED_KEYS.size || keys.some(k => !ALLOWED_KEYS.has(k))) {
      throw new Error(INVALID);
    }
    if (typeof item.id !== 'string' || !UUID.test(item.id) || !validText(item.text)
      || !Number.isSafeInteger(item.updatedAt) || (item.updatedAt as number) < 1
      || (item.updatedAt as number) > 8_640_000_000_000_000
      || ids.has(item.id) || texts.has(normalized(item.text))) {
      throw new Error(INVALID);
    }
    if ('category' in item && !isMemoryCategory(item.category)) throw new Error(INVALID);
    if ('source' in item && !isMemorySource(item.source)) throw new Error(INVALID);
    if ('pinned' in item && typeof item.pinned !== 'boolean') throw new Error(INVALID);
    ids.add(item.id);
    texts.add(normalized(item.text));
  }
}

export async function listPersonalMemories(): Promise<PersonalMemory[]> {
  const row = await db.settings.get(PERSONAL_MEMORY_KEY);
  if (!row) return [];
  validatePersonalMemories(row.value);
  return row.value.sort((a, b) => b.updatedAt - a.updatedAt);
}

function sameItem(a: PersonalMemory, b: PersonalMemory): boolean {
  return a.id === b.id && a.text === b.text && a.updatedAt === b.updatedAt
    && a.category === b.category && a.source === b.source && a.pinned === b.pinned;
}

function requireCurrent(items: PersonalMemory[], previous: PersonalMemory): void {
  if (!items.some(item => sameItem(item, previous))) throw new Error(STALE);
}

export async function assertPersonalMemoryFresh(memory: PersonalMemory): Promise<void> {
  const snapshot = { ...memory };
  requireCurrent(await listPersonalMemories(), snapshot);
}

async function write(items: PersonalMemory[]): Promise<void> {
  if (items.length) {
    validatePersonalMemories(items);
    await db.settings.put({ key: PERSONAL_MEMORY_KEY, value: items, updatedAt: now() });
  } else await db.settings.delete(PERSONAL_MEMORY_KEY);
  emit('settings-changed', { key: PERSONAL_MEMORY_KEY });
}

/** 先核对用户确认时的完整快照，再在同一事务内去重和保存。 */
export async function savePersonalMemory(
  text: string,
  previous?: PersonalMemory,
  options?: SaveMemoryOptions,
): Promise<PersonalMemory> {
  const clean = text.trim();
  if (!validText(clean)) throw new Error(`请输入 1 至 ${MEMORY_TEXT_LIMIT} 字的个人记忆`);
  const before = previous && { ...previous };
  return db.transaction('rw', db.settings, async () => {
    const items = await listPersonalMemories();
    if (before) requireCurrent(items, before);
    const rest = items.filter(item => item.id !== before?.id);
    if (rest.some(item => normalized(item.text) === normalized(clean))) throw new Error('已经记住这条内容了');
    if (rest.length >= MEMORY_LIMIT) throw new Error(`最多保存 ${MEMORY_LIMIT} 条记忆，请先整理已有内容`);
    const meta: SaveMemoryOptions | undefined = options || before?.category !== undefined || before?.source !== undefined || before?.pinned !== undefined
      ? {
          category: options?.category !== undefined ? options.category : before?.category,
          source: options?.source !== undefined ? options.source : (before?.source === 'auto' ? 'manual' : before?.source),
          pinned: options?.pinned !== undefined ? options.pinned : before?.pinned,
        }
      : undefined;
    const item = buildItem(
      {
        id: before?.id ?? crypto.randomUUID(),
        text: clean,
        updatedAt: Math.max(now(), (items[0]?.updatedAt ?? 0) + 1),
      },
      meta,
    );
    await write([item, ...rest]);
    return item;
  });
}

/** 切换核心记忆置顶状态。置顶条目不会被自动更新覆写，召回时优先纳入。 */
export async function togglePinPersonalMemory(previous: PersonalMemory): Promise<PersonalMemory> {
  const before = { ...previous };
  return db.transaction('rw', db.settings, async () => {
    const items = await listPersonalMemories();
    requireCurrent(items, before);
    const rest = items.filter(item => item.id !== before.id);
    const item = buildItem(
      {
        id: before.id,
        text: before.text,
        updatedAt: Math.max(now(), (items[0]?.updatedAt ?? 0) + 1),
      },
      {
        category: before.category,
        source: before.source,
        pinned: !before.pinned,
      },
    );
    await write([item, ...rest]);
    return item;
  });
}

/** 追加新原话。恢复此前被更正的偏好时复用原条目，只刷新时间，不增加条数。 */
export async function rememberAutomatically(
  texts: string[],
  options?: { tagAuto?: boolean; recordUndo?: boolean },
): Promise<PersonalMemory[]> {
  const candidates = [...texts];
  let snapshot: AutoMemoryUndoSnapshot | undefined;
  const changed = await db.transaction('rw', db.settings, async () => {
    if (await getSetting('life.autoRemember') !== true) return [];
    const items = await listPersonalMemories();
    const byText = new Map(items.map(item => [normalized(item.text), item]));
    const out: PersonalMemory[] = [];
    const createdIds: string[] = [];
    const restored: PersonalMemory[] = [];
    let latest = items[0]?.updatedAt ?? 0;
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const text = candidate.trim();
      if (!validText(text)) continue;
      const key = normalized(text);
      const previous = byText.get(key);
      if (previous ? !reversesPreference(previous, byText.values()) : byText.size >= MEMORY_LIMIT) continue;
      latest = Math.max(now(), latest + 1);
      let item: PersonalMemory;
      if (previous) {
        restored.push({ ...previous });
        item = { ...previous, updatedAt: latest };
      } else {
        item = options?.tagAuto
          ? buildItem(
              { id: crypto.randomUUID(), text, updatedAt: latest },
              { category: inferMemoryCategory(text), source: 'auto' },
            )
          : { id: crypto.randomUUID(), text, updatedAt: latest };
        createdIds.push(item.id);
      }
      byText.set(key, item);
      out.push(item);
    }
    if (out.length) {
      await write([...byText.values()]);
      if (options?.recordUndo) {
        snapshot = {
          id: crypto.randomUUID(),
          createdAt: now(),
          label: `已自动记住 ${out.length} 条记忆`,
          restored,
          createdIds,
          afterStamps: out.map(item => ({ id: item.id, updatedAt: item.updatedAt })),
        };
        const committed = snapshot;
        runAfterCommit(() => setLastAutoMemoryUndo(committed));
      }
    }
    return out;
  });
  return changed;
}

function formatBatchLabel(added: number, updated: number, merged: number, deleted = 0): string {
  const parts: string[] = [];
  if (added) parts.push(`新增 ${added}`);
  if (updated) parts.push(`更新 ${updated}`);
  if (merged) parts.push(`合并 ${merged}`);
  if (deleted) parts.push(`清理 ${deleted}`);
  return parts.length ? `记忆已更新（${parts.join(' / ')}）` : '记忆无变化';
}

/**
 * 原子应用结构化记忆更新（新增 / 更新 / 合并 / 手动确认清理）。
 * 硬保护：
 * - 所有文本必须通过 validateMemoryCandidate 本地红线校验（拦截金额/账单/敏感信息）；
 * - 置顶条目绝不被自动更新、合并或清理；
 * - mode === 'auto' 时需 life.autoRemember === true，绝不覆盖用户手动条目，且严禁执行 delete。
 */
export async function applyAutoMemoryOps(
  ops: readonly AutoMemoryOp[],
  options: { mode: 'auto' | 'manual-confirm'; recordUndo?: boolean } = { mode: 'auto', recordUndo: true },
): Promise<AutoMemoryBatchResult> {
  const result: AutoMemoryBatchResult = { added: [], updated: [], merged: [], deleted: [], rejected: [] };
  if (!ops.length) return result;
  let undoSnapshot: AutoMemoryUndoSnapshot | undefined;

  await db.transaction('rw', db.settings, async () => {
    if (options.mode === 'auto' && await getSetting('life.autoRemember') !== true) return;
    const current = await listPersonalMemories();
    const byId = new Map(current.map(item => [item.id, item]));
    const byText = new Map(current.map(item => [normalized(item.text), item]));
    let latest = current[0]?.updatedAt ?? 0;

    const restoredMap = new Map<string, PersonalMemory>();
    const createdIds = new Set<string>();
    const touchedIds = new Set<string>();
    const snapshotOriginal = (item: PersonalMemory) => {
      if (!createdIds.has(item.id) && !restoredMap.has(item.id)) {
        restoredMap.set(item.id, { ...item });
      }
    };

    for (const op of ops) {
      if (op.op === 'delete') {
        if (options.mode !== 'manual-confirm') continue;
        const target = byId.get(op.targetId);
        if (!target || target.pinned) continue;
        snapshotOriginal(target);
        byText.delete(normalized(target.text));
        byId.delete(target.id);
        result.deleted.push({ ...target });
        continue;
      }

      const check = validateMemoryCandidate(op.text, op.category);
      if (!check.ok) {
        result.rejected.push({ text: typeof op.text === 'string' ? op.text : '', reason: check.reason ?? '未通过安全校验' });
        continue;
      }
      const normKey = normalized(check.text);

      if (op.op === 'add') {
        const dup = byText.get(normKey);
        if (dup) continue;
        if (byId.size >= MEMORY_LIMIT) {
          result.rejected.push({ text: check.text, reason: `已达 ${MEMORY_LIMIT} 条上限` });
          continue;
        }
        latest = Math.max(now(), latest + 1);
        const item = buildItem(
          { id: crypto.randomUUID(), text: check.text, updatedAt: latest },
          { category: check.category, source: 'auto' },
        );
        byId.set(item.id, item);
        byText.set(normKey, item);
        createdIds.add(item.id);
        touchedIds.add(item.id);
        result.added.push(item);
        continue;
      }

      if (op.op === 'update') {
        const target = byId.get(op.targetId);
        if (!target || target.pinned) continue;
        if (options.mode === 'auto' && target.source !== 'auto') continue;
        const collision = byText.get(normKey);
        if (collision && collision.id !== target.id) continue;
        if (normalized(target.text) === normKey && (target.category ?? inferMemoryCategory(target.text)) === check.category) {
          continue;
        }
        snapshotOriginal(target);
        byText.delete(normalized(target.text));
        latest = Math.max(now(), latest + 1);
        const after = buildItem(
          { id: target.id, text: check.text, updatedAt: latest },
          { category: check.category, source: target.source ?? 'auto', pinned: target.pinned },
        );
        byId.set(after.id, after);
        byText.set(normKey, after);
        touchedIds.add(after.id);
        result.updated.push({ before: { ...target }, after });
        continue;
      }

      if (op.op === 'merge') {
        const uniqueIds = [...new Set(op.mergeIds)];
        const targets = uniqueIds.map(id => byId.get(id)).filter((item): item is PersonalMemory => !!item);
        if (targets.length < 2) continue;
        if (targets.some(item => item.pinned)) continue;
        if (options.mode === 'auto' && targets.some(item => item.source !== 'auto')) continue;
        const targetSet = new Set(targets.map(item => item.id));
        const collision = byText.get(normKey);
        if (collision && !targetSet.has(collision.id)) continue;

        for (const t of targets) {
          snapshotOriginal(t);
          byText.delete(normalized(t.text));
          byId.delete(t.id);
        }
        latest = Math.max(now(), latest + 1);
        const primary = targets[0];
        const after = buildItem(
          { id: primary.id, text: check.text, updatedAt: latest },
          { category: check.category, source: 'auto' },
        );
        byId.set(after.id, after);
        byText.set(normKey, after);
        touchedIds.add(after.id);
        result.merged.push({ before: targets.map(t => ({ ...t })), after });
      }
    }

    const changedCount = result.added.length + result.updated.length + result.merged.length + result.deleted.length;
    if (changedCount > 0) {
      await write([...byId.values()]);
      const shouldRecordUndo = options.recordUndo ?? options.mode === 'auto';
      if (shouldRecordUndo) {
        const afterStamps = [...touchedIds]
          .map(id => byId.get(id))
          .filter((item): item is PersonalMemory => !!item)
          .map(item => ({ id: item.id, updatedAt: item.updatedAt }));
        undoSnapshot = {
          id: crypto.randomUUID(),
          createdAt: now(),
          label: formatBatchLabel(result.added.length, result.updated.length, result.merged.length, result.deleted.length),
          restored: [...restoredMap.values()],
          createdIds: [...createdIds],
          afterStamps,
        };
        result.undoSnapshot = undoSnapshot;
        const committed = undoSnapshot;
        runAfterCommit(() => setLastAutoMemoryUndo(committed));
      }
    }
  });

  return result;
}

/** 一键撤销最近一次自动记忆更新（跳过已被用户手动编辑过的条目，防止误覆盖）。 */
export async function undoAutoMemoryBatch(
  snapshot?: AutoMemoryUndoSnapshot,
): Promise<{ undone: boolean; removedCount: number; restoredCount: number }> {
  const target = snapshot ?? lastAutoUndo;
  if (!target) return { undone: false, removedCount: 0, restoredCount: 0 };

  const stampMap = new Map(target.afterStamps.map(s => [s.id, s.updatedAt]));
  let removedCount = 0;
  let restoredCount = 0;

  await db.transaction('rw', db.settings, async () => {
    const items = await listPersonalMemories();
    const byId = new Map(items.map(item => [item.id, item]));
    const byText = new Map(items.map(item => [normalized(item.text), item]));

    // 1. 删除本批次新增且未被手动修改过的条目
    for (const id of target.createdIds) {
      const current = byId.get(id);
      if (!current) continue;
      if (stampMap.has(id) && current.updatedAt !== stampMap.get(id)) continue;
      byId.delete(id);
      byText.delete(normalized(current.text));
      removedCount++;
    }

    // 2. 恢复本批次更新/合并前的条目（未被用户手动修改过时）
    for (const prev of target.restored) {
      const current = byId.get(prev.id);
      if (current) {
        if (stampMap.has(prev.id) && current.updatedAt !== stampMap.get(prev.id)) continue;
        byText.delete(normalized(current.text));
      } else if (byId.size >= MEMORY_LIMIT) {
        continue;
      }
      const normKey = normalized(prev.text);
      const collision = byText.get(normKey);
      if (collision && collision.id !== prev.id) continue;
      byId.set(prev.id, { ...prev });
      byText.set(normKey, prev);
      restoredCount++;
    }

    if (removedCount > 0 || restoredCount > 0) {
      await write([...byId.values()]);
    }
  });

  if (lastAutoUndo?.id === target.id) setLastAutoMemoryUndo(undefined);
  return { undone: removedCount > 0 || restoredCount > 0, removedCount, restoredCount };
}

export async function deletePersonalMemory(previous: PersonalMemory): Promise<void> {
  const before = { ...previous };
  await db.transaction('rw', db.settings, async () => {
    const items = await listPersonalMemories();
    requireCurrent(items, before);
    await write(items.filter(item => item.id !== before.id));
  });
}

export async function clearPersonalMemories(expected?: readonly PersonalMemory[]): Promise<void> {
  const before = expected?.map(item => ({ ...item }));
  await db.transaction('rw', db.settings, async () => {
    if (before) {
      const current = await listPersonalMemories();
      if (before.length !== current.length) throw new Error(STALE);
      for (const item of current) requireCurrent(before, item);
    }
    await write([]);
  });
  setLastAutoMemoryUndo(undefined);
}
