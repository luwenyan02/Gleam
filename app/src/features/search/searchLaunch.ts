import type { LedgerQuery } from '../../core/ledgerQuery';
import { openSubpage } from '../shell/router';

export interface PendingLedgerSearch {
  query: LedgerQuery;
  title?: string;
  accountScope?: number;
}

let pendingLedgerSearch: PendingLedgerSearch | undefined;

/** 从报表、首页或账户页进入携带相同条件的统一明细查询（不把整个 search 模块拖入主包）。 */
export function openLedgerSearch(query: LedgerQuery, title?: string): void {
  pendingLedgerSearch = { query, title };
  openSubpage('sp-search');
}

/** 账户详情内搜索始终限定该账户，日期和其他条件仍可调整。 */
export function openAccountSearch(accountId: number, name: string): void {
  pendingLedgerSearch = { query: { accountIds: [accountId] }, title: `${name} · 搜索`, accountScope: accountId };
  openSubpage('sp-search');
}

/** 读取并消费待打开的预设搜索条件（仅由 sp-search 渲染时调用）。 */
export function consumePendingLedgerSearch(): PendingLedgerSearch | undefined {
  const next = pendingLedgerSearch;
  pendingLedgerSearch = undefined;
  return next;
}
