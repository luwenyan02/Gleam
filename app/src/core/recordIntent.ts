// 只识别本人对已有记录的查询意图。具体项目及相近说法由模型规划，不维护活动词典。
const source=/拾光(?:app|应用|软件)?(?:里|中|内|的|上|记录|数据)|^(?:请|帮我)?查拾光/i;
const period=/最近|过去|上次|以前|之前|近[半\d一二三四五六七八九十两]|(?:今|昨|前)天|(?:本|上|这|去|今|前)(?:个)?(?:月|周|季度|年)|(?:\d{1,4}|半)(?:天|周|月|年)/;
const action=/查|找|看[看下]|看一[看下]|搜|统计|算[算下]|分析|盘点|复盘|回顾|对比|比较|汇总|总结|梳理|列出|数一数/;
const measure=/数据|记录|次数|几次|频[率繁]|几[天次趟回场]|多少[天次趟回场]|间隔|多不多|多久|哪天|哪些|什么时候|趋势|统计|变化|明细/;
const metricQuestion=/几[次天趟回场]|多少[天次趟回场]|多频繁|多不多|多久一[次回]|上次.+(?:哪天|什么时候)/;
const unrelated=[
  /怎么|如何|怎样|为什么|帮我写|方法|建议|方案|模板|计划|预测|未来|接下来|明年|下个月|写[一篇份个段]|创建|添加|设置|删除|修改|清空/,
  /全国|行业|人均|新闻|比赛结果|排行榜|(?:队|公司|企业|我国|中国|全球)(?:的|最近|过去|这|近|今年|去年)/,
  /文件|表格|上传|导出|导入|附件|截图|第三方|手机里的?|手机上/,
  /我(?:的)?(?:孩子|小孩|儿子|女儿|同事|朋友|父母)|(?:朋友|同事|同学|父母|老婆|老公|别人|他人|客户|公司|[他她]们?)的?(?:最近|过去|上次|今年|去年|这|近|的|于)/,
  /我(?:昨天|今天|刚刚|刚才|之前)?(?:看了|查了|分析了|统计了)/,
];
export const recordClarification='想查拾光里的哪项活动？说出项目或常用分类就可以，我会查相关账单、习惯打卡和日记提及。';
export function sourceCorrection(text:string){
  const match=/拾光(?:app|应用|软件)?/i.exec(text);
  if(!match || !source.test(text)) return false;
  const before=text.slice(0,match.index),after=text.slice(match.index+match[0].length);
  return /^(?:我[说指问]的?是?|是|就|用|从|在|查|看|找|搜|指的是|请|帮我|你|再|一下|,)*$/.test(before)
    && /^(?:中|里|上|内|面|边|的|记录|数据|那些|已有|保存|找|查|看|搜|用|一下|下|啊|呀|呢|吧|嘛|哦|。|!|,|\?)*$/.test(after);
}

export function personalRecords(text:string){
  if(unrelated.some(rule=>rule.test(text))) return false;
  if(source.test(text) && (action.test(text)||sourceCorrection(text))) return true;
  const subject=text.replace(/帮我|给我|为我|替我/g,'');
  const personal=/我|本人|自己/.test(subject), scoped=period.test(text);
  if(!personal && !scoped) return false;
  // 时间范围 + 开放主题 + 数据名词也是完整的检索请求，不能把普通叙述当作请求。
  if(scoped && /^(?:我(?:的)?|在拾光(?:里|中)?)?(?:最?近|过去|上个?|本|这|今|去|前)[一二三四五六七八九十两半0-9]*个?(?:天|周|月|季度|年)的?[^,。!?]{2,32}(?:数据|记录|次数|频率)[?。!]*$/.test(text)) return true;
  if(action.test(text) && (measure.test(text)||scoped && /复盘|盘点|回顾|汇总|情况|状况|表现|规律/.test(text))) return true;
  // 区分“这几天”“过几天”等日常陈述与询问历史频次。
  const question=text.replace(/(?:最近|过|这|那|前|后)几天/g,'');
  return metricQuestion.test(question) && (!/[,。!]/.test(question)||/\?|吗|呢/.test(question));
}
