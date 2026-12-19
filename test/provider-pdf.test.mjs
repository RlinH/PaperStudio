import assert from 'node:assert/strict';
import test from 'node:test';
import {createAI} from '../src/ai.mjs';
import { pdfContextMode, providerDefaults, requestModel } from '../src/provider.mjs';
import { conferenceReviewBatches, paperReviewFields, paperReviewPrompt } from '../src/review.mjs';
import { peerComparisonField } from '../src/review-peers.mjs';
import {emptyPeerConclusion, workspace} from './fixtures.mjs';

const pdf = { filename: 'fixture.pdf', base64: Buffer.from('%PDF-1.7\nSynthetic document.\n%%EOF\n').toString('base64') };
const draft = { draft: 'Selected paragraph only.' };
const output = '{"ok":"yes"}';

function rewrite(config, input, document) {
  return requestModel({ ...config, model: 'fixture-model', timeoutMs: 5000 }, 'fixture-key', 'Rewrite the selected range.',
    input, { ok: 8 }, undefined, undefined, { pdf: document });
}

test('native providers send the exact PDF and the selected text together', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    const host = new URL(url).hostname;
    if (host === 'generativelanguage.googleapis.com') {
      return Response.json({ candidates: [{ content: { parts: [{ text: output }] } }] });
    }
    if (host === 'api.anthropic.com') return Response.json({ content: [{ type: 'text', text: output }] });
    return Response.json({ choices: [{ message: { content: output } }] });
  });
  const configs = [providerDefaults.gemini, { kind: 'compatible', baseUrl: 'https://api.openai.com/v1' },
    { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' }];
  for (const config of configs) {
    assert.equal(pdfContextMode(config), 'file');
    assert.deepEqual((await rewrite(config, draft, pdf)).result, { ok: 'yes' });
  }
  const [gemini, openai, anthropic] = fetch.mock.calls.map(({ arguments: [, options] }) => {
    assert.equal(options.redirect, 'error');
    return JSON.parse(options.body);
  });
  const selectedText = JSON.stringify(draft);
  assert.deepEqual(gemini.contents, [{ role: 'user', parts: [
    { inlineData: { mimeType: 'application/pdf', data: pdf.base64 } }, { text: selectedText },
  ] }]);
  assert.deepEqual(openai.messages[1], { role: 'user', content: [
    { type: 'file', file: { filename: pdf.filename, file_data: `data:application/pdf;base64,${pdf.base64}` } },
    { type: 'text', text: selectedText },
  ] });
  assert.deepEqual(anthropic.messages[0], { role: 'user', content: [
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.base64 } },
    { type: 'text', text: selectedText },
  ] });
});

test('Qwen, compatible gateways and CLI use whole-document text', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: output } }] }));
  for (const config of [providerDefaults.qwen, providerDefaults['qwen-anthropic'], providerDefaults.antigravity,
    { kind: 'openai', baseUrl: 'https://api.openai.com.example.invalid/v1' }]) {
    assert.equal(pdfContextMode(config), 'text');
  }
  const input = { ...draft, documentContext: { text: 'Page 1.\nPage 2.\nPage 3.' } };
  assert.deepEqual((await rewrite(providerDefaults.qwen, input)).result, { ok: 'yes' });
  const options = fetch.mock.calls[0].arguments[1];
  assert.deepEqual(JSON.parse(JSON.parse(options.body).messages[1].content), input);
  await assert.rejects(rewrite(providerDefaults.qwen, draft, pdf), { code: 'PDF_FILE_UNSUPPORTED' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('Gemini review omits transport array bounds and still validates the full review', async t => {
  const fixture = {
    summary: '简短结论', strengths: '证据可查',
    background: {task: '', painPoint: '', prerequisites: [], method: ''},
    claims: [{kind: 'novelty', claim: '测试主张', conditions: '只使用样例', quote: '', pageHint: 0,
      evidence: [{label: '样例证据', quote: '', pageHint: 0}]}],
    issues: Array.from({length: 24}, (_, index) => ({severity: 'minor', title: `Finding ${index + 1}`, quote: '',
      relatedQuote: '', why: 'Missing detail.', suggestion: 'Explain the detail.', pageHint: 0, relatedPageHint: 0})),
    peerComparison: [],
  };
  const oversize = structuredClone(fixture);
  oversize.claims[0].evidence = Array.from({length: 5}, () => fixture.claims[0].evidence[0]);
  const tooManyIssues = {...fixture, issues: [...fixture.issues, {...fixture.issues[0], title: 'Finding 25'}]};
  const replies = [fixture, oversize, tooManyIssues];
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    candidates: [{content: {parts: [{text: JSON.stringify(replies.shift())}]}}],
  }));
  const config = {kind: 'gemini', baseUrl: 'https://gemini-fixture.invalid/v1beta', model: 'fixture', timeoutMs: 5000};
  const review = () => requestModel(config, 'fixture-key', paperReviewPrompt, {reviewScope: 'paper'},
    {...paperReviewFields, peerComparison: peerComparisonField}, undefined, undefined,
    {pdf, relaxGeminiArrayBounds: true});
  assert.deepEqual((await review()).result, fixture);
  await assert.rejects(review(), {code: 'INVALID_PROVIDER_OUTPUT'});
  await assert.rejects(review(), {code: 'INVALID_PROVIDER_OUTPUT'});
  const body = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  const schema = body.generationConfig.responseJsonSchema;
  assert.doesNotMatch(JSON.stringify(schema), /"maxItems"/);
  assert.deepEqual(schema.properties.claims.items.properties.kind.enum, paperReviewFields.claims.schema.items.properties.kind.enum);
  assert.equal(schema.properties.peerComparison.items.additionalProperties, false);
  assert.match(body.systemInstruction.parts[0].text, /"maxItems":4/);
  assert.match(body.systemInstruction.parts[0].text, /"maxItems":24/);
  assert.equal(body.contents[0].parts[0].inlineData.data, pdf.base64);
});

test('conference Gemini attaches the original PDF once and uses the same approved page text for findings', {
  skip: process.platform !== 'win32',
}, async t => {
  const quotes = new Map(conferenceReviewBatches.filter(batch => batch.kind).map(batch => [batch.id,
    Array.from({length: batch.limit}, (_, index) => `The verified audit ${batch.id} records item ${index + 1} in the table.`)]));
  const evidence = [...quotes.values()].flat().join('\n');
  const loads = [];
  const service = createAI(await workspace('native-conference-context-'), {loadCompiledPdf: (_, mode) => {
    loads.push(mode);
    if (mode === 'file') return pdf;
    return {filename: pdf.filename, text: `[PDF page 1]\n${evidence}`};
  }});
  t.after(() => service.close());
  await service.saveConfig('gemini', {kind: 'gemini', model: 'gemini-4-hydrogen', baseUrl: 'http://127.0.0.1:7777/v1beta',
    apiKey: 'native-conference-test-credential', stream: false});
  const captured = [];
  let exhausted = false;
  t.mock.method(globalThis, 'fetch', async (url, {body}) => {
    assert.equal(new URL(url).host, '127.0.0.1:7777');
    const {contents, generationConfig} = JSON.parse(body);
    const parts = contents[0].parts;
    const input = JSON.parse(parts.at(-1).text);
    captured.push({parts, input, generationConfig});
    if (input.reviewBatch === 'strengths-contribution' && !exhausted) {
      exhausted = true;
      return Response.json({candidates: [{finishReason: 'MAX_TOKENS', content: {parts: [{text: '{"findings": ['}]}}]});
    }
    const result = input.reviewScope === 'peer-comparison' ? {peerConclusion: emptyPeerConclusion}
      : input.reviewBatch === 'overview'
      ? {summary: '概述', background: {task: '', painPoint: '', prerequisites: [], method: ''}, claims: []}
      : {findings: quotes.get(input.reviewBatch).map((quote, index) => ({priority: 'major', title: `${input.reviewBatch} ${index + 1}`,
        target: 'Verified table', quote, pageHint: 1, relatedQuote: '', relatedPageHint: 0, why: '范围影响结果。', suggestion: '核对条件。'}))};
    return Response.json({candidates: [{content: {parts: [{text: JSON.stringify(result)}]}}]});
  });
  let units = 0;
  const report = await service.review({id: 'native-test', revision: 'r1', build: {id: 'b1'}}, {
    scope: 'paper', reviewFormat: 'conference', providerIds: ['gemini'], pdfContextModes: {gemini: 'file'},
  }, {blocks: [], pdfContext: {filename: pdf.filename, source: 'imported-pdf'}, peerEvidence: [{id: 'peer-1'}],
    getEvidencePages: () => [evidence], onProgress: () => units++});
  assert.equal(units, conferenceReviewBatches.length);
  assert.deepEqual(loads, ['file']);
  assert.deepEqual(Object.values(report.reports[0].coverage).map(row => row.grounded), [10, 30, 15]);
  const [overview] = captured.filter(request => request.input.reviewBatch === 'overview');
  const retried = captured.filter(request => request.input.reviewBatch === 'strengths-contribution');
  assert.deepEqual(retried.map(request => request.generationConfig.maxOutputTokens), [16_384, 24_576]);
  assert.equal(overview.parts[0].inlineData.data, pdf.base64);
  assert.equal(overview.generationConfig.maxOutputTokens, 24_576);
  assert.equal(overview.generationConfig.thinkingConfig.thinkingLevel, 'medium');
  assert.ok(overview.generationConfig.responseJsonSchema);
  const comparisons = captured.filter(request => request.input.reviewScope === 'peer-comparison');
  assert.equal(comparisons.length, 2);
  const [comparison] = comparisons;
  assert.equal(comparison.parts.length, 1);
  assert.equal(comparison.input.documentContext.text, `[PDF page 1]\n${evidence}`);
  assert.equal(comparison.generationConfig.responseJsonSchema, undefined);
  assert.equal(comparison.input.peerEvidence.length, 1);
  assert.ok(comparison.input.manuscriptEvidence.length);
  assert.ok(captured.filter(request => request !== overview && !comparisons.includes(request)).every(({parts, input, generationConfig}) => parts.length === 1 &&
    input.documentContext.source === 'imported-pdf' && input.documentContext.text === `[PDF page 1]\n${evidence}` &&
    input.peerEvidence.length === 1 && generationConfig.thinkingConfig.thinkingLevel === 'low'));
});

test('Gemini distinguishes max-token truncation and content filtering from malformed model JSON', async t => {
  const config = {...providerDefaults.gemini, model: 'fixture', timeoutMs: 5000, stream: true};
  const responses = [
    {candidates: [{finishReason: 'MAX_TOKENS', content: {parts: [{text: '{"ok":'}]}}]},
    {promptFeedback: {blockReason: 'SAFETY'}},
    {candidates: [{finishReason: 'STOP', content: {parts: [{text: '{"ok":'}]}}]},
    {candidates: [{finishReason: 'MAX_TOKENS', content: {parts: [{text: output}]}}]},
  ];
  t.mock.method(globalThis, 'fetch', async () => new Response(`data: ${JSON.stringify(responses.shift())}\n\n`,
    {headers: {'Content-Type': 'text/event-stream'}}));
  const invoke = () => requestModel(config, 'fixture-key', 'Return the synthetic check.', {}, {ok: 8}, undefined, () => {});
  await assert.rejects(invoke(), {code: 'GEMINI_MAX_TOKENS'});
  await assert.rejects(invoke(), {code: 'GEMINI_CONTENT_BLOCKED'});
  await assert.rejects(invoke(), {code: 'INVALID_PROVIDER_OUTPUT'});
  assert.deepEqual((await invoke()).result, {ok: 'yes'});
});
