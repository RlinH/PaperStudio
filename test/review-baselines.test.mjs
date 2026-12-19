import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {findReviewBaselines} from '../src/review-baselines.mjs';
import {prepareSelectedReviewPeerEvidence} from '../src/review-peers.mjs';
import {workspace} from './fixtures.mjs';

test('identifies named method rows, transposed method columns, citations and source pages', () => {
  const pages = [
    `Table 1: Comparison on three held-out cohorts.
Method           Accuracy      Recall
AlphaNet [3]     0.66          0.62
BetaFormer       0.61          0.58
Ours             0.72          0.71

Table 2: Dataset statistics.
Dataset          Samples       Patients
Hospital A       401           353
Hospital B       491           407`,
    `Table 3: Comparative results on two settings.
Dataset      GammaRetrieval      DeltaDense
Dataset A    0.61                0.66
Dataset B    0.76                0.78

References
[3] A. Author. Efficient retrieval with AlphaNet. 2024.`,
  ];
  const found = findReviewBaselines(pages);
  assert.deepEqual(found.map(({method, page, table}) => [method, page, table]), [
    ['AlphaNet', 1, 'Table 1'], ['BetaFormer', 1, 'Table 1'],
    ['GammaRetrieval', 2, 'Table 3'], ['DeltaDense', 2, 'Table 3'],
  ]);
  assert.equal(found[0].reference, '[3] A. Author. Efficient retrieval with AlphaNet. 2024.');
  assert.equal(found[0].quote, 'AlphaNet [3] 0.66 0.62');
  assert.equal(found[2].quote, 'Dataset GammaRetrieval DeltaDense');
  assert.deepEqual(findReviewBaselines(['The text mentions Table 1 but has no actual caption.']), []);
});

test('resolves methods through numbered body citations and complete two-column bibliography entries', () => {
  const layout = (left, right) => left.map((line, index) => line.padEnd(88) + (right[index] || '')).join('\n');
  const pages = [
    `We evaluate RhythmGraph [8] and Window-\nFormer [12] with the same budget.`,
    `Table 1: Comparison on three held-out cohorts.
Method               Accuracy      Recall
RhythmGraph          0.66          0.62
WindowFormer         0.61          0.58
Ours                 0.72          0.71`,
    layout([
      'References',
      '[8] Avery Chen and Jo Park. 2024. Frequency Enhanced',
      '    Graph Representation Learning for Link Prediction.',
      '    In International Conference on Learning Representations.',
      '    https://openreview.net/',
      '    forum?id=ExampleToken',
      '[12] Mackenzie Li. 2023. History-aware Networks for Event',
      '     Aggregation across Multiple Timescales. arXiv:2304.12345',
    ], [
      'A     Right-column Appendix',
      'This unrelated appendix text does not add a publication.',
      'The tests reused the same random seeds on both settings.',
      'RhythmGraph achieved the scores reported in the table.',
      'No numbers from this column belong in a paper identifier.',
      'This text remains independent from the references.',
      'The comparison used a matched amount of task data.',
      'Both datasets used an independently held-out split.',
    ]),
  ];
  const found = findReviewBaselines(pages);
  assert.deepEqual(found.map(({method, searchQuery, identifier, citationPage, referencePage}) =>
    [method, searchQuery, identifier, citationPage, referencePage]), [
    ['RhythmGraph', 'Frequency Enhanced Graph Representation Learning for Link Prediction', 'https://openreview.net/forum?id=ExampleToken', 1, 3],
    ['WindowFormer', 'History-aware Networks for Event Aggregation across Multiple Timescales', 'arXiv:2304.12345', 1, 3],
  ]);
  assert.equal(found[0].citation, 'RhythmGraph [8]');
  assert.equal(found[0].referenceAuthors, 'Avery Chen and Jo Park');
  assert.equal(found[1].referenceYear, '2023');
  assert.doesNotMatch(found[0].reference, /appendix text/u);
});

test('uses unique author-year references and leaves conflicting citations unresolved', () => {
  const pages = [
    `The StableNet (Patel et al., 2022) and CompareFlow (López and Lee 2020) methods address this task.
Prior work calls its method DualMatch [2]. Another passage attributes DualMatch [3] to someone else.

Table 4: Comparison on three held-out cohorts.
Method               Accuracy      Recall
StableNet            0.66          0.62
CompareFlow          0.61          0.58
DualMatch            0.61          0.58
Ours                 0.72          0.71`,
    `References
Patel, A. (2022). Benchmarking Retrieval across Domains. Journal of Methods.
López, M. and Lee, A. (2020). Predicting Distribution Shift. Journal of Methods.
[2] John Kim. 2019. Retrieval Approaches in Smaller Contexts.
[3] Dana Ward. 2023. Iterative Supervision of Graph Ranking.`,
  ];
  const found = findReviewBaselines(pages);
  assert.deepEqual(found.map(({method, referenceTitle}) => [method, referenceTitle]), [
    ['StableNet', 'Benchmarking Retrieval across Domains'],
    ['CompareFlow', 'Predicting Distribution Shift'],
    ['DualMatch', undefined],
  ]);
  assert.equal(found[2].reference, '');
});

test('discovers paired component baselines in a table with a caption below and resolves cited names', () => {
  const pages = [
    `We use the WriterNet framework [1] to populate memory.
The dense baseline uses ORG/dense-base-en-v1.5 [3] to rank candidates.`,
    `Memory                         Retrieval                  Accuracy   Recall
Existing component policies
WriterNet                      CoFAL                      0.66       0.62
Dense-base                     RetrieverNet               0.63       0.59
MemoSystem                                                0.61       0.58
Distilled & Adapted (RL)       Distilled                  0.72       0.71
Table 1: Comparison of memory and retrieval policies.`,
    `References
[1] A. Author. 2024. Writing with Reinforcement Learning. arXiv:2401.12345
[2] B. Author. 2024. Chain-of-Feedback Augmented Learning. arXiv:2402.12345
[3] C. Author. 2024. Dense Representation Resources. arXiv:2403.12345`,
  ];
  const results = findReviewBaselines(pages);
  assert.deepEqual(results.map(({method, page, table}) => [method, page, table]),
    ['WriterNet', 'CoFAL', 'Dense-base', 'RetrieverNet', 'MemoSystem'].map(method => [method, 2, 'Table 1']));
  assert.equal(results.find(item => item.method === 'CoFAL').quote, 'WriterNet CoFAL 0.66 0.62');
  assert.deepEqual(results.filter(item => item.referencePage).map(({method, referenceTitle, identifier, referencePage}) =>
    [method, referenceTitle, identifier, referencePage]), [
    ['WriterNet', 'Writing with Reinforcement Learning', 'arXiv:2401.12345', 3],
    ['CoFAL', 'Chain-of-Feedback Augmented Learning', 'arXiv:2402.12345', 3],
    ['Dense-base', 'Dense Representation Resources', 'arXiv:2403.12345', 3],
  ]);
});

test('selected peer context loads only the chosen local PDF and keeps verified evidence metadata', async () => {
  const picked = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const name = 'AlphaNet comparison.pdf';
  const record = {id: picked, file: name, title: 'Efficient retrieval with AlphaNet'};
  const text = 'Table 2: AlphaNet comparison reports a higher mean accuracy on a strictly held-out test set.';
  const passes = [{page: 3, chunkId: 31, section: 'Evaluation', excerptEn: text}];
  const path = join(await workspace('selected-peer-'), name);
  const contents = Buffer.from('Synthetic test data');
  await writeFile(path, contents);
  const digest = createHash('sha256').update(contents).digest('hex');
  const knowledge = {
    get(id) { return id === picked ? record : null; },
    document(id) { assert.equal(id, picked); return path; },
    reviewPassages(id) { assert.equal(id, picked); return passes; },
    reviewPageLayout: async () => '',
    search() { throw Error('A selected review must not search the rest of the library.'); },
  };
  const selected = [{paperId: picked, page: 3, chunkId: 31, method: 'AlphaNet'}];
  const quotes = await prepareSelectedReviewPeerEvidence(knowledge, {name: 'Test manuscript'}, '', selected);
  assert.equal(quotes.length, 1);
  assert.deepEqual(quotes.map(({paperId, method, page, quote}) => [paperId, method, page, quote]), [[picked, 'AlphaNet', 3, text]]);
  await assert.rejects(prepareSelectedReviewPeerEvidence(knowledge, {kind: 'pdf', revision: digest}, '', selected), {code: 'PEER_SELECTION_SELF'});
  await assert.rejects(prepareSelectedReviewPeerEvidence(knowledge, {}, '', [{paperId: other}]), {code: 'PEER_SELECTION_NOT_FOUND'});
  await assert.rejects(prepareSelectedReviewPeerEvidence(knowledge, {}, '', [{paperId: picked, chunkId: 123}]), {code: 'INVALID_INPUT'});
});

test('comparison context keeps the selected anchor and includes literal training, split, evaluation and resource evidence', async () => {
  const paperId = 'e'.repeat(64);
  const prose = 'The method architecture follows the documented encoding. '.repeat(24);
  const rows = [
    [1, 'Method', 'A reviewer selected this explicit method passage for the comparison.'],
    [2, 'Evaluation', 'We test on the ArchiveQA dataset, with held-out instances and no overlap with the MemoryTest benchmark.'],
    [3, 'Method', 'Table 3 reports the method architecture measurements. ' + prose + 'We reconstruct instruction data from CorpusQA, DialogSet, and ChatGPT4Bench.'],
    [4, 'Evaluation', 'Evaluation is conducted on NQ and HotpotQA in-domain, and on TriviaQA and 2WikiMultiHopQA out-of-distribution.'],
    [5, 'Implementation', 'Training is performed with 8 H100 GPUs for 500 steps and the global batch size is 512.'],
    [6, 'Evaluation', 'The original baseline reports benchmark experiments with separate results, model differences, accuracy, recall and the aggregated exact match metric.'],
    [7, 'Method', 'The architecture includes one algorithm, a dedicated representation and a distinct objective.'],
    [8, 'References', 'A survey uses eight large datasets and no overlap with later evaluation examples on UnknownDataset.'],
  ].map(([page, section, excerptEn]) => ({page, chunkId: page, section, excerptEn}));
  const knowledge = { get: id => id === paperId ? {id, file: 'Comparison.pdf', title: 'Comparison'} : null,
    reviewPassages: id => { assert.equal(id, paperId); return rows; },
    reviewPageLayout: async () => 'Model      Accuracy      Recall\nFirst      81.2          69.9\nSecond     79.1          66.8\nTable 3: Method architecture.' };
  const peers = [{paperId, page: 1, chunkId: 1}];
  const legacy = await prepareSelectedReviewPeerEvidence(knowledge, {}, '', peers);
  const comparison = await prepareSelectedReviewPeerEvidence(knowledge, {}, '', peers, {comparison: true});
  assert.ok(legacy.length <= 5);
  assert.ok(comparison.length <= 7);
  assert.equal(comparison[0].chunkId, 1);
  assert.ok(!legacy.some(entry => entry.quote.includes('H100 GPUs')));
  assert.ok(legacy.some(entry => entry.quote.includes('81.2')));
  assert.ok(comparison.some(entry => entry.page === 2 && entry.quote.includes('no overlap with the MemoryTest benchmark')));
  assert.ok(comparison.some(entry => entry.page === 3 && entry.quote.includes('CorpusQA, DialogSet, and ChatGPT4Bench')));
  assert.ok(comparison.some(entry => entry.page === 4 && entry.quote.includes('TriviaQA and 2WikiMultiHopQA')));
  assert.ok(comparison.some(entry => entry.page === 5 && entry.quote.includes('8 H100 GPUs')));
  assert.ok(comparison.every(entry => rows.find(row => row.chunkId === entry.chunkId).excerptEn.includes(entry.quote)));
  assert.ok(!comparison.some(entry => entry.page === 8));
});
