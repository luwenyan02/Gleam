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
import {assertAgentTurn,turnScope} from '../src/core/agentTurn';
it('历史只保留最小元数据，不能恢复授权或向模型传入决定',()=>{
 const turn={id:'test-1',v:1,state:'partial',scope:'report'};
 expect(()=>assertAgentTurn(turn)).not.toThrow();
 for(const bad of [{grant:true},{state:'approved'},{scope:'commit'},{records:[]},{id:1}]){
   expect(()=>assertAgentTurn({...turn,...bad})).toThrow();
 }
 for(const text of ['看看我有多少未完成心愿','把这本书加入心愿清单','把这件事记为完成'])expect(turnScope(text)).toBe('agent');
});
