/**
 * 拾光 · 分类仓库（categoryRepo）
 * 支出两级（parentId 指向大类）、收入单级。写操作后 emit 'categories-changed'。
 */
import { db, now, stamp } from '../db';
import type { Category, CategoryKind } from '../types';
import { emitAfterCommit as emit } from './transactionEvents';

/** 新建分类输入 */
export type NewCategory = Omit<Category, 'id' | 'createdAt' | 'updatedAt' | 'sortOrder'> & { sortOrder?: number };

/**
 * 新增分类（大类：parentId 不传；小类：parentId 指向支出大类）。
 * @returns 新分类 id
 */
export async function addCategory(input: NewCategory): Promise<number> {
  if (input.parentId != null) {
    const parent = await db.categories.get(input.parentId);
    if (!parent || parent.kind !== 'expense' || parent.parentId != null) throw new Error('parentId 须为支出大类');
  }
  const maxSort = (await db.categories.orderBy('sortOrder').last())?.sortOrder ?? 0;
  const id = await db.categories.add(stamp({ sortOrder: maxSort + 1, ...input }) as Category);
  emit('categories-changed', { id });
  return id;
}

/** 改名 / 换图标 / 调整排序 */
export async function updateCategory(
  id: number,
  patch: Partial<Pick<Category, 'name' | 'icon' | 'iconOverride' | 'sortOrder'>>,
): Promise<void> {
  await db.categories.update(id, { ...patch, updatedAt: now() });
  emit('categories-changed', { id });
}

/** 同级分类排序一次提交，避免中间刷新丢失后续顺序。 */
export async function reorderCategories(ids: number[]): Promise<void> {
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error('排序项不能为空或重复');
  await db.transaction('rw', db.categories, async () => {
    const rows = await db.categories.bulkGet(ids);
    const first = rows[0];
    if (!first || rows.some(row => !row || row.kind !== first.kind || row.parentId !== first.parentId)) throw new Error('只能调整同级分类');
    const slots = rows.map(row => row!.sortOrder).sort((a, b) => a - b);
    for (let i = 0; i < ids.length; i++) await db.categories.update(ids[i], { sortOrder: slots[i], updatedAt: now() });
    emit('categories-changed');
  });
}

/**
 * 移动小类到其他大类（targetParentId 传 undefined 即升为大类）。
 */
export async function moveCategory(id: number, targetParentId: number | undefined): Promise<void> {
  await db.transaction('rw', db.categories, async () => {
    const current = await db.categories.get(id);
    if (!current) throw new Error('分类不存在');
    if (targetParentId != null) {
      if (targetParentId === id) throw new Error('不能移动到分类自身下');
      if (current.kind !== 'expense') throw new Error('收入分类不支持嵌套层级');
      const hasChildren = (await db.categories.where('parentId').equals(id).count()) > 0;
      if (hasChildren) throw new Error('该大类下仍有小类，不能降级为三级分类');
      const parent = await db.categories.get(targetParentId);
      if (!parent || parent.kind !== 'expense' || parent.parentId != null) throw new Error('目标须为支出大类');
    }
    await db.categories.update(id, { parentId: targetParentId, updatedAt: now() });
  });
  emit('categories-changed', { id });
}

/**
 * 删除分类。有账单引用时必须提供 transferToId，事务内把引用账单转移过去；
 * 删除大类要求先处理其下小类（存在小类时抛错）。
 */
export async function deleteCategory(id: number, transferToId?: number): Promise<void> {
  let touchedEntries = false;
  let touchedBudgets = false;
  let touchedSettings = false;
  await db.transaction('rw', [db.categories, db.entries, db.recurringRules, db.quickTemplates, db.categoryBudgets, db.settings], async () => {
    const current = await db.categories.get(id);
    if (!current) return;
    const children = await db.categories.where('parentId').equals(id).count();
    if (children > 0) throw new Error('请先移动或删除该大类下的小类');
    if (transferToId != null) {
      if (transferToId === id) throw new Error('不能转移到待删除分类自身');
      const target = await db.categories.get(transferToId);
      if (!target || target.kind !== current.kind) throw new Error('转移目标分类不存在或类型不匹配');
    }
    const [usedEntries, usedRules, usedTemplates, usedBudgets] = await Promise.all([
      db.entries.where('categoryId').equals(id).count(),
      db.recurringRules.filter((rule) => rule.categoryId === id).count(),
      db.quickTemplates.filter((template) => template.categoryId === id).count(),
      db.categoryBudgets.filter((budget) => budget.categoryId === id).toArray(),
    ]);
    const totalRefs = usedEntries + usedRules + usedTemplates + usedBudgets.length;
    if (totalRefs > 0 && transferToId == null) {
      throw new Error(`该分类仍有 ${totalRefs} 处账单、周期账、模板或子预算引用，须指定转移目标分类`);
    }
    const ts = now();
    if (transferToId != null) {
      if (usedEntries > 0) {
        await db.entries.where('categoryId').equals(id).modify({ categoryId: transferToId, updatedAt: ts });
        touchedEntries = true;
      }
      if (usedRules > 0) {
        await db.recurringRules.filter((rule) => rule.categoryId === id).modify({ categoryId: transferToId, updatedAt: ts });
      }
      if (usedTemplates > 0) {
        await db.quickTemplates.filter((template) => template.categoryId === id).modify({ categoryId: transferToId, updatedAt: ts });
      }
      if (usedBudgets.length > 0) {
        for (const budget of usedBudgets) {
          const existing = await db.categoryBudgets
            .where('[month+categoryId]').equals([budget.month, transferToId])
            .first();
          if (existing?.id != null) {
            await db.categoryBudgets.update(existing.id, { limit: existing.limit + budget.limit, updatedAt: ts });
            if (budget.id != null) await db.categoryBudgets.delete(budget.id);
          } else if (budget.id != null) {
            await db.categoryBudgets.update(budget.id, { categoryId: transferToId, updatedAt: ts });
          }
        }
        touchedBudgets = true;
      }
    }
    const lastUsed = await db.settings.get('entry.lastUsed');
    if (lastUsed?.value && typeof lastUsed.value === 'object') {
      const record = { ...(lastUsed.value as Record<string, unknown>) };
      let changed = false;
      for (const [k, v] of Object.entries(record)) {
        if (v && typeof v === 'object' && (v as { categoryId?: number }).categoryId === id) {
          record[k] = transferToId != null
            ? { ...(v as Record<string, unknown>), categoryId: transferToId }
            : { ...(v as Record<string, unknown>), categoryId: undefined };
          changed = true;
        }
      }
      if (changed) {
        await db.settings.put({ key: 'entry.lastUsed', value: record, updatedAt: ts });
        touchedSettings = true;
      }
    }
    const pendingRow = await db.settings.get('recurring.pendingConfirms');
    if (Array.isArray(pendingRow?.value)) {
      let changed = false;
      const nextList = (pendingRow.value as Array<Record<string, unknown>>).map((item) => {
        if (item.categoryId !== id) return item;
        changed = true;
        return transferToId != null ? { ...item, categoryId: transferToId } : item;
      });
      if (changed) {
        if (transferToId == null) throw new Error('该分类仍被待确认周期账引用，须指定转移目标分类');
        await db.settings.put({ key: 'recurring.pendingConfirms', value: nextList, updatedAt: ts });
        touchedSettings = true;
      }
    }
    await db.categories.delete(id);
  });
  emit('categories-changed', { id });
  if (touchedEntries) emit('entries-changed');
  if (touchedBudgets) emit('budgets-changed');
  if (touchedSettings) emit('settings-changed');
}

/** 单个分类 */
export async function getCategory(id: number): Promise<Category | undefined> {
  return db.categories.get(id);
}

/** 某 kind 全部分类，sortOrder 升序 */
export async function listCategories(kind: CategoryKind): Promise<Category[]> {
  const rows = await db.categories.where('kind').equals(kind).toArray();
  return rows.sort((a, b) => a.sortOrder - b.sortOrder);
}

/**
 * 支出分类树：[{ parent, children }]，均按 sortOrder 排序，供分类管理与记一笔宫格。
 */
export async function listExpenseTree(): Promise<{ parent: Category; children: Category[] }[]> {
  const rows = await listCategories('expense');
  const parents = rows.filter((c) => c.parentId == null);
  return parents.map((parent) => ({
    parent,
    children: rows.filter((c) => c.parentId === parent.id),
  }));
}

/** 全部未删除收支的实体笔数（含退款）；支出大类包含自身及小类，不生成报销展示事件。 */
export async function countCategoryEntries(): Promise<Map<number, number>> {
  return db.transaction('r', [db.categories, db.entries], async () => {
    const categories = await db.categories.toArray();
    // 主键交集只传输数字，避免反序列化整本账单（备注、附件等）。
    const [expenseIds, incomeIds, categoryIds] = await Promise.all([
      db.entries.where('[deletedAt+type]').equals([0, 'expense']).primaryKeys(),
      db.entries.where('[deletedAt+type]').equals([0, 'income']).primaryKeys(),
      Promise.all(categories.map(category => db.entries.where('categoryId').equals(category.id).primaryKeys())),
    ]);
    const valid = { expense: new Set(expenseIds), income: new Set(incomeIds) };
    const byId = new Map(categories.map(category => [category.id, category]));
    const counts = new Map(categories.map(category => [category.id, 0]));
    categories.forEach((category, i) => {
      const count = categoryIds[i].reduce((sum, id) => sum + Number(valid[category.kind].has(id)), 0);
      counts.set(category.id, counts.get(category.id)! + count);
      const parent = category.parentId != null ? byId.get(category.parentId) : undefined;
      if (parent?.kind === category.kind && parent.id !== category.id) {
        counts.set(parent.id, counts.get(parent.id)! + count);
      }
    });
    return counts;
  });
}
