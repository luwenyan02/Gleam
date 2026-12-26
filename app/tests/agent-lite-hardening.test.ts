import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { addLifeNote, updateLifeNote } from '../src/core/repo/lifeRepo';
import { setSetting } from '../src/core/repo/settingsRepo';
import { secretStore } from '../src/core/secretStore';
import { nativeToolEndpoint, setNativeTools } from '../src/core/aiChatOptions';
import { getGrantedLiteSources, resetLiteSession, runLiteTask } from '../src/core/agentLite/runLiteTask';
import { runLiteLoop } from '../src/core/agentLite/loop';
import { fetchAiStream } from '../src/core/aiStreamTransport';
import { requestToolTurn, ToolSupportError } from '../src/core/repo/aiRepo';

const nativeMock = vi.hoisted(() => ({ native: false, start: vi.fn(), read: vi.fn(), cancel: vi.fn() }));
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => nativeMock.native, getPlatform: () => 'android' },
  registerPlugin: () => nativeMock,
}));

const destination = { baseUrl: 'https://agent-hardening.example.invalid/v1', model: 'mock-tool-model' };

beforeEach(async () => {
  await db.delete();
  await db.open();
  vi.clearAllMocks();
  nativeMock.native = false;
  resetLiteSession('chat:dup-id');
  setNativeTools(destination, true);
  await setSetting('ai.baseUrl', destination.baseUrl);
  await setSetting('ai.model', destination.model);
  await setSetting('ai.providerId', 'custom');
  await secretStore.set('ai.apiKey', 'sk-synthetic');
  await secretStore.set('ai.activeCredential', JSON.stringify({ providerId: 'custom', baseUrl: destination.baseUrl, apiKey: 'sk-synthetic' }));
});

afterEach(() => {
  resetLiteSession('chat:dup-id');
  vi.restoreAllMocks();
});

describe('agent-lite 隐私复核与 Android 工具降级加固', () => {
  it('跨步重复的 tool_call.id 不会覆盖先前的日记 verify 钩子，日记设为排除后正确失效并撤回授权', async () => {
    const noteId = await addLifeNote({
      kind: 'diary',
      title: '虚构海边日记',
      body: '在虚构海边散步喝咖啡。',
      occurredAt: new Date(2026, 8, 10, 12).getTime(),
    });
    const sessionKey = 'chat:dup-id';
    let step = 0;
    const seenMessages: unknown[][] = [];

    const requestFn = async (_dest: unknown, req: { messages: unknown[]; tools: unknown[] }) => {
      seenMessages.push(structuredClone(req.messages));
      step += 1;
      if (step === 1) {
        return {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'query_life', arguments: JSON.stringify({ from: '2026-09-01', to: '2026-09-12', terms: ['海边'], sources: ['diary'] }) } }],
        };
      }
      if (step === 2) {
        // 故意复用与第 1 步完全相同的 call_1
        return {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'draft_action', arguments: JSON.stringify({ kind: 'plan', title: '整理海边照片' }) } }],
        };
      }
      if (step === 3) {
        return { role: 'assistant', content: '已查到虚构海边日记并起草安排。' };
      }
      return { role: 'assistant', content: '好的，不再使用已排除的日记。' };
    };

    const confirm = vi.fn(async () => 'yes' as const);
    await runLiteTask({
      sessionKey,
      turnCursor: 0,
      question: '查一下海边日记并建个待办',
      today: '2026-09-12',
      destination,
      signal: new AbortController().signal,
      check: async () => {},
      confirm,
      requestFn,
    });
    expect(getGrantedLiteSources(sessionKey, destination)).toContain('diary');

    // 用户将日记标记为排除 AI
    await updateLifeNote(noteId, { aiExcluded: true });

    // 第二轮发起请求前，revalidate 必须检测到日记失效，替换旧观察为 stale 并撤回 diary 授权
    await runLiteTask({
      sessionKey,
      turnCursor: 2,
      question: '刚才那篇日记还提到什么？',
      today: '2026-09-12',
      destination,
      signal: new AbortController().signal,
      check: async () => {},
      confirm,
      requestFn,
    });

    expect(getGrantedLiteSources(sessionKey, destination)).not.toContain('diary');
    expect(JSON.stringify(seenMessages[2])).toContain('step2_call_1');
    const secondTurnPrompt = JSON.stringify(seenMessages[3]);
    expect(secondTurnPrompt).not.toContain('在虚构海边散步喝咖啡');
    expect(secondTurnPrompt).not.toContain('"role":"tool"');
    expect(secondTurnPrompt).toContain('原回复内容已移除');
  });

  it('Android 原生流式接口返回 toolsUnsupported=true 时，requestToolTurn 识别为不支持工具并记住降级', async () => {
    nativeMock.native = true;
    nativeMock.start.mockResolvedValue({ status: 400, contentType: 'application/json', toolsUnsupported: true });
    nativeMock.cancel.mockResolvedValue({});

    const res = await fetchAiStream(`${destination.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-synthetic', 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{"model":"mock-tool-model","tools":[]}',
    });
    expect(res.headers.get('X-Gleam-Tools-Unsupported')).toBe('1');

    let caught: unknown;
    try {
      await requestToolTurn(destination, {
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'query_ledger', parameters: { type: 'object' } } }],
        signal: new AbortController().signal,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ToolSupportError);
    expect((caught as ToolSupportError).unsupported).toBe(true);
    expect(nativeToolEndpoint(destination.baseUrl, destination.model)).toBeUndefined();
  });

  it('runLiteLoop 传入已中止的 signal 时不产生未捕获 Promise 拒绝', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const ac = new AbortController();
      ac.abort(new Error('already-aborted'));
      const res = await runLiteLoop({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: ac.signal,
        authorize: async () => true,
        request: async () => ({ role: 'assistant', content: 'never' }),
      });
      expect(res.status).toBe('stopped');
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
