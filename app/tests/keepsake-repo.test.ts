import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../src/core/db';
import type { Entry } from '../src/core/types';
import { addLifeNote, updateLifeNote, softDeleteLifeNote, restoreLifeNote } from '../src/core/repo/lifeRepo';
import { getLifeReview } from '../src/core/repo/lifeReviewRepo';
import { createWish, updateWish, finishWish, undoFinish, deleteWish, type Visit } from '../src/core/repo/wishRepo';
import { exportAll, restoreAll } from '../src/core/repo/backupRepo';
import { buildSkbak, parseSkbak } from '../src/features/backup/skbak';
import {
  KEEPSAKE_KEY, getKeepsake, getKeepsakes, isKeepsakeCurrent, keepsakeKey, observeKeepsake, observeKeepsakes,
  setKeepsakeAmountsHidden, setKeepsakeFlag, validateKeepsakeSettings,
} from '../src/core/repo/keepsakeRepo';

beforeEach(async () => { await db.delete(); await db.open(); });
const occurredAt = +new Date(2025, 11, 31, 23, 59);
const plan = { title: '山中小馆', category: '想吃', who: '阿辰', note: '看得见松林' } as const;
const visit = (patch: Partial<Visit> = {}): Visit => ({
  id: crypto.randomUUID(), markedAt: +new Date(2026, 0, 3), date: '', text: '', free: false, bills: [], ...patch,
});
const ref = (id: number) => ({ id, createdAt: id });
const bill = (id: number, amount: number, patch: Partial<Entry> = {}): Entry => ({
  ...ref(id), amount, type: 'expense', occurredAt, deletedAt: 0, updatedAt: id, reimburseStatus: 'none', ...patch,
});

it('按本地实际日期排序，跨年补勾取体验日，未知日期单列，不混用愿望级账单', async () => {
  await db.entries.bulkAdd([bill(1, 3800), bill(2, 400)]);
  const recent = visit({ date: '2026-01-02', free: true, text: '听见了啄木鸟' });
  const paid = visit({ date: '2025-12-31', bills: [ref(1)] });
  const unknown = visit();
  const w = await updateWish(await createWish(plan), {
    bills: [ref(2)], visits: [unknown, paid, recent],
  });
  const { items, bills } = await getKeepsakes(+new Date(2026, 0, 8));
  expect(items.map(m => m.date)).toEqual(['2026-01-02', '2025-12-31', '']);
  expect(items[0]).toMatchObject({ id: w.id, visitId: recent.id, free: true, bills: [], text: recent.text,
    title: w.title, category: w.category, who: w.who, note: w.note });
  expect(items[1].bills).toEqual([ref(1)]);
  expect([...bills.keys()]).toEqual([1]);
  expect((await getKeepsakes(occurredAt)).items.map(m => m.visitId)).toEqual([paid.id]);
  expect(await getKeepsake(items[1].key)).toEqual(items[1]);
  await setKeepsakeFlag([items[1].key], 'hidden', true);
  expect((await getKeepsakes()).items.map(m => m.visitId)).toEqual([recent.id, unknown.id]);
  expect(await getKeepsake(items[1].key)).toBeUndefined();
  expect((await getKeepsakes()).bills.size).toBe(0);
  const archived = await updateWish(w, { archived: true });
  expect((await getKeepsakes()).items).toEqual([]);
  expect((await getKeepsakes()).hidden).toEqual([]);
  await deleteWish(archived);
  expect(await isKeepsakeCurrent(items[0])).toBe(false);
});

it('撤销完成后，旧引用不能追问，日后重做也不会复用这次体验的隐藏状态', async () => {
  const w = await finishWish(await createWish(plan));
  const [first] = (await getKeepsakes()).items;
  expect(first.date).toBe('');
  await setKeepsakeFlag([first.key], 'hidden', true);
  const undone = await undoFinish(w);
  expect(await getKeepsake(first.key)).toBeUndefined();
  expect((await getKeepsakes()).hidden).toEqual([]);
  await finishWish(undone);
  const [other] = (await getKeepsakes()).items;
  expect(other.key).not.toBe(first.key);
  expect(await isKeepsakeCurrent(other)).toBe(true);
});

it('只投影可回顾日记和照片，忽略聊天、习惯、删除项、排除项和未来日期', async () => {
  const id = await addLifeNote({ kind: 'diary', occurredAt, body: '窗外白云', title: '黄昏', tags: ['山水',' 山水 ','聊天随记'],
    originalBody: '不应出现', conversation: [{ role: 'assistant', content: '不应出现' }], linkedAmount: 888888 });
  const photo = await addLifeNote({ kind: 'photo', occurredAt: occurredAt - 1, photoRefs: [31, 31, -1] });
  await addLifeNote({ kind: 'diary', occurredAt: occurredAt + 60000, body: '不应出现' });
  await addLifeNote({ kind: 'diary', occurredAt, aiExcluded: true, title: '不应出现' });
  await addLifeNote({ kind: 'habit', occurredAt, body: '不应出现' });
  await addLifeNote({ kind: 'diary', occurredAt, originalBody: '不应出现' });
  await softDeleteLifeNote(await addLifeNote({ kind: 'diary', occurredAt, title: '不应出现' }));
  const { items } = await getKeepsakes(occurredAt);
  expect(items.map(m => m.id)).toEqual([id, photo]);
  expect(items[0]).toMatchObject({ source: 'diary', date: '2025-12-31', text: '窗外白云', tags: ['山水'] });
  expect(items[1].photos).toEqual([31]);
  expect(JSON.stringify(items)).not.toMatch(/不应出现|888888|conversation|originalBody|linkedAmount/);
  expect(await isKeepsakeCurrent(items[0])).toBe(true);
  await updateLifeNote(id, { body: '已更正' });
  expect(await isKeepsakeCurrent(items[0])).toBe(false);
  expect((await getKeepsake(items[0].key))?.text).toBe('已更正');
  await updateLifeNote(id, { aiExcluded: true });
  expect(await getKeepsake(items[0].key)).toBeUndefined();
});

it('明确关联才可查原账，冲销仅扣一次，过期引用、同日账和已删除账不混入', async () => {
  const id = await addLifeNote({ kind: 'diary', occurredAt, body: '午餐' });
  await db.entries.bulkAdd([bill(1, 3800, { lifeNoteId:id }), bill(2, 400), bill(3, 18800),
    bill(4, 800, { refundFlag:true, refundOfEntryId:1 }), bill(5, 3100, { deletedAt:1, lifeNoteId:id })]);
  await updateWish(await createWish(plan), { visits: [visit({ bills: [ref(1),ref(2)] })] });
  const { items, bills } = await getKeepsakes();
  expect([...bills.keys()].sort()).toEqual([1, 2]);
  expect(bills.get(1)?.fen).toBe(3000);
  expect(items[0].bills).toEqual([ref(1)]);
  expect(items[1].bills).toEqual([ref(1), ref(2)]);
  await db.entries.update(2, { createdAt: 1000 });
  expect(await isKeepsakeCurrent(items[1])).toBe(false);
  expect((await getKeepsakes()).items[1].bills).toEqual([ref(1)]);
  await db.entries.update(1, { deletedAt:1 });
  expect((await getKeepsakes()).bills.size).toBe(0);
});

it('移出展馆、全局隐藏和金额隐藏独立保存，回顾跟随恢复、编辑和删除，原件不变', async () => {
  const id = await addLifeNote({ kind: 'diary', occurredAt, title: '山中晚霞' });
  const original = await db.lifeNotes.get(id);
  const [{ key }] = (await getKeepsakes()).items;
  const year = { mode:'year', year:2025 } as const;
  expect((await getKeepsakes()).hideAmounts).toBe(false);
  await Promise.all([setKeepsakeFlag([key], 'removed', true), setKeepsakeAmountsHidden(true)]);
  expect((await getKeepsakes()).items).toHaveLength(1);
  await setKeepsakeFlag([key], 'hidden', true);
  expect((await getLifeReview(year)).notes).toEqual([]);
  expect((await getKeepsakes()).items).toEqual([]);
  expect(await db.lifeNotes.get(id)).toEqual(original);
  const prefs = await db.settings.get(KEEPSAKE_KEY);
  expect(JSON.stringify(prefs)).not.toContain(original!.title);
  await updateLifeNote(id, { title:'林间晚霞' });
  expect((await getKeepsakes()).hidden[0].title).toBe('林间晚霞');
  await softDeleteLifeNote(id);
  expect((await getKeepsakes()).hidden).toEqual([]);
  await restoreLifeNote(id);
  await setKeepsakeFlag([key], 'hidden', false);
  expect((await getKeepsakes()).removed).toEqual([key]);
  expect((await getLifeReview(year)).notes[0].title).toBe('林间晚霞');
  await setKeepsakeFlag([key], 'removed', false);
  expect(await getKeepsakes()).toMatchObject({ removed: [], hideAmounts:true });
  await setKeepsakeAmountsHidden(false);
  expect((await getKeepsakes()).hideAmounts).toBe(false);
  await setKeepsakeFlag([key], 'hidden', true);
  await db.lifeNotes.update(id, { createdAt:original!.createdAt+1 });
  expect((await getKeepsakes()).items[0].key).not.toBe(key);
  expect(await getKeepsake(key)).toBeUndefined();
});

it('备份跟随隐藏偏好，拒绝无效、重复或夹带额外内容的设置', async () => {
  const id = await addLifeNote({ kind:'diary', occurredAt, body:'折纸' });
  const key = keepsakeKey('diary', id, (await db.lifeNotes.get(id))!.createdAt);
  await setKeepsakeFlag([key], 'hidden', true);
  await setKeepsakeAmountsHidden(true);
  const dump = await exportAll();
  const parsed = await parseSkbak(await (await buildSkbak(dump)).arrayBuffer());
  await setKeepsakeFlag([key], 'hidden', false);
  await restoreAll(parsed.dump);
  expect(await getKeepsakes()).toMatchObject({ items:[], hidden:[{ key }], hideAmounts:true });
  const row = dump.settings.find((r:any) => r.key === KEEPSAKE_KEY) as {value:Record<string,unknown>};
  for (const patch of [{ hideAmounts:0 }, { hidden:[key,key] }, { removed:[null] }, { hidden:['diary:1:bad'] }, { text:'多余内容' }]) {
    expect(() => validateKeepsakeSettings({ ...row.value, ...patch })).toThrow();
  }
  dump.settings.push(row);
  await expect(parseSkbak(await (await buildSkbak(dump)).arrayBuffer())).rejects.toThrow(/回顾/);
  dump.settings.pop();
  row.value.hideAmounts = 'false';
  await expect(parseSkbak(await (await buildSkbak(dump)).arrayBuffer())).rejects.toThrow(/回顾/);
});

it('订阅跟随后续隐藏，不要等重开页面才移走原件', async () => {
  await addLifeNote({ kind: 'diary', occurredAt, body:'春雨' });
  const received: number[] = [];
  await new Promise<void>((resolve,reject) => {
    const sub = observeKeepsakes().subscribe({
      next({ items }) {
        received.push(items.length);
        if (received.length === 1) void setKeepsakeFlag([items[0].key], 'hidden', true).catch(reject);
        else { sub.unsubscribe(); resolve(); }
      },
      error:reject,
    });
  });
  expect(received).toEqual([1,0]);
});

it('详情只观察指定记录，错误标识和原件彻底删除不回退到全量', async () => {
  const id = await addLifeNote({ kind:'diary', occurredAt, title:'选定片段' });
  await addLifeNote({ kind:'diary', occurredAt, title:'不相关片段' });
  const { key } = (await getKeepsakes()).items.find(m => m.id === id)!;
  function first(key: string) {
    return new Promise<string[]>((resolve,reject) => {
      const sub = observeKeepsake(key).subscribe({
        next({ items, hidden }) { sub.unsubscribe(); resolve([...items, ...hidden].map(m => m.title)); },
        error:reject,
      });
    });
  }
  expect(await first(key)).toEqual(['选定片段']);
  expect(await first('')).toEqual([]);
  await setKeepsakeFlag([key], 'hidden', true);
  expect(await first(key)).toEqual([]);
  await setKeepsakeFlag([key], 'hidden', false);
  await db.lifeNotes.delete(id);
  expect(await first(key)).toEqual([]);
});
