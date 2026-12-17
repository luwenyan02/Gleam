import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../src/core/db';
import {
  createSnapshot,
  exportAll,
  restoreAll,
  sanitizeDumpForBackup,
  undoSnapshot,
} from '../src/core/repo/backupRepo';
import { getSetting, setSetting } from '../src/core/repo/settingsRepo';

beforeEach(async () => {
  await db.delete();
  await db.open();
});

it('life.agentLite 默认关闭且可在本机持久化切换', async () => {
  expect(await getSetting('life.agentLite')).toBe(false);
  await setSetting('life.agentLite', true);
  expect(await getSetting('life.agentLite')).toBe(true);
});

it('备份脱敏导出不包含 life.agentLite，外部恢复不开启且本机快照恢复保留状态', async () => {
  await setSetting('life.agentLite', true);
  const dump = await exportAll();
  const sanitized = sanitizeDumpForBackup(dump);
  expect(sanitized.settings.some((row) => (row as { key?: string }).key === 'life.agentLite')).toBe(false);

  const snapId = await createSnapshot('restore', '测试快照');
  await setSetting('life.agentLite', false);
  await undoSnapshot(snapId);
  expect(await getSetting('life.agentLite')).toBe(true);

  const externalDump = sanitizeDumpForBackup(await exportAll());
  externalDump.settings.push({ key: 'life.agentLite', value: true, updatedAt: 1 });
  await restoreAll(externalDump);
  expect(await getSetting('life.agentLite')).toBe(false);
});
