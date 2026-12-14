import {it,expect} from 'vitest';
import {lifePointer} from '../src/core/lifeSearchPlan';
it('隔轮引用顺序与来源，不按话题词路由',()=>{
 expect(lifePointer('刚才第一项花了多少钱？')).toMatchObject({ordinal:1,linked:true});
 expect(lifePointer('之前的第二条心愿呢？')).toMatchObject({ordinal:2,sources:['wish']});
 expect(lifePointer('第一项')).toMatchObject({ordinal:1});
 expect(lifePointer('把第一项删除')).toBeUndefined();
 expect(lifePointer('今年第一次见到')).toBeUndefined();
 expect(lifePointer('第三项怎么写代码')).toBeUndefined();
});
import {actionRequest} from '../src/core/taskIntent';
it('代办识别不拦截查询未完成心愿',()=>{
  for(const text of ['看看我有多少未完成心愿','已完成心愿的支出','哪些账单关联到了心愿','这个月我完成心愿了吗？'])expect(actionRequest.test(text)).toBe(false);
  for(const text of ['把这本书加入心愿清单','把这件事记为完成','帮我把午餐关联到心愿'])expect(actionRequest.test(text)).toBe(true);
});
