import { describe,expect,it } from 'vitest';
import { parseActionProposal,proposalSchema } from '../src/core/actionProposal';

describe('助手只读代办草稿',()=>{
  it('只描述可见字段，无 ID、原件和执行授权',()=>{
    const fn=proposalSchema.function;
    expect(fn.name).toBe('prepare_action');
    expect(fn.parameters.additionalProperties).toBe(false);
    expect(Object.keys(fn.parameters.properties).sort()).toEqual(['date','kind','note','query','title']);
    const draft={kind:'finish',title:' 山里的书 ',note:' 很安静 ',date:'2024-02-29',query:'书店'};
    expect(parseActionProposal(draft)).toEqual({...draft,title:'山里的书',note:'很安静'});
    expect(parseActionProposal({kind:'link'})).toMatchObject({kind:'link'});
    expect(parseActionProposal({kind:'plan',title:'放空一天',note:'睡到自然醒'})).toMatchObject({title:'放空一天'});
    expect(parseActionProposal({kind:'create',title:'捏陶'})).toMatchObject({title:'捏陶'});
  });
  it('拒绝伪造命令、标识、会话、授权、数组、原始字符串与原型属性',()=>{
    for(const raw of [null,1,[],{},'{"kind":"link"}',{kind:'removePlan'},{kind:'delete'},{kind:'pay'},
      {kind:'link',wishId:1},{kind:'finish',sessionKey:'chat:new'},{kind:'finish',approved:true},
      {kind:'link',bills:[1]},{kind:'finish',query:{}},Object.create({kind:'finish'}),
      JSON.parse('{"kind":"finish","__proto__":{}}')]) {
      expect(()=>parseActionProposal(raw)).toThrow();
    }
  });
  it('只允许有效日期、有限长度的可读文字，不接受换行隐藏的标题',()=>{
    for(const raw of [{kind:'plan',title:' '},{kind:'create',title:'A\nB'},{kind:'finish',date:'2025-02-29'},
      {kind:'finish',note:'A\u202eB'},{kind:'link',query:'A'.repeat(161)},{kind:'finish',note:'A'.repeat(1001)},
      {kind:'plan',title:'试试',note:'A'.repeat(4001)},{kind:'link',date:'11月'}]) {
      expect(()=>parseActionProposal(raw)).toThrow();
    }
  });
});
