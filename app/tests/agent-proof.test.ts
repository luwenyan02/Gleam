import {expect,it} from 'vitest';
import {checkAmounts,recordFacts,verifiedText} from '../src/core/repo/agentFacts';
import type {TaskData} from '../src/core/repo/taskData';

function row(payload:unknown,label='账单'):TaskData {
  return {label,payload,local:'',verify:async()=>{}};
}
function render(...records:TaskData[]){
  const facts=records.flatMap((record,i)=>recordFacts('E'+(i+1),record));
  return (text:string)=>verifiedText(text,facts,records,'',true);
}

it('整段核对货币符号、正负号、金额分隔与单位，拒绝只匹配尾数',()=>{
  const records=[row([{expenseFen:710,adjustmentFen:-525}])];
  for(const text of ['７．１０ 元，-￥5.25','7.1 块钱，¥-5.25','- 7.10 元']){
    expect(checkAmounts(text,records,'',true),text).toBe(true);
  }
  for(const text of ['７.１１ 元','7.10 万元','999 块','7.10 亿元','1,7.10 元','1.7.10 元','-¥7.10','¥5.25','７１０ 分钱','7.10 元元']){
    expect(checkAmounts(text,records,'',true),text).toBe(false);
  }
});

it('汇总金额可超过单笔录入上限，同一证据中的其他字段不能替代本指标',()=>{
  const show=render(row([{expenseFen:100000000,incomeFen:5200,refundFen:0}]));
  expect(show('支出 {{E1.1}}，收入 52 元')).toBe('支出 1,000,000.00 元，收入 52 元');
  expect(show('支出 0 元')).toBeUndefined();
  expect(show('支出 52 元，收入 1,000,000 元')).toBeUndefined();
  expect(show('收入 {{E1.1}}')).toBeUndefined();
});

it('按分组核对别名与金额，槽位也要遵守同一行的依据',()=>{
  const groups=[{key:'备注 7',expenseFen:710},{key:'备注 2',expenseFen:4130}];
  const record=row([{groups}]);
  record.ledger={plans:[{groupBy:'note',where:[]}],results:[{labels:{'备注 7':'甲组','备注 2':'乙组'}}]} as unknown as TaskData['ledger'];
  const show=render(record);
  expect(show('备注 7 {{E1.1}}，备注 2：41.30 元')).toBe('甲组 7.10 元，乙组：41.30 元');
  expect(show('备注 2：41.30 元\n备注 7：7.10 元')).toBeDefined();
  expect(show('备注 2：7.10 元，备注 7：41.30 元')).toBeUndefined();
  expect(show('备注 7：{{E1.2}}')).toBeUndefined();
  expect(show('备注 9：7.10 元')).toBeUndefined();
});

it('逐项区分不同来源和查询范围，允许顺序改变和无歧义的金额',()=>{
  const first=row([{expenseFen:740}],'来源甲'),second=row([{expenseFen:1320}],'来源乙');
  const show=render(first,second);
  expect(show('来源乙 13.2 元；来源甲 7.4 元')).toBeDefined();
  expect(show('来源甲 13.20 元，来源乙 7.40 元')).toBeUndefined();
  expect(show('来源甲 {{E2.1}}')).toBeUndefined();
  const batch=row([{expenseFen:740},{expenseFen:1320}]);
  batch.ledger={plans:['项目甲','项目乙'].map(name=>({where:[{op:'equals',values:[name]}]})),results:[]} as unknown as TaskData['ledger'];
  expect(render(batch)('项目甲 7.4 元，项目乙 13.20 元')).toBeDefined();
  expect(render(batch)('项目甲 13.2 元，项目乙 7.40 元')).toBeUndefined();
});

function ledger(periods:[string,string,number][]) {
  const entries=periods.map(([, ,expenseFen])=>({matched:1,expenseFen,incomeFen:0,refundFen:0,transferFen:0}));
  const record=row(entries);
  record.ledger={
    plans:periods.map(([from,to])=>({from,to,where:[],types:['expense'],groupBy:'none'})),
    results:entries.map(summary=>({summary})),
  } as unknown as TaskData['ledger'];
  return record;
}

it('不能把跨月账本合计、全部历史或不同的日期区间缩成单月结果',()=>{
  const show=render(ledger([['2024-07-10','2024-08-18',7910]]));
  for(const text of ['2024年8月支出 79.10 元','2024-08：{{E1.1}}','2024年7月15日至8月18日合计 79.10 元',
    '2024-07-10 至 2024-08-15 支出 79.10 元'])expect(show(text),text).toBeUndefined();
  for(const text of ['2024-07-10 至 2024-08-18 支出 79.10 元','2024年7月10日到8月18日：{{E1.1}}',
    '2024年7月至8月合计 79.10 元','2024年7月和8月共 79.10 元'])expect(show(text),text).toBeDefined();
  expect(render(ledger([['all','2024-08-18',7910]]))('2024年8月支出 79.10 元')).toBeUndefined();
});

it('分期数据可按日期交叉陈述与合计，重复日期和其他独立结果不影响匹配',()=>{
  const show=render(ledger([['2025-05-01','2025-05-31',700],['2025-06-01','2025-06-30',1210]]));
  for(const text of ['2025年5月 7 元，6月 12.1 元，合计 19.10 元','2025-06：12.1 元，2025-05：7 元',
    '2025年5月（2025年5月）支出 7 元','2024年1月有其他活动。2025年6月支出 12.1 元',
    '2025年5月和6月合计 {{E1.1}}','2025-05-01 至 2025-06-30 共 19.1 元',
    '2024年12月的备注已核对。支出 7 元'])expect(show(text),text).toBeDefined();
  for(const text of ['2025年5月支出 12.1 元','2025-06 支出 7 元','2025年5月合计 19.1 元',
    '2025年5月 7 元，6月 7 元','2024年5月支出 7 元'])expect(show(text),text).toBeUndefined();
});

it('分组和逐笔数据按各自时间核验，不能沿用父汇总范围或串用其他月份金额',()=>{
  const record=ledger([['2025-01-01','2025-02-28',1610]]);
  record.ledger!.plans[0].groupBy='month';
  record.payload=[{summary:{expenseFen:1610,groups:[{key:'2025-01',expenseFen:790},{key:'2025-02',expenseFen:820}]},
    rows:[{date:'2025-01-14',amountFen:301}]}];
  const show=render(record);
  expect(show('2025年1月 7.90 元、2025年2月 8.20 元')).toBeDefined();
  expect(show('2025年1月 8.20 元')).toBeUndefined();
  expect(show('2025-01-14 原额 3.01 元')).toBeDefined();
  expect(show('2025-01-15 原额 3.01 元')).toBeUndefined();
});

it('未查询的空字段不能证明零元，真实冲抵到零的净支出仍可交付',()=>{
  const show=render(ledger([['2025-03-01','2025-03-31',450]]));
  for(const answer of ['0 元','合计 0 元','收入 0 元','总计 {{E1.2}}','转账 0 元'])expect(show(answer),answer).toBeUndefined();
  expect(render(ledger([['2025-03-01','2025-03-31',0]]))('2025年3月净支出为 0 元')).toBeDefined();
});

it('同句并列月份和多项金额按展示次序核对，不能拿别的月份充数',()=>{
  const show=render(ledger([['2025-05-01','2025-05-31',700],['2025-06-01','2025-06-30',1210]]));
  expect(show('2025年5月、6月分别支出 7 元、12.1 元')).toBeDefined();
  expect(show('2025年6月与5月依次为 {{E1.6}} 和 {{E1.2}}')).toBeDefined();
  expect(show('2025年5月、6月分别支出 12.1 元、7 元')).toBeUndefined();
  expect(show('2025年6月与5月依次为 {{E1.2}} 和 {{E1.6}}')).toBeUndefined();
  expect(show('2025年5月份合计 7 元，6月份合计 12.10 元')).toBeDefined();
});

it('跨月明细合计不能借未覆盖的中间月份证明一个连续区间',()=>{
  const show=render(ledger([['2025-05-01','2025-05-31',700],['2025-07-01','2025-07-31',1210]]));
  expect(show('2025年5月和7月合计 19.10 元')).toBeDefined();
  expect(show('2025年5月到7月合计 19.10 元')).toBeUndefined();
});

it('三个月份连续列举时不能遗失清单起点或年份',()=>{
  const show=render(ledger([['2025-05-01','2025-05-31',100],['2025-06-01','2025-06-30',200],['2025-07-01','2025-07-31',300]]));
  expect(show('2025年5月、6月及7月合计 6 元')).toBeDefined();
  expect(show('2024年5月、6月及7月合计 6 元')).toBeUndefined();
});

function habits(items:{name:string;days:number}[],period?:TaskData['period']):TaskData {
  return {...row({items,omitted:0},'习惯打卡'),subjects:items.map(item=>item.name),period};
}

it('按习惯和实际行核验打卡，不能把另一项的天数或引用挪过来',()=>{
  const record=habits([{name:'速写',days:7},{name:'植物速写',days:3}]);
  const show=render(record);
  expect(show('植物速写 3 天，速写 7 天')).toBeDefined();
  expect(show('速写 {{E1.1}}，植物速写 {{E1.2}}')).toBe('速写 7 天，植物速写 3 天');
  expect(show('植物速写 7 天，速写 3 天')).toBeUndefined();
  expect(show('速写 {{E1.2}}，植物速写 {{E1.1}}')).toBeUndefined();
  expect(show('植物速写 **７ 天**')).toBeUndefined();
  const equal=render(habits([{name:'编曲',days:3},{name:'和声',days:3}]));
  expect(equal('编曲 {{E1.2}}')).toBeUndefined();
  expect(equal('和声 {{E1.2}}，编曲 {{E1.1}}')).toBeDefined();
});

it('成对的项目清单和天数清单按顺序配对，多个项目不能冒用单项数值',()=>{
  const show=render(habits([{name:'素描',days:7},{name:'音阶',days:3}]));
  expect(show('素描、音阶分别为 7 天、3 天')).toBeDefined();
  expect(show('音阶、素描分别为 {{E1.2}}、{{E1.1}}')).toBeDefined();
  expect(show('素描、音阶分别为 3 天、7 天')).toBeUndefined();
  expect(show('素描、音阶合计 3 天')).toBeUndefined();
});

it('同名项目分时段核对，独立的金额和另一项数量不移作打卡结果',()=>{
  const feb=habits([{name:'看画展',days:4}],{from:'2024-02-01',to:'2024-02-29'});
  const mar=habits([{name:'看画展',days:2}],{from:'2024-03-01',to:'2024-03-31'});
  const show=render(feb,mar,row([{expenseFen:300}]));
  expect(show('2024年3月看画展 2 天，2月看画展 4 天，支出 3 元。另有展览 6 次。')).toBeDefined();
  expect(show('2024年3月看画展 4 天，2月看画展 2 天')).toBeUndefined();
  expect(show('2024年3月看画展 {{E1.1}}')).toBeUndefined();
  expect(show('2024年2月看画展 3 天')).toBeUndefined();
  expect(show('2024年2月看画展 4 次')).toBeUndefined();
});

it('可以原样说明用户给的统计时长，不能用时长替代实测天数',()=>{
  const record=habits([{name:'排练',days:2}]);
  const facts=recordFacts('E1',record);
  const show=(s:string)=>verifiedText(s,facts,[record],'取 15 天的记录核算排练。',true);
  expect(show('15 天内，排练打卡 2 天。')).toBeDefined();
  expect(show('排练在 15 天内共打卡 {{E1.1}}')).toBeDefined();
  expect(show('排练打卡 15 天。')).toBeUndefined();
  expect(show('排练打卡 2 天，排练打卡 15 天。')).toBeUndefined();
  expect(show('排练打卡 2 小时。')).toBeUndefined();
  expect(show('排练 {{E1.1}} 小时')).toBeUndefined();
  expect(show('打卡 2 次')).toBeUndefined();
});

it('打卡直接数字可核验全部获准行，超出模型引用上限的项目不能和前项交换',()=>{
  const items=Array.from({length:26},(_,i)=>({name:'练习'+(i+1),days:i+1}));
  const show=render(habits(items));
  expect(show('练习26 26 天，练习2 2 天')).toBeDefined();
  expect(show('练习26 2 天')).toBeUndefined();
});

function namedGroups(){
  const record=ledger([['2024-05-01','2024-05-31',1000]]);
  const groups=[{key:'备注 1',expenseFen:230},{key:'备注 2',expenseFen:770}];
  record.ledger!.plans[0].groupBy='note';
  record.ledger!.results[0].labels={'备注 1':'茶叶','备注 2':'茶叶加工'};
  Object.assign(record.ledger!.results[0].summary,{groups,groupCount:groups.length});
  record.payload=[{expenseFen:1000,groups}];
  return record;
}

it('本地分组名与别名等价核对，名称不能进入模型引用或越过分组限制',()=>{
  const record=namedGroups();
  const show=render(record);
  expect(JSON.stringify(recordFacts('E1',record))).not.toContain('茶叶');
  expect(show('茶叶加工 7.70 元，茶叶 2.30 元')).toBeDefined();
  expect(show('茶叶加工 2.30 元，茶叶 7.70 元')).toBeUndefined();
  expect(show('茶叶加工 {{E1.2}}')).toBeUndefined();
  expect(show('茶叶 备注 2 7.70 元')).toBeUndefined();
  expect(show('茶叶加工 10 元')).toBeUndefined();
  expect(show('茶叶、茶叶加工合计 10 元')).toBeDefined();
  expect(show('茶叶、茶叶加工分别是 7.70 元、2.30 元')).toBeUndefined();
  expect(show('茶叶、茶叶加工分别是 2.30 元、7.70 元')).toBeDefined();
});

it('跨来源混合结果按当前项目核对，不能把前一项名称或后续说明套给其他结果',()=>{
  const show=render(namedGroups(),habits([{name:'茶叶加工',days:4},{name:'茶叶',days:1}]));
  expect(show('茶叶加工 4 天，茶叶 2.30 元，茶叶 1 天，茶叶加工 7.70 元')).toBeDefined();
  expect(show('茶叶加工 4 天，茶叶 7.70 元')).toBeUndefined();
  expect(show('茶叶加工 4 天，茶叶 2.30 元，茶叶 4 天')).toBeUndefined();
});

it('相邻普通时长只可照录为范围，不能把用户给的天数当作结果授权',()=>{
  const record=habits([{name:'合奏',days:3}],{from:'2024-07-01',to:'2024-07-15'});
  const facts=recordFacts('E1',record);
  const show=(s:string)=>verifiedText(s,facts,[record],'核对这一段 15 天的合奏。',true);
  expect(show('最近 15 天，合奏 3 天。')).toBeDefined();
  expect(show('这 15 天的统计：合奏 {{E1.1}}。')).toBeDefined();
  expect(show('合奏打卡 15 天，合奏 3 天。')).toBeUndefined();
  expect(show('合奏 {{E1.1}} 内')).toBeUndefined();
});

it('名称中的天数、时间单位和编号不拆成测量值，也不能遮住错配',()=>{
  const show=render(habits([{name:'21天计划',days:3},{name:'运动30分钟',days:6},{name:'方案7',days:2}]));
  expect(show('21天计划 3 天，运动30分钟 6 天，方案7 {{E1.3}}')).toBeDefined();
  expect(show('运动30分钟 3 天')).toBeUndefined();
  expect(show('21天计划 {{E1.2}}')).toBeUndefined();
  expect(show('方案7 {{E1.2}}')).toBeUndefined();
});

it('分组名称含有指标名、数字和正则标点时仍用原始标签作字面比对',()=>{
  const record=namedGroups();
  record.ledger!.results[0].labels={'备注 1':'收入(样本)','备注 2':'批次3'};
  const show=render(record);
  expect(show('收入(样本) 2.30 元，批次3 {{E1.3}}')).toBeDefined();
  expect(show('收入(样本) 7.70 元')).toBeUndefined();
  expect(show('批次3 2.30 元')).toBeUndefined();
  expect(show('收入(样本) 收入 2.30 元')).toBeUndefined();
});

it('多来源同名项目的账单笔数需要账本依据，不能误认成打卡单位',()=>{
  const record=ledger([['2025-04-01','2025-04-30',6300]]);
  const show=render(habits([{name:'游泳',days:6}]),record);
  expect(show('游泳打卡 6 天，游泳支出共 1 笔，合计 63 元。')).toBeDefined();
  expect(show('游泳打卡 1 笔，支出 63 元。')).toBeUndefined();
  expect(show('游泳打卡 6 天，游泳支出共 6 笔，合计 63 元。')).toBeUndefined();
});

it('独立查询的笔数与月份、合计和各期对应，无打卡时也核验账本',()=>{
  const a=ledger([['2025-05-01','2025-05-31',1500],['2025-06-01','2025-06-30',900]]);
  for(const r of a.ledger!.results)Object.assign(r.summary,{matched:4,count:4});
  const show=render(a);
  for(const s of ['5月共4笔，6月共4笔。共8笔支出。','5月、6月各4笔支出','每月均为4笔','2025-05至2025-06共8笔',
    '5月15元，6月9元。两期合计8笔','5月15元，6月9元，总计8笔支出'])expect(show(s),s).toBeDefined();
  for(const s of ['5月6笔','5月支出15元；6月支出9元。合计4笔','5月15元，6月9元，共4笔',
    '2025年5月份6笔支出','总计8笔收入','每月均为8笔','6月8笔支出'])expect(show(s),s).toBeUndefined();
  Object.assign(a.ledger!.results[1].summary,{matched:1,count:1});
  expect(show('5月、6月分别为4笔、1笔')).toBeDefined();
  expect(show('5月、6月分别为1笔、4笔')).toBeUndefined();
  expect(show('5月、6月各4笔支出')).toBeUndefined();
});

it('同名组和分月分组不能相互取用笔数，范围重叠不能跨组合计',()=>{
  const record=namedGroups();
  const summary=record.ledger!.results[0].summary;
  Object.assign(summary,{matched:5,count:5});
  summary.groups!.forEach((g,i)=>g.count=i+2);
  record.payload=[summary];
  const show=render(record);
  expect(show('茶叶加工3笔，茶叶2笔，合计5笔。')).toBeDefined();
  expect(show('备注 2 共2笔')).toBeUndefined();
  expect(show('茶叶加工2笔')).toBeUndefined();
  expect(show('茶叶、茶叶加工合计5笔')).toBeDefined();
  expect(show('茶叶、茶叶加工合计3笔')).toBeUndefined();
  expect(show('茶叶、茶叶加工各2笔')).toBeUndefined();
  expect(show('茶叶2笔，茶叶加工3笔，合计2笔。')).toBeUndefined();
  const monthly=ledger([['2024-01-01','2024-02-29',500]]);
  Object.assign(monthly.ledger!.results[0].summary,{matched:5,count:5,groups:[
    {key:'2024-01',count:2,expenseFen:120},{key:'2024-02',count:3,expenseFen:380}],groupCount:2});
  const byMonth=render(monthly);
  expect(byMonth('2024年1月2笔，2月3笔，两月合计5笔')).toBeDefined();
  expect(byMonth('2024年1月3笔，2月2笔')).toBeUndefined();
  expect(byMonth('两月共2笔')).toBeUndefined();
  const overlap=ledger([['2024-01-01','2024-02-28',500],['2024-02-01','2024-03-31',600]]);
  expect(render(overlap)('全程共2笔')).toBeUndefined();
});

it('抵扣模式不能充当退款或报销事件，按实际金额、明细及状态条件核对',()=>{
  const record=ledger([['2025-03-01','2025-03-31',2500]]);
  const summary=record.ledger!.results[0].summary;
  Object.assign(summary,{reimburseMode:'offset',refundCount:0});
  const show=render(record);
  for(const s of ['支出25元，已冲抵报销','存在报销到账','以上支出已按报销冲抵','3月已退款','3月共1笔报销','3月退款1笔'])
    expect(show(s),s).toBeUndefined();
  expect(show('3月支出25元，按账本设置统计。')).toBeDefined();
  Object.assign(summary,{reimbursementFen:150,refundFen:500,refundCount:2});
  expect(show('3月报销到账1.5元，另有退款2笔合计5元')).toBeDefined();
  expect(show('3月退款1笔')).toBeUndefined();
  delete summary.reimbursementFen;
  record.ledger!.plans[0].where=[{field:'reimburseStatus',op:'equals',values:['done']}];
  expect(show('本月有已报销的支出记录')).toBeDefined();
});

it('笔数限制在本轮确切筛选的项目内，明细序号与总数分开核对',()=>{
  const record=ledger([['2024-08-01','2024-08-31',500],['2024-08-01','2024-08-31',700]]);
  record.ledger!.plans.forEach((p,i)=>p.where=[{field:'note',op:'equals',values:[i?'陶艺':'装帧']}]);
  Object.assign(record.ledger!.results[1].summary,{matched:2,count:2});
  const show=render(record);
  expect(show('8月装帧1笔，陶艺2笔')).toBeDefined();
  expect(show('8月装帧2笔，陶艺1笔')).toBeUndefined();
  const list=ledger([['2024-08-01','2024-08-31',500]]);
  const summary=list.ledger!.results[0].summary;
  Object.assign(summary,{matched:2,count:2});
  list.payload=[{summary,rows:[{number:1,date:'2024-08-11',amountFen:100},{number:2,date:'2024-08-21',amountFen:400}]}];
  expect(render(list)('第1笔1元，第2笔4元，共2笔。')).toBeDefined();
  expect(render(list)('合计1,002笔。')).toBeUndefined();
});

it('按月份分组的各期陈述要求所有分组都可核对，付款不等于已按支出冲抵',()=>{
  const record=ledger([['2024-01-01','2024-02-29',1000]]);
  const summary=record.ledger!.results[0].summary;
  Object.assign(summary,{matched:4,count:4,groups:[{key:'2024-01',count:2},{key:'2024-02',count:2}],groupCount:2});
  expect(render(record)('2024年1月和2月各2笔支出')).toBeDefined();
  expect(render(record)('2024年1月和2月各4笔支出')).toBeUndefined();
  Object.assign(summary,{groupCount:3,omitted:1});
  expect(render(record)('每月均为2笔')).toBeUndefined();
  Object.assign(summary,{reimburseMode:'income',reimbursementFen:500});
  expect(render(record)('有报销到账，作为收入统计。')).toBeDefined();
  expect(render(record)('已冲抵报销。')).toBeUndefined();
});

it('多组备注下逐项金额需有可见归属，不能把无名的金额列表或内部引用当成清单',async()=>{
  const record=namedGroups();
  record.payload=[record.ledger!.results[0].summary];
  const show=render(record);
  for(const text of ['两笔分别为2.30元、7.70元，合计10元。','7.70元\n2.30元','茶叶2.30元，7.70元。','第1项7.70元，第2项2.30元。'])
    expect(show(text),text).toBeUndefined();
  const projected=namedGroups();
  expect(render(projected)('{{E1.2}} 和 {{E1.3}}，共 {{E1.1}}')).toBeUndefined();
  expect(render(projected)('本期合计 {{E1.1}}')).toBe('本期合计 10.00 元');
  const {briefResults}=await import('../src/core/repo/taskSummary');
  const text=briefResults([{source:'账本',content:record.payload}],[record]);
  expect(text).toMatch(/茶叶 · 2\.30 元[\s\S]+茶叶加工 · 7\.70 元/);
});

it('分组别名与真实名称都能按展示先后成对核对，真合计和相同金额不丢失',()=>{
  const record=namedGroups();
  const show=render(record);
  expect(show('备注2、备注1分别为7.70元、2.30元')).toBe('茶叶加工、茶叶分别为7.70元、2.30元');
  expect(show('备注2、备注1分别为2.30元、7.70元')).toBeUndefined();
  expect(show('备注 1 和备注 2 合计10元')).toBe('茶叶 和茶叶加工 合计10元');
  expect(show('茶叶加工、茶叶分别为7.70元与2.30元，合计10元')).toBeDefined();
  expect(show('茶叶、茶叶加工各7.70元')).toBeUndefined();
  record.ledger!.results[0].summary.groups!.forEach(g=>g.expenseFen=500);
  const same=render(record);
  expect(same('茶叶5元，茶叶加工5元，合计10元')).toBeDefined();
  expect(same('茶叶和茶叶加工各5元')).toBeDefined();
  expect(same('备注 2 {{E1.3}}，备注 1 {{E1.2}}')).toBeDefined();
  expect(same('备注 2 {{E1.2}}，备注 1 {{E1.3}}')).toBeUndefined();
});

it('备注分组身份约束不改变同次逐笔明细和总计的交付',()=>{
  const record=namedGroups();
  record.payload=[{summary:record.ledger!.results[0].summary,rows:[{date:'2024-05-15',amountFen:170}]}];
  expect(render(record)('2024年5月15日明细1.70元，5月合计10元')).toBeDefined();
  const single=namedGroups();
  single.payload=[{groups:[{key:'备注 1',expenseFen:230}]}];
  Object.assign(single.ledger!.results[0].summary,{groupCount:1,groups:[{key:'备注 1',expenseFen:230}]});
  expect(render(single)('2.30元')).toBeDefined();
});
