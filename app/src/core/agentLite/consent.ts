import type { Destination } from '../repo/readPlanner';
import type { LiteSource } from './loop';

export type ReadScopeKind = 'bounded' | 'all';

export function destinationKey(d: Destination): string {
  return JSON.stringify([d.baseUrl.trim(), d.model.trim()]);
}

export interface SessionConsent {
  isGranted(source: LiteSource, destination: Destination, scope?: ReadScopeKind): boolean;
  grant(source: LiteSource, destination: Destination, scope?: ReadScopeKind): void;
  revoke(source?: LiteSource): void;
  grantedList(destination: Destination): LiteSource[];
}

export function createSessionConsent(initial?: Destination): SessionConsent {
  let boundKey = initial ? destinationKey(initial) : '';
  const granted = new Map<LiteSource, ReadScopeKind>();

  const syncDestination = (destination: Destination) => {
    const nextKey = destinationKey(destination);
    if (boundKey && boundKey !== nextKey) granted.clear();
    boundKey = nextKey;
  };

  return {
    isGranted(source, destination, scope = 'bounded') {
      syncDestination(destination);
      const existing = granted.get(source);
      if (!existing) return false;
      // 同一来源若先前仅授权有界时间窗，静默扩大到全历史（all）时仍须重新确认读取；
      // 有界窗口内的常规改期不再重复弹读取确认，直接走结果核对。
      if (scope === 'all') return existing === 'all';
      return true;
    },
    grant(source, destination, scope = 'bounded') {
      syncDestination(destination);
      const prev = granted.get(source);
      granted.set(source, prev === 'all' || scope === 'all' ? 'all' : 'bounded');
    },
    revoke(source) {
      if (source) granted.delete(source);
      else granted.clear();
    },
    grantedList(destination) {
      syncDestination(destination);
      return [...granted.keys()];
    },
  };
}
