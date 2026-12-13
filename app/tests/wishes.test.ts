import 'fake-indexeddb/auto';
import { beforeEach, it, expect, vi } from 'vitest';
import { db } from '../src/core/db';
import type { Entry } from '../src/core/types';
import { getSetting, setSetting, getAllSettings } from '../src/core/repo/settingsRepo';
import { exportAll, restoreAll } from '../src/core/repo/backupRepo';
import { buildSkbak, parseSkbak } from '../src/features/backup/skbak';
import {
  createWish, updateWish, deleteWish, listWishes, finishWish, undoFinish, getWishBills, wishTotal,
  WISH_KEY, pickableBills, wishTotals, changeEntryWish, findWishTarget, type Wish,
} from '../src/core/repo/wishRepo';

beforeEach(async () => { await db.delete(); await db.open(); });
const meal = { title: ' 日落面馆 ', category: '想吃', who: '阿岚', note: '坐窗边看火车' } as const;
const bill = (id: number, amount: number, patch: Partial<Entry> = {}): Entry => ({
  id, amount, type: 'expense', reimburseStatus: 'none', createdAt: id, updatedAt: id, occurredAt: 1700000000000,
  deletedAt: 0, ...patch,
});
const refs = [{ id: 1, createdAt: 1 }, { id: 2, createdAt: 2 }];

it('生活 AI 新用户默认开启，保留已明确关闭的设置', async () => {
  expect(await getSetting('life.aiEnabled')).toBe(true);
  await setSetting('life.aiEnabled', false);
  expect(await getSetting('life.aiEnabled')).toBe(false);
});

it('心愿只保存在本机，跨月可见，不混入普通设置，同名并发与过期写入有保护', async () => {
  const network = vi.spyOn(globalThis, 'fetch');
  try {
    const results = await Promise.allSettled([createWish(meal), createWish(meal)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const [w] = await listWishes();
    expect(w.title).toBe('日落面馆');
    expect(JSON.stringify(await getAllSettings())).not.toContain(w.title);
    expect(await updateWish(w, { archived: true })).toMatchObject({ archived: true });
    await expect(finishWish(w)).rejects.toThrow(/变化/);
    await expect(deleteWish(w)).rejects.toThrow(/变化/);
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it('买书可以保留想读，补勾不猜日期，撤销恢复原关联，多次体验分开保存', async () => {
  await db.entries.add(bill(1, 3800, {lifeNoteId: 123}));
  const book = await createWish({ ...meal, title: '山中漫步', category: '想读' });
  const w = await updateWish(book, { bills: refs.slice(0,1) });
  expect(w.planned).toBe(true);
  const done = await finishWish(w);
  expect(done.visits[0]).toMatchObject({ date: '', text: '', free: false, bills: w.bills });
  expect(done.visits[0].markedAt).toBeGreaterThan(0);
  expect((await undoFinish(done)).bills).toEqual(w.bills);
  const first = await finishWish((await listWishes())[0]);
  const again = await finishWish(await updateWish(first, { planned: true }));
  expect(again.visits).toHaveLength(2);
  const changed = await updateWish(again, { visits: [{...again.visits[0], free: true, date: '2024-02-29', text:'图书馆读完'}, again.visits[1]] });
  await expect(undoFinish(changed)).rejects.toThrow();
  await deleteWish(changed);
  expect(await db.entries.get(1)).toEqual(bill(1, 3800, {lifeNoteId: 123}));
});

it('两笔合计 42 元，解绑后 38 元，原账、日记不变，排除已删除、过期和重复关联', async () => {
  const rows = [bill(1,3800,{lifeNoteId:123}), bill(2,400), bill(3,1,{type:'transfer'}), bill(4,1,{deletedAt:1})];
  await db.entries.bulkAdd(rows);
  const w = await createWish(meal);
  for (const links of [[...refs,refs[0]], [{id:1,createdAt:99}], [{id:4,createdAt:4}]]) {
    await expect(updateWish(w,{bills:links})).rejects.toThrow();
  }
  const done = await finishWish(await updateWish(w, {bills:refs}));
  const other = await createWish({...meal,title:'另一个愿望'});
  await expect(updateWish(other, {bills:refs})).rejects.toThrow();
  expect(wishTotal(done.visits[0].bills,await getWishBills(refs))).toBe(4200);
  const unlinked = await updateWish(done,{visits:[{...done.visits[0],bills:[refs[0]]}]});
  expect(wishTotal(unlinked.visits[0].bills,await getWishBills(refs))).toBe(3800);
  expect(await db.entries.toArray()).toEqual(rows);
  await db.entries.update(1,{amount:4100,reimburseStatus:'done',reimbursedAmount:100});
  await db.entries.add(bill(5,200,{refundFlag:true,refundOfEntryId:1}));
  await setSetting('reimburse.countAsIncome',false);
  const one=unlinked.visits[0].bills;
  expect(wishTotal(one,await getWishBills(one))).toBe(3800);
  expect((await pickableBills(one)).find(b=>b.id===1)?.fen).toBe(3800);
  await db.entries.update(1,{deletedAt:1});
  expect(wishTotal(one,await getWishBills(one))).toBeNull();
  await db.entries.put(bill(1,5000,{createdAt:888}));
  expect(wishTotal(one,await getWishBills(one))).toBeNull();
  expect(await db.lifeNotes.count()).toBe(0);
});

it('验证日期、免费和消费互斥，备份迁移不会接受损坏数据', async () => {
  await db.entries.add(bill(1,600));
  const w = await finishWish(await updateWish(await createWish(meal),{bills:[refs[0]]}));
  for (const patch of [{date:'2025-02-29'}, {date:'2999-01-01'}, {bills:[refs[0]], free:true}]) {
    await expect(updateWish(w,{visits:[{...w.visits[0],...patch}]})).rejects.toThrow();
  }
  const dump = await exportAll();
  const plain = await parseSkbak(await (await buildSkbak(dump)).arrayBuffer());
  await db.close();
  await db.open();
  expect(await listWishes()).toEqual([w]);
  await deleteWish(w);
  await restoreAll(plain.dump);
  expect(await listWishes()).toEqual([w]);
  expect(wishTotal(w.visits[0].bills,await getWishBills(w.visits[0].bills))).toBe(600);
  const encrypted = await buildSkbak(dump, '虚构口令');
  const copy = await parseSkbak(await encrypted.arrayBuffer(),'虚构口令');
  await deleteWish(w);
  await restoreAll(copy.dump);
  expect(await listWishes()).toEqual([w]);
  expect(await getSetting('life.aiEnabled')).toBe(false);
  expect((await pickableBills(w.visits[0].bills)).map(b => b.fen)).toEqual([600]);
  const row = dump.settings.find((s:any)=>s.key===WISH_KEY) as {value: Wish[]};
  row.value[0].title = '';
  await expect(parseSkbak(await (await buildSkbak(dump)).arrayBuffer())).rejects.toThrow(/心愿/);
});

it('可关联支出、收入、转账、借贷、退款和原始调整，净支出只扣一次退款',async()=>{
  const rows=[bill(1,3800),bill(2,1200,{type:'income'}),bill(3,30000,{type:'transfer'}),
    bill(4,10000,{type:'loan',loanKind:'borrow'}),bill(5,800,{refundFlag:true,refundOfEntryId:1}),
    bill(6,-200,{type:'income',sourceAdjustment:{source:'wacai',rowNo:1}}),bill(7,0,{sourceAdjustment:{source:'wacai',rowNo:2}}),
    bill(8,100,{deletedAt:2})];
  await db.entries.bulkAdd(rows);
  const all=rows.slice(0,-1).map(({id,createdAt})=>({id,createdAt}));
  const picker=await pickableBills([]);
  expect(picker.map(x=>x.id).sort()).toEqual([1,2,3,4,5,6,7]);
  const w=await updateWish(await createWish(meal),{bills:all});
  const bills=await getWishBills(all);
  expect(wishTotals(all,bills)).toMatchObject({expense:3000,income:1000,transfers:1,loans:1});
  expect(wishTotal(all.slice(1,4),bills)).toBeNull();
  expect(wishTotal(all.slice(4,5),bills)).toBe(-800);
  expect(wishTotal([all[0]],bills)).toBe(3000);
  expect(wishTotal([all[4],all[0]],bills)).toBe(3000);
  expect(await pickableBills([])).toHaveLength(0);
  expect(await pickableBills(w.bills)).toHaveLength(7);
  expect(await db.entries.toArray()).toEqual(rows);
  await db.entries.update(2,{type:'transfer'});
  expect(wishTotals(all,await getWishBills(all))).toMatchObject({expense:3000,income:-200,transfers:2,loans:1});
  const backup=await parseSkbak(await (await buildSkbak(await exportAll(),'测试')).arrayBuffer(),'测试');
  await deleteWish(w);
  await restoreAll(backup.dump);
  expect((await listWishes())[0].bills).toEqual(all);
});

it('从账单指定多次体验、换绑和解绑，过期目标或账单不能篡改原关联',async()=>{
  const row=bill(1,8900,{type:'income'});
  await db.entries.add(row);
  const first=await finishWish(await createWish(meal));
  const w=await finishWish(await updateWish(first,{planned:true}));
  const previous={wishId:w.id,visitId:w.visits[1].id,title:w.title};
  const latest={...previous,visitId:w.visits[0].id};
  await changeEntryWish(1,{from:null,to:previous,createdAt:1});
  expect(findWishTarget(await listWishes(),row)).toEqual(previous);
  await expect(changeEntryWish(1,{from:null,to:latest,createdAt:1})).rejects.toThrow(/变化/);
  await expect(changeEntryWish(1,{from:previous,to:null,createdAt:2})).rejects.toThrow(/变化/);
  await expect(changeEntryWish(1,{from:previous,to:{...latest,visitId:'missing'},createdAt:1})).rejects.toThrow();
  expect(findWishTarget(await listWishes(),row)).toEqual(previous);
  await changeEntryWish(1,{from:previous,to:latest,createdAt:1});
  expect(findWishTarget(await listWishes(),row)).toEqual(latest);
  await changeEntryWish(1,{from:latest,to:null,createdAt:1});
  expect(findWishTarget(await listWishes(),row)).toBeNull();
  expect(await db.entries.get(1)).toEqual(row);
});
