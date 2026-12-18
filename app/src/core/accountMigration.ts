import type { Account } from './types';

// v1 只排除全局开关关闭、且未单独计入的隐藏账户。直接升级和备份恢复须沿用同一口径。
export function migrateV1Account(account: Partial<Account>, includeHidden: boolean): void {
  account.countInNetWorth = !account.hidden || includeHidden || account.countInNetWorth === true;
  if (typeof account.creditReminderEnabled !== 'boolean') account.creditReminderEnabled = true;
}
