import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { isLifeResultCurrent, isLifeRowCurrent, localLifeAnswer, searchLife, type LifePlan } from '../src/core/repo/lifeEvidence';
import { deletePersonalMemory, savePersonalMemory } from '../src/core/repo/personalMemoryRepo';
import { setSetting } from '../src/core/repo/settingsRepo';
import { createWish, deleteWish, finishWish, updateWish } from '../src/core/repo/wishRepo';

const day = '2026-06-18';
const time = (date:string) => +new Date(date+'T12:00:00');
const plan:LifePlan = {from:'all',to:'2026-12-31',sources:['diary','memory','wish','ledger'],terms:['青瓷']};
const stamp = {createdAt:time(day),updatedAt:time(day)};
const note = { ...stamp, kind:'diary' as const, occurredAt:time(day), deletedAt:0 };
const bill = { ...stamp, occurredAt:time(day), deletedAt:0, type:'expense' as const,amount:2450,reimburseStatus:'none' as const };
const wish = () => createWish({title:'青瓷工坊体验', category:'想去',who:'推荐人甲',note:'周末有空去试一试'});
const ref = {id:71,createdAt:stamp.createdAt};

beforeEach(async () => {
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(time('2026-12-13'));
  await db.delete(); await db.open();
});
afterEach(()=> { vi.useRealTimers(); });

it('按本地日期查标题、正文、标签，逐条去重，排除已删除、禁用、原话、聊天、照片和排除词', async () => {
  await db.lifeNotes.bulkAdd([
    {...note,id:1,title:'青瓷',body:'青瓷初体验',tags:['青瓷']},
    {...note,id:2,body:'制作青 瓷器皿',occurredAt:+new Date(day+'T23:59:59.999')},
    {...note,id:3,tags:['青瓷'],occurredAt:+new Date(day+'T00:00:00')},
    {...note,id:4,title:'青瓷',aiExcluded:true}, {...note,id:5,body:'青瓷',deletedAt:1},
    {...note,id:6,originalBody:'青瓷',conversation:[{role:'user',content:'青瓷'}]},
    {...note,id:7,title:'青瓷',kind:'photo'}, {...note,id:8,title:'青瓷',tags:['代办']},
    {...note,id:9,body:'青瓷',occurredAt:time('2026-06-19')},
  ]);
  const result=await searchLife({...plan,from:day,to:day,exclude:['代办']});
  expect(result.rows.map(r=>r.id).sort()).toEqual([1,2,3]);
  expect(localLifeAnswer(result)).toContain('日记 3 篇');
  expect(await isLifeRowCurrent(result,result.rows[0])).toBe(true);
  await db.lifeNotes.update(2,{aiExcluded:true});
  expect(await isLifeResultCurrent(result)).toBe(false);
});

it('记忆按更新日查找，拒绝敏感内容，尊重自动使用开关和原件改删', async () => {
  const original=await savePersonalMemory('我喜欢青瓷的釉色');
  await savePersonalMemory('青瓷店的密码是蓝色');
  await savePersonalMemory('不要记录青瓷');
  const result=await searchLife({...plan,to:'2026-12-13'});
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]).toMatchObject({source:'memory',id:original.id,detail:original.text});
  await setSetting('life.autoRecall',false);
  expect(await isLifeResultCurrent(result)).toBe(false);
  expect(await searchLife(plan)).toMatchObject({rows:[],memoryOff:true});
  await setSetting('life.autoRecall',true);
  const revised=await savePersonalMemory('我喜欢青瓷的纹样',original);
  expect(await isLifeRowCurrent(result,result.rows[0])).toBe(false);
  await deletePersonalMemory(revised);
  expect((await searchLife({...plan,to:'2026-12-13'})).rows).toEqual([]);
});

it('同一账单双向连接日记和体验只列一次，区分同日线索、仅词命中及明确关联，不用消费推断活动', async () => {
  await db.lifeNotes.add({...note,id:7,title:'去看青瓷'});
  await db.entries.add({...bill,id:71});
  const w=await finishWish(await updateWish(await wish(),{bills:[ref]}));
  await updateWish(w,{visits:[{...w.visits[0],date:day,text:'拉坯很有趣'}]});
  await db.entries.bulkPut([
    {...bill,id:71,lifeNoteId:7,note:'车票',occurredAt:time('2026-06-17')},
    {...bill,id:72,note:'青瓷工作室'}, {...bill,id:73,note:'无关购物'},
    {...bill,id:74,note:'青瓷工作室',occurredAt:time('2026-06-20')},
    {...bill,id:75,note:'青瓷',deletedAt:5}, {...bill,id:76,note:'代付',lifeNoteId:7},
  ]);
  const before=await db.entries.toArray();
  const result=await searchLife({...plan,exclude:['代付']});
  expect(result.rows.map(r=>r.ref)).toEqual([1,2,3,4,5]);
  const entries=result.rows.filter(r=>r.source==='ledger');
  const related=result.rows.filter(r=>r.source!=='ledger').map(r=>r.ref);
  expect(entries.find(e=>e.id===71)).toMatchObject({relation:'linked',related,amountFen:2450});
  expect(entries.find(e=>e.id===72)).toMatchObject({relation:'sameDay',related});
  expect(entries.find(e=>e.id===74)).toMatchObject({relation:'match',related:[]});
  expect(localLifeAnswer(result)).toMatch(/不能.*活动次数/);
  expect(await db.entries.toArray()).toEqual(before);
  const reverse=await searchLife({...plan,terms:['车票']});
  expect(reverse.rows.map(r=>r.source).sort()).toEqual(['diary','ledger','wish']);
  await db.entries.update(71,{amount:9999});
  expect(await isLifeResultCurrent(result)).toBe(false);
});

it('重复体验各有独立依据，日期不详不套用标记日，按原账创建时间拒绝过期关联',async()=>{
  await db.entries.add({...bill,id:71});
  const w=await finishWish(await wish());
  const saved=await updateWish(w,{planned:true,visits:[
    {...w.visits[0],text:'月白釉很好看',bills:[ref]},
    {...w.visits[0],id:crypto.randomUUID(),date:day,free:true,text:'素胚课'},
  ]});
  await db.entries.update(71,{createdAt:2});
  const result=await searchLife({...plan,to:'2026-12-13'});
  expect(result.rows.map(r=>r.kind).sort()).toEqual(['已完成体验','已完成体验','待完成心愿'].sort());
  expect(result.rows.find(r=>r.visitId===w.visits[0].id)?.date).toBe('');
  expect(result.model.summary).toContain('日期不详');
  expect((await searchLife({...plan,from:day,to:day})).rows).toHaveLength(1);
  expect((await searchLife({...plan,terms:['月白釉']})).rows).toHaveLength(1);
  await deleteWish(saved);
  expect(await isLifeResultCurrent(result)).toBe(false);
});

it('指定上一轮账单时仅查这些原账和它们直接指向的来源，保留未填日期的体验，不复用失效凭据', async()=>{
  await db.entries.add({...bill,id:71});
  const w=await finishWish(await updateWish(await wish(),{bills:[ref]}));
  await db.lifeNotes.bulkAdd([{...note,id:6,body:'青瓷'}, {...note,id:7,body:'另一篇日记',occurredAt:time('2026-06-10')}]);
  await db.entries.bulkPut([{...bill,id:71,lifeNoteId:7},{...bill,id:72,note:'青瓷'},{...bill,id:73,deletedAt:5}]);
  const q={...plan,from:day,to:day,terms:[]};
  const result=await searchLife(q,[71,71,73]);
  expect(result.rows.map(r=>r.id)).toEqual(expect.arrayContaining([71,7,w.id]));
  expect(result.rows).toHaveLength(3);
  expect(JSON.stringify(result.model)).not.toMatch(/anchors|visitId|createdAt|updatedAt/);
  expect(await isLifeResultCurrent(result)).toBe(true);
  await db.entries.update(71,{deletedAt:888});
  expect(await isLifeResultCurrent(result)).toBe(false);
  expect((await searchLife(q,[71])).rows).toEqual([]);
});

it('授权预览限量，仅显示当前行号、分类、原始金额和脱敏短摘录，保留退款类型', async()=>{
  const body='到青瓷课堂体验手工拉坯，天气晴朗的周末和朋友一起做了一只茶杯';
  await db.lifeNotes.add({...note,id:12450,body,title:'PRIVATE_TITLE',originalBody:'PRIVATE_RAW',photoRefs:[99999],
    conversation:[{role:'user',content:'PRIVATE_CHAT'}]});
  await db.categories.add({...stamp,id:9,name:'手作',sortOrder:1,kind:'expense',icon:''});
  await db.entries.bulkPut([
    {...bill,id:71,lifeNoteId:12450,note:'青瓷订单号：A-0123456  手机 138 0013 8000',categoryId:9},
    {...bill,id:72,refundFlag:true,refundOfEntryId:71,amount:300,note:'青瓷 邮箱 abc@test.invalid'},
  ]);
  await savePersonalMemory('我喜欢青瓷的宁静色调');
  await wish();
  const result=await searchLife({...plan,to:'2026-12-13'});
  const payload=JSON.stringify(result.model);
  expect(payload).not.toMatch(/PRIVATE|推荐人甲|12450|photoRefs|邮箱|0123456|138|abc|test.invalid|createdAt|updatedAt|originalBody|conversation|我喜欢青瓷的宁静色调/);
  expect(payload).not.toContain(body);
  expect(result.model.items.find(x=>x.source==='diary')?.excerpt).toContain('青瓷');
  expect(result.model.items.find(x=>x.kind==='支出')).toMatchObject({category:'手作',amountFen:2450});
  expect(result.model.items.find(x=>x.kind==='支出退款')).toMatchObject({amountFen:300});
  await db.lifeNotes.bulkAdd(Array.from({length:30},(_,i)=>({...note,id:i+90,title:'青瓷'})));
  const many=await searchLife(plan);
  expect(many.model.items).toHaveLength(20);
  expect(many.model.omitted).toBe(many.rows.length-20);
  expect(many.model.items.every(item=>item.related.every(n=>many.model.items.some(x=>x.ref===n)))).toBe(true);
});

it('范围与来源白名单生效，不读取未授权的心愿或记忆，不支持任意全库扫描',async()=>{
  await db.settings.put({key:'life.wishes',value:'INVALID',updatedAt:1});
  await db.settings.put({key:'life.personalMemories',value:'INVALID',updatedAt:1});
  await db.lifeNotes.add({...note,id:1,title:'青瓷'});
  await db.entries.add({...bill,id:2,lifeNoteId:1});
  expect((await searchLife({...plan,sources:['diary'],terms:[],from:day,to:day})).rows.map(r=>r.id)).toEqual([1]);
  for(const patch of [{sources:['ledger']},{sources:['diary','draft']},{terms:[]},{terms:[' ']},{from:'2026-02-30'},{from:'2027-01-01'}]){
    await expect(searchLife({...plan,...patch} as LifePlan)).rejects.toThrow(/范围|条件/);
  }
  await expect(searchLife({...plan,sources:['diary']},[2])).rejects.toThrow();
  await expect(searchLife({...plan,terms:[]},[])).rejects.toThrow();
});

it('日记与体验经同一张真实原账互相找回，不继续扩展到旁支账单，推荐人只在本机展示',async()=>{
  await db.lifeNotes.add({...note,id:7,body:'窗外可以望见远山'});
  await db.entries.bulkPut([{...bill,id:71,lifeNoteId:7},{...bill,id:72,note:'其他开销'}]);
  const w=await finishWish(await updateWish(await wish(),{bills:[ref,{...ref,id:72}]}));
  const result=await searchLife({...plan,terms:['远山']});
  const experience=result.rows.find(r=>r.visitId===w.visits[0].id);
  expect(experience?.detail).toContain('推荐人甲');
  expect(result.rows.map(r=>r.id).sort()).toEqual([w.id,7,71].sort());
  expect(result.model.items.find(item=>item.source==='wish')?.excerpt).toContain('有推荐人');
  expect(JSON.stringify(result.model)).not.toContain('推荐人甲');
  expect((await searchLife(plan)).rows.map(r=>r.id).sort()).toEqual([w.id,7,71,72].sort());
  await db.entries.update(71,{lifeNoteId:undefined});
  expect((await searchLife({...plan,terms:['远山']})).rows.map(r=>r.id)).toEqual([7]);
});

it('追问仅查选中的日记或单次体验及直接原账，日期按原账，不带入旁支、同日匹配或过期引用',async()=>{
  await db.lifeNotes.bulkAdd([{...note,id:7,body:'窗外可以望见远山',occurredAt:time('2026-06-17')},{...note,id:8,title:'青瓷'}]);
  await db.entries.bulkPut([{...bill,id:71,lifeNoteId:7},{...bill,id:72,note:'青瓷体验'}, {...bill,id:73,note:'同日购物'}]);
  const w=await finishWish(await updateWish(await wish(),{bills:[ref]}));
  const visit=w.visits[0];
  await updateWish(w,{visits:[visit,{...visit,id:crypto.randomUUID(),date:day,bills:[{...ref,id:72}]}]});
  const q={...plan,from:day,to:day,terms:[]};
  const wishFocus={source:'wish' as const,id:w.id,visitId:visit.id};
  const diaryFocus={source:'diary' as const,id:7};
  const one=await searchLife(q,undefined,wishFocus), other=await searchLife(q,undefined,diaryFocus);
  expect(one.focus).toEqual(wishFocus);
  expect(one.rows.map(r=>r.id).sort()).toEqual([71,w.id].sort());
  expect(other.rows.map(r=>r.id).sort()).toEqual([71,7].sort());
  expect(JSON.stringify(one.model)).not.toContain(wishFocus.id);
  expect(await isLifeResultCurrent(one)).toBe(true);
  await db.lifeNotes.update(7,{aiExcluded:true});
  expect((await searchLife(q,undefined,diaryFocus)).rows).toEqual([]);
  expect(await isLifeResultCurrent(other)).toBe(false);
  await db.entries.update(71,{createdAt:99});
  expect((await searchLife({...q,from:'all'},undefined,wishFocus)).rows.map(r=>r.id)).toEqual([w.id]);
  await expect(searchLife({...q,sources:['wish']},undefined,wishFocus)).rejects.toThrow();
  await expect(searchLife(q,[71],wishFocus)).rejects.toThrow();
});

it('短摘录不得把否定句截成肯定句，推荐人姓名重复出现在关联记录里也不外发',async()=>{
  await db.entries.add({...bill,id:71,lifeNoteId:7,note:'陆小明代为预订青瓷课'});
  await db.lifeNotes.add({...note,id:7,body:'这次青瓷课是陆小明推荐的'});
  await updateWish(await wish(),{who:'陆小明',bills:[ref]});
  await db.lifeNotes.add({...note,id:8,body:'没去过青瓷'});
  const result=await searchLife(plan);
  expect(JSON.stringify(result.model)).not.toMatch(/陆小明|…去过青瓷/);
  expect(localLifeAnswer(result)).toContain('推荐人');
  expect(localLifeAnswer(result)).not.toContain('陆小明');
});

it('长列表投影优先保留同一条明确关联的两端，不丢失已查询的账单依据',async()=>{
  for(let i=1;i<=24;i++){
    await db.lifeNotes.add({...note,id:i,title:'青瓷'});
    await db.entries.add({...bill,id:i+100,lifeNoteId:i});
  }
  const result=await searchLife(plan);
  expect(result.model.omitted).toBe(28);
  expect(result.model.items.filter(item=>item.source==='ledger')).toHaveLength(10);
  expect(result.model.items.every(item=>item.related.length===1)).toBe(true);
});

it('可按账单标签、商家和父分类追查关联，合并重复命中，不匹配账户名',async()=>{
  await db.accounts.add({...stamp,id:1,name:'青瓷账户',balance:100,group:'cash',sortOrder:1,hidden:false,countInNetWorth:true});
  await db.categories.bulkAdd([{...stamp,id:2,name:'青瓷',icon:'',sortOrder:1,kind:'expense'},
    {...stamp,id:3,name:'学习',parentId:2,icon:'',sortOrder:2,kind:'expense'}]);
  await db.merchants.add({...stamp,id:4,name:'青瓷学苑',useCount:1});
  await db.tags.add({...stamp,id:5,name:'青瓷'});
  await db.entries.bulkPut([{...bill,id:10,accountId:1},{...bill,id:11,merchantId:4},
    {...bill,id:12,categoryId:3},{...bill,id:13},{...bill,id:14,merchantId:4,categoryId:3}]);
  await db.entryTags.bulkAdd([{entryId:13,tagId:5},{entryId:14,tagId:5}]);
  const result=await searchLife(plan);
  expect(result.rows.map(r=>r.id).sort()).toEqual([11,12,13,14]);
  expect(JSON.stringify(result.model)).not.toMatch(/青瓷账户|青瓷学苑/);
});
