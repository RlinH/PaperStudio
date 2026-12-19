import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAI } from '../src/ai.mjs';
import { createKnowledge } from '../src/knowledge.mjs';
import { hash } from '../src/latex.mjs';
import { providerDefaults, requestModel } from '../src/provider.mjs';

function compatible(result, usage = null) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }], usage });
}

const original = 'We perform a systematic analysis.';
const replacement = 'We systematically analyze the method.';

test('Qwen Anthropic expands the supplied gateway path to Anthropic Messages', async t => {
  const probe = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${providerDefaults['qwen-anthropic'].baseUrl}/v1/messages`);
    assert.equal(options.headers['x-api-key'], 'fixture-credential');
    assert.equal(options.headers['anthropic-version'], '2023-06-01');
    assert.equal(options.redirect, 'error');
    return Response.json({content: [{type: 'text', text: '{"ok":"ok"}'}]});
  });
  const config = {...providerDefaults['qwen-anthropic'], model: 'qwen3.8-flash', timeoutMs: 5000};
  assert.deepEqual((await requestModel(config, 'fixture-credential', 'Test', {check: 'ok'}, {ok: 12})).result, {ok: 'ok'});
  assert.equal(probe.mock.callCount(), 1);
});

test('only official GPT can inherit an unbound key and a new endpoint needs fresh consent', {skip: process.platform !== 'win32'}, async t => {
  const {service} = await fixture(t, createAI);
  const draft = await service.saveConfig('gpt', {apiKey: 'fixture-gpt-credential', baseUrl: '', model: ''});
  assert.equal(draft.hasKey, true);
  assert.equal(draft.configured, false);
  await assert.rejects(service.test('gpt'), {code: 'PROVIDER_UNCONFIGURED'});
  const first = await service.saveConfig('gpt', {baseUrl: 'https://api.openai.com/v1', model: 'test-gpt',allowRemote:true});
  assert.equal(first.hasKey, true);
  const second = await service.saveConfig('gpt', {baseUrl: 'https://other.example.invalid/v1'});
  assert.equal(second.hasKey, false);
  assert.equal(second.allowRemote, false);
  await service.saveConfig('gpt', {apiKey:'fixture-gpt-credential',baseUrl:''});
  assert.equal((await service.saveConfig('gpt',{baseUrl:'https://gateway.invalid/v1'})).hasKey,false);
});

function rewrite() {
  return { replacementLatex: replacement, replacementPlainText: replacement, chineseTranslation: '我们系统地分析了该方法。', changeSummary: 'Tightened wording' };
}

function input(providerIds = ['local']) {
  return { projectId: 'p', baseRevision: 'r', blockIds: ['b'], target: { file: 'main.tex', start: 0, end: original.length, latex: original, hash: hash(original) },
    providerIds, scope: 'paragraph', prompt: 'Keep the meaning.' };
}

async function until(predicate) {
  for (let count = 0; count < 150; count++) {
    const value = predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Timed out waiting for job');
}

async function fixture(context, create) {
  const path = await mkdtemp(join(tmpdir(), 'paperstudio-service-'));
  let service = create(path);
  context.after(async () => {
    service.close();
    await rm(path, { recursive: true, force: true });
  });
  return { path, get service() { return service; }, restart() { service.close(); service = create(path); return service; } };
}

test('legacy review migration persists exact entry identities and does not restore deletions', async t => {
  const store = await fixture(t, createAI);
  const entry = {providerId: 'qwen', provider: 'Qwen', model: 'fixture', summary: 'Existing review'};
  const legacy = {projectId: 'p', revision: 'r', buildId: 'b', scope: 'section', section: 'Methods',
    sectionId: 'methods', createdAt: '2026-01-01T00:00:00.000Z', reports: [entry, entry]};
  const db = new DatabaseSync(join(store.path, 'studio.sqlite'));
  try {
    const insert = db.prepare('INSERT INTO paper_reviews (project_id, result) VALUES (?, ?)');
    insert.run('p', JSON.stringify(legacy));
    insert.run('other', JSON.stringify({...legacy, projectId: 'other'}));
  } finally {
    db.close();
  }

  const migrated = store.restart().getReview('p');
  const {id: migratedId, reports, ...metadata} = migrated;
  const {reports: legacyReports, ...legacyMetadata} = legacy;
  const [first, second] = reports;
  assert.deepEqual(metadata, legacyMetadata);
  assert.deepEqual(reports.map(({id, ...content}) => content), legacyReports);
  assert.ok(first.id && second.id && first.id !== second.id);
  assert.ok(migratedId);
  assert.deepEqual(store.restart().listReviews('p'), [{id: migratedId, createdAt: legacy.createdAt,
    scope: 'section', section: 'Methods', revision: 'r', reportsCount: 2, models: ['fixture']}]);
  assert.deepEqual(store.service.getReview('p', migratedId), migrated);
  const other = store.service.getReview('other');
  assert.throws(() => store.service.deleteReview('other', migratedId), {status: 404});
  assert.deepEqual(store.service.deleteReview('p', migratedId, second.id), {review: {...migrated, reports: [first]}});
  assert.throws(() => store.service.deleteReview('p', migratedId, second.id), {status: 404});
  assert.equal(store.service.listReviews('p')[0].reportsCount, 1);
  assert.deepEqual(store.service.deleteReview('p', migratedId, first.id), {review: null});
  assert.equal(store.restart().getReview('p'), null);
  assert.deepEqual(store.service.listReviews('p'), []);
  assert.deepEqual(store.service.getReview('other'), other);
});

test('failed provider runs and unusable external reviews leave saved history intact', async t => {
  const {service} = await fixture(t, createAI);
  await service.saveConfig('qwen', {kind: 'compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'fixture'});
  const project = {id: 'p', revision: 'r', build: {id: 'b'}};
  const input = {scope: 'paper', providerIds: ['qwen']};
  let failed = false;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (failed) return new Response('', {status: 401});
    const payload = JSON.parse(JSON.parse(options.body).messages[1].content);
    return compatible(payload.externalText ? {summary: '', strengths: '', issues: []} : {
      summary: 'Saved review', strengths: '', issues: [], claims: [],
      background: {task: '', painPoint: '', prerequisites: [], method: ''},
    });
  });
  const review = await service.review(project, input, {blocks: []});
  failed = true;
  const failure = await service.review(project, input, {blocks: []});
  assert.ok(failure.reports.every(report => report.error));
  assert.equal(Object.hasOwn(failure, 'id'), false);
  failed = false;
  await assert.rejects(service.review(project, {...input, externalText: 'No usable comments'}, {blocks: []}),
    {code: 'NO_EXTERNAL_REVIEW_ISSUES'});
  assert.deepEqual(service.getReview('p'), review);
  assert.deepEqual(service.listReviews('p').map(({id}) => id), [review.id]);
});

test('translation uses a durable context-aware cache, coalesces calls and enforces remote consent', async (t) => {
  const store = await fixture(t, createAI);
  const config = await store.service.saveConfig('local', { model: 'test-local' });
  assert.equal(config.configured, true);
  assert.equal(config.testedAt, null);
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'test-local');
    assert.equal(JSON.parse(body.messages[1].content).source, original);
    await delay(20);
    return compatible({ translation: '我们进行了系统的分析。', formulaNotes: '' });
  });
  const params = { text: original, providerId: 'local', context: 'Methods', glossary: { analysis: '分析' } };
  const two = await Promise.all([store.service.translate(params), store.service.translate(params)]);
  assert.deepEqual(two[0], two[1]);
  assert.equal(two[0].cacheHit, false);
  assert.equal(mock.mock.callCount(), 1);
  const reopened = store.restart();
  assert.equal(reopened.cachedTranslation({ ...params, providerId: undefined }).cacheHit, true);
  assert.equal(reopened.cachedTranslation({ ...params, context: 'Results' }), null);
  assert.equal(reopened.cachedTranslation({ ...params, glossary: { analysis: '剖析' } }), null);
  reopened.saveGlossary('', 'analysis=分析');
  assert.deepEqual(reopened.glossary('p'), { global: 'analysis=分析', project: '' });
  assert.equal(reopened.cachedTranslation({ ...params, glossary: undefined }).cacheHit, true);
  reopened.saveGlossary('p', 'analysis=剖析');
  assert.equal(reopened.cachedTranslation({ ...params, glossary: undefined, projectId: 'p' }), null);
  await reopened.saveConfig('remote', { baseUrl: 'https://example.invalid/v1', model: 'test-remote', allowRemote: true });
  await assert.rejects(reopened.translate({ ...params, providerId: 'remote' }), { code: 'REMOTE_CONSENT_REQUIRED' });
  assert.equal(mock.mock.callCount(), 1);
});

test('a translation that changes protected LaTeX never enters the cache', async t => {
  const {service} = await fixture(t, createAI);
  await service.saveConfig('local', {model: 'test-local'});
  const params = {providerId: 'local', text: 'We use 32 values for $x$ \\cite{source}.'};
  let translation = '我们为 $y$ 使用 64 个值。';
  t.mock.method(globalThis, 'fetch', async () => compatible({translation, formulaNotes: ''}));
  await assert.rejects(service.translate(params), {code: 'TRANSLATION_PROTECTED_CONTENT'});
  assert.equal(service.cachedTranslation(params), null);
  translation = '我们为 $x$ 使用 32 个值 \\cite{source}。';
  assert.equal((await service.translate(params)).translation, translation);
});

test('Qwen Token Plan translation disables supported thinking without changing other model calls', async t => {
  const {service} = await fixture(t, createAI);
  await service.saveConfig('qwen', {model: 'qwen3.8-flash', allowRemote: true});
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    return compatible(JSON.parse(body.messages[1].content).check
      ? {ok: 'ok'} : {translation: '我们进行了系统的分析。', formulaNotes: ''});
  });
  const params = {providerId: 'qwen', text: original, allowRemote: true};
  assert.equal((await service.translate(params)).cacheHit, false);
  assert.equal((await service.translate(params)).cacheHit, true);
  await service.test('qwen');
  await service.saveConfig('qwen', {model: 'qwen3.7-plus'});
  await service.translate(params);
  await service.saveConfig('qwen', {model: 'qwen3.8-flash', baseUrl: 'https://example.invalid/v1'});
  await assert.rejects(service.translate(params), {code:'REMOTE_CONSENT_REQUIRED'});
  await service.saveConfig('qwen', {allowRemote:true});
  await service.translate(params);
  assert.deepEqual(requests.map(body => body.enable_thinking), [false, undefined, undefined, undefined]);
});

test('Qwen external drafts use direct streaming and keep each complete candidate', async t => {
  const {service} = await fixture(t, createAI);
  const provider = {...providerDefaults.qwen, model: 'qwen3.8-flash'};
  await service.saveConfig('qwen', {...provider, allowRemote: true, stream: true});
  const versions = [{title: 'External draft', ...rewrite()}];
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${provider.baseUrl}/chat/completions`);
    const body = JSON.parse(options.body);
    assert.equal(body.enable_thinking, false);
    assert.equal(body.stream, true);
    assert.equal(body.stream_options.include_usage, true);
    const entry = {choices: [{delta: {content: JSON.stringify({versions})}}]};
    const usage = {choices: [], usage: {prompt_tokens: 80, completion_tokens: 50}};
    return new Response(`data: ${JSON.stringify(entry)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`,
      {headers: {'Content-Type': 'text/event-stream'}});
  });
  const target = {...input().target, projectId: 'p', baseRevision: 'r', blockId: 'b', scope: 'section'};
  const batch = await service.injectExternal({target, section: 'Abstract', provider, allowRemote: true, externalText: replacement},
    new AbortController().signal);
  assert.equal(batch.candidates[0].replacementLatex, replacement);
  assert.equal(batch.usage.outputTokens, 50);
  assert.equal(request.mock.callCount(), 1);
});

test('parallel rewrite persists isolated candidates, streams, retries failed items and cancels independently', async (t) => {
  const events = [];
  const store = await fixture(t, (path) => createAI(path, { emit: (event) => events.push(event) }));
  const { service } = store;
  for (const id of ['local', 'second', 'slow']) await service.saveConfig(id, { model: id, baseUrl: 'http://127.0.0.1:11434/v1' });
  let failed = false;
  const started = new Set();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(JSON.parse(body.messages[1].content).draft, original);
    started.add(body.model);
    if (body.model === 'second' && !failed) {
      failed = true;
      return Response.json({ error: 'synthetic transient error' }, { status: 429 });
    }
    if (body.model === 'slow') await delay(1_000, undefined, { signal: options.signal });
    if (body.model !== 'local') return compatible(rewrite());
    const result = JSON.stringify(rewrite());
    const delta = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
    const payload = delta(result.slice(0, 45)) + delta(result.slice(45)) + 'data: [DONE]\n\n';
    return new Response(payload, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  });
  const job = service.startRewrite(input(['local', 'second', 'slow']));
  assert.equal(job.status, 'queued');
  await until(() => started.size === 3);
  service.cancel(job.id, job.items[2].id);
  await until(() => service.job(job.id).status === 'partial');
  assert.deepEqual(service.job(job.id).items.map(({ status }) => status), ['ready', 'failed', 'cancelled']);
  service.retry(job.id, job.items[1].id);
  await until(() => service.job(job.id).items[1].status === 'ready');
  assert.equal(service.candidates('p', 'b').length, 2);
  assert.ok(events.some(({ type }) => type === 'job-progress'));
  const copy = store.restart().candidates('p');
  assert.equal(copy.length, 2);
  for (const candidate of copy) {
    assert.equal(candidate.target.latex, original);
    assert.equal(candidate.baseRevision, 'r');
    assert.equal(candidate.replacementLatex, replacement);
    assert.equal(candidate.valid, true);
    assert.deepEqual(candidate.validationWarnings, []);
  }
  const candidate = store.service.submitCandidate({ ...input(), replacementLatex: 'We report 42 comparisons.' });
  assert.equal(candidate.valid, false);
  assert.ok(candidate.validationWarnings.some((message) => message.includes('数字')));
  assert.throws(() => store.service.startRewrite({ ...input(), target: { ...input().target, hash: 'a'.repeat(64) } }), { code: 'INVALID_INPUT' });
});

test('manual compatible provider supports translation, rewrite and single and batch review without a model catalog', async t => {
  const {service} = await fixture(t, createAI);
  const providerId = 'custom-openai', model = 'org/available-model:free';
  const config = await service.saveConfig(providerId, {
    label:'实验室模型', model, kind:'compatible', baseUrl:'http://127.0.0.1:11434/v1', stream:false,
  });
  const calls = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, config.baseUrl + '/chat/completions');
    const body = JSON.parse(options.body);
    assert.equal(body.model, model);
    const payload = JSON.parse(body.messages[1].content);
    if (payload.source) return compatible({translation:'我们进行了系统分析。',formulaNotes:''});
    if (payload.reviewScope) return compatible({summary:'章节评审', strengths:'依据清楚',
      background:{task:'',painPoint:'',prerequisites:[],method:''}, claims:[], issues:[]});
    return compatible(rewrite());
  });
  const args = {providerIds:[providerId], scope:'paper', pdfContextModes:{[providerId]:'text'}};
  assert.ok(service.planReview(args).totalUnits);
  const review = await service.review({id:'p',revision:'r',build:{id:'b'}}, {...args,scope:'section'},
    {section:{title:'Introduction',latex:original},blocks:[]});
  assert.equal(review.reports[0].summary,'章节评审');
  assert.equal(review.reports[0].provider,config.label);
  assert.equal((await service.translate({providerId,text:original})).translation,'我们进行了系统分析。');
  const job = service.startRewrite(input([providerId]));
  await until(() => service.job(job.id).status === 'ready');
  assert.equal(service.candidates('p')[0].model,model);
  assert.equal(calls.mock.callCount(),3);
});

test('job model overrides affect each variant, retain defaults, and persist through retry', async t => {
  const store = await fixture(t, createAI);
  const {service} = store;
  const defaults = {qwen: 'qwen3.6-flash', gpt: 'gpt-5.4-mini'};
  const overrides = {qwen: 'qwen4-max', gpt: 'gpt-6.2-astra'};
  if (process.platform === 'win32') {
    defaults.gemini = 'gemini-3.8-flash';
    overrides.gemini = 'gemini-4-argon';
  }
  const ids = Object.keys(overrides);
  for (const id of ids) {
    await service.saveConfig(id, {
      baseUrl: `http://127.0.0.1:11434/${id}`, model: defaults[id],
      ...(id === 'gemini' ? {apiKey: 'fixture-gemini-overrides-key'} : {}),
    });
  }
  let failQwen = true;
  const listed = [];
  const attempts = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const [, id] = new URL(url).pathname.split('/');
    if (options.method === 'GET') {
      listed.push(id);
      const models = [defaults[id], overrides[id]];
      return Response.json(id === 'gemini'
        ? {models: models.map(id => ({name: `models/${id}`, supportedGenerationMethods: ['generateContent']}))}
        : {data: models.map(id => ({id}))});
    }
    const model = id === 'gemini' ? new URL(url).pathname.split('/').at(-1).split(':')[0] : JSON.parse(options.body).model;
    attempts.push({id, model});
    if (id === 'qwen' && failQwen) {
      failQwen = false;
      return new Response('', {status: 429});
    }
    if (id === 'gemini') {
      return Response.json({candidates: [{content: {parts: [{text: JSON.stringify(rewrite())}]}}], usageMetadata: {totalTokenCount: 30}});
    }
    return compatible(rewrite(), {total_tokens: 30});
  });
  const args = {...input(ids), modelOverrides: overrides, variants: 2};
  assert.throws(() => service.startRewrite(args), {code: 'MODEL_CATALOG_REQUIRED'});
  await Promise.all(ids.map(id => service.models(id)));
  assert.throws(() => service.startRewrite({...args, modelOverrides: {...overrides, local: 'unknown'}}), {code: 'INVALID_INPUT'});
  assert.throws(() => service.startRewrite({...args, modelOverrides: {qwen: 'models/qwen4-max'}}), {code: 'INVALID_INPUT'});
  assert.throws(() => service.startRewrite({...args, modelOverrides: {qwen: 'qwen-unlisted'}}), {code: 'MODEL_OVERRIDE_UNAVAILABLE'});
  const started = service.startRewrite(args);
  assert.equal(started.items.length, ids.length * 2);
  assert.ok(started.items.every(item => item.model === overrides[item.providerId]));
  const partial = await until(() => service.job(started.id).status === 'partial' && service.job(started.id));
  const failedItem = partial.items.find(item => item.status === 'failed');
  assert.equal(failedItem.providerId, 'qwen');
  assert.deepEqual(service.configs().filter(config => ids.includes(config.id)).map(config => config.model).sort(), Object.values(defaults).sort());

  await service.saveConfig('qwen', {model: 'qwen3.7-max'});
  const reopened = store.restart();
  reopened.retry(started.id, failedItem.id);
  const completed = await until(() => reopened.job(started.id).status === 'ready' && reopened.job(started.id));
  for (const item of completed.items) {
    const candidate = reopened.candidate(item.candidateId);
    assert.equal(item.model, overrides[item.providerId]);
    assert.equal(candidate.model, item.model);
    assert.deepEqual(candidate.usage, item.usage);
    assert.equal(item.usage.totalTokens, 30);
  }
  assert.equal(reopened.configs().find(config => config.id === 'qwen').model, 'qwen3.7-max');
  assert.deepEqual(listed.sort(), ids.sort());
  assert.equal(attempts.length, started.items.length + 1);
  assert.ok(attempts.every(({id, model}) => model === overrides[id]));
});

test('changing an endpoint invalidates cached model choices and blocks their old retry', async t => {
  const {service} = await fixture(t, createAI);
  const id = 'qwen';
  await service.saveConfig(id, {baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.6-flash'});
  let finishCatalog;
  t.mock.method(globalThis, 'fetch', async (_url, options) => options.method === 'GET'
    ? new Promise(resolve => {finishCatalog = () => resolve(Response.json({data: [{id: 'qwen4-max'}]}));})
    : new Response('', {status: 429}));
  const args = {...input([id]), modelOverrides: {[id]: 'qwen4-max'}};
  const first = service.models(id);
  await until(() => typeof finishCatalog === 'function');
  finishCatalog();
  await first;
  const job = service.startRewrite(args);
  await until(() => service.job(job.id).status === 'failed');

  finishCatalog = undefined;
  const refreshing = service.models(id);
  await until(() => typeof finishCatalog === 'function');
  await service.saveConfig(id, {baseUrl: 'http://127.0.0.1:8000/v1'});
  finishCatalog();
  await assert.rejects(refreshing, {code: 'MODEL_CATALOG_CHANGED'});
  assert.throws(() => service.startRewrite(args), {code: 'MODEL_CATALOG_REQUIRED'});
  assert.throws(() => service.retry(job.id), {code: 'REWRITE_PROVIDER_CHANGED'});
  const saved = service.startRewrite({...args, modelOverrides: {[id]: 'qwen3.6-flash'}});
  assert.equal(saved.items[0].model, 'qwen3.6-flash');
  await until(() => service.job(saved.id).status === 'failed');
});

test('deleting a candidate updates its live job and prevents replay after restart', async (t) => {
  const events = [];
  const store = await fixture(t, path => createAI(path, {emit: event => events.push(event)}));
  const {service} = store;
  const baseUrl = 'http://127.0.0.1:11434/v1';
  for (const id of ['local', 'second']) await service.saveConfig(id, {model: id, baseUrl});
  let finishSecond;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (JSON.parse(options.body).model === 'second') {
      await new Promise(resolve => {
        finishSecond = resolve;
        options.signal.addEventListener('abort', resolve, {once: true});
      });
    }
    return compatible(rewrite(), {prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: {cached_tokens: 10}});
  });
  const {id: jobId} = service.startRewrite(input(['local', 'second']));
  const first = await until(() => finishSecond && service.job(jobId).items[0].candidateId);
  service.deleteCandidate(first);
  assert.equal(service.candidate(first), null);
  assert.deepEqual(service.job(jobId).items.map(item => item.providerId), ['second']);
  assert.equal(service.job(jobId).status, 'running');
  assert.ok(events.some(event => event.type === 'candidate-deleted' && event.candidateId === first && event.jobId === jobId));
  finishSecond();
  const second = await until(() => service.job(jobId).items[0].candidateId);
  assert.deepEqual(service.candidates('p').map(candidate => candidate.id), [second]);
  service.deleteCandidate(second);

  const submissionId = randomUUID();
  const proposal = {...input(), replacementLatex: replacement};
  service.submitCandidate(proposal, submissionId);
  service.deleteCandidate(submissionId);
  const reopened = store.restart();
  assert.deepEqual(reopened.candidates('p'), []);
  assert.deepEqual(reopened.job(jobId).items, []);
  assert.deepEqual(reopened.job(jobId).deletedUsage.map(usage => usage.cachedInputTokens), [10, 10]);
  assert.equal(reopened.job(jobId).status, 'cancelled');
  assert.throws(() => reopened.submitCandidate(proposal, submissionId), {code: 'CANDIDATE_DELETED'});
  assert.throws(() => reopened.deleteCandidate(first), {code: 'CANDIDATE_NOT_FOUND'});
});

test('Antigravity rewrite requires separate sign-in and remote confirmation', async (t) => {
  let signedIn = false;
  let calls = 0;
  const antigravity = {
    status: () => ({installed: true, signedIn}),
    async request(config, _system, payload) {
      calls++;
      assert.equal(config.model, 'auto');
      assert.equal(payload.draft, original);
      assert.equal(payload.instruction, 'Keep the meaning.');
      assert.equal(Object.hasOwn(payload, 'file'), false);
      return {result: rewrite(), model: 'fixture-gemini-model', usage: null};
    },
  };
  const {service} = await fixture(t, path => createAI(path, {antigravity}));
  const target = input(['antigravity']);
  const blocked = service.startRewrite({...target, allowRemote: true});
  await until(() => service.job(blocked.id).status === 'failed');
  assert.match(service.job(blocked.id).items[0].error, /Google 登录/);
  signedIn = true;
  assert.equal(service.configs().find(row => row.id === 'antigravity').configured, true);
  const unapproved = service.startRewrite({...target, allowRemote: true});
  await until(() => service.job(unapproved.id).status === 'failed');
  assert.match(service.job(unapproved.id).items[0].error, /远程请求/);
  assert.equal(calls, 0);
  await service.saveConfig('antigravity', {allowRemote: true});
  const ready = service.startRewrite({...target, allowRemote: true});
  await until(() => service.job(ready.id).status === 'ready');
  const [candidate] = service.candidates('p');
  assert.equal(candidate.providerId, 'antigravity');
  assert.equal(candidate.model, 'fixture-gemini-model');
  assert.equal(candidate.valid, true);
  assert.equal(service.job(ready.id).items[0].model, candidate.model);
  assert.equal(calls, 1);
  await assert.rejects(service.translate({text: original, providerId: 'antigravity'}), /仅用于生成重写候选/);
});

test('rewrite jobs interrupted by shutdown can retry without duplicating successful candidates', async (t) => {
  const store = await fixture(t, createAI);
  await store.service.saveConfig('local', { model: 'test-local' });
  const created = store.service.startRewrite(input());
  const service = store.restart();
  assert.equal(service.job(created.id).status, 'failed');
  t.mock.method(globalThis, 'fetch', async () => compatible(rewrite()));
  service.retry(created.id);
  await until(() => service.job(created.id).status === 'ready');
  assert.equal(service.candidates('p').length, 1);
  assert.equal(service.jobs('p').length, 1);
});

test('Windows user encryption keeps provider keys out of persisted plaintext and returns Gemini usage', { skip: process.platform !== 'win32' }, async (t) => {
  const store = await fixture(t, createAI);
  const sample = 'example-not-a-real-key-for-paperstudio-tests';
  const config = await store.service.saveConfig('gemini', { model: 'test-gemini', apiKey: sample, allowRemote: true });
  assert.equal(config.hasKey, true);
  assert.ok(!JSON.stringify(config).includes(sample));
  const body = await readFile(join(store.path, 'studio.sqlite-wal'));
  assert.ok(!body.includes(sample));
  const service = store.restart();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/test-gemini:generateContent');
    assert.equal(options.headers['x-goog-api-key'], sample);
    assert.equal(JSON.parse(options.body).generationConfig.responseMimeType, 'application/json');
    return Response.json({ candidates: [{ content: { parts: [{ text: '{"ok":"ok"}' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } });
  });
  const result = await service.test('gemini');
  assert.deepEqual(result.usage, { inputTokens: 5, cachedInputTokens: null, outputTokens: 3, totalTokens: 8, cost: null });
  assert.ok(service.configs().find(({ id }) => id === 'gemini').testedAt);
  const updated = await service.saveConfig('gemini', { baseUrl: 'https://example.invalid/v1beta' });
  assert.equal(updated.hasKey, false);
});

function examplePdf() {
  const page = (contents) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contents} 0 R >>`;
  const stream = (text) => `<< /Length ${text.length} >>\nstream\n${text}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', page(6), page(7),
    stream('BT /F1 12 Tf 35 360 Td (Introduction to local scientific archiving.) Tj ET'),
    stream('BT /F1 12 Tf 35 360 Td (Velocity calibration details.) Tj ET'),
  ];
  let file = '%PDF-1.4\n';
  const positions = [];
  for (const [index, object] of objects.entries()) {
    positions.push(file.length);
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of positions) file += `${String(offset).padStart(10, '0')} 00000 n \n`;
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(file);
}

test('knowledge persists original PDF, indexes true page excerpts and rejects malformed inputs', {
  skip: Boolean(spawnSync('pdftotext', ['-v'], { windowsHide: true }).error),
}, async (t) => {
  const store = await fixture(t, createKnowledge);
  const paper = await store.service.importBytes('study.pdf', examplePdf());
  assert.equal(paper.pageCount, 2);
  assert.match(paper.excerptEn, /scientific archiving/);
  const { service } = store;
  assert.equal((await service.importBytes('renamed.pdf', examplePdf())).id, paper.id);
  const exact = service.search('velocity')[0];
  assert.equal(exact.page, 2);
  assert.match(exact.excerptEn, /Velocity calibration/);
  assert.equal(service.reference(paper.id, exact.page, exact.chunkId).offset, exact.offset);
  assert.deepEqual(await readFile(service.document(paper.id)), examplePdf());
  await assert.rejects(service.importBytes('malformed.pdf', Buffer.from('junk')), { code: 'INVALID_PDF' });
  const markdown = await service.importBytes('notes.md', Buffer.from('# Methods\n\nThis is a distinctive case.'), 'utf8');
  assert.equal(markdown.title, 'Methods');
  assert.throws(() => service.document(markdown.id), { status: 404 });
  assert.equal(store.restart().search('distinctive')[0].id, markdown.id);
});
