import { db, now } from '../db';
import {
  EXTENSION_KEY, SKILL_HISTORY_LIMIT, validateExtensions,
  type ExtensionAssets, type McpService, type PersonalSkill, type SkillDraft, type SkillRevision,
} from '../extensionAssets';
import { emitAfterCommit } from './transactionEvents';

const STALE = '技能或服务已变化，请重新打开后再试';

export async function getExtensions(): Promise<ExtensionAssets> {
  const row = await db.settings.get(EXTENSION_KEY);
  if (!row) return {skills:[],services:[]};
  validateExtensions(row.value);
  return row.value;
}

async function edit<T>(change: (assets: ExtensionAssets) => T): Promise<T> {
  return db.transaction('rw', db.settings, async () => {
    const assets = await getExtensions();
    const result = change(assets);
    validateExtensions(assets);
    if (assets.skills.length || assets.services.length) {
      await db.settings.put({key:EXTENSION_KEY,value:assets,updatedAt:now()});
    } else await db.settings.delete(EXTENSION_KEY);
    emitAfterCommit('settings-changed',{key:EXTENSION_KEY});
    return result;
  });
}

function checkCurrent<T>(current: T | undefined, expected?: T | null) {
  if (expected !== undefined && JSON.stringify(current ?? null) !== JSON.stringify(expected)) throw new Error(STALE);
}

export async function saveService(input: McpService, expected?: McpService | null): Promise<McpService> {
  const service = structuredClone(input);
  const previous = structuredClone(expected);
  return edit(assets => {
    const index = assets.services.findIndex(s => s.id === service.id);
    const current = assets.services[index];
    checkCurrent(current, previous);
    if (current) {
      if (service.credentialId && service.credentialId === current.credentialId &&
        (service.url !== current.url || service.auth !== current.auth || service.keyHeader !== current.keyHeader)) {
        throw new Error('地址或认证方式已更改，请重新填写密钥');
      }
      assets.services[index] = service;
    } else assets.services.push(service);
    return service;
  });
}

export async function deleteService(id: string, expected?: McpService): Promise<void> {
  const previous = structuredClone(expected);
  return edit(assets => {
    const index = assets.services.findIndex(s => s.id === id);
    if (index < 0) throw new Error(STALE);
    checkCurrent(assets.services[index], previous);
    assets.services.splice(index,1);
  });
}

function nextRevision(input: SkillDraft, current?: PersonalSkill): PersonalSkill {
  const {name,description,instructions,enabled,bindings,references} = input;
  const history: SkillRevision[] = [];
  if (current) {
    const {id: _id, history: old, ...revision} = current;
    history.push(revision,...old.slice(0,SKILL_HISTORY_LIMIT-1));
  }
  return {
    id: current?.id ?? crypto.randomUUID(), version: (current?.version ?? 0) + 1, history,
    name:name.trim(), description:description.trim(), instructions:instructions.trim(), enabled, bindings,
    ...(references !== undefined ? {references} : {}),
  };
}

export async function saveSkill(input: SkillDraft & {id?:string;version?:number}): Promise<PersonalSkill> {
  const snapshot = structuredClone(input);
  return edit(assets => {
    const index = assets.skills.findIndex(skill => skill.id === snapshot.id);
    const current = assets.skills[index];
    if ((snapshot.id && !current) || (current && snapshot.version !== current.version)) throw new Error(STALE);
    const next = nextRevision(snapshot, current);
    if (current) assets.skills[index] = next;
    else assets.skills.push(next);
    return next;
  });
}

export async function rollbackSkill(id: string, version: number, expected?: PersonalSkill): Promise<PersonalSkill> {
  const previous = structuredClone(expected);
  return edit(assets => {
    const index = assets.skills.findIndex(skill => skill.id === id);
    const current = assets.skills[index];
    checkCurrent(current, previous);
    const revision = current?.history.find(r => r.version === version);
    if (!revision) throw new Error(STALE);
    const next = nextRevision(revision, current);
    assets.skills[index] = next;
    return next;
  });
}

export async function deleteSkill(id: string, expected?: PersonalSkill): Promise<void> {
  const previous = structuredClone(expected);
  return edit(assets => {
    const index = assets.skills.findIndex(skill => skill.id === id);
    if (index < 0) throw new Error(STALE);
    checkCurrent(assets.skills[index], previous);
    assets.skills.splice(index,1);
  });
}
