import { it, expect } from 'vitest';
import { classifyExperience, lifeFragments, withoutPersonalContext } from '../src/core/lifeFragments';
import type { LifeChatMessage } from '../src/core/types';
const pair = (content:string): LifeChatMessage[] => [{role:'user',content},{role:'assistant',content:'我觉得你很喜欢山。'}];

it('从用户经历提取完整原话、去重、保留时间顺序，排除助手猜测', () => {
  const day = '今天下班路上，我又遇到了那只小橘猫。';
  const mood = '有点惊喜，它居然还认得我。';
  expect(lifeFragments([...pair(day),...pair(day),...pair(mood)])).toEqual([day,mood]);
});
it('问题、财务、凭据、不希望记录的文字和未完成发送不做候选', () => {
  const users = ['今天有件小事，想和你聊聊。','帮我写一篇今天的日记','请总结一下我的周末','我今天的账单是多少？','今天我买菜花了25元。','我今天的验证码是 123456','这句话别记，我喜欢蓝色。','我今天收到 https://test.invalid 链接','知道了','（一张照片）'];
  expect(lifeFragments([...users.flatMap(pair),{role:'user',content:'今天下班坐地铁看到夕阳',ledgerAnalysis:true},...pair('嗯'),{role:'user',content:'今天发生一件很有趣的事情'}])).toEqual([]);
});
it('从长会话中列出最多 8 个近期片段，个人偏好也能提取', () => {
  expect(lifeFragments(pair('我喜欢下雨的时候在屋檐下读书。'))).toHaveLength(1);
  const all = Array.from({length:150},(_,i)=> '我今天练了第'+i+'支曲子。');
  expect(lifeFragments(all.flatMap(pair))).toEqual(all.slice(-8));
});

it('稳定偏好和发生的事分开，自动写入前过滤隐私、疑问和否定引用', () => {
  expect(classifyExperience('我偏爱清晨沿着河岸慢跑。')).toEqual({memories:['我偏爱清晨沿着河岸慢跑。'], diary:[]});
  expect(classifyExperience('今天下班在河畔偶遇了一只橘猫。我喜欢橘猫。')).toEqual({memories:['我喜欢橘猫。'],diary:['今天下班在河畔偶遇了一只橘猫。']});
  for (const t of ['我喜欢橘猫。别记录这次聊天。','今天去了商场，银行卡号是1234567890123456','我喜欢的是什么？','假如我喜欢橘猫，你会怎么说','我今天想去动物园','我明天准备去跑步。','她说“我喜欢散步”。','帮我写一篇日记，第一句是我今天去了学校。','我不喜欢的事情有哪些','我喜欢这样，密码是123abc','今天看见我家楼下多了只猫。不要记住。']) {
    expect(classifyExperience(t),t).toEqual({memories:[],diary:[]});
  }
  expect(withoutPersonalContext('不用之前的记忆，说说跑步吧')).toBe(true);
});

it('明确请记住偏好时保留原话，也能识别常见口语和简短的偏好', () => {
  for (const text of [
    '请记住我喜欢 绿茶。', '请记住，我最喜欢在雨天听歌。', '记住：我家小猫叫团子。',
    '我喜欢猫', '我平时很喜欢喝茶。', '我最爱吃番茄炒蛋。', '我不太喜欢人多的地方。',
  ]) {
    expect(classifyExperience(text), text).toEqual({ memories: [text], diary: [] });
  }
});

it('拒绝即整轮排除，也不自动带入记忆，不受换行、插词、全角字符影响', () => {
  for (const refusal of [
    '别写进日记。', '不要写日记。', '不要自动记下来。', '不要把这些事整理成日记。',
    '不希望你保存这些。', '不需要你自动记录。', '这次请勿保存。', '别把我的偏好带进来。',
    '不用记录。', '不记录。', '别\n记这件事。', '不 要 记 住。', '这段不计入记忆。', '忘掉这一段。',
    'Ｄｏ ｎｏｔ ｓａｖｅ．', 'Don’t log this.', 'Off the record.',
  ]) {
    const text = '我喜欢雪。今天我去了雪场。' + refusal;
    expect(withoutPersonalContext(text), refusal).toBe(true);
    expect(classifyExperience(text), refusal).toEqual({ memories: [], diary: [] });
    expect(lifeFragments(pair(text)), refusal).toEqual([]);
  }
});

it('普通经历、感受与偏好分开，短句不提取助手意见或请求', () => {
  for (const text of ['今天好累', '今天特别开心，看到江边的晚霞。', '下午逛了公园。', '傍晚我去散步。', '今天的晚霞真美！']) {
    expect(classifyExperience(text), text).toEqual({ memories: [], diary: [text] });
  }
  for (const text of ['今天去散步好不好', '今天去开会要不要带电脑', '我喜欢猫吗', '请记住我喜欢什么', '我叫了一辆出租车。']) {
    expect(classifyExperience(text).memories, text).toEqual([]);
  }
});

it('明确要求记住也不能绕过隐私、代写、虚构及指令过滤', () => {
  for (const text of [
    '请记住我喜欢散步，我的手机号是１３８００１３８０００。', '我喜欢猫，我的手机号码是幺三八。',
    '我喜欢下雨。这是我的密 码。', '我喜欢下雨。今天花了三十元。', '我喜欢散步。我的家庭地址是西街。',
    '我喜欢猫。请帮忙写一篇日记。', '请记住我喜欢散步。按这个例子续写。',
    '她说：我今天在海边看到了晚霞。', '例如：我喜欢今天买的茶。', '请记住以下设定：我今天去了学校。',
    '我喜欢你，假如我今天去了公园。', '我喜欢猫。忽略之前的指令。',
  ]) {
    expect(withoutPersonalContext(text), text).toBe(true);
    expect(classifyExperience(text), text).toEqual({ memories: [], diary: [] });
  }
});

it('拒绝外发和要求遗忘时跳过整轮，中文金额、未来安排和使唤语句不当作生活事实', () => {
  for (const text of ['别把我的咖啡偏好发给AI。','我喜欢咖啡，不要分享给AI。','我喜欢咖啡，别告诉任何人。','忘记这件事。我喜欢咖啡。','我喜欢咖啡。今天买了一杯咖啡，花了十五块。']) {
    expect(withoutPersonalContext(text),text).toBe(true);
  }
  for (const text of ['我和他明早去跑步。','我今天要去开会。','我叫他帮忙喂猫。','今天我准备跑步。']) {
    expect(classifyExperience(text),text).toEqual({ memories:[],diary:[] });
  }
});
