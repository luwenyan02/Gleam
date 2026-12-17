import 'fake-indexeddb/auto';
import {beforeEach,afterEach,expect,it,vi} from 'vitest';
import {db} from '../src/core/db';
import {readableResult} from '../src/core/taskPresentation';
import {contextTools,type PriorTurn} from '../src/core/repo/agentContext';
import {objectIndex} from '../src/core/repo/agentObjects';
import {newState} from '../src/core/repo/agentState';
import {setSetting} from '../src/core/repo/settingsRepo';
import {readTaskData,type TaskData} from '../src/core/repo/taskData';
import type {TaskAnswer,ReviewRequest} from '../src/core/repo/taskAgent';
import {createWish,updateWish} from '../src/core/repo/wishRepo';
import {prepareLife} from '../src/core/repo/lifePlanner';
import type {LifeChatMessage} from '../src/core/types';
import {lifeEvidence,taskEvidence} from '../src/features/life/lifeChatSession';
import {referredLife} from '../src/features/life/taskHistory';

const signal=new AbortController().signal;
const destination={baseUrl:'https://model.invalid/v1',model:'synthetic'};
const grant=vi.fn(async(_r:ReviewRequest)=>true);
const answer=(reply:string,patch:Partial<TaskAnswer>={}):TaskAnswer=>({steps:[],sources:[],records:[],reply,...patch});
const prior=(reply:string,patch:Partial<TaskAnswer>={}):PriorTurn=>({question:'同轮问题',answer:answer(reply,patch)});
function context(history:PriorTurn[],review=false){
  const result=answer('');
  const past=contextTools(history,undefined,'catalog',grant,'test',result,review);
  const recall=(args:object={})=>past.tools.find(t=>t.schema.function.name==='recall_previous')!.run({...args},signal,()=>false);
  return {past,result,recall};
}
const today='2025-05-30';
async function records(names=['春草图','春草图'],sameDay=false){
  const wishes=[];
  for(const [index,title] of names.entries()){
    vi.setSystemTime(new Date('2025-05-'+(sameDay?10:index+10)+'T12:00:00'));
    wishes.push(await createWish({title,category:index?'想读':'其他',who:'',note:'仅本机笔记'+index}));
  }
  const item=await readTaskData('query_life',{sources:['wish'],terms:['春草'],from:'all',to:today},
    {question:'回看',today,context:[]},destination,signal);
  return {item,wishes};
}
function indexed(item:TaskData,reply:string,showResults=false){
  const turn=prior(reply,{records:[item],sources:[{label:item.label,text:item.local}],showResults});
  const index=objectIndex(turn.answer,[{source:item.label,content:item.payload}],'catalog');
  index.display(reply);
  return {turn,index};
}

beforeEach(async()=>{
  grant.mockReset();
  vi.useFakeTimers({toFake:['Date']});
  await db.delete();await db.open();
  await setSetting('ai.baseUrl',destination.baseUrl);await setSetting('ai.model',destination.model);
});
afterEach(()=>vi.useRealTimers());

function lifeHistory(value:TaskAnswer,question='第一条'){
  const history:LifeChatMessage[]=[{role:'user',content:'回看'},{role:'assistant',content:value.reply},{role:'user',content:question}];
  taskEvidence.set(history[1],value);
  return history;
}
it('从任务转到生活检索时绑定展示顺序，普通生活清单仍按原分组，均仅本机读取',async()=>{
  const {item,wishes}=await records();
  const {turn}=indexed(item,'春草图分别在 5月10日、5月11日');
  const history=lifeHistory(turn.answer);
  const selected=async()=>{
    const pick=await referredLife(history,today,signal);
    if(!pick||!('request' in pick))throw Error('未选中');
    const read=await prepareLife(pick.request,destination,signal,{previous:pick.previous});
    expect(read.localRead).toBe(true);
    return read.result?.rows.map(row=>row.id);
  };
  expect(await selected()).toEqual([wishes[0].id]);
  taskEvidence.delete(history[1]);
  lifeEvidence.set(history[1],item.life!);
  expect(await selected()).toEqual([wishes[1].id]);
});
it('单行本机回执可在生活检索中唯一定位，不要求综合答复重复列出，不产生外发引用',async()=>{
  const {item,wishes}=await records(['春草图']);
  const {turn}=indexed(item,'已比较多个来源。');
  turn.answer.sources.push({label:'其他来源',text:'周三'});
  const history=lifeHistory(turn.answer,'第一条心愿');
  expect(turn.answer.objectLists).toEqual([]);
  const selected=await referredLife(history,today,signal);
  expect(selected?.request.ordinal).toBe(1);
  const review=await prepareLife(selected!.request,destination,signal,{previous:selected!.previous});
  expect(review.localRead).toBe(true);
  expect(review.result?.rows.map(r=>r.id)).toEqual([wishes[0].id]);
  expect(turn.answer.objectLists).toEqual([]);
  await expect(referredLife(lifeHistory(turn.answer,'第二条心愿'),today,signal)).rejects.toThrow(/清单/);
  turn.answer.sources[0].text='被替换的来源';
  await expect(referredLife(history,today,signal)).rejects.toThrow(/清单/);
});
it('任务没有可验证的展示清单、已取消、展示版本变化，均不允许用原始行号替代',async()=>{
  const {item}=await records();
  const {turn}=indexed(item,'有两项');
  await expect(referredLife(lifeHistory(turn.answer),today,signal)).rejects.toThrow(/清单/);
  const bound=indexed(item,'春草图分别在 5月10日、5月11日').turn.answer;
  const history=lifeHistory(bound);
  bound.cancelled=true;
  await expect(referredLife(history,today,signal)).rejects.toThrow(/清单/);
  bound.cancelled=false;
  history[1].content='已更改';
  await expect(referredLife(history,today,signal)).rejects.toThrow(/清单/);
});
it('生活检索不接收打卡参数，不按同序号回退到另一份生活原件',async()=>{
  const {item}=await records();
  const history=lifeHistory(answer('先列登山，再列跑步',{records:[{
    label:'打卡',subjects:['跑步','登山'],payload:{},verify:async()=>{},local:'',
  }]}));
  const older:LifeChatMessage={role:'assistant',content:'心愿'};
  lifeEvidence.set(older,item.life!);
  history.unshift({role:'user',content:'之前的'},older);
  await expect(referredLife(history,today,signal)).rejects.toThrow(/打卡/);
});

it('同名记录按答复中实际出现的日期定位，重新展示只改变位置与版本',async()=>{
  const {item,wishes}=await records();
  expect(item.life?.result?.rows.map(x=>x.date)).toEqual(['2025-05-11','2025-05-10']);
  const {turn,index}=indexed(item,'春草图的两次记录是 5 月 10 日、5 月 11 日。',true);
  const first=turn.answer.objectLists![0];
  expect(first.items.map(r=>r.objectRef)).toEqual(['L1_2','L1_1']);
  const {past,recall}=context([turn]);
  expect(JSON.stringify(past.tools)).not.toContain('春草图');
  await recall({item:1});
  const sent=grant.mock.calls[0][0].content;
  expect(sent).not.toContain(wishes[0].id);
  expect(sent).not.toContain('仅本机笔记');
  expect(JSON.parse(sent).selectedItem).toMatchObject({position:1,revision:first.revision});
  expect(JSON.parse(sent).focus).toContain('10');
  expect(past.selectedObject?.row.objectRef).toBe('L1_2');
  expect(past.quoted).toEqual([]);
  expect(past.selectedSubject).toBeUndefined();
  turn.answer.reply='1. 春草图 2025-05-11\n2. 春草图 2025-05-10';
  index.refresh(turn.answer.reply);
  const reordered=turn.answer.objectLists![0];
  expect(reordered.listRef).toBe(first.listRef);
  expect(reordered.revision).toBe(first.revision+1);
  expect(reordered.items[1].objectRef).toBe(first.items[0].objectRef);
  expect(()=>past.checkHistory()).toThrow();
});
it('同名同日且无其他可见区分项时不推断身份',async()=>{
  const {item}=await records(['春草图','春草图'],true);
  const {turn}=indexed(item,'1. 春草图 5 月 10 日\n2. 春草图 5 月 10 日');
  expect(turn.answer.objectLists).toEqual([]);
  expect(await context([turn]).recall({item:1})).toHaveProperty('stop');
  expect(grant).not.toHaveBeenCalled();
});
it('仅本机、未完整展示、编号碰巧等于日期时不能给同名项建立可复用引用',async()=>{
  const {item}=await records();
  const reply='春草图的两次记录是 5 月 10 日、5 月 11 日。';
  const owner=answer(reply,{records:[item]});
  for(const granted of [[],[{source:item.label,content:item.payload,partial:true}],
    [{source:item.label,content:structuredClone(item.payload)}]]){
    objectIndex(owner,granted,'catalog').display(reply);
    expect(owner.objectLists).toEqual([]);
  }
  expect(indexed(item,'1. 春草图\n2. 春草图').turn.answer.objectLists).toEqual([]);
  expect(indexed(item,'1. 墙面 10 号\n2. 墙面 11 号').turn.answer.objectLists).toEqual([]);
});
it('有区分项但未在答复展示或与日期错配时均不绑定，标题与日期一致时才定位',async()=>{
  const {item}=await records(['春草海报','春草画册']);
  expect(indexed(item,'有两条符合。').turn.answer.objectLists).toEqual([]);
  expect(indexed(item,'1. 春草海报 5 月 11 日\n2. 春草画册 5 月 10 日').turn.answer.objectLists).toEqual([]);
  const {turn}=indexed(item,'1. 春草海报 5 月 10 日\n2. 春草画册 5 月 11 日');
  expect(turn.answer.objectLists![0].items[0]).toMatchObject({objectRef:'L1_2',label:expect.stringContaining('春草海报')});
});
it('折叠的多份回执与页面未展示的截断尾部不生成清单。正文明确列齐时仍能回指',()=>{
  function render(content:string,multi=false,reply='已取得资料'){
    const base={source:'目录',content};
    const responses=multi?[base,{source:'另一站',content:'公开'}]:[base];
    const sources=responses.map(r=>({label:r.source,text:readableResult(r.content)}));
    const output=answer(reply,{sources,showResults:true});
    const index=objectIndex(output,responses,'catalog');
    index.add('E1','tool',{},content);
    index.display(reply);
    return output.objectLists;
  }
  const row=JSON.stringify({items:['千山','万水']});
  const long=JSON.stringify({description:'大'.repeat(275),items:['千山','万水']});
  expect(render(row)?.[0].items.map(i=>i.label)).toEqual(['千山','万水']);
  expect(render(row,true)).toEqual([]);
  expect(render(long)).toEqual([]);
  expect(render(long,false,'1. 万水\n2. 千山')?.[0].items.map(i=>i.label)).toEqual(['万水','千山']);
});
it('选择后原件变动时不登记引用',async()=>{
  const {item,wishes}=await records();
  const {turn}=indexed(item,'春草图分别是 5月11日、5月10日');
  const {recall,result}=context([turn]);
  grant.mockImplementationOnce(async()=>{await updateWish(wishes[1],{title:'新题名'});return true;});
  await expect(recall({item:1})).rejects.toThrow('依据已变化');
  expect(result.references).toBeUndefined();
});
it('手选记忆模式只在单独核准后取紧邻普通问答，不携带更早内容或恢复权限',async()=>{
  const history=[prior('更早的普通内容'),prior('重排后的项目名称')];
  const denied=context(history,true);
  expect(denied.past.messages).toEqual([]);
  expect(JSON.stringify(denied.past.tools)).not.toContain('重排后的项目名称');
  grant.mockResolvedValueOnce(false);
  expect(await denied.recall()).toHaveProperty('stop');
  expect(denied.result.references).toBeUndefined();
  expect(denied.past.quoted).toEqual([]);
  const {past,recall}=context(history,true);
  const content=JSON.stringify(await recall());
  expect(content).toContain('重排后的项目名称');
  expect(content).not.toContain('更早的普通内容');
  expect(past.canRecall).toBe(false);
  expect(past.localScope).toEqual([]);
  expect(past.quoted).toEqual([history[1].answer]);
  expect(()=>past.checkHistory()).not.toThrow();
  history[1].expired=true;
  expect(()=>past.checkHistory()).toThrow();
  expect(context(history,true).past.canRecall).toBe(false);
});
it('仅展示目录和等待补充由本轮收尾决定，与是否有可回看的序号无关',()=>{
  const seen=prior('私有条目',{catalog:true});
  const {past}=context([seen]);
  expect(past.pending).toBe(false);expect(JSON.stringify(past.messages)).not.toContain('私有条目');
  const need=prior('补充条件',{catalog:true,clarify:true,selection:{ids:['skill_1'],snapshot:'catalog'}});
  expect(context([need]).past.pending).toBe(true);
});
it('时间线保留最近资料来源、失败事件与待补状态。默认不静默越过失败轮，允许另选前轮',async()=>{
  const history=[prior('更早资料',{records:[{label:'记录',verify:async()=>{},local:'隐私',payload:{}}]}),
    {...prior(''),private:true,unanswered:true}];
  const {past,recall}=context(history);
  expect(past.timeline).toMatch(/1.*最近有依据.*2.*未回答/);
  expect(past.pending).toBe(true);
  expect(JSON.stringify(past.tools)).not.toMatch(/更早资料|隐私/);
  await recall();
  expect(past.quoted).toEqual([]);
  expect(grant.mock.calls[0][0].content).not.toContain('更早资料');
  await recall({turn:1});
  expect(past.quoted).toEqual([history[0].answer]);
  expect(grant.mock.calls[1][0].content).toContain('更早资料');
  expect(grant.mock.calls[1][0].content).not.toContain('隐私');
  expect(()=>past.checkHistory()).not.toThrow();
  history[0].answer.reply='被替换';
  expect(()=>past.checkHistory()).toThrow();
});
it('只登记本次授权的完整引用，单组投影和恢复后的旧文字不能登记为回执',async()=>{
  const turn=prior('完整内容',{records:[{label:'选择一组',payload:{ok:true},verify:async()=>{},local:''}]});
  const selected=context([turn]);
  await selected.recall({source:1});
  expect(selected.past.quoted).toEqual([]);
  const restored=context([{...turn,historical:true}]);
  await restored.recall();
  expect(restored.past.quoted).toEqual([]);
  const patch={bindings:[{serviceId:'s',toolName:'t'}]};
  const first=prior('北',patch),second=prior('南',patch);
  const pair=context([first,second]);
  await pair.recall({depth:2});
  expect(pair.past.quoted).toEqual([first.answer,second.answer]);
  first.answer.reply='南';
  expect(()=>pair.past.checkHistory()).toThrow();
});
it('显式挑选旧版本时保留前后对照，但不能把旧答复当成仍有效的完整凭据',async()=>{
  const old=prior('旧答复',{steps:['核对'],state:newState()});
  const fresh=prior('新答复',{steps:['补查'],state:{...newState(),replaces:[old.answer.state!.id]}});
  const pair=context([old,fresh]);
  const response=await pair.recall({turn:1});
  expect(JSON.stringify(response)).toContain('新答复');
  expect(pair.past.quoted).toEqual([]);
  fresh.expired=true;
  expect(()=>pair.past.checkHistory()).toThrow();
});
it('先前历史已过期或确认途中替换时，无新引用、无自动复读',async()=>{
  const turn=prior('等待补充',{state:{...newState(),phase:'waiting'},clarify:true});
  const next=context([turn],true);
  grant.mockImplementationOnce(async()=>{turn.answer=answer('替换后的回复');return true;});
  await expect(next.recall()).rejects.toMatchObject({kind:'stale'});
  expect(next.result.references).toBeUndefined();
  expect(context([{...turn,expired:true}],true).past.tools).toEqual([]);
});
