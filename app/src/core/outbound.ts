/** 否决性保护只会缩小发送范围。用户显式选择的本机模式不依赖文字判断。 */
export const noSend = /离线|(?:仅|只)(?:用|在|限)?(?:本地|本机)|不要外发|不外发|不出设备|不发给|不上传|(?:别|先不|不(?:要|用|允许|想|必)?|禁止|无需|请勿)(?:再|去|帮我|给我|向|把|看|读取)*(?:联网|上网|发送|外发|发给|上传|调用)/;
export function localOnly(question:string){
  return noSend.test(question.normalize('NFKC').replace(/[\s\u200b-\u200f\ufeff]/gu,''));
}
export function assertModelSend(question:string){
  if(localOnly(question) || globalThis.navigator?.onLine===false)
    throw new Error('本次仅在本机处理，未向模型或服务发送。可从「任务」打开本机目录或查找记录。');
}

/** 禁止搜索时，收起工具。这个判断绝不发起检索。 */
const optOut = /(?:不(?:要|用|必|许|想|需要)?|别|禁止|无需|请勿)(?:再|去|使用|进行|帮我)*(?:联网|上网|搜索|检索|网搜|查网页|查天气)|仅用本地|只用本地|离线回答/;
export function searchBlocked(question:string) {
  return localOnly(question)||optOut.test(question.normalize('NFKC').replace(/[\s\u200b-\u200f\ufeff]/gu,''));
}

/** 每个许可只提交一次，绑定到当时的任务、目的地和字段。使用后不保留审批正文。 */
export function oneUsePermit(snapshot:()=>unknown){
  let binding:string|undefined=JSON.stringify(snapshot());
  return ()=>{
    const previous=binding;
    binding=undefined;
    return previous!==undefined&&previous===JSON.stringify(snapshot());
  };
}
