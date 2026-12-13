import { db, now } from '../db';
import { reversesPreference } from '../memoryRecall';
import { getSetting } from './settingsRepo';
import { emitAfterCommit as emit } from './transactionEvents';

/** 手动与自动记忆只保存文字、标识及更新时间，不保存发送授权或会话上下文。 */
export interface PersonalMemory {
  id: string;
  text: string;
  updatedAt: number;
}

export const PERSONAL_MEMORY_KEY = 'life.personalMemories';
export const MEMORY_TEXT_LIMIT = 240;
const MEMORY_LIMIT = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STALE = '个人记忆已变化，请重新选择';
const INVALID = '个人记忆数据无效，请检查备份';

function validText(text: unknown): text is string {
  return typeof text === 'string' && text.length <= MEMORY_TEXT_LIMIT && text === text.trim()
    && /[^\s\u200b-\u200f]/u.test(text)
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text);
}

function normalized(text: string): string {
  return text.normalize('NFC').replace(/\s+/gu, ' ');
}

/** 恢复与日常读取共用严格检查，禁止把额外的授权或指令字段带入聊天。 */
export function validatePersonalMemories(value: unknown): asserts value is PersonalMemory[] {
  if (!Array.isArray(value) || value.length > MEMORY_LIMIT) throw new Error(INVALID);
  const ids = new Set<string>();
  const texts = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 3
      || typeof item.id !== 'string' || !UUID.test(item.id) || !validText(item.text)
      || !Number.isSafeInteger(item.updatedAt) || item.updatedAt < 1 || item.updatedAt > 8_640_000_000_000_000
      || ids.has(item.id) || texts.has(normalized(item.text))) throw new Error(INVALID);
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

function requireCurrent(items: PersonalMemory[], previous: PersonalMemory): void {
  if (!items.some(item => item.id === previous.id && item.text === previous.text
    && item.updatedAt === previous.updatedAt)) throw new Error(STALE);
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
export async function savePersonalMemory(text: string, previous?: PersonalMemory): Promise<PersonalMemory> {
  const clean = text.trim();
  if (!validText(clean)) throw new Error(`请输入 1 至 ${MEMORY_TEXT_LIMIT} 字的个人记忆`);
  const before = previous && { ...previous };
  return db.transaction('rw', db.settings, async () => {
    const items = await listPersonalMemories();
    if (before) requireCurrent(items, before);
    const rest = items.filter(item => item.id !== before?.id);
    if (rest.some(item => normalized(item.text) === normalized(clean))) throw new Error('已经记住这条内容了');
    if (rest.length >= MEMORY_LIMIT) throw new Error(`最多保存 ${MEMORY_LIMIT} 条记忆，请先整理已有内容`);
    const item = {
      id: before?.id ?? crypto.randomUUID(), text: clean,
      updatedAt: Math.max(now(), (items[0]?.updatedAt ?? 0) + 1),
    };
    await write([item, ...rest]);
    return item;
  });
}

/** 追加新原话。恢复此前被更正的偏好时复用原条目，只刷新时间，不增加条数。 */
export async function rememberAutomatically(texts: string[]): Promise<PersonalMemory[]> {
  const candidates = [...texts];
  return db.transaction('rw', db.settings, async () => {
    if (await getSetting('life.autoRemember') !== true) return [];
    const items = await listPersonalMemories();
    const byText = new Map(items.map(item => [normalized(item.text), item]));
    const changed: PersonalMemory[] = [];
    let latest = items[0]?.updatedAt ?? 0;
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const text = candidate.trim();
      if (!validText(text)) continue;
      const key = normalized(text);
      const previous = byText.get(key);
      if (previous ? !reversesPreference(previous, byText.values()) : byText.size >= MEMORY_LIMIT) continue;
      latest = Math.max(now(), latest + 1);
      const item = previous ? { ...previous, updatedAt: latest } : { id: crypto.randomUUID(), text, updatedAt: latest };
      byText.set(key, item);
      changed.push(item);
    }
    if (changed.length) await write([...byText.values()]);
    return changed;
  });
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
}
