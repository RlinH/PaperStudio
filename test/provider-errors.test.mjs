import assert from 'node:assert/strict';
import test from 'node:test';
import { providerHttpError } from '../src/provider-errors.mjs';

const gemini = { kind: 'gemini' };
const schemaMessage = 'The specified schema produces a constraint that has too many states for serving.';
const sensitive = 'fixture-key and private document text';

function failure(code, message, details, status = code === 404 ? 'NOT_FOUND' : 'INVALID_ARGUMENT') {
  return Response.json({ error: { code, status, message, details } }, { status: code });
}

test('Gemini diagnostics keep the HTTP status and expose only fixed copy', async () => {
  const cases = [
    [failure(400, `${schemaMessage} ${sensitive}`), 'GEMINI_SCHEMA_COMPLEXITY', /结构化输出/],
    [failure(404, `models/fixture-key is not found for API version v1beta, or is not supported for generateContent. ${sensitive}`),
      'GEMINI_MODEL_UNAVAILABLE', /模型不可用/],
    [failure(400, sensitive, [{ '@type': 'type.googleapis.com/google.rpc.BadRequest',
      fieldViolations: [{ field: 'generation_config.temperature', description: sensitive }] }]),
      'GEMINI_GENERATION_CONFIG', /生成参数/],
    [failure(400, sensitive, [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID',
      metadata: { key: sensitive } }]), 'GEMINI_KEY_INVALID', /密钥/],
    [failure(400, `The document has no pages. ${sensitive}`), 'GEMINI_PDF_INPUT', /PDF/],
    [new Response(sensitive, { status: 413 }), 'GEMINI_REQUEST_TOO_LARGE', /大小限制/],
    [new Response(sensitive, { status: 429 }), 'GEMINI_RATE_LIMIT', /配额/],
  ];
  for (const [response, code, message] of cases) {
    const error = await providerHttpError(response, gemini);
    assert.equal(error.status, 502);
    assert.equal(error.statusCode, 502);
    assert.equal(error.providerStatus, response.status);
    assert.equal(error.code, code);
    assert.match(error.message, message);
    assert.ok(error.message.endsWith(`（HTTP ${response.status}）`));
    assert.doesNotMatch(`${error.stack}\n${JSON.stringify(error)}`, /fixture-key|private document text/);
  }
});

test('unclassified errors preserve the existing generic error and skip messages from other providers', async () => {
  const entries = [
    [new Response(sensitive, { status: 400 }), gemini],
    [failure(400, `Echoed input: ${schemaMessage} ${sensitive}`), gemini],
    [failure(400, schemaMessage, undefined, 'FAILED_PRECONDITION'), gemini],
    [Response.json({ error: { code: 404, status: 'INVALID_ARGUMENT', message: schemaMessage } }, { status: 400 }), gemini],
    [failure(400, schemaMessage), { kind: 'compatible' }],
  ];
  for (const [response, config] of entries) {
    const error = await providerHttpError(response, config);
    assert.equal(error.code, 'PROVIDER_HTTP_400');
    assert.equal(error.message, '模型请求失败（HTTP 400）');
  }
});

test('Gemini stops reading oversized error responses and never exposes a stream failure', async () => {
  let cancelled = false;
  const oversized = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('字'.repeat(8192))); },
    cancel() { cancelled = true; },
  });
  const broken = new ReadableStream({ start(controller) { controller.error(new Error(sensitive)); } });
  for (const stream of [oversized, broken]) {
    const error = await providerHttpError(new Response(stream, { status: 400 }), gemini);
    assert.equal(error.code, 'PROVIDER_HTTP_400');
    assert.equal(error.message, '模型请求失败（HTTP 400）');
  }
  assert.equal(cancelled, true);
});

test('an abort interrupts an incomplete provider error response', async () => {
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  const controller = new AbortController();
  const pending = providerHttpError(new Response(stream, { status: 400 }), gemini, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(cancelled, true);
});
