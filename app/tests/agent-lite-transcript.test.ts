import { describe, expect, it } from 'vitest';
import { createLiteTranscript } from '../src/core/agentLite/transcript';

const destA = { baseUrl: 'https://api.a.invalid/v1', model: 'model-1' };
const destB = { baseUrl: 'https://api.a.invalid/v1', model: 'model-2' };

function assertPairingValid(messages: Array<Record<string, unknown>>) {
  const expectedToolIds: string[] = [];
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls as Array<{ id: string }>) expectedToolIds.push(tc.id);
    } else if (m.role === 'tool') {
      const nextId = expectedToolIds.shift();
      expect(m.tool_call_id).toBe(nextId);
    }
  }
  expect(expectedToolIds).toEqual([]);
}

describe('agent-lite linear transcript', () => {
  it('第二轮完整保留第一轮用户原话、工具调用顺序与助手回答', () => {
    const t = createLiteTranscript();
    t.appendTurn(
      0,
      destA,
      [
        { role: 'user', content: '按天数列打卡' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'query_habits', arguments: '{}' } }],
        },
        {
          role: 'tool',
          tool_call_id: 'c1',
          content: JSON.stringify({ items: [{ name: '早睡', days: 12 }, { name: '手语练习', days: 4, dates: ['2026-12-10'] }] }),
        },
        { role: 'assistant', content: '1. 早睡 12 天；2. 手语练习 4 天。' },
      ],
      {
        c1: { toolName: 'query_habits', sourceKeys: ['habits'], summaryText: '{"compressed":true,"tool":"query_habits","items":2}' },
      },
    );

    const msgs = t.buildRequestMessages('系统提示', [{ role: 'user', content: '第二个是哪天开始的？' }], destA, 60_000);
    expect(msgs.map((m) => (m as { role: string }).role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
    expect(JSON.stringify(msgs)).toContain('手语练习');
    assertPairingValid(msgs as Array<Record<string, unknown>>);
  });

  it('原件变更或设为 aiExcluded、关闭 autoRecall 时，续轮前脱敏占位并撤销对应授权', async () => {
    const t = createLiteTranscript();
    let diaryExcluded = false;
    t.appendTurn(
      0,
      destA,
      [
        { role: 'user', content: '查日记和记忆' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'query_life', arguments: '{"sources":["diary"]}' } },
            { id: 'c2', type: 'function', function: { name: 'query_life', arguments: '{"sources":["memory"]}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ items: [{ excerpt: '秘密日记原文内容' }] }) },
        { role: 'tool', tool_call_id: 'c2', content: JSON.stringify({ items: [{ excerpt: '个人偏好记忆原文' }] }) },
        { role: 'assistant', content: '已核对。' },
      ],
      {
        c1: {
          toolName: 'query_life',
          sourceKeys: ['diary'],
          verify: async () => {
            if (diaryExcluded) throw new Error('原件已设为排除 AI');
          },
        },
        c2: {
          toolName: 'query_life',
          sourceKeys: ['memory'],
        },
      },
    );

    diaryExcluded = true;
    const revoked: string[] = [];
    await t.revalidate(new AbortController().signal, {
      autoRecall: false,
      onInvalidate: (src) => revoked.push(src),
    });

    expect(revoked).toEqual(['diary', 'memory']);
    const msgs = t.buildRequestMessages('sys', [{ role: 'user', content: '继续' }], destA, 60_000);
    const serialized = JSON.stringify(msgs);
    expect(serialized).not.toContain('秘密日记原文内容');
    expect(serialized).not.toContain('个人偏好记忆原文');
    expect(msgs.filter((m) => (m as { role: string }).role === 'tool').every((m) => String((m as { content: string }).content).includes('"stale":true'))).toBe(true);
    assertPairingValid(msgs as Array<Record<string, unknown>>);
  });

  it('超过 60,000 字符时仅压缩最早 tool 消息的 content，不破坏 tool_calls 配对', () => {
    const t = createLiteTranscript();
    const bigPayload = JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ n: i + 1, note: '超长明细记录'.repeat(30) })) });
    t.appendTurn(
      0,
      destA,
      [
        { role: 'user', content: '查第一笔' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'query_ledger', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: bigPayload },
        { role: 'assistant', content: '第一轮答复保留。' },
      ],
      {
        c1: { toolName: 'query_ledger', sourceKeys: ['ledger'], summaryText: '{"compressed":true,"tool":"query_ledger","totalRows":400}' },
      },
    );

    const msgs = t.buildRequestMessages('sys', [{ role: 'user', content: '继续分析' }], destA, 60_000);
    expect(JSON.stringify(msgs).length).toBeLessThanOrEqual(60_000);
    const serialized = JSON.stringify(msgs);
    expect(serialized).toContain('查第一笔');
    expect(serialized).toContain('第一轮答复保留。');
    const toolMsg = msgs.find((m) => (m as { role: string }).role === 'tool') as { content: string };
    expect(toolMsg.content).toContain('"compressed":true');
    assertPairingValid(msgs as Array<Record<string, unknown>>);
  });

  it('重新回答截断后续轮次，切换模型端点不包含旧工具观察', () => {
    const t = createLiteTranscript();
    t.appendTurn(
      0,
      destA,
      [
        { role: 'user', content: '第一轮' },
        { role: 'assistant', content: '第一轮答' },
      ],
      {},
    );
    t.appendTurn(
      2,
      destA,
      [
        { role: 'user', content: '第二轮' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c2', type: 'function', function: { name: 'query_ledger', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c2', content: '{"secret":"旧分支账单"}' },
        { role: 'assistant', content: '第二轮作废答' },
      ],
      { c2: { toolName: 'query_ledger', sourceKeys: ['ledger'] } },
    );

    // 切换模型 destB 时不包含 destA 的工具结果
    const switched = t.buildRequestMessages('sys', [{ role: 'user', content: '新模型问' }], destB, 60_000);
    expect(JSON.stringify(switched)).not.toContain('旧分支账单');
    assertPairingValid(switched as Array<Record<string, unknown>>);

    // 截断第二轮（draftIndex=2）
    t.truncateFromTurn(2);
    const afterTruncate = t.buildRequestMessages('sys', [{ role: 'user', content: '重答第二轮' }], destA, 60_000);
    expect(JSON.stringify(afterTruncate)).toContain('第一轮答');
    expect(JSON.stringify(afterTruncate)).not.toContain('第二轮作废答');
    expect(JSON.stringify(afterTruncate)).not.toContain('旧分支账单');
    assertPairingValid(afterTruncate as Array<Record<string, unknown>>);
  });
});
