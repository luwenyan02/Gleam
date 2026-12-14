import { noSend } from './ledgerPlan';

export function declineTask(original:string){
  const text=original.normalize('NFKC').replace(/\s+/g,'');
  return noSend.test(text)||/(?:不(?:要|用|准|必|允许|想)?|先不|请勿|别|禁止|无需)(?:再|去|帮我|给我|向|把)*(?:查|翻|找|读|用|访问|分析|连接)|翻译|虚构|举例|写代码|换个话题|换话题|(?:朋友|同事|别人|他人)的(?:账|数据|记录)/.test(text);
}

/** 快捷入口只根据任务形态分流。不从用词授予权限，也不在这里枚举活动、商家或提供方。 */
export function taskIntent(original:string,extensions:boolean){
  const text=original.normalize('NFKC').replace(/\s+/g,'');
  if(declineTask(text))return false;
  const planning=/安排|计划一下|规划|哪[些家个天].{0,12}合适|附近|怎么去|路线|顺路|有空/.test(text);
  const scoped=/最近|过去|近[半两一二三四五六七八九十0-9]|(?:本|上|这|去|今|前)个?(?:月|周|季度|年)/.test(text);
  const personal=scoped||/我|拾光|心愿|打卡|日记|习惯|清单|记忆|收藏|账本|账单|体验/.test(text);
  const frequency=/坚持|做过|参加|体验过|打卡|习惯|哪几天|几天|频率|次数|活动|做了哪些|做了什么|时间投入|花的时间/.test(text)||scoped&&/数据/.test(text)&&!/账单|财务|收入|消费数据|支出数据/.test(text);
  const cost=/花了|开销|花费|费用|消费|支出|多少钱|收支|时间.{0,4}钱|钱.{0,4}时间/.test(text);
  const request=/能否|麻烦|帮我|请|查|找|规划|安排|推荐|想看|多少|哪[些个本家天件]|吗[。!]*$|什么时候|分析|总结|比较|对比|统计|盘点|回顾|列出|[?？]/.test(text);
  return request && ((extensions && (planning || /帮我|查|找|推荐|比较|对比|规划|分析|工具|技能/.test(text)))
    || (personal && (planning && /心愿|收藏|习惯|日记|拾光|打卡|附近|我的安排/.test(text)
    || frequency && (cost || /坚持|哪些习惯|打卡情况/.test(text))))
    || /综合任务|多个来源|跨来源|结合.{1,30}(分析|对比|建议|安排|判断)|先.{1,24}(再|然后).{1,16}(查|比较|推荐|规划|看)/.test(text));
}
export const saveAsSkill= /^(?:帮我|请|能不能|以后)*(?:把.{0,25})?(?:存为|存成|保存为|保存成|做成|创建|新建|生成)(?:一个|一项)?(?:个人)?(?:技能|skill)|^以后(?:都)?(?:照|按)这[个套种样]/i;
export const actionRequest=/^(?!.*(?:已经|刚才|昨天).{0,50}(?:清单|安排|心愿|行程)了[。!！]*$)(?!.*(?:不要|不用|别|如何|怎么|假设|举例|翻译|查一下|查查|有哪些|多少|哪些|了吗|是否|是什么|记录里|未完成心愿|已完成心愿)).*(?:(?:标记为|记为|记作|记成|标成|标为|勾选)(?:已)?完成|(?:加入|加到|放进|存入)(?:我的)?心愿清单|(?:挂上|挂到|关联到(?!了)|绑定到)|保存(?:为)?(?:安排|行程)|(?:记下|记个|新建|创建|新增|完成)(?:一个|一条)?心愿)/;
