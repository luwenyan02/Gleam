import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { setSetting } from '../src/core/repo/settingsRepo';
import { db } from '../src/core/db';
import { on } from '../src/core/store';
import { secretStore } from '../src/core/secretStore';
import { addAiPendingItems, AiConfigError, claimAiPendingItem, listAiPendingItems, resetStuckRecognizing } from '../src/core/repo/aiRepo';

it('缺配置时素材保持待识别，补齐后并发领取只有一次成功', async () => {
  await db.delete(); await db.open();
  const item = { tempId: 'fixture', status: 'pending', source: 'share', createdAt: 1, attachmentId: 1 } as const;
  await setSetting('ai.baseUrl', 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  await setSetting('ai.model', 'qwen4-max');
  await addAiPendingItems([item]);
  await expect(claimAiPendingItem(item.tempId)).rejects.toThrow(AiConfigError);
  expect(await listAiPendingItems()).toEqual([item]);
  await secretStore.set('ai.apiKey', 'synthetic-only');
  try {
    expect(await claimAiPendingItem('removed')).toBe(false);
    const claims = await Promise.all([claimAiPendingItem(item.tempId), claimAiPendingItem(item.tempId)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await listAiPendingItems()).toEqual([{ ...item, status: 'recognizing' }]);
  } finally { await secretStore.remove('ai.apiKey'); }
});

it('resetStuckRecognizing 无卡死条目时不写库也不广播 settings-changed', async () => {
  await db.delete(); await db.open();
  let broadcasts = 0;
  const off = on('settings-changed', () => { broadcasts++; });
  try {
    expect(await resetStuckRecognizing()).toBe(0);
    expect(broadcasts).toBe(0);

    await addAiPendingItems([{ tempId: 'stuck', status: 'recognizing', source: 'paste', createdAt: 1 }]);
    broadcasts = 0;
    expect(await resetStuckRecognizing()).toBe(1);
    expect(broadcasts).toBe(1);
    expect((await listAiPendingItems())[0]?.status).toBe('pending');
    expect(await resetStuckRecognizing()).toBe(0);
    expect(broadcasts).toBe(1);
  } finally {
    off();
  }
});
