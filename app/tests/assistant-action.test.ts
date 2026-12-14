import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { exportAll, restoreAll } from '../src/core/repo/backupRepo';
import { buildSkbak, parseSkbak } from '../src/features/backup/skbak';
import { createWish, getWishBills, listWishes, pickableBills, updateWish } from '../src/core/repo/wishRepo';
import {
  commitAction, inferAction, listAssistantPlans, rankAssistantBills, undoAction, type AssistantEdit,
} from '../src/core/repo/assistantActionRepo';

beforeEach(async () => { await db.delete(); await db.open(); });
const draft = {title:'日落面馆',category:'想吃',who:'',note:''} as const;
const day = '2025-02-02';
const plan = {kind:'plan', title:'去郊外找鸟', date:day, note:'带望远镜', sessionKey:'chat:new'} as const;
async function setup() {
  const wish = await createWish(draft);
  for (const [i,type] of (['expense','income','transfer','loan'] as const).entries()) {
    await db.entries.add({id:i+1,type,amount:3800,createdAt:i+1,updatedAt:i+1,occurredAt:1738468800000,
      deletedAt:0,reimburseStatus:'none',note:'午餐'});
  }
  const bills = await pickableBills([]);
  return {kind:'finish',wish,bills,date:day,note:'窗边看到了火车'} as const;
}
it('从用户原话带入心愿和实际日期，重名不代选，不根据账单猜完成', async () => {
  const {wish} = await setup();
  const input = {text:'昨天去了日落面馆，记为完成，关联午饭。'};
  expect(inferAction(input,[wish],new Date(2025,2,1))).toMatchObject({kind:'finish',wish,date:'2025-02-28'});
  const other = await createWish({...draft,category:'想去'});
  expect(inferAction(input,[wish,other]).wish).toBeUndefined();
  expect(inferAction({text:'把这笔午餐关联到日落面馆'},[wish]).kind).toBe('link');
  expect(inferAction({text:'请给我记个心愿：独木舟'},[wish]).title).toBe('独木舟');
  expect(inferAction({text:'下周末安排露营',date:'2025-02-29'},[]).date).toBe('');
});
it('原子完成、关联四类账单、重试防重与撤销，保留原账和其他心愿', async () => {
  const edit = await setup(), rows = await db.entries.toArray();
  const calls = await Promise.allSettled([commitAction(edit),commitAction(edit)]);
  const done = calls.filter(c=>c.status==='fulfilled');
  expect(done).toHaveLength(1);
  const [w] = await listWishes();
  expect(w.visits).toHaveLength(1);
  expect(w.visits[0]).toMatchObject({date:day,text:edit.note});
  expect(w.visits[0].bills).toHaveLength(4);
  db.close(); await db.open();
  await expect(commitAction(edit)).rejects.toThrow(/变化/);
  const other = await createWish({...draft,title:'夜航'});
  await undoAction(done[0].value);
  expect((await listWishes()).find(i=>i.id===other.id)).toEqual(other);
  expect((await listWishes()).find(i=>i.id===w.id)).toMatchObject({planned:true,visits:[],bills:[]});
  expect(await db.entries.toArray()).toEqual(rows);
  await expect(undoAction(done[0].value)).rejects.toThrow();
});
it('完成时保留原心愿账单，后续可为指定体验补关联，撤销拒绝覆盖编辑', async () => {
  const edit=await setup();
  const ref={id:1,createdAt:1};
  const wish=await updateWish(edit.wish,{bills:[ref]});
  const old=[...(await getWishBills([ref])).values()];
  const receipt = await commitAction({...edit,wish,bills:old});
  const [done] = await listWishes();
  expect(done.visits[0].bills).toEqual([ref]);
  const link = await commitAction({kind:'link',wish:done,visitId:done.visits[0].id,bills:[edit.bills[0]]});
  expect((await listWishes())[0].visits[0].bills).toHaveLength(2);
  await expect(undoAction(receipt)).rejects.toThrow(/变化/);
  await updateWish((await listWishes())[0],{title:'后续更名'});
  await expect(undoAction(link)).rejects.toThrow(/变化/);
  expect((await listWishes())[0].title).toBe('后续更名');
});
it('原件更新、被删、他处已关联、取消，均不写入任何体验', async () => {
  const edit=await setup();
  await expect(commitAction(edit,AbortSignal.abort())).rejects.toThrow();
  await db.entries.update(1,{amount:123});
  await expect(commitAction(edit)).rejects.toThrow(/账单/);
  await db.entries.update(1,{amount:3800,updatedAt:10});
  await expect(commitAction(edit)).rejects.toThrow(/账单/);
  await db.entries.update(1,{updatedAt:1,deletedAt:12});
  await expect(commitAction(edit)).rejects.toThrow(/账单/);
  await db.entries.update(1,{deletedAt:0});
  const other=await createWish({...draft,title:'另一家'});
  await updateWish(other,{bills:[{id:1,createdAt:1}]});
  await expect(commitAction(edit)).rejects.toThrow(/关联/);
  expect((await listWishes()).every(w=>w.planned)).toBe(true);
});
it('会话安排独立保存，按版本编辑、撤销、备份恢复，无日记、账单或执行权限', async () => {
  const a=await commitAction(plan);
  await expect(commitAction(plan)).rejects.toThrow(/已保存/);
  const [before]=await listAssistantPlans();
  const b=await commitAction({...plan,original:before,note:'乘公交'});
  await expect(commitAction({...plan,original:before})).rejects.toThrow(/变化/);
  await expect(undoAction(a)).rejects.toThrow(/变化/);
  await undoAction(b);
  expect((await listAssistantPlans())[0].note).toBe(plan.note);
  const dump=await exportAll();
  const copy=await parseSkbak(await (await buildSkbak(dump,'虚构口令')).arrayBuffer(),'虚构口令');
  await db.settings.clear();
  await restoreAll(copy.dump);
  expect((await listAssistantPlans())[0].title).toBe(plan.title);
  expect(await db.lifeNotes.count()+await db.entries.count()).toBe(0);
  const row=dump.settings.find((r:any)=>r.key==='life.assistantPlans') as any;
  row.value[0].run=true;
  await expect(parseSkbak(await (await buildSkbak(dump)).arrayBuffer())).rejects.toThrow(/安排/);
});
it('只接受受限的本机动作，新建心愿可撤销，拒绝未知指令', async()=>{
  await expect(commitAction({kind:'delete'} as unknown as AssistantEdit)).rejects.toThrow();
  const receipt=await commitAction({kind:'create',...draft});
  expect((await listWishes())[0]).toMatchObject(draft);
  await undoAction(receipt);
  expect(await listWishes()).toHaveLength(0);
});

it('候选账单按用户说出的线索靠前显示，排位不会筛掉其他类别或代用户选择',async()=>{
  const {bills}=await setup();
  const rows=bills.map((b,i)=>({...b,label:i===1?'芦苇塘羽纹观察':i===2?'潮汐记录本':'其他'}));
  const ranked=rankAssistantBills(rows,'把昨天芦苇塘那一笔挂上');
  expect(ranked[0]).toBe(rows[1]);
  expect(new Set(ranked)).toEqual(new Set(rows));
  expect(rows[0].label).toBe('其他');
  expect(inferAction({text:'昨天花了38.01元，请关联这笔'},[],new Date(2025,2,1)).date).toBe('2025-02-28');
  expect(inferAction({text:'今天补记录昨天的体验'},[]).date).toBe('');
  expect(inferAction({text:'昨日补记'},[],new Date(2025,2,1)).date).toBe('2025-02-28');
});
it('不同费用需复核退款等变化，撤销新增心愿不覆盖后续的关联',async()=>{
  const pending=await setup();
  await db.entries.add({id:5,type:'expense',amount:700,createdAt:5,updatedAt:5,occurredAt:1738468810000,deletedAt:0,
    reimburseStatus:'none',refundFlag:true,refundOfEntryId:1});
  await expect(commitAction(pending)).rejects.toThrow(/账单/);
  const receipt=await commitAction({kind:'create',...draft,title:'另一条心愿'});
  const [added]=await listWishes();
  await updateWish(added,{bills:[{id:2,createdAt:2}]});
  await expect(undoAction(receipt)).rejects.toThrow(/变化/);
  expect((await listWishes())[0].bills).toHaveLength(1);
});
