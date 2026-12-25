import { webSearchEndpoint } from '../../chatWebSearch';
import type { ActionProposal } from '../../actionProposal';
import type { DeliveryRecord } from '../../deliveryState';
import { searchBlocked } from '../../outbound';
import type { QueryReview } from '../../repo/ledgerPlanner';
import type { Destination } from '../../repo/readPlanner';
import type { TaskData } from '../../repo/taskData';
import type { ChatWebSearch } from '../../types';
import type { LiteSource } from '../loop';

export interface LiteTrialExcludedItem {
  n: number;
  amountFen: number;
  note: string;
}

export interface LiteTrialLinkedItem {
  n: number;
  amountFen: number;
  linkedToN?: number;
  note: string;
}

export interface LiteTrialSnapshot {
  ref: string;
  group: number;
  changed: boolean;
  excluded: LiteTrialExcludedItem[];
  linkedRefundsExcluded: LiteTrialLinkedItem[];
  totalFen: number;
  originalTotalFen: number;
  review: QueryReview;
}

export type ApprovedLedgerLevel = 'none' | 'summary' | 'audit' | 'detail';

export interface ApprovedTrialRow extends LiteTrialExcludedItem {
  date: string;
  linkedRefundOf?: number;
}

export interface ApprovedLedgerGroup {
  totalFen?: number;
  rows?: ApprovedTrialRow[];
}

export interface LedgerRefEntry {
  review: QueryReview;
  createdTurnCursor: number;
  originalRecord: TaskData;
  approvedLevel: ApprovedLedgerLevel;
  approvedGroups?: ApprovedLedgerGroup[];
  approvedDestinationKey?: string;
}

export interface ToolsContext {
  today: string;
  question: string;
  destination: Destination;
  autoRecall: boolean;
  allowedSources?: readonly LiteSource[];
  memory?: string;
  privateRecords?: readonly TaskData[];
  check?: () => Promise<void>;
  onSearch?: (state: ChatWebSearch) => void;
  searchFn?: (query: string, signal: AbortSignal, onSearch: (state: ChatWebSearch) => void) => Promise<string>;
  latestSearch?: ChatWebSearch;
  turnCursor: number;
  ledgerRefs: Map<string, LedgerRefEntry>;
  nextRef: () => string;
  records: TaskData[];
  turnStartRemoved: Map<string, Set<number>>;
  turnTrials: Map<string, LiteTrialSnapshot>;
  onObservation?: (info: { sourceKey: string; label: string; verify: (signal?: AbortSignal) => Promise<void> }) => void;
  onProposal?: (proposal: ActionProposal) => void;
  onDelivery?: (record: DeliveryRecord) => void;
}

export const SOURCE_LABELS: Record<LiteSource, string> = {
  ledger: '账单',
  diary: '日记',
  habits: '习惯打卡',
  wish: '心愿清单',
  memory: '个人记忆',
  plans: '我的安排',
};

export const GROUP_BY_LABELS: Record<string, string> = {
  merchant: '商家',
  account: '账户',
  note: '备注',
};

export function formatDateSpan(from: string, to: string): string {
  if (from === 'all') return `全部历史至 ${to}`;
  if (from === to) return from;
  return `${from} 至 ${to}`;
}

export function sameSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

export function canUseLiteWebSearch(opts: {
  question: string;
  destination: Destination;
  allowedSources?: readonly LiteSource[];
}): boolean {
  if (opts.allowedSources?.length) return false;
  if (searchBlocked(opts.question)) return false;
  return !!webSearchEndpoint(opts.destination.baseUrl, opts.destination.model);
}

export function createToolsContext(options: {
  today: string;
  question: string;
  destination: Destination;
  autoRecall?: boolean;
  allowedSources?: readonly LiteSource[];
  memory?: string;
  privateRecords?: readonly TaskData[];
  check?: () => Promise<void>;
  onSearch?: (state: ChatWebSearch) => void;
  searchFn?: ToolsContext['searchFn'];
  ledgerRefs?: ToolsContext['ledgerRefs'];
  nextRef?: () => string;
  turnCursor?: number;
  onObservation?: ToolsContext['onObservation'];
  onProposal?: ToolsContext['onProposal'];
  onDelivery?: ToolsContext['onDelivery'];
}): ToolsContext {
  let seq = 0;
  return {
    today: options.today,
    question: options.question,
    destination: options.destination,
    autoRecall: options.autoRecall ?? true,
    ...(options.allowedSources?.length ? { allowedSources: [...options.allowedSources] } : {}),
    ...(options.memory ? { memory: options.memory } : {}),
    ...(options.privateRecords?.length ? { privateRecords: [...options.privateRecords] } : {}),
    ...(options.check ? { check: options.check } : {}),
    ...(options.onSearch ? { onSearch: options.onSearch } : {}),
    ...(options.searchFn ? { searchFn: options.searchFn } : {}),
    turnCursor: options.turnCursor ?? 0,
    ledgerRefs: options.ledgerRefs ?? new Map(),
    nextRef: options.nextRef ?? (() => `L${++seq}`),
    records: [],
    turnStartRemoved: new Map(),
    turnTrials: new Map(),
    onObservation: options.onObservation,
    onProposal: options.onProposal,
    onDelivery: options.onDelivery,
  };
}
