import type { EntityInsightKind } from '../../core/repo/entityInsightsRepo';
import { openSubpage } from '../shell/router';

export interface EntityTarget {
  kind: EntityInsightKind;
  id: number;
}

let entityTarget: EntityTarget | undefined;

/** 报表、搜索、账单详情和管理页共用的实体详情入口（支持 tagmerchant 模块懒加载）。 */
export function openEntityInsight(kind: EntityInsightKind, id: number): void {
  entityTarget = { kind, id };
  openSubpage('sp-entity-insight');
}

export function openTagInsight(id: number): void {
  openEntityInsight('tag', id);
}

export function openMerchantInsight(id: number): void {
  openEntityInsight('merchant', id);
}

export function getEntityTarget(): EntityTarget | undefined {
  return entityTarget;
}
