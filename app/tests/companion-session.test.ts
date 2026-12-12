import 'fake-indexeddb/auto';
import { beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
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
  ai.mockReset().mockResolvedValue(reply);
});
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
