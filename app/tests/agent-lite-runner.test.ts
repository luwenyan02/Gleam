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

    await db.categories.add({ id: 1, name: '日用', kind: 'expense', icon: 'home', sortOrder: 1, createdAt: 1, updatedAt: 1 });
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

  it('同会话同模型不重复读授；核对切换逐笔后，先 inspect 后 exclude 返回 changed=true 试算状态', async () => {
    const confirm = vi.fn(async (info: { kind?: string; onChoose?: (id: string) => void }) => {
      if (info.kind === 'result') info.onChoose?.('detail');
      return 'yes' as const;
    });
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

    expect(confirm).toHaveBeenCalledTimes(2); // 1 read + 1 result
    expect(getGrantedLiteSources('s1', destination)).toEqual(['ledger']);
    expect(ans1.reply).toBe('十一月共 6 笔记录，净支出 239.55 元。');
    const sysPrompt = String((req1.mock.calls[0][1].messages as Array<{ role: string; content: string }>)[0]?.content ?? '');
    expect(sysPrompt).toContain('当前本地日期：2026-11-30');
    expect(sysPrompt).toContain('groups[].expenseFen');
    expect(sysPrompt).toContain('不要自行心算并输出工具未提供的差额');

    // 继续沿用读取许可，每次重新发送试算明细仍须单独确认。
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

    expect(confirm.mock.calls.map(([info]) => info.kind)).toEqual(['read', 'result', 'result', 'result']);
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

  it.each(['撤回授权', '更换模型', '切换后换回原模型'])('%s 后不重发旧观察和助手摘要，试算引用失效', async (action) => {
    const options = {
      sessionKey: 's1', today: '2026-11-30', destination, signal: new AbortController().signal,
      check: async () => {}, confirm: vi.fn(async () => 'yes' as const),
    };
    const query = tc('q', 'query_ledger', {
      queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], order: 'oldest' }],
    });
    await runLiteTask({
      ...options, question: '查十一月支出',
      requestFn: vi.fn().mockResolvedValueOnce({ tool_calls: [query] }).mockResolvedValueOnce({ content: '摘要：239.55 元。' }),
    });
    expect(getGrantedLiteSources('s1', destination)).toEqual(['ledger']);
    if (action === '撤回授权') revokeLiteSessionConsent('s1');
    else if (action === '切换后换回原模型') expect(getGrantedLiteSources('s1', otherDest)).toEqual([]);
    const next = action === '更换模型' ? otherDest : destination;
    await setSetting('ai.model', next.model);
    const req = vi.fn().mockResolvedValueOnce({ tool_calls: [tc('t', 'ledger_trial', { ref: 'L1', op: 'inspect' })] })
      .mockResolvedValueOnce({ content: '无法读取原试算。' });
    const result = await runLiteTask({ ...options, destination: next, turnCursor: 2, question: '还有什么？', requestFn: req });
    const sent = JSON.stringify(req.mock.calls.map(([, input]) => input.messages));
    expect(sent).not.toMatch(/23955|239\.55|保鲜盒/);
    expect(sent).toContain('未找到账单引用');
    expect(result.records).toEqual([]);
    expect(getGrantedLiteSources('s1', next)).toEqual([]);
    await runLiteTask({
      ...options, destination: next, turnCursor: 4, question: '重新查一下',
      requestFn: vi.fn().mockResolvedValueOnce({ tool_calls: [query] }).mockResolvedValueOnce({ content: '已查。' }),
    });
    // 每次查账经过 1 次读授 + 1 次结果核对，共 4 次
    expect(options.confirm).toHaveBeenCalledTimes(4);
  });

  it('回传账单前撤回授权会停止待发送请求', async () => {
    const req = vi.fn().mockResolvedValueOnce({ tool_calls: [
      tc('q', 'query_ledger', { queries: [{ from: '2026-11-01', to: '2026-11-30', types: ['expense'], where: [], order: 'oldest' }] }),
    ] }).mockResolvedValueOnce({ content: '不应收到此响应' });
    const result = await runLiteTask({
      sessionKey: 's1', today: '2026-11-30', destination, signal: new AbortController().signal,
      confirm: async () => 'yes', question: '查看账单', requestFn: req,
      check: async () => {
        if (getGrantedLiteSources('s1', destination).length) revokeLiteSessionConsent('s1');
      },
    });
    expect(req).toHaveBeenCalledTimes(1);
    expect(result.cancelled).toBe(true);
    expect(getGrantedLiteSources('s1', destination)).toEqual([]);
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
    expect(sentPayload).not.toContain('"role":"tool"');
    expect(sentPayload).toContain('原回复内容已移除');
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

  it('心愿关联账单两轮查询与失效复核：browse 给出 linkedBillCount，linked 带出明细与 linkedTotals 且不误报金额', async () => {
    const stamp = +new Date(2026, 11, 13, 12);
    await db.categories.put({ id: 2, name: '买菜原料', kind: 'expense', icon: 'cart', sortOrder: 2, createdAt: 1, updatedAt: 1 });
    await db.entries.bulkAdd([
      makeEntry(2101, 11, 5299, '小象超市买螃蟹；收付款人：自己', { occurredAt: +new Date(2026, 9, 11, 12), createdAt: 2101, categoryId: 2 }),
      makeEntry(2102, 13, 5200, '午餐', { occurredAt: +new Date(2026, 11, 13, 12), createdAt: 2102 }),
      makeEntry(2103, 18, 7700, '利息', { type: 'income', occurredAt: +new Date(2026, 9, 18, 12), createdAt: 2103 }),
    ]);
    await db.settings.put({
      key: 'life.wishes',
      updatedAt: stamp,
      value: [
        {
          id: '00000000-0000-4000-8000-000000000102',
          title: '雪中悍刀行',
          category: '追剧',
          who: '',
          note: '',
          createdAt: stamp,
          updatedAt: stamp,
          planned: true,
          archived: false,
          bills: [
            { id: 2101, createdAt: 2101 },
            { id: 2102, createdAt: 2102 },
            { id: 2103, createdAt: 2103 },
          ],
          visits: [],
        },
      ],
    });

    const readPrompts: string[] = [];
    const confirm = vi.fn(async (info: { kind?: string; title?: string; onChoose?: (id: string) => void }) => {
      if (info.kind === 'read') readPrompts.push(info.title ?? '');
      if (info.kind === 'result') info.onChoose?.('detail');
      return 'yes' as const;
    });
    const req1 = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [tc('w1', 'query_life', { from: 'all', to: '2026-12-18', terms: [], mode: 'browse', sources: ['wish'] })],
      })
      .mockResolvedValueOnce({ content: '你有 1 条待完成心愿「雪中悍刀行」，记录有 3 笔关联账单。' });
    const ans1 = await runLiteTask({
      sessionKey: 's1',
      turnCursor: 0,
      question: '我的心愿清单中现在有哪些内容？',
      today: '2026-12-18',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req1,
    });
    expect(ans1.reply).toContain('3 笔关联账单');
    expect(readPrompts).toEqual(['允许读取心愿清单？']);

    const req2 = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [tc('w2', 'query_life', { from: 'all', to: '2026-12-18', terms: ['雪中悍刀行'], mode: 'linked', sources: ['wish', 'ledger'] })],
      })
      .mockResolvedValueOnce({
        content: '「雪中悍刀行」关联 3 笔账单：小象超市买螃蟹 52.99 元、午餐 52.00 元、利息收入 77.00 元；支出合计 104.99 元，收入合计 77.00 元。',
      });
    const ans2 = await runLiteTask({
      sessionKey: 's1',
      turnCursor: 1,
      question: '这个心愿有哪些关联？',
      today: '2026-12-18',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req2,
    });
    expect(readPrompts).toEqual(['允许读取心愿清单？', '允许读取账单？']); // 仅首次授权 ledger，wish 已在同会话缓存
    expect(ans2.reply).toContain('104.99 元');
    expect(ans2.reply).not.toContain('以下金额无法与本次查询结果对应');

    // 修改其中一笔关联账单后，下一轮重核失效（不再重发旧明细）
    await db.entries.update(2102, { amount: 6600, updatedAt: Date.now() });
    const req3 = vi.fn().mockResolvedValueOnce({ content: '账单已变更，需重新读取。' });
    await runLiteTask({
      sessionKey: 's1',
      turnCursor: 2,
      question: '刚刚几笔是多少来着？',
      today: '2026-12-18',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req3,
    });
    const sent3 = JSON.stringify(req3.mock.calls[0][1].messages);
    expect(sent3).not.toContain('小象超市买螃蟹');
    expect(sent3).not.toContain('"role":"tool"');
    expect(sent3).toContain('原回复内容已移除');
  });

  it('query_plans 走同会话读授、每次读取经结果核对，并在安排变更后触发失效与撤回授权', async () => {
    const t = +new Date(2026, 11, 18, 10);
    const id = '00000000-0000-4000-8000-000000000201';
    await db.settings.put({
      key: 'life.assistantPlans',
      updatedAt: t,
      value: [
        { id, sessionKey: 'life:plans', title: '年末整理书架', date: '2026-12-28', note: '清理旧杂志', updatedAt: t },
      ],
    });

    const kinds: string[] = [];
    const confirm = vi.fn(async (info: { kind?: string }) => {
      kinds.push(info.kind ?? '');
      return 'yes' as const;
    });
    const req1 = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [tc('p1', 'query_plans', { filter: 'upcoming' })] })
      .mockResolvedValueOnce({ content: '近期有 1 项安排：2026-12-28「年末整理书架」。' });

    const ans1 = await runLiteTask({
      sessionKey: 's1',
      turnCursor: 0,
      question: '我接下来有哪些安排？',
      today: '2026-12-18',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req1,
    });
    expect(ans1.reply).toContain('年末整理书架');
    expect(kinds).toEqual(['read', 'result']);
    expect(getGrantedLiteSources('s1', destination)).toEqual(['plans']);

    // 第二轮从有界 upcoming 扩大为 filter="all" 时重弹读授 + 结果核对
    const req2 = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [tc('p2', 'query_plans', { filter: 'all' })] })
      .mockResolvedValueOnce({ content: '还是那条「年末整理书架」。' });
    await runLiteTask({
      sessionKey: 's1',
      turnCursor: 1,
      question: '再核对一下全部安排',
      today: '2026-12-18',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req2,
    });
    expect(kinds).toEqual(['read', 'result', 'read', 'result']);

    // 原安排被删除后下一轮触发失效复核并撤回 plans 授权
    await db.settings.delete('life.assistantPlans');
    const req3 = vi.fn().mockResolvedValueOnce({ content: '原安排已移除。' });
    await runLiteTask({
      sessionKey: 's1',
      turnCursor: 2,
      question: '刚才那个安排是哪天？',
      today: '2026-12-18',
      destination,
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req3,
    });
    const sent3 = JSON.stringify(req3.mock.calls[0][1].messages);
    expect(sent3).not.toContain('年末整理书架');
    expect(sent3).not.toContain('"role":"tool"');
    expect(sent3).toContain('原回复内容已移除');
    expect(getGrantedLiteSources('s1', destination)).toEqual([]);
  });

  it('授权弹窗使用「平台 · 模型」格式，且 allowedSources 严格限定工具范围与读取授权', async () => {
    const dashDest = { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen4-max' };
    await setSetting('ai.baseUrl', dashDest.baseUrl);
    await setSetting('ai.model', dashDest.model);
    setNativeTools(dashDest, true);
    await db.settings.put({
      key: 'life.wishes',
      updatedAt: at(10),
      value: [
        {
          id: '00000000-0000-4000-8000-000000000301',
          title: '学习紫砂壶修复',
          category: '追剧',
          who: '',
          note: '',
          createdAt: at(10),
          updatedAt: at(10),
          planned: true,
          archived: false,
          bills: [],
          visits: [],
        },
      ],
    });

    const seenRequests: Array<{ kind?: string; title: string; target: string; content: string; description: string; accept: string; decline: string }> = [];
    const confirm = vi.fn(async (info: { kind?: string; title: string; target: string; content: string; description: string; accept: string; decline: string }) => {
      seenRequests.push(info);
      return 'yes' as const;
    });
    const req = vi
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [tc('s1', 'query_life', { from: 'all', to: '2026-12-18', terms: [], mode: 'browse', sources: ['wish'] })],
      })
      .mockResolvedValueOnce({ content: '仅有 1 项心愿：学习紫砂壶修复。' });

    const ans = await runLiteTask({
      sessionKey: 'scoped-session',
      turnCursor: 0,
      question: '只看我的心愿和账单',
      today: '2026-12-18',
      destination: dashDest,
      allowedSources: ['wish', 'ledger'],
      signal: new AbortController().signal,
      confirm,
      check: async () => {},
      requestFn: req,
    });

    expect(ans.reply).toContain('学习紫砂壶修复');
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]).toMatchObject({
      kind: 'read',
      title: '允许读取心愿清单？',
      target: '阿里百炼 · qwen4-max',
      content: '',
      accept: '允许读取',
      decline: '暂不允许',
    });
    expect(seenRequests[1]).toMatchObject({
      kind: 'result',
      title: '核对发给模型的心愿清单',
      target: '阿里百炼 · qwen4-max',
      decline: '只看本机',
    });
    expect(seenRequests[1].content).toContain('学习紫砂壶修复');
    const sentTools = (req.mock.calls[0][1].tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(sentTools).toEqual(['query_ledger', 'query_life', 'ledger_trial', 'draft_action']);
  });
});
