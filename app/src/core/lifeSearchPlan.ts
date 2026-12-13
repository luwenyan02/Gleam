import type { LifeChatMessage } from './types';
import type { LifePlan, LifeSource } from './repo/lifeEvidence';
import { parseQueries, QueryPlanError, noSend, queryContinuation, refersToResult } from './ledgerPlan';

export interface LifeRequest {
  question:string; today:string; context:string[]; sources:LifeSource[];
  expandPrevious?:true;
  linkPrevious?:true;
  focusPrevious?:true;
}
const compact=(s:string)=>s.normalize('NFKC').replace(/\s+/g,'');
const read=/查询|查|找|翻|搜|看[一下看]|盘点|回顾|梳理|列出|统计|总结|分析|对比|比较|追溯|提过|写过|记录过|有哪些|哪[些天次年个本]|几个|多久|多少|什么时候|有没有|是否|关联|相关|对应|还记得|记得我|上次|提到过|回忆一下/;
const forbidden=/翻译|润色|改写|编写|模板|举例|示例|虚构|假设|添加|录入|新增|整理成|帮我写|写一篇|写篇|怎么|如何|怎样|设置|删除|清空|更新|修改|保存|撤销|恢复|导出|导入|上传|文件|联网|上网|新闻|天气|他人|别人|(?:朋友|同事|父母|同学|他|她)的|聊天记录|历史消息|验证码|密码|换话题|换个话题|(?:不(?:要|用|准|必|允许|想)?|别|请勿|禁止|无需)(?:再|去|帮我|给我|向|把|先)*(?:查|看|用|翻|读|访问|分析|搜|引用|带入)|(?:刚才|刚刚|昨天|今天)?(?:查了|翻了|看了|分析了)/;
// 只声明本轮允许访问的来源，不从活动名称推测权限。
function recalling(text:string){
  // 过去的共同经历或指代 + 请求找回具体细节。主题由模型提出，不维护地点、活动或商品词表。
  if(/(?:查|找|搜|回顾|翻).{0,6}(?:往事|回忆)|^回忆一下/.test(text)) return true;
  if(/(?:查|找|搜|翻).{0,12}(?:以前|之前|曾经|上次|过去|原来|当时|我).{0,16}(?:过的|提到|说起|聊到|做过|去过|记得|记下)/.test(text)) return true;
  return /(?:上次|以前|之前|曾经|那[回家次本天个件场堂年部段]|当时|后来|记不清|记不起来|我提过|我说过|我去过)/.test(text)
    && /谁.{0,8}(?:说|推荐|提|送|介绍|带|教)|(?:我|咱们|我们).{0,12}(?:说|聊|提|去|参加|买|看|做|听)过?.{0,26}(?:什么|哪里|哪[个里天家]|谁|几点|几月|叫什么)|还记得.{0,20}吗|叫什么(?:名字)?[呀啊呢吗?。]*$/.test(text);
}
function sourcesOf(text:string):LifeSource[]{
  const result:LifeSource[]=[];
  const all=/生活记录|生活事件|生活轨迹|拾光里的往事/.test(text);
  if(all || /日记|随笔/.test(text)) result.push('diary');
  if(/记忆|(?:跨|之前|上次|别的|其他|以前)(?:的)?(?:会话|聊天|对话).{0,12}(?:记住|偏好|喜好|提过)/.test(text)) result.push('memory');
  if(all || /心愿|愿望清单/.test(text)) result.push('wish');
  if(/账单|消费|收支|支出|花费|花了|开销|交易|流水|账本|花多少钱|付款|付了|收入|转账|借贷|报销|退款/.test(text)) result.push('ledger');
  if(!result.length && recalling(text)) return ['diary','memory','wish','ledger'];
  return result;
}
function plain(m?:LifeChatMessage):m is LifeChatMessage{
  return !!m && m.role==='user' && !m.photos?.length && !m.photoRefs?.length && !!m.content.trim() && m.content.length<=1200;
}

export function localOnlyLife(question:string){
  const text=compact(question);
  return noSend.test(text) && (read.test(text) || recalling(text)) && sourcesOf(text).some(s=>s!=='ledger');
}

export function lifeRequest(history:readonly LifeChatMessage[],today:string):LifeRequest|undefined{
  const message=history.at(-1);
  if(!plain(message)||message.localLedger||message.plannedLedger) return;
  const question=message.content.trim(),text=compact(question);
  // 区分查看以往写下的内容与请求写作方法。
  if(forbidden.test(text.replace(/怎么写的/g,''))||noSend.test(text)) return;
  const answer=history.at(-2),before=history.at(-3);
  const step=queryContinuation(text)||refersToResult(text)||/^(?:关联|对应|相关|有没有|当时|同期|那天|同一天|后来|同[月年]|上面)/.test(text);
  const adjacent=step && plain(before) && !before.unanswered && before.content.length<=400
    && answer?.role==='assistant' && !answer.memoryContext;
  const follow=adjacent && answer.plannedLife && before.plannedLife;
  const context:string[]=[];
  const requested=sourcesOf(text);
  const fromQuery=adjacent && answer.plannedLedger && before.plannedLedger;
  const linkPrevious=fromQuery && /账单|流水|关联|对应/.test(text) && /关联|对应|相关|有关|这些|这[笔批几]|那些|那几|刚才|前面/.test(text);
  const expandPrevious=fromQuery && !linkPrevious && /^(?:展开|打开|只看|看[看下一]|具体|这些|这几|上面|刚才)/.test(text)
    && !/按|换[为成]|改[为成]|最近|月|年|昨天|今天|[0-9]/.test(text);
  if(!follow && !message.plannedLife && !read.test(text) && !linkPrevious && !expandPrevious && !recalling(text)) return;
  const focusPrevious=follow && requested.includes('ledger')
    && /那[天次晚回笔家个段场堂次]|当时|上面|这些|这[笔次回个几]|刚才|对应|关联/.test(text)
    && !/按|改[为成]|换[为成]|去年|今年|上个?月|这月|最近|\d+[年月日]/.test(text);
  if(follow){
    for(let i=history.length-3;i>=0 && context.length<3;i-=2){
      const q=history[i],a=history[i+1];
      if(!plain(q)||q.content.length>400||!q.plannedLife||q.unanswered||a.role!=='assistant'||!a.plannedLife||a.memoryContext) break;
      context.unshift(q.content.trim());
      if(!queryContinuation(compact(q.content)) && !refersToResult(compact(q.content))) break;
    }
  }
  // “只看账单”回到独立财务检索。没有指定新来源的追问沿用最近的范围。
  if(follow && (!requested.length || (requested.length===1 && requested[0]==='ledger' && !/^(?:仅|只|单独)/.test(text))
    || /^(?:也|再把|加上|一起|结合|关联|对应)/.test(text))){
    for(const q of [...context].reverse()){
      const prior=sourcesOf(compact(q));
      if(!prior.some(s=>s!=='ledger')) continue;
      for(const s of prior) if(!requested.includes(s)) requested.push(s);
      break;
    }
  }
  if(focusPrevious && !requested.some(s=>s!=='ledger')) requested.push('diary','wish');
  if(!requested.some(s=>s!=='ledger')) return;
  if(linkPrevious && !requested.includes('ledger')) requested.push('ledger');
  return {question,context,today,sources:requested,...(expandPrevious?{expandPrevious:true}:{}),...(linkPrevious?{linkPrevious:true}:{}),...(focusPrevious?{focusPrevious:true}:{})};
}

export const lifePrompt=[
  '在拾光中规划个人生活记录检索。只使用 query_life，来源必须在 sources 以内。只编制计划，不作答、不联网、不写入。不要推荐导出或上传。',
  'diary 是允许 AI 使用的日记标题、正文和标签。wish 是心愿、完成记录和体验。memory 是已保存且仍有效的个人记忆，不是原始聊天。ledger 是相关已记流水和可核实的直接关联。',
  '用 terms 列出检索主题原词和紧密相关的别称，不要加入“日记”“消费”等来源词。任一匹配即纳入。exclude 仅用来明确排除。仅按日期浏览时可用空 terms。无主题也无具体时间不能查询。不要猜测个人数据。',
  '个人回忆中可能只有细节或场景，优先提取具体、能区分条目的线索。用分开的短词，不要把形容词和地点拼成必须逐字出现的长短语。用户未限定来源时请在本轮允许的所有来源里查找，便于核对关联。',
  '从 today 推算日期。多个自然月含本月至今，完整月不含本月。无时间而有主题时 from 填 all。追问参考 previousPlan 及 context，保留没变的范围与过滤，换主题要替换旧词。没有明确查询意图或歧义过大时仅输出 {"clarify":true}。',
].join('\n');
export function lifeTool(sources:LifeSource[]){
  const words={type:'array',maxItems:12,items:{type:'string',minLength:1,maxLength:32}};
  return {type:'function',function:{name:'query_life',description:'检索本机生活记录和关联证据。只读。',
    parameters:{type:'object',additionalProperties:false,required:['from','to','terms','sources'],properties:{
      from:{type:'string',description:'YYYY-MM-DD 或 all'},to:{type:'string',description:'YYYY-MM-DD，含截止日'},
      terms:words,exclude:words,sources:{type:'array',minItems:1,maxItems:sources.length,items:{type:'string',enum:sources}},
    }},
  }};
}
export function parseLifePlan(raw:string,request:LifeRequest):LifePlan{
  const invalid=():never=>{throw new QueryPlanError();};
  if(typeof raw!=='string'||raw.length>4096) invalid();
  let value;
  try{value=JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'));}catch{return invalid();}
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['from','to','terms','exclude','sources'].includes(k))) invalid();
  const words=(a:unknown)=>{
    if(!Array.isArray(a)||a.length>12) return invalid();
    return [...new Set(a.map(w=>{
      if(typeof w!=='string'||/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(w)) return invalid();
      const t=w.normalize('NFKC').trim();
      if(!t||t.length>32) return invalid();
      return t;
    }))];
  };
  const terms=words(value.terms),exclude=words(value.exclude===undefined?[]:value.exclude);
  const sources:LifeSource[]=value.sources;
  if(!Array.isArray(sources)||!sources.some(s=>s!=='ledger')||sources.some(s=>!request.sources.includes(s))
    ||new Set(sources).size!==sources.length||(!terms.length&&value.from==='all')) invalid();
  const [{from,to}]=parseQueries(JSON.stringify({queries:[{from:value.from,to:value.to,types:['expense'],where:[],limit:1}]}),request.today);
  return {from,to,terms,...(exclude.length?{exclude}:{}),sources};
}
