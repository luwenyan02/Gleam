import { liveQuery } from 'dexie';
import { db, now } from '../db';
import { identifySuggestion, insightKinds, suggestions, type HabitDay, type InsightKind, type LifeInsight } from '../lifeInsights';
import { dayKey } from './entryRepo';
import { changeInsightPreferences, insightCollection, insightPreferences } from './keepsakeRepo';

export { insightPreferences } from './keepsakeRepo';

function bounds(clock: number) {
  const date = new Date(clock), y = date.getFullYear(), m = date.getMonth(), d = date.getDate();
  const week = dayKey(+new Date(y,m,d-((date.getDay()+6)%7)));
  const months: [string,string] = [dayKey(+new Date(y,m-2,1)).slice(0,7),dayKey(+new Date(y,m-1,1)).slice(0,7)];
  return { week, months, from:+new Date(y,m,d-89), end:+new Date(y,m,d+1) };
}

// 打卡和时间线双写。两边都存在且未排除才用，取消打卡后也不再展示。
async function habitDays(from: number, end: number) {
  const checks = await db.habitChecks.where('checkAt').between(from,end).toArray();
  const active = new Set(checks.map(c=>c.habitId+':'+c.day));
  const result: HabitDay[] = [];
  if (!active.size) return result;
  const habits = new Map((await db.habits.toArray()).map(h=>[h.id,h]));
  await db.lifeNotes.where('[deletedAt+occurredAt]').between([0,from],[0,end]).reverse().each(n=>{
    if (n.kind !== 'habit' || n.aiExcluded || !n.habitId) return;
    const h = habits.get(n.habitId), date = dayKey(n.occurredAt);
    if (!h?.name || !active.delete(h.id+':'+date)) return;
    result.push({key:h.id+':'+h.createdAt, name:h.name, date, noteId:n.id});
  });
  return result;
}

async function findInsight(clock: number, lookup: boolean) {
  const {week,from,end,months} = bounds(clock);
  // 一次读事务同时观察偏好、原件、账单和打卡。摘要计算留在事务结束后。
  const source = await db.transaction('r', [
    db.settings, db.lifeNotes, db.entries, db.categories, db.merchants, db.accounts, db.habits, db.habitChecks,
  ], async () => {
    const prefs = await insightPreferences();
    if (lookup ? (!prefs.current || prefs.week !== week) : prefs.week >= week) return;
    if (prefs.disabled.length === insightKinds.length) return;
    const data = await insightCollection(clock,from,!prefs.disabled.includes('expense'));
    const habits = prefs.disabled.includes('activity') ? [] : await habitDays(from,end);
    return { prefs, data, habits };
  });
  if (!source) return;
  const { prefs, data, habits } = source;
  const seen = new Set(prefs.seen), muted = new Set(prefs.muted);
  // 轮换候选优先级，让每天的打卡也给心愿和消费变化留出机会。
  const candidates = suggestions(data,habits,months,prefs.disabled);
  const n = insightKinds.length;
  const first = (prefs.seen.length - Number(lookup)) % n;
  const rank = (k: InsightKind) => (n + insightKinds.indexOf(k) - first) % n;
  candidates.sort((a,b)=>rank(a.kind)-rank(b.kind));
  for (const c of candidates) {
    const card = await identifySuggestion(c);
    if (muted.has(card.topic)) continue;
    if (lookup ? card.id === prefs.current : !seen.has(card.id)) return card;
  }
}

/** 仅主动打开回顾时占用一次名额。另一个标签页已领取、已略过或已关闭同类时不补发。 */
export async function claimInsight(clock = now()): Promise<boolean> {
  const candidate = await findInsight(clock,false);
  if (!candidate) return false;
  const {week} = bounds(clock);
  let claimed = false;
  await changeInsightPreferences(p=>{
    if (p.week >= week || p.disabled.includes(candidate.kind) || p.muted.includes(candidate.topic) || p.seen.includes(candidate.id)) return;
    p.week = week;
    p.current = candidate.id;
    p.seen.push(candidate.id);
    claimed = true;
  });
  return claimed;
}

export function currentInsight(clock = now()) {
  return findInsight(clock,true);
}

export function observeInsight(clock?: number) {
  return liveQuery(async () => currentInsight(clock));
}

export function insightFeedback(item: LifeInsight, action: 'skip'|'mute'|'disable') {
  return changeInsightPreferences(p=>{
    if (p.current !== item.id) return;
    p.current = '';
    if (action === 'mute' && !p.muted.includes(item.topic)) p.muted.push(item.topic);
    if (action === 'disable' && !p.disabled.includes(item.kind)) p.disabled.push(item.kind);
  });
}

export async function setInsightCategory(kind: InsightKind, enabled: boolean) {
  const active = enabled ? undefined : await currentInsight();
  await changeInsightPreferences(p=>{
    if (enabled) p.disabled = p.disabled.filter(k=>k!==kind);
    else {
      if (!p.disabled.includes(kind)) p.disabled.push(kind);
      if (active?.kind === kind && p.current === active.id) p.current = '';
    }
  });
}

export function restoreTopics() {
  return changeInsightPreferences(p=>{ p.muted = []; });
}
