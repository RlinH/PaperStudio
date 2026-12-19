import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { Agent, ProxyAgent } from 'undici';
import { listProviderModels, providerDefaults, requestModel } from '../src/provider.mjs';

const gemini = { ...providerDefaults.gemini, model: 'fixture-model', timeoutMs: 2000 };
const fixtureKey = 'fixture-key-for-provider-proxy-tests';
const request = config => requestModel(config, fixtureKey, 'Fixture prompt', {}, { ok: 8 });

function setProxyEnv(t, https_proxy, no_proxy) {
  const previous = { https_proxy: process.env.https_proxy, no_proxy: process.env.no_proxy };
  Object.assign(process.env, { https_proxy, no_proxy });
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test('official Gemini requests use a CONNECT tunnel without exposing the API key to the proxy', async t => {
  const proxy = createServer();
  const connections = [];
  proxy.on('connect', (req, socket) => {
    connections.push({ target: req.url, key: req.headers['x-goog-api-key'] });
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  setProxyEnv(t, `http://127.0.0.1:${proxy.address().port}`, '');

  await assert.rejects(request(gemini), { code: 'PROVIDER_NETWORK' });
  await assert.rejects(listProviderModels(gemini, fixtureKey), { code: 'PROVIDER_NETWORK' });
  assert.deepEqual(connections, Array.from({length: 2}, () => ({ target: 'generativelanguage.googleapis.com:443', key: undefined })));
});

test('official OpenAI and compatible requests tunnel without exposing the bearer key to the proxy', async t => {
  const proxy = createServer();
  const connections = [];
  proxy.on('connect', (req, socket) => {
    connections.push({ target: req.url, authorization: req.headers.authorization });
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  setProxyEnv(t, `http://127.0.0.1:${proxy.address().port}`, '');

  const nativeFetch = globalThis.fetch;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.dispatcher) return nativeFetch(url, options);
    throw new Error('Expected local proxy dispatch');
  });
  const openai = { ...providerDefaults.codex, model: 'fixture-model', timeoutMs: 2000 };
  const configs = [openai, { ...openai, kind: 'compatible' }];
  for (const config of configs) await assert.rejects(request(config), { code: 'PROVIDER_NETWORK' });

  const expectedTunnel = { target: 'api.openai.com:443', authorization: undefined };
  assert.deepEqual(connections, [expectedTunnel, expectedTunnel]);
  for (const { arguments: [url, options] } of fetch.mock.calls) {
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(options.headers.Authorization, `Bearer ${fixtureKey}`);
  }
});

test('official endpoints honor NO_PROXY host entries and keep other provider calls on the default transport', async t => {
  setProxyEnv(t, 'http://127.0.0.1:1', '.googleapis.com:443,api.openai.com:443');
  const origins = [];
  const proxied = t.mock.method(ProxyAgent.prototype, 'dispatch', () => assert.fail('Unexpected proxy dispatch'));
  t.mock.method(Agent.prototype, 'dispatch', (options, handler) => {
    origins.push(String(options.origin));
    handler.onError(new Error('Fixture direct connection failure'));
    return true;
  });

  await assert.rejects(request(gemini), { code: 'PROVIDER_NETWORK' });
  await assert.rejects(request({ ...gemini, ...providerDefaults.codex }), { code: 'PROVIDER_NETWORK' });
  assert.deepEqual(origins, ['https://generativelanguage.googleapis.com', 'https://api.openai.com']);
  assert.equal(proxied.mock.callCount(), 0);

  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Fixture connection failure'); });
  const otherProviders = [
    { ...gemini, baseUrl: 'https://generativelanguage.googleapis.com.example.invalid/v1beta' },
    { ...gemini, baseUrl: 'https://generativelanguage.googleapis.com:8443/v1beta' },
    { ...gemini, kind: 'compatible', baseUrl: providerDefaults.qwen.baseUrl },
    { ...gemini, kind: 'compatible' },
    { ...gemini, kind: 'openai', baseUrl: 'https://api.openai.com.example.invalid/v1' },
    { ...gemini, kind: 'compatible', baseUrl: 'https://api.openai.com:8443/v1' },
    { ...gemini, kind: 'anthropic', baseUrl: providerDefaults.codex.baseUrl },
  ];
  for (const config of otherProviders) await assert.rejects(request(config), { code: 'PROVIDER_NETWORK' });
  assert.equal(fetch.mock.callCount(), otherProviders.length);
  for (const { arguments: [, options] } of fetch.mock.calls) assert.equal(options.dispatcher, undefined);
});
