/**
 * 2.0 的 25 组普通文字入口回归。覆盖规划里 v1.17 的全部 25 条原问法，
 * 同一意图另换主题、句式或权限。只检查实际入口函数，不代表真实模型答对了任务。
 */
import {describe,expect,it} from 'vitest';
import {chatLookup} from '../src/core/chatLookup';
import {actionRequest,saveAsSkill,taskIntent} from '../src/core/taskIntent';
import {inspection,ledgerRequest as planRequest,localOnlyLedger,noSend,plainLedgerReport} from '../src/core/ledgerPlan';
import {lifePointer,lifeRequest} from '../src/core/lifeSearchPlan';
import {localLifeRead} from '../src/core/repo/lifeBrowse';
import {isLifeLedgerQuestion} from '../src/core/repo/lifeLedgerContextRepo';
import {recheckIntent} from '../src/core/repo/ledgerRecheck';
import type {LifeChatMessage} from '../src/core/types';

const today='2026-12-14';
const user=(content:string):LifeChatMessage=>({role:'user',content});
const reply:LifeChatMessage={role:'assistant',content:'未带入的旧回答'};
const topics=['打球','游泳','陶艺','蓝鲸拓印','荧石拓印夜航','听声辨木'];

function noDraft(text:string) {
  // 普通文字在 send 中先检查这两个入口，不能让读请求被写入草稿截走。
  expect(saveAsSkill.test(text),text).toBe(false);
  expect(actionRequest.test(text),text).toBe(false);
}
function generalTask(text:string,extensions=false) {
  noDraft(text);
  const life=lifeRequest([user(text)],today);
  expect(life&&localLifeRead(life),text).not.toBe(true);
  expect(taskIntent(text,extensions),text).toBe(true);
}
function activity(text:string) {
  noDraft(text);
  expect(lifeRequest([user(text)],today),text).toBeUndefined();
  // 未配扩展时也应能取活动记录。仅进入财务报表会丢掉打卡和生活记录。
  const request=planRequest([user(text)],today);
  expect(taskIntent(text,false)||request?.source==='records',text).toBe(true);
}
function localList(text:string) {
  noDraft(text);
  const request=lifeRequest([user(text)],today);
  expect(request&&localLifeRead(request),text).toBe(true);
  return request;
}

describe('普通聊天入口 · 不预装活动技能',()=>{
  it('01 同一问题开放更换主题',()=>{
    for(const topic of topics) activity('帮我分析近半年的'+topic+'数据');
  });
  it('02 省略动词仍能查看有时段的个人活动数据',()=>{
    for(const topic of topics) activity('近半年的'+topic+'数据');
  });
  it('03 明确月份的原话可直接查询',()=>{
    for(const topic of topics) activity('帮我分析一下我最近6个月的'+topic+'数据');
  });
  it('04 活动与费用同问，需要两类依据',()=>{
    for(const topic of topics) generalTask('帮我分析一下我最近6个月的'+topic+'数据，花了多少钱？');
  });
  it('05 不说活动名称也能分析坚持情况',()=>{
    generalTask('上个月哪些事坚持下来了');
  });
  it('06 不依赖末尾问号识别跨领域任务',()=>{
    for(const end of ['','？']) generalTask('上个月哪些事坚持下来了，花了多少钱'+end);
  });
  it('07 时间投入与支出对比',()=>{
    generalTask('帮我想想近半年我花的时间和钱最值的是哪件事？');
  });
  it('08 条件、旧收藏与地点组合',()=>{
    for(const end of ['','？']) generalTask('那家看火车的面馆，周六如果下雨，附近有我收藏的书店吗'+end);
  });
  it('09 先查再比较的顺序请求',()=>{
    generalTask('先查上个月的习惯打卡，然后比较相关支出');
  });
});

describe('普通聊天入口 · 已有的本机记录和连续追问',()=>{
  it('10 概览按来源列举，不要求活动名',()=>{
    expect(localList('帮我看看我都记了哪些拾光内容')).toMatchObject({browse:'overview'});
  });
  it('11 列举心愿不扩展到所有账单',()=>{
    expect(localList('拾光里面有哪些心愿？')).toMatchObject({sources:['wish'],browse:'list'});
  });
  it('12 心愿与账单按关联联查',()=>{
    expect(localList('心愿清单，以及关联的账单')).toMatchObject({sources:['wish','ledger'],linked:true});
  });
  it('13 追问原件和隔轮指代保留来源与序号',()=>{
    const first={...user('心愿清单，以及关联的账单'),plannedLife:true};
    const result=lifeRequest([first,{...reply,plannedLife:true},user('那条心愿是啥？')],today);
    expect(result).toMatchObject({referPrevious:true,sources:['wish']});
    expect(lifePointer('回到之前的第一项，花了多少钱？')).toMatchObject({ordinal:1,linked:true});
  });
  it('14 缴费记录能走查询规划',()=>{
    const text='帮我查一下我12月份有没有交暖气费的记录';
    noDraft(text);
    expect(planRequest([user(text)],today)?.question).toBe(text);
  });
  it('15 财务总览保留原有周期报表入口',()=>{
    for(const text of ['帮我分析一下最近4个月的财务情况','那你帮我分析下我这一年的消费情况吧。']){
      noDraft(text);
      expect(taskIntent(text,false),text).toBe(false);
      expect(lifeRequest([user(text)],today),text).toBeUndefined();
      expect(isLifeLedgerQuestion(text)&&plainLedgerReport(text),text).toBe(true);
    }
  });
  it('16 明确更正数据来源时能找回主题，旧回答不作为依据',()=>{
    for(const [original,clarify] of [['在帮我看看有没有理发的记录','在拾光的记账数据中找找看'],
      ['帮我分析一下我最近6个月的打球数据','在拾光APP中的记录啊']]){
      const result=planRequest([user(original),reply,user(clarify)],today);
      expect(result?.context,clarify).toEqual([original]);
    }
  });
  it('17 对可疑明细的追问走复核，排除只影响试算',()=>{
    const prior={...user('理发记录呢。'),plannedLedger:true,ledgerAnalysis:true};
    const text='分析下这些数据里面，有不是理发的数据吧？';
    expect(inspection(text)).toBe('audit');
    expect(planRequest([prior,{...reply,plannedLedger:true,ledgerAnalysis:true},user(text)],today)?.context).toEqual([prior.content]);
    expect(recheckIntent('这些里面有没有算错的？')).toEqual({op:'inspect'});
    expect(recheckIntent('排除第三笔后重算')).toEqual({op:'exclude',index:2});
  });
  it('18 实时天气先问城市，未暗中取得设备位置',()=>{
    const text='先帮我查查今天的天气情况';
    noDraft(text);
    expect(taskIntent(text,false)).toBe(false);
    expect(chatLookup([user(text)])).toEqual({kind:'city'});
  });
});

describe('普通聊天入口 · 扩展、授权与非任务',()=>{
  it('19 已配置的未知服务可以参与查询',()=>{
    generalTask('帮我查一下星盘纸模的馆藏余量',true);
  });
  it('20 创建技能与代办的优先入口分开',()=>{
    for(const text of ['把这个方法存为技能','以后都按这个方法做']){
      expect(saveAsSkill.test(text),text).toBe(true);
      expect(actionRequest.test(text),text).toBe(false);
    }
  });
  it('21 明确的本机写入先进入核对面板',()=>{
    for(const text of ['昨天去了日落面馆，记为完成，关联午饭。','昨天已经去了，帮我把午饭那笔挂上',
      '把这本书加入心愿清单','把上面的路线保存为安排']){
      expect(saveAsSkill.test(text),text).toBe(false);
      expect(actionRequest.test(text),text).toBe(true);
    }
  });
  it('22 查询、否定和叙述不能触发代办',()=>{
    for(const text of ['有哪些未完成心愿？','哪些账单关联到了心愿？','不要把这个加入心愿清单',
      '翻译一下“保存为安排”','我昨天已经把这本书加入心愿清单了。']) noDraft(text);
  });
  it('23 明确拒绝发送时，扩展与远端规划都不能接手',()=>{
    for(const text of ['只在本机分析我最近6个月的打球数据','统计我上个月的账单，不要外发']){
      noDraft(text);
      expect(noSend.test(text),text).toBe(true);
      expect(taskIntent(text,true),text).toBe(false);
      expect(planRequest([user(text)],today),text).toBeUndefined();
      expect(localOnlyLedger(text),text).toBe(true);
    }
    expect(localList('只在本机查看我的心愿清单')).toMatchObject({sources:['wish']});
  });
  it('24 拒绝读记录、翻译和举例不触发扩展',()=>{
    for(const text of ['不要读我的记录，帮我分析一下训练数据','别查日记，帮我想个标题',
      '请翻译“帮我分析近半年的荧石拓印夜航数据”','举例说明如何查去年的支出']){
      noDraft(text);
      expect(taskIntent(text,true),text).toBe(false);
      expect(planRequest([user(text)],today),text).toBeUndefined();
      expect(lifeRequest([user(text)],today),text).toBeUndefined();
    }
  });
  it('25 打招呼和普通生活分享保留闲聊入口',()=>{
    for(const text of ['你好，拾光！','我这几天睡得还可以','今天打球很开心','我昨天看了过去半年的打球数据']){
      noDraft(text);
      expect(taskIntent(text,true),text).toBe(false);
      expect(planRequest([user(text)],today),text).toBeUndefined();
      expect(lifeRequest([user(text)],today),text).toBeUndefined();
      expect(chatLookup([user(text)]),text).toBeUndefined();
    }
  });
});
