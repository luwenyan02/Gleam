/** 单轮任务的有限工具循环。工具只有注册表提供的闭包，不能自行访问网络、数据库或其他会话。 */
export interface ReadTool<T = unknown> {
  name: string;
  description: string;
  label: string;
  /** 只接受必填、枚举范围内的字符串参数。 */
  fields: Record<string, readonly string[]>;
  read: (args: Record<string,string>) => T | Promise<T>;
}

export interface ToolRequest {
  messages: unknown[];
  tools: unknown[];
  signal: AbortSignal;
}
interface AgentOptions {
  messages: unknown[];
  tools: ReadTool[];
  request: (input: ToolRequest) => Promise<unknown>;
  check: () => Promise<void>;
  signal?: AbortSignal;
  onStep?: (message:string) => void;
  timeoutMs?: number;
}
interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
const MAX_CALLS = 6;
const MAX_ROUNDS = 5;
const MAX_CONTEXT = 40_000;

function validateArgs(tool: ReadTool, args: Record<string,string>) {
  const names = Object.keys(tool.fields);
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== names.length
    || names.some(k => !Object.hasOwn(args,k) || !tool.fields[k].includes(args[k]))) {
    throw new Error('工具参数超出本次确认范围，已停止');
  }
  return names;
}

/** 本机可以直接执行指定的只读工具。只有明确列入模型注册表的工具才可被远程调用。 */
export async function runReadTool<T>(tool: ReadTool<T>, args: Record<string,string>,
  signal?: AbortSignal, onStep?: (label:string) => void): Promise<T> {
  signal?.throwIfAborted();
  validateArgs(tool,args);
  onStep?.(tool.label);
  const value = await tool.read(args);
  signal?.throwIfAborted();
  return value;
}

function decode(raw: unknown, registry: Map<string,ReadTool>) {
  const call = raw as ToolCall;
  const f = call?.function;
  const tool = registry.get(f?.name);
  if (call?.type !== 'function' || typeof call.id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(call.id)
    || !tool || typeof f.arguments !== 'string' || f.arguments.length > 512) throw new Error('工具请求无效或未授权');
  let args: Record<string,string>;
  try { args = JSON.parse(f.arguments); } catch { throw new Error('工具参数无效'); }
  const names = validateArgs(tool,args);
  const key = JSON.stringify([tool.name,...names.map(k=>args[k])]);
  return { tool, args, key, call:{id:call.id,type:'function',function:{name:tool.name,arguments:JSON.stringify(args)}} };
}

export async function runToolAgent(opts: AgentOptions): Promise<string | undefined> {
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error('已停止工具调用'));
  if (opts.signal?.aborted) cancel();
  opts.signal?.addEventListener('abort',cancel,{once:true});
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(new Error('分步分析超时，已停止，请缩小范围后重试')),opts.timeoutMs ?? 120_000);
  const stopped = new Promise<never>((_,reject) => {
    signal.addEventListener('abort',() => reject(signal.reason),{once:true});
  });
  const messages = [...opts.messages];
  const registry = new Map(opts.tools.map(t => [t.name,t]));
  const seen = new Set<string>(), ids = new Set<string>();
  const tools = opts.tools.map(tool => ({
    type:'function', function:{ name:tool.name,description:tool.description,parameters:{
      type:'object',additionalProperties:false,required:Object.keys(tool.fields),
      properties:Object.fromEntries(Object.entries(tool.fields).map(([k,values])=>[k,{type:'string',enum:values}])),
    } },
  }));
  const guard = async () => {
    signal.throwIfAborted();
    await Promise.race([opts.check(),stopped]);
    signal.throwIfAborted();
  };
  try {
    if (registry.size !== tools.length) throw new Error('工具注册重复');
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await guard();
      const offered = round === MAX_ROUNDS-1 || ids.size >= MAX_CALLS ? [] : tools;
      if (JSON.stringify([messages,offered]).length > MAX_CONTEXT) throw new Error('汇总内容过长，请缩小分析范围');
      const reply = await Promise.race([opts.request({messages:[...messages],tools:offered,signal}),stopped]) as
        {content?:unknown; tool_calls?:unknown};
      signal.throwIfAborted();
      if (!reply || typeof reply !== 'object') throw new Error('模型未返回有效的工具响应');
      const calls = reply.tool_calls;
      if (calls == null || (Array.isArray(calls) && !calls.length)) {
        if (!ids.size) return undefined;
        if (typeof reply.content !== 'string' || !reply.content.trim() || reply.content.length > 12000) {
          throw new Error('模型分析结果为空或过长，请缩小范围');
        }
        return reply.content.trim();
      }
      if (!Array.isArray(calls) || !offered.length || calls.length+ids.size > MAX_CALLS) throw new Error('已到工具调用上限，请缩小分析范围');
      const actions = calls.map(raw => {
        const a = decode(raw,registry);
        if (ids.has(a.call.id) || seen.has(a.key)) throw new Error('工具请求重复，已停止');
        ids.add(a.call.id); seen.add(a.key);
        return a;
      });
      // 不回传模型自拟的额外字段或中间文字。整个批次通过校验后才访问工具。
      messages.push({role:'assistant',content:'',tool_calls:actions.map(a=>a.call)});
      await guard();
      for (const {tool,args,call} of actions) {
        signal.throwIfAborted();
        const result = await Promise.race([runReadTool(tool,args,signal,opts.onStep),stopped]);
        messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(result)});
      }
    }
    throw new Error('已到工具调用上限');
  } finally {
    clearTimeout(timer); opts.signal?.removeEventListener('abort',cancel);
  }
}
