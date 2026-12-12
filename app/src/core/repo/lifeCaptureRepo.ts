import { db } from '../db';
import { classifyExperience } from '../lifeFragments';
import type { LifeDraft } from '../types';
import { getSetting } from './settingsRepo';
import { rememberAutomatically } from './personalMemoryRepo';

/** 只在新一轮完成时提取用户原话。打开历史、重试、重新回答均不回填。 */
export async function captureLifeTurn(
  draft: Pick<LifeDraft,'aiExcluded'|'noteId'|'sourceUpdatedAt'>, text: string, at: number,
): Promise<string> {
  if (draft.aiExcluded || !Number.isFinite(at)) return '';
  const { memories } = classifyExperience(text);
  if (!memories.length) return '';
  return db.transaction('rw', db.settings, db.lifeNotes, async () => {
    if (await getSetting('life.aiEnabled') !== true) return '';
    if (draft.noteId != null) {
      const source = await db.lifeNotes.get(draft.noteId);
      if (!source || source.deletedAt || source.aiExcluded || source.updatedAt !== draft.sourceUpdatedAt) return '';
    }
    const added = await rememberAutomatically(memories);
    return added.length ? '已记住偏好' : '';
  });
}
