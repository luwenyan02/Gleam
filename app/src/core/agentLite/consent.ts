import type { Destination } from '../repo/readPlanner';
import type { LiteSource } from './loop';

export function destinationKey(d: Destination): string {
  return JSON.stringify([d.baseUrl.trim(), d.model.trim()]);
}

export interface SessionConsent {
  isGranted(source: LiteSource, destination: Destination): boolean;
  grant(source: LiteSource, destination: Destination): void;
  revoke(source?: LiteSource): void;
  grantedList(destination: Destination): LiteSource[];
}

export function createSessionConsent(initial?: Destination): SessionConsent {
  let boundKey = initial ? destinationKey(initial) : '';
  const granted = new Set<LiteSource>();

  const syncDestination = (destination: Destination) => {
    const nextKey = destinationKey(destination);
    if (boundKey && boundKey !== nextKey) granted.clear();
    boundKey = nextKey;
  };

  return {
    isGranted(source, destination) {
      syncDestination(destination);
      return granted.has(source);
    },
    grant(source, destination) {
      syncDestination(destination);
      granted.add(source);
    },
    revoke(source) {
      if (source) granted.delete(source);
      else granted.clear();
    },
    grantedList(destination) {
      syncDestination(destination);
      return [...granted];
    },
  };
}
