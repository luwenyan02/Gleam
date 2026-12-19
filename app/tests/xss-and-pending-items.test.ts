import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { exportAll, TABLE_NAMES, type TableDump } from '../src/core/repo/backupRepo';
import { buildSkbak, parseSkbak } from '../src/features/backup/skbak';
import { rawCardHtml, readyCardHtml } from '../src/features/ai-inbox/aiInbox';
import { recurringFormLabelsHtml } from '../src/features/recurring/recurring';

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe('XSS 转义与 AI 待确认队列恢复校验', () => {
  it('周期账表单对账户名与分类名执行 HTML 转义', () => {
    const html = recurringFormLabelsHtml({
      type: 'expense',
      transferLabel: '<svg onload="evil(1)">',
      categoryLabel: '餐饮<img src=x onerror=alert(1)>',
      accountLabel: '招行"><script>evil()</script>',
    });
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;svg onload=&quot;evil(1)&quot;&gt;');
    expect(html).toContain('餐饮&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('招行&quot;&gt;&lt;script&gt;evil()&lt;/script&gt;');
  });

  it('AI 收件箱卡片转义 tempId 并收敛非有限 confidence', () => {
    const payload = 'id"><img src=x onerror=alert(1)>';
    const ready = readyCardHtml({
      tempId: payload,
      status: 'ready',
      source: 'paste',
      type: 'expense',
      amount: 1200,
      confidence: '<svg/onload=1>' as unknown as number,
      createdAt: 1788796800000,
    });
    expect(ready).not.toContain('<img');
    expect(ready).not.toContain('<svg');
    expect(ready).toContain('data-temp="id&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"');
    expect(ready).toContain('置信 0%');

    const raw = rawCardHtml({
      tempId: payload,
      status: 'failed',
      source: 'paste',
      error: '<b>boom</b>',
      createdAt: 1788796800000,
    });
    expect(raw).not.toContain('<img');
    expect(raw).not.toContain('<b>');
    expect(raw).toContain('data-temp="id&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"');
  });

  it('parseSkbak 拒绝结构损坏或含非法 tempId/confidence 的 ai.pendingItems，接受合法项', async () => {
    const base = await exportAll();
    const withPending = (value: unknown): TableDump => ({
      ...Object.fromEntries(TABLE_NAMES.map((n) => [n, [...(base[n] ?? [])]])),
      settings: [{ key: 'ai.pendingItems', value, updatedAt: 1 }],
    } as TableDump);

    const validBlob = await buildSkbak(withPending([{
      tempId: 'pending-123e4567',
      status: 'ready',
      source: 'paste',
      type: 'expense',
      amount: 2500,
      categoryName: '餐饮/午餐',
      accountName: '现金',
      confidence: 88,
      createdAt: 1788796800000,
    }]));
    await expect(parseSkbak(await validBlob.arrayBuffer())).resolves.toMatchObject({ manifest: { schemaVersion: 6 } });

    const invalidCases: unknown[] = [
      'not-an-array',
      [{ tempId: '"><img src=x onerror=1>', status: 'ready', source: 'paste', createdAt: 1 }],
      [{ tempId: 'ok-1', status: 'hacked', source: 'paste', createdAt: 1 }],
      [{ tempId: 'ok-1', status: 'ready', source: 'paste', confidence: 'NaN', createdAt: 1 }],
      [{ tempId: 'ok-1', status: 'ready', source: 'paste', attachmentId: 9999, createdAt: 1 }],
    ];
    for (const bad of invalidCases) {
      const blob = await buildSkbak(withPending(bad));
      await expect(parseSkbak(await blob.arrayBuffer())).rejects.toThrow('待确认');
    }
  });
});
