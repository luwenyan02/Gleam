import { expect, it } from 'vitest';
import type { FinanceInsights } from '../src/core/financeInsights';
import { financeChartHtml, financeInsightsHtml, financeRowHtml, financeSelection } from '../src/features/life/financeInsightsView';

const previous={label:'2026-10',value:5000,rows:[2,3]};
const current={label:'2026-11',value:24000,rows:[0,1]};
const meals={label:'工作简餐',value:4000,rows:[1]};
const trip={label:'旅游 <svg onload="x">',value:20000,rows:[0]};
const data:FinanceInsights={
  metric:'净支出',unit:'fen',period:'month',dimension:'分类',trend:[previous,current],
  breakdown:[trip,{...meals,value:9000,rows:[1,2,3]}],
  rows:[20000,4000,2000,3000].map((amount,i)=>({id:985731+i,createdAt:1,updatedAt:1,kind:'支出',
    date:i<2?'2026-11-01':'2026-10-01',label:'PRIVATE_RAW_NOTE',amount,value:amount})),
  comparison:{previousQuery:0,previous,current,delta:19000,contributions:[
    {...trip,previousRows:[]},{...meals,value:-1000,previousRows:[2,3]},
  ]},
  anomalies:[{...trip,reason:'单笔超过中位数 <img>'}],
};

it('本机图形不把备注或原始 ID 拼入聊天，所有动态文案均转义',()=>{
  const html=financeInsightsHtml(data,false);
  expect(html).toContain('月度趋势');
  expect(html).toContain('分类对比');
  expect(html).toContain('净支出增加 ¥190.00');
  expect(html).toContain('旅游 &lt;svg onload=&quot;x&quot;&gt;');
  expect(html).toContain('单笔超过中位数 &lt;img&gt;');
  expect(html).not.toMatch(/PRIVATE_RAW_NOTE|985731|<img|<svg onload/);
  expect(html.match(/data-finance-bar="trend"/g)).toHaveLength(2);
  expect(html.match(/data-finance-contribution/g)).toHaveLength(2);
  expect(html.match(/data-finance-anomaly/g)).toHaveLength(1);
});

it('退款产生负净支出时零线位于正负柱之间，零额或极值仍能读到精确数值',()=>{
  const facts={...data,trend:[{...previous,value:-1000},{...current,value:3000}]};
  const trend=financeChartHtml(facts,'trend',0,false);
  expect(trend).toContain('--zero:75%');
  expect(trend).toContain('-10.00');
  expect(trend).toContain('30.00');
  const empty=financeChartHtml({...data,breakdown:[{...meals,value:0}]},'breakdown',0,false);
  expect(empty).not.toMatch(/NaN|Infinity/);
  expect(empty).toContain('0.00');
  const large=financeChartHtml({...data,breakdown:[{...trip,value:12345678901}]},'breakdown',0,false);
  expect(large).toContain('123,456,789.01');
  expect(large).not.toContain('<svg onload');
});

it('混合账单按笔计，浏览按钮在生成回复时禁用，空查询没有图表',()=>{
  const html=financeInsightsHtml({...data,metric:'笔数',unit:'count',comparison:undefined,anomalies:[],
    trend:[{...previous,value:2},{...current,value:2}]},true);
  expect(html).toContain('2 笔');
  expect(html).not.toMatch(/¥|2\.00/);
  for(const button of html.match(/<button[^>]*>/g)!) expect(button).toContain('disabled');
  expect(financeInsightsHtml(undefined,false)).toBe('');
  expect(financeInsightsHtml({...data,rows:[],trend:[],breakdown:[],comparison:undefined,anomalies:[]},false)).toBe('');
});

it('长时间序列从近期展示，跨页保留原始下标，点选不会复用第一页的明细',()=>{
  const trend=Array.from({length:800},(_,i)=>({label:'日期'+i,value:i,rows:[i]}));
  const html=financeInsightsHtml({...data,trend},false);
  expect(html).toContain('日期799');
  expect(html).not.toContain('日期0');
  expect(html.match(/data-finance-bar="trend"/g)!.length).toBeLessThanOrEqual(12);
  expect(html).toContain('data-finance-index="799"');
  const first=financeChartHtml({...data,trend},'trend',0,false);
  expect(first).toContain('日期0');
  expect(first).not.toContain('日期799');
});

it('同一分类前后期分别指向自己的查询，异常只列触发的原账单，越界按钮无效',()=>{
  const selection=financeSelection(data,1,'contribution',1);
  expect(selection?.sections).toMatchObject([
    {query:1,label:'2026-11',rows:[1]}, {query:0,label:'2026-10',rows:[2,3]},
  ]);
  expect(financeSelection(data,1,'previous',0)?.sections[0]).toMatchObject({query:0,rows:[2,3]});
  expect(financeSelection(data,1,'anomaly',0)?.sections[0]).toMatchObject({query:1,rows:[0]});
  expect(financeSelection(data,1,'breakdown',1)?.sections[0].rows).toEqual([1,2,3]);
  expect(financeSelection(data,1,'trend',99)).toBeUndefined();
  expect(financeSelection(data,1,'__proto__',0)).toBeUndefined();
});

it('按商家对比可有很多变化项，初次渲染只附前几项，保留继续查看入口',()=>{
  const contributions=Array.from({length:700},(_,i)=>({label:'商家'+i,value:i+1,rows:[0],previousRows:[]}));
  const html=financeInsightsHtml({...data,dimension:'商家',comparison:{...data.comparison!,contributions}},false);
  expect(html.match(/data-finance-contribution/g)!.length).toBeLessThanOrEqual(5);
  expect(html).toContain('data-more-changes');
  expect(html).not.toContain('商家699');
});

it('下钻退款与报销时同时保留原额和计入口径，混合查询不把笔数当成金额',()=>{
  const row={...data.rows[0],label:'<不可执行>',amount:5000,value:-5000,kind:'退款'};
  const refund=financeRowHtml(data,row,345);
  expect(refund).toContain('原额 ¥50.00');
  expect(refund).toContain('-¥50.00');
  expect(refund).toContain('data-finance-row="345"');
  expect(refund).toContain('&lt;不可执行&gt;');
  const reimbursed=financeRowHtml(data,{...row,kind:'支出',value:3000},1);
  expect(reimbursed).toContain('原额 ¥50.00');
  expect(reimbursed).toContain('¥30.00');
  const mixed=financeRowHtml({...data,unit:'count',metric:'笔数'},{...row,value:0},1);
  expect(mixed).toContain('¥50.00');
  expect(mixed).not.toContain('¥0.00');
});

it('未结束的月份单列截至日，日柱在同一年内缩写并保留无障碍日期',()=>{
  const trend=financeChartHtml({...data,trend:[previous,current,{...current,label:'2026-12（至13日）'}]},'trend',0,false);
  expect(trend).toContain('2026-12<small>至13日</small>');
  const day=financeChartHtml({...data,period:'day',trend:[{...current,label:'2026-08-23'}]},'trend',0,false);
  expect(day).toContain('aria-label="2026-08-23');
  expect(day).toContain('>08/23<');
});
