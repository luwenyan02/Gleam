import { describe, expect, it } from 'vitest';
import { applyMoneyCheck, extractCnyAmountsFen } from '../src/core/agentLite/money';

describe('agent-lite exact money check', () => {
  it('提取各种常见人民币写法且不误伤日期、序号、天数和版本号', () => {
    const text = '2026-12-17 第 2 笔支出 165.55 元，v2.0.0 版本打卡 14 天；另有 ¥62.8、￥1,234.50、31.5元、26.40块 和表格 98.76 合计。';
    expect(extractCnyAmountsFen(text)).toEqual([16555, 6280, 123450, 3150, 2640, 9876]);
  });

  it('精确白名单放行已观察金额、试算净排除额与用户原话中的预算数', () => {
    const observations = [
      {
        tool: 'query_ledger',
        args: {},
        value: {
          groups: [
            {
              summary: { expenseFen: 23955 },
              rows: [
                { n: 1, amountFen: 11025 },
                { n: 2, amountFen: 6280 },
                { n: 3, amountFen: -1520 },
              ],
            },
          ],
        },
      },
    ];
    const trials = [
      {
        ref: 'L1',
        group: 1,
        changed: true,
        excluded: [{ n: 2, amountFen: 6280, note: '台灯' }],
        linkedRefundsExcluded: [{ n: 3, amountFen: -1520, linkedToN: 2, note: '退款' }],
        totalFen: 16555,
        originalTotalFen: 23955,
      },
    ];

    const res = applyMoneyCheck({
      reply: '预算 200 元，原合计 239.55 元，已扣退款 15.20 元，共排除 74.00 元，剩余 165.55 元。',
      userQuestion: '预算 200 元，去掉这两笔后还剩多少？',
      observations,
      trials,
    });

    expect(res.unverifiedAmounts).toEqual([]);
    expect(res.reply).toBe('预算 200 元，原合计 239.55 元，已扣退款 15.20 元，共排除 74.00 元，剩余 165.55 元。');
  });

  it('拦截重复扣退款错额 224.35（禁止任意和/差白名单）且保留原回答不整段替换', () => {
    const observations = [
      {
        tool: 'query_ledger',
        args: {},
        value: {
          groups: [
            {
              summary: { expenseFen: 23955 },
              rows: [
                { n: 2, amountFen: 6280 },
                { n: 3, amountFen: -1520 },
              ],
            },
          ],
        },
      },
    ];

    const res = applyMoneyCheck({
      reply: '十一月净支出为 224.35 元。',
      userQuestion: '十一月花了多少？',
      observations,
      trials: [],
    });

    expect(res.unverifiedAmounts).toEqual(['224.35 元']);
    expect(res.reply).toContain('十一月净支出为 224.35 元。');
    expect(res.reply).toContain('以下金额无法与本次查询结果对应，请以账本为准：224.35 元');
  });

  it('试算 changed=true 却只报旧额时附加最新合计提示；changed=false 时统一附未排除提示', () => {
    const obs = [{ tool: 'query_ledger', args: {}, value: { groups: [{ summary: { expenseFen: 23955 } }] } }];

    const adjustedButOld = applyMoneyCheck({
      reply: '当前合计为 239.55 元。',
      userQuestion: '排除这两笔后剩多少？',
      observations: obs,
      trials: [
        {
          ref: 'L1',
          group: 1,
          changed: true,
          excluded: [{ n: 2, amountFen: 6280, note: '台灯' }],
          linkedRefundsExcluded: [],
          totalFen: 16555,
          originalTotalFen: 23955,
        },
      ],
    });
    expect(adjustedButOld.reply).toContain('当前合计为 239.55 元。');
    expect(adjustedButOld.reply).toContain('当前试算已调整，最新合计为 165.55 元（原合计 239.55 元），请以下方试算卡片为准。');

    const inspectOnly = applyMoneyCheck({
      reply: '目前一共 239.55 元。',
      userQuestion: '排除这两笔后剩多少？',
      observations: obs,
      trials: [
        {
          ref: 'L1',
          group: 1,
          changed: false,
          excluded: [],
          linkedRefundsExcluded: [],
          totalFen: 23955,
          originalTotalFen: 23955,
        },
      ],
    });
    expect(inspectOnly.reply).toContain('目前一共 239.55 元。');
    expect(inspectOnly.reply).toContain('本次仅查看试算状态，未排除任何流水，当前仍为原始合计 239.55 元。');
  });
});
