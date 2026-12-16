import 'fake-indexeddb/auto';
import { expect, it, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../src/core/db';
import { EXTENSION_KEY, parseSkillMarkdown, validateExtensions, type McpService, type SkillDraft } from '../src/core/extensionAssets';
import { getExtensions, saveService, saveSkill, rollbackSkill, deleteService, deleteSkill } from '../src/core/repo/extensionRepo';
import { getAllSettings } from '../src/core/repo/settingsRepo';
import { readMcpKey, saveMcpKey } from '../src/core/mcpCredentials';
import { createSnapshot, undoSnapshot, exportAll, restoreAll, sanitizeDumpForBackup } from '../src/core/repo/backupRepo';
import { buildSkbak, parseSkbak } from '../src/features/backup/skbak';
import { beforeExtensionRestore, afterExtensionRestore } from '../src/features/backup/backupScope';

beforeEach(async () => { await db.delete(); await db.open(); });
afterEach(() => vi.restoreAllMocks());

function service(name = '藏书'): McpService {
  return {
    id: crypto.randomUUID(), name, url: 'https://books.example/mcp', auth: 'bearer', credentialId: crypto.randomUUID(),
    enabled:true, verified:true, tools:[{name:'list',description:'列出',inputSchema:{type:'object',properties:{title:{type:'string'}}},enabled:true}],
  };
}
function draft(name = '借书'): SkillDraft {
  return {name,description:'找书',instructions:'查询是否可借',enabled:true,bindings:[],references:'虚构说明'};
}

it('只导入技能正文与说明，不自动开启、绑定或执行元数据', () => {
  expect(parseSkillMarkdown('---\nname: "赶海"\ndescription: >\n  候选日期\n  和潮汐\nallowed-tools: shell\n---\n查潮汐')).toEqual({
    name:'赶海',description:'候选日期 和潮汐',instructions:'查潮汐',enabled:false,bindings:[],
  });
  expect(parseSkillMarkdown('# 书目\n查找馆藏')).toMatchObject({name:'书目', instructions:'# 书目\n查找馆藏'});
  expect(() => parseSkillMarkdown('---\nname: 缺损')).toThrow();
  expect(() => parseSkillMarkdown('a'.repeat(16001))).toThrow();
});

it('版本回退保留历史、随附文本和工具映射，陈旧的编辑不会覆盖后续选择',async()=>{
  const first = await saveSkill(draft());
  const next = await saveSkill({...first,name:'新名字',references:'新资料'});
  await expect(saveSkill({...first,name:'陈旧编辑'})).rejects.toThrow();
  await expect(deleteSkill(first.id,first)).rejects.toThrow();
  const restored = await rollbackSkill(next.id,1,next);
  expect(restored).toMatchObject({...draft(),id:first.id,version:3});
  expect(restored.history.map(r=>r.version)).toEqual([2,1]);
  expect(JSON.stringify(await getAllSettings())).not.toContain(first.id);
  await deleteSkill(restored.id);
  expect((await getExtensions()).skills).toEqual([]);
});

it('拒绝损坏记录、重复服务或工具、地址中的凭据和越界属性', async()=>{
  const old=await saveService(service(),null);
  const changed=await saveService({...old,enabled:false},old);
  await expect(saveService(old,old)).rejects.toThrow();
  await expect(deleteService(old.id,old)).rejects.toThrow();
  await expect(saveService({...changed,url:'https://other.example/mcp'})).rejects.toThrow();
  for(const url of ['http://test.example','https://abc@test.example','https://books.example/?secret=1','https://books.example/#frag']){
    await expect(saveService({...service(),url})).rejects.toThrow();
  }
  for(const services of [[old,old],[{...old,tools:[...old.tools,...old.tools]}],[{...old,apiKey:'no'}],[{...old,tools:[{...old.tools[0],enabled:'true'}]}]]){
    expect(()=>validateExtensions({skills:[],services})).toThrow();
  }
  const bindings=[{serviceId:old.id,toolName:'list'}];
  await expect(saveSkill({...draft(),bindings:bindings.concat(bindings)})).rejects.toThrow();
  expect((await getExtensions()).services).toEqual([changed]);
});

it.each(['周末借书','海岛观潮'])('加密包两次换机，保留 %s 的服务归属和关联，授权与凭据失效', async name=>{
  const request = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('不应联网'));
  const a=await saveService(service()), b=await saveService({...service('空闲'),url:'https://free.example/mcp',enabled:false});
  const original = await saveSkill({...draft(name),bindings:[
    {serviceId:a.id,toolName:'list',mapping:{title:'待查名称'}},{serviceId:b.id,toolName:'list'},
  ]});
  const skill=await saveSkill({...original,instructions:'完成查询后给出选择'});
  for(let i=0;i<2;i++){
    const dump=sanitizeDumpForBackup(await exportAll());
    const encrypted=await (await buildSkbak(dump,'虚构口令')).arrayBuffer();
    await expect(parseSkbak(encrypted,'其他口令')).rejects.toThrow('口令');
    const parsed=await parseSkbak(encrypted,'虚构口令');
    expect(parsed.manifest.schemaVersion).toBe(6);
    expect(parsed.extensions?.skills).toEqual([skill]);
    expect(JSON.stringify(parsed.dump)).not.toContain(a.credentialId);
    await db.settings.clear();
    await restoreAll(parsed.dump);
    const result=await getExtensions();
    expect(result.skills).toEqual([skill]);
    expect(result.services).toHaveLength(2);
    for (const source of [a,b]){
      const row=result.services.find(r=>r.id===source.id)!;
      expect(row.enabled).toBe(source.enabled);
      expect(row.tools).toEqual(source.tools);
      expect(row.verified).toBe(false);
      expect(row.credentialId).toBeUndefined();
    }
  }
  expect(request).not.toHaveBeenCalled();
  await deleteService(a.id);
  expect((await getExtensions()).skills[0].bindings).toEqual(skill.bindings);
});

it('缺少扩展区保留本机选择，明确为空时替换。撤销到空配置不残留新技能',async()=>{
  const empty=await parseSkbak(await (await buildSkbak(await exportAll(),'虚构口令')).arrayBuffer(),'虚构口令');
  expect(empty.extensions).toEqual({skills:[],services:[]});
  const absent=await createSnapshot('restore','没有配置');
  const first=await saveSkill(draft());
  const s=await saveService(service());
  const plain=await parseSkbak(await (await buildSkbak(await exportAll())).arrayBuffer());
  expect(plain.extensions).toBeUndefined();
  expect(JSON.stringify(plain.dump)).not.toContain(EXTENSION_KEY);
  await restoreAll(plain.dump);
  await restoreAll({settings:[]});
  expect((await getExtensions()).skills).toEqual([first]);
  const existing=await createSnapshot('restore','已有配置');
  await restoreAll(empty.dump);
  expect((await getExtensions()).skills).toEqual([]);
  await undoSnapshot(existing);
  const restored=await getExtensions();
  expect(restored.skills).toEqual([first]);
  expect(restored.services[0]).toMatchObject({id:s.id,verified:false});
  expect(restored.services[0].credentialId).toBeUndefined();
  await undoSnapshot(absent);
  expect((await getExtensions()).skills).toEqual([]);
});

it('资产校验失败在替换前终止，迟批写入失败整库回滚',async()=>{
  const skill=await saveSkill(draft());
  await db.entries.add({id:8,amount:100} as never);
  const dump=await exportAll();
  const malformed={...dump,settings:dump.settings.concat(dump.settings)};
  await expect(restoreAll(malformed)).rejects.toThrow();
  await expect(buildSkbak(malformed,'虚构口令')).rejects.toThrow();
  await expect(restoreAll({settings:[],creditStatements:[{id:1},{id:1}]})).rejects.toThrow();
  expect((await getExtensions()).skills).toEqual([skill]);
  expect((await db.entries.get(8))!.amount).toBe(100);
});

it('密钥始终留在原设备，事务失败保留原凭据，确认替换后旧凭据失效',async()=>{
  const existing=await saveService(service());
  const key='fictional-access-key';
  await saveMcpKey(existing,key);
  const source=await exportAll();
  source.settings.push({key:'mcp.service.'+existing.credentialId,value:key,updatedAt:0});
  const packed=await (await buildSkbak(source,'测试口令')).arrayBuffer();
  const {dump,extensions}=await parseSkbak(packed,'测试口令');
  expect(JSON.stringify(dump)).not.toContain(key);
  expect(JSON.stringify(dump)).not.toContain(existing.credentialId);
  const safe=extensions!.services[0];
  for(const service of [{...safe,verified:true},{...safe,credentialId:existing.credentialId}]){
    expect(()=>validateExtensions({skills:[],services:[service]},true)).toThrow('授权');
  }
  await expect(restoreAll({...dump,creditStatements:[{id:1},{id:1}]})).rejects.toThrow();
  expect(await readMcpKey(existing)).toBe(key);
  await restoreAll(dump);
  expect(await readMcpKey(existing)).toBeUndefined();
});

it('恢复提示区分保留、清空、待补密钥与失效的跨服务关联',async()=>{
  const first=await saveService(service());
  const second=await saveService(service('同名工具'));
  await saveSkill({...draft(),bindings:[{serviceId:first.id,toolName:'list'}]});
  const original=await getExtensions();
  expect(beforeExtensionRestore(original)).toContain('保留');
  expect(beforeExtensionRestore(original,{skills:[],services:[]})).toContain('清空本机的 1 个技能、2 项 MCP 服务、1 项工具关联');
  const warning=afterExtensionRestore({...original,services:[second]});
  expect(warning).toContain('1 项服务待补密钥');
  expect(warning).toContain('1 个技能待修复关联');
});

it('确认期间其他页面新增技能时，清空提醒失效，整库恢复中止',async()=>{
  const before=await getExtensions();
  const snapshot=await parseSkbak(await (await buildSkbak(await exportAll(),'口令')).arrayBuffer(),'口令');
  const newest=await saveSkill(draft());
  await db.entries.add({id:2,amount:400} as never);
  await expect(restoreAll(snapshot.dump,undefined,before)).rejects.toThrow('已变化');
  expect((await getExtensions()).skills).toEqual([newest]);
  expect((await db.entries.get(2))?.amount).toBe(400);
});

it('工具风险状态只保留至本次页面，旧版严格格式和备份中的工具字段保持原样',async()=>{
  const fixture=service();
  const local={...fixture,tools:fixture.tools.map(t=>({...t,readOnlyHint:true as const}))};
  const saved=await saveService(local);
  expect(saved.tools[0].readOnlyHint).toBe(true);
  expect((await getExtensions()).services[0].tools[0].readOnlyHint).toBe(true);
  await saveSkill(draft());
  const row=await db.settings.get(EXTENSION_KEY);
  expect(row?.value).toMatchObject({services:[fixture]});
  expect(JSON.stringify(row)).not.toContain('readOnlyHint');
  expect((await getExtensions()).services[0].tools[0].readOnlyHint).toBe(true);
  const packed=await parseSkbak(await (await buildSkbak(await exportAll(),'虚构口令')).arrayBuffer(),'虚构口令');
  expect(JSON.stringify(packed.extensions)).not.toContain('readOnlyHint');
  await restoreAll(packed.dump,undefined,await getExtensions());
  expect((await getExtensions()).services[0].verified).toBe(false);
  await saveService(local);
  const changed={...fixture,tools:fixture.tools.map(t=>({...t,description:'新定义'}))};
  await db.settings.put({key:EXTENSION_KEY,value:{skills:[],services:[changed]},updatedAt:1});
  expect((await getExtensions()).services[0].tools[0].readOnlyHint).toBeUndefined();
});
