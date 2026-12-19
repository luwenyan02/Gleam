import { matchProviderId, modelPreset } from './aiModels';

/** 只修正已确认的参数不兼容，其余模型保留原先的低随机性。 */
export function chatOptions(baseUrl: string, model: string): Record<string, unknown> {
  const provider = matchProviderId(baseUrl);
  if (provider === 'openai' && /^gpt-(5\.6|6)/i.test(model)) return { reasoning_effort: 'low' };
  if ((provider === 'moonshot' || provider === 'dashscope') && model === 'kimi-k3') return { reasoning_effort: 'low' };
  if (provider === 'moonshot' && /^kimi-k2\.7-code(?:-highspeed)?$/.test(model)) return {};
  if (provider === 'moonshot' && model === 'kimi-k2.6') return { thinking: { type: 'disabled' } };
  if (provider === 'deepseek' && /^(?:deepseek-flash|deepseek-v4-(?:pro|flash|flash-vision-exp))$/.test(model)) return { temperature: 0, thinking: { type: 'disabled' } };
  // GLM-5.3 uses provider defaults; Flash/FlashX cannot disable thinking.
  if (provider === 'zhipu' && /^glm-5\.3(?:-flashx?)?$/.test(model)) return {};
  if (provider === 'siliconflow' && model === 'moonshotai/Kimi-K2.7-Code') return {};
  if (provider === 'dashscope' && /^qwen3\.[78]-/i.test(model)) return { temperature: 0, enable_thinking: false };
  return { temperature: 0 };
}

/** 已验证支持 JSON 对象输出的模型系列。其他兼容接口只用文字约束，不探测或重发。 */
export function jsonDecisionOptions(model:string) {
  return /^deepseek-(?:chat$|v4(?:[.-]|$)|flash$)/i.test(model.trim()) ? {response_format:{type:'json_object'}} : {};
}

export function assertImageModel(baseUrl: string, model: string): void {
  if (modelPreset(baseUrl, model)?.vision === false) {
    throw new Error('当前模型仅支持文本记账。识别截图请在设置中选择标有「图片／文本」的模型。');
  }
}

type ToolDestination = {baseUrl:string;model:string};
const toolModes = new Map<string,boolean>();
const toolKey = (d:ToolDestination) => JSON.stringify([d.baseUrl.trim(),d.model.trim()]);

/** 本次页面内的协议能力，既不存储密钥，也不代表服务执行授权。 */
export function setNativeTools(destination:ToolDestination, enabled:boolean):void {
  toolModes.set(toolKey(destination),enabled);
}

/** 校验并规范化 AI 接口基础地址：仅允许 HTTPS，禁止凭据、查询参数与锚点。 */
export function normalizeHttpsAiBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('API 地址格式无效，仅支持 HTTPS');
  }
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(trimmed)) {
    throw new Error('API 地址仅支持 HTTPS，且不能包含用户名、密码或参数');
  }
  return trimmed.replace(/\/+$/, '');
}

/** 直连工具协议与 Responses 搜索能力分别核验。只向当前设置中的 HTTPS 目的地发送。 */
export function toolProbeEndpoint(baseUrl:string):string|undefined {
  try {
    const normalized = normalizeHttpsAiBaseUrl(baseUrl);
    const url=new URL(normalized);
    const path=url.pathname.replace(/\/+$/,'');
    if(path.endsWith('/chat/completions'))return url.origin+path;
    if(path.endsWith('/responses'))return url.origin+path.slice(0,-10)+'/chat/completions';
    return url.origin+path+(/\/v\d+[a-z]*$/i.test(path)?'':'/v1')+'/chat/completions';
  }catch{return;}
}

// HTTPS 模型优先尝试标准工具调用。能力记忆不代表资料授权，也不打开搜索。
export function nativeToolEndpoint(baseUrl:string,model:string):string|undefined {
  if(!model.trim() || toolModes.get(toolKey({baseUrl,model}))===false)return;
  return toolProbeEndpoint(baseUrl);
}

/** 仅在标签页内记住协议。散列覆盖端点、型号与协议版本，无原文、密钥和工具授权。 */
async function modeKey(destination:ToolDestination){
  const bytes=new TextEncoder().encode(toolKey(destination));
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return 'gleam.tool-mode.v2.'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}

export async function rememberToolMode(destination:ToolDestination,enabled:boolean,signal?:AbortSignal){
  if(!toolProbeEndpoint(destination.baseUrl)||!destination.model.trim())return;
  const key=await modeKey(destination).catch(()=>undefined);
  signal?.throwIfAborted();
  setNativeTools(destination,enabled);
  try{if(key)globalThis.sessionStorage?.setItem(key,enabled?'native':'json');}catch{/* 禁止存储时仅本页有效。 */}
}

export async function restoreToolMode(destination:ToolDestination){
  const id=toolKey(destination);
  if(toolModes.has(id)||!toolProbeEndpoint(destination.baseUrl)||!destination.model.trim())return;
  try{
    const value=globalThis.sessionStorage?.getItem(await modeKey(destination));
    if(!toolModes.has(id)&&(value==='native'||value==='json'))setNativeTools(destination,value==='native');
  }catch{/* 无法读取时使用页面内的协议状态。 */}
}
