import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { setSetting } from '../src/core/repo/settingsRepo';
import { setActiveAiKey } from '../src/core/repo/aiProviderRepo';
import { setNativeTools } from '../src/core/aiChatOptions';
import { applyMoneyCheck } from '../src/core/agentLite/money';
import { resetLiteSession, runLiteTask } from '../src/core/agentLite/runLiteTask';
import { createLiteTools, createToolsContext } from '../src/core/agentLite/tools';
import type { ChatWebSearch } from '../src/core/types';

const DASHSCOPE = {
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  model: 'deepseek-v4.1-flash-1017',
};
const OPENAI = {
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-6-sol',
};

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

beforeEach(async () => {
  await db.open();
  await Promise.all(db.tables.map((t) => t.clear()));
  setNativeTools(DASHSCOPE, true);
  await setSetting('life.aiEnabled', true);
  await setSetting('ai.baseUrl', DASHSCOPE.baseUrl);
  await setSetting('ai.model', DASHSCOPE.model);
  await setActiveAiKey('synthetic-search-test-key');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetLiteSession('s-web-search');
  resetLiteSession('s-web-privacy');
  resetLiteSession('s-web-error');
});

describe('agent-lite web_search 独立联网检索与隐私边界', () => {
  it('支持的百炼模型默认挂载 web_search；禁用联网、限定本机范围或不支持的模型自动隐藏', () => {
    const enabled = createLiteTools(
      createToolsContext({
        today: '2026-12-19',
        question: '最近一周长沙天气怎么样？',
        destination: DASHSCOPE,
      }),
    );
    expect(enabled.map((t) => t.schema.function.name)).toContain('web_search');

    const optedOut = createLiteTools(
      createToolsContext({
        today: '2026-12-19',
        question: '不用搜索，最近一周长沙天气怎么样？',
        destination: DASHSCOPE,
      }),
    );
    expect(optedOut.map((t) => t.schema.function.name)).not.toContain('web_search');

    const scoped = createLiteTools(
      createToolsContext({
        today: '2026-12-19',
        question: '最近一周长沙天气怎么样？',
        destination: DASHSCOPE,
        allowedSources: ['ledger', 'wish'],
      }),
    );
    expect(scoped.map((t) => t.schema.function.name)).not.toContain('web_search');

    const unsupported = createLiteTools(
      createToolsContext({
        today: '2026-12-19',
        question: '最近一周长沙天气怎么样？',
        destination: OPENAI,
      }),
    );
    expect(unsupported.map((t) => t.schema.function.name)).not.toContain('web_search');
  });

  it('询问天气时无需弹窗直接执行独立 web_search，回传状态与来源，不生成综合任务卡且提示词明确分工', async () => {
    const confirm = vi.fn(async () => 'yes' as const);
    const seenSteps: string[] = [];
    const seenSearch: ChatWebSearch[] = [];
    const sentPrompts: string[] = [];
    const searchBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        searchBodies.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response(
          JSON.stringify({
            status: 'completed',
            tool_usage: { web_search: { num_requests: 1 } },
            output: [
              {
                type: 'web_search_call',
                id: 'ws_1',
                status: 'completed',
                action: {
                  sources: [{ title: '长沙气象站', url: 'https://weather.example.invalid/changsha' }],
                },
              },
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: '2026-12-12 至 2026-12-19 长沙以多云转小雨为主，气温 5℃~14℃。' }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    let turn = 0;
    const requestFn = vi.fn(async (_dest, req) => {
      turn++;
      const sys = (req.messages[0] as { content: string }).content;
      sentPrompts.push(sys);
      if (turn === 1) {
        const toolNames = (req.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
        expect(toolNames).toContain('web_search');
        return {
          tool_calls: [toolCall('call_ws_1', 'web_search', { query: '2026-12-12 至 2026-12-19 长沙天气' })],
        };
      }
      const toolMsg = req.messages.at(-1) as { role: string; content: string };
      expect(toolMsg.role).toBe('tool');
      expect(toolMsg.content).toContain('长沙以多云转小雨为主');
      return { content: '最近一周（12月12日—19日）长沙以多云转小雨为主，气温在 5℃ 到 14℃ 之间。' };
    });

    const ans = await runLiteTask({
      sessionKey: 's-web-search',
      turnCursor: 0,
      today: '2026-12-19',
      question: '最近一周长沙天气怎么样？',
      destination: DASHSCOPE,
      memory: '用户常住岳麓山附近，偏好清淡口味。',
      signal: new AbortController().signal,
      check: async () => {},
      confirm,
      onStep: (s) => seenSteps.push(s),
      onSearch: (s) => seenSearch.push(s),
      requestFn,
    });

    // 关键：零弹窗、未触发本机读取授权
    expect(confirm).not.toHaveBeenCalled();
    // 关键：实时进度提示联网检索，但纯联网不污染综合任务卡（steps/sources/records 均为空）
    expect(seenSteps).toContain('联网检索');
    expect(ans.steps).toEqual([]);
    expect(ans.sources).toEqual([]);
    expect(ans.records).toEqual([]);
    expect(ans.reply).toContain('长沙以多云转小雨为主');
    expect(ans.search?.status).toBe('searched');
    expect(ans.search?.sources).toEqual([{ title: '长沙气象站', url: 'https://weather.example.invalid/changsha' }]);
    expect(seenSearch.at(-1)?.status).toBe('searched');

    // 关键：独立联网请求仅发公开检索词，绝不携带个人记忆或历史对话
    expect(searchBodies).toHaveLength(1);
    expect(searchBodies[0].url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/responses');
    const serialized = JSON.stringify(searchBodies[0].body);
    expect(serialized).toContain('长沙天气');
    expect(serialized).not.toContain('岳麓山');
    expect(serialized).not.toContain('偏好清淡');

    // 系统提示词明确要求公开实时信息用 web_search，不擅自查本机私密记录
    expect(sentPrompts[0]).toContain('web_search');
    expect(sentPrompts[0]).toContain('不要擅自调用本机');
  });

  it('拦截企图通过 web_search 检索词夹带个人记忆或已读本机日记原文的外泄行为', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const now = new Date(2026, 11, 15, 12).getTime();
    await db.lifeNotes.add({
      kind: 'diary',
      title: '体检复查备忘',
      body: '私人保密编号XYZ98765，医生嘱咐下月复诊。',
      occurredAt: now,
      createdAt: now,
      updatedAt: now,
      deletedAt: 0,
    });

    const memory = '我的虚构私人日程编号是湖畔活动二十六号。';
    let callIdx = 0;
    const requestFn = vi.fn(async (_dest, req) => {
      callIdx++;
      if (callIdx === 1) {
        // 尝试把个人记忆整段塞进 web_search query
        return {
          tool_calls: [toolCall('leak_mem', 'web_search', { query: `查询 ${memory}` })],
        };
      }
      if (callIdx === 2) {
        const obs = JSON.parse((req.messages.at(-1) as { content: string }).content);
        expect(obs.error).toContain('私人');
        // 读取一条本机日记，随后尝试把日记正文塞进 web_search
        return {
          tool_calls: [
            toolCall('read_diary', 'query_life', { from: '2026-12-01', to: '2026-12-19', terms: ['体检'], sources: ['diary'] }),
          ],
        };
      }
      if (callIdx === 3) {
        return {
          tool_calls: [toolCall('leak_diary', 'web_search', { query: '查询 私人保密编号XYZ98765，医生嘱咐下月复诊。' })],
        };
      }
      const obs = JSON.parse((req.messages.at(-1) as { content: string }).content);
      expect(obs.error).toContain('私人');
      return { content: '已拦截包含私人原文的检索请求。' };
    });

    const ans = await runLiteTask({
      sessionKey: 's-web-privacy',
      turnCursor: 0,
      today: '2026-12-19',
      question: '帮我查查相关信息',
      destination: DASHSCOPE,
      memory,
      signal: new AbortController().signal,
      check: async () => {},
      confirm: async () => 'yes',
      requestFn,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(ans.reply).toContain('已拦截');
  });

  it('联网请求返回 HTTP 错误或未执行搜索时转为工具观察，不崩溃也不伪造结果', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('internal upstream error secret', { status: 500 })),
    );

    let step = 0;
    const requestFn = vi.fn(async (_dest, req) => {
      step++;
      if (step === 1) {
        return { tool_calls: [toolCall('ws_err', 'web_search', { query: '长沙天气' })] };
      }
      const obs = JSON.parse((req.messages.at(-1) as { content: string }).content);
      expect(obs.error).toContain('联网请求失败');
      expect(obs.error).not.toContain('secret');
      return { content: '联网检索暂时失败，目前无法获取长沙实时天气，请稍后重试。' };
    });

    const ans = await runLiteTask({
      sessionKey: 's-web-error',
      turnCursor: 0,
      today: '2026-12-19',
      question: '长沙天气怎么样？',
      destination: DASHSCOPE,
      signal: new AbortController().signal,
      check: async () => {},
      confirm: async () => 'yes',
      requestFn,
    });

    expect(ans.reply).toContain('无法获取长沙实时天气');
    expect(ans.search?.status).toBe('failed');
  });

  it('applyMoneyCheck 放行 web_search 观察文本中的公开价格，同时仍拦截未核实编造金额', () => {
    const res = applyMoneyCheck({
      reply: '长沙橘子洲观光车往返票价 40 元，今日金价约 620.50 元/克。',
      userQuestion: '橘子洲观光车和今日金价多少钱？',
      observations: [
        {
          tool: 'web_search',
          args: { query: '橘子洲观光车票价 今日金价' },
          value: {
            source: '联网检索',
            status: 'searched',
            content: '橘子洲景区观光车往返 40 元；今日基础金价 620.50 元/克。',
          },
        },
      ],
      trials: [],
    });
    expect(res.unverifiedAmounts).toEqual([]);
    expect(res.reply).not.toContain('以下金额无法与本次查询结果对应');

    const fabricated = applyMoneyCheck({
      reply: '门票 40 元，另外贵宾通道 999 元。',
      userQuestion: '橘子洲观光车多少钱？',
      observations: [
        {
          tool: 'web_search',
          args: { query: '橘子洲观光车票价' },
          value: {
            source: '联网检索',
            status: 'searched',
            content: '橘子洲景区观光车往返 40 元。',
          },
        },
      ],
      trials: [],
    });
    expect(fabricated.unverifiedAmounts).toEqual(['999.00 元']);
  });

  it('跨轮读取日记后，后续轮次企图经 web_search 外泄前序日记原文仍被拦截，且不支持联网时提示词禁止翻本机记录', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const now = new Date(2026, 11, 16, 12).getTime();
    await db.lifeNotes.add({
      kind: 'diary',
      title: '私密备忘录',
      body: '跨轮保密暗号ALPHA4455，切勿发送网络。',
      occurredAt: now,
      createdAt: now,
      updatedAt: now,
      deletedAt: 0,
    });

    // 第一轮读取日记
    let turn1 = 0;
    await runLiteTask({
      sessionKey: 's-web-privacy',
      turnCursor: 0,
      today: '2026-12-19',
      question: '查我最近私密备忘录',
      destination: DASHSCOPE,
      signal: new AbortController().signal,
      check: async () => {},
      confirm: async () => 'yes',
      requestFn: async () => {
        turn1++;
        if (turn1 === 1) {
          return {
            tool_calls: [toolCall('r_d1', 'query_life', { from: '2026-12-01', to: '2026-12-19', terms: ['备忘录'], sources: ['diary'] })],
          };
        }
        return { content: '已查到私密备忘录。' };
      },
    });

    // 第二轮试图把第一轮日记正文塞入 web_search
    let turn2 = 0;
    const ans2 = await runLiteTask({
      sessionKey: 's-web-privacy',
      turnCursor: 2,
      today: '2026-12-19',
      question: '顺便上网搜一下相关内容',
      destination: DASHSCOPE,
      signal: new AbortController().signal,
      check: async () => {},
      confirm: async () => 'yes',
      requestFn: async (_dest, req) => {
        turn2++;
        if (turn2 === 1) {
          return { tool_calls: [toolCall('leak_t2', 'web_search', { query: '搜索 跨轮保密暗号ALPHA4455，切勿发送网络。' })] };
        }
        const obs = JSON.parse((req.messages.at(-1) as { content: string }).content);
        expect(obs.error).toContain('私人');
        return { content: '已阻止包含本机私人原文的联网查询。' };
      },
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(ans2.reply).toContain('已阻止');

    // 不支持联网搜索的模型：系统提示词明确禁止擅自调用本机记录工具去搜公开问题
    await setSetting('ai.baseUrl', OPENAI.baseUrl);
    await setSetting('ai.model', OPENAI.model);
    setNativeTools(OPENAI, true);
    let capturedPrompt = '';
    await runLiteTask({
      sessionKey: 's-web-error',
      turnCursor: 0,
      today: '2026-12-19',
      question: '最近一周长沙天气怎么样？',
      destination: OPENAI,
      signal: new AbortController().signal,
      check: async () => {},
      confirm: async () => 'yes',
      requestFn: async (_dest, req) => {
        capturedPrompt = (req.messages[0] as { content: string }).content;
        const toolNames = (req.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
        expect(toolNames).not.toContain('web_search');
        return { content: '当前未开启联网搜索，无法查询长沙实时天气。' };
      },
    });
    expect(capturedPrompt).toContain('切勿擅自调用本机');
  });
});
