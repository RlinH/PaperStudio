import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { listProviderModels } from '../src/provider.mjs';
import { agentToken, listen, stop, studio, workspace } from './fixtures.mjs';

const fixtureKey = 'fixture-catalog-key';

test('desktop model catalogs use saved provider credentials and expose only matching chat models', async (t) => {
  const apiKey = process.platform === 'win32' ? fixtureKey : undefined;
  const requests = [];
  let completion;
  const upstream = createServer(async (request, response) => {
    const metadata = { method: request.method, path: request.url, authorization: request.headers.authorization };
    response.writeHead(200, { 'Content-Type': 'application/json' });
    if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      completion = { ...metadata, body: JSON.parse(Buffer.concat(chunks)) };
      response.end(JSON.stringify({ choices: [{ message: { content: '{"ok":"ok"}' } }] }));
      return;
    }
    requests.push(metadata);
    const ids = [
      'gpt-6.2-astra', 'gpt-5.4-mini', 'gpt-5.4-mini', 'chat-latest', 'gpt-6-astra-healthcare',
      'gpt-5.4-pro', 'gpt-live-1.1', 'gpt-4o-audio-preview', 'gpt-4o-mini-search-preview', 'gpt-image-1',
      'qwen4-max', 'qwen3.8-flash', 'qwen3.8-omni-flash', 'qwen-image-3.0-pro', 'qwen-audio-3.0-asr-flash',
      'qwen3-rerank', 'qwen3.8-invalid <b>', 'deepseek-v4-flash',
      ...(apiKey ? [`gpt-6-${apiKey}`] : []),
    ];
    response.end(JSON.stringify({ data: [
      ...ids.map(id => ({ id })),
      { id: 'gpt-4o-legacy', shutdown_date: '2000-01-01' },
      null,
    ] }));
  });
  const origin = await listen(upstream);
  t.after(() => stop(upstream));
  const app = await studio(await workspace('provider-catalog-'));
  t.after(() => stop(app.server));
  const baseUrl = `${origin}/v1`;
  for (const id of ['gpt', 'qwen']) {
    const kind = apiKey && id === 'gpt' ? 'openai' : 'compatible';
    await app.request(`/providers/${id}`, { method: 'PUT', body: { kind, baseUrl, apiKey, jsonMode: 'schema' } });
  }
  await assert.rejects(app.request('/providers/gpt/models', { token: null }), { status: 401 });
  await assert.rejects(app.request('/providers/gpt/models', { token: agentToken }), { status: 403 });
  await assert.rejects(app.request('/providers/local/models'), { status: 404 });
  const gptModels = await app.request('/providers/gpt/models');
  assert.deepEqual(gptModels, { models: ['gpt-6.2-astra', 'gpt-5.4-mini', 'chat-latest'], source: 'live' });
  assert.deepEqual(await app.request('/providers/qwen/models'), {
    models: ['qwen4-max', 'qwen3.8-omni-flash', 'qwen3.8-flash'], source: 'live',
  });
  const chosen = await app.request('/providers/gpt', { method: 'PUT', body: { model: 'gpt-6.2-astra' } });
  assert.equal(chosen.hasKey, Boolean(apiKey));
  assert.deepEqual(await app.request('/providers/gpt/models'), gptModels);
  assert.equal((await app.request('/providers/gpt/test', { method: 'POST' })).ok, true);
  assert.equal(completion.path, '/v1/chat/completions');
  assert.equal(completion.authorization, apiKey && `Bearer ${apiKey}`);
  assert.equal(completion.body.model, chosen.model);
  assert.equal(completion.body.response_format.type, 'json_schema');
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ({
    method: 'GET', path: '/v1/models', authorization: apiKey && `Bearer ${apiKey}`,
  })));
  await app.request('/providers/gpt', { method: 'PUT', body: { baseUrl: 'https://catalog-fixture.invalid/v1' } });
  await assert.rejects(app.request('/providers/gpt/models'), { status: 403, code: 'REMOTE_CONSENT_REQUIRED' });
});

test('Gemini catalog lists text models across pages and preserves the key on model changes', { skip: process.platform !== 'win32' }, async t => {
  const requests = [];
  const pageToken = 'page+/two =';
  const upstream = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    requests.push({ method: request.method, route: url.pathname, page: url.searchParams.get('pageToken'),
      key: request.headers['x-goog-api-key'], authorization: request.headers.authorization });
    response.setHeader('Content-Type', 'application/json');
    const model = (id, methods = ['generateContent']) => ({ name: `models/${id}`, supportedGenerationMethods: methods });
    const payload = request.method === 'POST'
      ? { candidates: [{ content: { parts: [{ text: '{"ok":"ok"}' }] } }] }
      : url.searchParams.get('pageToken') === pageToken
        ? { models: [model('gemini-3.8-flash'), model('gemini-4-argon'), model(`gemini-4-${fixtureKey}`)] }
        : { models: [model('gemini-3.8-flash'), model('gemini-3.8-flash-tts'), model('gemini-nano-banana-2.1'),
          model('gemini-4-live'), model('gemma-3-27b-it'), model('gemini-embedding-2', ['embedContent']),
          model('gemini-batch-only', ['batchGenerateContent']), model('gemini-invalid/slash'),
          model('gemini-' + 'x'.repeat(161)), null], nextPageToken: pageToken };
    response.end(JSON.stringify(payload));
  });
  const origin = await listen(upstream);
  t.after(() => stop(upstream));
  const app = await studio(await workspace('gemini-catalog-'));
  t.after(() => stop(app.server));
  const endpoint = '/providers/gemini';
  const catalog = `${endpoint}/models`;
  const save = body => app.request(endpoint, {method: 'PUT', body});
  await assert.rejects(app.request(catalog, { token: agentToken }), { status: 403 });
  await assert.rejects(app.request(catalog), { status: 403, code: 'REMOTE_CONSENT_REQUIRED' });
  await save({ baseUrl: `${origin}/v1beta` });
  await assert.rejects(app.request(catalog), { status: 400, code: 'PROVIDER_UNCONFIGURED' });
  await save({ apiKey: fixtureKey });
  assert.deepEqual(await app.request(catalog), { models: ['gemini-4-argon', 'gemini-3.8-flash'], source: 'live' });

  await assert.rejects(save({ model: 'models/' }), { status: 400 });
  await assert.rejects(save({ model: 'models/gemini-4-argon/slash' }), { status: 400 });
  assert.equal((await save({ model: 'private-fixture-gemini' })).hasKey, true);
  const chosen = await save({ model: 'models/gemini-4-argon' });
  assert.equal(chosen.model, 'gemini-4-argon');
  assert.equal(chosen.hasKey, true);
  assert.equal((await app.request(`${endpoint}/test`, { method: 'POST' })).model, chosen.model);
  assert.deepEqual(requests, [
    { method: 'GET', route: '/v1beta/models', page: null },
    { method: 'GET', route: '/v1beta/models', page: pageToken },
    { method: 'POST', route: '/v1beta/models/gemini-4-argon:generateContent', page: null },
  ].map(value => ({ ...value, key: fixtureKey, authorization: undefined })));
});

test('Gemini catalog rejects malformed, repeated and oversized pagination tokens', async t => {
  let nextPageToken = 'same-page';
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [], nextPageToken }));
  const config = { id: 'gemini', kind: 'gemini', baseUrl: 'http://127.0.0.1:11434/v1beta', timeoutMs: 2000 };
  const models = () => listProviderModels(config, fixtureKey);
  await assert.rejects(models(), { code: 'INVALID_PROVIDER_OUTPUT' });
  assert.equal(fetch.mock.callCount(), 2);
  for (const invalid of [123, 'x'.repeat(2049), fixtureKey]) {
    nextPageToken = invalid;
    await assert.rejects(models(), { code: 'INVALID_PROVIDER_OUTPUT' });
  }
  assert.equal(fetch.mock.callCount(), 5);
});

test('model catalog rejects redirects, oversized responses and malformed provider output', async (t) => {
  let returned = new Response(JSON.stringify({ error: fixtureKey }), { status: 401 });
  const fetch = t.mock.method(globalThis, 'fetch', async () => returned);
  const config = { id: 'qwen', kind: 'compatible', baseUrl: 'http://127.0.0.1:11434/v1', timeoutMs: 2000 };
  const models = () => listProviderModels(config, fixtureKey);
  await assert.rejects(models(), { code: 'PROVIDER_HTTP_401', message: '模型列表请求失败（HTTP 401）' });
  const { arguments: [url, options] } = fetch.mock.calls[0];
  assert.equal(url, `${config.baseUrl}/models`);
  assert.equal(options.redirect, 'error');
  assert.equal(options.body, undefined);
  for (const payload of ['null', 'malformed JSON', ' '.repeat(2_000_001)]) {
    returned = new Response(payload);
    await assert.rejects(models(), { code: 'INVALID_PROVIDER_OUTPUT' });
  }
});

test('custom providers keep independent labels and models and can be removed by the desktop', async t => {
  const upstream = createServer((request, response) => {
    assert.equal(request.headers.authorization, undefined);
    response.end(JSON.stringify({data: [{id: 'org/model:free'}, {id: 'org/model:free'}, {id: 'bad<model>'}]}));
  });
  const origin = await listen(upstream);
  t.after(() => stop(upstream));
  const app = await studio(await workspace('custom-provider-'));
  t.after(() => stop(app.server));
  const write = (id, label, model) => app.request('/providers/' + id, {method:'PUT',
    body: {kind: 'compatible', label, model, baseUrl: origin + '/v1'}});
  await write('custom-team', '主审', 'org/model:free');
  await write('custom-backup', '复审', 'manual-model');
  assert.deepEqual((await app.request('/providers/custom-team/models')).models, ['org/model:free']);
  const configured = async () => (await app.request('/providers')).filter(row => row.id.startsWith('custom-'));
  assert.deepEqual((await configured()).map(r => [r.label, r.model]), [['复审','manual-model'], ['主审','org/model:free']]);
  await assert.rejects(app.request('/providers/custom-team', {method:'DELETE',token:agentToken}), {status:403});
  await assert.rejects(app.request('/providers/gpt', {method:'DELETE'}), {status:400});
  await app.request('/providers/custom-team', {method:'DELETE'});
  assert.deepEqual((await configured()).map(r => r.id), ['custom-backup']);
});

test('Anthropic model lists use the same authentication as messages, including subsequent pages', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => Response.json(url.includes('after_id=')
    ? {data:[{id:'second'}], has_more:false}
    : {data:[{id:'first'}], has_more:true, last_id:'first'}));
  const config = {id:'custom-claude', kind:'anthropic', baseUrl:'https://api.anthropic.com/v1', timeoutMs:2000};
  assert.deepEqual((await listProviderModels(config, fixtureKey)).models, ['second','first']);
  assert.equal(fetch.mock.callCount(), 2);
  for (const [i, call] of fetch.mock.calls.entries()) {
    const [url, options] = call.arguments;
    assert.equal(url, config.baseUrl + '/models' + (i ? '?after_id=first' : ''));
    assert.deepEqual(options.headers, {'x-api-key':fixtureKey, 'anthropic-version':'2023-06-01'});
  }
});

test('custom slots drop saved credentials on protocol and endpoint changes', {skip: process.platform !== 'win32'}, async t => {
  const app = await studio(await workspace('custom-credentials-'));
  t.after(() => stop(app.server));
  const save = body => app.request('/providers/custom-isolated', {method:'PUT', body});
  const baseUrl = 'https://fixture.example.invalid/v1';
  assert.equal((await save({kind:'compatible', baseUrl, apiKey:fixtureKey})).hasKey, true);
  assert.equal((await save({model:'org/name:free'})).hasKey, true);
  assert.equal((await save({kind:'anthropic',baseUrl})).hasKey, false);
  assert.equal((await save({apiKey:fixtureKey})).hasKey, true);
  assert.equal((await save({baseUrl:baseUrl+'/other'})).hasKey, false);
  await assert.rejects(save({apiKey:fixtureKey,baseUrl:''}),{status:400});
});
