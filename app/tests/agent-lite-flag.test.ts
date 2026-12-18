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
import { SETTING_DEFAULTS } from '../src/core/types';

beforeEach(async () => {
  await db.delete();
  await db.open();
});

it('不再注册实验开关，旧记录不随备份导入导出，快照保留本地数据', async () => {
  expect(SETTING_DEFAULTS).not.toHaveProperty(['life.agentLite']);
  const key = 'life.agentLite';
  await db.settings.put({key,value:false,updatedAt:1});
  const dump = sanitizeDumpForBackup(await exportAll());
  expect(dump.settings.some((row) => (row as {key?:string}).key === key)).toBe(false);
  const snapId = await createSnapshot('restore', '测试快照');
  await db.settings.put({key,value:true,updatedAt:2});
  await undoSnapshot(snapId);
  expect((await db.settings.get(key))?.value).toBe(false);
  dump.settings.push({key,value:true,updatedAt:1});
  await restoreAll(dump);
  expect(await db.settings.get(key)).toBeUndefined();
});
