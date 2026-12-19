import assert from 'node:assert/strict';
import {test} from 'node:test';
import {reviewLocator} from '../src/review.mjs';
import {groundPeerConclusion, preparePeerManuscriptEvidence, readPeerConclusion} from '../src/review-peers.mjs';

const paperEvaluation = 'The manuscript evaluates Atlas on the official test split and reports macro-F1 of 71.2%.';
const paperOmission = 'We did not evaluate on Earth because its license did not permit retraining.';
const peerResults = 'Atlas uses the official test split and Earth uses the challenge split. The official baseline reports macro-F1 of 73.4%.';
const peerExperiment = 'The sensitivity analysis varies query length and measures the effect of retrieval depth.';
const sources = [
  {id: 'peer-1', paperId: 'baseline-a', title: 'Baseline paper', file: 'Baseline.pdf', page: 3, chunkId: 19, quote: peerResults},
  {id: 'peer-2', paperId: 'baseline-a', title: 'Baseline paper', file: 'Baseline.pdf', page: 5, chunkId: 25, quote: peerExperiment},
];
const locate = reviewLocator([], [paperEvaluation, paperOmission]);
const reference = {manuscriptQuote: paperEvaluation, pageHint: 1, peerCitations: [{id: 'peer-1', quote: ''}]};
const conclusion = (findings, verdict = {}) => ({verdict: {status: 'conditional', text: '主比较在官方划分下可核对。', ...reference, ...verdict}, findings});
const finding = changes => ({kind: 'shared_dataset', status: 'documented', text: '双方均使用「Atlas」官方测试划分。', ...reference, ...changes});

test('peer conclusions verify the paired documents and preserve precise locations', () => {
  const raw = conclusion([
    finding(),
    finding({kind: 'different_dataset', text: '原稿使用「Atlas」，同行还在「Earth」挑战划分报告结果。'}),
    finding({kind: 'difference', text: '表 2 对应同一指标，原稿为 71.2%，同行为 73.4%。',
      peerCitations: [{id: 'peer-1', quote: 'The official baseline reports macro-F1 of 73.4%.'}]}),
  ], {pageHint: 2});
  assert.equal(readPeerConclusion(raw).findings.length, 3);
  const result = groundPeerConclusion(raw, sources, locate);
  assert.equal(result.verdict.status, 'conditional');
  assert.equal(result.verdict.manuscriptLocation.page, 1, 'use the verified page, not the supplied hint');
  const [shared, different, metrics] = result.findings;
  assert.equal(shared.peerEvidence[0].quote, peerResults);
  assert.equal(different.peerEvidence[0].chunkId, 19);
  assert.equal(metrics.peerEvidence[0].page, 3);
  assert.equal(metrics.peerEvidence[0].quote, 'The official baseline reports macro-F1 of 73.4%.');
});

test('peer conclusions reject invented dataset names, results, excerpts and source IDs', () => {
  const raw = conclusion([
    finding({text: '双方采用「AtlasSmall」。'}),
    finding({text: '双方采用「Earth」。'}),
    finding({kind: 'difference', text: '同行为 91.9%。'}),
    finding({kind: 'difference', text: '同行为 73.4。'}),
    finding({kind: 'difference', text: '同行为 73.4%。', peerCitations: [{id: 'peer-1', quote: 'Atlas uses the official test split.'}]}),
    finding({kind: 'difference', text: '比较相同。', peerCitations: [{id: 'peer-15', quote: ''}]}),
    finding({kind: 'difference', text: '比较相同。', peerCitations: [{id: 'peer-1', quote: 'Evidence generated out of scope.'}]}),
    finding({kind: 'difference', text: '比较相同。', manuscriptQuote: 'The manuscript does not contain this fabricated result.'}),
  ], {status: 'comparable', peerCitations: [{id: 'peer-1', quote: ''}, {id: 'outside-project', quote: ''}]});
  const result = groundPeerConclusion(raw, sources, locate);
  assert.equal(result.verdict.status, 'insufficient');
  assert.equal(result.verdict.peerEvidence.length, 0);
  assert.deepEqual(result.findings, []);
});

test('peer conclusions distinguish explicit exclusion from an experiment that still needs checking', () => {
  const raw = conclusion([
    finding({kind: 'dataset_gap', text: '作者明确未在「Earth」上评估。', manuscriptQuote: paperOmission, pageHint: 2}),
    finding({kind: 'dataset_gap', text: '稿件没有使用「Earth」。'}),
    finding({kind: 'experiment_gap', text: '现有材料未能确认是否做过改变查询长度的敏感性测试。',
      peerCitations: [{id: 'peer-2', quote: ''}]}),
    finding({kind: 'experiment_gap', status: 'unverified', text: '当前主表未报告改变检索深度后的敏感性结果。',
      peerCitations: [{id: 'peer-2', quote: ''}]}),
    finding({kind: 'experiment_gap', status: 'unverified', text: '当前稿件未提供足够结果。', manuscriptQuote: '', pageHint: 0,
      peerCitations: [{id: 'peer-2', quote: ''}]}),
    finding({kind: 'experiment_gap', status: 'unverified', text: '作者没有做敏感性分析。',
      peerCitations: [{id: 'peer-2', quote: ''}]}),
    finding({kind: 'dataset_gap', status: 'unverified', text: '需核对「Mars」的跨域数据。'}),
  ]);
  const result = groundPeerConclusion(raw, sources, locate);
  assert.deepEqual(result.findings.map(({kind, status}) => [kind, status]), [
    ['dataset_gap', 'documented'], ['experiment_gap', 'unverified'], ['experiment_gap', 'unverified'],
  ]);
  assert.equal(result.findings[0].manuscriptLocation.page, 2);
  assert.equal(result.findings[1].peerEvidence[0].page, 5);
});

test('dataset identifiers with alternate hyphens are checked separately from results', () => {
  const manuscriptQuote = 'On PersonaMem–v2 the model reports memory construction results for the official test split.';
  const peerQuote = 'PersonaMem-v2 is evaluated using the official test split and its error categories.';
  const versions = conclusion([
    finding({text: '双方使用「PersonaMem-v2」。', manuscriptQuote}),
    finding({text: '双方使用「PersonaMem-v2.1」。', manuscriptQuote}),
    finding({text: '双方使用「PersonaMem-v2」，资料增加 22%。', manuscriptQuote}),
  ]);
  const result = groundPeerConclusion(versions, [{...sources[0], quote: peerQuote}], reviewLocator([], [manuscriptQuote]));
  assert.deepEqual(result.findings.map(item => item.text), ['双方使用「PersonaMem-v2」。']);
});

test('a verdict without source evidence remains insufficient', () => {
  const raw = conclusion([], {status: 'not_comparable', text: '这项比较不公平。', manuscriptQuote: '', pageHint: 0, peerCitations: []});
  assert.equal(groundPeerConclusion(raw, sources, locate).verdict.status, 'insufficient');
  assert.deepEqual(groundPeerConclusion({...raw, findings: [{kind: 'unknown'}]}, sources, locate).findings, []);
});

test('an insufficient verdict keeps its specific explanation when both source sides are verified', () => {
  const raw = conclusion([], {status: 'insufficient', text: '现有划分描述未能确认实现是否匹配。'});
  const result = groundPeerConclusion(raw, sources, locate);
  assert.equal(result.verdict.status, 'insufficient');
  assert.equal(result.verdict.text, raw.verdict.text);
  assert.equal(result.verdict.manuscriptLocation.page, 1);
  assert.equal(result.verdict.peerEvidence[0].page, 3);
});

test('flat comparison accepts extra fields, optional hints and cited IDs without losing other supported rows', () => {
  const fairness = {kind: 'fairness', status: 'conditional', conclusion: '官方划分相同，仍需核对实施条件。',
    quote: paperEvaluation, page: '1', peerIds: ['peer-1'], note: 'unused by PaperStudio'};
  const shared = {kind: 'shared_dataset', text: '双方都使用 “Atlas” 的官方划分。',
    manuscriptQuote: paperEvaluation, peerCitations: 'peer-1'};
  const experiment = {kind: 'experiment-gap', text: '建议在相同输入下补做查询长度敏感性分析。',
    manuscriptQuote: paperEvaluation, peerCitations: {id: 'peer-2', title: 'extra metadata'}};
  const unsupported = {...shared, text: '双方都使用 "Earth"。'};
  const badCitation = {...experiment, peerCitations: {id: {trim: 'invalid'}}};
  const unsupportedFairness = {...fairness, peerIds: ['unknown-source']};
  const attempts = [null, unsupportedFairness, fairness, {kind: 'unknown'}, shared, unsupported, experiment, badCitation];
  for (const raw of [attempts, {items: attempts, summary: 'extra'}, {peerConclusion: {items: attempts}}]) {
    const result = groundPeerConclusion(JSON.stringify(raw), sources, locate);
    assert.equal(result.verdict.status, 'conditional');
    assert.equal(result.verdict.manuscriptLocation.page, 1);
    assert.deepEqual(result.findings.map(({kind, status}) => [kind, status]),
      [['shared_dataset', 'documented'], ['experiment_gap', 'unverified']]);
    assert.equal(result.findings[1].peerEvidence[0].page, 5);
  }
});

test('comparison recovers complete rows from fenced output and an unfinished array', () => {
  const shared = finding({text: '双方使用 "Atlas"。'});
  const other = finding({kind: 'difference', text: '同行报告 73.4%。'});
  const fenced = '同行证据\n```json\n' + JSON.stringify({items: [shared, other]}) + '\n```';
  const cut = '{"items":[' + JSON.stringify(shared) + ',{"kind":';
  assert.equal(groundPeerConclusion(fenced, sources, locate).findings.length, 2);
  assert.equal(groundPeerConclusion(cut, sources, locate).findings.length, 1);
  assert.equal(readPeerConclusion('这个返回中没有可核对的条目。'), null);
});

test('comparison resolves supplied manuscript IDs to locally matched PDF pages, with literal fallback', () => {
  const pages = [paperEvaluation, paperOmission];
  const anchors = preparePeerManuscriptEvidence(pages, locate);
  assert.deepEqual(anchors, [
    {id: 'M1', page: 1, quote: paperEvaluation}, {id: 'M2', page: 2, quote: paperOmission},
  ]);
  const items = [
    {kind: 'fairness', status: 'conditional', text: '只可比较采用相同官方划分的结果。', manuscriptId: 'm-1', peerCitations: ['peer-1']},
    {kind: 'shared_dataset', text: '双方使用「Atlas」。', manuscriptId: 'M1', peerCitations: ['peer-1']},
    {kind: 'dataset_gap', text: '作者明确未在「Earth」评估。', manuscriptId: 'M2', peerCitations: ['peer-1']},
    {kind: 'experiment_gap', text: '建议补做查询长度控制。', manuscriptId: 'M99', peerCitations: ['peer-2']},
    {kind: 'experiment_gap', text: '补做检索深度敏感性实验。', manuscriptId: 'M99',
      manuscriptQuote: paperEvaluation, pageHint: 1, peerCitations: ['peer-2']},
  ];
  const result = groundPeerConclusion({items}, sources, locate, anchors);
  assert.equal(result.verdict.manuscriptLocation.page, 1);
  assert.deepEqual(result.findings.map(item => [item.kind, item.manuscriptLocation.page]),
    [['shared_dataset', 1], ['dataset_gap', 2], ['experiment_gap', 1]]);
  const misplaced = [{...anchors[0], page: 2}];
  const verified = groundPeerConclusion({items: items.slice(0, 2)}, sources, locate, misplaced);
  assert.equal(verified.verdict.status, 'insufficient');
  assert.deepEqual(verified.findings, []);
});
