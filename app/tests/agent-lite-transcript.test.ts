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
  it('第二轮剥离旧 tool_calls 与 tool 载荷，仅保留同范围纯汇总助手复述与用户原话', () => {
    const t = createLiteTranscript();
    t.appendTurn(
      0,
      destA,
      [
        { role: 'user', content: '按天数列打卡' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'query_habits', arguments: '{"terms":["秘密参数"]}' } }],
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
      'user',
    ]);
    const serialized = JSON.stringify(msgs);
    expect(serialized).toContain('手语练习');
    expect(serialized).not.toContain('2026-12-10');
    expect(serialized).not.toContain('秘密参数');
    assertPairingValid(msgs as Array<Record<string, unknown>>);
  });

  it('原件变更或设为 aiExcluded、关闭 autoRecall 时，同步清理受影响与后续同模型轮次的 assistant 摘录且不误删失效后新答复', async () => {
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
        { role: 'assistant', content: '已核对：秘密日记原文内容，偏好为个人偏好记忆原文。' },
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
    t.appendTurn(
      2,
      destA,
      [
        { role: 'user', content: '帮我再总结一下上一轮内容' },
        { role: 'assistant', content: '上一轮摘要仍是：秘密日记原文内容 与 个人偏好记忆原文。' },
      ],
      {},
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
    expect(msgs.filter((m) => (m as { role: string }).role === 'tool')).toEqual([]);
    expect(msgs.filter((m) => (m as { role: string; tool_calls?: unknown }).role === 'assistant' && !Array.isArray(m.tool_calls)).map((m) => (m as { content: string }).content)).toEqual([
      '[此轮引用的本机资料已变更或个人记忆已关闭，原回复内容已移除]',
      '[此轮引用的本机资料已变更或个人记忆已关闭，原回复内容已移除]',
    ]);
    assertPairingValid(msgs as Array<Record<string, unknown>>);

    // 失效发生后新增的新回答，在后续 revalidate 中不应被误清除
    t.appendTurn(
      4,
      destA,
      [
        { role: 'user', content: '好吧，换个新话题' },
        { role: 'assistant', content: '失效后的新回答：周末去散步。' },
      ],
      {},
    );
    await t.revalidate(new AbortController().signal, {
      autoRecall: false,
      onInvalidate: (src) => revoked.push(src),
    });
    const afterNew = t.buildRequestMessages('sys', [{ role: 'user', content: '继续新话题' }], destA, 60_000);
    expect(JSON.stringify(afterNew)).toContain('失效后的新回答：周末去散步。');
    assertPairingValid(afterNew as Array<Record<string, unknown>>);
  });

  it('关闭 autoRecall 时剥离历史 user 消息注入的个人记忆前缀并清理同轮 assistant 回复', async () => {
    const t = createLiteTranscript();
    t.appendTurn(
      0,
      destA,
      [
        { role: 'user', content: '[参考个人记忆：偏好A]\n\n周末去哪玩？' },
        { role: 'assistant', content: '结合你的偏好A，建议去公园。' },
      ],
      {},
    );
    const revoked: string[] = [];
    await t.revalidate(new AbortController().signal, {
      autoRecall: false,
      onInvalidate: (src) => revoked.push(src),
    });
    expect(revoked).toEqual([]);
    const msgs = t.buildRequestMessages('sys', [{ role: 'user', content: '继续' }], destA, 60_000);
    const serialized = JSON.stringify(msgs);
    expect(serialized).not.toContain('偏好A');
    expect(serialized).toContain('周末去哪玩？');
    expect(serialized).toContain('个人记忆已关闭自动使用');
    assertPairingValid(msgs as Array<Record<string, unknown>>);
  });

  it('跨轮超长历史超过上限时按问答对裁剪最早历史，且不携带旧 tool 载荷', () => {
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
    t.appendTurn(
      2,
      destA,
      [
        { role: 'user', content: '超长追问：' + '甲'.repeat(1200) },
        { role: 'assistant', content: '第二轮答复：' + '乙'.repeat(1200) },
      ],
      {},
    );

    const msgs = t.buildRequestMessages('sys', [{ role: 'user', content: '继续分析' }], destA, 3_000);
    expect(JSON.stringify(msgs).length).toBeLessThanOrEqual(3_000);
    const serialized = JSON.stringify(msgs);
    expect(serialized).not.toContain('超长明细记录');
    expect(serialized).toContain('继续分析');
    expect(msgs.filter((m) => (m as { role: string }).role === 'tool')).toEqual([]);
    assertPairingValid(msgs as Array<Record<string, unknown>>);
  });

  it('重新回答截断后续轮次，切换模型端点不包含旧工具观察及曾读本地资料的助手摘录', () => {
    const t = createLiteTranscript();
    t.appendTurn(
      0,
      destA,
      [
        { role: 'user', content: '第一轮' },
        { role: 'assistant', content: '第一轮纯文字答' },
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
        { role: 'assistant', content: '第二轮引用：旧账单敏感摘要' },
      ],
      { c2: { toolName: 'query_ledger', sourceKeys: ['ledger'] } },
    );
    t.appendTurn(
      4,
      destA,
      [
        { role: 'user', content: '第三轮追问' },
        { role: 'assistant', content: '第三轮复述：旧账单敏感摘要' },
      ],
      {},
    );

    // 切换模型 destB 时保留第 1 轮纯文字问答，剥离第 2/3 轮涉及本地资料的工具结果与助手摘录
    const switched = t.buildRequestMessages('sys', [{ role: 'user', content: '新模型问' }], destB, 60_000);
    const switchedText = JSON.stringify(switched);
    expect(switchedText).toContain('第一轮纯文字答');
    expect(switchedText).toContain('该轮已由先前模型完成答复');
    expect(switchedText).toContain('无需重复调用工具重查');
    expect(switchedText).not.toContain('旧分支账单');
    expect(switchedText).not.toContain('旧账单敏感摘要');
    expect(switched.map((m) => (m as { role: string }).role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    assertPairingValid(switched as Array<Record<string, unknown>>);

    // 截断第二轮（draftIndex=2）
    t.truncateFromTurn(2);
    const afterTruncate = t.buildRequestMessages('sys', [{ role: 'user', content: '重答第二轮' }], destA, 60_000);
    expect(JSON.stringify(afterTruncate)).toContain('第一轮纯文字答');
    expect(JSON.stringify(afterTruncate)).not.toContain('旧账单敏感摘要');
    expect(JSON.stringify(afterTruncate)).not.toContain('旧分支账单');
    assertPairingValid(afterTruncate as Array<Record<string, unknown>>);
  });
});
