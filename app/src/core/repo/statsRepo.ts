/**
 * 拾光 · 统计仓库（statsRepo）
 * 只读聚合查询：收支汇总、分类构成、排行、日历聚合、净资产走势、预算已用。
 *
 * 统计口径（PRD 数据一致性硬规则）：
 * - 转账与借贷不计收支；回收站账单不计任何统计；补账按 occurredAt 归属周期；
 * - 报销口径由设置 'reimburse.countAsIncome' 决定：
 *   · false（冲抵，默认）：已到账报销额从原账单所在周期的支出中扣减，不进收入；
 *   · true（计收入）：已到账报销额按 reimbursedAt 所在周期计入收入，支出不扣减。
 */
import { db } from '../db';
import { dayKey } from './entryRepo';
import { listNetWorthAccounts } from './accountRepo';
import { getSetting } from './settingsRepo';
import type { Entry } from '../types';
import { filterLedgerEntries, summarizeLedgerEntries } from '../ledgerQuery';
import { ledgerItems, type LedgerItem } from '../ledgerEvents';
import { accountEffects } from '../entryEffects';
import { accountingMonthRange } from './periodRepo';
import { listEntryTagLinks } from './tagRepo';

/** 收支汇总结果（分） */
export interface Summary {
  expense: number;
  income: number;
  /** 结余 = income − expense */
  balance: number;
}

/** 'YYYY-MM' → [monthStart, nextMonthStart) 毫秒时间戳 */
export function monthRange(month: string): { from: number; to: number } {
  const [y, m] = month.split('-').map(Number);
  return { from: new Date(y, m - 1, 1).getTime(), to: new Date(y, m, 1).getTime() };
}

/** 取某时间所在自然周（周一起）的范围 [from, to)（按本地自然日构造，兼容夏令时） */
export function weekRange(ts: number): { from: number; to: number } {
  const d = new Date(ts);
  const dow = (d.getDay() + 6) % 7; // 周一=0
  const y = d.getFullYear();
  const m = d.getMonth();
  const monday = d.getDate() - dow;
  return {
    from: new Date(y, m, monday, 0, 0, 0, 0).getTime(),
    to: new Date(y, m, monday + 7, 0, 0, 0, 0).getTime(),
  };
}

/** 'YYYY' → 全年范围 [from, to) */
export function yearRange(year: number): { from: number; to: number } {
  return { from: new Date(year, 0, 1).getTime(), to: new Date(year + 1, 0, 1).getTime() };
}

/** 范围内未删除账单（内部通用取数） */
async function entriesIn(from: number, to: number): Promise<Entry[]> {
  return db.entries.where('[deletedAt+occurredAt]').between([0, from], [0, to], true, false).toArray();
}

/**
 * 统一统计事件集：普通账单按 occurredAt 入选；计收入口径额外按 reimbursedAt
 * 载入报销来源并展开为到账事件。来源账单可早于查询范围。
 */
export async function ledgerEntriesInRange(
  from: number,
  to: number,
  countAsIncome?: boolean,
): Promise<LedgerItem[]> {
  const asIncome = countAsIncome ?? await getSetting('reimburse.countAsIncome');
  const rows = await entriesIn(from, to);
  if (asIncome) {
    const reimbursedSources = await db.entries
      .where('reimburseStatus')
      .equals('done')
      .filter((entry) => entry.deletedAt === 0 && entry.reimbursedAt != null
        && entry.reimbursedAt >= from && entry.reimbursedAt < to)
      .toArray();
    const ids = new Set(rows.map((entry) => entry.id));
    rows.push(...reimbursedSources.filter((entry) => !ids.has(entry.id)));
  }
  return filterLedgerEntries(ledgerItems(rows, asIncome), { from, to });
}

/** 支出统计方向：普通支出为正，退款记录为负。 */
function expenseAmount(entry: Entry): number {
  return entry.refundFlag ? -entry.amount : entry.amount;
}

/**
 * 时间范围收支汇总（含报销口径处理）。
 * @param from 起（含）
 * @param to 止（不含）
 */
export async function rangeSummary(from: number, to: number): Promise<Summary> {
  const countAsIncome = await getSetting('reimburse.countAsIncome');
  const items = await ledgerEntriesInRange(from, to, countAsIncome);
  return itemSummary(items, countAsIncome);
}

/** 月收支汇总。month 形如 '2026-08' */
export async function monthSummary(month: string): Promise<Summary> {
  const { from, to } = await accountingMonthRange(month);
  return rangeSummary(from, to);
}

/** 构建 支出小类 id → 大类 id 的映射（大类映射到自身） */
async function topLevelMap(): Promise<Map<number, number>> {
  const cats = await db.categories.where('kind').equals('expense').toArray();
  const map = new Map<number, number>();
  for (const c of cats) map.set(c.id!, c.parentId ?? c.id!);
  return map;
}

/**
 * 支出分类构成（按大类聚合，冲抵口径已扣减报销额），金额降序。
 * @returns [{ categoryId: 大类 id, amount }]
 */
export async function categoryBreakdown(from: number, to: number): Promise<{ categoryId: number; amount: number }[]> {
  const countAsIncome = await getSetting('reimburse.countAsIncome');
  const [rows, topMap] = await Promise.all([entriesIn(from, to), topLevelMap()]);
  return expenseRanking(rows, countAsIncome, 'categoryId', topMap).map(([categoryId, amount]) => ({ categoryId, amount }));
}

/** 收入分类排行不把报销到账重复归入原支出分类。 */
export async function incomeCategoryBreakdown(from: number, to: number): Promise<{ categoryId: number; amount: number }[]> {
  return incomeRanking(await entriesIn(from, to));
}

export async function merchantRanking(from: number, to: number): Promise<{ merchantId: number; amount: number }[]> {
  const [rows, asIncome] = await Promise.all([entriesIn(from, to), getSetting('reimburse.countAsIncome')]);
  return expenseRanking(rows, asIncome, 'merchantId').map(([merchantId, amount]) => ({ merchantId, amount }));
}

export async function accountRanking(from: number, to: number): Promise<{ accountId: number; amount: number }[]> {
  const [rows, asIncome] = await Promise.all([entriesIn(from, to), getSetting('reimburse.countAsIncome')]);
  return expenseRanking(rows, asIncome, 'accountId').map(([accountId, amount]) => ({ accountId, amount }));
}

export async function tagRanking(from: number, to: number): Promise<{ tagId: number; amount: number }[]> {
  const [rows, asIncome] = await Promise.all([entriesIn(from, to), getSetting('reimburse.countAsIncome')]);
  return tagRankingFrom(rows, asIncome);
}

function itemSummary(items: readonly LedgerItem[], asIncome: boolean): Summary {
  const { expense, income, balance } = summarizeLedgerEntries(items, { reimburseMode: asIncome ? 'income' : 'offset' });
  return { expense, income, balance };
}

function sortedAmounts(amounts: Map<number, number>): [number, number][] {
  return [...amounts].sort((a, b) => b[1] - a[1]);
}

/** 各支出维度复用退款及报销冲抵规则。 */
function expenseRanking(rows: readonly Entry[], asIncome: boolean,
  field: 'categoryId' | 'accountId' | 'merchantId' | 'id', topMap?: Map<number, number>): [number, number][] {
  const amounts = new Map<number, number>();
  for (const row of rows) {
    const id = row[field];
    if (row.type !== 'expense' || id == null) continue;
    const key = topMap?.get(id) ?? id;
    const amount = expenseAmount(row) - (!asIncome && row.reimburseStatus === 'done' ? row.reimbursedAmount ?? 0 : 0);
    amounts.set(key, (amounts.get(key) ?? 0) + amount);
  }
  return sortedAmounts(amounts);
}

function incomeRanking(rows: readonly Entry[]): { categoryId: number; amount: number }[] {
  const amounts = new Map<number, number>();
  for (const row of rows) if (row.type === 'income' && row.categoryId != null) {
    amounts.set(row.categoryId, (amounts.get(row.categoryId) ?? 0) + row.amount);
  }
  return sortedAmounts(amounts).map(([categoryId, amount]) => ({ categoryId, amount }));
}

async function tagRankingFrom(rows: readonly Entry[], asIncome: boolean): Promise<{ tagId: number; amount: number }[]> {
  const expenses = new Map(expenseRanking(rows, asIncome, 'id'));
  if (!expenses.size) return [];
  const links = await listEntryTagLinks([...expenses.keys()]);
  const amounts = new Map<number, number>();
  for (const link of links) {
    const amount = expenses.get(link.entryId);
    if (amount != null) amounts.set(link.tagId, (amounts.get(link.tagId) ?? 0) + amount);
  }
  return sortedAmounts(amounts).map(([tagId, amount]) => ({ tagId, amount }));
}

/** 报表所有维度及趋势共用一次只读快照，不为每个卡片重复读取流水。 */
export async function loadReportStats(from: number, to: number, buckets: readonly { from: number; to: number }[]) {
  return db.transaction('r', [db.entries, db.entryTags, db.categories, db.settings], async () => {
    const asIncome = await getSetting('reimburse.countAsIncome');
    const [items, topMap] = await Promise.all([ledgerEntriesInRange(from, to, asIncome), topLevelMap()]);
    // 保持原范围索引的升序，金额相同的排行仍沿用原先的稳定顺序。
    const rows = items.filter(item => item.kind === 'entry').sort((a, b) => a.occurredAt - b.occurredAt || a.id - b.id);
    return {
      summary: itemSummary(items, asIncome),
      trend: buckets.map(bucket => itemSummary(filterLedgerEntries(items, bucket), asIncome)),
      categories: expenseRanking(rows, asIncome, 'categoryId', topMap).map(([categoryId, amount]) => ({ categoryId, amount })),
      accounts: expenseRanking(rows, asIncome, 'accountId').map(([accountId, amount]) => ({ accountId, amount })),
      merchants: expenseRanking(rows, asIncome, 'merchantId').map(([merchantId, amount]) => ({ merchantId, amount })),
      incomes: incomeRanking(rows),
      tags: await tagRankingFrom(rows, asIncome),
    };
  });
}

/**
 * 日历每日聚合：某月每天的支出/收入/笔数（转账借贷计入笔数但不计金额）。
 * @returns Map<'YYYY-MM-DD', { expense, income, count }>
 */
export async function dailyAggregates(month: string): Promise<Map<string, { expense: number; income: number; count: number }>> {
  const { from, to } = monthRange(month);
  const countAsIncome = await getSetting('reimburse.countAsIncome');
  const rows = await ledgerEntriesInRange(from, to, countAsIncome);
  const map = new Map<string, { expense: number; income: number; count: number }>();
  for (const e of rows) {
    const key = dayKey(e.occurredAt);
    let d = map.get(key);
    if (!d) {
      d = { expense: 0, income: 0, count: 0 };
      map.set(key, d);
    }
    d.count += 1;
    const summary = summarizeLedgerEntries([e], {
      reimburseMode: countAsIncome ? 'income' : 'offset',
    });
    d.expense += summary.expense;
    d.income += summary.income;
  }
  return map;
}

/** 一条账单对「账户总余额」的净影响（分；转账双边抵消为 0，对账调整为单边） */
function netDelta(e: Entry, includedAccounts: ReadonlySet<number>): number {
  // 报销以到账日期单独加入事件，此处只计算原账单本金。
  return accountEffects({ ...e, reimbursedAmount: undefined })
    .filter(effect => includedAccounts.has(effect.accountId)).reduce((sum, effect) => sum + effect.delta, 0);
}

/**
 * 近 N 个月净资产走势：以当前余额为终点，用账单净影响逐月倒推各月末净资产。
 * @param months 月数，默认 6（含当前月，当前月取「现在」时点）
 * @returns 时间升序 [{ month: 'YYYY-MM', net }]
 */
export async function netWorthTrend(months = 6, endingMonth?: string): Promise<{ month: string; net: number }[]> {
  const accounts = await listNetWorthAccounts();
  const includedAccounts = new Set(accounts.map(account => account.id));
  const currentNet = accounts.reduce((sum, account) => sum + account.balance, 0);
  const current = new Date();
  const currentKey = `${current.getFullYear()}-${String(current.getMonth() + 1).padStart(2, '0')}`;
  if (endingMonth && (!/^\d{4}-(0[1-9]|1[0-2])$/.test(endingMonth) || endingMonth > currentKey)) {
    throw new Error('请选择当前或更早的月份');
  }
  const nowD = endingMonth ? new Date(`${endingMonth}-01T12:00:00`) : current;
  // 各月末边界（最早月在前）；最后一项为当前时点
  const bounds: { month: string; end: number }[] = [];
  for (let i = months - 1; i >= 1; i--) {
    const d = new Date(nowD.getFullYear(), nowD.getMonth() - i + 1, 1);
    const m = new Date(nowD.getFullYear(), nowD.getMonth() - i, 1);
    bounds.push({ month: `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}`, end: d.getTime() });
  }
  bounds.push({
    month: `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}`,
    end: endingMonth && endingMonth < currentKey
      ? new Date(nowD.getFullYear(), nowD.getMonth() + 1, 1).getTime() : Date.now(),
  });

  const earliest = bounds[0].end;
  // 最早边界之后的所有账单（含报销到账事件），按时间构造净影响事件
  const rows = await entriesIn(earliest, Infinity);
  const events: { at: number; delta: number }[] = [];
  for (const e of rows) events.push({ at: e.occurredAt, delta: netDelta(e, includedAccounts) });
  const reimbursed = await db.entries
    .where('reimburseStatus')
    .equals('done')
    .filter((e) => e.deletedAt === 0 && e.reimbursedAt != null && e.reimbursedAt >= earliest)
    .toArray();
  for (const e of reimbursed) {
    if (e.reimburseAccountId != null && includedAccounts.has(e.reimburseAccountId)) {
      events.push({ at: e.reimbursedAt!, delta: e.reimbursedAmount ?? 0 });
    }
  }

  // 从当前净资产往回减：某月末净资产 = 当前 − (月末之后所有事件的净影响)
  return bounds.map(({ month, end }) => {
    const after = events.filter((ev) => ev.at >= end).reduce((s, ev) => s + ev.delta, 0);
    return { month, net: currentNet - after };
  });
}

/**
 * 预算已用：月支出按大类聚合（冲抵口径扣减已到账报销额），供预算中心与首页总览同源使用。
 * @returns totalUsed 为全部支出合计；byCategory 仅含有支出的大类
 */
export async function budgetUsage(month: string): Promise<{ totalUsed: number; byCategory: Map<number, number> }> {
  const { from, to } = await accountingMonthRange(month);
  const [rows, topMap, asIncome] = await Promise.all([
    entriesIn(from, to),
    topLevelMap(),
    getSetting('reimburse.countAsIncome'),
  ]);
  const byCategory = new Map<number, number>();
  for (const [categoryId, amount] of expenseRanking(rows, asIncome, 'categoryId', topMap)) {
    byCategory.set(categoryId, amount);
  }
  const totalUsed = itemSummary(ledgerItems(rows, asIncome), asIncome).expense;
  return { totalUsed, byCategory };
}
