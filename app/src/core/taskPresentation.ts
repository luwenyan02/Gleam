import type {TaskAnswer} from './repo/taskAgent';

/** 只用于界面展示。请求、授权核对原文和模型输入仍使用原始数据。 */
const incomplete = Symbol('incomplete');

// 支持该接口的浏览器直接使用数字原文，防止长编号被舍入或改写成科学计数。
function parse(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' ? context?.source ?? String(value) : value);
}

function decode(input: string): unknown {
  const text = input.trim().replace(/^(?:(?:查询|执行|工具|返回|检索)?(?:结果|数据|资料|内容)(?:如下)?|results?|data)\s*(?:[：:]\s*|\n)(?=\s*(?:[\[{]|```|~~~))/i, '').trim();
  const fence = /^(```|~~~)(?:json)?/i.exec(text);
  let body = text;
  if (fence) {
    if (!text.endsWith(fence[1])) return fence[0].length > 3 ? incomplete : text;
    body = text.slice(fence[0].length, -3).trim();
  }
  if (!/^(?:[\[{"]|(?:true|false|null)$)/.test(body)) return text;
  try {
    return parse(body);
  } catch {
    // 某些服务返回多段文字，每段都是独立的 JSON。
    const lines = body.split('\n').filter(line => line.trim());
    if (lines.length > 1 && lines.every(line => /^\s*[\[{]/.test(line))) {
      try { return lines.map(parse); } catch { /* 以下区分截断与正文 */ }
    }
    if (/^(?:\{\s*"|\[\s*[\[{"])/.test(body)) return incomplete;
    return text;
  }
}

// 未协商的模型标记既不是正文也不是可执行协议，禁止交给展示层。
export const hasProtocolMarkup=(text:string)=>/<\s*\/?(?:[|｜][a-z0-9_ -]+[|｜]|tool[_-]?calls?\b|function[_-]?calls?\b|invoke\s+name\s*=)/i.test(text);

export function isStructuredReply(text: string): boolean {
  if(hasProtocolMarkup(text))return true;
  const result = decode(text);
  if (typeof result !== 'string') return true;
  return result !== text.trim() && typeof decode(result) !== 'string';
}

function plain(text: string): string {
  return text.replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/[<>\[\]`]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0xfee0))
    .trim();
}

function describe(value: unknown, depth: number): string {
  if (depth > 6) return '…（层级过深，已省略）';
  if (value === incomplete) return '结构化结果不完整，无法展开。';
  if (value == null) return '未提供';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'string') {
    if (/^\s*(?:[\[{]|```|~~~)/.test(value)) {
      const embedded = decode(value);
      if (typeof embedded !== 'string') return describe(embedded, depth + 1);
    }
    return plain(value) || '未提供';
  }
  // 缩进只区分父子节点，避免窄屏上的深层内容只剩很小的可用宽度。
  const indent = '  '.repeat(Math.min(depth, 3));
  const lines: string[] = [];
  if (Array.isArray(value)) {
    if (!value.length) return '暂无条目';
    const items = value.map(item => describe(item, depth + 1));
    const row = items.join('、');
    if (row.length <= 48 && !row.includes('\n') && !value.some(Array.isArray)) return row;
    items.forEach((item, i) => lines.push(item.startsWith('\n') ? `第 ${i + 1} 项${item}` : '• ' + item));
  } else {
    for (const [key, child] of Object.entries(value)) {
      const label = plain(key).replace(/\s+/g, ' ') || '未命名字段';
      const detail = describe(child, depth + 1);
      lines.push(label + (detail.startsWith('\n') ? '' : '　') + detail);
    }
    if (!lines.length) return '暂无内容';
  }
  return '\n' + indent + lines.join('\n' + indent);
}

export function readableResult(text: string, maxChars = 16_000): string {
  const limit = Math.max(0, Math.floor(maxChars));
  const result = describe(decode(text), 0).trim();
  if (result.length <= limit) return result;
  const note = '…（已省略部分内容）';
  if (limit < note.length) return limit ? '…' : '';
  let end = limit - note.length;
  const lastLine = result.lastIndexOf('\n', end);
  if (lastLine > end / 2) end = lastLine;
  // 不能把长编号或金额的前几位误作完整数值。
  if (/\d/.test(result[end])) {
    while (end > 0 && /[\d.,+-]/.test(result[end - 1])) end--;
  }
  const head = result.slice(0, end).replace(/[\ud800-\udbff]$/, '').trimEnd();
  return head + note;
}

/** 页面与回指索引共用同一份可见节选，展开区不作为默认清单。 */
export function taskPreview(task:Pick<TaskAnswer,'showResults'|'sources'|'records'>){
  if(task.showResults&&task.sources.length===1&&!task.records.some(r=>r.ledger||r.life))
    return readableResult(task.sources[0].text,220);
}
