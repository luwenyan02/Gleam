import 'fake-indexeddb/auto';
import {it,expect,beforeEach,afterEach,vi} from 'vitest';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {readTaskData} from '../src/core/repo/taskData';
import {createWish} from '../src/core/repo/wishRepo';
import {taskIntent} from '../src/core/taskIntent';

const today='2026-12-14',day='2026-11-14';
const dest={model:'m',baseUrl:'https://example.invalid'};
const q={today,question:'想看看我的心愿清单和生活数据',context:[]};
const read=(name:string,args:object)=>readTaskData(name,args,q,dest,new AbortController().signal);
beforeEach(async()=>{
  // 记录创建时间取系统时钟；固定到 today 当天中午，避免跨日后新记录落在查询截止日之外。
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(+new Date(today+'T12:00:00'));
  await db.delete();await db.open();await setSetting('ai.baseUrl',dest.baseUrl);await setSetting('ai.model',dest.model);
  const stamp={createdAt:1,updatedAt:1};
  await db.habits.add({name:'金缮',id:1,sortOrder:0,...stamp});
  await db.habitChecks.add({id:1,habitId:1,day,checkAt:+new Date(day+'T14:00:00'),...stamp});
});
afterEach(()=>{vi.useRealTimers();});
it('未知活动按本地日去重，后改动的依据不复用',async()=>{
 const r=await read('query_habits',{from:day,to:today,terms:[]});
 expect(r.local).toContain('金缮');expect(r.local).toContain('1 天');
 await r.verify();await db.habitChecks.clear();
 await expect(r.verify()).rejects.toThrow();
});
it('生活来源按本次授权可见，忽略推荐人字段并保持顺序',async()=>{
 await createWish({title:'看星云展',category:'想去',note:'藏在本机',who:'不发送'});
 const r=await read('query_life',{from:'all',to:today,sources:['wish'],terms:[],mode:'browse'});
 expect(JSON.stringify(r.payload)).toContain('看星云展');
 expect(JSON.stringify(r.payload)).not.toMatch(/不发送|藏在本机/);
 expect(r.life?.result?.rows.length).toBe(1);
});
it('财务工具结果能按原账重新核验，拒绝非法计划',async()=>{
 const args={queries:[{from:day,to:today,types:['expense'],where:[]}]};
 const r=await read('query_ledger',args);expect(r.ledger?.plans[0].from).toEqual(day);
 await expect(read('query_ledger',{...args,sql:'SELECT 1'})).rejects.toThrow();
 await expect(read('query_habits',{from:day,to:'2999-01-01',terms:[]})).rejects.toThrow();
});
it('普通聊天中的通用目标识别不依赖活动词典，手动指定也要尊重本机限制',()=>{
 for(const what of ['金缮','版画','自由潜']){
   expect(taskIntent('上个月我的'+what+'坚持了几天，花了多少钱？',false)).toBe(true);
 }
 expect(taskIntent('帮我规划明天的安排',true)).toBe(true);
 expect(taskIntent('只在本机查一下日记',true)).toBe(false);
 expect(taskIntent('晚安',true)).toBe(false);
});

it('任务心愿标题沿用生活摘录的脱敏规则，本机仍能核对完整原件',async()=>{
  await createWish({title:'去听山海音乐会',who:'',category:'想去',note:''});
  await createWish({title:'阿禾一起看展',who:'阿禾',category:'想去',note:''});
  await createWish({title:'给阿禾买礼物',who:'',category:'想去',note:''});
  await createWish({title:'预订电话 18800001234',who:'',category:'想去',note:''});
  const r=await read('query_life',{from:'all',to:today,sources:['wish'],terms:[],mode:'browse'});
  expect(JSON.stringify(r.payload)).toContain('去听山海音乐会');
  expect(JSON.stringify(r.payload)).not.toMatch(/阿禾|预订电话|18800001234/);
  expect(JSON.stringify(r.life?.result?.rows)).toContain('给阿禾买礼物');
  expect(r.subjects).toBeUndefined();
});

it('习惯按展示顺序保留本地指代，注明省略项，打卡原件不会进入待发数据',async()=>{
  const stamp={createdAt:2,updatedAt:2};
  await db.habits.bulkAdd(Array.from({length:32},(_,i)=>({id:i+2,name:'练习'+i,sortOrder:i+1,...stamp})));
  await db.habitChecks.bulkAdd(['2026-11-15','2026-11-16'].map((day,i)=>({id:i+2,habitId:10,day,checkAt:2,...stamp})));
  const r=await read('query_habits',{from:day,to:today,terms:[]});
  expect(r.subjects?.slice(0,3)).toEqual(['练习8','金缮','练习0']);
  expect(r.subjects).toHaveLength(30);
  expect(r.local).toContain('另有 3 项');
  expect(r.payload).toMatchObject({omitted:3});
  expect(JSON.stringify(r.payload)).not.toMatch(/subjects|checkAt|habitId|createdAt|updatedAt|练习31/);
});

it('同一习惯的中间打卡日或原件改变，即使首末日期与总数相同也不能复用',async()=>{
  const stamp={createdAt:1,updatedAt:1};
  await db.habitChecks.bulkAdd(['2026-11-15','2026-11-17'].map((day,i)=>({id:i+2,habitId:1,day,checkAt:2,...stamp})));
  const r=await read('query_habits',{from:day,to:today,terms:[]});
  await db.habitChecks.update(2,{day:'2026-11-16'});
  await expect(r.verify()).rejects.toThrow(/变化/);
  await db.habitChecks.update(2,{day:'2026-11-15',updatedAt:5});
  await expect(r.verify()).rejects.toThrow(/变化/);
});

it('多项习惯共用一次五万条打卡扫描上限',async()=>{
  await db.habits.add({name:'练习',id:2,sortOrder:1,createdAt:1,updatedAt:1});
  // 模拟各自不足上限的两批读取，避免向浏览器数据库大批量写入。
  const rows=Array.from({length:25001},(_,i)=>({id:i,habitId:1,day,checkAt:i,createdAt:i,updatedAt:i}));
  const where=vi.spyOn(db.habitChecks,'where').mockReturnValue({
    between:()=>({limit:(n:number)=>({toArray:async()=>rows.slice(0,n)})}),
  } as never);
  try{
    await expect(read('query_habits',{from:day,to:today,terms:[]})).rejects.toThrow(/范围/);
  }finally{where.mockRestore();}
});

it.each([
  ['query_habits',{from:day,to:today,terms:[]}],
  ['query_ledger',{queries:[{from:day,to:today,types:['expense'],where:[]}]}],
  ['query_life',{from:'all',to:today,sources:['wish'],terms:[],mode:'browse'}],
] as const)('%s 复核使用会话信号，任务分步超时后仍能保留已完成的部分',async(name,args)=>{
  const step=new AbortController(),session=new AbortController();
  const r=await readTaskData(name,args,q,dest,step.signal);
  step.abort();
  await expect(r.verify(session.signal)).resolves.toBeUndefined();
  session.abort();
  await expect(r.verify(session.signal)).rejects.toThrow();
});
it('综合查账允许指定组的逐笔线索，其他组仍只给汇总，复核不发送日期或编号',async()=>{
  const stamp={createdAt:1,updatedAt:1};
  await db.categories.add({...stamp,id:42,name:'拓印展',kind:'expense',icon:'',sortOrder:1});
  await db.entries.add({...stamp,id:445566,accountId:2,categoryId:42,type:'expense',amount:6234,
    occurredAt:+new Date(day+'T14:00:00'),note:'订单号：445566',deletedAt:0,reimburseStatus:'none'});
  const base={from:day,to:today,types:['expense'],where:[]};
  const r=await read('query_ledger',{queries:[{...base,analysis:'detail'},base,{...base,analysis:'audit'}]});
  const [detail,summary,audit]=r.payload as any[];
  expect(detail.rows[0]).toMatchObject({date:day,amountFen:6234,category:'拓印展'});
  expect(summary.rows).toBeUndefined();
  expect(audit.clues[0].category).toBe('拓印展');
  expect(JSON.stringify(audit.clues)).not.toMatch(/2026-11|amountFen|445566/);
  expect(JSON.stringify(r.payload)).not.toMatch(/445566|categoryId|accountId/);
});
