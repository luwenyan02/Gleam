import type { EntryType, LifeChatMessage } from './types';

export interface LedgerLookupPlan {
  keyword: string;
  from: number;
  to: number;
  type: EntryType | 'all';
}

const months = ['一','二','三','四','五','六','七','八','九','十','十一','十二'];
const period = /(?:(?:\d{4}年|今年|去年|前年)?(?:1[0-2]|0?[1-9])月份?|\d{4}[-/](?:1[0-2]|0?[1-9])|本月|这(?:个)?月|当月|上上?个?月|去年|今年|前年|\d{4}年|今天|昨天|前天|(?:最近|过去|近)(?:\d{1,3}天|\d{1,2}个月))/;
const fee = /(?:费|租金|房租|水电|物业|月供|房贷|车贷|保险|社保|公积金|罚款|税款|学杂费|燃气|供暖|取暖|暖气)$/;
const nonLookup = /不要|别查|别看|不用查|禁止|不允许|不想|怎么查|怎么交|怎样|如何|能否查询到|翻译|润色|改写|举例|设计|代码|文案|脚本|提示词|这句话|解释|教程|攻略|标准|政策|缴费时间|提醒|预测|计划|明年|下个月|假设|如果|打算|别人|朋友|同事|同学|老婆|老公|父母|小孩|他[们的]|她[们的]|^(?:他|她)|天气|气温|新闻|联网|上网|行情/;

function range(time: string, now: number) {
  const date = new Date(now);
  const y = date.getFullYear(), m = date.getMonth(), d = date.getDate();
  const day = (offset: number) => new Date(y,m,d+offset).getTime();
  const end = day(1);
  const month = (year: number, index: number) => ({
    from:new Date(year,index,1).getTime(), to:Math.min(end,new Date(year,index+1,1).getTime()),
  });
  if (!time) return {from:new Date(y,m-11,1).getTime(),to:end};
  if (/^(?:今天|昨天|前天)$/.test(time)) {
    const offset = -['今天','昨天','前天'].indexOf(time);
    return {from:day(offset),to:day(offset+1)};
  }
  const window = /(\d+)(天|个月)/.exec(time);
  if (window) {
    const n = Number(window[1]);
    if (n < 1 || n > (window[2] === '天' ? 366 : 12)) return;
    return {from:window[2] === '天' ? day(1-n) : new Date(y,m-n+1,1).getTime(),to:end};
  }
  if (/^上/.test(time)) return month(y,m-(time.startsWith('上上') ? 2 : 1));
  if (/^(?:这|当|本)/.test(time)) return month(y,m);
  const named = /^(\d{4}|去年|前年|今年)/.exec(time)?.[1];
  const year = named === '去年' ? y-1 : named === '前年' ? y-2 : named === '今年' ? y : Number(named ?? y);
  if (year < 1900 || year > y) return;
  const number = /(?:^|年|[-/])(\d{1,2})(?:月(?:份)?|$)/.exec(time);
  if (!number) return {from:new Date(year,0,1).getTime(),to:Math.min(end,new Date(year+1,0,1).getTime())};
  const index = Number(number[1])-1;
  return month(!named && index>m ? y-1 : year,index);
}

/** 明确的流水检索走本机。主语、范围、问题类型不清楚时不授予明细读取权。 */
function parse(question: string, now: number, last?: LedgerLookupPlan): LedgerLookupPlan | undefined {
  if (question.length > 160 || /[\n;]/.test(question)) return;
  const text = question.normalize('NFKC').replace(/\s/g,'').replace(/[。?！!啊呀吧]+$/,'')
    .replace(/(十一|十二|[一二三四五六七八九十])(?=个?月)/g,(_,s:string)=>String(months.indexOf(s)+1))
    .replace('两个月','2个月');
  if (nonLookup.test(text) || /[;；\n]|[「“"](?:我|查|帮)/.test(text)) return;
  const request = text.replace(/^(?:(?:那(?:么)?|再|请你|请问|请|给我|帮我|帮忙|麻烦你|麻烦|能否|能不能|可以|你能|我想知道|我想查|我想看|我想问)[,，]?){0,6}/,'');
  const scoped = request.replace(/^(?:在|从)?(?:我的?)?(?:拾光的?)?(?:账本|账单|记账记录)(?:里面|里|中)(?:帮我)?/,'');
  const lookup = /^(?:查询|查看|看看|看一看|找找|搜搜|查查|查一查|查|看|找|搜索|搜|核对|确认|统计)(?:一下|下)?/.exec(scoped);
  let subject = scoped.slice(lookup?.[0].length ?? 0).replace(/^(?:我的?|本人|在|拾光|账本里?|账单里|记账记录里|的|中|里|,){0,8}/,'');
  const time = period.exec(subject)?.[0];
  if (time) {
    const first = subject.indexOf(time);
    if (first > 0 && !/^(?:有没[有]?|是否|有|交过|交了|缴过|付过|付了|有没有交过|有没有交|交|缴纳|缴|查下)$/.test(subject.slice(0,first))) return;
    subject = subject.replace(time,'');
    if (period.test(subject) || /^[至到~]/.test(subject)) return;
  }
  const dates = time || !last ? range(time ?? '',now) : {from:last.from,to:last.to};
  if (!dates || dates.from>=dates.to) return;
  const day = /^(\d{1,2})[日号]/.exec(subject);
  if (day) {
    if (!time || !time.includes('月')) return;
    const date = new Date(dates.from);
    dates.from = date.setDate(Number(day[1]));
    if (date.getDate()!==Number(day[1]) || dates.from>=dates.to) return;
    dates.to = date.setDate(date.getDate()+1);
    subject = subject.slice(day[0].length);
  }
  subject = subject.replace(/^[,的]*(?:我(?:的)?|本人)?[,的]*/,'').replace(/[吗呢嘛没呀啊?。]+$/,'');
  if (last && ((time && !subject) || /^(?:是)?(?:哪天|几号|多少钱|几笔|具体哪天|哪天交的|交了多少|具体多少钱|有哪些记录)$/.test(subject))) {
    return {...last,...dates};
  }
  const dateQuery = /(?:是)?(?:哪天|什么时候|几号)(?:交|缴|付|支付|买|扣款|到账)(?:了|的)?$/;
  const payment = /^(?:有没有|有没|有|是否|是不是|曾经|已经|之前|还|我)?(?:交纳|缴纳|缴交|支付|交(?!通|易)|缴|付|扣|买|消费|收到|收取|到账|领到|发放)(?:了|过|了没|没)?/;
  const endPayment = /(?:我的?|已经|有)?(?:交|缴|付|支付|缴纳|扣|买|收到|到账|发|还)(?:过|了|过了|了没|了没有|没|没交|没缴)?(?:多少(?:钱|元)?|几次|几笔)?$/;
  const record = /(?:消费|支付|付款|支出|收入|转账|借贷|缴费|交易|扣款|记账|收款)?(?:的)?(?:明细|记录|账单|流水)$/;
  const money = /(?:花了?|用了|消费了?|支出了?|共计|一共|总共|付了|交了|是|多少钱)(?:多少(?:钱|元)?|几次|几笔)?$/;
  const transfer = /转账|转给|转了/.test(subject);
  const type = transfer ? 'transfer' : /收入|收到|领到|到账|收款|工资|奖金|薪水|发放/.test(subject) ? 'income'
    : /借贷|借出|借入/.test(subject) ? 'loan'
    : payment.test(subject) || endPayment.test(subject) || money.test(subject) || /支出|消费|交费|缴费|付款/.test(subject) ? 'expense' : 'all';
  const hasRecord = record.test(subject);
  const specific = payment.test(subject) || endPayment.test(subject) || money.test(subject) || dateQuery.test(subject) || transfer;
  const asks = !!lookup || /有没|是否|有交|有缴|有付|有收|几笔|几次|多少|没$|哪天|几号|什么时候|(?:过|了|费|房租|账单|记录|流水|明细)吗$/.test(text);
  const keyword = subject.replace(record,'').replace(/(?:的)?(?:消费|支出|收入|转账|借贷|借入|借出|缴费|付款|扣款|交易)$/,'')
    .replace(dateQuery,'').replace(/(?:的)?(?:一共|共计|总共)?(?:是|花了?|用了|付了?|交了?|缴了?|扣了?|消费了?|支出了?)?(?:多少(?:钱|元)?|几笔|几次)$/,'')
    .replace(endPayment,'').replace(/^(?:有没[有]?|有|是否|是不是|曾经|已经|之前|还|我|关于|包含|有关|在|的|给|转给|向|收入|支出|转账|商家|备注|分类|标签){0,7}/,'')
    .replace(payment,'').replace(/^(?:一笔|过|了|给|在|的|关于|向)+/,'')
    .replace(/(?:相关|有关|这一项|的|钱|我|已|是否|有没有|一共|总共|共|了)+$/,'').replace(/[「」“”"《》]/g,'');
  if (!keyword || keyword.length>40 || /[,:;，。？?]|[#<>]|怎么|有没有|是不是|分析|哪些|明细|趋势|汇总|情况|查看|帮我|查一|记录|^我|^他|^她|(?:月|年|日)\d/.test(keyword)
      || /^(?:账单|账本|消费|支出|收入|费用|花销|开销|花费|收支|财务|生活|购物记录|缴费|支付|交易|余额|记账|收款|多少|总|都|总共|所有|全部|多少笔|几笔)$/.test(keyword)) return;
  const follow = !!last && /^那/.test(text) && fee.test(keyword);
  const financial = specific || fee.test(keyword) || /账单|流水|交易(?!所)|消费|支出|收入|转账|借贷|付款|扣款|缴费|支付|收款|记账|账本/.test(text);
  if (!follow && (!asks || !financial || (!specific && !hasRecord && !fee.test(keyword) && !/账本|账单|记账|流水/.test(text)))) return;
  // “帮我”只是礼貌前缀，不能借此把第三方问题当成本人的交易。没有时段时要有明确本人或账本限定。
  if (!time && !last && !/^(?:我的?|本人)|账本|账单|记账|流水/.test(request.slice(lookup?.[0].length ?? 0))) return;
  // “交”也可以指交作业等非账务动作，不能单凭这个字读取账本。
  if (/交(?!易|通)/.test(subject) && !fee.test(keyword) && !/付款|支付|转账|账本|账单|支出|交易|记账|钱|款/.test(text)) return;
  return {...dates,keyword,type:fee.test(keyword) && type==='all' ? 'expense' : type};
}

/** 仅可承接紧邻的已完成本机查询，换话题或会话即中断。历史文字本身不能触发读取。 */
export function planLedgerLookup(messages: readonly LifeChatMessage[], now = Date.now()): LedgerLookupPlan | undefined {
  const question = messages.at(-1);
  if (question?.role !== 'user' || question.photos?.length || question.photoRefs?.length) return;
  let start = messages.length-1;
  while (start>=2 && messages[start-1].role==='assistant' && messages[start-1].localLedger &&
         messages[start-2].role==='user' && messages[start-2].localLedger && !messages[start-2].unanswered) start-=2;
  let last: LedgerLookupPlan | undefined;
  for (let i=start;i<messages.length-1;i+=2) {
    last=parse(messages[i].content,messages[i+1].repliedAt ?? now,last);
  }
  return parse(question.content,now,last);
}
