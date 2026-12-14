import { describe, expect, it } from 'vitest';
import { isStructuredReply, readableResult } from '../src/core/taskPresentation';

describe('任务依据的纯文本预览', () => {
  it('按层级展示嵌套对象和列表，保留数字、零、布尔值和空值', () => {
    const result = readableResult(JSON.stringify({
      主题: '模拟展览', 方向: ['研究', '应用'], 场地: [{ 名称: '甲馆', 名额: 0 }, { 名称: '乙馆', 费用: -25.5 }],
      开放: false, 免费: true, 说明: null, 其他: [], 备注: {},
    }));
    for (const part of ['主题', '模拟展览', '研究', '应用', '甲馆', '名额', '0', '乙馆', '-25.5', '否', '是', '未提供']) {
      expect(result).toContain(part);
    }
    expect(result).toMatch(/甲馆[\s\S]+\n[^\n]*乙馆/);
    expect(result).not.toMatch(/[{}[\]"]|object Object|undefined/);
  });

  it('兼容纯文字、字符串内的 JSON、代码块和多条纯 JSON 消息', () => {
    expect(readableResult('早上 9:00\r\n凭票入场')).toBe('早上 9:00\n凭票入场');
    expect(readableResult('  ')).toContain('未提供');
    const data = '{"详情":{"余量":12}}';
    for (const input of [JSON.stringify(data), JSON.stringify({ data }), '```json\n'+data+'\n```', data+'\n'+data]) {
      const text = readableResult(input);
      expect(text).toContain('余量');
      expect(text).toContain('12');
      expect(text).not.toMatch(/[{}"]/);
    }
    expect(readableResult('{"编号":9876543210123456789}')).toContain('9876543210123456789');
    expect(readableResult('{"项目":[{"名称":"甲"')).not.toMatch(/[{}"]/);
  });

  it('保留分组、换行和数值边界，过长的记录以完整字段为先', () => {
    const groups = readableResult('[[1,2],[3,4]]');
    expect(groups).toContain('1、2');
    expect(groups).toContain('3、4');
    expect(groups).toContain('\n');
    const result = readableResult('{"地点":"甲地","编号":1234567890123456789}', 25);
    expect(result).toContain('甲地');
    expect(result).not.toContain('12345');
  });

  it('来源名称和值均不能插入控制字符、HTML 或可点击链接', () => {
    const text = readableResult(JSON.stringify({
      '名\u202e称\n': '<b>[点我](https://demo.invalid)</b>\u0000\u2066',
      constructor: { ok: true }, emoji: '👩‍💻',
    }));
    expect(text).not.toMatch(/[<>\u0000\u202e\u2066]|\]\(/);
    expect(text).toContain('点我');
    expect(text).toContain('👩‍💻');
  });

  it('长内容明确提示省略，微小预算也不切断代理对；深层结构不会溢出', () => {
    const text = JSON.stringify({ 项目: '🌱'.repeat(300) });
    for (const size of [0, 1, 15, 40, 41, 100]) {
      const clipped = readableResult(text, size);
      expect(clipped.length).toBeLessThanOrEqual(size);
      expect(clipped).not.toMatch(/[\ud800-\udfff]/u);
      if (size >= 15) expect(clipped).toContain('省略');
    }
    const deep = '['.repeat(500)+'1'+']'.repeat(500);
    expect(readableResult(deep)).toMatch(/省略|层级/);
  });
});

it('识别未成文的结构化回答，不拦截夹带示例、普通括号或非 JSON 代码的回答', () => {
  for (const input of ['{}', ' [1,2] ', '```JSON\n{"条数":3}\n```', '```\n[]\n```',
    '```json\n{"foo":1', '~~~json\n{"a":1}\n~~~', '{"条目":[{"名称":"甲"',  '{"a":1}\n{"a":2}', JSON.stringify('{"a":1}')]) {
    expect(isStructuredReply(input), input).toBe(true);
  }
  for (const input of ['普通说明', '[周末] 博物馆开放', '[1] 资料来源', '如 {"a":1}', '```js\nfoo()\n```', '2026', '']) {
    expect(isStructuredReply(input), input).toBe(false);
  }
});

it('带引导语的 JSON 结果仍按字段展示，不能作为总结交付',()=>{
  for(const text of ['查询结果如下：\n{"地点":"云港"}','结果如下\n```json\n{"地点":"云港"}\n```','返回数据：{"地点":"云港"}']){
    expect(isStructuredReply(text)).toBe(true);
    expect(readableResult(text)).toContain('云港');
    expect(readableResult(text)).not.toMatch(/[{}"]/);
  }
});
