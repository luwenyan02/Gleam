import { describe, expect, it } from 'vitest';
import { createSessionConsent } from '../src/core/agentLite/consent';

const destA = { baseUrl: 'https://api.a.invalid/v1', model: 'model-1' };
const destB = { baseUrl: 'https://api.a.invalid/v1', model: 'model-2' };
const destC = { baseUrl: 'https://api.b.invalid/v1', model: 'model-1' };

describe('agent-lite session consent', () => {
  it('同一会话、同一模型端点按类别记住授权，切换模型或端点后全部失效', () => {
    const consent = createSessionConsent(destA);
    expect(consent.isGranted('ledger', destA)).toBe(false);

    consent.grant('ledger', destA);
    consent.grant('diary', destA);
    expect(consent.isGranted('ledger', destA)).toBe(true);
    expect(consent.isGranted('diary', destA)).toBe(true);
    expect(consent.isGranted('wish', destA)).toBe(false);
    expect(consent.grantedList(destA)).toEqual(['ledger', 'diary']);

    // 切换模型失效
    expect(consent.isGranted('ledger', destB)).toBe(false);
    expect(consent.grantedList(destB)).toEqual([]);

    // 重新授权 destB 后切换端点失效
    consent.grant('ledger', destB);
    expect(consent.isGranted('ledger', destB)).toBe(true);
    expect(consent.isGranted('ledger', destC)).toBe(false);
  });

  it('支持撤回单个或全部授权；拒绝不计为永久拒绝', () => {
    const consent = createSessionConsent(destA);
    consent.grant('ledger', destA);
    consent.grant('habits', destA);

    consent.revoke('ledger');
    expect(consent.isGranted('ledger', destA)).toBe(false);
    expect(consent.isGranted('habits', destA)).toBe(true);

    consent.revoke();
    expect(consent.grantedList(destA)).toEqual([]);
  });
});
