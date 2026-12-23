import { formatFen } from '../money';
import { isObject } from '../mcpSchema';
import { moneyText } from '../repo/ledgerAnchors';
import type { LiteTrialExcludedItem, LiteTrialLinkedItem } from './tools';

export interface MoneyTrialInfo {
  ref: string;
  group: number;
  changed: boolean;
  excluded: LiteTrialExcludedItem[];
  linkedRefundsExcluded: LiteTrialLinkedItem[];
  totalFen: number;
  originalTotalFen: number;
}

export interface MoneyCheckInput {
  localTotals?: ReadonlySet<number>;
  reply: string;
  userQuestion: string;
  observations: ReadonlyArray<{ tool: string; args: unknown; value: unknown }>;
  trials: ReadonlyArray<MoneyTrialInfo>;
}

export interface MoneyCheckResult {
  reply: string;
  unverifiedAmounts: string[];
}

const CNY_UNIT_SHIFT: Record<string, number> = {
  '分钱': 0,
  '元': 2,
  '块': 2,
  '块钱': 2,
  '百元': 4,
  '百块': 4,
  '百块钱': 4,
  '千元': 5,
  '千块': 5,
  '千块钱': 5,
  '万元': 6,
  '万块': 6,
  '万块钱': 6,
  '亿元': 10,
  '亿块': 10,
  '亿块钱': 10,
};

function scaledDecimalStringToFen(decimal: string, shift: number): number | undefined {
  const clean = decimal.replace(/,/g, '').trim();
  const neg = clean.startsWith('-');
  const body = neg || clean.startsWith('+') ? clean.slice(1) : clean;
  if (!/^\d+(?:\.\d+)?$/.test(body)) return undefined;
  const [whole, dec = ''] = body.split('.');
  if (dec.length > shift) return undefined;
  const digits = (whole.replace(/^0+(?=\d)/, '') || '0') + dec.padEnd(shift, '0');
  const fen = Number(digits);
  if (!Number.isSafeInteger(fen)) return undefined;
  return neg && fen !== 0 ? -fen : fen;
}

function extractCnyMentions(text: string): { amounts: number[]; unparsed: string[] } {
  const normalized = moneyText(text).replace(/￥/g, '¥');
  const tokenRe = /([+-]?[ \t]*¥[ \t]*)?([+-]?)(\d+(?:[,.]\d+)*)(?:[ \t]*([百千万亿]?(?:元|块钱?)|分钱|[\p{Script=Han}]{1,3}元))?/gu;
  const amounts: number[] = [];
  const unparsed: string[] = [];
  let cursor = 0;

  for (const m of normalized.matchAll(tokenRe)) {
    const [full, symbol, sign, raw, unit] = m;
    const index = m.index!;
    const end = index + full.length;
    if (index < cursor) continue;

    if (symbol || unit) {
      const unitShift = unit !== undefined ? CNY_UNIT_SHIFT[unit] : 2;
      const isForeignOnly = !symbol && unitShift === undefined;
      if (isForeignOnly) {
        cursor = end;
        continue;
      }
      const prev = normalized.slice(cursor, index);
      const valid =
        unitShift !== undefined &&
        /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(raw) &&
        !(symbol && /[+-]/.test(symbol) && sign) &&
        !/[¥+\-]$/.test(prev) &&
        !/^(?:元|块钱?|分钱)/.test(normalized.slice(end));
      if (valid) {
        const fen = scaledDecimalStringToFen((sign === '-' || symbol?.includes('-') ? '-' : '') + raw, unitShift);
        if (fen !== undefined) {
          amounts.push(fen);
          cursor = end;
          continue;
        }
      }
      const label = full.trim();
      if (label) unparsed.push(label);
      cursor = end;
      continue;
    }

    const before = index > 0 ? normalized[index - 1] : '';
    const after = end < normalized.length ? normalized[end] : '';
    if (/[a-zA-Z0-9./-]/.test(before) || /[a-zA-Z0-9./%％-]/.test(after)) continue;
    if (/^(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{2})$/.test(raw)) {
      const fen = scaledDecimalStringToFen((sign === '-' ? '-' : '') + raw, 2);
      if (fen !== undefined) amounts.push(fen);
      cursor = end;
    }
  }

  return { amounts, unparsed };
}

export function extractCnyAmountsFen(text: string): number[] {
  return extractCnyMentions(text).amounts;
}

function addFenValues(value: unknown, allowed: Set<number>): void {
  if (Array.isArray(value)) {
    for (const item of value) addFenValues(item, allowed);
    return;
  }
  if (!isObject(value) || value.stale === true) return;
  for (const [key, item] of Object.entries(value)) {
    if (key.endsWith('Fen') && typeof item === 'number' && Number.isSafeInteger(item)) {
      allowed.add(item);
      allowed.add(Math.abs(item));
    } else {
      addFenValues(item, allowed);
    }
  }
}

export function applyMoneyCheck(input: MoneyCheckInput): MoneyCheckResult {
  const allowed = new Set(input.localTotals);
  const allowedUnparsed = new Set<string>();
  for (const obs of input.observations) {
    addFenValues(obs.value, allowed);
    if (
      obs.tool === 'web_search' &&
      isObject(obs.value) &&
      obs.value.stale !== true &&
      typeof obs.value.content === 'string'
    ) {
      const webMentions = extractCnyMentions(obs.value.content);
      for (const fen of webMentions.amounts) {
        allowed.add(fen);
        allowed.add(Math.abs(fen));
      }
      for (const raw of webMentions.unparsed) allowedUnparsed.add(raw);
    }
  }
  for (const trial of input.trials) {
    allowed.add(trial.totalFen);
    allowed.add(trial.originalTotalFen);
    allowed.add(Math.abs(trial.originalTotalFen - trial.totalFen));
    for (const item of [...trial.excluded, ...trial.linkedRefundsExcluded]) {
      allowed.add(item.amountFen);
      allowed.add(Math.abs(item.amountFen));
    }
  }
  const questionMentions = extractCnyMentions(input.userQuestion);
  for (const fen of questionMentions.amounts) {
    allowed.add(fen);
    allowed.add(Math.abs(fen));
  }
  for (const raw of questionMentions.unparsed) allowedUnparsed.add(raw);

  const replyMentions = extractCnyMentions(input.reply);
  const replyAmounts = replyMentions.amounts;
  const unverifiedSeen = new Set<string>();
  const unverifiedAmounts: string[] = [];
  for (const fen of replyAmounts) {
    if (!allowed.has(fen) && !allowed.has(Math.abs(fen))) {
      const label = `${formatFen(fen)} 元`;
      if (!unverifiedSeen.has(label)) {
        unverifiedSeen.add(label);
        unverifiedAmounts.push(label);
      }
    }
  }
  for (const rawLabel of replyMentions.unparsed) {
    if (!allowedUnparsed.has(rawLabel) && !unverifiedSeen.has(rawLabel)) {
      unverifiedSeen.add(rawLabel);
      unverifiedAmounts.push(rawLabel);
    }
  }

  const appendices: string[] = [];
  for (const trial of input.trials) {
    if (trial.changed) {
      if (replyAmounts.includes(trial.originalTotalFen) && !replyAmounts.includes(trial.totalFen)) {
        appendices.push(
          `当前试算已调整，最新合计为 ${formatFen(trial.totalFen)} 元（原合计 ${formatFen(trial.originalTotalFen)} 元），请以下方试算卡片为准。`,
        );
      }
    } else if (trial.excluded.length > 0) {
      appendices.push(
        `本次仅查看试算状态，已维持此前排除的 ${trial.excluded.length} 笔流水，当前试算合计为 ${formatFen(trial.totalFen)} 元（原合计 ${formatFen(trial.originalTotalFen)} 元）。`,
      );
    } else {
      appendices.push(
        `本次仅查看试算状态，未排除任何流水，当前仍为原始合计 ${formatFen(trial.originalTotalFen)} 元。`,
      );
    }
  }

  if (unverifiedAmounts.length) {
    appendices.push(`以下金额无法与本次查询结果对应，请以账本为准：${unverifiedAmounts.join('、')}`);
  }

  const reply = appendices.length
    ? [input.reply.trim(), ...appendices].filter(Boolean).join('\n\n')
    : input.reply;

  return { reply, unverifiedAmounts };
}
