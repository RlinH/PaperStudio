import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {reviewProfiles} from '../public/review-profiles.mjs';
import {createReviewJobs} from '../src/review-jobs.mjs';
import {conferenceReviewBatches} from '../src/review.mjs';
import {openStudioDb} from '../src/studio-db.mjs';
import {agentToken, emptyPeerConclusion, listen, samplePdf, stop, studio, workspace} from './fixtures.mjs';

const quote = 'This study tests one peer review fixture with real quoted evidence.';

async function until(read, check) {
  for (let index = 0; index < 150; index++) {
    const value = await read();
    if (check(value)) return value;
    await delay(25);
  }
  assert.fail('Review job did not reach the expected state');
}

async function reviewFixture(handle) {
  const captured = [];
  const mock = createServer(async (request, response) => {
    const data = [];
    for await (const bytes of request) data.push(bytes);
    const {model, messages} = JSON.parse(Buffer.concat(data));
    const payload = JSON.parse(messages.find(message => message.role === 'user').content);
    captured.push({model, payload, system: messages.find(message => message.role === 'system').content});
    const failure = await handle(payload, captured.length);
    if (failure) return response.writeHead(failure).end();
    const overview = {summary: '已核对稿件。', background: {task: '', painPoint: '', prerequisites: [], method: ''}, claims: []};
    const findings = [{priority: 'major', title: payload.reviewBatch, target: '实验方法', quote, pageHint: 1,
      relatedQuote: '', relatedPageHint: 0, why: '支持方法核对。', suggestion: '核对作者说明。'}];
    const value = payload.reviewBatch === 'overview' ? overview : payload.reviewBatch ? {findings: payload.additionalFindings ? [] : findings}
      : {...overview, strengths: '有明确证据。', issues: []};
    if (payload.peerEvidence?.length && !payload.reviewBatch) value.peerComparison = [];
    if (payload.peerEvidence?.length && payload.reviewBatch === 'overview') value.peerConclusion = emptyPeerConclusion;
    response.end(JSON.stringify({choices: [{message: {content: JSON.stringify(value)}}]}));
  });
  return {server: mock, origin: await listen(mock), captured};
}

async function reviewInput(app, name, model, {baseUrl, conference = true} = {}) {
  const project = await app.request(`/projects/import-pdf?name=${name}.pdf`, {method: 'POST', body: samplePdf(quote, name)});
  return {projectId: project.id, baseRevision: project.revision, buildId: project.build.id,
    scope: 'paper', reviewFormat: conference ? 'conference' : undefined, providerIds: ['qwen'],
    pdfContextModes: {qwen: 'text'}, providerBindings: {qwen: {kind: 'compatible', baseUrl, model, pdfContextMode: 'text'}}};
}

test('desktop review queue records actual pass progress, saves partial reports and continues past a stale item', async (t) => {
  const latch = Promise.withResolvers();
  const mock = await reviewFixture(async (payload, count) => {
    if (count === 2) await latch.promise;
    if (payload.reviewBatch === 'evaluation-results' && payload.documentContext.text.includes('AlphaLeaf')) return 503;
  });
  const app = await studio(await workspace('queued-reviews-'));
  t.after(() => { latch.resolve(); return Promise.all([stop(app.server), stop(mock.server)]); });
  const baseUrl = mock.origin + '/v1';
  await app.request('/providers/qwen', {method: 'PUT', body: {kind: 'compatible', baseUrl, model: 'fixture', stream: false, concurrency: 1}});
  const items = await Promise.all(['AlphaLeaf', 'InvalidLeaf', 'FinalLeaf'].map(name => reviewInput(app, name, 'fixture', {baseUrl})));
  items[0].reviewProfile = 'iclr-evidence';
  items[1].buildId = 'stale-test-build';
  const enqueue = (items, token) => app.request('/review-jobs', {method: 'POST', body: {items}, token});
  await assert.rejects(enqueue(items, agentToken), {status: 403});
  await assert.rejects(enqueue([items[0], items[0]]), {status: 400});
  await assert.rejects(enqueue([{...items[0], reviewProfile: 'constructor'}]), {status: 400, code: 'INVALID_REVIEW_PROFILE'});
  assert.equal(mock.captured.length, 0);
  const job = await enqueue(items);
  assert.equal(job.status, 'queued');
  assert.equal(job.totalUnits, 3 * conferenceReviewBatches.length);
  assert.equal(job.completedUnits, 0);
  await assert.rejects(enqueue([items[0]]), {status: 409, code: 'REVIEW_IN_PROGRESS'});
  const read = () => app.request(`/review-jobs/${job.id}`);
  const progress = await until(read, value => value.completedUnits === 1);
  assert.equal(progress.status, 'running');
  assert.deepEqual(progress.items.map(item => item.status), ['running', 'queued', 'queued']);
  latch.resolve();
  const done = await until(read, value => value.status === 'partial');
  assert.equal(done.completedUnits, job.totalUnits);
  assert.deepEqual(done.items.map(item => item.status), ['partial', 'failed', 'completed']);
  assert.match(done.items[1].error, /PDF/);
  assert.match(done.items[0].warnings[0], /503/);
  const first = await app.request(`/reviews/${done.items[0].reviewId}?projectId=${items[0].projectId}`);
  assert.equal(first.reviewProfile, 'iclr-evidence');
  assert.equal(first.reports[0].findings.length, conferenceReviewBatches.length - 2);
  const primary = mock.captured.filter(item => !item.payload.additionalFindings);
  const split = conferenceReviewBatches.length;
  assert.equal(primary.length, 2 * split);
  assert.ok(primary.slice(0, split).every(item => item.payload.documentContext.text.includes('AlphaLeaf')));
  assert.ok(primary.slice(split).every(item => item.payload.documentContext.text.includes('FinalLeaf')));
  assert.ok(primary.slice(0, split).every(item => item.system.includes(reviewProfiles['iclr-evidence'].instructions[0])));
  assert.ok(primary.slice(split).every(item => !item.system.includes(reviewProfiles['iclr-evidence'].instructions[0])));
  assert.deepEqual(await app.request('/review-jobs'), [done]);
});

test('review queue rejects a consent mismatch and does not send a waiting project after provider settings change', async (t) => {
  const latch = Promise.withResolvers();
  const mock = await reviewFixture(() => latch.promise);
  const app = await studio(await workspace('review-provider-guard-'));
  t.after(() => { latch.resolve(); return Promise.all([stop(app.server), stop(mock.server)]); });
  const baseUrl = mock.origin + '/v1';
  const config = {kind: 'compatible', baseUrl, model: 'confirmed-model', stream: false};
  await app.request('/providers/qwen', {method: 'PUT', body: config});
  const items = await Promise.all(['FirstDraft', 'WaitingDraft'].map(name => reviewInput(app, name, config.model, {baseUrl, conference: false})));
  const enqueue = items => app.request('/review-jobs', {method: 'POST', body: {items}});
  await assert.rejects(enqueue([{...items[0], providerBindings: {...items[0].providerBindings,
    qwen: {...items[0].providerBindings.qwen, model: 'wrong-model'}}}]), {status: 409, code: 'REVIEW_PROVIDER_CHANGED'});
  const job = await enqueue(items);
  await until(() => mock.captured.length, count => count === 1);
  await app.request('/providers/qwen', {method: 'PUT', body: {...config, model: 'changed-model'}});
  latch.resolve();
  const done = await until(() => app.request(`/review-jobs/${job.id}`), value => value.status === 'partial');
  assert.deepEqual(done.items.map(item => item.status), ['completed', 'failed']);
  assert.match(done.items[1].error, /服务配置已变化/);
  assert.deepEqual(mock.captured.map(item => item.model), ['confirmed-model']);
});

test('batch review sends only each project’s bound peer PDF and rechecks its saved selection at dispatch', async t => {
  const latch = Promise.withResolvers();
  const mock = await reviewFixture((_, count) => count === 1 ? latch.promise : undefined);
  const app = await studio(await workspace('review-peer-queue-'));
  t.after(() => { latch.resolve(); return Promise.all([stop(app.server), stop(mock.server)]); });
  const baseUrl = mock.origin + '/v1';
  const model = 'medium-review-model';
  await app.request('/providers/qwen', {method: 'PUT', body: {kind: 'compatible', baseUrl, model, stream: false}});
  const items = await Promise.all(['FirstTable', 'ChangedTable', 'UnboundTable', 'FinalTable'].map(name =>
    reviewInput(app, name, model, {baseUrl, conference: false})));
  const papers = await Promise.all(['IndependentA', 'IndependentB', 'IndependentC'].map(name =>
    app.request(`/knowledge/import?name=${name}.pdf`, {method: 'POST', body: samplePdf('Experiments compare document review methods.', name)})));
  const choose = index => ({paperId: papers[index].id, method: `Method ${index + 1}`});
  const bind = (item, peers) => app.request(`/review-baselines/peers?projectId=${item.projectId}`, {method: 'PUT', body: {peers}});
  await Promise.all([bind(items[0], [choose(0)]), bind(items[1], [choose(1)]), bind(items[3], [choose(2)])]);
  const enqueue = items => app.request('/review-jobs', {method: 'POST', body: {items}});
  await assert.rejects(enqueue([{...items[0], includePeers: true, peerSelections: [choose(1)]}]), {status: 409, code: 'REVIEW_PEERS_CHANGED'});
  assert.equal(mock.captured.length, 0);

  const job = await enqueue(items.map(item => ({...item, includePeers: true})));
  await until(() => mock.captured.length, count => count === 1);
  await Promise.all([bind(items[1], []), bind(items[2], [choose(1)])]);
  latch.resolve();
  const done = await until(() => app.request(`/review-jobs/${job.id}`), value => value.status === 'partial');
  assert.equal(done.completedUnits, 4);
  assert.deepEqual(done.items.map(item => item.status), ['completed', 'failed', 'completed', 'completed']);
  assert.match(done.items[1].error, /同行文库已变化/);
  assert.deepEqual(mock.captured.map(({payload}) => [...new Set(payload.peerEvidence?.map(peer => peer.paperId) ?? [])]),
    [[papers[0].id], [], [papers[2].id]]);
  assert.ok(mock.captured.every(item => item.model === model));
});

test('review jobs recover pending progress from SQLite without repeating requests', async () => {
  const directory = join(await workspace('review-queue-restart-'), 'data');
  const db = openStudioDb(directory);
  const job = {id: 'previous', status: 'running', totalUnits: 5, completedUnits: 2,
    items: [{projectId: 'paper', title: 'Paper', status: 'running', totalUnits: 5, completedUnits: 2}]};
  db.prepare('INSERT INTO review_jobs (id, state) VALUES (?, ?)').run(job.id, JSON.stringify(job));
  db.close();
  const queues = createReviewJobs(directory, {plan: () => assert.fail('Unexpected plan'), run: () => assert.fail('Unexpected request')});
  try {
    const recovered = queues.get('previous');
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.items[0].status, 'interrupted');
    assert.equal(recovered.completedUnits, 2);
    assert.equal(recovered.totalUnits, 5);
  } finally {
    queues.close();
  }
});
