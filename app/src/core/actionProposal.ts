export interface ActionInput {
  text:string;
  kind?:'finish'|'link'|'create'|'plan';
  title?:string;
  date?:string;
  note?:string;
  query?:string;
  sessionKey?:string;
  signal?:AbortSignal;
  onSaved?:(message:string)=>void;
}

export type ActionProposal=Pick<ActionInput,'kind'|'title'|'note'|'query'|'date'>;
const kinds=['finish','link','create','plan'] as const;
const properties={
  kind:{type:'string',enum:kinds,description:'finish 完成心愿并补体验，link 仅关联已有账单，create 新建不指定日期的心愿，plan 准备有日期的计划或未来安排'},
  title:{type:'string',maxLength:160,description:'准确心愿名或安排标题。完成或关联时名称不明留空，让用户选'},
  date:{type:'string',maxLength:10,description:'用户指定的本地日期 YYYY-MM-DD，不确定留空'},
  note:{type:'string',maxLength:4000,description:'体验或心愿备注仅使用用户原话，最多 1000 字。安排可保存建议，最多 4000 字'},
  query:{type:'string',maxLength:160,description:'查找已有账单的关键词，用户亲自选择要关联的账单，无需关联时留空'},
};
export const proposalSchema={
  type:'function',function:{
    name:'prepare_action',
    description:'仅在用户明确要求且条件已齐时准备一份本机草稿。plan、create 必须有标题，待确认的条件应先向用户澄清，由用户选择原件、核对并另行提交。工具不会写入。只可说已准备草稿。',
    parameters:{type:'object',properties,additionalProperties:false,required:['kind']},
  },
};

export function isActionDay(s:string) {
  if(typeof s!=='string'||!/^\d{4}-\d\d-\d\d$/.test(s)) return false;
  const [y,m,d]=s.split('-').map(Number);
  return new Date(Date.UTC(y,m-1,d)).toISOString().slice(0,10)===s;
}

/** 此处没有写入能力，模型不能放入会话、回调、授权、原件 ID 或 SQL。 */
export function parseActionProposal(raw:unknown):ActionProposal {
  const invalid='代办草稿无效，请手动核对';
  if(!raw || typeof raw!=='object' || Array.isArray(raw)
    || ![Object.prototype,null].includes(Object.getPrototypeOf(raw))
    || !Object.hasOwn(raw,'kind') || Object.keys(raw).some(k=>!Object.hasOwn(properties,k))) {
    throw new Error(invalid);
  }
  const record=raw as Record<string,unknown>;
  const kind=kinds.find(item=>item===record.kind);
  if(!kind) throw new Error(invalid);
  function field(key:keyof Omit<typeof properties,'kind'>) {
    if(!Object.hasOwn(record,key)) return '';
    const value=record[key];
    const max=key==='note'&&kind!=='plan'?1000:properties[key].maxLength;
    if(typeof value!=='string' || value.length>max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/u.test(value)
      || (key!=='note' && /[\r\n\t]/.test(value))) throw new Error(invalid);
    return value.trim();
  }
  const title=field('title'),date=field('date'),query=field('query'),note=field('note');
  if((!title&&(kind==='plan'||kind==='create'))||(date&&!isActionDay(date)))throw new Error(invalid);
  // 无日期的心愿条目无法保存计划日期。仅改变供用户核对的草稿类型，仍须用户自行提交。
  return {kind:kind==='create'&&date?'plan':kind,title,date,note,query};
}
