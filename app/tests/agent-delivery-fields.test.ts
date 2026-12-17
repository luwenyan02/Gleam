import {expect,it} from 'vitest';
import {newState,reviseGoals,observeState} from '../src/core/repo/agentState';
import {deliverGoals,validateObservedFields,dateMentions} from '../src/core/repo/agentDelivery';
import type {ApprovedResult} from '../src/core/repo/taskSummary';
import type {TaskData} from '../src/core/repo/taskData';
import {recordFacts,verifiedText} from '../src/core/repo/agentFacts';

const a={name:'描图',days:6,first:'2027-02-04',latest:'2027-02-17'};
const b={name:'拉伸',days:3,first:'2027-02-03',latest:'2027-02-08'};
const item=(content:unknown):ApprovedResult=>({source:'样本',content});
const habit=item({items:[a],omitted:0});
function accepts(n:number,reply:string,receipt:ApprovedResult,evidence?:unknown){
  const state=newState();
  reviseGoals(state,Array.from({length:n},(_,i)=>String(i+1)));
  observeState(state,{status:'received',source:receipt.source,ref:'E1'});
  const ok=deliverGoals(state,[receipt],reply,evidence);
  if(ok)expect(state.coverage).toEqual(state.goals.map(()=>['E1']));
  else expect(state.coverage).toBeUndefined();
  return ok;
}

it('不同来源重复同一个值，不能拿一次出现的值为两个未区分的目标背书',()=>{
  const state=newState();
  reviseGoals(state,['规格','可选配色']);
  const approved=['{"name":"云白"}','{"color":"云白"}'].map((value,i)=>{
    observeState(state,{status:'received',source:'样本',ref:'E'+(i+1)});
    return item(value);
  });
  expect(deliverGoals(state,approved,'云白。',[['E1'],['E2']])).toBe(false);
  expect(deliverGoals(state,approved,'name：云白，color：云白。',[['E1'],['E2']])).toBe(true);
});

it('同一清单的条目不能在单项答复中互换列，也不能只靠字段名提供依据',()=>{
  const receipt=item(JSON.stringify([{title:'夏草',tag:'A7'},{title:'春石',tag:'D9'}]));
  expect(validateObservedFields('夏草 D9。',[receipt])).toBe(false);
  expect(validateObservedFields('夏草 A7。',[receipt])).toBe(true);
  expect(validateObservedFields('夏草和春石可以比较。',[receipt])).toBe(true);
  expect(validateObservedFields('A7 与 D9 各有特点。',[receipt])).toBe(true);
  expect(validateObservedFields('夏草 A7。夏草 A7。',[receipt])).toBe(true);
  expect(accepts(2,'夏草和春石可以比较。',receipt)).toBe(false);
});

it('同一天在不同精度下保留实际位置，不能把金额和天数当日期',()=>{
  const line='2027 年 2 月 4 日，2月17号、2027-02-18、19 日，98.02 元，10 天';
  expect(dateMentions(line).map(({index,end,value})=>[line.slice(index,end),value])).toEqual([
    ['2027 年 2 月 4 日','2027-02-04'],['2月17号','02-17'],['2027-02-18','2027-02-18'],['19 日','19']]);
});

it('打卡独立核对数量、首日、末日，共用一份回执或拆开目标结果相同',()=>{
  const text='描图共 **6 天**。首次是 2 月 4 日，最近一次为 2027-02-17。';
  for(const n of [1,2,3]){
    expect(accepts(n,text,habit)).toBe(true);
    expect(accepts(n,text,habit,[['E1']])).toBe(true);
    expect(accepts(n,text,habit,Array.from({length:n},()=>['E1']))).toBe(true);
  }
  expect(accepts(3,'描图共6天，首次是4号。',habit)).toBe(false);
  expect(accepts(3,text,{...habit,partial:true})).toBe(false);
  expect(accepts(3,text,habit,[['E1'],['E1'],['E9']])).toBe(false);
  expect(accepts(3,text,item({items:[a],omitted:1}))).toBe(false);
});

it('数值核验绑定日期和实际行，不能借用邻行、日期范围或另一字段的日期',()=>{
  const both=item({items:[a,b],omitted:0});
  const r:TaskData={payload:both.content,subjects:[a.name,b.name],sourceIds:['habits'],label:both.source,
    local:'',period:{from:'2027-02-01',to:'2027-02-28'},verify:async()=>{}};
  const check=(text:string)=>verifiedText(text,recordFacts('E1',r),[r],'从2月1日至28日',false,[both]);
  for(const text of ['描图首次2月3日','描图首次是2月17日','描图最近一次2月4日','拉伸最近一次9号','拉伸首次是2月1日',
    '描图6天，首日2027-02-14，末日2027-02-17','描图7天，最近一次2月17日','描图首次2月4日，拉伸首日2月4日'])
    expect(check(text),text).toBeUndefined();
  for(const text of ['2月1日至28日，描图6天','拉伸末次8号，描图首次4号','描图首日2027-02-04，末日2027-02-17'])
    expect(check(text),text).toBe(text);
  expect(validateObservedFields('描图最近一次2月17日，2月20日的日记另记有周末活动。',[both,item({items:[{date:'2027-02-20',excerpt:'周末活动'}]})])).toBe(true);
});

it('核对嵌套清单的完整列，重排可用，同名串行、漏项、片段不可覆盖',()=>{
  const rows=[{title:'山涧',code:'P235',material:'白瓷'},{title:'山涧',code:'P270',material:'白铜'},{title:'溪流',code:'S110',material:'竹片'}];
  const receipt=item(JSON.stringify({result:{total:3,entries:rows}}));
  const reply='1. 溪流 S110 竹片\n2. 山涧 P270 白铜\n3. 山涧 P235 白瓷';
  expect(accepts(3,reply,receipt)).toBe(true);
  for(const bad of [reply.replace('白瓷','竹片'),reply.replace('白瓷',''),reply.replace('P235','P270'),
    reply.replace('白铜','X').replace('白瓷','白铜').replace('X','白瓷'),reply.split('\n').slice(0,2).join('\n')])
    expect(accepts(3,bad,receipt),bad).toBe(false);
  expect(accepts(3,reply,{...receipt,partial:true})).toBe(false);
  expect(accepts(2,'已完成',receipt)).toBe(false);
});

it('关联本机行，不能把日期和另一项的标题拼起来',()=>{
  const local=item({items:[{title:'山地',date:'2027-03-19',kind:'已完成'},{title:'远航',date:'2027-03-23',kind:'待完成'}],omitted:0});
  expect(accepts(2,'远航 3月23日 待完成\n山地 3月19日 已完成',local)).toBe(true);
  expect(accepts(2,'远航 3月19日 待完成\n山地 3月23日 已完成',local)).toBe(false);
  expect(accepts(2,'远航 3月23日 已完成\n山地 3月19日 待完成',local)).toBe(false);
});

it('显式分组只使用指向的可核对字段，不能借别组字段填缺项',()=>{
  const state=newState();
  reviseGoals(state,['a','b','c','d']);
  const approved=['青果','李子','{"a":"芦柑","b":"青梅"}'].map((content,i)=>{
    observeState(state,{status:'received',source:String(i),ref:'E'+(i+1)});
    return item(content);
  });
  const text='李子和青果，另有芦柑与青梅。';
  expect(deliverGoals(state,approved,text,[['E1','E2'],['E1','E2'],['E1','E2'],['E3']])).toBe(false);
  expect(deliverGoals(state,approved,text,[['E1','E2'],['E1'],['E3'],['E3']])).toBe(true);
});

it('同一个可见字段不能被同列别名扩充，清单中编号相近也能正确核验',()=>{
  const table=item(JSON.stringify([{code:'M4',alias:'M4'},{code:'M42',alias:'M42'}]));
  expect(accepts(2,'1. M4\n2. M42',table)).toBe(false);
  const list=item(JSON.stringify([{code:'M4',tone:'银白'},{code:'M42',tone:'青绿'}]));
  expect(accepts(2,'1. M4 银白\n2. M42 青绿',list)).toBe(true);
  expect(accepts(2,'1. M4 青绿\n2. M42 银白',list)).toBe(false);
});

it('同一行有多个分句时分开核对，不把相邻对象的编号和日期互借',()=>{
  const data=item({items:[{title:'小屋',date:'2029-08-01'},{title:'草堂',date:'2029-08-12'}]});
  const list=item(JSON.stringify([{name:'黄果',id:'Z9'},{name:'紫叶',id:'Z22'}]));
  for(const separator of ['。','，','；','\n']){
    expect(accepts(2,'小屋 8月12日'+separator+'草堂 8月1日',data)).toBe(false);
    expect(accepts(2,'小屋 8月1日'+separator+'草堂 8月12日',data)).toBe(true);
    expect(accepts(2,'紫叶 Z22'+separator+'黄果 Z9',list)).toBe(true);
    expect(accepts(2,'紫叶 Z9'+separator+'黄果 Z22',list)).toBe(false);
  }
  expect(accepts(3,'描图一次，打卡 1 天，首次2月4日',item({items:[{...a,days:1,latest:a.first}]}))).toBe(false);
});

it('键和值同时可见时不允许只校验词集合',()=>{
  const receipt=item(JSON.stringify({'上页':['鹅黄'],'下页':['天蓝']}));
  expect(accepts(2,'上页：天蓝，下页：鹅黄',receipt)).toBe(false);
  expect(accepts(2,'下页：天蓝，上页：鹅黄',receipt)).toBe(true);
});

it('不接受额外顶层字段伪装成一份服务结果，跨来源也不能借部分回执的日期',()=>{
  const reply='象牙、蒲草';
  expect(accepts(2,reply,item('{"a":"象牙","b":"蒲草"},"other":"额外"'))).toBe(false);
  const records=[habit,{...item({items:[b]}),partial:true}];
  expect(validateObservedFields('最近一次打卡为2月8日',records)).toBe(false);
  expect(validateObservedFields('描图最近一次2月17日',[habit,item('其他数据')])).toBe(true);
});
