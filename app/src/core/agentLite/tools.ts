import type { LiteSource, LiteTool } from './loop';
import { canUseLiteWebSearch, type ToolsContext } from './tools/context';
import { createExternalTools } from './tools/externalTools';
import { createLedgerTools } from './tools/ledgerTool';
import { createLifeTools } from './tools/lifeTools';

export {
  canUseLiteWebSearch,
  createToolsContext,
  type ApprovedLedgerLevel,
  type LedgerRefEntry,
  type LiteTrialExcludedItem,
  type LiteTrialLinkedItem,
  type LiteTrialSnapshot,
  type ToolsContext,
} from './tools/context';

export function createLiteTools(ctx: ToolsContext): LiteTool[] {
  const allowedSet = ctx.allowedSources?.length ? new Set<LiteSource>(ctx.allowedSources) : undefined;
  const { queryLedger, ledgerTrial } = createLedgerTools(ctx);
  const { queryLife, queryPlans, queryHabits, queryRecords } = createLifeTools(ctx, allowedSet);
  const { draftAction, webSearch } = createExternalTools(ctx);

  const tools: LiteTool[] = [];
  if (!allowedSet || allowedSet.has('ledger')) tools.push(queryLedger);
  if (!allowedSet || allowedSet.has('diary') || allowedSet.has('wish') || allowedSet.has('memory')) {
    tools.push(queryLife);
  }
  if (!allowedSet || allowedSet.has('plans')) tools.push(queryPlans);
  if (!allowedSet || allowedSet.has('habits')) tools.push(queryHabits);
  if (!allowedSet || (['ledger', 'diary', 'habits'] as const).every((s) => allowedSet.has(s))) {
    tools.push(queryRecords);
  }
  if (!allowedSet || allowedSet.has('ledger')) tools.push(ledgerTrial);
  tools.push(draftAction);
  if (canUseLiteWebSearch(ctx)) tools.push(webSearch);
  return tools;
}
