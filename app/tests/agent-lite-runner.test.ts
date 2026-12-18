import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { setSetting } from '../src/core/repo/settingsRepo';
import { setNativeTools } from '../src/core/aiChatOptions';
import type { Entry } from '../src/core/types';
import {
  getGrantedLiteSources,
  resetLiteSession,
  revokeLiteSessionConsent,
  runLiteTask,
} from '../src/core/agentLite/runLiteTask';

const destination = { baseUrl: 'https://api.example.invalid/v1', model: 'test-native' };
const otherDest = { baseUrl: 'https://api.example.invalid/v1', model: 'other-native' };
const at = (d: number) => +new Date(2026, 10, d, 12);

function makeEntry(id: number, d: number, amount: number, note: string, extra: Partial<Entry> = {}): Entry {
  return {
    id,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: 0,
    occurredAt: at(d),
    amount,
    type: 'expense',
    reimburseStatus: 'none',
    accountId: 1,
    categoryId: 1,
    note,
    ...extra,
  };
}

function tc(id: string, name: string, args: unknown) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

describe('agent-lite runLiteTask runner', () => {
  beforeEach(async () => {
    resetLiteSession('s1');
    resetLiteSession('s2');
    await db.delete();
    await db.open();
    await setSetting('life.aiEnabled', true);
    await setSetting('life.autoRecall', true);
    await setSetting('ai.baseUrl', destination.baseUrl);
    await setSetting('ai.model', destination.model);
    setNativeTools(destination, true);
    setNativeTools(otherDest, true);

    await db.categories.add({ id: 1, name: '日用', type: 'expense', icon: 'home', createdAt: 1, updatedAt: 1 });
    await db.entries.bulkAdd([
      makeEntry(1251, 2, 11025, '收纳箱'),
      makeEntry(1252, 4, 6280, '台灯'),
      makeEntry(1253, 5, 1520, '台灯局部退款', { refundFlag: true, refundOfEntryId: 1252 }),
      makeEntry(1255, 6, 2640, '保鲜盒'),
      makeEntry(1257, 8, 2380, '防滑垫'),
      makeEntry(1262, 10, 3150, '晾衣架'),
    ]);
    await db.lifeNotes.add({
      id: 91,
      kind: 'diary',
      title: '陶艺日记',
      body: '今天拉坯很顺利，记录了青瓷配方A3。',
      occurredAt: at(5),
      createdAt: 1,
      updatedAt: 1,
      deletedAt: 0,
    });
  });

  it('同会话同模型不重复授权；先 inspect 后 exclude 返回 changed=true 试算状态', async () => {
    const confirm = vi.fn(async () => 'yes' as const);
    const req1 = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [
          tc('c1', 'query_ledger', {
            queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], order: 'oldest' }],
          }),
        ],
      })
      .mockResolvedValueOnce({ content: '十一月共 6 笔记录，净支出 239.55 元。' });

    const ans1 = await runLiteTask({
      sessionKey: 's1',
      turnCursor: 0,
      question: '十一月花了多少？',
      today: '2026-11-30',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req1,
    });

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(getGrantedLiteSources('s1', destination)).toEqual(['ledger']);
    expect(ans1.reply).toBe('十一月共 6 笔记录，净支出 239.55 元。');
    const sysPrompt = String((req1.mock.calls[0][1].messages as Array<{ role: string; content: string }>)[0]?.content ?? '');
    expect(sysPrompt).toContain('当前本地日期：2026-11-30');
    expect(sysPrompt).toContain('groups[].expenseFen');
    expect(sysPrompt).toContain('不要自行心算并输出工具未提供的差额');

    // 第 2 轮复用同一会话与模型：不再弹窗，且可连续执行 inspect + exclude
    const req2 = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [tc('c2', 'ledger_trial', { ref: 'L1', op: 'inspect' })] })
      .mockResolvedValueOnce({ tool_calls: [tc('c3', 'ledger_trial', { ref: 'L1', op: 'exclude', rows: [2, 4] })] })
      .mockResolvedValueOnce({ content: '排除第 2 笔和第 4 笔后，剩余 165.55 元。' });

    const ans2 = await runLiteTask({
      sessionKey: 's1',
      turnCursor: 2,
      question: '去掉台灯和保鲜盒后剩多少？',
      today: '2026-11-30',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req2,
    });

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(ans2.liteTrials).toHaveLength(1);
    expect(ans2.liteTrials![0]).toMatchObject({
      ref: 'L1',
      group: 1,
      changed: true,
      totalFen: 16555,
      originalTotalFen: 23955,
    });
    expect(ans2.reply).toBe('排除第 2 笔和第 4 笔后，剩余 165.55 元。');
  });

  it('只 inspect 未排除时卡片标明未调整且回答末尾附原始合计说明', async () => {
    const confirm = vi.fn(async () => 'yes' as const);
    const req = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [
          tc('c1', 'query_ledger', {
            queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], order: 'oldest' }],
          }),
        ],
      })
      .mockResolvedValueOnce({ tool_calls: [tc('c2', 'ledger_trial', { ref: 'L1', op: 'inspect' })] })
      .mockResolvedValueOnce({ content: '当前合计 239.55 元。' });

    const ans = await runLiteTask({
      sessionKey: 's1',
      turnCursor: 0,
      question: '帮我排除那两笔',
      today: '2026-11-30',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req,
    });

    expect(ans.liteTrials).toHaveLength(1);
    expect(ans.liteTrials![0].changed).toBe(false);
    expect(ans.reply).toContain('本次仅查看试算状态，未排除任何流水，当前仍为原始合计 239.55 元。');
  });

  it('日记设为 aiExcluded 后续轮彻底剥离工具与 assistant 摘录并撤回授权；regenerate 截断后续轮与引用', async () => {
    const confirm = vi.fn(async () => 'yes' as const);
    const req1 = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [
          tc('c1', 'query_life', { from: '2026-11-01', to: '2026-11-30', terms: ['拉坯'], sources: ['diary'] }),
        ],
      })
      .mockResolvedValueOnce({ content: '已读取陶艺日记：青瓷配方A3。' });

    await runLiteTask({
      sessionKey: 's1',
      turnCursor: 0,
      question: '查看陶艺日记',
      today: '2026-11-30',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req1,
    });
    expect(getGrantedLiteSources('s1', destination)).toEqual(['diary']);

    // 把日记设为排除 AI
    await db.lifeNotes.update(91, { aiExcluded: true, updatedAt: 99 });

    const req2 = vi.fn().mockResolvedValueOnce({ content: '该日记已不再允许读取。' });
    await runLiteTask({
      sessionKey: 's1',
      turnCursor: 2,
      question: '刚才日记里的配方是什么？',
      today: '2026-11-30',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req2,
    });

    const sentPayload = JSON.stringify(req2.mock.calls[0][1].messages);
    expect(sentPayload).not.toContain('青瓷配方A3');
    expect(sentPayload).toContain('stale');
    expect(getGrantedLiteSources('s1', destination)).toEqual([]);

    // 验证 regenerate 截断与撤回授权
    revokeLiteSessionConsent('s1');
    const req3 = vi.fn().mockResolvedValueOnce({ content: '重新回答第一轮。' });
    await runLiteTask({
      sessionKey: 's1',
      turnCursor: 0,
      regenerate: true,
      question: '重新问第一轮',
      today: '2026-11-30',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req3,
    });
    const regenMsgs = JSON.stringify(req3.mock.calls[0][1].messages);
    expect(regenMsgs).not.toContain('该日记已不再允许读取');
  });

  it('离线否决与模型切换保护生效', async () => {
    const confirm = vi.fn(async () => 'yes' as const);
    await expect(
      runLiteTask({
        sessionKey: 's1',
        turnCursor: 0,
        question: '仅在本机不要外发查账',
        today: '2026-11-30',
        destination,
        signal: new AbortController().signal,
        confirm,
        check: async () => {},
        requestFn: vi.fn(),
      }),
    ).rejects.toThrow(/本机/);

    await setSetting('ai.model', otherDest.model);
    const reqSwitch = vi.fn().mockResolvedValueOnce({ content: '新模型独立回复。' });
    const ans = await runLiteTask({
      sessionKey: 's1',
      turnCursor: 0,
      question: '你好',
      today: '2026-11-30',
      destination: otherDest,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: reqSwitch,
    });
    expect(ans.reply).toBe('新模型独立回复。');
  });

  it('切换模型后新模型请求不含上一模型读取日记后的 assistant 摘录', async () => {
    const confirm = vi.fn(async () => 'yes' as const);
    const reqFirst = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [
          tc('c1', 'query_life', { from: '2026-11-01', to: '2026-11-30', terms: ['拉坯'], sources: ['diary'] }),
        ],
      })
      .mockResolvedValueOnce({ content: '已读取陶艺日记：青瓷配方A3。' });

    await runLiteTask({
      sessionKey: 's2',
      turnCursor: 0,
      question: '查看陶艺日记',
      today: '2026-11-30',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: reqFirst,
    });

    await setSetting('ai.model', otherDest.model);
    const reqSwitched = vi.fn().mockResolvedValueOnce({ content: '好的，新模型继续。' });
    await runLiteTask({
      sessionKey: 's2',
      turnCursor: 2,
      question: '继续聊吧',
      today: '2026-11-30',
      destination: otherDest,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: reqSwitched,
    });

    const sentPayload = JSON.stringify(reqSwitched.mock.calls[0][1].messages);
    expect(sentPayload).not.toContain('青瓷配方A3');
  });
});
