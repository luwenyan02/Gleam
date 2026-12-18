/**
 * 拾光 · AI 连接测试安全诊断
 * 诊断提示仅用于不含用户隐私数据的「测试连接」最小探针。
 * 只读取有界错误正文并匹配固定安全错误码白名单，绝不回显原始响应文本、URL 或密钥。
 */

const MAX_ERROR_BYTES = 8_192;

export class ConnectionTestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionTestError';
  }
}

/** 仅供本地分类，禁止记录或回显正文。 */
export async function readBoundedText(res: Response): Promise<string> {
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      let bytes = 0;
      try {
        while (bytes < MAX_ERROR_BYTES) {
          const { done, value } = await reader.read();
          if (done) break;
          const remaining = MAX_ERROR_BYTES - bytes;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          bytes += slice.byteLength;
          text += decoder.decode(slice, { stream: true });
        }
        text += decoder.decode();
      } finally {
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      return text;
    }
    return (await res.text()).slice(0, MAX_ERROR_BYTES);
  } catch {
    return '';
  }
}

function extractSafeErrorCodes(raw: string): Set<string> {
  const codes = new Set<string>();
  if (!raw.trimStart().startsWith('{')) return codes;
  try {
    const data = JSON.parse(raw) as {
      code?: unknown;
      type?: unknown;
      error?: { code?: unknown; type?: unknown } | null;
    };
    for (const candidate of [data?.error?.code, data?.code, data?.error?.type, data?.type]) {
      if (typeof candidate === 'string') {
        const normalized = candidate.trim().toLowerCase();
        if (normalized && normalized.length <= 80) codes.add(normalized);
      }
    }
  } catch {
    // 非 JSON 或截断正文直接按状态码回退，不透传原文。
  }
  return codes;
}

function hasAny(codes: Set<string>, targets: readonly string[]): boolean {
  return targets.some((target) => codes.has(target));
}

/** 把连接测试的非 2xx 响应映射为可排查的固定中文提示，不透传任何上游自由文本。 */
export async function formatConnectionTestHttpError(res: Response): Promise<string> {
  const codes = extractSafeErrorCodes(await readBoundedText(res));
  const status = res.status;

  if (status === 401) {
    return 'API Key 无效或已过期（401），请检查密钥与所选平台';
  }
  if (status === 403) {
    if (hasAny(codes, ['allocationquota.freetieronly'])) {
      return '免费额度已用完且开启了用完即停（403），请在平台关闭或充值';
    }
    if (hasAny(codes, ['arrearage', 'accountarrearage', 'insufficient_balance'])) {
      return '平台账号余额不足或已欠费（403），请检查账单状态';
    }
    if (hasAny(codes, ['workspace.accessdenied'])) {
      return '当前业务空间无访问权限（403），请检查 API Key 所属空间';
    }
    if (hasAny(codes, ['model.accessdenied', 'accessdenied.unpurchased', 'accessdenied', 'access_denied', 'permission_error', 'forbidden'])) {
      return '无权调用此模型（403），请检查模型开通或密钥授权范围';
    }
    return '请求被拒绝（403）：模型未授权、未开通，或免费额度用完即停';
  }
  if (status === 404) {
    if (hasAny(codes, ['model_not_found', 'modelnotfound', 'invalidmodel'])) {
      return '当前模型不可用或不存在（404），请核对模型名';
    }
    return '模型或接口地址不可用（404），请核对模型名与 API 地址';
  }
  if (status === 400) {
    if (hasAny(codes, ['model_not_found', 'modelnotfound', 'invalidmodel', 'model_not_supported'])) {
      return '当前模型不可用或不受支持（400），请核对模型名';
    }
    if (hasAny(codes, ['allocationquota.freetieronly'])) {
      return '免费额度已用完且开启了用完即停（400），请在平台关闭或充值';
    }
    if (hasAny(codes, ['arrearage', 'accountarrearage', 'insufficient_balance'])) {
      return '平台账号余额不足或已欠费（400），请检查账单状态';
    }
    return '请求参数不兼容或模型名无效（400），请检查模型与接口设置';
  }
  if (status === 429) {
    if (hasAny(codes, ['insufficient_quota', 'quotaexhausted', 'allocationquota', 'allocationquota.freetieronly'])) {
      return '接口配额或余额不足（429），请检查平台额度';
    }
    return '接口请求过于频繁，已触发限流（429），请稍后重试';
  }
  if (status === 402) {
    return '平台账号余额不足（402），请充值后重试';
  }
  if (status === 422) {
    return '请求参数不被接口接受（422），请检查模型与接口设置';
  }
  if (status >= 500 && status <= 599) {
    return `AI 服务暂时异常（${status}），请稍后重试`;
  }
  return `AI 接口返回异常状态（${status}），请检查 API 地址与模型`;
}
