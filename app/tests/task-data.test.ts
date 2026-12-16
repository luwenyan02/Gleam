import 'fake-indexeddb/auto';
import {it,expect,beforeEach,afterEach,vi} from 'vitest';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';
import {readTaskData} from '../src/core/repo/taskData';
import {createWish} from '../src/core/repo/wishRepo';
import {turnScope} from '../src/core/agentTurn';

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
it('普通输入只按明确的隐私边界收紧发送范围',()=>{
  for(const text of ['晚安','帮我规划明天的安排','我添加了哪些skill','整理自己的资料']){
    expect(turnScope(text)).toBe('agent');
    expect(turnScope(text,'local')).toBe('local');
    expect(turnScope(text,undefined,true)).toBe('local');
  }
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

it('本机只合并同口径、不重叠、非空的分期汇总，不能重复加总或扩大范围',async()=>{
  const {recordFacts,verifiedText}=await import('../src/core/repo/agentFacts');
  const stamp={createdAt:1,updatedAt:1};
  await db.categories.add({...stamp,id:42,name:'日用',kind:'expense',icon:'',sortOrder:1});
  await db.entries.bulkAdd([day,today].map((d,i)=>({...stamp,id:10+i,accountId:2,categoryId:42,type:'expense' as const,amount:1127+i,
    occurredAt:+new Date(d+'T14:00:00'),note:'材料',deletedAt:0,reimburseStatus:'none' as const})));
  const first={from:day,to:day,types:['expense'],where:[]},last={...first,from:today,to:today};
  for(const second of [last,first,{...last,where:[{field:'any',op:'contains',values:['材料']}]}]){
    const r=await read('query_ledger',{queries:[first,second]});
    const facts=recordFacts('E1',r);
    expect(verifiedText('合计 22.55 元',facts,[r],'')).toBe(second===last?'合计 22.55 元':undefined);
    expect(verifiedText('合计 22.54 元',facts,[r],'')).toBeUndefined();
  }
});
it('依照已校验的排序字段在分页前排列习惯',async()=>{
  await db.habits.add({id:2,name:'钩针',sortOrder:1,createdAt:1,updatedAt:1});
  const r=await read('query_habits',{from:day,to:today,terms:[],order:'asc'});
  expect(r.subjects).toEqual(['钩针','金缮']);
  await expect(read('query_habits',{from:day,to:today,terms:[],order:'none'})).rejects.toThrow();
});

it('同一时间不同筛选按真实原件去重，重叠组不得重复相加',async()=>{
  const {verifiedText,recordFacts}=await import('../src/core/repo/agentFacts');
  const stamp={createdAt:1,updatedAt:1};
  await db.categories.add({...stamp,id:22,name:'出行',kind:'expense',icon:'',sortOrder:1});
  await db.entries.bulkAdd(['地铁车费','公交车费'].map((note,i)=>({...stamp,id:i+51,accountId:2,categoryId:22,type:'expense' as const,amount:200+i,
    occurredAt:+new Date(day+'T14:00:00'),note,deletedAt:0,reimburseStatus:'none' as const})));
  for(const term of ['公交','车费']){
    const r=await read('query_ledger',{queries:['地铁',term].map(s=>({from:day,to:day,types:['expense'],
      where:[{field:'any',op:'contains',values:[s]}]}))});
    const facts=recordFacts('E1',r);
    expect(verifiedText('6.01 元',facts,[r],'')).toBeUndefined();
    if(term==='公交')expect(verifiedText('共 4.01 元',facts,[r],'')).toBe('共 4.01 元');
  }
});

it('智能体按备注精确分组并按合计升序，分组名称只在本机还原，普通查账白名单不变',async()=>{
  const stamp={createdAt:1,updatedAt:1};
  await db.categories.add({...stamp,id:55,name:'活动',kind:'expense',icon:'',sortOrder:1});
  for(const [i,amount] of [3200,710,930].entries())await db.entries.add({...stamp,id:730+i,accountId:2,categoryId:55,
    type:'expense',amount,occurredAt:+new Date(day+'T14:00:00'),note:i===1?'竹编':'彩绘',deletedAt:0,reimburseStatus:'none'});
  const args={queries:[{from:day,to:today,types:['expense'],where:[],groupBy:'note',order:'smallest'}]};
  const {parseQueries}=await import('../src/core/ledgerPlan');
  expect(()=>parseQueries(JSON.stringify(args),today)).toThrow();
  const r=await read('query_ledger',args);
  expect(JSON.stringify(r.payload)).not.toMatch(/竹编|彩绘/);
  const groups=r.ledger!.results[0].summary.groups!;
  expect(groups.map(g=>g.expenseFen)).toEqual([710,4130]);
  const {verifiedText,recordFacts}=await import('../src/core/repo/agentFacts');
  const shown=verifiedText(groups.map(g=>g.key+' '+(g.expenseFen/100)+' 元').join('\n'),recordFacts('E1',r),[r],'');
  expect(shown).toMatch(/竹编.*7\.1[\s\S]*彩绘.*41\.3/);
  const {briefResults}=await import('../src/core/repo/taskSummary');
  const fallback=briefResults([{source:r.label,content:r.payload}],[r]);
  expect(fallback).toMatch(/竹编.*7\.10 元[\s\S]*彩绘.*41\.30 元/);
  expect(fallback).not.toMatch(/备注 [0-9]|48\.40/);
  await db.entries.update(730,{note:'临时改名'});
  await expect(r.verify()).rejects.toThrow(/变化/);
});

it('接近摘录长度时优先保留完整短句，不能省掉末字、附上全文或反转否定',async()=>{
 const note={createdAt:1,updatedAt:1,kind:'diary' as const,occurredAt:+new Date(day+'T13:00:00'),deletedAt:0};
 const body='今天我去了老街，花店带回的鲜花是芍药。散步时还见到了白头鹎。';
 await db.lifeNotes.bulkAdd([{...note,body},{...note,body:'没有参加研讨会，准备回家接着翻译很长很长的会议记录和其他内容。'}]);
 const r=await read('query_life',{from:day,to:day,sources:['diary'],terms:[],mode:'browse'});
 const payload=JSON.stringify(r.payload);
 expect(payload).toContain('白头鹎');
 expect(payload).toContain('芍药');
 expect(payload).not.toContain(body);
 expect(payload.replace('没有参加研讨会','')).not.toContain('参加研讨会');
});

it('汇总仅提供查询类型对应的金额，极值、均值和时间指标按需投影',async()=>{
 const stamp={createdAt:1,updatedAt:1};
 await db.categories.add({...stamp,id:84,name:'测试',kind:'expense',icon:'',sortOrder:1});
 await db.entries.add({...stamp,id:713,accountId:2,categoryId:84,type:'expense',amount:960,
   occurredAt:+new Date(day+'T14:00:00'),note:'灯具',deletedAt:0,reimburseStatus:'none'});
 const queries=[{from:day,to:today,types:['expense'],where:[],groupBy:'note'}];
 const r=await read('query_ledger',{queries});
 expect(JSON.stringify(r.payload)).not.toMatch(/largestFen|smallestFen|incomeFen|transferFen|averageFen|averageGapDays|"latest"|"first"/);
 expect(r.payload).toMatchObject([{expenseFen:960,groups:[{expenseFen:960}]}]);
 const details=await read('query_ledger',{queries,statistics:['extremes','mean','timing']});
 expect(details.payload).toMatchObject([{expenseFen:960,largestFen:960,smallestFen:960,averageFen:960,latest:day}]);
 await expect(read('query_ledger',{queries,statistics:['arbitrary']})).rejects.toThrow();
});
it('浏览短日记时比较开头与末尾的完整分句，保留信息较多的一段，不机械移除首句',async()=>{
  const bodies=['出席的是黄丽萍。先在第三区会合，后来一同前往了第七区，全部就绪。',
    '和刘萍一起去参加画展。我选的是松木框，同伴选了胡桃木框。'];
  for(const body of bodies)
    await db.lifeNotes.add({createdAt:1,updatedAt:1,kind:'diary',occurredAt:+new Date(day+'T13:00:00'),deletedAt:0,body});
  const r=await read('query_life',{from:day,to:day,sources:['diary'],terms:[],mode:'browse'});
  const shown=JSON.stringify(r.payload);
  expect(shown).toContain('黄丽萍');
  expect(shown).toContain('刘萍');
  expect(shown).toContain('松木框');
  for(const body of bodies)expect(shown).not.toContain(body);
});

it('单日单条日记的脱敏摘录保留引号和后续分句，同日多条及主题检索不加长',async()=>{
  const note={createdAt:1,updatedAt:1,kind:'diary' as const,occurredAt:+new Date(day+'T13:00:00'),deletedAt:0};
  const body='开幕时我和黄宁挑选了两幅作品。我拿到《落雪》第32卷，黄宁选了《湖边》第17卷。';
  await db.lifeNotes.add({...note,body});
  const args={from:day,to:day,sources:['diary'],terms:[],mode:'browse'};
  const excerpt=async(input:object)=>{
    const r=await read('query_life',input);
    return (r.payload as {items:{excerpt:string}[]}).items.map(item=>item.excerpt).join(' ');
  };
  const text=await excerpt(args);
  expect(text).toContain('《落雪》第…卷');
  expect(text).toContain('《湖边》第…卷');
  expect(text).not.toMatch(/32|17/);
  expect(await excerpt({...args,terms:['开幕']})).not.toContain('湖边');
  await db.lifeNotes.add({...note,body:'收件地址在转寄单上，有密码。'});
  expect(await excerpt(args)).not.toMatch(/湖边|寄单/);
});

it('跨分句的限定信息与中文名称分隔符能进入单日核对，保留否定和末句，隐藏联系方式',async()=>{
  const body='周末我去了青桔·木艺专场，未参加桂花·剪纸专场。活动结束后带回装订本。';
  await db.lifeNotes.add({createdAt:1,updatedAt:1,kind:'diary',occurredAt:+new Date(day+'T13:00:00'),deletedAt:0,body});
  const r=await read('query_life',{from:day,to:day,sources:['diary'],terms:[],mode:'browse'});
  const text=JSON.stringify(r.payload);
  expect(text).toContain('青桔·木艺');
  expect(text).toContain('未参加桂花·剪纸');
  expect(text).toContain('装订本');
  expect(text).not.toContain(body);
});

it('省略末尾句号与截断实词的展示有区别',async()=>{
  const note={createdAt:1,updatedAt:1,kind:'diary' as const,occurredAt:+new Date(day+'T13:00:00'),deletedAt:0};
  await db.lifeNotes.bulkAdd([{...note,body:'散步时遇见一只小花猫。'},{...note,body:'散步时看见两只小狗'}]);
  const result=await read('query_life',{from:day,to:day,sources:['diary'],terms:[],mode:'browse'});
  const text=JSON.stringify(result.payload);
  expect(text).toContain('遇见一只小花猫');
  expect(text).not.toContain('小花猫…');
  expect(text).toContain('两只小…');
});
