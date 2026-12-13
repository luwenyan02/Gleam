import type { LifeChatMessage } from '../../core/types';
import { esc } from '../../core/esc';
import { formatFenCny } from '../../core/money';
import { checkLookupHit, type LedgerLookupResult } from '../../core/repo/ledgerLookup';
import { openEntryDetail } from '../detail/entrySwipe';
import { localEvidence } from './lifeChatSession';

const pageSize = 5;
function rows(result:LedgerLookupResult, start:number, disabled:boolean) {
  const items = result.hits.slice(start,start+pageSize);
  return items.map((h,i) => `<button class="life-ledger-evidence-row" data-local-hit="${start+i}" ${disabled ? 'disabled' : ''}>
    <span><b>${esc(h.label)}</b><small>${h.match==='possible'?'可能相关 · ':''}${h.date} · ${esc(h.kind)}</small></span>
    <b>${formatFenCny(h.amount)}</b></button>`).join('') +
    (start+items.length<result.hits.length ? `<button class="btn ghost" data-more-hits="${start+items.length}">查看更多</button>` : '');
}

export function lookupResultsHtml(message:LifeChatMessage,index:number,disabled:boolean) {
  const result = localEvidence.get(message);
  if (!result?.hits.length) return '';
  return `<section class="life-ledger-result" data-local-results="${index}">
    <div class="life-ledger-result-head"><strong>核对原账单</strong><small>仅本机可见</small></div>
    ${rows(result,0,disabled)}</section>`;
}

export function bindLookupResults(container:HTMLElement,messages:LifeChatMessage[],active:()=>boolean,status:(text:string)=>void) {
  for (const section of container.querySelectorAll<HTMLElement>('[data-local-results]')) {
    const result = localEvidence.get(messages[Number(section.dataset.localResults)]);
    if (!result) continue;
    section.onclick = async event => {
      const button = (event.target as HTMLElement).closest('button');
      if (!active() || !button || button.disabled) return;
      if (button.dataset.moreHits) {
        button.outerHTML = rows(result,Number(button.dataset.moreHits),false);
        return;
      }
      const hit = result.hits[Number(button.dataset.localHit)];
      if (!hit) return;
      button.disabled = true;
      try {
        await checkLookupHit(result,hit);
        if (active() && button.isConnected) openEntryDetail(hit.id);
      } catch (e) {
        if (active()) status(e instanceof Error ? e.message : '账本暂时无法读取');
      } finally { button.disabled = false; }
    };
  }
}
