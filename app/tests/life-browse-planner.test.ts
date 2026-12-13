import 'fake-indexeddb/auto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {createWish,updateWish} from '../src/core/repo/wishRepo';
import {approveLife,finishLife,prepareLife,type LifeReview} from '../src/core/repo/lifePlanner';
import {browseText} from '../src/core/repo/lifeBrowse';
import type {LifeRequest} from '../src/core/lifeSearchPlan';

const today='2026-12-13';
const destination={baseUrl:'https://test.invalid/v1',model:'qwen4-max'};
const signal=new AbortController().signal;
const stamp={createdAt:1,updatedAt:1,occurredAt:+new Date('2026-10-11T12:00:00'),deletedAt:0};
const list:LifeRequest={question:'心愿清单，以及关联的账单',sources:['wish','ledger'],browse:'list',linked:true,today,context:[]};
const refer:LifeRequest={question:'那条心愿是啥？',sources:['wish'],referPrevious:true,today,context:[list.question]};
const mock=vi.fn();
const read=(request:LifeRequest,previous?:LifeReview)=>prepareLife(request,destination,signal,{previous});
const finish=(review:LifeReview)=>finishLife(approveLife(review,false),review.request.question,destination);
const add=(title:string)=>createWish({title,category:'想去',note:'记着晚点去',who:'小林'});

beforeEach(async()=>{
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(+new Date(today+'T16:00:00'));
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl);
  await setSetting('ai.model',destination.model);
  await db.entries.bulkAdd([1,2].map(id=>({...stamp,id,type:'expense' as const,amount:id===1?5299:12345,
    accountId:1,note:id===1?'小吃':'不相关的付款',reimburseStatus:'none' as const})));
  await updateWish(await add('坐船看日落'),{bills:[{id:1,createdAt:1}]});
  await db.lifeNotes.bulkAdd([{...stamp,id:1,kind:'diary',title:'草原的晚霞'},{...stamp,id:2,kind:'photo',title:'黄昏'}]);
  await db.habits.add({id:1,sortOrder:1,name:'散步',createdAt:1,updatedAt:1});
  await db.habitChecks.add({id:1,habitId:1,day:'2026-10-11',checkAt:stamp.occurredAt,createdAt:1,updatedAt:1});
  vi.stubGlobal('fetch',mock.mockReset());
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();expect(mock).not.toHaveBeenCalled();});

it('概览只用可见分类和打卡计数，不把所有账单和私人记忆当作生活记录',async()=>{
  const overview=await finish(await read({question:'我在拾光记了些什么',sources:['diary','wish'],browse:'overview',today,context:[]}));
  expect(overview.reply).toMatch(/1 篇日记/);
  expect(overview.reply).toMatch(/1 条照片记录/);
  expect(overview.reply).toMatch(/1 个心愿/);
  expect(overview.reply).toMatch(/1 次打卡/);
  expect(overview.reply).not.toMatch(/小林|小吃|坐船|黄昏|草原/);
  expect(overview.lifeResult.result?.rows).toHaveLength(3);
});

it('关联关系由设备核对，短标题和账单在本机回答，持久化文本不复制原件',async()=>{
  const result=await finish(await read(list));
  const visible=browseText(result.lifeResult);
  expect(visible).toContain('坐船看日落');
  expect(visible).toContain('待完成');
  expect(visible).toContain('52.99');
  expect(visible).not.toMatch(/不相关|123\.45|omitted|ref\d|ledger|wish/i);
  expect(result.reply).not.toMatch(/坐船|小林|小吃/);
  const next=await finish(await read(refer,result.lifeResult));
  expect(browseText(next.lifeResult)).toContain('坐船看日落');
  expect(next.lifeResult.result?.rows.map(r=>r.source)).toEqual(['wish']);
  await db.settings.delete('life.wishes');
  await expect(read(refer,result.lifeResult)).rejects.toThrow(/变化/);
});

it('按上次看到的项目顺序选择，不能把穿插的账单算作第二个心愿',async()=>{
  await add('坐缆车');
  const {lifeResult}=await finish(await read(list));
  const choices=lifeResult.result!.rows.filter(r=>r.source==='wish');
  const picker=vi.fn(async()=>choices[1]);
  const selected=await prepareLife(refer,destination,signal,{previous:lifeResult,choose:picker});
  expect(picker).toHaveBeenCalledOnce();
  expect(browseText((await finish(selected)).lifeResult)).toContain(choices[1].title);
  const indexed=await read({...refer,ordinal:2},lifeResult);
  expect(indexed.result?.rows[0].id).toBe(choices[1].id);
  await expect(read({...refer,ordinal:3},lifeResult)).rejects.toThrow(/只有|范围/);
  await expect(read(refer)).rejects.toThrow(/上轮|上一轮|重新查询/);
});

it('明确浏览只在本机执行，不能伪造本机查询的外发授权',async()=>{
  const awaited=await read(list);
  expect(()=>approveLife(awaited,true)).toThrow(/本机/);
  const local=await read(list);
  local.request.browse=undefined;
  expect(()=>approveLife(local,true)).toThrow(/变化/);
});

it('选单篇日记只看该条的摘要，关闭记忆时不把不可用当成从未记录',async()=>{
  const diary:LifeRequest={...list,linked:undefined,question:'看看我都写过哪些日记',sources:['diary'],noteKind:'diary'};
  const {lifeResult}=await finish(await read(diary));
  expect(browseText(lifeResult)).toContain('草原的晚霞');
  expect(browseText(lifeResult)).not.toContain('黄昏');
  await setSetting('life.autoRecall',false);
  const memories=await finish(await read({...list,linked:undefined,question:'看看我的个人记忆',sources:['memory']}));
  expect(memories.reply).toContain('记忆已关闭');
  expect(memories.reply).not.toMatch(/没有找到|0 条/);
});

it('多个心愿分开列出各自关联的金额和总净支出',async()=>{
  await updateWish(await add('学划桨'),{bills:[{id:2,createdAt:1}]});
  const result=await finish(await read(list));
  expect(browseText(result.lifeResult)).toContain('176.44');
  expect(browseText(result.lifeResult)).toMatch(/坐船看日落[^\n]*52\.99/);
  expect(browseText(result.lifeResult)).toMatch(/学划桨[^\n]*123\.45/);
});
