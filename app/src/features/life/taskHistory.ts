import type {LifeReview} from '../../core/repo/lifePlanner';
import type {TaskData} from '../../core/repo/taskData';
import type {LifeChatMessage} from '../../core/types';
import {lifePointer,type LifeRequest} from '../../core/lifeSearchPlan';
import {localEvidence,lifeEvidence,queryEvidence,reportEvidence} from './lifeChatSession';
import type {TaskAnswer} from '../../core/repo/taskAgent';
import {recordGroups} from '../../core/repo/lifeBrowse';
import {recheckIntent} from '../../core/repo/ledgerRecheck';
import {chooseTaskGroup} from './taskPanel';
import {readableResult} from '../../core/taskPresentation';
import {esc} from '../../core/esc';

// 目录问答会切换话题。之后的“那帮我…”不应把更早的私人问题交给模型。
export const catalogQuestions=new WeakSet<LifeChatMessage>();
export const taskEvidence=new WeakMap<LifeChatMessage,TaskAnswer>();

type PointerTarget = {previous:LifeReview;request:LifeRequest}|{previousGoal:string;verify:()=>Promise<void>};
interface Candidate {
  owner:LifeChatMessage;
  label:string;
  life?:LifeReview;
  activity?:TaskData;
  question:string;
}
// 使用当时的展示顺序。指向其他清单时让用户辨认，切换会话后不能从模型的文字复原授权。
export async function referredLife(history:LifeChatMessage[],today:string,signal:AbortSignal):Promise<PointerTarget|undefined>{
  const question=history.at(-1)!.content;
  const pointer=lifePointer(question);
  if(!pointer)return;
  const latest=history.at(-2)!;
  if(!pointer.ordinal && lifeEvidence.get(latest)?.result?.focus)return;
  const list:Candidate[]=[];
  for(let i=history.length-2;i>=0;i--){
    const owner=history[i];
    if(owner.role!=='assistant')continue;
    const task=taskEvidence.get(owner);
    const records=task?task.records:[{life:lifeEvidence.get(owner)}];
    for(const row of records){
      const r=row.life;
      const previous=history[i-1]?.content??'';
      if('subjects' in row && row.subjects?.length && pointer.ordinal && !pointer.sources.length){
        const label='习惯 · '+row.subjects.slice(0,3).join('、')+' · '+row.subjects.length+' 项';
        list.push({owner,activity:row,label,question:previous});
      }
      if(!r?.result||r.result.keepsake||r.request.browse==='overview'||r.result.focus)continue;
      const matches=r.result.rows.filter(t=>t.source!=='ledger' && (!pointer.linked||t.source!=='memory')
        && (!pointer.sources.length||pointer.sources.includes(t.source)));
      if(matches.length)list.push({owner,life:r,question:previous,
        label:r.request.question.slice(0,48)+' · '+recordGroups(matches).length+' 项 · '+matches[0].title.slice(0,32)});
    }
  }
  if(!list.length)return;
  const adjacent=list[0].owner===latest && list[1]?.owner!==latest;
  const index=list.length===1 || adjacent && !/之前|先前|最早/.test(question)?0:await chooseTaskGroup(list.map(r=>r.label),signal);
  if(index===false)throw new Error('已取消选择，本次没有发送数据');
  const {activity,life:previous,question:goal}=list[index];
  if(activity){
    const name=activity.subjects![pointer.ordinal!-1];
    if(!name)throw new Error('序号超出当时展示的清单，请重新选择。');
    const verify=()=>activity.verify(signal);
    await verify();
    return {previousGoal:goal+'\n选中的习惯 · '+name,verify};
  }
  if(!previous)return;
  const sources=pointer.sources.length?pointer.sources:previous.result!.plan.sources.filter(s=>s!=='ledger');
  const request:LifeRequest={question,today,sources,context:[previous.request.question],referPrevious:true,
    ...(pointer.ordinal?{ordinal:pointer.ordinal}:{}),...(pointer.linked?{linked:true}:{})};
  return {request,previous};
}

export function previousGoal(history:LifeChatMessage[]){
  const text=history.at(-1)?.content.trim();
  if(!text||text.length>140||!/^(?:那|再|刚才|上面|之前|接着|继续|基于|按[刚这上]|换成|如果改|其中|这[些个几]|它们)/.test(text))return;
  for(let i=history.length-2;i>0;i--){
    if(catalogQuestions.has(history[i]))return;
    if(taskEvidence.has(history[i])&&history[i-1].role==='user')return history[i-1].content;
  }
}

export async function recheckHistory(history:LifeChatMessage[],signal:AbortSignal){
  const question=history.at(-1)!;
  if(!recheckIntent(question.content))return history;
  const prior=history.slice(0,-1).reverse().filter(m=>localEvidence.has(m)||queryEvidence.has(m)||reportEvidence.has(m));
  if(!prior.length)return history;
  const candidates=prior[0]===history.at(-2)?prior.slice(0,1):prior;
  const groups=candidates.flatMap(m=>{
    const label=history[history.indexOf(m)-1]?.content?.slice(0,58)??'账单';
    const reviews=taskEvidence.get(m)?.records.filter(r=>r.ledger)??[];
    if(reviews.length<2)return [{answer:m,label}];
    return reviews.map(r=>{
      // 临时消息只向试算传递所选组，不更改原卡片的明细或其他组的排除状态。
      const answer={...m};
      queryEvidence.set(answer,r.ledger!);
      return {answer,label:r.label+' · '+r.local.slice(0,78)};
    });
  });
  const index=groups.length===1?0:await chooseTaskGroup(groups.map(m=>m.label),signal);
  if(index===false)throw new Error('已取消选择');
  return [groups[index].answer,question];
}

export function receipt(message:LifeChatMessage,index:number,disabled:boolean){
  const task=taskEvidence.get(message);
  if(!task)return '';
  const off=disabled?'disabled':'';
  const source=(label:string,text:string)=>`<b>${esc(label)}</b><pre>${esc(text)}</pre>`;
  const items=task.sources.map(s=>source(s.label,s.text)).join('');
  const preview=task.showResults?task.sources.slice(0,3).map(s=>source(s.label,readableResult(s.text,220))).join(''):'';
  const steps=task.steps.filter(step=>!step.startsWith('已查 · ')).join(' → ');
  return `<section class="task-receipt" data-task-receipt><details>
    <summary>${esc(task.skill??'综合任务')} · 查看过程与依据</summary>
    ${steps?`<p>${esc(steps)}</p>`:''}${items}</details>
    ${preview?`<div class="task-preview">${preview}${task.sources.length>3?'<small>展开查看其余结果</small>':''}</div>
    <small>查询明细仅在本页保留，刷新前可复制答复和明细。</small>`:''}
    ${task.retrySummary?`<button class="btn primary" ${off} data-task-retry="${index}">重新总结</button>`:''}
    ${task.place?`<button class="chip" ${off} data-task-nav="${index}">导航 · ${esc(task.place)}</button>`:''}
    <button class="chip" ${off} data-task-plan="${index}">${task.proposal?'核对代办':'存为安排'}</button>
    <button class="chip" ${off} data-task-recipe="${index}">存为技能</button>
    </section>`;
}
