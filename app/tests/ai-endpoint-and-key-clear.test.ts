import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { secretStore } from '../src/core/secretStore';
import { setSetting } from '../src/core/repo/settingsRepo';
import { getActiveAiConfig, setActiveAiKey, setAiBaseUrl, switchAiProvider, testAndSaveAiProvider } from '../src/core/repo/aiProviderRepo';
import { listAiModels, testAiConnection } from '../src/core/repo/aiRepo';

beforeEach(async () => {
  await db.delete();
  await db.open();
  await Promise.all([
    secretStore.remove('ai.apiKey'),
    secretStore.remove('ai.activeCredential'),
    secretStore.remove('ai.provider.deepseek'),
    secretStore.remove('ai.provider.openai'),
    secretStore.remove('ai.provider.custom'),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AI 端点 HTTPS / 禁重定向与清除密钥防复活', () => {
  it('setAiBaseUrl、testAiConnection 与 listAiModels 拒绝 http:// 及含凭据/参数的地址', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    await switchAiProvider('custom');
    for (const bad of [
      'http://api.example.invalid/v1',
      'https://user:pass@api.example.invalid/v1',
      'https://api.example.invalid/v1?key=1',
      'https://api.example.invalid/v1#frag',
    ]) {
      await expect(setAiBaseUrl(bad)).rejects.toThrow('HTTPS');
    }
    // 允许清空地址
    await expect(setAiBaseUrl('')).resolves.toBeUndefined();

    // 即便旧 settings 中残留 http:// 地址，请求前也必须拦截，不得发出网络请求
    await setSetting('ai.baseUrl', 'http://legacy.example.invalid/v1');
    await setSetting('ai.model', 'mock-model');
    await setActiveAiKey('sk-fictional-key');
    await expect(testAiConnection()).rejects.toThrow('HTTPS');
    await expect(listAiModels()).rejects.toThrow('HTTPS');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('testAiConnection 与 listAiModels 统一启用 redirect: error', async () => {
    const seen: RequestInit[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      seen.push(init ?? {});
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], data: [{ id: 'gpt-test' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    await switchAiProvider('openai');
    await setSetting('ai.model', 'gpt-test');
    await setActiveAiKey('sk-fictional-key');

    await listAiModels();
    await testAiConnection();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const init of seen) expect(init.redirect).toBe('error');
  });

  it('使用 secretStore（如 Android Keystore）时清除 API Key 后切换平台再切回不会复活旧密钥', async () => {
    await switchAiProvider('deepseek');
    await setSetting('ai.model', 'deepseek-chat');
    await setActiveAiKey('sk-deepseek-real');
    await testAndSaveAiProvider(async () => 'ok');

    // 清空当前平台密钥
    await setActiveAiKey('');
    expect((await getActiveAiConfig()).apiKey).toBe('');

    // 切换到另一平台再切回，已清除的密钥绝不能复活
    await switchAiProvider('openai');
    await switchAiProvider('deepseek');
    expect((await getActiveAiConfig()).apiKey).toBe('');
  });
});
