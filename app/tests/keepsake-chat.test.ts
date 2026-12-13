import 'fake-indexeddb/auto';
import { beforeEach,afterEach,expect,it,vi } from 'vitest';
import { db } from '../src/core/db';
import { approveLife, finishLife, prepareLife } from '../src/core/repo/lifePlanner';
import { isLifeResultCurrent, searchLife } from '../src/core/repo/lifeEvidence';
import { getKeepsakes } from '../src/core/repo/keepsakeRepo';
import { setSetting } from '../src/core/repo/settingsRepo';
import { secretStore } from '../src/core/secretStore';
import { savePersonalMemory } from '../src/core/repo/personalMemoryRepo';
import { createWish, finishWish, updateWish } from '../src/core/repo/wishRepo';
import type { Keepsake } from '../src/core/keepsake';
import type { LifeRequest } from '../src/core/lifeSearchPlan';

const today='2026-12-13';
const stamp={createdAt:300,updatedAt:300,occurredAt:+new Date('2026-05-10T12:30:00'),deletedAt:0};
const target={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
const signal=new AbortController().signal;
const request:LifeRequest={question:'帮我核对一下那次的花费。',today,sources:['wish','ledger'],context:[]};
const mock=vi.fn();
let selected:Keepsake;
const start=(related=false)=>prepareLife(request,target,signal,{keepsake:{item:selected,related}});

beforeEach(async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(+new Date(today+'T12:00:00'));
  await db.delete(); await db.open();
  await setSetting('ai.baseUrl',target.baseUrl);
  await setSetting('ai.model',target.model);
  await secretStore.set('ai.apiKey','fixture-test');
  mock.mockReset().mockImplementation(async()=>new Response(JSON.stringify({choices:[{message:{content:'已核对。'}}]})));
  vi.stubGlobal('fetch',mock);
  const entry={...stamp,type:'expense' as const,reimburseStatus:'none' as const};
  await db.entries.bulkAdd([{...entry,id:22,amount:3800},{...entry,id:30,amount:400},{...entry,id:44,amount:3600},{...entry,id:45,amount:9999}]);
  const w=await finishWish(await createWish({title:'青瓷工坊体验',who:'阿夏',category:'想去',note:'经过那座小桥'}));
  const a=w.visits[0];
  await updateWish(w,{ visits:[
    {...a,date:'2026-05-10',text:'第一次印了一只蓝色的碗。',bills:[{id:22,createdAt:300},{id:30,createdAt:300}]},
    {...a,id:crypto.randomUUID(),date:'2026-03-12',text:'另一回去',bills:[{id:44,createdAt:300}]},
  ] });
  selected=(await getKeepsakes()).items.find(i=>i.visitId===a.id)!;
});
afterEach(async()=>{vi.useRealTimers();vi.unstubAllGlobals();await secretStore.remove('ai.apiKey');});

it('引用按原件查找，保留当次花费，忽略同日未链接、另一次体验和无关消息',async()=>{
  const review=await start();
  expect(review.result!.rows.filter(r=>r.source==='ledger').map(r=>r.id).sort()).toEqual([22,30]);
  expect(review.result!.rows.filter(r=>r.source==='wish')).toHaveLength(1);
  expect(review.result!.rows.find(r=>r.source==='wish')?.recommender).toBe('阿夏');
  const {reply}=await finishLife(approveLife(review,false),request.question,target);
  expect(reply).toContain('42.00');
  expect(mock).not.toHaveBeenCalled();
});

it('主动扩展才读取其他推荐、同主题日记和记忆，不采用同日相邻推断',async()=>{
  const another=await createWish({title:'听音乐会',who:'阿夏',category:'想去',note:'仅用于本机'});
  await createWish({title:'雨中散步',who:'阿夏的朋友',category:'想去',note:''});
  await db.lifeNotes.bulkAdd([
    {...stamp,id:8,kind:'diary',title:'青瓷工坊体验',body:'烧出来的颜色很好看。'},
    {...stamp,id:9,kind:'diary',title:'这天很开心',aiExcluded:true,body:'青瓷工坊体验'},
    {...stamp,id:10,kind:'diary',title:'另一件事'},
  ]);
  await savePersonalMemory('我喜欢青瓷工坊体验的白瓷器。');
  const review=await start(true);
  const rows=review.result!.rows;
  expect(rows.some(r=>r.id===another.id)).toBe(true);
  expect(rows.filter(r=>r.source==='diary').map(r=>r.id)).toEqual([8]);
  expect(rows.some(r=>r.title==='雨中散步')).toBe(false);
  expect(rows.some(r=>r.source==='memory')).toBe(true);
  expect(rows.filter(r=>r.source==='ledger').map(r=>r.id).sort()).toEqual([22,30]);
  expect(mock).not.toHaveBeenCalled();
  await setSetting('life.autoRecall',false);
  expect(await isLifeResultCurrent(review.result!)).toBe(false);
  expect((await start(true)).result!.rows.some(r=>r.source==='memory')).toBe(false);
  const fresh=await start();
  const grant=approveLife(fresh,true);
  await finishLife(grant,request.question,target);
  expect(mock).toHaveBeenCalledOnce();
  const payload=JSON.parse(mock.mock.calls[0][1].body);
  expect(payload.enable_search).not.toBe(true);
  expect(payload.messages.at(-1).content).toBe(JSON.stringify({question:request.question,...fresh.result!.model}));
  expect(payload.messages.at(-1).content).not.toMatch(/阿夏|另一回去|仅用于本机/);
  await expect(finishLife(grant,request.question,target)).rejects.toThrow();
});

it('照片只用文字，不读取图片或会话，排除或改动后停止使用引用和授权',async()=>{
  await db.lifeNotes.add({...stamp,id:9,kind:'photo',title:'看花',body:'拍到了一朵红花。',photoRefs:[100],conversation:[{role:'user',content:'PRIVATE'}]});
  selected=(await getKeepsakes()).items.find(i=>i.id===9)!;
  const review=await start();
  expect(review.result!.rows.map(r=>r.id)).toEqual([9]);
  expect(JSON.stringify(review.result!.model)).not.toContain('PRIVATE');
  const grant=approveLife(review,true);
  await db.lifeNotes.update(9,{aiExcluded:true});
  expect(await isLifeResultCurrent(review.result!)).toBe(false);
  await expect(finishLife(grant,request.question,target)).rejects.toThrow();
  await expect(start()).rejects.toThrow(/回忆已变化/);
  expect(mock).not.toHaveBeenCalled();
});

it('移除、隐藏和还原分开，先前核准的关联在隐私变动后失效',async()=>{
  const stamps = {...stamp,id:88,kind:'diary' as const,title:'青瓷工坊体验'};
  await db.lifeNotes.add(stamps);
  const {setKeepsakeFlag,keepsakeKey}=await import('../src/core/repo/keepsakeRepo');
  const key=keepsakeKey('diary',88,stamps.createdAt);
  await setKeepsakeFlag([key],'removed',true);
  const lookup=()=>searchLife({sources:['diary','wish'],terms:['青瓷'],from:'all',to:today});
  const original=await lookup();
  expect(original.rows.some(r=>r.id===88)).toBe(true);
  const review=await start(true);
  expect(review.result!.rows.some(r=>r.id===88)).toBe(true);
  await setKeepsakeFlag([key],'hidden',true);
  expect(await isLifeResultCurrent(original)).toBe(false);
  expect((await lookup()).rows.some(r=>r.id===88)).toBe(false);
  expect(await isLifeResultCurrent(review.result!)).toBe(false);
  expect((await start(true)).result!.rows.some(r=>r.id===88)).toBe(false);
  await setKeepsakeFlag([selected.key],'hidden',true);
  const remaining=(await lookup()).rows.filter(r=>r.id===selected.id);
  expect(remaining).toHaveLength(1);
  expect(remaining[0].visitId).not.toBe(selected.visitId);
  await expect(start()).rejects.toThrow(/回忆已变化/);
  expect(mock).not.toHaveBeenCalled();
});

it('以当次净支出回答，授权后新增退款也要重新核对',async()=>{
  const review=await start();
  await db.entries.add({...stamp,id:90,type:'expense',amount:1800,refundFlag:true,refundOfEntryId:22,reimburseStatus:'none'});
  expect(await isLifeResultCurrent(review.result!)).toBe(false);
  const fresh=await start();
  expect(fresh.result!.model.summary).toContain('24.00');
  const local=await prepareLife({...request,question:'只在本机看这次体验'},target,signal,{keepsake:{item:selected,related:false}});
  expect(()=>approveLife(local,true)).toThrow(/仅在本机/);
  expect(mock).not.toHaveBeenCalled();
});
