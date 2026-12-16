import { normalizeMcpUrl } from './mcpCredentials';
import { isObject as record, safeJson } from './mcpSchema';

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  enabled: boolean;
  /** 仅表示本页最近一次核验时由服务声明只读。省略代表未知，绝不作为授权。 */
  readOnlyHint?: true;
}
export interface McpService {
  id: string;
  name: string;
  url: string;
  auth: 'none'|'bearer';
  keyHeader?: 'X-API-Key'|'Api-Key';
  enabled: boolean;
  verified: boolean;
  tools: McpTool[];
  /** 本机身份，重配地址和还原配置后失效；不进入备份 */
  credentialId?: string;
}
export interface SkillBinding {
  serviceId: string;
  toolName: string;
  mapping?: Record<string,string>;
}
export interface SkillDraft {
  name: string;
  description: string;
  instructions: string;
  enabled: boolean;
  bindings: SkillBinding[];
  references?: string;
}
export interface SkillRevision extends SkillDraft {
  version: number;
}
export interface PersonalSkill extends SkillRevision {
  id: string;
  history: SkillRevision[];
}
export interface ExtensionAssets {
  skills: PersonalSkill[];
  services: McpService[];
}

/** 不加入 SETTING_DEFAULTS，避免把技能、服务资料带入通用设置和模型上下文。 */
export const EXTENSION_KEY = 'life.extensions';
export const SKILL_HISTORY_LIMIT = 10;

function requireValid(condition: unknown, message = '技能或 MCP 服务配置无效'): asserts condition {
  if (!condition) throw new Error(message);
}

function shape(x: unknown, fields: string[]): asserts x is Record<string, unknown> {
  requireValid(record(x) && Object.keys(x).every(k => fields.includes(k)));
}

function validText(s: unknown, max: number, empty = false): s is string {
  return typeof s === 'string' && s.length <= max && (empty || /[^\s\u200b-\u200f]/u.test(s))
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(s);
}

function validId(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
}

function safeKey(name: string) {
  return name !== '__proto__' && name !== 'prototype' && name !== 'constructor';
}

function checkService(s: unknown, portable: boolean) {
  shape(s, ['id','name','url','auth','keyHeader','enabled','verified','tools','credentialId']);
  requireValid(validId(s.id), 'MCP 服务标识无效');
  requireValid(validText(s.name,80), '请填写 1 至 80 字的服务名称');
  requireValid(typeof s.enabled === 'boolean' && typeof s.verified === 'boolean'
    && (s.auth === 'none' || s.auth === 'bearer'));
  requireValid(s.keyHeader === undefined || (s.auth === 'bearer' && (s.keyHeader === 'Api-Key' || s.keyHeader === 'X-API-Key')));
  requireValid(s.credentialId === undefined || (s.auth === 'bearer' && validId(s.credentialId)));
  if (portable) requireValid(!s.verified && !Object.hasOwn(s, 'credentialId'), '备份不得包含 MCP 调用授权');
  requireValid(validText(s.url,2048));
  normalizeMcpUrl(s.url);
  requireValid(Array.isArray(s.tools) && s.tools.length <= 256, '单项服务最多保存 256 个工具');
  const names = new Set<string>();
  for (const tool of s.tools) {
    shape(tool, ['name','description','inputSchema','enabled']);
    requireValid(validText(tool.name,128) && !names.has(tool.name), 'MCP 工具名称缺失或重复');
    names.add(tool.name);
    requireValid(typeof tool.enabled === 'boolean' && validText(tool.description,16000,true)
      && record(tool.inputSchema) && tool.inputSchema.type === 'object' && safeJson(tool.inputSchema)
      && JSON.stringify(tool.inputSchema).length <= 65_536,
    'MCP 工具定义无效');
  }
}

function checkDraft(draft: Record<string,unknown>) {
  requireValid(validText(draft.name,80), '请输入 1 至 80 字的技能名称');
  requireValid(validText(draft.description,500), '请输入 1 至 500 字的适用条件');
  requireValid(validText(draft.instructions,16000), '请输入 1 至 16000 字的技能正文');
  requireValid(draft.references === undefined || validText(draft.references,64000,true), '参考资料仅支持 64000 字以内的文本');
  requireValid(typeof draft.enabled === 'boolean' && Array.isArray(draft.bindings) && draft.bindings.length <= 256);
  const targets = new Set<string>();
  for (const b of draft.bindings) {
    shape(b, ['serviceId','toolName','mapping']);
    requireValid(validId(b.serviceId) && validText(b.toolName,128), '工具关联有误');
    const key = b.serviceId + ':' + b.toolName;
    requireValid(!targets.has(key), '工具关联重复');
    targets.add(key);
    if (b.mapping !== undefined) {
      requireValid(record(b.mapping) && Object.keys(b.mapping).length <= 64
        && Object.entries(b.mapping).every(([k,v]) => safeKey(k) && validText(k,100) && validText(v,500)),
      '工具参数映射无效');
    }
  }
}

const revisionKeys = ['name','description','instructions','enabled','bindings','references','version'];

/** 本机写入与导入校验共用规则。服务删除后保留原技能引用，始终按标识修复，不用同名项代替。 */
export function validateExtensions(x: unknown, portable = false): asserts x is ExtensionAssets {
  shape(x,['skills','services']);
  requireValid(Array.isArray(x.services) && x.services.length <= 100 && Array.isArray(x.skills) && x.skills.length <= 500,
    '最多保存 100 项服务和 500 项个人技能');
  const ids = new Set<string>();
  for (const service of x.services) {
    checkService(service, portable);
    requireValid(!ids.has(service.id), 'MCP 服务标识重复');
    ids.add(service.id);
  }
  for (const skill of x.skills) {
    shape(skill,[...revisionKeys,'id','history']);
    requireValid(validId(skill.id) && !ids.has(skill.id), '技能标识无效或重复');
    ids.add(skill.id);
    checkDraft(skill);
    requireValid(Number.isSafeInteger(skill.version) && Number(skill.version) > 0
      && Array.isArray(skill.history) && skill.history.length <= SKILL_HISTORY_LIMIT, '技能版本记录有误');
    let newer = Number(skill.version);
    for (const revision of skill.history) {
      shape(revision,revisionKeys);
      checkDraft(revision);
      requireValid(Number.isSafeInteger(revision.version) && Number(revision.version) > 0
        && Number(revision.version) < newer, '技能版本顺序有误');
      newer = Number(revision.version);
    }
  }
  requireValid(JSON.stringify(x).length <= 8_000_000, '技能与服务资料过大，请先整理');
}

/** SKILL.md 只提取名称、说明和 Markdown 正文。未知字段、附件和指令不自动赋权或执行。 */
export function parseSkillMarkdown(raw: string): SkillDraft {
  requireValid(raw.length <= 96_000, '技能文件过大');
  const lines = raw.replace(/^\uFEFF/,'').trim().replace(/\r\n?/g,'\n').split('\n');
  const fields = new Map<string,string>();
  if (lines[0] === '---') {
    const end = lines.indexOf('---',1);
    requireValid(end > 0,'技能说明缺少结束标记');
    const meta = lines.splice(0,end+1);
    for (let i=1; i<end; i++) {
      const pair = /^(name|description):\s*(.*)$/.exec(meta[i]);
      if (!pair) continue;
      let value = pair[2].trim();
      if (/^[>|][-+]?$/.test(value)) {
        const paragraphs: string[] = [];
        while (i+1 < end && /^\s|^$/.test(meta[i+1])) paragraphs.push(meta[++i].trim());
        value = paragraphs.join(value[0] === '>' ? ' ' : '\n').trim();
      } else value = value.replace(/^(['"])(.*)\1$/, '$2');
      requireValid(!fields.has(pair[1]), '技能说明字段重复');
      fields.set(pair[1],value);
    }
  }
  const instructions = lines.join('\n').trim();
  const name = fields.get('name') || instructions.split('\n',1)[0].replace(/^#+\s*/, '').slice(0,80);
  const draft = {name,description:fields.get('description') || name,instructions,enabled:false,bindings:[]};
  checkDraft(draft);
  return draft;
}

export function extensionSummary(assets: ExtensionAssets): string {
  const links = assets.skills.reduce((n, skill) => n + skill.bindings.length,0);
  return assets.skills.length + ' 个技能、' + assets.services.length + ' 项 MCP 服务、' + links + ' 项工具关联';
}

/** 从设置行读取扩展区。缺少与明确为空有不同的恢复含义。 */
export function extensionRow(rows: unknown[], portable = false) {
  const matches = rows.filter(r => record(r) && r.key === EXTENSION_KEY);
  if (!matches.length) return undefined;
  requireValid(matches.length === 1, '技能与 MCP 配置重复');
  const row = matches[0];
  shape(row,['key','value','updatedAt']);
  requireValid(typeof row.updatedAt === 'number' && Number.isSafeInteger(row.updatedAt) && row.updatedAt >= 0);
  validateExtensions(row.value, portable);
  return { key: EXTENSION_KEY, value: row.value, updatedAt: row.updatedAt };
}

/** 保持旧版严格的工具字段白名单，远端声明不随设置、备份或快照迁移。 */
export function storedService(service: McpService): McpService {
  return {...service,tools:service.tools.map(({readOnlyHint: _hint,...tool})=>tool)};
}

export function storedExtensions(assets: ExtensionAssets): ExtensionAssets {
  return {...assets, services:assets.services.map(storedService)};
}

/** 只带走用户选择。恢复、快照回退不复用设备凭据或已完成核验的状态。 */
export function portableExtensions(assets: ExtensionAssets): ExtensionAssets {
  return {
    skills: assets.skills,
    services: assets.services.map(({credentialId: _local, ...service}) => ({...storedService(service), verified:false})),
  };
}
