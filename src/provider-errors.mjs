import { serviceError } from './studio-db.mjs';

const maxErrorBytes = 16 * 1024;

async function readErrorBody(body, signal) {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return JSON.parse(text + decoder.decode())?.error;
      bytes += value.byteLength;
      if (bytes > maxErrorBytes) return;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function geminiDiagnostic(status, error) {
  if (status === 413) return ['GEMINI_REQUEST_TOO_LARGE', 'Gemini 请求超出大小限制，请缩小发送范围'];
  if (status === 429) return ['GEMINI_RATE_LIMIT', 'Gemini 请求达到频率或配额限制，请稍后重试或检查配额'];
  if (error?.code !== status) return;
  const message = typeof error.message === 'string' ? error.message : '';
  if (status === 404 && error.status === 'NOT_FOUND' &&
      /^models\/[\w.-]+ is not found for API version [\w.]+, or is not supported for (?:stream)?generateContent\b/i.test(message)) {
    return ['GEMINI_MODEL_UNAVAILABLE', '当前 Gemini 模型不可用或不支持生成，请在设置中刷新模型列表'];
  }
  if (status !== 400 || error.status !== 'INVALID_ARGUMENT') return;
  // Provider text is a classification signal only. Every displayed message is fixed.
  if (message.startsWith('The specified schema produces a constraint that has too many states for serving.')) {
    return ['GEMINI_SCHEMA_COMPLEXITY', 'Gemini 无法处理当前任务的结构化输出约束'];
  }
  const details = Array.isArray(error.details) ? error.details : [];
  if (details.some(detail => detail?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' &&
      detail.reason === 'API_KEY_INVALID')) {
    return ['GEMINI_KEY_INVALID', 'Gemini API Key 无效，请检查设置中的密钥'];
  }
  const configField = /^(?:GenerateContentRequest\.)?generation_?config(?:\.|\b)/i;
  if (configField.test(message) || details.some(detail => detail?.['@type'] === 'type.googleapis.com/google.rpc.BadRequest' &&
      Array.isArray(detail.fieldViolations) && detail.fieldViolations.some(item =>
        typeof item?.field === 'string' && configField.test(item.field)))) {
    return ['GEMINI_GENERATION_CONFIG', 'Gemini 拒绝了当前生成参数，请检查模型设置'];
  }
  if (/^(?:The (?:PDF|document) (?:has no pages|has too many pages|is too large)|No pages found in (?:the )?PDF|Invalid PDF|Unsupported MIME type: application\/pdf)\b/i.test(message)) {
    return ['GEMINI_PDF_INPUT', 'Gemini 无法处理此 PDF，请检查文件格式、页数和大小'];
  }
}

export async function providerHttpError(response, config, signal) {
  const { body, status } = response;
  const gemini = config.kind === 'gemini';
  let errorBody;
  if (gemini && body && (status === 400 || status === 404)) {
    errorBody = await readErrorBody(body, signal);
  } else {
    void body?.cancel().catch(() => {});
  }
  signal?.throwIfAborted();
  const diagnostic = gemini ? geminiDiagnostic(status, errorBody) : undefined;
  const [code, message] = diagnostic ?? [`PROVIDER_HTTP_${status}`, '模型请求失败'];
  return Object.assign(serviceError(`${message}（HTTP ${status}）`, 502, code), { providerStatus: status });
}
