import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { setNativeTools } from '../src/core/aiChatOptions';
import { setSetting } from '../src/core/repo/settingsRepo';
import { setActiveAiKey } from '../src/core/repo/aiProviderRepo';
import { runLiteTask, resetLiteSession, authorizeLiteSend, getLiteSendSources, revokeLiteSend } from '../src/core/agentLite/runLiteTask';
import type { ReviewRequest } from '../src/core/repo/taskAgent';
import type { LiteSource } from '../src/core/agentLite/loop';

const destination = {baseUrl:'https://session.example.invalid/v1', model:'example'};
const key='session-test', today='2026-08-28', range={from:'2026-08-01',to:today};
const habits={name:'query_habits',args:{...range,terms:[]}};
const plans={name:'query_plans',args:{filter:'all'}};
const bills=(options:object={})=>({name:'query_ledger',args:{queries:[{...range,types:['expense'],where:[],...options}]}});
const grant=(...sources:LiteSource[])=>authorizeLiteSend(key,destination,sources,range);
const active=()=>getLiteSendSources(key,destination);
let cursor=0;

beforeEach(async()=>{
  resetLiteSession(key);
  cursor=0;
  await db.delete();
  await db.open();
  await setSetting('life.aiEnabled',true);
  await setSetting('life.autoRecall',true);
  await setSetting('ai.baseUrl',destination.baseUrl);
  await setSetting('ai.model',destination.model);
  await setActiveAiKey('synthetic-session-only');
  setNativeTools(destination,true);
  await db.habits.add({id:1,name:'看展',sortOrder:1,createdAt:1,updatedAt:1});
  await db.habitChecks.add({id:1,habitId:1,day:'2026-08-06',checkAt:1,createdAt:1,updatedAt:1});
  await db.settings.put({key:'life.assistantPlans',updatedAt:1,value:[{id:'00000000-0000-4000-8000-000000000111',sessionKey:'life:plans',title:'洗车',date:'2026-09-18',note:'带好抹布',updatedAt:1}]});
  await db.accounts.add({id:1,name:'常用卡',group:'debit',balance:9000,hidden:false,countInNetWorth:true,sortOrder:1,createdAt:1,updatedAt:1});
  await db.merchants.add({id:1,name:'南山',useCount:2,createdAt:1,updatedAt:1});
  await db.entries.bulkAdd([1,2,3].map(id=>({id,type:'expense' as const,amount:1321*id,accountId:1,merchantId:1,note:'茶水',
    occurredAt:+new Date(2026,7,id,12),deletedAt:0,reimburseStatus:'none' as const,createdAt:1,updatedAt:1})));
});
async function ask(tools:Array<{name:string;args:object}>,allowedSources?:LiteSource[],response='已完成',stop=false){
  const confirms:ReviewRequest[]=[];
  const requests:string[]=[];
  const answer=await runLiteTask({sessionKey:key,destination,turnCursor:cursor++,today,question:'查询',allowedSources,
    signal:new AbortController().signal,check:async()=>{},confirm:async info=>{
      confirms.push(info);return stop&&info.kind==='result'?'no':'yes';
    },requestFn:async(_,req)=>{
      await req.check?.();await req.beforeSubmit?.();req.onSubmitting?.();
      requests.push(JSON.stringify(req.messages));
      if(requests.length===1&&tools.length)return {tool_calls:tools.map(({name,args},i)=>({id:'c'+i,type:'function',function:{name,arguments:JSON.stringify(args)}}))};
      return {content:response};
    }});
  expect(answer.partial).not.toBe(true);
  return {kinds:confirms.map(c=>c.kind),requests,answer,last:requests.at(-1)!};
}
it('勾选后仅复用本人选定、同会话、同目的地的范围，逐项撤回立即生效',async()=>{
  await grant('habits','plans','diary');
  expect(active()).toEqual(['habits','plans']);
  const first=await ask([plans,habits]);
  expect(first.kinds).toEqual([]);
  expect(first.last).toContain('带好抹布');
  expect(first.last).toContain('看展');
  expect((await ask([habits])).kinds).toEqual([]);
  revokeLiteSend(key, 'habits',cursor);
  expect(active()).toEqual(['plans']);
  expect((await ask([habits])).kinds).toEqual(['read','result']);
  expect((await ask([plans])).kinds).toEqual([]);
  await setActiveAiKey('replacement-test-key');
  expect((await ask([plans])).kinds).toEqual(['read','result']);
  expect(active()).toEqual([]);
});
it('没有勾选时照常确认，越界查询只授权本次发送',async()=>{
  expect((await ask([plans])).kinds).toEqual(['read','result']);
  await grant('habits');
  const outside={name:'query_habits',args:{...range,from:'2026-07-01',terms:[]}};
  expect((await ask([outside])).kinds).toEqual(['read','result']);
  expect((await ask([outside])).kinds).toContain('result');
  expect((await ask([habits])).kinds).toEqual([]);
});
it('仅自动发合计和脱敏文字，单笔、极值、分组单笔、逐笔请求均需单独同意',async()=>{
  await grant('ledger');
  const sum=await ask([bills()]);
  expect(sum.kinds).toEqual([]);
  expect(sum.last).toContain('7926');
  expect(sum.last).not.toContain('1321');
  const clues=await ask([bills({analysis:'audit'})]);
  expect(clues.kinds).toEqual([]);
  expect(clues.last).toContain('常用卡');
  expect(clues.last).toContain('南山');
  expect(clues.last).toContain('茶水');
  expect(JSON.parse(clues.last).at(-1).content).not.toContain('amountFen');
  for(const t of [bills({analysis:'detail'}), bills({to:'2026-08-01'}), bills({groupBy:'day'}),
      {name:'query_ledger',args:{...bills().args,statistics:['extremes']}}]){
    const q=await ask([t],undefined,'',true);
    expect(q.kinds).toEqual(['result']);
    expect(q.requests).toHaveLength(1);
  }
});
it('日记及含日记的结果不自动发，选择本机即停止整步',async()=>{
  await grant('diary','wish','habits');
  const a=await ask([habits,{name:'query_life',args:{sources:['diary'],from:'all',to:today,terms:[],mode:'browse'}}],undefined,'',true);
  expect(a.kinds).toEqual(['read','result']);
  expect(a.requests).toHaveLength(1);
});
it('间接复述也不能越过新资料范围',async()=>{
  await ask([habits],undefined,'看展一天');
  await ask([],undefined,'看展一天');
  expect((await ask([],['ledger'])).last).not.toContain('看展一天');
});

it('同一轮或跨轮缩减一笔的汇总不能直接反推出逐笔金额',async()=>{
  await grant('ledger');
  const narrow=bills({to:'2026-08-02'});
  expect((await ask([bills(),narrow],undefined,'',true)).requests).toHaveLength(1);
  expect((await ask([bills()])).kinds).toEqual([]);
  expect((await ask([narrow],undefined,'',true)).kinds).toEqual(['result']);
});

it('自动线索可以仅发商家、账户名及备注，单笔数字和敏感内容不能随线索发出',async()=>{
  await grant('ledger');
  const audit=bills({analysis:'audit',to:'2026-08-01'});
  const first=await ask([audit]);
  expect(first.kinds).toEqual([]);
  const body=JSON.parse(first.last).at(-1).content;
  expect(body).toContain('常用卡');
  expect(body).not.toMatch(/1321|Fen/);
  await db.entries.update(1,{note:'现金付了十三元二角',updatedAt:42});
  await grant('ledger');
  expect((await ask([audit],undefined,'',true)).kinds).toEqual(['result']);
});

it('记忆和心愿可自动发给当前模型，关闭记忆后不再使用',async()=>{
  const {savePersonalMemory}=await import('../src/core/repo/personalMemoryRepo');
  await savePersonalMemory('我喜欢深蓝色的陶器。');
  await db.settings.put({key:'life.wishes',updatedAt:+new Date(2026,7,1),value:[{id:crypto.randomUUID(),title:'屋顶看星星',category:'想去',who:'',note:'带好地图',
    createdAt:+new Date(2026,7,1),updatedAt:+new Date(2026,7,1),planned:true,archived:false,bills:[],visits:[]}]});
  const end=Math.max(2026,new Date().getFullYear())+'-12-31';
  const query={name:'query_life',args:{sources:['memory','wish'],from:'all',to:end,terms:[],mode:'browse'}};
  const read=async()=>{
    const prompts:string[]=[];
    const requests:string[]=[];
    await runLiteTask({sessionKey:key,destination,turnCursor:cursor++,today:end,question:'查询',signal:new AbortController().signal,
      check:async()=>{},confirm:async i=>{prompts.push(i.title);return 'yes';},requestFn:async(_,r)=>{
        await r.check?.();await r.beforeSubmit?.();r.onSubmitting?.();requests.push(JSON.stringify(r.messages));
        return requests.length===1?{tool_calls:[{id:'q',type:'function',function:{name:query.name,arguments:JSON.stringify(query.args)}}]}:{content:'已核对'};
      }});
    return {prompts,requests:requests.join('')};
  };
  await grant('memory','wish');
  const first=await read();
  expect(first.prompts).toEqual([]);
  expect(first.requests).toContain('屋顶看星星');
  expect(first.requests).toContain('深蓝色');
  await setSetting('life.autoRecall',false);
  const later=await read();
  expect(later.requests).not.toContain('深蓝色');
  expect(active()).not.toContain('memory');
});

it('当前授权不包含联网，拒绝后不搜索',async()=>{
  const target={baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen4-max'};
  await setSetting('ai.baseUrl',target.baseUrl);
  await setSetting('ai.model',target.model);
  await setActiveAiKey('test-session');
  setNativeTools(target,true);
  await authorizeLiteSend(key,target,['plans'],range);
  const prompts:string[]=[];
  let calls=0,searches=0;
  await runLiteTask({sessionKey:key,destination:target,turnCursor:0,today,question:'有什么建议',signal:new AbortController().signal,
    check:async()=>{},confirm:async info=>{prompts.push(info.kind!);return 'no';},searchFn:async()=>{searches++;return '不可达';},
    requestFn:async()=>++calls===1?{tool_calls:[{id:'w',type:'function',function:{name:'web_search',arguments:'{"query":"公共天气"}'}}]}:{content:'结束'}});
  expect(prompts).toEqual(['search']);
  expect(searches).toBe(0);
});

it('曾确认的合计可在本机核账，不作为后续模型的上下文，范围收窄不再核验',async()=>{
  const q=bills({to:'2026-08-01'});
  const result=await ask([q],['ledger'],'合计 13.21 元');
  expect(result.kinds).toEqual(['read','result']);
  const same=await ask([],['ledger'],'合计 13.21 元，此外有 19.35 元');
  expect(same.last).not.toContain('13.21');
  const warning=same.answer.reply.split('请以账本为准').at(-1)!;
  expect(warning).toContain('19.35');
  expect(warning).not.toContain('13.21');
  const narrowed=await ask([],['plans'],'合计 13.21 元');
  expect(narrowed.last).not.toContain('13.21');
  expect(narrowed.answer.reply).toContain('请以账本为准');
  await db.entries.delete(1);
  const stale=await ask([],['ledger'],'合计 13.21 元');
  expect(stale.answer.reply).toContain('请以账本为准');
});

it('多组合计拼接、金额筛选和已手动同意的汇总也受逐笔限制',async()=>{
  const first=await db.entries.get(1);
  for (const id of [4,5]) await db.entries.add({...first!,id,occurredAt:+new Date(2026,7,id),amount:1500*id});
  await grant('ledger');
  const firstTwo=bills({to:'2026-08-02'});
  const middle=bills({from:'2026-08-03',to:'2026-08-04'});
  expect((await ask([firstTwo,middle])).kinds).toEqual([]);
  expect((await ask([bills()],undefined,'',true)).kinds).toEqual(['result']);
  expect((await ask([bills({analysis:'audit',minFen:1321,maxFen:1321})],undefined,'',true)).kinds).toEqual(['result']);
  await grant('ledger');
  expect((await ask([bills({analysis:'detail',to:'2026-08-02'})])).kinds).toEqual(['result']);
  expect((await ask([bills({to:'2026-08-03'})],undefined,'',true)).kinds).toEqual(['result']);
});
