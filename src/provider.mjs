import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { EnvHttpProxyAgent } from 'undici';
import { findWindowsSystemProxy } from './antigravity-proxy.mjs';
import { providerHttpError } from './provider-errors.mjs';
import { serviceError } from './studio-db.mjs';

const geminiOrigin = 'https://generativelanguage.googleapis.com';
const openaiOrigin = 'https://api.openai.com';
const qwenTokenPlanOrigin = 'https://token-plan.maas.qianwenaiapi.com';
const dashScopeOrigin = 'https://dashscope.aliyuncs.com';

export const providerDefaults = {
  qwen: { kind: 'compatible', label: 'Qwen · OpenAI 兼容', baseUrl: `${dashScopeOrigin}/compatible-mode/v1` },
  'qwen-anthropic': { kind: 'anthropic', label: 'Qwen · Anthropic 兼容', baseUrl: `${dashScopeOrigin}/apps/anthropic` },
  gpt: { kind: 'compatible', label: 'GPT', baseUrl: `${openaiOrigin}/v1` },
  deepseek: { kind: 'compatible', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
  gemini: { kind: 'gemini', label: 'Gemini', baseUrl: `${geminiOrigin}/v1beta` },
  antigravity: { kind: 'antigravity', label: 'Gemini · Antigravity', baseUrl: '' },
  codex: { kind: 'openai', label: 'Codex / OpenAI', baseUrl: `${openaiOrigin}/v1` },
  local: { kind: 'compatible', label: 'Local API', baseUrl: 'http://127.0.0.1:11434/v1' },
};

export const defaultEndpoints = {
  gemini: providerDefaults.gemini.baseUrl,
  openai: providerDefaults.codex.baseUrl,
  compatible: providerDefaults.local.baseUrl,
  anthropic: 'https://api.anthropic.com/v1',
};

function isOfficialOpenAI(kind, origin) {
  return (kind === 'openai' || kind === 'compatible') && origin === openaiOrigin;
}

export function pdfContextMode({ kind, baseUrl }) {
  if (kind === 'gemini') return 'file';
  const origin = URL.parse(baseUrl)?.origin;
  if (isOfficialOpenAI(kind, origin)) return 'file';
  return kind === 'anthropic' && origin === 'https://api.anthropic.com' ? 'file' : 'text';
}

export function isLocal(baseUrl) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseUrl).hostname);
}

export function geminiModelId(name) {
  return name.replace(/^models\//, '');
}

export function validCatalogModel({id, kind}, model) {
  const pattern = id?.startsWith('custom-') && kind !== 'gemini' ? /^[\w.][\w.:/-]{0,159}$/ : /^[\w.-]{1,160}$/;
  return typeof model === 'string' && pattern.test(model);
}

export function parseProviderUrl(raw) {
  try {
    const url = new URL(raw);
    if (!url.username && !url.password && !url.hash && !url.search &&
        (url.protocol === 'https:' || (url.protocol === 'http:' && isLocal(url)))) {
      return url.href.replace(/\/+$/, '');
    }
  } catch {
    // A single validation error keeps malformed values out of logs and responses.
  }
  throw serviceError('模型端点必须使用 HTTPS，本机回环端点可以使用 HTTP');
}

export async function protectCredential(value, encrypt) {
  if (process.platform !== 'win32') {
    throw serviceError('当前系统没有配置受操作系统保护的密钥存储', 501, 'KEY_STORE_UNAVAILABLE');
  }
  const operation = encrypt ? 'Protect' : 'Unprotect';
  const script = `Add-Type -AssemblyName System.Security; $ErrorActionPreference = 'Stop'; ` +
    `$bytes = [Convert]::FromBase64String(([Console]::In).ReadToEnd()); ` +
    `$result = [System.Security.Cryptography.ProtectedData]::${operation}($bytes, $null, 'CurrentUser'); ` +
    `[Console]::Write([Convert]::ToBase64String($result));`;
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const failure = serviceError('无法访问 Windows 用户密钥存储', 503, 'KEY_STORE_UNAVAILABLE');
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    let output = '';
    const timer = setTimeout(() => child.kill(), 15_000);
    child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    child.stdin.on('error', () => reject(failure));
    child.once('error', () => reject(failure));
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code || !/^[A-Za-z0-9+/]+=*$/.test(output)) return reject(failure);
      resolve(encrypt ? output : Buffer.from(output, 'base64').toString('utf8'));
    });
    child.stdin.end(encrypt ? Buffer.from(value, 'utf8').toString('base64') : value);
  });
}

const maxResponseBytes = 2_000_000;
const proxyByOrigin = new Map();

async function officialProxyDispatcher(origin, signal) {
  if ((process.env.no_proxy ?? process.env.NO_PROXY)?.trim() === '*') return;
  let state = proxyByOrigin.get(origin);
  if (!state) {
    state = { systemProxyExpires: 0 };
    proxyByOrigin.set(origin, state);
  }
  let proxy = (process.env.https_proxy ?? process.env.HTTPS_PROXY) || (process.env.http_proxy ?? process.env.HTTP_PROXY);
  if (!proxy && process.platform === 'win32') {
    if (Date.now() >= state.systemProxyExpires) {
      const detected = await findWindowsSystemProxy(origin, signal);
      signal.throwIfAborted();
      state.systemProxy = detected;
      state.systemProxyExpires = Date.now() + 30_000;
    }
    proxy = state.systemProxy;
  }
  if (!proxy) return;
  if (proxy !== state.proxy) {
    const dispatcher = new EnvHttpProxyAgent({ httpsProxy: proxy, httpProxy: '' });
    void state.dispatcher?.close().catch(() => {});
    state.proxy = proxy;
    state.dispatcher = dispatcher;
  }
  return state.dispatcher;
}

async function providerFetch(config, url, options) {
  const origin = new URL(url).origin;
  const officialEndpoint = (config.kind === 'gemini' && origin === geminiOrigin) || isOfficialOpenAI(config.kind, origin);
  const dispatcher = officialEndpoint ? await officialProxyDispatcher(origin, options.signal) : undefined;
  return fetch(url, { ...options, redirect: 'error', ...(dispatcher ? { dispatcher } : {}) });
}

function invalidOutput() {
  return serviceError('模型返回不符合当前任务格式的结果', 502, 'INVALID_PROVIDER_OUTPUT');
}

async function* readResponse(body) {
  const decoder = new TextDecoder();
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > maxResponseBytes) throw invalidOutput();
    yield decoder.decode(chunk, { stream: true });
  }
  yield decoder.decode();
}

export async function listProviderModels(config, key) {
  const signal = AbortSignal.timeout(Math.min(config.timeoutMs, 15_000));
  const gemini = config.kind === 'gemini';
  const anthropic = config.kind === 'anthropic';
  const headers = gemini ? { 'x-goog-api-key': key }
    : anthropic ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : key ? { Authorization: `Bearer ${key}` } : {};
  const gpt = config.id === 'gpt';
  const custom = config.id?.startsWith('custom-');
  const family = custom ? /./ : config.id === 'deepseek' ? /^deepseek-/i
    : gemini ? /^gemini-/i : gpt ? /^(?:gpt-\d|chat-latest$)/i : /^qwen(?:\d|[-.]|$)/i;
  const excluded = gemini
    ? /-(?:audio|image|video|tts|live|transcribe|embedding|omni|nano-banana|decision|robotics|computer-use)(?:-|$)/i
    : gpt
      ? /-(?:audio|realtime|live|transcri\w*|tts|search|codex|image|vision-preview|pro|healthcare|instruct|research)(?:-|$)/i
      : /-(?:audio|realtime|asr|tts|speech|image|video|embedding|rerank|captioner|mt)(?:-|$)/i;
  try {
    const path = anthropic && config.baseUrl.endsWith('/apps/anthropic') ? '/v1/models' : '/models';
    const url = new URL(config.baseUrl + path);
    const today = new Date().toISOString().slice(0, 10);
    const models = new Set();
    const pageTokens = new Set();
    while (true) {
      const response = await providerFetch(config, url.href, { method: 'GET', headers, signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw serviceError(`模型列表请求失败（HTTP ${response.status}）`, 502, `PROVIDER_HTTP_${response.status}`);
      }
      if (!response.body) throw invalidOutput();
      let raw = '';
      for await (const chunk of readResponse(response.body)) raw += chunk;
      const catalog = JSON.parse(raw);
      const list = gemini ? catalog?.models : catalog?.data;
      if (!Array.isArray(list)) throw invalidOutput();
      for (const item of list) {
        const name = gemini ? item?.name : item?.id;
        if (typeof name !== 'string') continue;
        const model = gemini ? geminiModelId(name) : name;
        if (!validCatalogModel(config, model) || (key && model.includes(key))) continue;
        if (!family.test(model) || excluded.test(model)) continue;
        if (gemini && (name === model || !Array.isArray(item.supportedGenerationMethods) ||
            !item.supportedGenerationMethods.includes('generateContent'))) continue;
        const shutdown = item.shutdown_date;
        if (typeof shutdown === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(shutdown) && shutdown <= today) continue;
        models.add(model);
      }
      const next = gemini ? catalog.nextPageToken : anthropic && catalog.has_more ? catalog.last_id : undefined;
      if (next == null || next === '') break;
      if (typeof next !== 'string' || next.length > 2048 || (key && next.includes(key)) ||
          pageTokens.has(next) || pageTokens.size >= 9) throw invalidOutput();
      pageTokens.add(next);
      url.searchParams.set(anthropic ? 'after_id' : 'pageToken', next);
    }
    return { models: [...models].sort((a, b) => b.localeCompare(a, 'en', { numeric: true })), source: 'live' };
  } catch (error) {
    if (signal.aborted) throw serviceError('模型列表请求超时', 504, 'PROVIDER_TIMEOUT');
    if (error.status) throw error;
    if (error instanceof SyntaxError) throw invalidOutput();
    throw serviceError('无法连接模型端点', 502, 'PROVIDER_NETWORK');
  }
}

function schemaFor(fields) {
  return {
    type: 'object', required: Object.keys(fields), additionalProperties: false,
    properties: Object.fromEntries(Object.entries(fields).map(([field, rule]) => [field, rule.schema ?? { type: 'string' }])),
  };
}

export function validateOutput(object, fields) {
  if (!object || Array.isArray(object) || typeof object !== 'object' ||
      Object.keys(object).length !== Object.keys(fields).length) throw invalidOutput();
  for (const [field, rule] of Object.entries(fields)) {
    const value = object[field];
    if (typeof rule === 'number'
      ? typeof value !== 'string' || value.length > rule || value.includes('\0')
      : !rule.validate(value)) throw invalidOutput();
  }
  return object;
}

function nativeRequest(config, key, system, user, fields, stream, { pdf, disableThinking, relaxGeminiArrayBounds, geminiThinkingLevel, readOutput }) {
  const { kind, model, baseUrl, temperature, maxTokens, reasoningEffort, jsonMode } = config;
  if (pdf && pdfContextMode(config) !== 'file') {
    throw serviceError('此模型接口需要使用 PDF 全文文字', 400, 'PDF_FILE_UNSUPPORTED');
  }
  const headers = { 'Content-Type': 'application/json' };
  const sampling = temperature == null ? {} : { temperature };
  const schema = readOutput ? undefined : schemaFor(fields);
  const instruction = schema ? `${system}\nReturn only a JSON object that conforms to this schema: ${JSON.stringify(schema)}.` : system;
  if (kind === 'gemini') {
    if (!key) throw serviceError('Gemini 需要 API Key', 400, 'PROVIDER_UNCONFIGURED');
    headers['x-goog-api-key'] = key;
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const parts = [{ text: user }];
    if (pdf) parts.unshift({ inlineData: { mimeType: 'application/pdf', data: pdf.base64 } });
    // Gemini expands array bounds into its output grammar. The full limits stay in the prompt and local validator.
    const responseJsonSchema = schema && relaxGeminiArrayBounds
      ? JSON.parse(JSON.stringify(schema, (name, value) => name === 'maxItems' ? undefined : value))
      : schema;
    return {
      url: `${baseUrl}/models/${encodeURIComponent(geminiModelId(model))}:${action}`, headers,
      body: { systemInstruction: { parts: [{ text: instruction }] }, contents: [{ role: 'user', parts }],
        generationConfig: { ...sampling, ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
          ...(geminiThinkingLevel ? {thinkingConfig: {thinkingLevel: geminiThinkingLevel}} : {}),
          responseMimeType: 'application/json', responseJsonSchema } },
    };
  }
  if (kind === 'anthropic') {
    if (!key) throw serviceError('Anthropic 需要 API Key', 400, 'PROVIDER_UNCONFIGURED');
    Object.assign(headers, { 'x-api-key': key, 'anthropic-version': '2023-06-01' });
    const messages = baseUrl.endsWith('/apps/anthropic') ? '/v1/messages' : '/messages';
    const content = pdf ? [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.base64 } },
      { type: 'text', text: user },
    ] : user;
    return { url: `${baseUrl}${messages}`, headers, body: { model, stream, system: instruction, messages: [{ role: 'user', content }], max_tokens: maxTokens ?? 4096, ...sampling } };
  }
  if (key) headers.Authorization = `Bearer ${key}`;
  const content = pdf ? [
    { type: 'file', file: { filename: pdf.filename, file_data: `data:application/pdf;base64,${pdf.base64}` } },
    { type: 'text', text: user },
  ] : user;
  const body = {
    model, stream, ...sampling,
    messages: [{ role: 'system', content: instruction }, { role: 'user', content }],
  };
  const origin = URL.parse(baseUrl)?.origin;
  if (disableThinking && origin === 'https://api.deepseek.com') body.thinking = {type: 'disabled'};
  if (disableThinking && kind === 'compatible' && (origin === qwenTokenPlanOrigin || origin === dashScopeOrigin) &&
      /^(?:qwen4-max|qwen3\.8-(?:flash|max))(?:-|$)/.test(model)) {
    body.enable_thinking = false;
  }
  if (kind === 'openai') {
    body.store = false;
    if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  }
  if (stream && (kind === 'openai' || isOfficialOpenAI(kind, origin) || origin === qwenTokenPlanOrigin || origin === dashScopeOrigin)) {
    body.stream_options = { include_usage: true };
  }
  if (maxTokens) body[kind === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
  if (jsonMode === 'schema' && schema) body.response_format = { type: 'json_schema', json_schema: { name: 'paperstudio_result', schema, strict: true } };
  if (jsonMode === 'object' || jsonMode === 'schema' && !schema) body.response_format = { type: 'json_object' };
  return { url: `${baseUrl}/chat/completions`, headers, body };
}

function outputChunk(kind, value) {
  if (kind === 'gemini') {
    return { text: value.candidates?.[0]?.content?.parts?.filter((part) => !part.thought).map((part) => part.text ?? '').join(''), usage: value.usageMetadata };
  }
  if (kind === 'anthropic') {
    return { text: value.delta?.text ?? value.content?.filter((part) => part.type === 'text').map((part) => part.text).join(''), usage: value.usage ?? value.message?.usage };
  }
  return { text: value.choices?.[0]?.delta?.content ?? value.choices?.[0]?.message?.content, usage: value.usage };
}

function normalizedUsage(kind, usage) {
  if (!usage) return null;
  const tokens = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const sum = (base, ...reported) => base === null ? null : tokens(base + reported.reduce((total, count) => total + (tokens(count) ?? 0), 0));
  let inputTokens = tokens(usage.prompt_tokens ?? usage.input_tokens);
  let outputTokens = tokens(usage.completion_tokens ?? usage.output_tokens);
  let cachedInputTokens = tokens(usage.prompt_tokens_details?.cached_tokens) ?? tokens(usage.cached_tokens);
  if (kind === 'gemini') {
    inputTokens = sum(tokens(usage.promptTokenCount), usage.toolUsePromptTokenCount);
    outputTokens = sum(tokens(usage.candidatesTokenCount), usage.thoughtsTokenCount);
    cachedInputTokens = tokens(usage.cachedContentTokenCount);
  } else if (kind === 'anthropic') {
    cachedInputTokens = tokens(usage.cache_read_input_tokens);
    inputTokens = tokens(usage.prompt_tokens) ?? sum(tokens(usage.input_tokens), cachedInputTokens, usage.cache_creation_input_tokens);
  }
  const totalTokens = tokens(usage.totalTokenCount ?? usage.total_tokens) ??
    (inputTokens !== null && outputTokens !== null ? tokens(inputTokens + outputTokens) : null);
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens, cost: null };
}

export async function requestModel(config, key, system, input, fields, signal, onPartial, options = {}) {
  const stream = Boolean(onPartial) && config.stream;
  const { url, headers, body } = nativeRequest(config, key, system, JSON.stringify(input), fields, stream, options);
  const timeout = AbortSignal.timeout(config.timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let geminiExhausted = false;
  let geminiBlocked = false;
  try {
    const response = await providerFetch(config, url, {
      method: 'POST', headers, body: JSON.stringify(body), signal: requestSignal,
    });
    if (!response.ok) {
      if (config.kind === 'gemini' && options.relaxGeminiArrayBounds) {
        throw await providerHttpError(response, config, requestSignal);
      }
      await response.body?.cancel();
      throw serviceError(`模型请求失败（HTTP ${response.status}）`, 502, `PROVIDER_HTTP_${response.status}`);
    }
    let raw = '';
    let usage = null;
    let pending = '';
    function append(value) {
      if (value?.error) throw serviceError('模型返回请求错误', 502, 'PROVIDER_RESPONSE_ERROR');
      if (config.kind === 'gemini') {
        const finish = value?.candidates?.[0]?.finishReason;
        const unsafe = ['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'];
        geminiExhausted ||= finish === 'MAX_TOKENS';
        geminiBlocked ||= unsafe.includes(finish) || unsafe.includes(value?.promptFeedback?.blockReason);
      }
      const chunk = outputChunk(config.kind, value ?? {});
      if (typeof chunk.text === 'string') raw += chunk.text;
      if (key && raw.includes(key)) throw invalidOutput();
      if (chunk.usage) usage = { ...usage, ...chunk.usage,
        prompt_tokens_details: { ...usage?.prompt_tokens_details, ...chunk.usage.prompt_tokens_details } };
    }
    const eventStream = response.headers.get('content-type')?.includes('text/event-stream');
    for await (const chunk of readResponse(response.body)) {
      pending += chunk;
      if (!eventStream) continue;
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line.startsWith('data:') && line.slice(5).trim() !== '[DONE]') append(JSON.parse(line.slice(5)));
        newline = pending.indexOf('\n');
      }
      const visible = key ? raw.slice(0, Math.max(0, raw.length - key.length + 1)) : raw;
      onPartial?.(visible);
    }
    if (!eventStream) append(JSON.parse(pending));
    else if (pending.trim().startsWith('data:') && pending.slice(5).trim() !== '[DONE]') append(JSON.parse(pending.slice(5)));
    const json = raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
    const result = options.readOutput ? options.readOutput(json) : validateOutput(JSON.parse(json), fields);
    if (result == null) throw invalidOutput();
    return { result, usage: normalizedUsage(config.kind, usage) };
  } catch (error) {
    if (signal?.aborted) throw serviceError('已取消', 409, 'CANCELLED');
    if (timeout.aborted) throw serviceError('模型请求超时', 504, 'PROVIDER_TIMEOUT');
    if (error instanceof SyntaxError || error.code === 'INVALID_PROVIDER_OUTPUT') {
      if (geminiBlocked) throw serviceError('Gemini 未返回结果，生成请求触发了内容过滤', 502, 'GEMINI_CONTENT_BLOCKED');
      if (geminiExhausted) throw serviceError('Gemini 的推理和作答达到输出 Token 上限，未完整返回审稿结果', 502, 'GEMINI_MAX_TOKENS');
      throw invalidOutput();
    }
    if (error.status) throw error;
    throw serviceError('无法连接模型端点', 502, 'PROVIDER_NETWORK');
  }
}
