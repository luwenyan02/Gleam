import { saveAutomaticDiary } from './momentDiaryRepo';
import { db } from '../db';
import { classifyExperience } from '../lifeFragments';
import type { LifeDraft } from '../types';
import { getSetting } from './settingsRepo';
import { rememberAutomatically } from './personalMemoryRepo';

/** 只在新一轮完成时提取用户原话。打开历史、重试、重新回答均不回填。 */
export async function captureLifeTurn(
  draft: Pick<LifeDraft,'aiExcluded'|'noteId'|'sourceUpdatedAt'>, text: string, at: number, signal?: AbortSignal,
): Promise<string> {
  if (draft.aiExcluded || !Number.isFinite(at)) return '';
  const { memories, diary } = classifyExperience(text);
  if (!memories.length && !diary.length) return '';
  return db.transaction('rw', db.settings, db.lifeNotes, async () => {
    if (signal?.aborted || await getSetting('life.aiEnabled') !== true) return '';
    if (draft.noteId != null) {
      const source = await db.lifeNotes.get(draft.noteId);
      if (!source || source.deletedAt || source.aiExcluded || source.updatedAt !== draft.sourceUpdatedAt) return '';
    }
    const added = memories.length ? await rememberAutomatically(memories, { tagAuto: true, recordUndo: true }) : [];
    const noteId = diary.length ? await saveAutomaticDiary(diary, at) : undefined;
    // 两项写入共用同一个事务。停止时抛错，连同已排队的写入一起回滚。
    if (signal?.aborted) throw new Error('已停止自动保存');
    return [added.length ? '已记住偏好' : '', noteId ? '已写入日记' : ''].filter(Boolean).join(' · ');
  });
}
