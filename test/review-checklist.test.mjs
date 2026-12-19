import assert from 'node:assert/strict';
import {test} from 'node:test';
import {iclrChecklist91} from '../public/review-checklist-91.mjs';
import {checklistReviewBatches, checklistReviewFields, groundChecklistReview} from '../src/review-checklist.mjs';

const line = 'The evaluation uses the development set for selecting and testing the model.';
const pages = ['A separate paragraph defines the primary task and dataset.', line];
const manuscriptEvidence = [{id: 'M2', page: 2, quote: line}];
const [one, two, three, four, five, six] = iclrChecklist91;
const decision = (check, changes = {}) => ({
  id: check.id, status: 'present', anchorId: 'M2', quote: '', pageHint: 0,
  why: '使用同一数据进行选模和评估会影响可信度。', suggestion: '请在独立测试集评估。', ...changes,
});

test('91 checklist requests cover every canonical item exactly once with bounded dimension batches', () => {
  const checks = checklistReviewBatches.flatMap(batch => batch.checks);
  assert.equal(checks.length, 91);
  assert.equal(new Set(checks.map(check => check.id)).size, 91);
  assert.deepEqual(checks.map(check => check.id), iclrChecklist91.map(check => check.id));
  assert.ok(checklistReviewBatches.every(({label, checks}) =>
    checks.length <= 8 && checks.every(check => check.dimension === label)));
  assert.equal(checklistReviewFields.checks.validate([{id: one.id}, null, {}]), true);
  assert.equal(checklistReviewFields.checks.validate({}), false);
  assert.equal(checklistReviewFields.checks.validate(Array(17)), false);
});

test('only a present result with verified evidence becomes a reported weakness', () => {
  const outcome = groundChecklistReview([{
    checks: [one, two, three, four, five, six],
    result: {checks: [
      decision(one, {pageHint: 999}),
      decision(two, {status: 'not_found'}),
      decision(three, {status: 'not_applicable'}),
      decision(four, {anchorId: 'M999', quote: line, pageHint: 2}),
      decision(five, {why: '评估准确率是 99.9%。'}),
      decision(six, {status: 'unexpected'}),
      {id: 'ICLR-999', status: 'present', anchorId: 'M2'},
    ]},
  }], {pages, manuscriptEvidence});

  assert.deepEqual(outcome.checklistResults.slice(0, 6).map(result => result.status),
    ['present', 'not_found', 'not_applicable', 'insufficient', 'insufficient', 'unchecked']);
  assert.deepEqual(outcome.checklistCoverage,
    {total: 91, checked: 5, present: 1, notFound: 1, insufficient: 2, notApplicable: 1, unchecked: 86});
  assert.equal(outcome.findings.length, 1);
  assert.equal(outcome.findings[0].checklistId, one.id);
  assert.equal(outcome.findings[0].title, one.title);
  assert.equal(outcome.findings[0].kind, 'weakness');
  assert.equal(outcome.findings[0].location.page, 2);
  assert.equal(outcome.findings[0].location.quote, line);
});

test('a retry can establish missing IDs, including using a literal quote fallback', () => {
  const result = groundChecklistReview([
    {checks: [one, two, three], result: {checks: [decision(one), decision(one, {status: 'not_found'})]}},
    {checks: [two]},
    {checks: [one, two], result: {checks: [
      decision(one, {anchorId: '', pageHint: 500, quote: line}),
      decision(two, {status: 'insufficient'}),
    ]}},
  ], {pages, manuscriptEvidence});
  assert.deepEqual(result.checklistResults.slice(0, 3).map(item => item.status), ['present', 'insufficient', 'unchecked']);
  assert.equal(result.findings[0].location.page, 2);
});

test('checks requiring author feedback remain unassessed without it and findings can exceed 30', () => {
  const result = groundChecklistReview(checklistReviewBatches.map(batch => ({
    checks: batch.checks,
    result: {checks: batch.checks.map(check => decision(check))},
  })), {pages, manuscriptEvidence});
  const feedbackIds = iclrChecklist91.filter(check => check.dimension.startsWith('Author Feedback')).map(check => check.id);
  assert.equal(feedbackIds.length, 5);
  assert.equal(result.checklistCoverage.checked, 91);
  assert.equal(result.checklistCoverage.insufficient, feedbackIds.length);
  assert.equal(result.findings.length, 91 - feedbackIds.length);
  assert.ok(feedbackIds.every(id => result.checklistResults.find(row => row.id === id)?.status === 'insufficient'));
});
