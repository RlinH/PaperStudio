import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providerDefaults, requestModel } from '../src/provider.mjs';

function fixture(t, kind, response, { stream = false, baseUrl = 'https://provider-fixture.invalid/v1' } = {}) {
  const body = stream ? response.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n' : JSON.stringify(response);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(body, {
    headers: { 'Content-Type': stream ? 'text/event-stream' : 'application/json' },
  }));
  const config = { kind, baseUrl, model: 'text-fixture', timeoutMs: 2000, stream };
  return {
    run: () => requestModel(config, 'fixture-key', 'Return the answer.', { check: 'ok' }, { ok: 16 }, undefined, stream ? () => {} : undefined),
    request: () => JSON.parse(fetch.mock.calls[0].arguments[1].body),
  };
}

test('OpenAI and Qwen request final streaming usage and preserve the reported cache tokens', async (t) => {
  for (const [kind, baseUrl] of [['openai', undefined], ['compatible', providerDefaults.qwen.baseUrl]]) {
    const provider = fixture(t, kind, [
      { choices: [{ delta: { content: '{"ok":"ok"}' } }], usage: null },
      { choices: [], usage: { prompt_tokens: 3000, prompt_tokens_details: { cached_tokens: 2048 } } },
      { choices: [], usage: { completion_tokens: 11, total_tokens: 3011, prompt_tokens_details: { audio_tokens: 0 } } },
    ], { stream: true, baseUrl });
    assert.deepEqual((await provider.run()).usage, {
      inputTokens: 3000, outputTokens: 11, cachedInputTokens: 2048, totalTokens: 3011, cost: null,
    });
    assert.deepEqual(provider.request().stream_options, { include_usage: true });
    t.mock.restoreAll();
  }
});

test('Compatible providers keep a documented flat cache count and do not request unknown stream options', async (t) => {
  const provider = fixture(t, 'compatible', [
    { choices: [{ delta: { content: '{"ok":"ok"}' } }] },
    { usage: { prompt_tokens: 50, completion_tokens: 6, cached_tokens: 0 } },
  ], { stream: true });
  assert.deepEqual((await provider.run()).usage, {
    inputTokens: 50, outputTokens: 6, cachedInputTokens: 0, totalTokens: 56, cost: null,
  });
  assert.equal(provider.request().stream_options, undefined);
});

test('Anthropic adds both reported cache buckets to input while showing only cache reads', async (t) => {
  const provider = fixture(t, 'anthropic', [
    { type: 'message_start', message: { usage: { input_tokens: 37, cache_creation_input_tokens: 100, cache_read_input_tokens: 2048, output_tokens: 1 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"ok":"ok"}' } },
    { type: 'message_delta', usage: { output_tokens: 11 } },
  ], { stream: true });
  assert.deepEqual((await provider.run()).usage, {
    inputTokens: 2185, outputTokens: 11, cachedInputTokens: 2048, totalTokens: 2196, cost: null,
  });
});

test('Gemini preserves its total, counts reasoning as output and cached prompt tokens as input', async (t) => {
  const provider = fixture(t, 'gemini', {
    candidates: [{ content: { parts: [{ thought: true, text: 'Internal reasoning.' }, { text: '{"ok":"ok"}' }] } }],
    usageMetadata: { promptTokenCount: 2253, cachedContentTokenCount: 1024, toolUsePromptTokenCount: 5,
      candidatesTokenCount: 10, thoughtsTokenCount: 184, totalTokenCount: 2452 },
  });
  const { result, usage } = await provider.run();
  assert.deepEqual(result, { ok: 'ok' });
  assert.deepEqual(usage, { inputTokens: 2258, outputTokens: 194, cachedInputTokens: 1024, totalTokens: 2452, cost: null });
});

test('Missing usage and missing cache counts remain unknown', async (t) => {
  const choices = [{ message: { content: '{"ok":"ok"}' } }];
  assert.equal((await fixture(t, 'compatible', { choices }).run()).usage, null);
  t.mock.restoreAll();
  assert.deepEqual((await fixture(t, 'compatible', { choices, usage: { prompt_tokens: 50 } }).run()).usage, {
    inputTokens: 50, outputTokens: null, cachedInputTokens: null, totalTokens: null, cost: null,
  });
});
