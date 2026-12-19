import 'fake-indexeddb/auto';
import * as XLSX from 'xlsx';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { addAccount } from '../src/core/repo/accountRepo';
import { addCategory } from '../src/core/repo/categoryRepo';
import { addEntry, createRefund, findDuplicates } from '../src/core/repo/entryRepo';
import * as moneyMod from '../src/core/money';
import { parseWacaiFile } from '../src/features/import/wacai';
import { WACAI_HEADERS } from '../src/features/backup/excel';
import { parsePaymentFile } from '../src/features/import/payment';
import * as reconMod from '../src/features/import/reconciliation';

function makeXlsxFile(rows: unknown[][], name = 'synthetic.xlsx'): File {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([[...WACAI_HEADERS], ...rows]);
  XLSX.utils.book_append_sheet(wb, ws, '账单');
  const bytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return new File([bytes], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe('v2.1 导入导出边缘精度与查重修复', () => {
  it('parseImportYuanToFen 支持 ≥100 万元、货币符号与精准字符串小数舍入（1.005 → 101 分）', () => {
    const parseImport = (moneyMod as unknown as {
      parseImportYuanToFen?: (v: unknown) => number;
    }).parseImportYuanToFen;
    expect(typeof parseImport).toBe('function');
    expect(parseImport!('1000000')).toBe(100_000_000);
    expect(parseImport!(1000000)).toBe(100_000_000);
    expect(parseImport!('¥1,234,567.89')).toBe(123_456_789);
    expect(parseImport!('￥-50.25')).toBe(-5025);
    expect(parseImport!('1.005')).toBe(101);
    expect(parseImport!('-1.005')).toBe(-101);
  });

  it('挖财导入支持百万级收支/转账、外币转账，并拦截超范围 Excel 序列日期（不逃逸 NaN）', async () => {
    const file = makeXlsxFile([
      ['2026-03-01 09:00:00', '收入', '工资', 1000000, '人民币', '', '储蓄卡', '自己', '', '', '', '百万收入'],
      ['2026-03-01 09:05:00', '转账', '转账', 1000000, '人民币', '', '储蓄卡:-1000000.00, 理财:+1000000.00', '自己', '', '', '', '百万转账'],
      ['2026-03-01 09:10:00', '转账', '转账', 100, '美元', '', '美元卡:-100.00, 储蓄卡:+100.00', '自己', '', '', '', '美元转账'],
      [1e15, '支出', '餐饮/午餐', 30, '人民币', '', '现金', '自己', '', '', '', '非法序列日期'],
    ]);
    const parsed = await parseWacaiFile(file);
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[0]!.amountFen).toBe(100_000_000);
    expect(parsed.rows[1]!.amountFen).toBe(100_000_000);
    expect(parsed.rows[2]!.type).toBe('transfer');
    expect(parsed.rows[2]!.amountFen).toBe(71_400);
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0]!.rowNo).toBe(5);
  });

  it('微信/支付宝 CSV 不因字段内英寸引号吞行，并忽略退款列 "/" 或 "-" 占位符', async () => {
    const csv = [
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注,退款金额(元)',
      '2026-03-02 10:00:00,商户消费,数码店,24"显示器,支出,¥1299.00,零钱,支付成功,WX001,M001,办公,/',
      '2026-03-02 12:00:00,商户消费,快餐店,午餐套餐,支出,¥28.50,零钱,支付成功,WX002,M002,简餐,-',
    ].join('\n');
    const file = new File([csv], 'wechat.csv', { type: 'text/csv' });
    const parsed = await parsePaymentFile(file, 'wechat');
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]!.note).toContain('24"显示器');
    expect(parsed.rows[1]!.amountFen).toBe(2850);
  });

  it('findDuplicates 识别导出回导的负向退款与库内正数 refundFlag 账单为重复', async () => {
    const cashId = await addAccount({ name: '现金', group: 'cash', balance: 50000 });
    const catId = await addCategory({ name: '餐饮', kind: 'expense', icon: 'food' });
    const ts = Date.parse('2026-03-03T12:00:00+08:00');
    const origId = await addEntry({ type: 'expense', amount: 10000, occurredAt: ts, accountId: cashId, categoryId: catId });
    await createRefund({ originalEntryId: origId, amount: 3000, occurredAt: ts + 60_000, accountId: cashId });

    const dups = await findDuplicates(ts + 60_000, 'expense', -3000, cashId);
    expect(dups).toHaveLength(1);
    expect(dups[0]!.refundFlag).toBe(true);
  });

  it('对账单导出对以表格公式字符开头的文本进行前缀转义', () => {
    const safeCell = (reconMod as unknown as {
      safeSpreadsheetText?: (text: string) => string;
    }).safeSpreadsheetText;
    expect(typeof safeCell).toBe('function');
    expect(safeCell!('=CMD|" /C calc"!A0')).toBe("'=CMD|\" /C calc\"!A0");
    expect(safeCell!('+1+1')).toBe("'+1+1");
    expect(safeCell!('-SUM(A1:A2)')).toBe("'-SUM(A1:A2)");
    expect(safeCell!('@SUM(1,2)')).toBe("'@SUM(1,2)");
    expect(safeCell!('餐饮/午餐')).toBe('餐饮/午餐');
  });
});
