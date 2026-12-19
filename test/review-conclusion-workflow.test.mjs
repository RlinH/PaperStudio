import assert from 'node:assert/strict';
import {test} from 'node:test';
import {agentToken, providerFixture, samplePdf, stop, studio, workspace} from './fixtures.mjs';

test('supplementing a saved review checks consent and project peers, then saves only the selected report', async t => {
  const provider = await providerFixture();
  const directory = await workspace('review-conclusion-');
  const app = await studio(directory);
  t.after(() => Promise.all([stop(app.server), stop(provider.server)]));
  const config = {kind: 'compatible', baseUrl: provider.origin + '/v1', model: 'fixture-qwen', stream: false};
  const providerBinding = {...config, pdfContextMode: 'text'};
  await app.request('/providers/qwen', {method: 'PUT', body: config});
  const draft = await app.request('/projects/import-pdf?name=Draft.pdf', {method: 'POST',
    body: samplePdf('Academic drafts evolve through many small revisions.', 'The example only requires a standard TeX Live installation.')});
  const before = await app.request('/reviews', {method: 'POST', body: {
    projectId: draft.id, baseRevision: draft.revision, buildId: draft.build.id, scope: 'paper', providerIds: ['qwen'],
    pdfContextModes: {qwen: 'text'},
  }});
  const peerText = 'The peer experiment compares PDF workflows on synthetic drafts.';
  const importPeer = (name, content) => app.request(`/knowledge/import?name=${name}.pdf`, {method: 'POST', body: samplePdf(content)});
  const [peer, unrelated] = await Promise.all([importPeer('Bound', peerText), importPeer('Unbound', 'This manuscript has a separate experiment.')]);
  const peerSelections = [{paperId: peer.id}];
  await app.request(`/review-baselines/peers?projectId=${draft.id}`, {method: 'PUT', body: {peers: peerSelections}});
  const [oldReport] = before.reports;
  const body = {projectId: draft.id, reportId: oldReport.id, confirmed: true, peerSelections, providerBinding};
  const supplement = (patch, token) => app.request(`/reviews/${before.id}/peer-conclusion`, {method: 'POST', token, body: {...body, ...patch}});
  const count = provider.count();
  await assert.rejects(supplement({confirmed: false}), {status: 403, code: 'approval_required'});
  await assert.rejects(supplement({}, agentToken), {status: 403});
  await assert.rejects(supplement({peerSelections: [{paperId: unrelated.id}]}), {status: 409, code: 'REVIEW_PEERS_CHANGED'});
  await assert.rejects(supplement({providerBinding: {...providerBinding, model: 'other'}}), {status: 409, code: 'REVIEW_PROVIDER_CHANGED'});
  assert.equal(provider.count(), count);

  const after = await supplement({});
  const {peerConclusion, ...sameReport} = after.reports[0];
  assert.deepEqual({...after, reports: [sameReport]}, before);
  assert.equal(peerConclusion.verdict.status, 'conditional');
  assert.equal(peerConclusion.verdict.manuscriptLocation.page, 1);
  assert.equal(peerConclusion.verdict.peerEvidence[0].paperId, peer.id);
  assert.ok(peerConclusion.findings.some(finding => finding.kind === 'experiment_gap'));
  assert.equal(provider.count(), count + 2);
  const {input} = provider.review(config.model);
  assert.equal(input.reviewScope, 'peer-comparison');
  assert.match(input.documentContext.text, /The example only requires a standard TeX Live installation/);
  assert.ok(input.manuscriptEvidence.some(({quote, page}) => page === 1 &&
    quote.includes('Academic drafts evolve through many small revisions.')));
  assert.ok(input.peerEvidence.some(evidence => evidence.quote.includes(peerText)));
  assert.ok(input.peerEvidence.every(evidence => evidence.paperId === peer.id));
  await stop(app.server);
  const reopened = await studio(directory);
  t.after(() => stop(reopened.server));
  assert.deepEqual(await reopened.request(`/reviews/${before.id}?projectId=${draft.id}`), after);
});
