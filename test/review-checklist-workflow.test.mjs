import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {iclrChecklist91} from '../public/review-checklist-91.mjs';
import {checklistReviewBatches} from '../src/review-checklist.mjs';
import {createReviewStore} from '../src/review-store.mjs';
import {openStudioDb} from '../src/studio-db.mjs';
import {listen, samplePdf, stop, studio, workspace} from './fixtures.mjs';

test('91-item review checks the entire form, reports only verified weaknesses and retains the previous round', async t => {
  const manuscript = 'The experiment measures accuracy on a single development set.';
  const requests = [];
  let skipped = false;
  const mock = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const {messages} = JSON.parse(Buffer.concat(chunks));
    const input = JSON.parse(messages.find(message => message.role === 'user').content);
    requests.push({...input, system: messages.find(message => message.role === 'system').content});
    let value;
    if (input.reviewScope === 'checklist-overview') {
      const anchor = input.manuscriptEvidence.find(item => item.quote.includes(manuscript));
      value = {summary: '比较评估设置。', background: {
        task: '用准确率评估预测结果。', painPoint: '单一开发集限制了结论范围。', prerequisites: [], method: '在开发集上测量准确率。',
      }, claims: [
        {kind: 'other', claim: '开发集准确率可用于当前评估。', conditions: '仅针对该开发集。', quote: anchor.id, pageHint: 0,
          evidence: [{label: '评估设置', quote: anchor.id, pageHint: 0}]},
        {kind: 'generalization', claim: '泛化到未见数据。', conditions: '独立测试集。', quote: 'M9999', pageHint: 0, evidence: []},
      ]};
    } else if (input.reviewScope === 'peer-comparison') {
      value = {items: [{kind: 'fairness', status: 'conditional', text: '两篇论文只在相同设置下可比。',
        manuscriptQuote: manuscript, pageHint: 1, peerCitations: [input.peerEvidence[0].id]}]};
    } else {
      const anchor = input.manuscriptEvidence.find(item => item.quote.includes(manuscript));
      const checks = input.checklist.flatMap(({id}) => {
        if (id === 'ICLR-03' && !skipped) { skipped = true; return []; }
        if (id === 'ICLR-01' || id === 'ICLR-02') {
          return [{id, status: 'present', anchorId: id === 'ICLR-01' ? anchor.id : 'M99999', quote: '',
            pageHint: 1, why: '稿件仅在开发集报告准确率，结论的外部有效性缺少支持。', suggestion: '报告独立测试集的结果。'}];
        }
        return [{id, status: id === 'ICLR-04' ? 'not_applicable' : 'not_found', anchorId: '', quote: '',
          pageHint: 0, why: '', suggestion: ''}];
      });
      value = {checks};
    }
    response.end(JSON.stringify({choices: [{message: {content: JSON.stringify(value)}}]}));
  });
  const baseUrl = await listen(mock) + '/v1';
  const directory = await workspace('checklist-workflow-');
  const app = await studio(directory);
  t.after(() => Promise.all([stop(mock), stop(app.server)]));
  const config = {kind: 'compatible', baseUrl, model: 'fixture-checklist', stream: false};
  await app.request('/providers/qwen', {method: 'PUT', body: config});
  const draft = await app.request('/projects/import-pdf?name=Draft.pdf', {method: 'POST', body: samplePdf(manuscript)});
  const peer = await app.request('/knowledge/import?name=Peer.pdf', {method: 'POST',
    body: samplePdf('The peer reports an accuracy experiment on a held-out test set.')});
  const peerSelections = [{paperId: peer.id}];
  await app.request(`/review-baselines/peers?projectId=${draft.id}`, {method: 'PUT', body: {peers: peerSelections}});
  const db = openStudioDb(directory);
  const prior = createReviewStore(db).finishReview({projectId: draft.id, revision: draft.revision, buildId: draft.build.id,
    scope: 'paper', createdAt: new Date(0).toISOString(), reports: [{providerId: 'qwen', model: config.model, summary: 'previous'}]});
  db.close();
  const item = {projectId: draft.id, baseRevision: draft.revision, buildId: draft.build.id, scope: 'paper',
    reviewPrompt: '检查数据划分，首次使用专业术语时用白话解释。',
    reviewProfile: 'iclr-checklist-91', reviewFormat: 'conference', providerIds: ['qwen'], includePeers: true, peerSelections,
    pdfContextModes: {qwen: 'text'}, providerBindings: {qwen: {...config, pdfContextMode: 'text'}}};
  const enqueue = item => app.request('/review-jobs', {method: 'POST', body: {items: [item]}});
  await assert.rejects(enqueue({...item, scope: 'section'}), {status: 400, code: 'CHECKLIST_PAPER_ONLY'});
  await assert.rejects(enqueue({...item, reviewPrompt: 'a'.repeat(2001)}), {status: 400});
  let job = await enqueue(item);
  assert.equal(job.totalUnits, checklistReviewBatches.length + 2);
  for (let index = 0; index < 200 && ['queued', 'running'].includes(job.status); index++) {
    await delay(25);
    job = await app.request('/review-jobs/' + job.id);
  }
  assert.equal(job.status, 'completed');
  assert.equal(job.completedUnits, job.totalUnits);
  const report = await app.request(`/reviews/${job.items[0].reviewId}?projectId=${draft.id}`);
  const [result] = report.reports;
  assert.equal(report.reviewProfile, item.reviewProfile);
  assert.equal(report.reviewPromptApplied, true);
  assert.ok(!JSON.stringify(report).includes(item.reviewPrompt));
  for (const request of requests) {
    assert.equal(request.reviewPreference, item.reviewPrompt);
    assert.ok(request.system.includes('Preserve all required checks'));
    assert.ok(!request.system.includes(item.reviewPrompt));
  }
  assert.deepEqual(result.checklistResults.map(row => row.id), iclrChecklist91.map(row => row.id));
  assert.deepEqual(result.checklistCoverage, {
    total: 91, checked: 91, present: 1, notFound: 83, insufficient: 6, notApplicable: 1, unchecked: 0,
  });
  assert.deepEqual(result.findings.map(row => [row.kind, row.checklistId, row.location.page]), [['weakness', 'ICLR-01', 1]]);
  assert.equal(result.background.task, '用准确率评估预测结果。');
  assert.deepEqual(result.claims.map(row => [row.location.page, row.evidence[0].location.page]), [[1, 1]]);
  assert.equal(result.peerConclusion.verdict.peerEvidence[0].paperId, peer.id);
  const calls = requests.filter(input => input.reviewScope === 'checklist');
  assert.equal(calls.length, checklistReviewBatches.length + 1);
  assert.deepEqual(new Set(calls.flatMap(input => input.checklist.map(check => check.id))), new Set(iclrChecklist91.map(row => row.id)));
  assert.ok(calls.every(input => input.documentContext.text.includes('[PDF page 1]')));
  assert.deepEqual(await app.request(`/reviews/${prior.id}?projectId=${draft.id}`), prior);
});
