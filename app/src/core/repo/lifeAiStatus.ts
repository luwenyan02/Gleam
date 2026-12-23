import { normalizeHttpsAiBaseUrl } from '../aiChatOptions';
import { getActiveAiConfig } from './aiProviderRepo';
import { AiConfigError } from './aiRepo';
import { getSetting, setSetting } from './settingsRepo';

export type LifeAiDestination = { baseUrl: string; model: string };
export type LifeAiStatus =
  | { kind: 'ready' | 'disabled'; destination: LifeAiDestination }
  | { kind: 'configuration' | 'key' | 'unavailable'; message: string };

/** 每次操作读取当前绑定的凭据，不在界面、状态或授权里保存密钥。 */
export async function getLifeAiStatus(): Promise<LifeAiStatus> {
  try {
    const { baseUrl, model, apiKey } = await getActiveAiConfig();
    if (!baseUrl.trim() || !model.trim()) {
      return { kind: 'configuration', message: '请先配置 AI 接口和模型' };
    }
    try { normalizeHttpsAiBaseUrl(baseUrl); }
    catch { return { kind: 'configuration', message: '请检查 AI 接口地址' }; }
    if (!apiKey?.trim()) return { kind: 'key', message: '当前 AI 接口缺少密钥' };
    const enabled = await getSetting('life.aiEnabled');
    return {
      kind: enabled === true ? 'ready' : 'disabled',
      destination: { baseUrl: baseUrl.trim(), model: model.trim() },
    };
  } catch {
    return { kind: 'unavailable', message: '暂时无法读取 AI 配置或密钥，请重试' };
  }
}

export async function requireLifeAiConfig() {
  const status = await getLifeAiStatus();
  if ('destination' in status) return status;
  if (status.kind === 'unavailable') throw new Error(status.message);
  throw new AiConfigError(status.message);
}

/** 仅在用户确认开启后调用。弹窗期间可能切换服务，不能将授权转给新目标。 */
export async function enableLifeAi(expected: LifeAiDestination, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const { destination, kind } = await requireLifeAiConfig();
  if (destination.baseUrl !== expected.baseUrl || destination.model !== expected.model) {
    throw new Error('AI 配置已变化，请重新确认');
  }
  signal?.throwIfAborted();
  if (kind === 'disabled') await setSetting('life.aiEnabled', true);
}
