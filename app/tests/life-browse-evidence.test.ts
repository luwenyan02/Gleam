import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { isLifeResultCurrent, searchLife, type LifePlan } from '../src/core/repo/lifeEvidence';
import { keepsakeKey, setKeepsakeFlag } from '../src/core/repo/keepsakeRepo';
import { savePersonalMemory } from '../src/core/repo/personalMemoryRepo';
import { setSetting } from '../src/core/repo/settingsRepo';
import { createWish, finishWish, updateWish } from '../src/core/repo/wishRepo';

const today='2026-12-13';
const noon=(d:string)=>+new Date(d+'T12:00:00');
const browse:LifePlan={from:'all',to:today,terms:[],sources:['wish'],mode:'browse'};
const linked:LifePlan={...browse,sources:['wish','ledger'],mode:'linked'};
const stamp={createdAt:123,updatedAt:123,deletedAt:0,occurredAt:noon('2026-10-11')};
const note={...stamp,kind:'diary' as const};
const bill={...stamp,type:'expense' as const,amount:5299,reimburseStatus:'none' as const};
const ref=(id:number)=>({id,createdAt:stamp.createdAt});
const wish=(title:string)=>createWish({title,category:'想去',who:'',note:''});

beforeEach(async()=>{
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(noon(today));
  await db.delete();
  await db.open();
});
afterEach(()=>{
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('明确浏览才允许空主题查全部，概览只查授权的可见记录，分别统计日记与照片', async()=>{
  await db.settings.put({key:'life.personalMemories',value:'未授权的无效值',updatedAt:1});
  await db.lifeNotes.bulkPut([
    {...note,id:1,title:'湖面倒影'}, {...note,id:2,kind:'photo',photoRefs:[8]},
    {...note,id:3,title:'已排除',aiExcluded:true}, {...note,id:4,title:'已删除',deletedAt:1},
    {...note,id:5,title:'已隐藏'}, {...note,id:6,kind:'habit',title:'不在范围'},
    {...note,id:7,title:'未来记录',occurredAt:noon('2027-01-01')},
  ]);
  await setKeepsakeFlag([keepsakeKey('diary',5,note.createdAt)],'hidden',true);
  await wish('喝茶');
  await updateWish(await wish('已经收起'),{archived:true});
  const where=vi.spyOn(db.entries,'where'), bulk=vi.spyOn(db.entries,'bulkGet');
  const plan:LifePlan={...browse,sources:['diary','wish']};
  const result=await searchLife(plan);
  expect(result.rows.map(r=>r.kind).sort()).toEqual(['日记','照片记录','待完成心愿'].sort());
  expect(result.model.summary).toMatch(/日记 1 篇.*照片记录 1 条/);
  expect((await searchLife({...plan,sources:['diary'],noteKind:'photo'})).rows.map(r=>r.id)).toEqual([2]);
  expect((await searchLife({...plan,sources:['diary'],noteKind:'diary'})).rows.map(r=>r.id)).toEqual([1]);
  expect(where).not.toHaveBeenCalled();
  expect(bulk).not.toHaveBeenCalled();
  expect(await isLifeResultCurrent(result)).toBe(true);
  await db.lifeNotes.update(2,{deletedAt:1});
  expect(await isLifeResultCurrent(result)).toBe(false);
});

it('按心愿读取原账，不读无关流水，账单同日、同词或同一分类都不能扩展结果',async()=>{
  await db.entries.bulkAdd([
    {...bill,id:1,note:'买菜原料'}, {...bill,id:2,note:'付款 账单 心愿 关联'},
    {...bill,id:3,note:'其他账单'}, {...bill,id:4,note:'已删除'},
  ]);
  const w=await updateWish(await wish('种菜'),{bills:[ref(1),ref(3),ref(4)]});
  await db.entries.update(3,{createdAt:999});
  await db.entries.update(4,{deletedAt:88});
  const where=vi.spyOn(db.entries,'where');
  const result=await searchLife(linked);
  expect(result.rows).toHaveLength(2);
  const original=result.rows.find(r=>r.id===w.id)!;
  const entry=result.rows.find(r=>r.source==='ledger')!;
  expect(original).toMatchObject({title:'种菜',kind:'待完成心愿',related:[entry.ref]});
  expect(entry).toMatchObject({id:1,relation:'linked',related:[original.ref],amountFen:5299,netFen:5299});
  expect(result.totals).toEqual({expense:5299,income:null,loans:0,transfers:0});
  expect(result.model.omitted).toBe(0);
  expect(where.mock.calls.flat()).not.toContain('[deletedAt+occurredAt]');
  await db.entries.update(2,{amount:2233});
  expect(await isLifeResultCurrent(result)).toBe(true);
  await db.entries.update(1,{amount:1200});
  expect(await isLifeResultCurrent(result)).toBe(false);
});

it('明确联查先按多个来源筛选，再按日记关联和心愿引用补账单，不沿账单扩大主题',async()=>{
  await db.lifeNotes.bulkAdd([{...note,id:11,title:'周末陶艺'}, {...note,id:12,title:'其他活动'}]);
  await db.entries.bulkAdd([
    {...bill,id:1,lifeNoteId:11,note:'车费'}, {...bill,id:2,lifeNoteId:12,note:'周末陶艺'},
    {...bill,id:3,lifeNoteId:12,note:'茶点'}, {...bill,id:4,note:'陶艺体验'},
  ]);
  const a=await updateWish(await wish('去陶艺工坊'),{bills:[ref(3)]});
  await updateWish(await wish('另一个心愿'),{bills:[ref(1),ref(4)]});
  const plan:LifePlan={...linked,terms:['陶艺'],sources:['wish','diary','ledger']};
  const result=await searchLife(plan);
  expect(result.rows.map(r=>r.id).sort()).toEqual([11,1,3,a.id].sort());
  expect(result.rows.filter(r=>r.source==='ledger').every(r=>r.relation==='linked')).toBe(true);
  expect((await searchLife({...plan,terms:['无匹配']})).rows).toEqual([]);
  expect((await searchLife({...plan,exclude:['车费']})).rows.map(r=>r.id).sort()).toEqual([11,3,a.id].sort());
});

it('同一心愿多次体验保留每次依据，去重计数，按原件和体验分别追问',async()=>{
  await db.entries.bulkAdd([1,2,3].map(id=>({...bill,id})));
  const saved=await finishWish(await wish('看海'));
  const w=await updateWish(saved,{planned:true,bills:[ref(1)],visits:[
    {...saved.visits[0],bills:[ref(2)]},
    {...saved.visits[0],id:crypto.randomUUID(),date:'2026-05-02',bills:[ref(3)]},
  ]});
  const result=await searchLife(linked);
  expect(result.rows.filter(r=>r.source==='wish')).toHaveLength(3);
  expect(result.model.summary).toMatch(/心愿 1 .*已完成体验 2 条.*日期不详/);
  expect(result.totals?.expense).toBe(15897);
  const focus={source:'wish' as const,id:w.id};
  expect((await searchLife(browse,undefined,focus)).rows).toHaveLength(3);
  expect((await searchLife(linked,undefined,focus)).totals?.expense).toBe(15897);
  const one=await searchLife(linked,undefined,{...focus,visitId:w.visits[1].id});
  expect(one.rows.map(r=>r.id).sort()).toEqual([w.id,3].sort());
  await setKeepsakeFlag([keepsakeKey('wish',w.id,w.createdAt,w.visits[0].id)],'hidden',true);
  expect(await isLifeResultCurrent(result)).toBe(false);
  expect((await searchLife(linked)).rows.map(r=>r.id)).not.toContain(2);
});

it('同一账单被多处关联时只计一次，按原账抵扣退款和报销，收入、转账和借贷分列',async()=>{
  await db.lifeNotes.add({...note,id:9,title:'海边'});
  await db.entries.bulkAdd([
    {...bill,id:1,lifeNoteId:9,reimburseStatus:'done',reimbursedAmount:500},
    {...bill,id:2,refundFlag:true,refundOfEntryId:1,amount:800},
    {...bill,id:3,type:'income',amount:9000},
    {...bill,id:4,type:'transfer'}, {...bill,id:5,type:'loan'},
    {...bill,id:6,refundFlag:true,refundOfEntryId:1,amount:100},
  ]);
  await updateWish(await wish('去看海'),{bills:[1,2,3,4,5].map(ref)});
  const result=await searchLife({...linked,sources:['diary','wish','ledger']});
  expect(result.totals).toEqual({expense:3899,income:9000,transfers:1,loans:1});
  expect(result.rows.filter(r=>r.source==='ledger')).toHaveLength(5);
  expect(result.rows.find(r=>r.id===1)).toMatchObject({amountFen:5299,netFen:3899});
  expect(result.rows.find(r=>r.id===1)?.related).toHaveLength(2);
  expect(result.model.summary).toContain('38.99');
  await db.entries.update(6,{deletedAt:51});
  expect(await isLifeResultCurrent(result)).toBe(false);
});

it('只查询上轮选中的个人记忆，关掉自动使用后失效，不检索其他来源',async()=>{
  const item=await savePersonalMemory('我喜欢安静的小店');
  await savePersonalMemory('我喜欢夏季的海风');
  const plan:LifePlan={...browse,sources:['memory']};
  const result=await searchLife(plan,undefined,{source:'memory',id:item.id});
  expect(result.rows.map(r=>r.id)).toEqual([item.id]);
  await setSetting('life.autoRecall',false);
  expect(await isLifeResultCurrent(result)).toBe(false);
  expect(await searchLife(plan)).toMatchObject({memoryOff:true,rows:[]});
});

it('无授权范围、非法来源和非法模式均不能退回普通账单查询',async()=>{
  for(const extra of [{mode:undefined},{mode:'other'},{mode:'linked'}, {sources:['wish','ledger']},
    {mode:'linked',sources:['ledger']}, {mode:'linked',sources:['memory','ledger']},
    {noteKind:'photo'}, {sources:['diary'],noteKind:'habit'}]){
    await expect(searchLife({...browse,...extra} as LifePlan)).rejects.toThrow();
  }
  await expect(searchLife(linked,[1])).rejects.toThrow();
});

it('浏览时按原记录日期排序，联查不会把有账单的心愿挪到最前',async()=>{
  await db.entries.add({...bill,id:1});
  vi.setSystemTime(noon('2026-08-01'));
  const first=await updateWish(await wish('买绿植'),{bills:[ref(1)]});
  vi.setSystemTime(noon(today));
  const second=await wish('插花');
  for(const plan of [browse,linked]){
    const result=await searchLife(plan);
    expect(result.rows.filter(r=>r.source==='wish').map(r=>r.id)).toEqual([second.id,first.id]);
  }
});

it('没有关联引用时不读取账单表，空结果不能变成全账本',async()=>{
  await db.entries.add({...bill,id:1,note:'美术课'});
  await wish('美术课');
  const where=vi.spyOn(db.entries,'where');
  const bulk=vi.spyOn(db.entries,'bulkGet');
  const result=await searchLife(linked);
  expect(result.rows.map(r=>r.title)).toEqual(['美术课']);
  expect(result.totals?.expense).toBeNull();
  expect((await searchLife({...linked,terms:['课本']})).rows).toEqual([]);
  expect(where).not.toHaveBeenCalled();
  expect(bulk).not.toHaveBeenCalled();
});

it('追问上轮主题命中的待办，只核对此项待办，不扩展到其他体验',async()=>{
  await db.entries.bulkAdd([1,2].map(id=>({...bill,id})));
  const old=await finishWish(await wish('海上日出'));
  const next=await updateWish(old,{planned:true,bills:[ref(1)],visits:[
    {...old.visits[0],date:'2026-05-01',bills:[ref(2)],text:'大风天'},
  ]});
  const result=await searchLife({...linked,terms:['日出'],exclude:['大风']});
  expect(result.rows.map(row=>row.id).sort()).toEqual([next.id,1].sort());
  const focus={source:'wish' as const,id:next.id,pendingOnly:true as const};
  const detail=await searchLife(linked,undefined,focus);
  expect(detail.rows.map(row=>row.id).sort()).toEqual([next.id,1].sort());
  expect(detail.focus).toEqual(focus);
  expect(await isLifeResultCurrent(detail)).toBe(true);
  const preview=await searchLife(browse,undefined,focus);
  expect(preview.rows.map(row=>row.id)).toEqual([next.id]);
  await expect(searchLife(linked,undefined,{...focus,visitId:old.visits[0].id})).rejects.toThrow();
  await expect(searchLife({...linked,mode:undefined},undefined,focus)).rejects.toThrow();
  await expect(searchLife({...browse,sources:['diary']},undefined,{...focus,source:'diary',id:1})).rejects.toThrow();
  await finishWish(next);
  expect(await isLifeResultCurrent(detail)).toBe(false);
});
