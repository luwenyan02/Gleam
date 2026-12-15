import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { secretStore } from '../src/core/secretStore';
import { setSetting } from '../src/core/repo/settingsRepo';
import { requestAiChat, testAiConnection } from '../src/core/repo/aiRepo';

const CONFIG = {
  providerId: 'dashscope',
  baseUrl: 'https://fixture-bailian.invalid/compatible-mode/v1',
  model: 'deepseek-v4.1-flash-1214',
  apiKey: 'fixture-synthetic-key-do-not-echo',
  threshold: 90,
};

const SENTINEL = 'SYNTHETIC_ECHOED_CREDENTIAL_987654';

function jsonError(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(async () => {
  await db.delete();
  await db.open();
  await secretStore.remove('ai.activeCredential');
  await setSetting('ai.providerId', '');
  await setSetting('ai.baseUrl', CONFIG.baseUrl);
  await setSetting('ai.model', CONFIG.model);
  await secretStore.set('ai.apiKey', CONFIG.apiKey);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('测试连接诊断错误提示', () => {
  it('HTTP 401 明确提示密钥无效，且不回显响应正文或输出控制台告警', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonError(401, { error: { code: 'invalid_api_key', message: `Incorrect key ${SENTINEL} ${CONFIG.apiKey}` } }),
    ));
    const err = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('401');
    expect(err.message).toContain('API Key');
    expect(err.message).not.toContain(SENTINEL);
    expect(err.message).not.toContain(CONFIG.apiKey);
    expect(warn).not.toHaveBeenCalled();
  });

  it('HTTP 403 区分百炼免费额度用完即停、欠费、业务空间权限、模型未授权与通用拒绝', async () => {
    const cases: Array<[unknown, string[]]> = [
      [{ error: { code: 'AllocationQuota.FreeTierOnly', message: `Free tier exhausted ${SENTINEL}` } }, ['403', '免费额度', '用完即停']],
      [{ code: 'Arrearage', message: `Account in arrears ${SENTINEL}` }, ['403', '余额', '欠费']],
      [{ error: { code: 'Workspace.AccessDenied', message: `Denied workspace ${SENTINEL}` } }, ['403', '业务空间']],
      [{ error: { code: 'Model.AccessDenied', message: `No model access ${SENTINEL}` } }, ['403', '无权调用']],
      [{ error: { code: 'UnknownVendorCode_XYZ', message: `Secret ${SENTINEL}` } }, ['403', '模型未授权', '免费额度']],
    ];
    for (const [body, keywords] of cases) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonError(403, body)));
      const err = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
      for (const word of keywords) expect(err.message).toContain(word);
      expect(err.message).not.toContain(SENTINEL);
      expect(err.message).not.toContain('UnknownVendorCode_XYZ');
      expect(err.message).not.toContain(CONFIG.apiKey);
    }
  });

  it('HTTP 404 区分模型不可用与地址不可用', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonError(404, { error: { code: 'model_not_found', message: `missing ${SENTINEL}` } }),
    ));
    const modelErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(modelErr.message).toContain('404');
    expect(modelErr.message).toContain('模型');
    expect(modelErr.message).not.toContain(SENTINEL);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(`Not Found ${SENTINEL}`, { status: 404 })));
    const genericErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(genericErr.message).toContain('404');
    expect(genericErr.message).toContain('模型');
    expect(genericErr.message).toContain('API 地址');
    expect(genericErr.message).not.toContain(SENTINEL);
  });

  it('HTTP 400 区分参数不兼容、模型不受支持及免费额度用完即停', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonError(400, { error: { code: 'unsupported_parameter', message: `temperature unsupported ${SENTINEL}` } }),
    ));
    const paramErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(paramErr.message).toContain('400');
    expect(paramErr.message).toContain('参数');
    expect(paramErr.message).not.toContain(SENTINEL);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonError(400, { error: { code: 'model_not_found', message: SENTINEL } }),
    ));
    const modelErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(modelErr.message).toContain('400');
    expect(modelErr.message).toContain('模型');
    expect(modelErr.message).not.toContain(SENTINEL);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonError(400, { code: 'AllocationQuota.FreeTierOnly', message: SENTINEL }),
    ));
    const quotaErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(quotaErr.message).toContain('400');
    expect(quotaErr.message).toContain('免费额度');
    expect(quotaErr.message).not.toContain(SENTINEL);
  });

  it('HTTP 429 区分限流与配额不足，402 与 5xx 给出明确状态码提示', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonError(429, { error: { code: 'rate_limit_exceeded', message: SENTINEL } }),
    ));
    const rateErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(rateErr.message).toContain('429');
    expect(rateErr.message).toContain('限流');
    expect(rateErr.message).not.toContain(SENTINEL);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonError(429, { error: { code: 'insufficient_quota', message: SENTINEL } }),
    ));
    const quotaErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(quotaErr.message).toContain('429');
    expect(quotaErr.message).toContain('配额');
    expect(quotaErr.message).not.toContain(SENTINEL);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(SENTINEL, { status: 402 })));
    const balErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(balErr.message).toContain('402');
    expect(balErr.message).toContain('余额');
    expect(balErr.message).not.toContain(SENTINEL);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(SENTINEL, { status: 503 })));
    const srvErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(srvErr.message).toContain('503');
    expect(srvErr.message).not.toContain(SENTINEL);
  });

  it('超大或非 JSON 错误响应与底层网络异常均安全兜底，绝不泄露密钥或敏感正文', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hugeBody = `<html>${'x'.repeat(20_000)}${SENTINEL}${CONFIG.apiKey}</html>`;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(hugeBody, { status: 403 })));
    const hugeErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(hugeErr.message).toContain('403');
    expect(hugeErr.message).not.toContain(SENTINEL);
    expect(hugeErr.message).not.toContain(CONFIG.apiKey);

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError(`Failed to fetch ${CONFIG.baseUrl} ${SENTINEL}`)));
    const netErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(netErr.message).toContain('网络连接失败');
    expect(netErr.message).not.toContain(SENTINEL);
    expect(netErr.message).not.toContain(CONFIG.baseUrl);

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`Unexpected bridge leak ${CONFIG.apiKey} ${SENTINEL}`)));
    const rawErr = await testAiConnection(CONFIG).catch((e: unknown) => e as Error);
    expect(rawErr.message).toContain('连接失败');
    expect(rawErr.message).not.toContain(SENTINEL);
    expect(rawErr.message).not.toContain(CONFIG.apiKey);
    expect(warn).not.toHaveBeenCalled();
  });

  it('privateContent=true 的生活 AI 请求仍不读取错误响应正文并保持原隐私文案', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const [status, expected] of [
      [401, '生活 AI 配置不可用，请检查设置'],
      [403, '生活 AI 配置不可用，请检查设置'],
      [400, '生活 AI 暂时不可用，请稍后重试'],
      [404, '生活 AI 暂时不可用，请稍后重试'],
      [429, '生活 AI 暂时不可用，请稍后重试'],
    ] as const) {
      const response = jsonError(status, { error: { code: 'AllocationQuota.FreeTierOnly', message: SENTINEL } });
      const readText = vi.spyOn(response, 'text');
      const readJson = vi.spyOn(response, 'json');
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
      await expect(requestAiChat({
        messages: [{ role: 'user', content: '合成日记内容' }],
        privateContent: true,
      })).rejects.toThrow(expected);
      expect(readText).not.toHaveBeenCalled();
      expect(readJson).not.toHaveBeenCalled();
    }
    expect(warn).not.toHaveBeenCalled();
  });
});
