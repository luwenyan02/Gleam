/**
 * 拾光 · 账户仓库（accountRepo）
 * 账户 CRUD、隐藏、对账与净资产计算。
 * 硬规则：账户余额由账单驱动增减（见 entryRepo），对账生成「余额调整记录」而非直接改数。
 * 写操作成功后 emit 'accounts-changed'。
 */
import { db, now, stamp } from '../db';
import { ACCOUNT_GROUPS, type Account, type AccountGroup } from '../types';
import { addEntry } from './entryRepo';
import { emitAfterCommit as emit } from './transactionEvents';
import { loanAccountId, loanFundAccountId } from '../loanLedger';

/** 新建账户输入 */
export type NewAccount = Omit<Account, 'id' | 'createdAt' | 'updatedAt' | 'hidden' | 'countInNetWorth' | 'sortOrder'> &
  Partial<Pick<Account, 'hidden' | 'countInNetWorth' | 'sortOrder'>>;

/**
 * 新增账户。
 * @param input name/group/balance（初始余额，分）必填
 * @returns 新账户 id
 */
export async function addAccount(input: NewAccount): Promise<number> {
  if (!Number.isSafeInteger(input.balance)) throw new Error('账户余额必须为整数分');
  validateCreditFields(input.group, input.billingDay, input.repayDay, input.creditLimit);
  const sameGroup = await db.accounts.where('group').equals(input.group).toArray();
  const maxSort = sameGroup.reduce((max, account) => Math.max(max, account.sortOrder), 0);
  const id = await db.accounts.add(
    stamp({
      hidden: false, countInNetWorth: true, creditReminderEnabled: true,
      sortOrder: maxSort + 1, ...input,
    }) as Account,
  );
  emit('accounts-changed', { id });
  return id;
}

async function listAccountEntryIds(accountId: number): Promise<Set<number>> {
  const [a, f, t, r] = await Promise.all([
    db.entries.where('accountId').equals(accountId).primaryKeys(),
    db.entries.where('fromAccountId').equals(accountId).primaryKeys(),
    db.entries.where('toAccountId').equals(accountId).primaryKeys(),
    db.entries.where('reimburseAccountId').equals(accountId).primaryKeys(),
  ]);
  const ids = new Set<number>();
  for (const list of [a, f, t, r]) {
    for (const k of list) if (typeof k === 'number') ids.add(k);
  }
  return ids;
}

/**
 * 更新账户基本信息（名称/备注/还款日/排序等）。
 * 注意：不允许经此改 balance——余额只能由账单或对账驱动。
 */
export async function updateAccount(
  id: number,
  patch: Partial<Omit<Account, 'id' | 'balance' | 'createdAt' | 'updatedAt'>>,
): Promise<void> {
  await db.transaction('rw', [db.accounts, db.entries, db.creditStatements], async () => {
    const current = await db.accounts.get(id);
    if (!current) throw new Error(`账户不存在：${id}`);
    const changes = { ...patch };
    const group = patch.group ?? current.group;
    if (!ACCOUNT_GROUPS.includes(group)) throw new Error('请选择正确的账户类型');
    if (group !== current.group) {
      const refIds = await listAccountEntryIds(id);
      const refEntries = refIds.size ? await db.entries.bulkGet([...refIds]) : [];
      const invalidLoan = refEntries.find((entry) => entry && entry.type === 'loan' && (
        (loanAccountId(entry) === id && group !== 'receivable')
        || (loanFundAccountId(entry) === id && group === 'receivable')
      ));
      if (invalidLoan) throw new Error('该类型与历史借贷的资金/应收应付角色冲突');
      if (current.group === 'credit' && await db.creditStatements.where('accountId').equals(id).count()) {
        throw new Error('已有信用卡账单的账户不能修改类型');
      }
      if (group !== 'credit') {
        changes.creditLimit = undefined;
        changes.billingDay = undefined;
        changes.repayDay = undefined;
      }
      const peers = await db.accounts.where('group').equals(group).toArray();
      changes.sortOrder = peers.reduce((max, account) => Math.max(max, account.sortOrder), 0) + 1;
    }
    const next = { ...current, ...changes };
    validateCreditFields(group, next.billingDay, next.repayDay, next.creditLimit);
    await db.accounts.update(id, { ...changes, updatedAt: now() });
  });
  emit('accounts-changed', { id });
}

/**
 * 删除账户。要求先处理关联账单（存在未删除关联账单时抛错），不进回收站。
 */
export async function deleteAccount(id: number): Promise<void> {
  await db.transaction('rw', [db.accounts, db.entries, db.recurringRules, db.creditStatements, db.quickTemplates, db.settings], async () => {
    const account = await db.accounts.get(id);
    if (!account) return;
    if (account.balance !== 0) throw new Error('仅余额为 0 的空账户可以删除');
    const historicalEntries = (await listAccountEntryIds(id)).size;
    if (historicalEntries > 0) throw new Error(`该账户仍有 ${historicalEntries} 笔历史业务引用，不能删除`);
    const recurring = await db.recurringRules
      .filter((rule) => rule.accountId === id || rule.transferToAccountId === id)
      .count();
    if (recurring > 0) throw new Error(`该账户仍被 ${recurring} 条周期账引用，不能删除`);
    const pendingRow = await db.settings.get('recurring.pendingConfirms');
    const pendingList = Array.isArray(pendingRow?.value) ? pendingRow.value as Array<{ accountId?: number; transferToAccountId?: number }> : [];
    const pendingCount = pendingList.filter((item) => item.accountId === id || item.transferToAccountId === id).length;
    if (pendingCount > 0) throw new Error(`该账户仍有 ${pendingCount} 条待确认周期账引用，不能删除`);
    const templates = await db.quickTemplates.filter(template => template.accountId === id).count();
    if (templates > 0) throw new Error(`该账户仍被 ${templates} 个速记模板引用，请先修改模板账户`);
    const statements = await db.creditStatements.where('accountId').equals(id).count();
    if (statements > 0) throw new Error(`该账户仍有 ${statements} 期信用卡账单，不能删除`);
    await db.accounts.delete(id);
  });
  emit('accounts-changed', { id });
}

/** 隐藏 / 恢复显示账户 */
export async function setAccountHidden(id: number, hidden: boolean): Promise<void> {
  await db.accounts.update(id, { hidden, updatedAt: now() });
  emit('accounts-changed', { id });
}

/** 单独设置净资产统计口径，不改变账户显示状态。 */
export async function setAccountCountInNetWorth(id: number, countInNetWorth: boolean): Promise<void> {
  await db.accounts.update(id, { countInNetWorth, updatedAt: now() });
  emit('accounts-changed', { id });
}

/** 账户只在所属分组内上移或下移；其他分组的 sortOrder 不参与交换。 */
export async function reorderAccountWithinGroup(id: number, direction: 'up' | 'down'): Promise<void> {
  await db.transaction('rw', db.accounts, async () => {
    const account = await db.accounts.get(id);
    if (!account) throw new Error(`账户不存在：${id}`);
    const rows = (await db.accounts.where('group').equals(account.group).toArray())
      .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
    const index = rows.findIndex(row => row.id === id);
    const swapIndex = index + (direction === 'up' ? -1 : 1);
    if (index < 0 || swapIndex < 0 || swapIndex >= rows.length) return;
    const slots = rows.map(row => row.sortOrder).sort((a, b) => a - b);
    [rows[index], rows[swapIndex]] = [rows[swapIndex], rows[index]];
    const changedAt = now();
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].sortOrder !== slots[i]) await db.accounts.update(rows[i].id, { sortOrder: slots[i], updatedAt: changedAt });
    }
  });
  emit('accounts-changed', { id });
}

function validateCreditFields(
  group: AccountGroup,
  billingDay?: number,
  repayDay?: number,
  creditLimit?: number,
): void {
  for (const [label, value] of [['账单日', billingDay], ['还款日', repayDay]] as const) {
    if (value != null && (!Number.isInteger(value) || value < 1 || value > 31)) throw new Error(`${label}须为 1-31 的整数`);
  }
  if (creditLimit != null && (!Number.isSafeInteger(creditLimit) || creditLimit <= 0)) {
    throw new Error('信用额度须为大于 0 的整数分');
  }
  if (group !== 'credit' && (billingDay != null || repayDay != null || creditLimit != null)) {
    throw new Error('仅信用卡账户可设置信用额度、账单日和还款日');
  }
}

export interface CreditLimitStatus {
  limit: number;
  remaining: number;
  overLimit: number;
}

/** 信用卡可用额度：信用额度 + 当前余额（信用卡欠款余额为负）。 */
export function creditLimitStatus(account: Account): CreditLimitStatus | undefined {
  if (account.group !== 'credit' || account.creditLimit == null
    || !Number.isSafeInteger(account.creditLimit) || account.creditLimit <= 0) return undefined;
  const available = account.creditLimit + account.balance;
  if (!Number.isSafeInteger(available)) return undefined;
  return {
    limit: account.creditLimit,
    remaining: Math.max(0, available),
    overLimit: Math.max(0, -available),
  };
}

/**
 * 对账：把账户余额调整到 targetBalance。
 * 差额增加生成收入，差额减少生成支出；由账单联动余额并计入收支，而非直接改数。
 * @param id 账户 id
 * @param targetBalance 对账后的余额（分）
 * @returns 生成的调整账单 id；余额无差异时返回 undefined
 */
export async function reconcileAccount(id: number, targetBalance: number): Promise<number | undefined> {
  return db.transaction('rw', [db.entries, db.accounts, db.entryTags], async () => {
    const preview = await previewReconcileAccount(id, targetBalance);
    if (preview.difference === 0) return undefined;
    return addEntry({
      type: preview.difference > 0 ? 'income' : 'expense',
      amount: Math.abs(preview.difference),
      occurredAt: now(),
      accountId: id,
      note: '余额对账调整',
      reconcileBeforeBalance: preview.currentBalance,
      reconcileTargetBalance: preview.targetBalance,
    });
  });
}

export interface ReconcilePreview {
  accountId: number;
  currentBalance: number;
  targetBalance: number;
  difference: number;
}

/** 对账写入前的稳定预览；确认时 reconcileAccount 会重新读取余额，避免陈旧差额。 */
export async function previewReconcileAccount(id: number, targetBalance: number): Promise<ReconcilePreview> {
  if (!Number.isSafeInteger(targetBalance)) throw new Error('实际余额必须为整数分');
  const account = await db.accounts.get(id);
  if (!account) throw new Error(`账户不存在：${id}`);
  const difference = targetBalance - account.balance;
  if (!Number.isSafeInteger(difference)) throw new Error('对账差额超出安全范围');
  return { accountId: id, currentBalance: account.balance, targetBalance, difference };
}

/** 单个账户 */
export async function getAccount(id: number): Promise<Account | undefined> {
  return db.accounts.get(id);
}

/**
 * 账户列表，按 sortOrder 排序。
 * @param includeHidden 是否包含隐藏账户（默认包含，UI 自行分区）
 */
export async function listAccounts(includeHidden = true): Promise<Account[]> {
  const rows = await db.accounts.orderBy('sortOrder').toArray();
  return includeHidden ? rows : rows.filter((a) => !a.hidden);
}

/** 按分组返回账户（保持组内 sortOrder），供账户页分组渲染 */
export async function listAccountsByGroup(): Promise<Record<AccountGroup, Account[]>> {
  const rows = await listAccounts();
  const grouped = {} as Record<AccountGroup, Account[]>;
  for (const group of ACCOUNT_GROUPS) grouped[group] = [];
  for (const a of rows) grouped[a.group].push(a);
  return grouped;
}

/**
 * 净资产计算：总资产（正余额和）、总负债（负余额和，返回正数）、净资产。
 * 隐藏账户按「设置 + 账户级 countInNetWorth」双重口径过滤：
 * 设置关闭时，隐藏且 countInNetWorth=false 的账户不计入。
 */
export async function listNetWorthAccounts(): Promise<Account[]> {
  const rows = await db.accounts.toArray();
  return rows.filter(account => account.countInNetWorth !== false);
}

export async function getNetWorth(): Promise<{ assets: number; debts: number; net: number }> {
  const rows = await listNetWorthAccounts();
  let assets = 0;
  let debts = 0;
  for (const a of rows) {
    if (a.balance >= 0) assets += a.balance;
    else debts += -a.balance;
  }
  return { assets, debts, net: assets - debts };
}
