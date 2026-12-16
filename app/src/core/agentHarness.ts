import { runTaskLoop, type TaskTool, type ToolRequest } from './taskLoop';
export type { ToolRequest } from './taskLoop';

/** 单轮任务的有限工具循环。工具只有注册表提供的闭包，不能自行访问网络、数据库或其他会话。 */
export interface ReadTool<T = unknown> {
  name: string;
  description: string;
  label: string;
  /** 只接受必填、枚举范围内的字符串参数。 */
  fields: Record<string, readonly string[]>;
  read: (args: Record<string,string>) => T | Promise<T>;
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
function validateArgs(tool: ReadTool, args: Record<string,string>) {
  const names = Object.keys(tool.fields);
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== names.length
    || names.some(k => !Object.hasOwn(args,k) || !tool.fields[k].includes(args[k]))) {
    throw new Error('工具参数超出本次确认范围，已停止');
  }
}

/** 本机可以直接执行指定的只读工具。只有明确列入模型注册表的工具才可被远程调用。 */
export async function runReadTool<T>(tool: ReadTool<T>, args: Record<string,string>,
  signal?: AbortSignal, onStep?: (label:string) => void): Promise<T> {
  signal?.throwIfAborted();
  validateArgs(tool,args);
  onStep?.(tool.label);
  signal?.throwIfAborted();
  const value = await tool.read(args);
  signal?.throwIfAborted();
  return value;
}

/**
 * 周期分析只在已授权汇总的投影上运行。沿用统一循环、较小上下文和参数预算。
 * 首轮只含范围，模型尚未取得任何金额时由调用方展示本机合计。
 */
export async function runToolAgent(opts: AgentOptions): Promise<string | undefined> {
  let observed=false;
  const tools:TaskTool[]=opts.tools.map(tool=>({
    label:tool.label,
    schema:{type:'function',function:{name:tool.name,description:tool.description,parameters:{
      type:'object',additionalProperties:false,required:Object.keys(tool.fields),
      properties:Object.fromEntries(Object.entries(tool.fields).map(([k,values])=>[k,{type:'string',enum:values}])),
    }}},
    validate:args=>validateArgs(tool,args as Record<string,string>),
    async run(args,signal){
      const value=await runReadTool(tool,args as Record<string,string>,signal);
      observed=true;
      return {value};
    },
  }));
  const reply=await runTaskLoop({...opts,signal:opts.signal??new AbortController().signal,
    tools:()=>tools,contextLimit:40000,argumentLimit:512});
  return observed?reply:undefined;
}
