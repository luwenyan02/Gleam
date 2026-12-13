import 'fake-indexeddb/auto';
import {beforeEach, it, expect} from 'vitest';
import {db} from '../src/core/db';
import {
  getLifeLedgerReview, getLifeLedgerEvidence, lifeLedgerPeriods, isLifeLedgerQuestion,
  suggestLifeLedgerScope, lifeLedgerReviewText, type LifeLedgerScope,
} from '../src/core/repo/lifeLedgerContextRepo';

const now = new Date(2026,11,13,14).getTime();
const q = '帮我分析一下我最近4个月的财务情况。';
const window4:LifeLedgerScope = {month:'2026-12',period:'calendar',includeIncome:false,analysis:'window',months:4,through:'2026-12-13'};
beforeEach(async()=>{await db.delete(); await db.open();});

it.each([q,'这四个月钱都花在哪了？','过去的 4 个月我花了多少？','帮我看看我近四个月的财务状况',
  '我最近四个月的消费情况怎么样？','请复盘一下近 ４ 个月的开销','这4个月的财务情况','帮我算算这四个月花了多少钱'])('同义问法先预览 %s', async text=>{
  expect(isLifeLedgerQuestion(text)).toBe(true);
  expect(await suggestLifeLedgerScope(text,now)).toEqual(window4);
});

it.each(['帮我看看他最近4个月的财务情况','分析小明近四个月的消费','分析一下公司过去4个月的财务',
  '最近四个月的财务情况怎么分析','不要查我的账单，分析最近4个月支出','改写“这四个月钱都花在哪了？”','最近四个月支出有点多，我很烦'])('不读其他主体或非查询 %s',text=>expect(isLifeLedgerQuestion(text)).toBe(false));

it('过去完整月和跨年按本地日历计算，超出支持范围不回退单月',async()=>{
  expect(await suggestLifeLedgerScope('分析最近 4 个完整月的收支',now)).toEqual({month:'2026-11',period:'calendar',analysis:'window',months:4,includeIncome:true});
  const scope = await suggestLifeLedgerScope(q,new Date(2026,1,1).getTime());
  const r = await getLifeLedgerReview(q,scope);
  expect(lifeLedgerPeriods(r).map(p=>p.scope.month)).toEqual(['2025-11','2025-12','2026-01','2026-02']);
  await expect(suggestLifeLedgerScope('分析我的近15个月消费',now)).rejects.toThrow();
  for (const invalid of [{months:0},{months:13},{months:1.5},{through:'2026-11-30'},{through:'2026-12-32'},{analysis:'year' as const}]) {
    await expect(getLifeLedgerReview(q,{...window4,...invalid})).rejects.toThrow();
  }
});

it('从九月到十二月十三日，首末边界到分可核对，未完月不比较整月，排除未来、转账、删除',async()=>{
  for (const [index,date] of ['08-31','09-01','10-10','11-02','12-13','12-14','12-01','12-05'].entries()) {
    await db.entries.add({id:index+1,type:index===6?'transfer':'expense',occurredAt:new Date('2026-'+date+'T23:59:59').getTime(),createdAt:1,updatedAt:1,deletedAt:index===7?1:0,amount:100+index,reimburseStatus:'none'});
  }
  const r=await getLifeLedgerReview(q,window4);
  expect(r.summary.totals.expenseFen).toBe(410);
  expect(lifeLedgerReviewText(r)).toContain('未结束');
  expect(lifeLedgerReviewText(r)).not.toContain('变化百分比');
  expect((await getLifeLedgerEvidence(r,{month:'total',type:'expense'})).items.map(e=>e.id).sort()).toEqual([2,3,4,5]);
});

it.each(['自然月','财务月'])('刷新后能重新核对日期明确的%s追问', async period=>{
  const question='分析我的截至 2026-05 '+period+'的近6个月收支趋势。';
  expect(isLifeLedgerQuestion(question)).toBe(true);
  expect(await suggestLifeLedgerScope(question,now)).toEqual({
    month:'2026-05',period:period==='自然月'?'calendar':'accounting',includeIncome:true,analysis:'trend',
  });
});

it('识别带助词的自然月查询和口语表达，未完月不发送首尾变化', async()=>{
  expect((await getLifeLedgerReview(q,window4)).summary.analysis?.change).toBeUndefined();
  expect(isLifeLedgerQuestion('帮我看看我最近四个月的钱都花去哪了')).toBe(true);
  expect((await suggestLifeLedgerScope('分析过去的十二个月支出',now)).analysis).toBe('rollingYear');
  expect((await suggestLifeLedgerScope('分析最近的一个月支出',now)).period).toBe('recent');
});
