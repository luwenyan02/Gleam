import {resumeState} from './agentState';
import {AgentError,type TaskTool} from '../taskLoop';
import type {AgentOptions,ReviewRequest,TaskAnswer} from './taskAgent';
import {ledgerProjection} from './taskData';
import {recheck,trialFor,trialReply} from './ledgerRecheck';
import {catalogLabel} from '../mcpCatalog';
import {localOnly} from '../outbound';
import {taskPreview} from '../taskPresentation';
import {resources} from './agentRegistry';
import {stripFieldRefs} from './agentFields';
import {historicalFacts} from './agentHistoryCards';
import type {ApprovedResult} from './taskSummary';
import {localLists,objectCandidates,selectObject,type Candidate,type ObjectList} from './agentObjects';

const visibleReply=(answer:TaskAnswer)=>!answer.localAppendix?answer.reply:answer.reply.endsWith(answer.localAppendix)
  ?answer.reply.slice(0,-answer.localAppendix.length):'';

export interface PriorTurn {
  question:string;
  answer:TaskAnswer;
  private?:boolean;
  expired?:boolean;
  historical?:boolean;
  unanswered?:boolean;
}
type Confirm=(r:ReviewRequest,s:AbortSignal)=>Promise<boolean>;
const invalid=():never=>{throw new AgentError('arguments','上次结果有多项或已失效，请重新选择范围');};

const blocked=(turn:PriorTurn)=>turn.expired||turn.answer.usedOrigin||turn.answer.cancelled||localOnly(turn.question);
const protectedTurn=({answer,private:hidden,historical,unanswered}:PriorTurn)=>!!(hidden||historical||unanswered||answer.localAppendix||
  answer.steps.length||answer.sources.length||answer.records.length||answer.references||answer.cited?.length||
  answer.state?.pending||answer.bindings?.length||answer.catalog||answer.proposal||answer.skillDraft||answer.partial);

/** 只把当前相邻普通对话投影到上下文。敏感消息只提供可选引用，不自动发回正文。 */
export function contextTools(history:NonNullable<AgentOptions['history']>,inspect:TaskTool['run']|undefined,snapshot:string,
  confirm:Confirm,target:string,result:TaskAnswer,reviewAdjacent=false){
  const tools:TaskTool[]=[];
  const checks:(()=>void)[]=[];
  const quoted:TaskAnswer[]=[];
  const checkHistory=()=>checks.forEach(check=>check());
  const disclosed:string[]=[];
  const candidates:Candidate[]=[];
  const historyFacts:ApprovedResult[]=[];
  const clarifications:NonNullable<TaskAnswer['references']>=[];
  const messages:{role:string;content:string}[]=[];
  let remaining=18000;
  for(const item of history.slice(-15).reverse()){
    const {answer,question}=item;
    if(reviewAdjacent||blocked(item)||protectedTurn(item))break;
    remaining-=question.length+answer.reply.length+160;
    if(remaining<0)break;
    if(answer.clarify&&clarifications.length*2===messages.length)clarifications.unshift({question,reply:answer.reply});
    messages.unshift({role:'user',content:question},{role:'assistant',content:answer.reply});
  }
  // 仅保留本次确实收到的连续澄清，供下一次经授权回指。换题不自动重放旧目标。
  if(clarifications.length)result.clarifications=clarifications.slice(-2);
  // 连续澄清只改变条件，不应遮住上一项需要核对的目标。普通聊天仍会隔断。
  const prior=history.at(-1-clarifications.length);
  if(!prior||blocked(prior))return {tools,messages,external:false,canRecall:false,candidates,historyFacts,checkHistory,quoted};
  const {answer}=prior;
  // 未核准前只给顺序和状态。跨来源逐次选择，每次都再次核准。
  const adjacent:PriorTurn[]=[];
  if(protectedTurn(prior)){
    const end=history.length-clarifications.length;
    for(const turn of history.slice(Math.max(0,end-15),end).reverse()){
      if(blocked(turn)||!protectedTurn(turn)&&!turn.answer.clarify)break;
      adjacent.unshift(turn);
    }
  }else if(reviewAdjacent)adjacent.push(prior); // 手选记忆与普通对话分别核准，不隐式带入旧问答。
  let mergeable=0;
  for(const {answer:a} of [...adjacent].reverse()){
    if(!a.bindings?.length||a.records.length||a.cited?.length||a.showResults)break;
    mergeable++;
  }
  const pending=!!(prior.unanswered||answer.state?.phase==='waiting'||answer.clarify);
  // 最近一次执行状态与最近一份依据分开标明。默认仍取上一轮，更早的依据需要选轮和确认。
  const evidence=adjacent.map(({answer:a,historical,unanswered})=>!historical&&!unanswered&&
    (a.state?a.state.outcomes.some(o=>o.ref&&(o.status==='received'||o.status==='empty')):a.records.length>0)).lastIndexOf(true);
  const timeline=adjacent.map(({answer:a,historical,unanswered},i)=>(i+1)+(i===adjacent.length-1?'（刚才，默认） ':i===evidence?'（最近有依据） ':' ')+(
    unanswered?'未回答':historical?'历史文字':
    a.clarify?'等待补充':a.partial?'部分结果':a.proposal||a.skillDraft?'草稿':
    a.records.length?'本机记录 '+a.records.length+' 组':a.sources.length?'有查询答复':
    a.state?.phase==='observed'&&a.catalog?'仅展示目录':a.catalog?'能力目录':'对话')).join('，');
  const recalled=new Map<PriorTurn,Set<number>>();
  let denied=false;
  function available(turn:PriorTurn,source=0){
    const seen=recalled.get(turn);
    return !seen||!seen.has(0)&&!!source&&!seen.has(source);
  }
  let external=!!answer.bindings?.length||!!answer.catalog&&!answer.records.length;
  let selectedSubject:string|undefined,externalFocus:string|undefined;
  let localScope:string[]|undefined;
  let selectedObject:ReturnType<typeof selectObject>;
  let reconcile:((text:string)=>string)|undefined;
  const selection=answer.selection;
  const ordinal={type:'integer',minimum:1};
  if(inspect&&selection?.ids.length&&!clarifications.length){
    tools.push({label:'核对上次目录',exclusive:true,
      schema:{type:'function',function:{name:'inspect_previous',description:'上一轮显示了本机目录。按当时展示顺序查看其中一项的用途和示例，序号从 1 开始。',
        parameters:{type:'object',properties:{index:ordinal},required:['index'],additionalProperties:false}}},
      async run({index,...rest},signal,retry){
        if(selection.snapshot!==snapshot)throw new AgentError('stale','上次目录已变化，请重新查看。');
        if(Object.keys(rest).length||typeof index!=='number'||!Number.isInteger(index)||!selection.ids[index-1])invalid();
        return inspect({id:selection.ids[Number(index)-1]},signal,retry);
      }});
  }
  // 只有展示过逐笔清单或正在试算才能按行调整。上轮汇总不能代替新分组或新查询。
  const rows=answer.records.filter(r=>r.ledger&&(trialFor(r.ledger)||r.ledger.plans.some(p=>p.analysis==='detail')));
  if(!clarifications.length&&rows.length){
    tools.push({label:'本机试算',exclusive:true,schema:{type:'function',function:{name:'trial',
      description:'仅对上次已显示的查账结果试算，序号均从 1 开始，不写入。多组时需明确组号。',
      parameters:{type:'object',additionalProperties:false,required:['op'],properties:{
        op:{type:'string',enum:['inspect','exclude','restore','reset']},source:ordinal,group:ordinal,index:ordinal,
        indices:{type:'array',minItems:1,maxItems:200,uniqueItems:true,items:ordinal,description:'同组多笔用原始行号列表，与 index 二选一。'}}}}},
      async run({op,source,group,index,indices,...rest},s){
        if(Object.keys(rest).length||![source,group,index].every(x=>x===undefined||typeof x==='number'&&Number.isSafeInteger(x)&&x>=1))invalid();
        if(rows.length>1&&source===undefined)invalid();
        const row=rows[Number(source??1)-1];
        if(!row?.ledger) return invalid();
        const g=group===undefined?(row.ledger.plans.length===1?0:-1):Number(group)-1;
        const original=trialFor(row.ledger)?.original??row.ledger;
        const projected=ledgerProjection(original)[g];
        const selected=indices===undefined?(index===undefined?[]:[index]):indices;
        if(indices!==undefined&&index!==undefined||!Array.isArray(selected)||selected.length>200)return invalid();
        if(op==='exclude'||op==='restore'){
          if(!selected.length||!projected||!('rows' in projected)||!Array.isArray(projected.rows)||
            !selected.every(n=>Number.isSafeInteger(n)&&n>0&&projected.rows[n-1]?.number===n))invalid();
        }else if(index!==undefined||indices!==undefined||group!==undefined)invalid();
        await row.verify(s);
        const edit=op==='inspect'||op==='reset'?{op} as const:
          op==='exclude'||op==='restore'?{op,indices:selected.map(n=>n-1),group:g} as const:invalid();
        const ledger=await recheck(row.ledger,edit,s);
        const local=trialReply(ledger);
        result.records.push({...row,ledger,local,payload:ledgerProjection(ledger),verify:async signal=>{await recheck(ledger,{op:'inspect'},signal);}});
        result.steps.push('已在本机试算，原账未修改');
        return {stop:local};
      }});
  }
  if(adjacent.length){
    tools.push({label:'核对上轮依据',exclusive:true,schema:{type:'function',function:{name:'recall_previous',
      description:'仅在必须补全指代时引用。默认上轮，跨轮逐次用 turn 选取并确认。item 绑定展示项，source 仅选一组本机资料。'+(adjacent.length>1?timeline+'。':''),
      parameters:{type:'object',additionalProperties:false,properties:{
        sources:{type:'array',items:{type:'string',enum:resources.map(([id])=>id)},uniqueItems:true,maxItems:resources.length,
          description:'只有本次明确要查个人资料时，列出本次所需来源。省略时限制为上一轮使用过的来源，跨领域时显式指定新来源。'},
        source:ordinal,list:{...ordinal,description:'多份清单并存时指定展示组号，与 item 一起使用。'},item:{...ordinal,description:'用户明确指定的展示序号，从 1 开始。根据此前答复排序，不能按原始问题中的顺序选择。'},...(adjacent.length>1?{
        turn:{type:'integer',minimum:1,maximum:adjacent.length,description:'按时间正序，1 是最早一轮，默认最近一轮。'},
      }:{}),...(mergeable>1?{
        depth:{type:'integer',minimum:1,maximum:mergeable,description:'合并连续的外部查询结果时填轮数，包含上一轮。默认 1。'},
      }:{})}}}},
      async run({source,sources,item,list:group,turn,depth:count,...rest},s){
        if(denied||turn!==undefined&&(adjacent.length<2||!Number.isInteger(turn)||typeof turn!=='number'||count!==undefined||!adjacent[turn-1]))return invalid();
        const chosen=typeof turn==='number'?adjacent[turn-1]:prior;
        const {answer}=chosen;
        const depth=count===undefined?1:count;
        if(Object.keys(rest).length||(source!==undefined&&(!Number.isSafeInteger(source)||Number(source)<1)))invalid();
        if(typeof depth!=='number'||!Number.isInteger(depth)||depth<1||depth>Math.max(1,mergeable)||source!=null&&depth!==1)return invalid();
        const chosenTurns=depth>1?adjacent.slice(-depth):[chosen];
        if(chosenTurns.some(t=>blocked(t)||!available(t,Number(source??0))))return invalid();
        const record=source==null?undefined:answer.records[Number(source)-1];
        if(source!=null&&!record)return invalid();
        if(chosenTurns.some(({answer:a})=>a.selection&&a.selection.snapshot!==snapshot||a.objectSnapshot&&a.objectSnapshot!==snapshot))
          throw new AgentError('stale','上次目录或工具已变化，请重新查看。');
        const scoped=!!record||group!==undefined;
        let cited=record?[record]:[...answer.records,...answer.cited??[]];
        // 仅显式指定的组可附上原投影。默认只引用可见文字与排序，绝不回传被拒绝的服务原文。
        const previous={question:chosen.question,reply:visibleReply(answer)};
        // 只跟随经核准的同一请求补查。原答复保留，更新的可见内容也必须在本次引用弹窗中。
        const oldId=answer.state?.id;
        const newer=!scoped&&oldId&&turn!=null?[...adjacent].reverse().find(t=>t.answer.state?.replaces.includes(oldId)):undefined;
        const current=newer?.answer;
        if(current?.objectSnapshot&&current.objectSnapshot!==snapshot)
          throw new AgentError('stale','上次工具或来源已变化，请重新查询。');
        const updated=current&&{revision:current.state!.revision,reply:visibleReply(current)};
        if(current)cited.push(...current.records,...current.cited??[]);
        const earlier=turn!=null?[]:depth>1?chosenTurns.slice(0,-1).map(t=>({question:t.question,reply:visibleReply(t.answer)}))
          :answer.clarifications??(item!=null||answer.clarify?answer.references:undefined)??[];
        const references=scoped?[]:[...earlier,previous,...(turn==null?clarifications:[])];
        if(group!=null&&(item==null||typeof group!=='number'||!Number.isSafeInteger(group)||group<1))return invalid();
        if(item!==undefined&&(typeof item!=='number'||!Number.isSafeInteger(item)||item<1||source!=null||depth!==1))return invalid();
        const preview=taskPreview(answer);
        const collections:ObjectList[]=answer.objectLists?.slice()??localLists(answer.records,previous.reply,preview?[preview]:[]);
        // 仅兼容本页旧版核对卡已经保存的显式次序，不从持久化的旧消息还原对象。
        if(!answer.objectLists&&answer.displayOrder?.length){
          collections.push({listRef:crypto.randomUUID(),local:false,revision:1,
            items:answer.displayOrder.map((label,i)=>({objectRef:'old'+i,sourceRef:'old',label,fields:{},displayIndex:i+1}))});
        }
        const inherited=answer.referencedList;
        if(item!=null&&group==null&&inherited&&collections.every(l=>l.items.length<Number(item))&&
           inherited.items.every(({label})=>references.some(r=>r.reply.includes(label)))){
          collections.splice(0,collections.length,inherited);
        }
        const choice=typeof item==='number'?selectObject(collections,item,group as number|undefined):undefined;
        if(item!==undefined&&!choice){
          result.clarify=true;
          if(!group&&collections.length>1)return {stop:'有 '+collections.length+' 份清单，请说明第几组的第几项。'};
          return {stop:'无法唯一确定所选项目，请补充清单名和项目名称。'};
        }
        const focus=choice?.row.label;
        const groups=group&&choice?[choice.selected]:collections;
        if(group&&choice)cited=answer.records.filter((_,i)=>choice.row.sourceRef==='L'+(i+1));
        for(const r of cited)await r.verify(s);
        const lists=record?undefined:groups.map(l=>l.items.map(r=>r.label));
        const periods=answer.showResults?[]:(scoped?cited:answer.records).flatMap(r=>r.period?[r.period]:
          r.ledger?.plans.map(({from,to})=>({from,to}))??[]);
        const visibleValues=scoped?undefined:answer.visibleValues?.filter(v=>previous.reply.includes(v));
        // 单选只绑定这一项。未经本次完整引用、仅留文字或已经补查的旧轮次不能为新答复背书。
        const reusable=()=>scoped||choice?[]:chosenTurns.filter(t=>{
          const id=t.answer.state?.id;
          return !t.historical&&!t.unanswered&&!(id&&adjacent.some(n=>n.answer.state?.replaces.includes(id)));
        });
        const projections=()=>reusable().flatMap(t=>historicalFacts(t.answer,adjacent.indexOf(t)+1));
        const facts=projections();
        const value={references,updated,pending:scoped?undefined:answer.state?.pending,
          historical:true,live:false,unanswered:chosen.unanswered,
          historyFacts:facts.length?facts.map((f,i)=>({...f,ref:'H'+(historyFacts.length+i+1)})):undefined,
          revision:answer.state?.revision,selected:stripFieldRefs(record?.payload),draft:scoped?undefined:answer.proposal,focus,
          visibleValues:visibleValues?.length?visibleValues:undefined,
          periods:periods.length?periods:undefined,
          lists,sources:scoped?cited.map(r=>r.label):answer.sources.map(r=>r.label),external:!record&&!!answer.bindings?.length,
          catalog:!scoped&&answer.selection?'已通过 discover 查看本机目录，未授权后续使用。':undefined,
          displayOrder:lists?.map(list=>list.map((name,i)=>({position:i+1,name}))),
          selectedItem:choice?{group,position:choice.row.displayIndex,name:choice.row.label,revision:choice.selected.revision}:undefined};
        const content=JSON.stringify(value);
        const tracked=newer?[...chosenTurns,newer]:chosenTurns;
        const owners=tracked.map(t=>t.answer);
        const binding=()=>JSON.stringify([choice,...tracked.map(({answer:a,question})=>[
          question,a.reply,a.localAppendix,a.objectLists,a.objectSnapshot,a.state?.revision,a.sources])]);
        const version=binding();
        // 同一次同意仅对这些仍在本会话中的展示版本有效，包含多轮引用和后续更正。
        const check=()=>{
          if(tracked.some((t,i)=>blocked(t)||t.answer!==owners[i])||binding()!==version||
            JSON.stringify(value)!==content||JSON.stringify(facts)!==JSON.stringify(projections()))
            throw new AgentError('stale','引用资料已变化，请重新选择。');
        };
        if(content.length>16000)return {stop:'上轮资料较多，请重新指定较小的查询范围。'};
        if(!await confirm({kind:'history',title:turn!=null?'引用第 '+turn+' 轮问答？':depth>1?'引用最近 '+depth+' 次对话？':'引用上一次对话？',target,content,
          description:'仅向模型发送以下历史信息。它不代表当前状态，重新查询或调用仍需单独核对。',accept:'引用一次',decline:'不引用'},s)){
          denied=true;
          return {stop:'没有发送旧对话。'};
        }
        s.throwIfAborted();
        for(const r of cited)await r.verify(s);
        s.throwIfAborted();
        check();
        checks.push(check);
        for(const t of chosenTurns){
          const seen=recalled.get(t)??new Set<number>();
          seen.add(Number(source??0));recalled.set(t,seen);
        }
        quoted.push(...reusable().flatMap(t=>visibleReply(t.answer)?[t.answer]:[]));
        historyFacts.push(...facts);
        if(!record)candidates.push(...objectCandidates(answer,collections));
        result.cited=[...new Set([...(result.cited??[]),...cited])];
        // 引用的旧记录仍有独立事实时保留两版。仅核准后的可见字段参与比较。
        if(current&&updated&&!choice&&!current.partial&&!current.showResults&&!current.records.length&&!answer.records.length){
          const before=answer.visibleValues??[];
          const after=current.visibleValues?.filter(v=>updated.reply.includes(v)&&!before.includes(v))??[];
          if(after.length)reconcile=text=>before.some(v=>text.includes(v))&&!after.some(v=>text.includes(v))
            ?'补查后的结果\n'+updated.reply+'\n\n较早的记录\n'+previous.reply:text;
        }
        result.references=[...result.references??[],...references];
        if(!scoped&&result.state&&!result.state.parent)resumeState(result.state,current?.state??answer.state);
        const known=[...new Set(cited.flatMap(r=>r.sourceIds??[]))];
        localScope=Array.isArray(sources)?sources:known.length||reviewAdjacent?known:undefined;
        external=!!chosen.historical||!!answer.bindings?.length||!!answer.catalog&&!answer.records.length;
        if(!record&&(choice||collections.length===1)){
          const selected=choice?.selected??collections[0];
          result.referencedList=selected;
          result.referencedOrder=selected.items.map(r=>r.label);
          if(!selected.local)result.objectSnapshot=snapshot;
          if(choice){
            selectedObject=choice;
            if(selected.local)selectedSubject=cited.some(r=>r.subjects?.includes(choice.row.label))?focus:undefined;
            else externalFocus=focus;
          }
        }
        // 只有本次同意发送、确实出现在答复中的还原备注才参与外发防护。
        for(const {ledger} of [...answer.records,...answer.cited??[]])ledger?.plans.forEach((p,i)=>{
          if(p.groupBy!=='note')return;
          for(const label of Object.values(ledger.results[i].labels)){
            const shown=catalogLabel(label,80);
            if(shown&&references.some(r=>r.reply.includes(shown)))disclosed.push(shown);
          }
        });
        result.steps.push('已引用上次问答');
        return {value:JSON.parse(content)};
      }});
  }
  return {tools,messages,historyFacts,candidates,checkHistory,quoted,
    get canRecall(){return !denied&&adjacent.some(t=>available(t)||t.answer.records.some((_,i)=>available(t,i+1)));},
    get external(){return external;},get selectedSubject(){return selectedSubject;},
    get reconcile(){return reconcile;},get selectedObject(){return selectedObject;},get externalFocus(){return externalFocus;},get localScope(){return localScope;},pending,timeline,disclosed};
}
