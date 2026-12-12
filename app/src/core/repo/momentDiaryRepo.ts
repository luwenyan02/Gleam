import { db } from '../db';
import { getSetting } from './settingsRepo';
import { addLifeNote, getLifeNote } from './lifeRepo';
import { getLifeAiDestination, organizeLifeText } from './lifeAiRepo';

export interface MomentSource {
  isValid(): boolean;
  noteId?: number;
  sourceUpdatedAt?: number;
}

export interface MomentDiaryInput {
  title: string;
  body: string;
  occurredAt: number;
  aiExcluded: boolean;
}

/** 在本机按勾选顺序分段，不推测用户的感受、时间或人物关系。 */
export function composeMomentText(fragments: string[]): string {
  return fragments.map(text => text.trim()).filter(Boolean).join('\n\n');
}

export async function checkMomentSource(source: MomentSource): Promise<void> {
  const stale = '原会话已变化，请重新打开片段';
  if (!source.isValid()) throw new Error(stale);
  if (source.noteId != null) {
    const note = await getLifeNote(source.noteId);
    if (!note || note.deletedAt || note.aiExcluded || !source.isValid()
      || (source.sourceUpdatedAt != null && note.updatedAt !== source.sourceUpdatedAt)) throw new Error(stale);
  }
}

/** 复用生活 AI 的单次文字整理。仅发送确认过的原话，不携带会话、照片或其他日记。 */
export async function organizeMomentDiary(
  source: MomentSource, text: string,
  destination: { baseUrl: string; model: string }, signal: AbortSignal,
): Promise<string> {
  await checkMomentSource(source);
  const body = await organizeLifeText({
    body: text, messages: [], signal, expectedDestination: destination,
    noteId: source.noteId, sourceUpdatedAt: source.sourceUpdatedAt,
  });
  const current = await getLifeAiDestination();
  if (current.baseUrl !== destination.baseUrl || current.model !== destination.model) {
    throw new Error('AI 配置已变化，请重新确认发送目的地');
  }
  await checkMomentSource(source);
  if (signal.aborted) throw new Error('已取消整理');
  return body;
}

/** 使用 occurredAt 索引，在同一写事务里检查本地自然日，包含回收站中已删除的日记。 */
function sameDiary(at: number, body: string) {
  const day = new Date(at);
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
  return db.lifeNotes.where('occurredAt').between(start, end, true, false)
    .filter(note => note.kind === 'diary' && note.body?.trim() === body).first();
}

function diaryTitle(body: string): string {
  const sentence = body.split(/[。！？!?\n]/u, 1)[0].trim();
  const characters = Array.from(sentence);
  if (characters.length > 24) return characters.slice(0, 23).join('') + '…';
  return sentence || '聊天随记';
}

/** 仅接收本轮已筛选的用户原话。自动保存完全在本机执行，不读取或更改对话和旧日记。 */
export async function saveAutomaticDiary(fragments: string[], at: number): Promise<number | undefined> {
  const body = composeMomentText(fragments);
  if (!body || body.length > 12_000 || !Number.isFinite(new Date(at).getTime())) return;
  return db.transaction('rw', db.settings, db.lifeNotes, async () => {
    if (await getSetting('life.autoDiary') !== true || await sameDiary(at, body)) return;
    return addLifeNote({
      kind: 'diary', title: diaryTitle(body), body, occurredAt: at, tags: ['聊天随记'], aiExcluded: false,
    });
  });
}

/** 仅写入用户最终确认的字段。原会话保留在原处，不复制到新日记。 */
export async function saveMomentDiary(source: MomentSource, input: MomentDiaryInput): Promise<number> {
  const title = input.title.trim(), body = input.body.trim();
  if (!body) throw new Error('写几句再保存');
  if (title.length > 120 || body.length > 12_000) throw new Error('标题最多 120 字，正文最多 12000 字');
  if (!Number.isFinite(new Date(input.occurredAt).getTime())) throw new Error('请重新选择日期');
  return db.transaction('rw', db.lifeNotes, async () => {
    const same = await sameDiary(input.occurredAt, body);
    if (same) throw new Error(same.deletedAt ? '这一天的相同日记已在回收站，可前往恢复。' : '这一天已保存过相同的日记，可在拾光中编辑。');
    await checkMomentSource(source);
    return addLifeNote({ kind: 'diary', title: title || undefined, body, occurredAt: input.occurredAt, aiExcluded: input.aiExcluded });
  });
}
