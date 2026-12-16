import {checkAmounts} from '../src/core/repo/agentFacts';
import 'fake-indexeddb/auto';
import {beforeEach, it, expect, vi} from 'vitest';
import {recentChatContext} from '../src/core/lifeChatContext';
import {continueLifeChat} from '../src/core/repo/lifeAiRepo';
import {requestAiChat} from '../src/core/repo/aiRepo';
import {db} from '../src/core/db';
import {setSetting} from '../src/core/repo/settingsRepo';

vi.mock('../src/core/repo/aiRepo',()=>({requestAiChat:vi.fn(async()=> '普通答复')}));
const destination={model:'test',baseUrl:'https://example.invalid/v1'};
beforeEach(async()=>{
  vi.clearAllMocks();
  await db.delete();await db.open();
  await setSetting('life.aiEnabled',true);
});
it.each(['只在本机，不要外发。我添加了哪些skill','不要外发。把这句话换个说法。','仅本机，保护这个消息'])('隐私否决对所有问法生效 %s',async content=>{
  await expect(continueLifeChat({messages:[{role:'user',content}],body:'',onDelta:()=>{},expectedDestination:destination})).rejects.toThrow(/本机/);
  expect(requestAiChat).not.toHaveBeenCalled();
});
it('旧财务文字、未答复和拒绝外发的历史在普通续聊中隔离',()=>{
  for(const privateTurn of [{content:'旧合计',ledgerAnalysis:true},{content:'仅本机，保留草稿'},{content:'未发送问题',unanswered:true}]){
    const current={role:'user',content:'新话题'} as const;
    expect(recentChatContext([{role:'user',content:'旧目标'},{role:'assistant',...privateTurn},current])).toEqual([current]);
  }
});

it('金额校验按分处理正负、千位与已确认的查询依据，阻止小数位和单位错配',()=>{
  const rows=[{label:'核对',local:'',payload:[{expenseFen:143562,adjustmentFen:-520}],verify:async()=>{}}];
  expect(checkAmounts('本期 1,435.62 元，调整 -5.20 元',rows,'',true)).toBe(true);
  for(const answer of ['143562 元','5.20 元','-1435.62 元','1435.629 元','¥14356']){
    expect(checkAmounts(answer,rows,'',true)).toBe(false);
  }
});

it('金额前面的日期和编号不能与金额拼成一个数，也不能借用户原话冒充证据',()=>{
  const rows=[{label:'核对',local:'',payload:[{expenseFen:10550}],verify:async()=>{}}];
  expect(checkAmounts('第3，105.5 元。',rows,'',true)).toBe(true);
  expect(checkAmounts('支出 20 元。',rows,'是不是20元？',true)).toBe(false);
});

it('金额只有数字也按本轮来源校验并补足单位，不能把旧轮次金额当作新结果',async()=>{
  const {verifiedText,recordFacts}=await import('../src/core/repo/agentFacts');
  const record={label:'本机',local:'',payload:[{expenseFen:1047}],verify:async()=>{}};
  const facts=recordFacts('E1',record);
  expect(verifiedText('10.47',facts,[record],'')).toBe('10.47 元');
  expect(verifiedText('10.49',facts,[record],'')).toBeUndefined();
  expect(verifiedText('{{E1.1}}',facts,[record],'')).toBe('10.47 元');
  expect(verifiedText('{{E0.1}}',facts,[record],'')).toBeUndefined();
});

it('引用已携带的相同单位可以合并，列表符号不改变数值，单位冲突仍拒绝',async()=>{
  const {verifiedText,recordFacts}=await import('../src/core/repo/agentFacts');
  const record={label:'本机',local:'',payload:[{expenseFen:140}],verify:async()=>{}};
  const facts=recordFacts('E1',record);
  expect(verifiedText('- {{E1.1}} 元',facts,[record],'')).toBe('- 1.40 元');
  expect(verifiedText('{{E1.1}}天',facts,[record],'')).toBeUndefined();
  expect(verifiedText('-{{E1.1}}',facts,[record],'')).toBeUndefined();
});

it('跨来源时核对打卡天数和金额，不能把另一组的数值移作天数或换单位',async()=>{
  const {verifiedText,recordFacts}=await import('../src/core/repo/agentFacts');
  const habit={label:'打卡',local:'',subjects:['跳绳'],payload:{items:[{name:'跳绳',days:3}]},verify:async()=>{}};
  const expense={label:'账本',local:'',payload:[{expenseFen:500}],verify:async()=>{}};
  const facts=[...recordFacts('E1',habit),...recordFacts('E2',expense)];
  const render=(s:string)=>verifiedText(s,facts,[habit,expense],'');
  expect(render('跳绳 3 天，支出 5 元')).toBeDefined();
  expect(render('跳绳 5 天，支出 5 元')).toBeUndefined();
  expect(render('跳绳 {{E1.1}}，支出 {{E2.1}} 天')).toBeUndefined();
  expect(render('跳绳 {{E1.1}} 天，支出 {{E2.1}} 元')).toBe('跳绳 3 天，支出 5.00 元');
});
