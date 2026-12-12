import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { secretStore } from '../src/core/secretStore';
import { addLifeNote, getLifeNote, listLifeNotes } from '../src/core/repo/lifeRepo';
import { setSetting } from '../src/core/repo/settingsRepo';
import { composeMomentText, organizeMomentDiary, saveAutomaticDiary, saveMomentDiary } from '../src/core/repo/momentDiaryRepo';

const destination = { baseUrl: 'https://synthetic.invalid/v1', model: 'test-text' };
const source = { isValid: () => true };
const occurredAt = new Date(2026, 11, 10, 18, 45).getTime();
const input = { title: '初雪', body: '我和小狗一起踩雪。', occurredAt, aiExcluded: true };
const signal = () => new AbortController().signal;
const post = vi.fn();
function answer(content: string) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
}

beforeEach(async () => {
  await db.delete();
  await db.open();
  post.mockReset();
  vi.stubGlobal('fetch', post);
  await setSetting('ai.baseUrl', destination.baseUrl);
  await setSetting('ai.model', destination.model);
  await setSetting('life.aiEnabled', true);
  await secretStore.set('ai.apiKey', 'test-moment-only');
});
afterEach(async () => {
  await secretStore.remove('ai.apiKey');
  vi.unstubAllGlobals();
});

it('本机把选中的原话按顺序分段，未确认前不落库、不联网', async () => {
  expect(composeMomentText(['  第一场雪。 ', '', '小狗不肯回家！', '  '])).toEqual('第一场雪。\n\n小狗不肯回家！');
  expect(composeMomentText([])).toEqual('');
  expect(post).not.toHaveBeenCalled();
  expect(await listLifeNotes()).toEqual([]);
});

it('确认保存后创建独立日记，保留日期和排除选择，不复制会话或修改原记录', async () => {
  const noteId = await addLifeNote({ kind: 'diary', body: '旧正文', occurredAt,
    conversation: [{ role: 'user', content: '未选中的片段' }] });
  const before = await getLifeNote(noteId);
  const id = await saveMomentDiary({ ...source, noteId, sourceUpdatedAt: before!.updatedAt }, input);
  const note = await getLifeNote(id);
  expect(id).not.toBe(noteId);
  expect(note).toMatchObject({ ...input, kind: 'diary', deletedAt: 0 });
  expect(note!.conversation).toBeUndefined();
  expect(note!.originalBody).toBeUndefined();
  expect(await getLifeNote(noteId)).toEqual(before);
  expect(post).not.toHaveBeenCalled();
});

it('保存只接收允许的字段，不能意外写入会话、照片或改动来源', async () => {
  const extra = { ...input, title: '  ', conversation: [{ role: 'assistant', content: '未知' }], photoRefs: [666], deletedAt: 123 };
  const note = await getLifeNote(await saveMomentDiary(source, extra));
  expect(note!.title).toBeUndefined();
  expect(note!.conversation).toBeUndefined();
  expect(note!.photoRefs).toBeUndefined();
  expect(note!.deletedAt).toBe(0);
});

it('无正文、正文过长、非法日期和失效来源都不能保存', async () => {
  for (const patch of [{ body: ' \n' }, { body: 'a'.repeat(12001) }, { occurredAt: NaN }, { title: '字'.repeat(121) }]) {
    await expect(saveMomentDiary(source, { ...input, ...patch })).rejects.toThrow();
  }
  await expect(saveMomentDiary({ isValid: () => false }, input)).rejects.toThrow();
  expect(await listLifeNotes()).toEqual([]);
});

it('AI 整理只发送用户确认的片段，不携带源会话或账本，不开启搜索，也不写日记', async () => {
  const noteId = await addLifeNote({ kind: 'diary', body: '旧正文', occurredAt,
    conversation: [{ role: 'user', content: '未选中的话' }, { role: 'assistant', content: '未知', ledgerAnalysis: true }] });
  post.mockResolvedValueOnce(answer('今天下雪。'));
  const text = '下雪啦。\n\n我们踩雪玩。';
  await expect(organizeMomentDiary({ ...source, noteId }, text, destination, signal())).resolves.toBe('今天下雪。');
  expect(post).toHaveBeenCalledOnce();
  const request = JSON.parse(post.mock.calls[0][1].body);
  expect(request.messages).toHaveLength(2);
  expect(JSON.parse(request.messages[1].content)).toEqual({ 原话: text, 对话: [] });
  expect(request.enable_search).toBeFalsy();
  expect(request.tools).toBeUndefined();
  expect(await listLifeNotes()).toHaveLength(1);
});

it('发送前阻断失效来源、排除或已变更记录、目的地漂移和已取消操作', async () => {
  const noteId = await addLifeNote({ kind: 'diary', body: '旧正文', occurredAt });
  const hidden = await addLifeNote({ kind: 'diary', body: '排除', occurredAt, aiExcluded: true });
  for (const item of [{ isValid: () => false }, { ...source, noteId: hidden }, { ...source, noteId: 9999 },
    { ...source, noteId, sourceUpdatedAt: 1 }]) {
    await expect(organizeMomentDiary(item, '下雪', destination, signal())).rejects.toThrow();
    await expect(saveMomentDiary(item, input)).rejects.toThrow();
  }
  const controller = new AbortController();
  controller.abort();
  await expect(organizeMomentDiary(source, '下雪', destination, controller.signal)).rejects.toThrow();
  await setSetting('ai.model', 'another-model');
  await expect(organizeMomentDiary(source, '下雪', destination, signal())).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});

it.each(['取消', '窗口失效', '模型变更', '关闭生活 AI', '删除来源'])('请求途中%s时不采用迟到结果', async reason => {
  const noteId = await addLifeNote({ kind: 'diary', body: '原话', occurredAt });
  const controller = new AbortController();
  let valid = true;
  let finish!: (response: Response) => void;
  post.mockImplementationOnce(() => new Promise<Response>(done => { finish = done; }));
  const pending = organizeMomentDiary({ noteId, isValid: () => valid }, '下雪', destination, controller.signal);
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
  if (reason === '取消') controller.abort();
  if (reason === '窗口失效') valid = false;
  if (reason === '模型变更') await setSetting('ai.model', 'new-model');
  if (reason === '关闭生活 AI') await setSetting('life.aiEnabled', false);
  if (reason === '删除来源') await db.lifeNotes.update(noteId, { deletedAt: Date.now() });
  finish(answer('迟到的日记'));
  await expect(pending).rejects.toThrow();
  expect(await db.lifeNotes.count()).toBe(1);
});

it('自动日记的开关关闭、无片段或非法素材时不写入', async () => {
  await setSetting('life.autoDiary', false);
  expect(await saveAutomaticDiary(['雪花落在睫毛上。'], occurredAt)).toBeUndefined();
  await setSetting('life.autoDiary', true);
  for (const parts of [[], ['   '], ['长'.repeat(12001)]]) {
    expect(await saveAutomaticDiary(parts, occurredAt)).toBeUndefined();
  }
  expect(await saveAutomaticDiary(['春天的第一只燕子。'], NaN)).toBeUndefined();
  expect(await db.lifeNotes.count()).toBe(0);
  expect(post).not.toHaveBeenCalled();
});

it('本轮多句合为一篇带标题的聊天随记，仅写入原话；下一轮另存，保留用户编辑', async () => {
  await setSetting('life.autoDiary', true);
  await setSetting('life.aiEnabled', false);
  const id = await saveAutomaticDiary(['下雪了！看到窗外一片白。', ' 妈妈给我打了电话。 '], occurredAt);
  const note = await getLifeNote(id!);
  expect(note).toMatchObject({
    kind: 'diary', title: '下雪了', body: '下雪了！看到窗外一片白。\n\n妈妈给我打了电话。', tags: ['聊天随记'],
    occurredAt, aiExcluded: false, deletedAt: 0,
  });
  expect(note!.conversation).toBeUndefined();
  expect(await db.lifeDrafts.count()).toBe(0);
  await db.lifeNotes.update(id!, { body: '自己改的正文。' });
  const next = await saveAutomaticDiary(['我也出门堆了雪人。'], occurredAt + 5_000);
  expect(next).not.toBe(id);
  expect((await getLifeNote(id!))!.body).toBe('自己改的正文。');
  expect(await db.lifeNotes.count()).toBe(2);
  expect(post).not.toHaveBeenCalled();
});

it('同日并发、重试和手动保存同正文只留一次，删除后不会自动重建或恢复', async () => {
  await setSetting('life.autoDiary', true);
  const parts = [input.body];
  const ids = await Promise.all([0, 1, 2].map(ms => saveAutomaticDiary(parts, occurredAt + ms)));
  expect(ids.filter(id => id !== undefined)).toHaveLength(1);
  const note = (await listLifeNotes())[0];
  expect(await saveAutomaticDiary(parts, occurredAt - 1000)).toBeUndefined();
  await expect(saveMomentDiary(source, input)).rejects.toThrow('已保存');
  await db.lifeNotes.update(note.id, { deletedAt: Date.now() });
  expect(await saveAutomaticDiary(parts, occurredAt)).toBeUndefined();
  await expect(saveMomentDiary(source, input)).rejects.toThrow('回收站');
  expect(await db.lifeNotes.count()).toBe(1);
  expect(await listLifeNotes()).toEqual([]);
});

it('按本地自然日查重，允许跨午夜同一句，覆盖夏令时和换月的日期', async () => {
  await setSetting('life.autoDiary', true);
  for (const day of [new Date(2026, 2, 8), new Date(2026, 10, 1), new Date(2026, 11, 31)]) {
    const text = ['今天我在路边看到了蒲公英。'];
    const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
    expect(await saveAutomaticDiary(text, day.getTime())).toBeDefined();
    expect(await saveAutomaticDiary(text, next - 1)).toBeUndefined();
    expect(await saveAutomaticDiary(text, next)).toBeDefined();
  }
  expect(await db.lifeNotes.count()).toBe(6);
});

it('手动日记先保存后，同日同文自动日记跳过；不改写标题、时间和排除设置', async () => {
  await setSetting('life.autoDiary', true);
  const id = await saveMomentDiary(source, input);
  const original = await getLifeNote(id);
  expect(await saveAutomaticDiary([input.body], occurredAt + 1)).toBeUndefined();
  expect(await getLifeNote(id)).toEqual(original);
  expect(await db.lifeNotes.count()).toBe(1);
});
