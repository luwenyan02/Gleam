import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { secretStore } from '../src/core/secretStore';
import { setSetting } from '../src/core/repo/settingsRepo';
import { listPersonalMemories, savePersonalMemory, deletePersonalMemory } from '../src/core/repo/personalMemoryRepo';
import { getLifeDraft, newLifeChatDraft, saveLifeDraft } from '../src/core/repo/lifeDraftRepo';
import { startChatReply } from '../src/features/life/lifeChatSession';
import { requestAiChat } from '../src/core/repo/aiRepo';
import { listLifeNotes } from '../src/core/repo/lifeRepo';

vi.mock('../src/core/repo/aiRepo', () => ({ requestAiChat: vi.fn() }));
const ai = vi.mocked(requestAiChat);
const destination = {baseUrl:'https://example.invalid/v1',model:'test'};
const fact = '我喜欢在北海公园拍荷花。';
const reply = '我喜欢在山里拍日落。';
const question = '拍荷花时应该注意什么？';
const sendOptions = { expectedDestination:destination, captureAt:Date.now() };
beforeEach(async () => {
  await db.delete(); await db.open();
  await setSetting('life.aiEnabled',true);
  await setSetting('ai.baseUrl',destination.baseUrl);
  await setSetting('ai.model',destination.model);
  await secretStore.set('ai.apiKey', 'synthetic-companion-key');
  ai.mockReset().mockResolvedValue(reply);
});
afterEach(() => secretStore.remove('ai.apiKey'));
async function draft(content:string) {
  const d = await newLifeChatDraft('chat:session:'+crypto.randomUUID());
  d.messages.push({role:'user',content});
  return d;
}
it('聊天结束自动记住明确偏好，只记用户原话，另一次对话自然引用且没有联网搜索', async () => {
  const first = await draft(fact);
  await startChatReply(first,0,false,sendOptions).done;
  const saved = await listPersonalMemories();
  expect(saved.map(i=>i.text)).toEqual([fact]);
  expect(await listLifeNotes()).toHaveLength(0);
  await deletePersonalMemory(saved[0]);
  await startChatReply(first,0,true,sendOptions).done;
  expect(await listPersonalMemories()).toHaveLength(0);
  await savePersonalMemory(fact);
  const next = await draft(question);
  await startChatReply(next,0,false,sendOptions).done;
  const req = ai.mock.calls.at(-1)![0];
  expect(JSON.stringify(req.messages)).toContain(fact);
  expect(req.onSearch).toBeUndefined();
  expect(next.messages.at(-1)?.memoryContext).toBe(true);
  expect(JSON.stringify(await getLifeDraft(next.key))).not.toContain(fact);
  next.body = '虚构记录';
  const { putLifeDraft } = await import('../src/core/repo/lifeDraftRepo');
  await putLifeDraft(next); await saveLifeDraft(next.key);
  expect((await listLifeNotes())[0].conversation?.at(-1)?.memoryContext).toBe(true);
});
it('关闭记忆、请求失败或重绘旧对话均不会补录；手动关闭引用后不使用相同话题的记忆', async () => {
  await setSetting('life.autoRemember',false);
  await startChatReply(await draft(fact),0,false,sendOptions).done;
  await setSetting('life.autoRemember',true);
  ai.mockRejectedValueOnce(new Error('连接失败'));
  await startChatReply(await draft(fact),0,false,sendOptions).done;
  await startChatReply(await draft(fact),0,false,{expectedDestination:destination}).done;
  expect(await listPersonalMemories()).toHaveLength(0);
  await savePersonalMemory(fact);
  await setSetting('life.autoRecall',false);
  await startChatReply(await draft(question),0,false,sendOptions).done;
  expect(JSON.stringify(ai.mock.calls.at(-1)![0].messages)).not.toContain(fact);
});

const experience = '今天下班路上，我又遇到了那只小橘猫。';
it('同一轮分别记住偏好和写入本地日记，不带助手回答，也不额外调用模型', async () => {
  const first = await draft(fact + experience);
  const task = startChatReply(first,0,false,sendOptions);
  await task.done;
  expect(task.captureFeedback).toBe('已记住偏好 · 已写入日记');
  expect((await listPersonalMemories()).map(m=>m.text)).toEqual([fact]);
  const notes = await listLifeNotes();
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({kind:'diary',body:experience,occurredAt:sendOptions.captureAt,tags:['聊天随记']});
  expect(ai).toHaveBeenCalledOnce();
  await startChatReply(first,0,true,sendOptions).done;
  await startChatReply(await draft(experience),0,false,sendOptions).done;
  expect(await listLifeNotes()).toHaveLength(1);
});

it('三个自动化开关独立，拒绝记录、历史、停止、失败和重新回答均不写日记', async () => {
  await setSetting('life.autoDiary',false);
  const old = await draft(fact + experience);
  await startChatReply(old,0,false,sendOptions).done;
  expect(await listPersonalMemories()).toHaveLength(1);
  await setSetting('life.autoDiary',true);
  await startChatReply(old,0,true,sendOptions).done;
  await startChatReply(await draft(experience + '别写进日记。'),0,false,sendOptions).done;
  await startChatReply(await draft(experience),0,false,{expectedDestination:destination}).done;
  const cancelled = startChatReply(await draft(experience),0,false,sendOptions);
  cancelled.stop();
  await cancelled.done;
  ai.mockRejectedValueOnce(new Error('连接失败'));
  await startChatReply(await draft(experience),0,false,sendOptions).done;
  expect(await listLifeNotes()).toHaveLength(0);
  await setSetting('life.autoRemember',false);
  await startChatReply(await draft('我喜欢喝抹茶。'+experience),0,false,sendOptions).done;
  expect((await listLifeNotes()).map(n=>n.body)).toEqual([experience]);
  expect((await listPersonalMemories()).map(m=>m.text)).toEqual([fact]);
});

it.each(['删除','停用'])('含记忆回复完成前%s，不显示或保存中间正文', async action => {
  const item = await savePersonalMemory(fact);
  const chat = await draft(question);
  const seen: string[] = [];
  ai.mockImplementationOnce(async req=>{
    req.onDelta?.('含有已撤销记忆的文字');
    if (action === '删除') await deletePersonalMemory(item);
    else await setSetting('life.autoRecall',false);
    return '含有已撤销记忆的文字';
  });
  const reply = startChatReply(chat,0,false,sendOptions);
  reply.subscribe(()=>seen.push(chat.chatReply?.content ?? ''));
  await reply.done;
  expect(reply.error).toBeDefined();
  expect(chat.messages).toHaveLength(1);
  expect(seen.join('')).toEqual('');
  expect(JSON.stringify(await getLifeDraft(chat.key))).not.toContain('已撤销记忆');
});

it('只取消这一次引用时不自动选回记忆，不影响下一轮和自动写日记', async () => {
  await savePersonalMemory(fact);
  const next = await draft('今天在北海公园拍荷花看到了小鸟。');
  await startChatReply(next,0,false,{...sendOptions, skipRecall:true}).done;
  expect(JSON.stringify(ai.mock.calls.at(-1)![0].messages)).not.toContain(fact);
  expect(await listLifeNotes()).toHaveLength(1);
  await startChatReply(await draft(question),0,false,sendOptions).done;
  expect(JSON.stringify(ai.mock.calls.at(-1)![0].messages)).toContain(fact);
});

it('先后取消两条消息，重试较早的问题时不能把另一条配成经历或发给模型', async () => {
  const { lifeFragments } = await import('../src/core/lifeFragments');
  const chat = await draft('你好。');
  chat.messages.push({role:'user',content:experience,unanswered:true});
  await startChatReply(chat,0,false,{expectedDestination:destination}).done;
  expect(chat.messages.at(-2)?.content).toEqual('你好。');
  expect(lifeFragments(chat.messages)).toHaveLength(0);
  chat.messages.push({role:'user',content:'换个话题吧。'});
  await startChatReply(chat,chat.messages.length-1,false,sendOptions).done;
  expect(JSON.stringify(ai.mock.calls)).not.toContain(experience);
  expect((await getLifeDraft(chat.key))?.messages.find(m=>m.content===experience)?.unanswered).toBe(true);
  expect(await listLifeNotes()).toHaveLength(0);
});

it('自动保存事务尚未完成时停止会一起撤销偏好和日记，已收到的正常回复保留', async () => {
  const chat = await draft(fact + experience);
  const task = startChatReply(chat,0,false,sendOptions);
  const stop = () => { task.stop(); };
  db.lifeNotes.hook('creating', stop);
  try { await task.done; } finally { db.lifeNotes.hook('creating').unsubscribe(stop); }
  expect(chat.messages.at(-1)?.content).toBe(reply);
  expect(await listLifeNotes()).toHaveLength(0);
  expect(await listPersonalMemories()).toHaveLength(0);
});
