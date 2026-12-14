import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { addHabit, addLifeNote, checkHabit, deleteHabit, softDeleteLifeNote, updateLifeNote } from '../src/core/repo/lifeRepo';
import { KEEPSAKE_KEY, setKeepsakeAmountsHidden, setKeepsakeFlag, validateKeepsakeSettings } from '../src/core/repo/keepsakeRepo';
import { createWish, finishWish, updateWish } from '../src/core/repo/wishRepo';
import { claimInsight, currentInsight, insightFeedback, setInsightCategory, insightPreferences, restoreTopics } from '../src/core/repo/lifeInsightRepo';
import { buildSkbak, parseSkbak } from '../src/features/backup/skbak';
import { exportAll, restoreAll } from '../src/core/repo/backupRepo';

beforeEach(async () => { await db.delete(); await db.open(); });
const day = (d:number) => +new Date(2026, 11, d, 12);
const monday = day(14), later = day(21);
const tag = '木版套印';
const note = (d:number, topic = tag) => addLifeNote({ kind:'diary', title:'用水性颜料', body:'第二张终于对齐', occurredAt:day(d), tags:[topic] });
const activity = (topic?:string) => Promise.all([1,3,8].map(d=>note(d,topic)));
const wish = async () => finishWish(await createWish({ title:'泛舟', category:'想去', note:'', who:'' }));
const claim = async (clock=monday) => { expect(await claimInsight(clock)).toBe(true); return (await currentInsight(clock))!; };

it('同日多篇不算多天；跨标签页一个自然周一次，跨周无新依据不重复',async()=>{
  await Promise.all([1,1,2].map(d=>note(d)));
  expect(await claimInsight(monday)).toBe(false);
  await note(4);
  const results = await Promise.all([claimInsight(monday),claimInsight(monday)]);
  expect(results.sort()).toEqual([false,true]);
  const item = (await currentInsight(monday))!;
  expect(item.title).toContain(tag);
  expect(item.title).toContain('3 天');
  expect(item.sources).toHaveLength(4);
  expect(await claimInsight(day(20))).toBe(false);
  expect(await claimInsight(later)).toBe(false);
  expect(await currentInsight(later)).toBeUndefined();
  await note(20);
  expect((await claim(later)).title).toContain('4 天');
});

it('隐藏、删除、排除原件后提示和追问依据一同失效，本周不补位',async()=>{
  const [a,b,c]=await activity();
  const card=await claim();
  const key=card.sources.find(s=>s.item?.id===a)!.item!.key;
  await setKeepsakeFlag([key],'hidden',true);
  expect(await currentInsight(monday)).toBeUndefined();
  await setKeepsakeFlag([key],'hidden',false);
  await updateLifeNote(b,{aiExcluded:true});
  expect(await currentInsight(monday)).toBeUndefined();
  await updateLifeNote(b,{aiExcluded:false});
  await softDeleteLifeNote(c);
  expect(await currentInsight(monday)).toBeUndefined();
  await activity('篆刻');
  expect(await claimInsight(day(20))).toBe(false);
  expect((await claim(later)).title).toContain('篆刻');
});

it('纠正仅影响此主题，不更改原件，随备份迁移，允许重新接收新内容',async()=>{
  await activity();
  const item=await claim();
  await insightFeedback(item,'mute');
  expect(await currentInsight(monday)).toBeUndefined();
  await note(18);
  expect(await claimInsight(later)).toBe(false);
  const dump=await parseSkbak(await (await buildSkbak(await exportAll())).arrayBuffer());
  await restoreTopics();
  await restoreAll(dump.dump);
  expect((await insightPreferences()).muted).toEqual([item.topic]);
  const value = (await db.settings.get(KEEPSAKE_KEY))!.value as Record<string,unknown>;
  expect(JSON.stringify(value)).not.toMatch(/木版套印|颜料|第二张/);
  expect(() => validateKeepsakeSettings({...value,insights:{...value.insights as object,ignored:tag}})).toThrow();
  await restoreTopics();
  expect((await claim(later)).title).toContain(tag);
  expect(await db.lifeNotes.count()).toBe(4);
});

it('略过不会补位，停用一类后只提供其他类别，未知日期不推断为实际体验日',async()=>{
  await activity();
  await insightFeedback(await claim(),'skip');
  const w=await wish();
  await updateWish(w,{visits:[{...w.visits[0],markedAt:monday}]});
  expect(await claimInsight(day(20))).toBe(false);
  expect(await currentInsight(day(20))).toBeUndefined();
  await setInsightCategory('activity',false);
  await note(18);
  const item = await claim(later);
  expect(item.kind).toBe('wish');
  expect(item.title).toContain('泛舟');
  expect(item.sources[0].item?.date).toBe('');
  await setInsightCategory('wish',false);
  expect(await currentInsight(later)).toBeUndefined();
  await setInsightCategory('activity',true);
  expect((await claim(day(28))).title).toContain(tag);
});

it('打卡原件和习惯删除后不再提供；同一自然日只计一次',async()=>{
  const habitId=await addHabit('推手');
  for (const d of [1,1,2,3]){
    await checkHabit(habitId,day(d));
    await addLifeNote({kind:'habit',habitId,occurredAt:day(d),title:'推手 打卡'});
  }
  const item=await claim();
  expect(item.title).toContain('推手');
  expect(item.title).toContain('3 天');
  await deleteHabit(habitId);
  expect(await currentInsight(monday)).toBeUndefined();
});

it('仅比较两个完整月关联原账净额；退款一次、转账不算、无关账单不算、多个来源不重复，隐藏金额不提示',async()=>{
  const oct=await note(-40), nov=await note(-10);
  const bill=(id:number,lifeNoteId:number|undefined,d:number,amount:number)=>({
    id,lifeNoteId,occurredAt:day(d),amount,deletedAt:0,type:'expense' as const,reimburseStatus:'none' as const,createdAt:id,updatedAt:id,
  });
  await db.entries.bulkAdd([bill(1,oct,-40,5099),bill(2,nov,-10,9600),
    {...bill(3,nov,-8,600),refundFlag:true,refundOfEntryId:2},bill(4,undefined,-15,30000),
    {...bill(5,nov,-8,30200),type:'transfer'}]);
  const w=await wish();
  await updateWish(w,{visits:[{...w.visits[0],text:'回来看了照片',date:'2026-11-20',bills:[{id:2,createdAt:2}]}]});
  await setKeepsakeAmountsHidden(true);
  expect(await claimInsight(monday)).toBe(false);
  await setKeepsakeAmountsHidden(false);
  const item=await claim();
  expect(item.kind).toBe('expense');
  expect(item.title).toContain('39.01');
  expect(item.sources).toHaveLength(2);
  expect(item.reason).toContain('90.00');
  expect(item.reason).toContain('50.99');
  await setKeepsakeAmountsHidden(true);
  expect(await currentInsight(monday)).toBeUndefined();
});

it('订阅回顾时，补记体验会立刻移除原提示',async()=>{
  const w=await wish();
  const source=await updateWish(w,{visits:[{...w.visits[0],date:'2026-12-11'}]});
  await claim();
  const {observeInsight} = await import('../src/core/repo/lifeInsightRepo');
  await new Promise<void>((resolve,reject)=>{
    let initial=true;
    const sub=observeInsight(monday).subscribe({
      next(value){
        if(initial){
          initial=false;
          if(!value) { sub.unsubscribe(); reject(new Error('缺少本周发现')); return; }
          void updateWish(source,{visits:[{...source.visits[0],text:'看到了飞鸟'}]}).catch(reject);
        } else if (!value) { sub.unsubscribe(); resolve(); }
      },
      error:reject,
    });
  });
});

it('每日重复的主题不占满所有周，依据说明连续自然日；下一周仍有机会补记心愿',async()=>{
  await Promise.all([1,2,3].map(d=>note(d)));
  const w=await wish();
  await updateWish(w,{visits:[{...w.visits[0],markedAt:monday}]});
  const first=await claim();
  expect(first.kind).toBe('activity');
  expect(first.title).toContain('连续 3 天');
  await note(19);
  expect((await claim(later)).kind).toBe('wish');
});

it('支出变化卡在原件标题被改后失效，不保留旧标题',async()=>{
  const a=await note(-40), b=await note(-10);
  for(const [id,lifeNoteId,d] of [[6,a,-40],[7,b,-10]]) {
    await db.entries.add({ id, lifeNoteId, type:'expense', deletedAt:0, amount:id*400, occurredAt:day(d),
      updatedAt:id, createdAt:id,reimburseStatus:'none' });
  }
  expect((await claim()).kind).toBe('expense');
  await updateLifeNote(b,{title:'这是另一次消费'});
  expect(await currentInsight(monday)).toBeUndefined();
});

it('恢复时拒绝不存在或非周一的标记日期，以及无来源的当前提示',async()=>{
  const preferences=await insightPreferences();
  for(const patch of [{week:'2026-02-30'}, {week:'2026-12-15'}, {current:'a'.repeat(64)}]) {
    expect(()=>validateKeepsakeSettings({ hidden:[], removed:[], hideAmounts:false,
      insights:{...preferences,...patch} })).toThrow(/回顾/);
  }
});
