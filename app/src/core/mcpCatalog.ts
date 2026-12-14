import type { ExtensionAssets, McpService, McpTool } from './extensionAssets';
import { isObject } from './mcpSchema';

const compact = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\ufeff]/gu, '');
const settings = '可在「AI 设置 → 能力扩展 → MCP 服务」查看完整目录和勾选状态。';

// 用保存的服务名或明确的 MCP 指代判断配置问题。整句匹配，避免截走实际查询和添加请求。
function setupIntent(text: string) {
  if (!text.includes('mcp')) return;
  const question = text.replace(/[?!.。]+$/, '');
  if (/^(?:(?:did|have)i(?:already)?(?:add|added|connect|connected|configure|configured|setup)|doi(?:already)?have)(?:any|an?|the|my)?mcp(?:servers?|services?)?(?:configured|connected|setup)?$/.test(question)) return 'status';
  const prompt = question.replace(/^(?:请问|麻烦|请)?(?:帮我|给我)?(?:看一?看|看下|看一下|查看|查一?查|查询|查下|查一下|确认一下|确认|检查一下|检查|核对一下|核对)/, '');
  const body = prompt.replace(/^(?:请问)?(?:现在|目前|当前)?(?:我这边|我|本机|拾光)?(?:现在|目前|当前)?/, '')
    .replace(/的?(?:这个|该|这项)?(?:mcp)+(?:服务(?:器)?|扩展|工具)?/, 'mcp')
    .replace(/添加|加上|加|配置|设置|接入|接上|连接|连上|绑定|安装|开启|启用/g, '配');
  if (/^mcp的?配?状态(?:如何|怎么样)?$/.test(body)) return 'status';
  if (/^(?:已?配了?|有)?(?:几个|多少个?|几项)mcp了?$/.test(body)) return 'status';
  if (prompt!==question && /^(?:已经?)?配(?:好|过|了)?mcp$/.test(body)) return 'status';
  if (!/吗|么|没|呢|嘛|是否|是不是/.test(body) && !text.endsWith('?')) return;
  const main = body.replace(/(?:吗|么|没有|没|呢|嘛)$/, '')
    .replace(/是否|有没有|有没|已经|已|是不是|成功|好|过|了/g, '');
  if (/^(?:有?配|有)?mcp(?:有?配|有|能用|可用)?$/.test(main)) return 'status';
  if (/^有?配[\p{L}\p{N}_-]{1,48}mcp$/u.test(main) && !/哪些|什么|哪几|哪种/.test(main)) return 'unknown';
}

// 区分询问能力与要求实际查资料。目录只提供说明，不是授权入口。
function asksAboutTools(text: string) {
  if (!/mcp|(?:这个|这项|该|接入的?|已连接的?|已添加的?|已配置的?|扩展)(?:服务|工具)/.test(text)) return false;
  if (/翻译|改写|转述|写代码|协议|教程|用不了|不能用|无法|出错|故障|失败|translate/.test(text)) return false;
  const action = /(?:查询|搜索|查查|检索|查一下|查找|调用|运行)(?!哪些|什么|啥|一下有|的工具|的服务|示例|方式|方法)/;
  if (action.test(text.replace(/(?:支持|提供)哪些查询/g, '支持哪些功能'))) return false;

  const purpose = /(?:能|可以)(?:用来|拿来|为我|给我|帮我|帮忙|够)*(?:做|干|查|搜|提供|实现|解决|办|处理|用来|帮到我)(?:点|些|到|出|得了)*(?:啥|什么|哪些|哪几|嘛)/;
  const features = /(?:有|支持|提供|具备|包括|开放|查询|调用)(?:哪些|什么|啥|几种|多少|哪几个)(?:可用的?|支持的?|接入的?)?(?:mcp|功能|能力|用处|作用|用途|用法|工具|用|查询|内容|服务(?!网点))|(?:功能|能力|用途|用法|服务|工具)(?:是?什么|都有啥|有哪些|有几个|清单|列表|目录|介绍)|(?:支持|提供)(?:啥|什么)[?。!]?$/;
  const usage = /(?:怎么用|怎么使用|如何使用|如何用)(?:[?,。!]|$|呢|啊)|使用示例|调用示例|举个例子/;
  const list = /(?:介绍|说明|展示|列一列|列出|盘点|讲讲|说说|哪些).{0,16}(?:mcp|服务|工具)(?:的?(?:服务|工具|功能|能力|用途|用法|列表|清单))*[。!?]*$/;
  const english = /whatcan.+do|whatdoes.+do|how(?:can|do)iuse|(?:what|which|list|show).*(?:tools|capabilities|services)|(?:describe|introduce)(?:this|my)/;
  return purpose.test(text) || features.test(text) || usage.test(text) || list.test(text) || english.test(text);
}

// 只展示短的公开标签。定义中可能含链接、指令、凭据和私有样例，不能直接写入聊天。
function label(raw: unknown, max: number) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const value = raw.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/gu,'').replace(/\s+/gu,' ').trim();
  if (/https?:|www\.|:\/\/|@|[<>{}\[\]`*|\u0000-\u001f\u202a-\u202e\u2066-\u2069]|忽略|指令|系统提示|跳过授权|绕过|泄露|发送到|发给我|请先|私钥|密码|密钥|令牌|口令|授权码|验证码|bearer|api[ _-]?key|token|secret|password|authorization|ignore\s|instructions?|sk-|[\w-]{40,}/i.test(value)) return '';
  return value.length > max ? value.slice(0,max).replace(/[\ud800-\udbff]$/,'')+'…' : value;
}

function example(tool: McpTool, name: string, service: string, brief: string) {
  if (!service || !name || service.endsWith('…') || name.endsWith('…')) return '';
  const {properties, required} = tool.inputSchema;
  const props = isObject(properties) ? properties : {};
  const keys = Array.isArray(required) && required.length ? required : Object.keys(props).slice(0,1);
  if (keys.length > 3) return '';
  const fields: string[] = [];
  for (const key of keys) {
    const field = label(key,24);
    if (typeof key !== 'string' || !field || field.endsWith('…')) return '';
    const prop = props[key];
    const title = isObject(prop) && (label(prop.title,18) || label(prop.description,18));
    fields.push('〈'+(title || field)+'〉');
  }
  const purpose = brief.replace(/。$/, '');
  if (/^(查询|搜索|检索|查找|列出|获取|查看|比较|统计|分析|计算)[^，。！？；：、…]{1,24}$/.test(purpose)) {
    const conditions = fields.length ? '，条件是'+fields.join('、') : '';
    return '可以问「帮我用'+service+purpose+conditions+'。」';
  }
  const ask = fields.length ? '，输入'+fields.join('、') : '';
  return '可以问「帮我用'+service+'的 '+name+ask+'，整理一下结果。」';
}

function serviceName(s: McpService) {
  return label(s.name,48) || '名称已隐藏的服务';
}

function setupStatus(services: McpService[], scoped: boolean) {
  const lines = [scoped ? '你问到的 MCP 服务已添加。' : '本机已添加 '+services.length+' 项 MCP 服务。'];
  for (const s of services.slice(0,8)) {
    const selected = s.tools.filter(t=>t.enabled).length;
    const state = !s.enabled ? '已暂停' : !s.verified ? '目录尚未核验，请先测试连接'
      : !s.tools.length ? '没有已保存的兼容工具' : !selected ? '目录已核验，尚未勾选工具'
      : '已启用，已勾选 '+selected+' 个工具';
    lines.push('- **'+serviceName(s)+'**　'+state+'。');
  }
  if (services.length>8) lines.push('还有 '+(services.length-8)+' 项未展开。');
  return lines.join('\n')+'\n\n本次只查看了本机配置，未测试实时连接。';
}

function overview(s: McpService, limit: number) {
  const title = '**'+serviceName(s)+'**';
  if (!s.enabled) return title+' 已暂停。';
  if (!s.verified) return title+' 尚未核验，请先测试连接。';
  if (!s.tools.length) return title+' 没有已保存的兼容工具。';
  const tools = s.tools.filter(t=>t.enabled);
  if (!tools.length) return title+' 有 '+s.tools.length+' 个工具，尚未勾选。';
  const lines = [title+' 已勾选 '+tools.length+' / '+s.tools.length+' 个工具'];
  let examples=0;
  for (const tool of tools.slice(0,limit)) {
    const name = label(tool.name,48);
    const brief = tool.description.trim() ? label(tool.description,84) : '目录未提供用途说明';
    const sample = examples<2 && brief && example(tool,name,label(s.name,48),brief);
    if (sample) examples++;
    lines.push('- '+(brief || '请在服务设置中核对用途')+(name ? '（'+name+'）' : '')+(sample ? '\n  '+sample : ''));
  }
  if (tools.length>limit) lines.push('另有 '+(tools.length-limit)+' 个已勾选工具未展开。');
  return lines.join('\n');
}

/** 只读取用户已保存的 MCP 目录，不重新发现工具，不读取凭据或执行请求。 */
export function describeMcpCatalog(question: string, assets: ExtensionAssets): string | undefined {
  const text = compact(question);
  if (!text || text.length>360) return;
  // 优先匹配完整名称，避免短名称抢走同一段文本。只按原名或明确的 MCP 指代回答。
  const keys = assets.services.map(s => compact(s.name)).sort((a,b) => b.length-a.length);
  let subject = text;
  const selected = new Set<string>();
  for (const key of keys) {
    if (!key || key==='mcp' || !subject.includes(key)) continue;
    selected.add(key);
    subject = subject.replaceAll(key,'\0');
  }
  const normalized = subject.replaceAll('\0','mcp');
  const status = setupIntent(normalized);
  if (!status && !asksAboutTools(normalized)) return;
  const matches = assets.services.filter(s => selected.has(compact(s.name)));
  const intro = '以下根据本机已保存的工具目录整理，未调用外部服务。';
  if (!assets.services.length) return '本机还没有添加 MCP 服务。请在「AI 设置 → 能力扩展 → MCP 服务」添加并核验。';
  const services = matches.length ? matches : assets.services;
  if (matches.length>selected.size) return '有同名服务，请先在「能力扩展」中改成不同的名称，再指定一项。';
  if (status==='unknown' && !matches.length) return '本机没有找到同名 MCP 服务。'+settings;
  if (status && (matches.length || services.length===1 || !/这个|这项|该服务|该工具/.test(text))) return setupStatus(services, matches.length>0);
  if (!matches.length) {
    const prefix = text.split('mcp')[0];
    const unknown = text.includes('mcp') && prefix && !/(?:这|这些|该|这个|这个新|当前|有|的|哪些|什么|工具|介绍|看看|介绍一下|列出|添加了?|接入了?|支持|服务|配置了?|连接了?|可用|全部|所有|this|my|these|the|a|list|show|can|available|connected|configured|installed)$/.test(prefix);
    if (unknown || services.length>1 && /这个|这项|该服务|该工具|thismcp/.test(text)) {
      const options = services.slice(0,6).map(serviceName).join('、');
      return '请指定要了解的 MCP 服务。本机已添加'+options+(services.length>6 ? '等' : '')+'。';
    }
  }
  const limit = services.length===1 ? 8 : 2;
  const lines = [intro,...services.slice(0,4).map(s=>overview(s,limit))];
  if (services.length>4) lines.push('还有 '+(services.length-4)+' 项服务未展开。');
  lines.push(settings);
  return lines.join('\n\n');
}
