import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { setNativeTools } from '../src/core/aiChatOptions';
import { createLiteTools, createToolsContext } from '../src/core/agentLite/tools';
import type { LiteReviewPackage } from '../src/core/agentLite/loop';
import { resetLiteSession, runLiteTask } from '../src/core/agentLite/runLiteTask';
import { autoChoice, createSessionSend } from '../src/core/agentLite/sessionSend';
import { setActiveAiKey } from '../src/core/repo/aiProviderRepo';
import { setSetting } from '../src/core/repo/settingsRepo';
import type { ReviewRequest } from '../src/core/repo/taskAgent';
import type { Entry } from '../src/core/types';

const destination = { baseUrl: 'https://example.invalid/v1', model: 'test-model' };
const options = { today: '2026-10-31', question: '核对消费', destination };
const signal = new AbortController().signal;
const day = (n: number) => ({
  from: `2026-10-0${n}`, to: `2026-10-0${n}`, types: ['expense'], where: [], order: 'oldest',
});
function entry(id: number, n: number, note: string, extra: Partial<Entry> = {}): Entry {
  return {
    id, createdAt: 1, updatedAt: 1, deletedAt: 0, occurredAt: +new Date(2026, 9, n, 12, 0, id),
    amount: 2000 + id, type: 'expense', reimburseStatus: 'none', accountId: 1, categoryId: 1, note, ...extra,
  };
}

async function setup(queries: unknown[], mode: 'summary' | 'detail') {
  const ctx = createToolsContext(options);
  const tools = createLiteTools(ctx);
  const query = tools.find((t) => t.schema.function.name === 'query_ledger')!;
  const pkg = (await query.run({ queries }, signal)) as LiteReviewPackage;
  const chosen = pkg.options.find((o) => o.id === mode)!;
  pkg.onApproved!(chosen);
  const tool = tools.find((t) => t.schema.function.name === 'ledger_trial')!;
  const run = (group: number, op = 'inspect', rows?: number[]) =>
    tool.run({ ref: 'L1', group, op, rows }, signal);
  return { run, ctx, chosen, tool };
}

describe('账单试算的逐组许可与脱敏边界', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await setSetting('life.aiEnabled', true);
    await setSetting('ai.baseUrl', destination.baseUrl);
    await setSetting('ai.model', destination.model);
    await db.accounts.add({ id: 1, name: '日常卡', group: 'debit', balance: 500000, hidden: false, countInNetWorth: true, sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.categories.add({ id: 1, name: '日用', kind: 'expense', icon: 'ic-home', sortOrder: 1, createdAt: 1, updatedAt: 1 });
    await db.entries.bulkAdd([
      entry(1, 1, '窗帘 订单号：隐藏原文'),
      entry(2, 1, '订单号：隐藏退款号', { refundFlag: true, refundOfEntryId: 1, amount: 130 }),
      entry(3, 1, '地毯 日常卡'),
      entry(4, 2, '单笔 手机号：隐藏号码'),
    ]);
  });

  it('混合许可下大组只发送原汇总，只有小组能按编号试算，并须重新核对', async () => {
    await db.entries.bulkAdd(Array.from({ length: 51 }, (_, i) => entry(100 + i, 3, '未授权的备注')));
    const { run, ctx, chosen } = await setup([day(3), day(2)], 'detail');
    expect(chosen.detailCount).toBe(1);
    const summary = await run(1);
    expect(summary).toMatchObject({ group: 1, excludedCount: 0, totalFen: 108375 });
    expect(JSON.stringify(summary)).not.toMatch(/remainingRows|未授权的备注|linkedRefundsExcluded/);
    await expect(run(1, 'exclude', [1])).rejects.toThrow('仅获准汇总');
    await expect(run(1, 'restore', [1])).rejects.toThrow('仅获准汇总');
    const small = await run(2, 'exclude', [1]) as LiteReviewPackage;
    expect(small.options).toHaveLength(1);
    expect(small.options[0]).toMatchObject({
      id: 'detail', hasSensitiveDetail: true, detailCount: 1,
      payload: { group: 2, excluded: [{ n: 1, note: '单笔', amountFen: 2004 }], totalFen: 0 },
    });
    small.onLocalOnly!();
    expect(small.record.ledger?.delivery?.phase).toBe('local-only');
    expect(ctx.turnTrials.get('L1:1')?.excluded).toEqual([]);
  });

  it('本轮以及下一轮只复用已核对的字段，排除、退款、恢复、重置都需单独确认', async () => {
    const { run, ctx, chosen } = await setup([day(1)], 'detail');
    expect(JSON.stringify(chosen.payload)).not.toMatch(/隐藏|日常卡/);
    for (const [op, rows] of [['inspect'], ['exclude', [1]], ['restore', [1]], ['reset']] as const) {
      const result = await run(1, op, rows && [...rows]) as LiteReviewPackage;
      expect(result).toMatchObject({ __liteReview: true, toolName: 'ledger_trial', sourceKeys: ['ledger'] });
      const opt = result.options[0];
      expect(opt).toMatchObject({ id: 'detail', hasSensitiveDetail: true, detailCount: 3 });
      expect(JSON.stringify(opt.payload)).not.toMatch(/隐藏|日常卡|日用/);
      if (op === 'exclude') {
        expect(opt.payload).toMatchObject({
          excluded: [{ n: 1, note: '窗帘' }],
          linkedRefundsExcluded: [{ n: 2, linkedToN: 1, amountFen: -130, note: '' }],
        });
      } else {
        expect(opt.payload).toMatchObject({ remainingRows: [{ note: '窗帘' }, { note: '' }, { note: '地毯 …' }] });
      }
      result.onApproved!(opt);
      expect(result.record.ledger?.delivery).toMatchObject({ phase: 'confirmed', detailCount: 3 });
    }
    const next = createToolsContext({ ...options, ledgerRefs: ctx.ledgerRefs, turnCursor: 2 });
    const tool = createLiteTools(next).find((t) => t.schema.function.name === 'ledger_trial')!;
    const review = await tool.run({ ref: 'L1', op: 'inspect' }, signal) as LiteReviewPackage;
    expect(review.options[0].id).toBe('detail');
    expect(JSON.stringify(review.options[0].payload)).not.toMatch(/隐藏|日常卡|日用/);
    await db.entries.update(1, { updatedAt: 2 });
    await expect(review.record.verify(signal)).rejects.toThrow('变化');
  });

  it('单笔汇总即使已获准发送，试算仍须单独核对，不能借机扩为逐笔', async () => {
    const { run } = await setup([day(2)], 'summary');
    const pkg = await run(1) as LiteReviewPackage;
    expect(pkg.options).toHaveLength(1);
    expect(pkg.options[0]).toMatchObject({ id: 'summary', hasSensitiveDetail: true, payload: { totalFen: 2004 } });
    expect(JSON.stringify(pkg.options[0].payload)).not.toMatch(/单笔 手机号|remainingRows|linkedRefundsExcluded/);
    await expect(run(1, 'exclude', [1])).rejects.toThrow('仅获准汇总');
  });

  it('两笔支出中一笔已全部退款，净额仍能反推另一笔，需要重新确认', async () => {
    await db.entries.update(2, { amount: 2001 });
    const { run } = await setup([day(1)], 'summary');
    const pkg = await run(1) as LiteReviewPackage;
    expect(pkg.options[0]).toMatchObject({ id: 'summary', hasSensitiveDetail: true, payload: { totalFen: 2003 } });
  });

  it('只获准自动发送脱敏线索时，试算无法补回从未获准的金额和行号', async () => {
    await setActiveAiKey('synthetic-only');
    const send = await createSessionSend(destination, ['ledger'], day(2));
    const tools = createLiteTools(createToolsContext(options));
    const query = tools.find(t => t.schema.function.name === 'query_ledger')!;
    const trial = tools.find(t => t.schema.function.name === 'ledger_trial')!;
    const pkg = await query.run({ queries: [{ ...day(2), analysis: 'audit' }] }, signal) as LiteReviewPackage;
    const auto = await autoChoice(send, pkg);
    expect(auto?.option.id).toBe('audit');
    expect(JSON.stringify(auto?.option.payload)).not.toMatch(/2004|amountFen|隐藏号码/);
    pkg.onApproved!(auto!.option);
    await expect(trial.run({ ref: 'L1', op: 'inspect' }, signal)).rejects.toThrow('未获准发送金额');
    await expect(trial.run({ ref: 'L1', op: 'exclude', rows: [1] }, signal)).rejects.toThrow('未获准发送金额');
  });

  it('重置一组时保留另一组既有的排除状态', async () => {
    const { run } = await setup([day(1), day(2)], 'detail');
    for (const group of [1, 2]) {
      const pkg = await run(group, 'exclude', [1]) as LiteReviewPackage;
      pkg.onApproved!(pkg.options[0]);
    }
    const reset = await run(2, 'reset') as LiteReviewPackage;
    expect(reset.options[0].payload).toMatchObject({ group: 2, changed: true, totalFen: 2004 });
    reset.onApproved!(reset.options[0]);
    const inspected = await run(1) as LiteReviewPackage;
    expect(inspected.options[0].payload).toMatchObject({ group: 1, changed: false, totalFen: 2003 });
  });

  it.each([true, false])('同一步包含新查询与试算，试算明细必须单独确认（同意 %s）', async (accept) => {
    const sessionKey = 'trial-batch';
    resetLiteSession(sessionKey);
    setNativeTools(destination, true);
    const requests: string[] = [];
    const checks: ReviewRequest[] = [];
    const call = (id: string, name: string, args: object) =>
      ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    const answer = await runLiteTask({
      ...options, signal, sessionKey, check: async () => {},
      confirm: async info => {
        if (info.kind !== 'result') return 'yes';
        checks.push(info);
        if (checks.length === 1) info.onChoose?.('detail');
        if (!accept && info.title.includes('账单试算')) return 'no';
        return 'yes';
      },
      requestFn: async (_, req) => {
        await req.check?.();
        await req.beforeSubmit?.();
        req.onSubmitting?.();
        requests.push(JSON.stringify(req.messages));
        if (requests.length === 1) return { tool_calls: [call('q1', 'query_ledger', { queries: [day(1)] })] };
        if (requests.length === 2) return { tool_calls: [
          call('q2', 'query_ledger', { queries: [day(2)] }),
          call('t', 'ledger_trial', { ref: 'L1', op: 'inspect' }),
        ] };
        return { content: '核对完毕' };
      },
    });
    expect(requests[1]).toContain('窗帘');
    const trial = checks.filter(c => c.title.includes('账单试算'));
    expect(trial).toHaveLength(1);
    expect(trial[0].content).toContain('remainingRows');
    expect(trial[0].accept).toContain('明细');
    expect(checks.filter(c => !c.title.includes('账单试算')).every(c => !c.content.includes('remainingRows'))).toBe(true);
    if (accept) {
      expect(checks).toHaveLength(3);
      expect(requests).toHaveLength(3);
      expect(requests[2].match(/窗帘/g)).toHaveLength(1);
      expect(requests[2]).not.toMatch(/隐藏|日常卡/);
    } else {
      expect(answer.localOnly).toBe(true);
      expect(requests).toHaveLength(2);
    }
  });
});
