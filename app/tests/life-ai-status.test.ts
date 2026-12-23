import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { secretStore } from '../src/core/secretStore';
import { setActiveAiKey, setAiBaseUrl } from '../src/core/repo/aiProviderRepo';
import { exportAll, restoreAll } from '../src/core/repo/backupRepo';
import { getLifeAiStatus, requireLifeAiConfig } from '../src/core/repo/lifeAiStatus';
import { putLifeDraft } from '../src/core/repo/lifeDraftRepo';
import { consolidateExistingMemories, organizeMemoriesFromHistory, recordTurnAndMaybeAutoSync, resetMemorySyncState } from '../src/core/repo/memoryExtractor';
import { listPersonalMemories, savePersonalMemory } from '../src/core/repo/personalMemoryRepo';
import { getSetting, setSetting } from '../src/core/repo/settingsRepo';

const destination = { baseUrl: 'https://synthetic.invalid/v1', model: 'test-model' };
const auto = ['life.autoRemember', 'life.autoDiary', 'life.autoRecall'] as const;
const response = () => new Response(JSON.stringify({
  choices: [{ message: { content: '{"ops":[]}' }, finish_reason: 'stop' }],
}), { status: 200 });

async function seed() {
  await putLifeDraft({
    key: 'chat:history', title: '', body: '', occurredAt: 1000, chatUpdatedAt: 2000,
    aiExcluded: false, photos: [], existingPhotoRefs: [],
    messages: [{ role: 'user', content: '我平时喜欢吃清淡的菜。' }, { role: 'assistant', content: '好的。' }],
  });
  await savePersonalMemory('出行喜欢坐火车');
  await savePersonalMemory('咖啡不加糖');
}

beforeEach(async () => {
  await db.delete(); await db.open();
  resetMemorySyncState();
  vi.stubGlobal('fetch', vi.fn(async () => response()));
  await setAiBaseUrl(destination.baseUrl);
  await setSetting('ai.model', destination.model);
  await setActiveAiKey('synthetic-key');
  await setSetting('life.aiEnabled', false);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await secretStore.remove('ai.apiKey');
  await secretStore.remove('ai.activeCredential');
});

it('备份还原始终关闭生活 AI，浏览、后台提炼或无材料时不自行开启', async () => {
  await setSetting('life.aiEnabled', true);
  await restoreAll(await exportAll());
  expect(await getLifeAiStatus()).toEqual({ kind: 'disabled', destination });
  const confirmEnable = vi.fn(async () => true);
  await organizeMemoriesFromHistory({ confirmEnable });
  await consolidateExistingMemories({ confirmEnable });
  await recordTurnAndMaybeAutoSync({ text: '我现在常住杭州，平时骑车上班。', at: Date.now(), minTurns: 1 });
  expect(confirmEnable).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(await getSetting('life.aiEnabled')).toBe(false);
});

it.each([organizeMemoriesFromHistory, consolidateExistingMemories])('%s 在原页启用后只发一次，当次预览不自动写入也不改自动设置', async review => {
  await seed();
  for (const key of auto) await setSetting(key, false);
  const before = await listPersonalMemories();
  const confirmEnable = vi.fn(async () => false);
  expect(await review({ confirmEnable })).toMatchObject({ mode: 'local', note: '生活 AI 已关闭' });
  expect(confirmEnable).toHaveBeenCalledWith(destination);
  expect(fetch).not.toHaveBeenCalled();
  expect(await getSetting('life.aiEnabled')).toBe(false);
  confirmEnable.mockResolvedValue(true);
  expect((await review({ confirmEnable })).mode).toBe('ai');
  expect(fetch).toHaveBeenCalledOnce();
  expect(await requireLifeAiConfig()).toEqual({ kind: 'ready', destination });
  expect(await listPersonalMemories()).toEqual(before);
  for (const key of auto) expect(await getSetting(key)).toBe(false);
  expect((await review({ confirmEnable })).mode).toBe('ai');
  expect(confirmEnable).toHaveBeenCalledTimes(2);
});

it('缺接口、缺密钥或当前密钥绑定失配时可前往配置，不弹启用框', async () => {
  await seed();
  const confirmEnable = vi.fn();
  await setSetting('ai.model', '');
  expect(await organizeMemoriesFromHistory({ confirmEnable })).toMatchObject({ mode: 'local', configureAi: true, note: '请先配置 AI 接口和模型' });
  await setSetting('ai.model', destination.model);
  await setSetting('ai.baseUrl', 'https://other.invalid');
  expect((await getLifeAiStatus()).kind).toBe('key');
  await setSetting('ai.baseUrl', destination.baseUrl);
  await setActiveAiKey('');
  expect(await consolidateExistingMemories({ confirmEnable })).toMatchObject({ mode: 'local', configureAi: true, note: '当前 AI 接口缺少密钥' });
  expect(confirmEnable).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('密钥读取失败不泄露异常内容、不清空配置，下次重试恢复', async () => {
  await seed();
  await setSetting('life.aiEnabled', true);
  vi.spyOn(secretStore, 'get').mockRejectedValueOnce(new Error('synthetic-private-error'));
  const result = await organizeMemoriesFromHistory();
  expect(result).toMatchObject({ mode: 'local', configureAi: false, note: '暂时无法读取 AI 配置或密钥，请重试' });
  expect(JSON.stringify(result)).not.toContain('synthetic-private-error');
  expect(fetch).not.toHaveBeenCalled();
  expect((await organizeMemoriesFromHistory()).mode).toBe('ai');
  expect(fetch).toHaveBeenCalledOnce();
});

it('确认期间切换模型或离开页面，不启用、不发送', async () => {
  await seed();
  const confirmEnable = async () => { await setSetting('ai.model', 'another'); return true; };
  expect((await organizeMemoriesFromHistory({ confirmEnable })).mode).toBe('local');
  const controller = new AbortController();
  await expect(consolidateExistingMemories({
    signal: controller.signal, confirmEnable: async () => { controller.abort(); return true; },
  })).rejects.toMatchObject({ name: 'AbortError' });
  expect(await getSetting('life.aiEnabled')).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it('模型调用失败或中途撤回权限时只展示本机结果，保留重试入口', async () => {
  await seed();
  await setSetting('life.aiEnabled', true);
  vi.mocked(fetch).mockRejectedValueOnce(new Error('private provider response'));
  expect(await organizeMemoriesFromHistory()).toMatchObject({ mode: 'local', note: 'AI 整理未完成，可稍后重试' });
  vi.mocked(fetch).mockImplementationOnce(async () => {
    await setSetting('life.aiEnabled', false);
    return response();
  });
  expect((await consolidateExistingMemories()).mode).toBe('local');
  expect(await getSetting('life.aiEnabled')).toBe(false);
});
