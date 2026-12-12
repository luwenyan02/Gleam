import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { on } from '../src/core/store';
import { getAllSettings, getSetting, setSetting } from '../src/core/repo/settingsRepo';
import {
  assertPersonalMemoryFresh, clearPersonalMemories, deletePersonalMemory,
  listPersonalMemories, MEMORY_TEXT_LIMIT, PERSONAL_MEMORY_KEY, rememberAutomatically, savePersonalMemory,
} from '../src/core/repo/personalMemoryRepo';
import {
  countDump, createSnapshot, exportAll, restoreAll, sanitizeDumpForBackup, undoSnapshot,
} from '../src/core/repo/backupRepo';
import { APP_VERSION, buildSkbak, parseSkbak, SKBAK_SCHEMA_VERSION, sniffEncrypted } from '../src/features/backup/skbak';

beforeEach(async () => { await db.delete(); await db.open(); });
afterEach(() => vi.restoreAllMocks());

it('手动写入只在本机保存文字，不广播内容，不改会话或授权，也不混入通用设置', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('不应联网'));
  const changed = vi.fn();
  const off = on('settings-changed', changed);
  try {
    const first = await savePersonalMemory('  我喜欢在河边散步  ');
    const second = await savePersonalMemory('我喜欢看云');
    expect(first.text).toBe('我喜欢在河边散步');
    expect(await listPersonalMemories()).toEqual([second, first]);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(changed.mock.calls)).not.toContain(first.text);
    expect(JSON.stringify(await getAllSettings())).not.toContain(first.text);
    expect(await db.lifeNotes.count()).toBe(0);
    expect(await db.lifeDrafts.count()).toBe(0);
    expect(await getSetting('life.aiEnabled')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  } finally { off(); }
});

it('校验空白、不可见控制字符与长度，不截断原文', async () => {
  for (const value of ['  ', '\u200b', '散步\u0000看云', '字'.repeat(MEMORY_TEXT_LIMIT + 1)]) {
    await expect(savePersonalMemory(value)).rejects.toThrow();
  }
  const text = '字'.repeat(MEMORY_TEXT_LIMIT);
  expect((await savePersonalMemory(text)).text).toBe(text);
  expect(await listPersonalMemories()).toHaveLength(1);
});

it('并发重复保存只成功一次，不同记忆不能改成相同内容', async () => {
  const results = await Promise.allSettled([savePersonalMemory('去 看云'), savePersonalMemory(' 去   看云 ')]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  const second = await savePersonalMemory('散步');
  await expect(savePersonalMemory('去 看云', second)).rejects.toThrow(/已.*记/);
  expect(await listPersonalMemories()).toHaveLength(2);
});

it('默认自动记住本轮有效内容，跳过非法、重复、超长条目，并保留手动记忆', async () => {
  const original = await savePersonalMemory('去 看云');
  const changed = vi.fn();
  const off = on('settings-changed', changed);
  try {
    const added = await rememberAutomatically([
      ' 去   看云 ', ' 散步 ', '散步', '字'.repeat(MEMORY_TEXT_LIMIT + 1),
      '   ', '\u200b', '看\u0000云', null as unknown as string, 'Café', 'Cafe\u0301',
    ]);
    expect(added.map(item => item.text)).toEqual(['散步', 'Café']);
    expect(await listPersonalMemories()).toEqual([added[1], added[0], original]);
    expect(await rememberAutomatically(['散步'])).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(changed.mock.calls)).not.toContain('散步');
    expect(await getSetting('life.aiEnabled')).toBe(false);
  } finally { off(); }
});

it('自动写入受设置事务约束，关闭或开关值异常时跳过，手动编辑仍有效', async () => {
  const entry = await savePersonalMemory('午后');
  await db.transaction('rw', db.settings, async () => {
    await setSetting('life.autoRemember', false);
    expect(await rememberAutomatically(['未授权的自动写入'])).toEqual([]);
    await savePersonalMemory('午后散步', entry);
  });
  await db.settings.put({ key: 'life.autoRemember', value: 'false', updatedAt: 1 });
  expect(await rememberAutomatically(['畸形设置'])).toEqual([]);
  expect((await listPersonalMemories()).map(item => item.text)).toEqual(['午后散步']);
});

it('并发自动写入不会覆盖或超限，单次写入整体回滚', async () => {
  const original = await savePersonalMemory('保留条目');
  await expect(db.transaction('rw', db.settings, async () => {
    await rememberAutomatically(['清晨看山', '夜里看星']);
    throw new Error('模拟中止');
  })).rejects.toThrow('模拟中止');
  expect(await listPersonalMemories()).toEqual([original]);
  const inputs = Array.from({ length: 105 }, (_, i) => '片段 ' + i);
  const added = await Promise.all([rememberAutomatically(inputs), rememberAutomatically(inputs)]);
  expect(added.flat()).toHaveLength(99);
  expect(await rememberAutomatically(['额外片段'])).toEqual([]);
  const current = await listPersonalMemories();
  expect(current).toHaveLength(100);
  expect(current).toContainEqual(original);
  expect(new Set(current.map(item => item.text)).size).toBe(100);
});

it('同一毫秒内的多次编辑也会使旧快照过期，不能据此发送、改写、删除或清空', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(10_000);
  const saved = await savePersonalMemory('小路');
  const current = await savePersonalMemory('林间小路', saved);
  expect(current.id).toBe(saved.id);
  expect(current.updatedAt).toBeGreaterThan(saved.updatedAt);
  await assertPersonalMemoryFresh(current);
  await expect(assertPersonalMemoryFresh(saved)).rejects.toThrow(/已变化/);
  await expect(assertPersonalMemoryFresh({ ...current, text: '已被替换的正文' })).rejects.toThrow(/已变化/);
  await expect(savePersonalMemory('旧页编辑', saved)).rejects.toThrow(/已变化/);
  await expect(deletePersonalMemory(saved)).rejects.toThrow(/已变化/);
  await expect(clearPersonalMemories([saved])).rejects.toThrow(/已变化/);
  const more = await savePersonalMemory('晚霞');
  await expect(clearPersonalMemories([current])).rejects.toThrow(/已变化/);
  await deletePersonalMemory(current);
  await expect(assertPersonalMemoryFresh(current)).rejects.toThrow(/已变化/);
  expect(await listPersonalMemories()).toEqual([more]);
});

it('达到 100 条时拒绝新增但允许编辑，清空仅影响个人记忆', async () => {
  await setSetting('life.aiEnabled', true);
  for (let i = 0; i < 100; i++) await savePersonalMemory('虚构片段' + i);
  await expect(savePersonalMemory('额外片段')).rejects.toThrow(/100/);
  await savePersonalMemory('修订片段', (await listPersonalMemories())[0]);
  expect((await listPersonalMemories())[0].text).toBe('修订片段');
  await clearPersonalMemories(await listPersonalMemories());
  expect(await listPersonalMemories()).toEqual([]);
  expect(await db.settings.get(PERSONAL_MEMORY_KEY)).toBeUndefined();
  expect(await getSetting('life.aiEnabled')).toBe(true);
});

it('读写事务回滚后保留原值，不误报修改成功', async () => {
  const previous = await savePersonalMemory('散步');
  const changed = vi.fn();
  const off = on('settings-changed', changed);
  try {
    await expect(db.transaction('rw', db.settings, async () => {
      await deletePersonalMemory(previous);
      throw new Error('模拟中止');
    })).rejects.toThrow('模拟中止');
    expect(await listPersonalMemories()).toEqual([previous]);
    expect(changed).not.toHaveBeenCalled();
  } finally { off(); }
});

it('明文备份排除记忆且清单计数匹配，加密备份可恢复记忆并重置 AI 授权', async () => {
  const entry = await savePersonalMemory('我喜欢河畔的樱花');
  const [added] = await rememberAutomatically(['傍晚散步']);
  await setSetting('life.aiEnabled', true);
  const switches = ['life.autoRemember', 'life.autoDiary', 'life.autoRecall'] as const;
  for (const key of switches) await setSetting(key, false);
  const dump = sanitizeDumpForBackup(await exportAll());
  const bytes = await (await buildSkbak(dump)).arrayBuffer();
  const archive = await JSZip.loadAsync(bytes);
  const data = await archive.file('data.json')!.async('text');
  expect(data).not.toContain(entry.text);
  expect(data).not.toContain(added.text);
  const plain = await parseSkbak(bytes);
  expect(JSON.stringify(plain.dump)).not.toContain(entry.text);
  expect(plain.memoryCount).toBe(0);
  expect(plain.manifest.counts.settings).toBe(dump.settings.length - 1);
  const encrypted = await (await buildSkbak(dump, '虚构口令')).arrayBuffer();
  expect(sniffEncrypted(encrypted)).toBe(true);
  const parsed = await parseSkbak(encrypted, '虚构口令');
  expect(parsed.memoryCount).toBe(2);
  await restoreAll(plain.dump);
  expect(await listPersonalMemories()).toEqual([]);
  for (const key of switches) expect(await getSetting(key)).toBe(false);
  for (const key of switches) await setSetting(key, true);
  await restoreAll(parsed.dump);
  expect(await listPersonalMemories()).toEqual([added, entry]);
  for (const key of switches) expect(await getSetting(key)).toBe(false);
  expect(await getSetting('life.aiEnabled')).toBe(false);
});

it('明文包即使夹带格式正确的个人记忆且重算校验值，也不接受该记忆', async () => {
  const memory = await savePersonalMemory('河边的绿树');
  const dump = await exportAll();
  const data = JSON.stringify(dump);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  const checksum = [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const zip = new JSZip();
  zip.file('data.json', data);
  zip.file('manifest.json', JSON.stringify({
    app: '拾光', appVersion: APP_VERSION, schemaVersion: SKBAK_SCHEMA_VERSION, generatedAt: 1, counts: countDump(dump), checksum,
  }));
  const parsed = await parseSkbak(await zip.generateAsync({ type: 'arraybuffer' }), '口令不能使明文有效');
  expect(parsed.memoryCount).toBe(0);
  expect(JSON.stringify(parsed.dump)).not.toContain(memory.text);
});

it('恢复前本机快照可撤销记忆替换，生活 AI 授权不跟随恢复', async () => {
  const entry = await savePersonalMemory('周末看云');
  await setSetting('life.aiEnabled', true);
  const snapshot = await createSnapshot('restore', '虚构备份');
  await clearPersonalMemories();
  await undoSnapshot(snapshot);
  expect(await listPersonalMemories()).toEqual([entry]);
  expect(await getSetting('life.aiEnabled')).toBe(false);
});

it('畸形、重复或夹带授权的备份记忆不会被读取或用作会话素材', async () => {
  const entry = await savePersonalMemory('河畔');
  for (const value of [
    {}, [null], [entry, entry], [{ ...entry, consent: true }], [{ ...entry, id: ' ' }],
    [{ ...entry, updatedAt: NaN }], [{ ...entry, text: '字'.repeat(MEMORY_TEXT_LIMIT + 1) }],
  ]) {
    await db.settings.put({ key: PERSONAL_MEMORY_KEY, value, updatedAt: 1 });
    await expect(listPersonalMemories()).rejects.toThrow(/记忆/);
    await expect(assertPersonalMemoryFresh(entry)).rejects.toThrow(/记忆/);
  }
  await clearPersonalMemories();
  expect(await listPersonalMemories()).toEqual([]);
});

it('加密包中的重复记忆键或伪造授权须在替换本机数据前拒绝', async () => {
  const memory = await savePersonalMemory('虚构偏好');
  const dump = await exportAll();
  const row = { key: PERSONAL_MEMORY_KEY, value: [memory], updatedAt: 1 };
  for (const settings of [[row, row], [{ ...row, value: [{ ...memory, authorized: true }] }]]) {
    const damaged = await buildSkbak({ ...dump, settings }, '虚构口令');
    await expect(parseSkbak(await damaged.arrayBuffer(), '虚构口令')).rejects.toThrow(/记忆/);
  }
  expect(await listPersonalMemories()).toEqual([memory]);
});

it('拒绝用非布尔值冒充自动记忆、写日记或带入开关的备份包', async () => {
  const dump = await exportAll();
  for (const key of ['life.autoRemember', 'life.autoDiary', 'life.autoRecall']) {
    const damaged = await buildSkbak({ ...dump, settings: [{ key, value: 'false', updatedAt: 1 }] });
    await expect(parseSkbak(await damaged.arrayBuffer())).rejects.toThrow(/设置/);
  }
});
