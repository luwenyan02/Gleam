import { describe, expect, it, vi } from 'vitest';
import { AgentError } from '../src/core/taskLoop';
import { QueryPlanError } from '../src/core/ledgerPlan';
import { LiteToolError, runLiteLoop, type LiteTool } from '../src/core/agentLite/loop';

function toolCall(id: string, name: string, args: unknown) {
  return {
    id,
    type: 'function',
    function: {
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    },
  };
}

function makeTool(
  name: string,
  run: LiteTool['run'],
  extra: Partial<Omit<LiteTool, 'schema' | 'run'>> = {},
  properties: Record<string, unknown> = { q: { type: 'string' } },
  required: string[] = ['q'],
): LiteTool {
  return {
    schema: {
      type: 'function',
      function: {
        name,
        description: `tool ${name}`,
        parameters: { type: 'object', additionalProperties: false, properties, required },
      },
    },
    run,
    ...extra,
  };
}

describe('agent-lite linear loop', () => {
  it('按顺序执行工具调用并将结果追加到线性消息，直到模型不再调用工具', async () => {
    const order: string[] = [];
    const tools: LiteTool[] = [
      makeTool('a', async (args) => {
        order.push('a:' + String(args.q));
        return { rows: ['alpha'] };
      }),
      makeTool('b', async (args) => {
        order.push('b:' + String(args.q));
        return { count: 2 };
      }),
    ];

    const seenMessages: unknown[][] = [];
    const request = vi
      .fn()
      .mockImplementationOnce(async (msgs) => {
        seenMessages.push(structuredClone(msgs));
        return { tool_calls: [toolCall('c1', 'a', { q: 'first' })] };
      })
      .mockImplementationOnce(async (msgs) => {
        seenMessages.push(structuredClone(msgs));
        return { tool_calls: [toolCall('c2', 'b', { q: 'second' })] };
      })
      .mockImplementationOnce(async (msgs) => {
        seenMessages.push(structuredClone(msgs));
        return { content: '已完成查询：alpha 共 2 项。' };
      });

    const result = await runLiteLoop({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '查一下' },
      ],
      tools,
      request,
      authorize: vi.fn(async () => true),
      signal: new AbortController().signal,
    });

    expect(order).toEqual(['a:first', 'b:second']);
    expect(result.status).toBe('answered');
    expect(result.reply).toBe('已完成查询：alpha 共 2 项。');
    expect(result.observations).toHaveLength(2);
    expect(result.messages.map((m) => (m as { role: string }).role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
    ]);
    expect(seenMessages[2]).toHaveLength(6);
  });

  it('工具返回 {stop} 等任意对象都不会结束循环，模型仍继续决策', async () => {
    const tools: LiteTool[] = [
      makeTool('inspect', async () => ({ stop: '239.55', totalFen: 23955, changed: false }), {}, {}, []),
      makeTool('exclude', async () => ({ changed: true, totalFen: 16555 }), {}, {}, []),
    ];

    const request = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [toolCall('c1', 'inspect', {})] })
      .mockResolvedValueOnce({ tool_calls: [toolCall('c2', 'exclude', {})] })
      .mockResolvedValueOnce({ content: '排除后合计 165.55 元。' });

    const result = await runLiteLoop({
      messages: [{ role: 'user', content: '排除两笔' }],
      tools,
      request,
      authorize: async () => true,
      signal: new AbortController().signal,
    });

    expect(request).toHaveBeenCalledTimes(3);
    expect(result.status).toBe('answered');
    expect(result.reply).toBe('排除后合计 165.55 元。');
  });

  it('多源逐一授权：任一来源被拒则整次不执行并回传拒绝观察', async () => {
    const runSpy = vi.fn(async () => ({ items: [] }));
    const tools: LiteTool[] = [
      makeTool(
        'query_life',
        runSpy,
        { sources: () => ['diary', 'wish'] },
        { sources: { type: 'array', items: { type: 'string' } } },
        ['sources'],
      ),
    ];
    const authorize = vi.fn(async (src: string) => src !== 'wish');
    const request = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [toolCall('c1', 'query_life', { sources: ['diary', 'wish'] })] })
      .mockResolvedValueOnce({ content: '你拒绝读取心愿，仅按已有上下文回答。' });

    const result = await runLiteLoop({
      messages: [{ role: 'user', content: '查日记和心愿' }],
      tools,
      request,
      authorize,
      signal: new AbortController().signal,
    });

    expect(authorize.mock.calls.map((c) => c[0])).toEqual(['diary', 'wish']);
    expect(runSpy).not.toHaveBeenCalled();
    expect(result.status).toBe('answered');
    const toolMsg = result.messages.find((m) => (m as { role: string }).role === 'tool') as { content: string };
    expect(toolMsg.content).toContain('wish');
    expect(toolMsg.content).toContain('拒绝');
  });

  it('未知工具、非法 JSON、schema 不符、LiteToolError 返回观察错误，连续 3 次后转 budget 总结', async () => {
    const tools: LiteTool[] = [
      makeTool('ok_tool', async () => {
        throw new LiteToolError('行号不存在');
      }),
    ];
    const request = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [toolCall('c1', 'missing_tool', {})] })
      .mockResolvedValueOnce({ tool_calls: [toolCall('c2', 'ok_tool', '{"q":"a","q":"b"}')] })
      .mockResolvedValueOnce({ tool_calls: [toolCall('c3', 'ok_tool', { wrong: 1 })] })
      .mockResolvedValueOnce({ content: '连续失败后基于现有状态结束。' });

    const result = await runLiteLoop({
      messages: [{ role: 'user', content: '试一下' }],
      tools,
      request,
      authorize: async () => true,
      signal: new AbortController().signal,
      maxSteps: 8,
    });

    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls[3][1]).toEqual([]); // 最后一次不提供工具
    expect(result.status).toBe('budget');
    expect(result.reply).toBe('连续失败后基于现有状态结束。');
  });

  it('QueryPlanError 作为可恢复观察回传，致命错误立即返回 failed', async () => {
    const tools: LiteTool[] = [
      makeTool('bad_plan', async () => {
        throw new QueryPlanError();
      }, {}, {}, []),
    ];
    const reqRecover = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [toolCall('c1', 'bad_plan', {})] })
      .mockResolvedValueOnce({ content: '条件不完整，请补充日期。' });
    const recovered = await runLiteLoop({
      messages: [{ role: 'user', content: '查' }],
      tools,
      request: reqRecover,
      authorize: async () => true,
      signal: new AbortController().signal,
    });
    expect(recovered.status).toBe('answered');

    const fatalErr = new AgentError('stale', 'AI 配置已变化');
    const reqFatal = vi.fn().mockRejectedValueOnce(fatalErr);
    const failed = await runLiteLoop({
      messages: [{ role: 'user', content: '查' }],
      tools,
      request: reqFatal,
      authorize: async () => true,
      signal: new AbortController().signal,
    });
    expect(failed.status).toBe('failed');
    expect(failed.error).toBe(fatalErr);

    const beforeErr = new Error('会话已变化');
    const failedBefore = await runLiteLoop({
      messages: [{ role: 'user', content: '查' }],
      tools,
      beforeModelRequest: async () => {
        throw beforeErr;
      },
      request: vi.fn(),
      authorize: async () => true,
      signal: new AbortController().signal,
    });
    expect(failedBefore.status).toBe('failed');
    expect(failedBefore.error).toBe(beforeErr);
  });

  it('达到 maxSteps 后无工具总结；超时返回 budget 且不接纳迟到结果；abort 返回 stopped', async () => {
    const tools: LiteTool[] = [makeTool('ping', async () => ({ ok: true }), {}, {}, [])];

    // maxSteps = 2: step 0 -> tool, step 1 -> tool, final summary with tools=[]
    const reqSteps = vi
      .fn()
      .mockResolvedValueOnce({ tool_calls: [toolCall('c1', 'ping', {})] })
      .mockResolvedValueOnce({ tool_calls: [toolCall('c2', 'ping', {})] })
      .mockResolvedValueOnce({ content: '达到步数上限后的总结' });
    const stepRes = await runLiteLoop({
      messages: [{ role: 'user', content: 'loop' }],
      tools,
      request: reqSteps,
      authorize: async () => true,
      signal: new AbortController().signal,
      maxSteps: 2,
    });
    expect(stepRes.status).toBe('budget');
    expect(reqSteps).toHaveBeenCalledTimes(3);
    expect(reqSteps.mock.calls[2][1]).toEqual([]);

    // timeout
    const reqSlow = vi.fn().mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ content: '迟到结果' }), 200)),
    );
    const timeoutRes = await runLiteLoop({
      messages: [{ role: 'user', content: 'slow' }],
      tools,
      request: reqSlow,
      authorize: async () => true,
      signal: new AbortController().signal,
      timeoutMs: 25,
    });
    expect(timeoutRes.status).toBe('budget');
    expect(timeoutRes.reply).not.toContain('迟到结果');

    // abort
    const ac = new AbortController();
    const reqAbort = vi.fn().mockImplementation(
      (_m, _t, sig: AbortSignal) =>
        new Promise((_res, rej) => sig.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')))),
    );
    setTimeout(() => ac.abort(), 15);
    const stopRes = await runLiteLoop({
      messages: [{ role: 'user', content: 'stop' }],
      tools,
      request: reqAbort,
      authorize: async () => true,
      signal: ac.signal,
    });
    expect(stopRes.status).toBe('stopped');
  });
});
