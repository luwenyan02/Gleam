import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { setNativeTools } from '../src/core/aiChatOptions';
import { setSetting } from '../src/core/repo/settingsRepo';
import { setActiveAiKey } from '../src/core/repo/aiProviderRepo';
import { createLiteTools, createToolsContext } from '../src/core/agentLite/tools';
import type { LiteReviewPackage } from '../src/core/agentLite/loop';
import { autoSendFieldSummary } from '../src/features/life/taskPanel';
import { shouldResetLiteOnSettingChange } from '../src/features/life/lifeChat';

const destination = { baseUrl: 'https://edge.example.invalid/v1', model: 'example' };
const today = '2026-08-28';

beforeEach(async () => {
  await db.delete();
  await db.open();
  await setSetting('life.aiEnabled', true);
  await setSetting('life.autoRecall', true);
  await setSetting('ai.baseUrl', destination.baseUrl);
  await setSetting('ai.model', destination.model);
  await setActiveAiKey('synthetic-edge-key');
  setNativeTools(destination, true);
  await db.accounts.add({ id: 1, name: '常用卡', group: 'debit', balance: 9000, hidden: false, countInNetWorth: true, sortOrder: 1, createdAt: 1, updatedAt: 1 });
  await db.entries.bulkAdd([1, 2].map((id) => ({
    id, type: 'expense' as const, amount: 1500 * id, accountId: 1, note: `条目${id}`,
    occurredAt: +new Date(2026, 7, id, 12), deletedAt: 0, reimburseStatus: 'none' as const, createdAt: 1, updatedAt: 1,
  })));
});

describe('v2.2.2 会话级自动发送授权边界修复', () => {
  it('ledger_trial 在核对取消或仅看本机时不污染 session.ledgerRefs 排除状态', async () => {
    const signal = new AbortController().signal;
    const ctx = createToolsContext({ today, question: '查账试算', destination, turnCursor: 1 });
    const tools = createLiteTools(ctx);
    const query = tools.find((t) => t.schema.function.name === 'query_ledger')!;
    const trial = tools.find((t) => t.schema.function.name === 'ledger_trial')!;

    const qPkg = await query.run({
      queries: [{ from: '2026-08-01', to: today, types: ['expense'], where: [], analysis: 'detail' }],
    }, signal) as LiteReviewPackage;
    qPkg.onApproved!(qPkg.options.find((o) => o.id === 'detail')!);

    // 触发排除第 1 行，但不调用 onApproved（模拟用户在核对面板点击取消/停止）
    const abortedPkg = await trial.run({ ref: 'L1', op: 'exclude', rows: [1] }, signal) as LiteReviewPackage;
    expect(abortedPkg.__liteReview).toBe(true);
    const inspectAfterAbort = await trial.run({ ref: 'L1', op: 'inspect' }, signal) as LiteReviewPackage;
    expect((inspectAfterAbort.options[0].payload as { excluded: unknown[]; totalFen: number }).excluded).toHaveLength(0);
    expect((inspectAfterAbort.options[0].payload as { totalFen: number }).totalFen).toBe(4500);

    // 触发排除第 1 行，用户选择「只看本机」：本轮可见试算卡，但 session.ledgerRefs 不保留未批准排除
    const localPkg = await trial.run({ ref: 'L1', op: 'exclude', rows: [1] }, signal) as LiteReviewPackage;
    localPkg.onLocalOnly!();
    expect(ctx.turnTrials.get('L1:1')?.excluded).toHaveLength(1);
    const inspectAfterLocal = await trial.run({ ref: 'L1', op: 'inspect' }, signal) as LiteReviewPackage;
    expect((inspectAfterLocal.options[0].payload as { excluded: unknown[]; totalFen: number }).excluded).toHaveLength(0);
    expect((inspectAfterLocal.options[0].payload as { totalFen: number }).totalFen).toBe(4500);

    // 显式批准后才持久到 session.ledgerRefs
    const approvedPkg = await trial.run({ ref: 'L1', op: 'exclude', rows: [1] }, signal) as LiteReviewPackage;
    approvedPkg.onApproved!(approvedPkg.options[0]);
    const inspectAfterApprove = await trial.run({ ref: 'L1', op: 'inspect' }, signal) as LiteReviewPackage;
    expect((inspectAfterApprove.options[0].payload as { excluded: unknown[]; totalFen: number }).excluded).toHaveLength(1);
    expect((inspectAfterApprove.options[0].payload as { totalFen: number }).totalFen).toBe(1500);
  });

  it('autoSendFieldSummary 如实披露账单、打卡逐日日期与待办备注正文', () => {
    expect(autoSendFieldSummary(new Set(['ledger']))).toContain('脱敏备注');
    expect(autoSendFieldSummary(new Set(['habits']))).toContain('逐日日期');
    expect(autoSendFieldSummary(new Set(['plans']))).toContain('备注正文');
    expect(autoSendFieldSummary(new Set(['wish', 'memory']))).toBe('');
    const combined = autoSendFieldSummary(new Set(['ledger', 'habits', 'plans']));
    expect(combined).toContain('账单');
    expect(combined).toContain('打卡');
    expect(combined).toContain('待办');
  });

  it('ai.apiKey 变更触发即时重置会话授权状态', () => {
    expect(shouldResetLiteOnSettingChange('ai.apiKey')).toBe(true);
    expect(shouldResetLiteOnSettingChange('ai.model')).toBe(true);
    expect(shouldResetLiteOnSettingChange('ai.baseUrl')).toBe(true);
    expect(shouldResetLiteOnSettingChange('life.aiEnabled')).toBe(true);
    expect(shouldResetLiteOnSettingChange('theme.mode')).toBe(false);
  });
});
