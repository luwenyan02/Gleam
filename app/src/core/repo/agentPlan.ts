import {newState,observeState,reviseGoals} from './agentState';
import {dependencyIndex,type DependencyReceipt} from './agentDependencies';
import {isActionDay} from '../actionProposal';
import {isObject,assertMcpArgs} from '../mcpSchema';
import {taskQueryTool as queryTool} from '../ledgerPlan';
import {AgentError,type TaskArgs,type TaskTool} from '../taskLoop';

export {linkedFields} from './agentDependencies';

const goalsField={
  type:'array',minItems:1,maxItems:6,items:{type:'string',minLength:1,maxLength:120},
  description:'只列用户明确要求交付的结果。逐项保留对象、时段、来源和单位。中间条件、格式、验证方法和推测的附加信息不作为目标。',
};

const goalChangesField={
  type:'array',minItems:1,maxItems:6,description:'只用 progress.targets 的 id 和 version 修订目标。replace 填 text，cancel 不填。',
  items:{type:'object',additionalProperties:false,required:['id','version','operation'],properties:{
    id:{type:'string',maxLength:8},version:{type:'integer',minimum:1},
    operation:{type:'string',enum:['replace','cancel']},text:goalsField.items,
  }},
};

/** 仅给发现动作加可选的目标清单。目标是模型的工作笔记，没有权限与证据效力。
 * 不改外部工具的定义，不把规划字段传给查询或带到下一轮对话。 */
export function createPlan(today:string,question:string,manual=false){
  const state=newState();
  let period:{from:string;to:string}|undefined;
  const periodField={type:'object',additionalProperties:false,required:['from','to'],
    description:'可省略。仅当全部个人查询共用同一时间范围时指定。分期、日期不同或有待确定时必须省略，切勿只填最早一段。YYYY-MM-DD，月末取真实最后一天且不晚于本机今天。',
    properties:{from:{type:'string',maxLength:10},to:{type:'string',maxLength:10}}};
  // 引文只能核实条件由来，不能代替用户对具体读取的核准。按来源绑定，不能跨项沿用。
  const historyBasis=new Map<string,string>();
  const basisField={type:'object',additionalProperties:false,required:['sources','quote'],
    description:'通常省略。只有用户明确要求某来源不设起始日期时，逐字摘录这一时间条件并列出对应来源。汇总口径不属于时间条件，不能推断或改写。',
    properties:{sources:{type:'array',minItems:1,maxItems:5,items:{type:'string',maxLength:32}},quote:{type:'string',minLength:1,maxLength:100}}};
  let remaining:number|undefined;
  let used=0;
  // 估算只安排独立查询和候选展示。预检、执行及审批始终用同一份已核准依赖索引。
  const {add,dependencies,validDependency,withDependencies:bind,dependencyApproval,assertDependencies}=dependencyIndex(question,()=>state.revision,manual);
  let dependent=false,continuation=false;
  const withDependencies=(tool:TaskTool)=>bind(tool,continuation);
  function considerDependency(items:DependencyReceipt[]){
    if(add(items)){
      dependent=true;
      if(remaining===0&&used<3){remaining=1;continuation=true;}
    }
  }
  function discovery(tool:TaskTool,observed?:(id:unknown)=>boolean):TaskTool{
    const fn=tool.schema.function;
    const params=fn.parameters;
    if(!isObject(params)||!isObject(params.properties))throw new Error('发现工具缺少参数定义');
    const dateScope=fn.name==='open_records'||fn.name==='discover'?{period:periodField,allHistoryBasis:basisField}:{};
    const editable=fn.name!=='recall_previous';
    function revision(args:TaskArgs){
      if(!editable||!args.goals&&!args.goalChanges)return;
      // 从已核准候选直接展示一项时，原样附带的整份目标沿用原 ID 和版本。
      if((args.mode??'show')==='show'&&observed?.(args.id)&&!args.goalChanges&&
        JSON.stringify(args.goals)===JSON.stringify(state.goals))return;
      const draft={...state};
      reviseGoals(draft,args.goals,args.goalChanges);
      return {targets:draft.targets,goals:draft.goals,coverage:draft.coverage};
    }
    const parameters={...params,properties:{goals:goalsField,...(editable?{goalChanges:goalChangesField}:{}),...params.properties,...dateScope}};
    return {...tool,schema:{...tool.schema,function:{...fn,parameters}},
      validate(args){
        try{assertMcpArgs(parameters,args);}catch{throw new AgentError('arguments','工具参数与定义不符');}
        if(fn.name==='discover'&&args.mode!=='plan'&&
          ['sources','sourceQuote','externalQueries','period','allHistoryBasis'].some(k=>args[k]!==undefined))
          throw new AgentError('arguments','仅规划时可指定查询范围');
        revision(args);
        const range=args.period;
        // 仅首次填写的非法日历参数可走格式修复。试图改变已核准边界时仍停止。
        if(!period&&isObject(range)&&(!isActionDay(String(range.from))||!isActionDay(String(range.to))||
          String(range.from)>String(range.to)||String(range.to)>today))
          throw new AgentError('arguments','本次任务的日期范围无效');
      },
      identity:({goals:_,goalChanges:_changes,period:__,allHistoryBasis:___,...args})=>{
        if(fn.name!=='discover')return [fn.name,args];
        const {sources,sourceQuote,externalQueries,...filter}=args;
        if(filter.mode==='plan'&&!filter.kinds&&!filter.id&&!filter.name&&!filter.query&&!filter.service)filter.kind??='tool';
        return [fn.name,Object.fromEntries(Object.entries(filter).sort(([a],[b])=>a.localeCompare(b)))];
      },
      async run({goals:next,goalChanges:changes,period:range,allHistoryBasis:basis,...args},s,retry){
        if(range!==undefined){
          if(!isObject(range)||typeof range.from!=='string'||typeof range.to!=='string'||
            !isActionDay(range.from)||!isActionDay(range.to)||range.from>range.to||range.to>today||
            period&&(range.from<period.from||range.to>period.to))throw new AgentError('arguments','本次任务的日期范围无效');
        }
        const draft=revision({...args,goals:next,goalChanges:changes});
        if(isObject(range))period??={from:String(range.from),to:String(range.to)};
        const result=await tool.run(args,s,retry);
        // 同一页换筛选条件重放时，动作被拒绝，不能留下新目标。
        if(draft)Object.assign(state,draft);
        if('stop' in result)return result;
        if(!period&&!state.outcomes.length&&isObject(basis)&&typeof basis.quote==='string'&&basis.quote.trim()&&
          question.includes(basis.quote)&&Array.isArray(basis.sources)&&Array.isArray(args.sources)){
          for(const id of basis.sources)if(args.sources.includes(id))historyBasis.set(id,basis.quote);
        }
        const estimated=args.externalQueries!==undefined||!(args.kind||args.kinds||args.id||args.name||args.query||args.service);
        if(fn.name==='discover'&&args.mode==='plan'&&estimated&&remaining===undefined){
          // 发现前尚未知晓工具能否批查。按本次声明的独立外部目标与取数估计预留，不能重复申请。
          const independent=Array.isArray(next)?new Set(next).size:0;
          const estimate=typeof args.externalQueries==='number'?args.externalQueries:1;
          remaining=Math.min(3-used,Math.max(estimate,independent));
        }
        return {...result,value:{...(isObject(result.value)?result.value:{data:result.value}),...progress()}};
      }};
  }
  function progress(){
    return state.targets.length||state.outcomes.length||period?{progress:{
      goals:state.goals,targets:state.targets.map(t=>({...t})),revision:state.revision,period,
      unboundedSources:[...historyBasis.keys()],remainingEstimate:remaining||undefined,outcomes:state.outcomes.slice(),
    }}:{};
  }
  function observe(source:string,status:string,ref?:string,identity?:string,dependsOn?:string[]){
    observeState(state,{source,status,ref,dependsOn:dependsOn?.length?dependsOn:undefined},identity);
    return progress();
  }
  function outsidePeriod(input:Record<string,unknown>,shared:string[]=[]){
    const ranges=Array.isArray(input.queries)?input.queries:[input];
    if(!period){
      if(shared.some(id=>!historyBasis.has(id))&&ranges.some(q=>isObject(q)&&q.from==='all'))
        return '未读取。多项统计没有确认全历史范围，请按各项共同的起止日期查询。';
      return;
    }
    const {from,to}=period;
    if(ranges.some(q=>!isObject(q)||typeof q.from!=='string'||typeof q.to!=='string'||q.from==='all'||q.from<from||q.to>to))
      return '未读取。本次仅限 '+from+' 至 '+to+'，请更正查询日期';
  }
  return {state,dependencyApproval,assertDependencies,dependencies,withDependencies,discovery,observe,outsidePeriod,basisFor:(id:string)=>historyBasis.get(id),considerDependency,validDependency,
    get objectives(){return state.goals.length;},get remaining(){return remaining;},get dependent(){return dependent;},
    // 目录或技能可直接解锁工具，未显式估算时仍要从同一上限扣减。
    quota:{get remaining(){return remaining??3-used;}},
    consumeQuery(){
      if(used>=3||remaining===0)throw new AgentError('budget','查询已到本次上限');
      used++;remaining=remaining===undefined?3-used:remaining-1;
    }};

}

/** 上下文有项目时，必须把范围写进计划。不能将遗失的筛选条件默认为整本账单。
 * 转为账本已有的只读条件再核准，界面和执行器看到的是同一份计划。 */
export function contextLedger(tool:TaskTool,selected?:string):TaskTool{
  const {parameters}=queryTool.function;
  const {queries}=parameters.properties;
  const subject={type:'string',minLength:1,maxLength:64,...(selected?{enum:[selected]}:{}),
    description:'写要核算的准确项目名称。依据所选序号或追问补全名称，保留此前项目，不要把月份当项目。明确不限项目、统计整个范围才写 *。'};
  const items={...queries.items,properties:{subject,...queries.items.properties},
    required:[...queries.items.required,'subject']};
  const schema={...queryTool,function:{...queryTool.function,
    description:selected?'只统计核准选项，填写已核准的 subject，where 只填额外条件。':'查账前核对项目和时间。subject 指定沿用或新选的项目，where 只填额外条件，不重复填写项目。',
    parameters:{...parameters,properties:{...parameters.properties,queries:{...queries,items}}}}};
  const invalid=():never=>{throw new AgentError('arguments','请明确账本查询的项目范围');};
  const resolve=(input:Record<string,unknown>)=>{
    if(!Array.isArray(input.queries))return invalid();
    const queries=input.queries.map(q=>{
      if(!isObject(q))return invalid();
      const {subject,where,...plan}=q;
      if(typeof subject!=='string'||!subject.trim()||subject.length>64||!Array.isArray(where))return invalid();
      const term=subject.trim();
      if(selected&&term!==selected)return invalid();
      const present=where.some(f=>isObject(f)&&f.op!=='excludes'&&Array.isArray(f.values)&&f.values.length===1&&f.values[0]===term);
      return {...plan,where:!selected&&term==='*'||present?where:[...where,{field:'any',op:'contains',values:[term]}]};
    });
    return {...input,queries};
  };
  return {...tool,schema,
    identity:args=>[schema.function.name,resolve(args)],
    validate(args,batched){tool.validate?.(resolve(args),batched);},
    run:(args,s,retry)=>tool.run(resolve(args),s,retry)};
}
