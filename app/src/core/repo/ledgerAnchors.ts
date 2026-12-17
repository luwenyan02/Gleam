import {formatFen} from '../money';
import {isObject} from '../mcpSchema';

export function moneyText(s:string){
  return s.replace(/，/g,'、').normalize('NFKC').replace(/[*\u200b-\u200f\ufeff]/gu,'')
    .replace(/−/g,'-').replace(/^[ \t]*-[ \t]+/gm,'');
}

// 比对整段规范化后的显示金额，避免误认尾数，也不对汇总值套用单笔录入位数上限。
export function amounts(text:string){
  const s=moneyText(text);
  const matches=[];
  let start=0;
  for(const m of s.matchAll(/([+-]?[ \t]*¥[ \t]*)?([+-]?)(\d+(?:[,.]\d+)*)(?:[ \t]*([百千万亿]?(?:元|块钱?)|分钱|[\p{Script=Han}]{1,3}元))?/gu)){
    const [full,symbol,sign,raw,unit]=m;
    if(!symbol&&!unit)continue;
    const index=m.index!,end=index+full.length;
    const context=s.slice(start,index);
    const valid=/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(raw)
      &&(!unit||['元','块','块钱'].includes(unit))&&!(symbol&&/[+-]/.test(symbol)&&sign)
      &&!/[¥+\-]$/.test(context)&&!/^(?:元|块钱?|分钱)/.test(s.slice(end));
    const [whole,part='']=raw.replace(/,/g,'').split('.');
    const value=(sign==='-'||symbol?.includes('-')?'-':'')+whole.replace(/^0+(?=\d)/,'')+'.'+part.padEnd(2,'0');
    matches.push({context,value,valid});
    start=end;
  }
  return matches;
}

// 数值所属行、期间和类型由 verifiedText 先核对。这里只统计实际展示过的独立金额，
// 避免用同一金额的多次复述或类型占位零扩充一张回执的覆盖范围。
export function ledgerFields(content:unknown[],text:string){
  const shown=new Set(amounts(text).filter(m=>m.valid).map(m=>m.value));
  const hits=new Map<string,string>();
  function visit(item:unknown,path:string){
    if(Array.isArray(item)){item.forEach((v,i)=>visit(v,path+'.'+i));return;}
    if(!isObject(item)||item.omitted||item.status==='empty')return;
    for(const [key,value] of Object.entries(item)){
      if(key.endsWith('Fen')&&typeof value==='number'&&value!==0&&Number.isSafeInteger(value)){
        const amount=formatFen(value).replace(/,/g,'');
        if(shown.has(amount))hits.set(amount+' 元',path+'.'+key);
      }else if(['summary','rows','groups'].includes(key))visit(value,path+'.'+key);
    }
  }
  visit(content,'$');
  return hits;
}
