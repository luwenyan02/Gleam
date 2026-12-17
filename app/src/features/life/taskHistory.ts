import type {LifeReview} from '../../core/repo/lifePlanner';
import {selectObject} from '../../core/repo/agentObjects';
import type {LifeChatMessage} from '../../core/types';
import {lifePointer,type LifeRequest} from '../../core/lifeSearchPlan';
import {taskEvidence,localEvidence,lifeEvidence,queryEvidence,reportEvidence} from './lifeChatSession';
import {recordGroups} from '../../core/repo/lifeBrowse';
import {recheckIntent} from '../../core/repo/ledgerRecheck';
import {chooseTaskGroup} from './taskPanel';
import {taskPreview} from '../../core/taskPresentation';
import {esc} from '../../core/esc';

type PointerTarget = {previous:LifeReview;request:LifeRequest};
interface Candidate {
  owner:LifeChatMessage;
  label:string;
  life?:LifeReview;
  displayedRef?:()=>number;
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
    for(const [position,row] of records.entries()){
      const r=row.life;
      const previous=history[i-1]?.content??'';
      if('subjects' in row && row.subjects?.length && pointer.ordinal && !pointer.sources.length){
        list.push({owner,label:'打卡 · '+previous.slice(0,48)});
      }
      if(!r?.result||r.result.keepsake||r.request.browse==='overview'||r.result.focus)continue;
      const matches=r.result.rows.filter(t=>t.source!=='ledger' && (!pointer.linked||t.source!=='memory')
        && (!pointer.sources.length||pointer.sources.includes(t.source)));
      if(!matches.length)continue;
      const label=r.request.question.slice(0,48);
      if(!task||!pointer.ordinal){
        list.push({owner,life:r,label:label+' · '+recordGroups(matches).length+' 项 · '+matches[0].title.slice(0,32)});
        continue;
      }
      // 任务列表可能与原件分组顺序不同。只凭展示时的记录和行引用选取，不按原始行号猜测。
      const source='L'+(position+1);
      const groups=()=>task.objectLists?.filter(g=>g.local&&g.items.some(t=>t.sourceRef===source))??[];
      const snapshot=JSON.stringify(groups());
      const selection=selectObject(groups(),pointer.ordinal);
      // 综合答复可省略标题。原始回执本身只有一行时，本机检索无需推断排序，也不重建可外发的清单。
      const record=task.records[position];
      const single=pointer.ordinal===1&&!groups().length&&r.result.rows.length===1&&!r.result.model.omitted
        &&task.sources.find(s=>s.label===record.label&&s.text===record.local);
      list.push({owner,life:r,label:label+' · '+(selection?.row.label??'清单待确认'),displayedRef(){
        signal.throwIfAborted();
        const item=selection?.row;
        const hit=single&&task.sources.includes(single)&&single.label===record.label&&single.text===record.local
          ?matches[0]:matches.find(t=>source+'_'+t.ref===item?.objectRef);
        if(!hit||task.cancelled||task.usedOrigin||owner.memoryContext||owner.content!==task.reply||
          taskEvidence.get(owner)!==task||task.records[position]!==record||record.life!==r||snapshot!==JSON.stringify(groups()))
          throw new Error('无法核对当时展示的清单，请重新选择记录。');
        return hit.ref;
      }});
    }
  }
  if(!list.length)return;
  const adjacent=list[0].owner===latest && list[1]?.owner!==latest;
  const index=list.length===1 || adjacent && !/之前|先前|最早/.test(question)?0:await chooseTaskGroup(list.map(r=>r.label),signal);
  if(index===false)throw new Error('已取消选择，本次没有发送数据');
  const {life:previous,displayedRef}=list[index];
  if(!previous)throw new Error('选中的是打卡清单，请回到普通聊天继续。本次没有发送数据。');
  const sources=pointer.sources.length?pointer.sources:previous.result!.plan.sources.filter(s=>s!=='ledger');
  let ordinal=pointer.ordinal;
  if(displayedRef){
    const ref=displayedRef();
    const groups=recordGroups(previous.result!.rows.filter(t=>t.source!=='ledger'&&sources.includes(t.source)&&(!pointer.linked||t.source!=='memory')));
    // prepareLife 按原件分组复查。一次体验与整件心愿不能互相替代。
    ordinal=groups.findIndex(g=>g.length===1&&g[0].ref===ref)+1;
    if(!ordinal)throw new Error('无法唯一定位这项记录，请重新选择清单。');
  }
  const request:LifeRequest={question,today,sources,context:[previous.request.question],referPrevious:true,
    ...(ordinal?{ordinal}:{}),...(pointer.linked?{linked:true}:{})};
  return {request,previous};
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
  if(message.role==='assistant'&&message.agent?.scope==='local'){
    return '<button class="chip" data-offline-catalog '+(disabled?'disabled':'')+'>查看本机能力目录</button>';
  }
  const task=taskEvidence.get(message);
  if(!task||(!task.sources.length&&!task.steps.length&&!task.place&&!task.proposal&&!task.skillDraft))return '';
  const off=disabled?'disabled':'';
  const source=(label:string,text:string)=>`<b>${esc(label)}</b><pre>${esc(text)}</pre>`;
  const items=task.sources.map(s=>source(s.label,s.text)).join('');
  const preview=taskPreview(task);
  const steps=task.steps.filter(step=>!step.startsWith('已查 · ')).join(' → ');
  return `<section class="task-receipt" data-task-receipt><details>
    <summary>${esc(task.skill??'综合任务')} · 查看过程与依据</summary>
    ${steps?`<p>${esc(steps)}</p>`:''}${items}</details>
    ${preview?`<div class="task-preview">${source(task.sources[0].label,preview)}</div>`:''}
    ${task.showResults?'<small>查询明细仅在本页保留，刷新前可复制答复和明细。</small>':''}
    ${task.retrySummary?`<button class="btn primary" ${off} data-task-retry="${index}">重新总结</button>`:''}
    ${task.place?`<button class="chip" ${off} data-task-nav="${index}">导航 · ${esc(task.place)}</button>`:''}
    <button class="chip" ${off} data-task-plan="${index}">${task.proposal?'核对代办':'存为安排'}</button>
    <button class="chip" ${off} data-task-recipe="${index}">${task.skillDraft?'核对技能草稿':'存为技能'}</button>
    </section>`;
}
