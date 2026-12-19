import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir, mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createAI} from '../src/ai.mjs';
import {createPretranslation} from '../src/pretranslation.mjs';
import {serviceError} from '../src/studio-db.mjs';

const revision = 'rev-a';
const project = {
  id: 'pretranslation-fixture', revision,
  blocks: ['First paragraph.', 'Second paragraph.', 'Third paragraph.', 'Fourth paragraph.']
    .map((latex, index) => ({id: `block-${index}`, latex})),
};
const providerId = 'local';
const baseUrl = 'http://127.0.0.1:11434/v1';
const model = 'test-model';
const request = {providerId, baseRevision: revision, baseUrl, model};

async function until(predicate) {
  for (let index = 0; index < 100; index++) {
    const value = predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Timed out waiting for pretranslation');
}

async function app(t) {
  await mkdir('.artifacts', {recursive: true});
  const dataDir = await mkdtemp(join('.artifacts', 'pretranslation-'));
  const ai = createAI(dataDir);
  await ai.saveConfig(providerId, {kind: 'compatible', baseUrl, model, concurrency: 2});
  const batch = createPretranslation(ai);
  t.after(() => {
    batch.close();
    ai.close();
  });
  return {ai, batch, dataDir};
}

function translated() {
  return Response.json({choices: [{message: {content: JSON.stringify({translation: '本地测试译文。', formulaNotes: ''})}}]});
}

test('pretranslation overlaps two requests, pauses, and resumes from persistent cache', async t => {
  const {batch, dataDir} = await app(t);
  const calls = [];
  const mock = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const payload = JSON.parse(options.body);
    const original = JSON.parse(payload.messages[1].content).source;
    return new Promise(resolve => calls.push({original, finish: () => resolve(translated())}));
  });
  const status = () => batch.status(project.id, providerId, revision);
  assert.deepEqual(batch.start(project, request).completedBlockIds, []);
  await until(() => calls.length === 2);
  assert.equal(status().active, 2);
  assert.equal(status().done, 0);
  assert.equal(batch.pause(project.id, providerId, revision).status, 'paused');
  calls[0].finish();
  calls[1].finish();
  await until(() => status().done === 2);
  assert.equal(mock.mock.callCount(), 2);
  batch.start(project, request);
  await until(() => calls.length === 4);
  assert.equal(status().done, 2);
  calls[2].finish();
  calls[3].finish();
  const complete = await until(() => status().status === 'done' && status());
  assert.equal(complete.done, 4);
  assert.deepEqual(calls.map(call => call.original), project.blocks.map(block => block.latex));

  const reopened = createAI(dataDir);
  const recovered = createPretranslation(reopened);
  try {
    recovered.start(project, request);
    await until(() => recovered.status(project.id, providerId, revision)?.status === 'done');
    assert.equal(mock.mock.callCount(), 4);
  } finally {
    recovered.close();
    reopened.close();
  }
});

test('authorization and endpoint identity are checked before sending the batch', async t => {
  const {batch, ai} = await app(t);
  const mock = t.mock.method(globalThis, 'fetch', async () => translated());
  const cloud = {baseUrl: 'https://fixture.invalid/v1', model};
  await ai.saveConfig(providerId, {...cloud, allowRemote: true});
  assert.throws(() => batch.start(project, request), {code: 'PRETRANSLATION_PROVIDER_CHANGED'});
  assert.throws(() => batch.start(project, {...request, ...cloud}), {code: 'REMOTE_CONSENT_REQUIRED'});
  assert.throws(() => batch.start(project, {...request, ...cloud, baseRevision: 'obsolete', allowRemote: true}), {code: 'STALE_REVISION'});
  assert.equal(mock.mock.callCount(), 0);
});

test('rate limiting stops the batch before further blocks are sent', async t => {
  const {batch} = await app(t);
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('', {status: 429}));
  batch.start(project, request);
  const result = await until(() => {
    const current = batch.status(project.id, providerId, revision);
    return current?.status === 'failed' && current.active === 0 && current;
  });
  assert.equal(result.failed, 2);
  assert.equal(mock.mock.callCount(), 2);
});

const timeout = () => serviceError('模型请求超时', 504, 'PROVIDER_TIMEOUT');
const sharedTimeout = timeout();

for (const {name, outcomes, concurrency, done, attempted} of [
  {name: 'a fresh translation clears the run of timeouts', outcomes: [timeout(), 'fresh', timeout(), 'fresh'], concurrency: 1, done: 2, attempted: 4},
  {name: 'a cached translation does not clear the run of timeouts', outcomes: [timeout(), 'cached', timeout()], concurrency: 1, done: 1, attempted: 3},
  {name: 'two blocks sharing one request count as one timeout', outcomes: [sharedTimeout, sharedTimeout, 'fresh', 'fresh'], concurrency: 2, done: 2, attempted: 4},
]) {
  test(`pretranslation ${name}`, async t => {
    let next = 0;
    const translate = t.mock.fn(async () => {
      const outcome = outcomes[next++];
      if (outcome instanceof Error) throw outcome;
      return {cacheHit: outcome === 'cached'};
    });
    const batch = createPretranslation({
      configs: () => [{id: providerId, baseUrl, model, configured: true, concurrency}], translate,
    });
    batch.start(project, request);
    const result = await until(() => {
      const current = batch.status(project.id, providerId, revision);
      return current.status === 'failed' && current.active === 0 && current;
    });
    assert.equal(result.done, done);
    assert.equal(result.failed, 2);
    assert.equal(translate.mock.callCount(), attempted);
    assert.equal(result.error.includes('连续两次'), attempted < project.blocks.length);
  });
}
