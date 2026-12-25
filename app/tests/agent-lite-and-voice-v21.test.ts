import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { addAccount } from '../src/core/repo/accountRepo';
import { addCategory } from '../src/core/repo/categoryRepo';
import { addEntry } from '../src/core/repo/entryRepo';
import { setSetting } from '../src/core/repo/settingsRepo';
import { setActiveAiKey } from '../src/core/repo/aiProviderRepo';
import { savePersonalMemory, deletePersonalMemory } from '../src/core/repo/personalMemoryRepo';
import { applyMoneyCheck } from '../src/core/agentLite/money';
import { createLiteTranscript } from '../src/core/agentLite/transcript';
import { createLiteTools, createToolsContext } from '../src/core/agentLite/tools';
import type { LiteReviewPackage } from '../src/core/agentLite/loop';
import { runLiteTask, resetLiteSession } from '../src/core/agentLite/runLiteTask';
import { BailianVoiceSession } from '../src/core/bailianVoiceSession';
import { saveService, deleteService, getExtensions } from '../src/core/repo/extensionRepo';
import { EXTENSION_KEY, storedExtensions, type McpService } from '../src/core/extensionAssets';

beforeEach(async () => {
  await db.delete();
  await db.open();
  resetLiteSession('test-mem-reval');
  await setSetting('life.aiEnabled', true);
  await setSetting('ai.baseUrl', 'https://synthetic.invalid/v1');
  await setSetting('ai.model', 'm1');
  await setActiveAiKey('synthetic-test-key');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('v2.1 agent-lite 金额/试算、单条记忆复核、SSE 与语音/扩展清理修复', () => {
  it('applyMoneyCheck 拦截 "2 万元"、"500 分钱" 与 "¥12.345"，同时不误报外币 "100 美元"', () => {
    const obs = [{ tool: 'query_ledger', args: {}, value: { groups: [{ summary: { expenseFen: 10000 } }] } }];
    const res = applyMoneyCheck({
      reply: '总计 2 万元，手续费 500 分钱，单价 ¥12.345，另含 100 美元和 50 欧元。',
      userQuestion: '花了多少？',
      observations: obs,
      trials: [],
    });
    expect(res.unverifiedAmounts).toEqual(expect.arrayContaining(['20,000.00 元', '5.00 元', '¥12.345']));
    expect(res.unverifiedAmounts).toHaveLength(3);
    expect(res.reply).toContain('以下金额无法与本次查询结果对应');
  });

  it('前轮已排除、本轮仅 inspect 时不误报“未排除任何流水，仍为原始合计”', () => {
    const obs = [{ tool: 'query_ledger', args: {}, value: { groups: [{ summary: { expenseFen: 23955 } }] } }];
    const res = applyMoneyCheck({
      reply: '目前仍排除台灯，试算合计 165.55 元。',
      userQuestion: '现在试算合计是多少？',
      observations: obs,
      trials: [{
        ref: 'L1',
        group: 1,
        changed: false,
        excluded: [{ n: 2, amountFen: 6280, note: '台灯' }],
        linkedRefundsExcluded: [],
        totalFen: 16555,
        originalTotalFen: 23955,
      }],
    });
    expect(res.reply).not.toContain('未排除任何流水');
    expect(res.reply).toContain('165.55 元');
    expect(res.reply).toContain('239.55 元');
  });

  it('收入类查询试算 ledger_trial 使用 incomeFen 作为 totalFen（非恒取 expenseFen=0）', async () => {
    const cashId = await addAccount({ name: '储蓄卡', group: 'debit', balance: 500_000 });
    const catSalary = await addCategory({ name: '工资', kind: 'income', icon: 'salary' });
    await addEntry({ type: 'income', amount: 150_000, occurredAt: Date.parse('2026-03-05T10:00:00+08:00'), accountId: cashId, categoryId: catSalary, note: '三月工资' });
    await addEntry({ type: 'income', amount: 50_000, occurredAt: Date.parse('2026-03-10T10:00:00+08:00'), accountId: cashId, categoryId: catSalary, note: '绩效奖金' });

    const ctx = createToolsContext({
      today: '2026-03-20',
      question: '查看三月收入',
      destination: { baseUrl: 'https://synthetic.invalid/v1', model: 'm1' },
      autoRecall: true,
    });
    const tools = createLiteTools(ctx);
    const queryLedger = tools.find((t) => t.schema.function.name === 'query_ledger')!;
    const ledgerTrial = tools.find((t) => t.schema.function.name === 'ledger_trial')!;

    const ctrl = new AbortController();
    const pkg = (await queryLedger.run({
      queries: [{ from: '2026-03-01', to: '2026-03-20', types: ['income'], where: [] }],
    }, ctrl.signal)) as { options: Array<{ id: string; payload: { ref: string } }>; onApproved?: (o: { id: string; payload: { ref: string } }) => void };
    const detailOpt = pkg.options.find((o) => o.id === 'detail')!;
    pkg.onApproved?.(detailOpt);
    const qOut = detailOpt.payload;
    const trial = (await ledgerTrial.run({
      ref: qOut.ref, group: 1, op: 'exclude', rows: [1],
    }, ctrl.signal)) as LiteReviewPackage;
    expect(trial.options[0]).toMatchObject({ id: 'detail', hasSensitiveDetail: true });
    trial.onApproved!(trial.options[0]);
    const rOut = trial.options[0].payload as { totalFen: number; originalTotalFen: number };

    expect(rOut.originalTotalFen).toBe(200_000);
    expect(rOut.totalFen).toBe(150_000);
  });

  it('单条个人记忆被删除后，runLiteTask 在下一轮 revalidate 剥离已注入的历史记忆且不依赖关闭全局 autoRecall', async () => {
    const saved = await savePersonalMemory('偏爱手冲黑咖啡');
    const dest = { baseUrl: 'https://synthetic.invalid/v1', model: 'm1' };
    const sentPayloads: string[] = [];
    const requestFn = vi.fn(async (_d: unknown, req: { messages: unknown[]; check?: () => Promise<void> }) => {
      await req.check?.();
      sentPayloads.push(JSON.stringify(req.messages));
      return { content: '好的，已了解。' };
    });

    await runLiteTask({
      sessionKey: 'test-mem-reval',
      turnCursor: 1,
      question: '推荐饮品',
      today: '2026-03-20',
      destination: dest,
      memory: '偏爱手冲黑咖啡',
      autoRecall: true,
      signal: new AbortController().signal,
      check: async () => {},
      confirm: async () => 'yes',
      requestFn,
    });
    expect(sentPayloads[0]).toContain('偏爱手冲黑咖啡');

    // 删除该单条记忆，但保持全局 autoRecall=true
    await deletePersonalMemory(saved);

    await runLiteTask({
      sessionKey: 'test-mem-reval',
      turnCursor: 2,
      question: '再推荐一个',
      today: '2026-03-20',
      destination: dest,
      autoRecall: true,
      signal: new AbortController().signal,
      check: async () => {},
      confirm: async () => 'yes',
      requestFn,
    });
    expect(sentPayloads[1]).not.toContain('偏爱手冲黑咖啡');
  });

  it('transcript.revalidate 在 verifyMemory 返回 false 时主动剥离历史消息记忆前缀并清理同轮助手回复', async () => {
    const tr = createLiteTranscript();
    const dest = { baseUrl: 'https://synthetic.invalid/v1', model: 'm1' };
    tr.appendTurn(1, dest, [
      { role: 'user', content: '[参考个人记忆：旧记忆内容]\n\n你好' },
      { role: 'assistant', content: '结合旧记忆内容给你回复！' },
    ], {});
    await tr.revalidate(new AbortController().signal, {
      autoRecall: true,
      onInvalidate: () => {},
      verifyMemory: async () => false,
    });
    const built = tr.buildRequestMessages('sys', [{ role: 'user', content: '继续' }], dest);
    const serialized = JSON.stringify(built);
    expect(serialized).not.toContain('旧记忆内容');
    expect(serialized).not.toContain('结合旧记忆内容给你回复');
  });

  it('私密 SSE 返回非 JSON data 帧时转为固定中文错误，不回显上游原文片段；非私密 500 也不向 console.warn 输出原始正文', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      'data: <html>UPSTREAM_LEAK_TOKEN_XYZ</html>\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )));

    const { requestAiChat } = await import('../src/core/repo/aiRepo');
    let errMsg = '';
    try {
      await requestAiChat({
        messages: [{ role: 'user', content: '你好' }],
        privateContent: true,
        onDelta: () => {},
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain('格式异常');
    expect(errMsg).not.toContain('UPSTREAM_LEAK_TOKEN_XYZ');

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      'RAW_SENSITIVE_UPSTREAM_BODY_ABC',
      { status: 500, headers: { 'content-type': 'text/plain' } },
    )));
    await expect(requestAiChat({
      messages: [{ role: 'user', content: '买咖啡 30' }],
    })).rejects.toThrow('AI 接口返回状态码 500');
    const warnCalls = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(warnCalls).not.toContain('RAW_SENSITIVE_UPSTREAM_BODY_ABC');
  });

  it('BailianVoiceSession 收到不匹配的 sessionId 时立即 finish 释放会话，不锁死 95 秒', async () => {
    const remove = vi.fn(async () => {});
    const onError = vi.fn();
    const session = new BailianVoiceSession(
      {
        addListener: async () => ({ remove }),
        start: async () => ({ sessionId: 'wrong-session-id', text: '测试' }),
        stop: async () => {},
        cancel: async () => {},
      } as unknown as ConstructorParameters<typeof BailianVoiceSession>[0],
      {
        onState: () => {},
        onText: () => {},
        onError,
      },
    );
    await session.start(
      { region: 'beijing', workspace: '', model: 'qwen3.8-omni-flash-realtime' },
      { supported: true, hasKey: true, credentialRevision: '1' },
    );
    expect(session.busy).toBe(false);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('extensionRepo.deleteService 执行后清除内存 declarations，不再为重装同 ID 服务静默补回 readOnlyHint', async () => {
    const s1: McpService = {
      id: '11111111-1111-4111-8111-111111111111',
      name: '测试服务一',
      url: 'https://synthetic.invalid/mcp1',
      auth: 'none',
      enabled: true,
      verified: true,
      tools: [{ name: 'read_item', description: '只读工具', inputSchema: { type: 'object' }, enabled: true, readOnlyHint: true }],
    };
    const s2: McpService = {
      id: '22222222-2222-4222-8222-222222222222',
      name: '测试服务二',
      url: 'https://synthetic.invalid/mcp2',
      auth: 'none',
      enabled: true,
      verified: true,
      tools: [{ name: 'ping', description: '探活', inputSchema: { type: 'object' }, enabled: true }],
    };
    await saveService(s1);
    await saveService(s2);
    await deleteService(s1.id);

    // 模拟备份恢复/重装同 ID 但未声明 readOnlyHint 的服务（保留 s2 防止整键清空触发 declarations.clear）
    const readded = storedExtensions({ skills: [], services: [s1, s2] });
    await db.settings.put({ key: EXTENSION_KEY, value: readded, updatedAt: Date.now() });

    const loaded = await getExtensions();
    const found = loaded.services.find((s) => s.id === s1.id);
    expect(found).toBeDefined();
    expect(found?.tools[0]?.readOnlyHint).toBeUndefined();
  });
});
