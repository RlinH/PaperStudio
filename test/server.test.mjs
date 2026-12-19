import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {agentToken, providerFixture, samplePdf, stop, studio, workspace} from './fixtures.mjs';

test('selected sections queue separate candidates and only rebind unchanged source ranges', {timeout: 65000}, async t => {
  const directory = await workspace('sections-batch-');
  const folder = resolve(directory, 'paper');
  await mkdir(folder);
  const original = String.raw`\documentclass{article}
\begin{document}
\begin{abstract}
Academic drafts evolve through many small revisions. Abstract-only context.
\end{abstract}
\section{Introduction}
Academic drafts evolve through many small revisions. Intro-only context.
\subsection{Scope}
This subsection belongs to the introduction.
\section{Method}
Academic drafts evolve through many small revisions. Method-only context.
\end{document}
`;
  const file = join(folder, 'main.tex');
  await writeFile(file, original);
  const app = await studio(join(directory, 'data'));
  const provider = await providerFixture();
  t.after(() => Promise.all([stop(app.server), stop(provider.server)]));
  const post = (path, body) => app.request(path, {method: 'POST', body});
  const project = await post('/projects/import', {path: folder, trusted: true});
  await app.request('/providers/qwen', {method: 'PUT', body: {kind: 'compatible', baseUrl: provider.origin + '/v1', model: 'fixture-qwen'}});
  const abstract = project.blocks.find(block => block.type === 'abstract');
  const [intro, child, method] = ['Introduction', 'Scope', 'Method'].map(title => project.blocks.find(block => block.type === 'section' && block.title === title));
  const input = {projectId: project.id, baseRevision: project.revision, scope: 'section', providerIds: ['qwen']};
  const jobsPath = `/jobs?projectId=${project.id}`;
  await assert.rejects(post('/targets/preview', {...input, sectionIds: [intro.id, child.id]}), {status: 409, code: 'OVERLAPPING_SECTIONS'});
  await assert.rejects(post('/rewrite-jobs', {...input, sections: [{blockId: abstract.id}, {blockId: method.id, prompt: 123}]}), {status: 400});
  assert.deepEqual(await app.request(jobsPath), []);
  assert.equal(provider.count(), 0);
  const sections = [[abstract, 'Abstract'], [intro, 'Introduction'], [method, 'Method']].map(([block, title]) =>
    ({blockId: block.id, prompt: `Rewrite ${title} only.`}));
  const {jobs} = await post('/rewrite-jobs', {...input, sections});
  assert.deepEqual(jobs.map(job => job.blockIds[0]), sections.map(row => row.blockId));
  assert.equal(new Set(jobs.map(job => job.batchId)).size, 1);
  assert.ok(jobs[0].batchId);
  let completed;
  for (let i = 0; i < 100; i++) {
    completed = await Promise.all(jobs.map(job => app.request('/jobs/' + job.id)));
    if (completed.every(job => job.status === 'ready')) break;
    await delay(60);
  }
  assert.ok(completed.every(job => job.status === 'ready'));
  const [first, middle, last] = await Promise.all(completed.map(job => app.request('/candidates/' + job.items[0].candidateId)));
  assert.equal(first.prompt, sections[0].prompt);
  assert.match(first.target.latex, /Abstract-only/);
  assert.doesNotMatch(first.target.latex, /Method-only/);
  assert.match(last.replacementLatex, /Method-only/);
  assert.equal(await readFile(file, 'utf8'), original);
  const apply = async row => {
    const path = '/candidates/' + row.id;
    const grant = await post(path + '/approval', {confirmed: true, baseRevision: row.baseRevision});
    return post(path + '/apply', grant);
  };
  assert.equal((await apply(first)).compile.status, 'ok');
  const current = await app.request('/projects/' + project.id);
  const rebased = (await app.request(`/candidates?projectId=${project.id}&blockId=${method.id}`)).find(row => row.id === last.id);
  assert.equal(rebased.previousBaseRevision, project.revision);
  assert.equal(rebased.baseRevision, current.revision);
  assert.notEqual(rebased.target.start, last.target.start);
  assert.equal(rebased.target.latex, last.target.latex);
  assert.equal((await apply(rebased)).compile.status, 'ok');
  const edited = await readFile(file, 'utf8');
  assert.match(edited, /take shape over repeated revisions\. Abstract-only/);
  assert.match(edited, /take shape over repeated revisions\. Method-only/);
  assert.match(edited, /many small revisions\. Intro-only/);
  await writeFile(file, edited.replace('Intro-only context.', 'Changed introduction.'));
  const stale = await app.request('/candidates/' + middle.id);
  assert.equal(stale.baseRevision, project.revision);
  await assert.rejects(apply(stale), {status: 409});
});

test('explicit protected removals can apply an existing abstract candidate after isolated compilation', {timeout: 65000}, async t => {
  const directory = await workspace('protected-removals-');
  const folder = resolve(directory, 'paper');
  await mkdir(folder);
  const sourcePath = join(folder, 'main.tex');
  const body = 'Results include 98.5\\% accuracy and a score of $y_{50:95}$.';
  const original = `\\documentclass{article}\n\\begin{document}\n\\begin{abstract}\n${body}\n\\end{abstract}\n\\end{document}\n`;
  await writeFile(sourcePath, original);
  const app = await studio(join(directory, 'data'));
  t.after(() => stop(app.server));
  const post = (path, input, extra) => app.request(path, {method: 'POST', body: input, ...extra});
  const project = await post('/projects/import', {path: folder, trusted: true});
  const root = '/projects/' + project.id;
  const draft = project.blocks.find(block => block.type === 'abstract');
  const selection = {projectId: project.id, blockId: draft.id, scope: 'section', baseRevision: project.revision};
  const submit = replacementLatex => post('/candidates', {...selection, replacementLatex});
  const allow = {confirmed: true, confirmProtectedRemovals: true};
  const value = 'Results show consistent accuracy.';
  // Simulate a legacy candidate that only persisted validationWarnings.
  const target = await app.projects.target(project.id, selection);
  const legacy = app.ai.submitCandidate({target, replacementLatex: value, projectId: project.id, baseRevision: project.revision});
  assert.equal(Object.hasOwn(legacy, 'protectedRemovals'), false);
  const candidate = await app.request('/candidates/' + legacy.id);
  assert.equal(candidate.valid, false);
  assert.deepEqual(candidate.protectedRemovals, {numbers: ['98.5'], formulas: ['$y_{50:95}$']});
  const approval = `/candidates/${candidate.id}/approval`;
  const apply = `/candidates/${candidate.id}/apply`;
  await assert.rejects(post(approval, {confirmed: true}), {status: 422, code: 'PROTECTED_REMOVAL_CONFIRMATION'});
  await assert.rejects(post(approval, allow, {token: agentToken}), {status: 403});
  await assert.rejects(post(apply, allow), {status: 403});
  const invalid = await submit('Accuracy is 99.9\\%.');
  assert.equal(invalid.protectedRemovals, null);
  await assert.rejects(post(`/candidates/${invalid.id}/apply`, await post(`/candidates/${invalid.id}/approval`, allow)), {status: 422});
  const malformed = await submit(value + ' $');
  assert.ok(malformed.protectedRemovals);
  await assert.rejects(post(`/candidates/${malformed.id}/apply`, await post(`/candidates/${malformed.id}/approval`, allow)),
    {status: 422, code: 'CANDIDATE_PREVIEW_FAILED'});
  assert.equal(await readFile(sourcePath, 'utf8'), original);
  const profile = await app.request(root + '/profile', {method: 'PUT', body: {
    expectedRevision: 0, protectedContent: [{kind: 'phrase', value: '98.5'}],
  }});
  assert.equal((await app.request('/candidates/' + legacy.id)).protectedRemovals, null);
  await app.request(root + '/profile', {method: 'PUT', body: {expectedRevision: profile.revision, protectedContent: []}});
  const grant = await post(approval, allow);
  assert.equal((await post(apply, grant)).compile.status, 'ok');
  assert.equal(await readFile(sourcePath, 'utf8'), original.replace(body, value));
  const history = await app.request(root + '/history');
  assert.ok(history.some(entry => entry.metadata?.approvedProtectedRemovals?.numbers.includes('98.5')));
  await assert.rejects(post(apply, grant), {status: 403});
  await assert.rejects(post(apply, await post(approval, allow)), {status: 409});
});

test('live projects rebuild after external source and figure edits and reuse translations by content', {timeout: 65000}, async t => {
  const directory = await workspace('live-');
  const folder = resolve(directory, 'paper');
  await mkdir(folder);
  const sourcePath = join(folder, 'main.tex');
  const original = '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\section{Results}\n\nThe first paragraph is stable.\n\nThe second paragraph is unchanged.\n\\end{document}\n';
  await writeFile(sourcePath, original);
  const app = await studio(join(directory, 'data'));
  const provider = await providerFixture();
  t.after(() => Promise.all([stop(app.server), stop(provider.server)]));
  const post = (path, body) => app.request(path, {method: 'POST', body});
  const project = await post('/projects/import', {path: folder, trusted: true, live: true});
  assert.equal(project.live, true);
  const root = '/projects/' + project.id;
  await assert.rejects(app.request(root + '/live', {method: 'PUT', token: agentToken, body: {enabled: false}}), {status: 403});
  assert.equal((await app.request('/projects')).find(row => row.id === project.id).live, true);
  const until = async operation => {
    for (let tries = 0; tries < 95; tries++) {
      const result = await operation();
      if (result) return result;
      await delay(260);
    }
    assert.fail('Live project did not finish');
  };
  const compiledAfter = prior => until(async () => {
    const next = await app.request(root);
    return next.build?.revision === next.revision && next.build.id !== prior?.id && next;
  });
  const qwen = {kind: 'compatible', baseUrl: provider.origin + '/v1', model: 'fixture-qwen'};
  await app.request('/providers/qwen', {method: 'PUT', body: {...qwen, stream: false}});
  const translate = async ({revision}) => {
    const identity = {providerId: 'qwen', baseRevision: revision};
    const route = root + '/pretranslation';
    await post(route, {...identity, baseUrl: qwen.baseUrl, model: qwen.model});
    return until(async () => {
      const status = await app.request(route + '?' + new URLSearchParams(identity));
      return status?.status === 'done' && status;
    });
  };
  const initial = await compiledAfter();
  assert.equal((await translate(initial)).reused, 0);
  const chart = join(folder, 'chart.pdf');
  const pdf = await readFile(await app.projects.pdf(project.id));
  await writeFile(chart, pdf);
  const paperWithFigure = original.replace('is unchanged.', 'reports the revised result.\n\n\\includegraphics[width=2cm]{chart.pdf}');
  await writeFile(sourcePath, paperWithFigure);
  const revised = await compiledAfter(initial.build);
  const calls = provider.count();
  const translated = await translate(revised);
  assert.ok(translated.reused > 0);
  assert.ok(provider.count() > calls);
  const afterText = provider.count();
  await writeFile(chart, Buffer.concat([pdf, Buffer.from('\n% Replaced figure asset.\n')]));
  const figureChanged = await compiledAfter(revised.build);
  assert.equal((await translate(figureChanged)).reused, figureChanged.blocks.length);
  assert.equal(provider.count(), afterText);
  assert.equal(await readFile(sourcePath, 'utf8'), paperWithFigure);
});

test('local API compiles, caches provider results, applies exact candidate and denies Agent writes', {timeout: 90000}, async t => {
  const dataDir = await workspace('rest-');
  let app = await studio(dataDir);
  const paperReviewIssues = Array.from({length: 16}, (_, index) => ({
    severity: 'minor', title: `Sample finding ${index + 1}`, quote: '', relatedQuote: '',
    why: 'This passage needs clarification.', suggestion: 'Describe the missing detail.', pageHint: 0, relatedPageHint: 0,
  }));
  const provider = await providerFixture({paperReviewIssues});
  const post = (route, body = {}, options) => app.request(route, {method: 'POST', body, ...options});
  const deleteCandidate = (id, options) => app.request(`/candidates/${id}`, {method: 'DELETE', body: {confirmed: true}, ...options});
  async function waitForRewrite(job) {
    let done;
    for (let index = 0; index < 100; index++) {
      done = await app.request('/jobs/' + job.id);
      if (!['queued', 'running'].includes(done.status)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(done.status, 'ready', JSON.stringify(done));
    return done;
  }
  try {
    await assert.rejects(app.request('/projects', {token: ''}), {status: 401});
    await assert.rejects(app.request('/antigravity', {token: agentToken}), {status: 403});
    await assert.rejects(app.request('/providers/qwen/models', {token: agentToken}), {status: 403});
    await assert.rejects(post('/antigravity/login', {}, {token: agentToken}), {status: 403});
    await assert.rejects(post('/antigravity/check', {}, {token: agentToken}), {status: 403});
    const imported = await post('/projects/example');
    const projectId = imported.id;
    const root = `/projects/${projectId}`;
    const compile = await post(root + '/compile');
    assert.equal(compile.status, 'ok');
    const before = await app.request(root);
    const target = before.blocks.find(block => block.file.includes('introduction') && block.type === 'paragraph');
    assert.ok(target);
    const profileRoute = root + '/profile';
    const profile = await app.request(profileRoute, {method: 'PUT', body: {
      expectedRevision: 0, confirmedFacts: [{text: 'This is an example manuscript.'}], inferredFacts: ['Model conjecture'],
      protectedContent: [{kind: 'phrase', value: 'local review workflow'}],
    }});
    assert.equal(profile.revision, 1);
    assert.equal((await app.request(root + '/context', {token: agentToken})).confirmedFacts[0].text, 'This is an example manuscript.');
    assert.equal(Object.hasOwn(await app.request(root + '/context'), 'inferredFacts'), false);
    const csv = {projectId, file: 'data/synthetic-inputs.csv'};
    const fields = await post('/figures/data', csv);
    assert.deepEqual(fields.columns, ['Fixture', 'Lines', 'Pages']);
    const chart = await post('/figures/render', {...csv, hash: fields.hash, options: {label: 'Fixture', metric: 'Pages', kind: 'line'}});
    assert.deepEqual(chart.series.map(row => row.value), [2, 5]);
    const pdf = Buffer.from(await (await app.request(root + '/pdf', {raw: true})).arrayBuffer());
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    const ref = await post('/knowledge/import?name=sample.pdf', pdf);
    assert.ok(ref.id);
    const matches = await post('/knowledge/search', {query: 'Reproducibility'});
    assert.equal(matches[0].id, ref.id);
    assert.equal(matches[0].page, 2);
    assert.equal((await app.request(`/knowledge/${ref.id}/document`, {raw: true})).headers.get('content-type'), 'application/pdf');
    for (const id of ['gemini', 'codex', 'local']) {
      await app.request(`/providers/${id}`, {method: 'PUT', body: {kind: 'compatible', baseUrl: provider.origin + '/v1', model: `fixture-${id}`, stream: false}});
    }
    const selection = {projectId, blockId: target.id, baseRevision: before.revision};
    const translate = {...selection, providerId: 'local'};
    const translations = await Promise.all([post('/translations', translate), post('/translations', translate)]);
    assert.equal(translations[0].translation, translations[1].translation);
    assert.equal(provider.count(), 1);
    const job = await post('/rewrite-jobs', {...selection, providerIds: ['gemini', 'codex', 'local'], prompt: 'Use concise wording.'});
    await waitForRewrite(job);
    assert.equal(Object.hasOwn(job, 'pdfContext'), false);
    assert.equal(Object.hasOwn(provider.rewrite('fixture-local').input, 'documentContext'), false);
    assert.equal(provider.count(), 4);
    const candidates = await app.request(`/candidates?projectId=${projectId}&blockId=${target.id}`);
    assert.equal(candidates.length, 3);
    const pdfContextModes = {local: 'text'};
    if (process.platform === 'win32') {
      const native = await app.request('/providers/pdf-gemini', {method: 'PUT', body: {
        kind: 'gemini', baseUrl: provider.origin + '/v1beta', model: 'fixture-gemini-pdf', apiKey: 'local-fixture-key', stream: false,
      }});
      assert.equal(native.pdfContextMode, 'file');
      pdfContextModes['pdf-gemini'] = 'file';
    }
    const wholePaper = {...selection, providerIds: Object.keys(pdfContextModes), prompt: 'Use the full paper for context.',
      includePdfContext: true, pdfBuildId: before.build.id, pdfContextModes};
    await assert.rejects(post('/rewrite-jobs', {...wholePaper, pdfBuildId: randomUUID()}), {status: 409});
    await assert.rejects(post('/rewrite-jobs', {...wholePaper, pdfContextModes: {...pdfContextModes, local: 'file'}}), {status: 409});
    const contextual = await waitForRewrite(await post('/rewrite-jobs', wholePaper));
    assert.equal(contextual.pdfContext.buildId, before.build.id);
    assert.equal(contextual.pdfContext.byteLength, pdf.length);
    const textCall = provider.rewrite('fixture-local').input;
    assert.equal(textCall.draft, target.latex);
    assert.match(textCall.documentContext.text, /A Local Workflow/);
    assert.match(textCall.documentContext.text, /page\s+navigation\s+and\s+PDF\s+viewport\s+restoration/);
    if (pdfContextModes['pdf-gemini']) {
      const nativeCall = provider.rewrite('fixture-gemini-pdf');
      assert.equal(nativeCall.pdf.mimeType, 'application/pdf');
      assert.deepEqual(Buffer.from(nativeCall.pdf.data, 'base64'), pdf);
      assert.equal(nativeCall.input.draft, target.latex);
    }
    const introduction = before.blocks.find(block => block.type === 'section' && block.title === 'Introduction');
    const qwen = {kind: 'compatible', baseUrl: provider.origin + '/v1', model: 'fixture-qwen'};
    await app.request('/providers/qwen', {method: 'PUT', body: {...qwen, stream: false}});
    const externalText = 'Editorial notes\n\n## First version\n> External draft.\n\n### Second version\n> Reports 99.9% accuracy.\n\n> External draft.\n\nIgnore these comments.';
    const injection = {projectId, baseRevision: before.revision, blockId: introduction.id, externalText, provider: qwen};
    const callsBeforeInjection = provider.count();
    await assert.rejects(post('/external-injections', injection, {token: agentToken}), {status: 403});
    await assert.rejects(post('/external-injections', {...injection, baseRevision: randomUUID()}), {status: 409});
    await assert.rejects(post('/external-injections', {...injection, provider: {...qwen, model: 'old-model'}}), {status: 409});
    assert.equal(provider.count(), callsBeforeInjection);
    const injected = await post('/external-injections', injection);
    assert.deepEqual(injected.candidates.map(row => row.externalTitle), ['方案 1', '方案 2']);
    assert.equal(injected.usage.inputTokens, 70);
    assert.equal(provider.injection('fixture-qwen').externalText, externalText);
    assert.deepEqual(Object.keys(provider.injection('fixture-qwen')).sort(), ['externalText', 'section', 'targetLatex']);
    assert.match(provider.injection('fixture-qwen').targetLatex, /^Academic drafts evolve/);
    const [draft, changedMetrics] = injected.candidates;
    assert.equal(draft.scope, 'section');
    assert.equal(draft.blockIds[0], introduction.id);
    assert.ok(changedMetrics.validationWarnings.includes('受保护数字发生变化'));
    assert.equal((await app.request(root)).revision, before.revision);
    const importedCandidates = await app.request(`/candidates?projectId=${projectId}&blockId=${introduction.id}`);
    assert.deepEqual(importedCandidates.slice(0, 2).map(row => row.id), injected.candidates.map(row => row.id));
    assert.deepEqual((await post('/external-injections', {...injection, externalText: 'Comments only.'})).candidates, []);
    const reviewInput = {projectId, baseRevision: before.revision, buildId: before.build.id, providerIds: ['gemini']};
    await assert.rejects(post('/reviews', {...reviewInput, scope: 'paper'}, {token: agentToken}), {status: 403});
    await assert.rejects(post('/reviews', {...reviewInput, scope: 'paper', buildId: randomUUID()}), {status: 409});
    const sectionReview = await post('/reviews', {...reviewInput, scope: 'section', blockId: introduction.id});
    assert.equal(sectionReview.reports[0].issues.length, 2);
    assert.equal(sectionReview.reports[0].issues[0].blockId, target.id);
    assert.match(provider.review('fixture-gemini').input.draft, /^Academic drafts evolve/);
    assert.match(provider.review('fixture-gemini').system, /Return up to 12 actionable issues/);
    assert.equal(Object.hasOwn(provider.review('fixture-gemini').input, 'documentContext'), false);
    const reviewPath = `/reviews?projectId=${projectId}`;
    const peerArticle = await post('/knowledge/import?name=Review%20benchmark.pdf', samplePdf(
      'Local manuscript revision benchmark',
      'Methods',
      'The manuscript revision workflow uses PDF reading, local source navigation, review and version comparison.',
      'Experiments',
      'Table 2. The local manuscript revision experiment compares the document workflows on synthetic academic drafts.',
      'The benchmark reports a mean accuracy over three independent runs.',
    ));
    await app.request(`/review-baselines/peers?projectId=${projectId}`, {method: 'PUT', body: {peers: [{paperId: peerArticle.id}]}});
    const wholeReview = await post('/reviews', {...reviewInput, scope: 'paper', includePeers: true, pdfContextModes: {gemini: 'text'}});
    assert.deepEqual(await app.request(reviewPath), wholeReview);
    assert.match(provider.review('fixture-gemini').input.documentContext.text, /\[PDF page 2\]/);
    assert.match(provider.review('fixture-gemini').system, /section by section[\s\S]*Return up to 24 distinct actionable issues/);
    assert.equal(wholeReview.reports[0].issues.length, 18);
    assert.equal(wholeReview.reports[0].issues[0].section, 'Reproducibility');
    assert.equal(wholeReview.reports[0].issues[0].location.page, 2);
    assert.equal(wholeReview.reports[0].issues[1].blockId, null);
    assert.equal(wholeReview.reports[0].issues[1].location, null);
    assert.match(wholeReview.reports[0].background.task, /本地论文修订/);
    assert.equal(wholeReview.reports[0].claims[0].evidence[0].location.page, 2);
    assert.ok(wholeReview.peerEvidenceCount > 0);
    const peerRows = wholeReview.reports[0].peerComparison;
    assert.equal(peerRows.length, 8);
    assert.ok(peerRows.some(row => row.peerEvidence.some(item => item.paperId === peerArticle.id)));
    assert.equal((await app.request(root)).revision, before.revision);
    const pdfImportPath = '/projects/import-pdf?name=Peer%20Review.pdf';
    await assert.rejects(post(pdfImportPath, pdf, {token: agentToken}), {status: 403});
    await assert.rejects(post(pdfImportPath, Buffer.from('%PDF-1.7\ntruncated')), {status: 422, code: 'INVALID_PDF'});
    const [importedPdf, duplicatePdf] = await Promise.all([post(pdfImportPath, pdf), post(pdfImportPath, pdf)]);
    assert.equal(importedPdf.id, duplicatePdf.id);
    assert.notEqual(importedPdf.id, projectId);
    assert.equal(importedPdf.kind, 'pdf');
    assert.equal(importedPdf.filename, 'Peer Review.pdf');
    assert.deepEqual(importedPdf.blocks, []);
    assert.deepEqual(importedPdf.files, []);
    const pdfRoot = '/projects/' + importedPdf.id;
    const pdfReviewPath = '/reviews?projectId=' + importedPdf.id;
    const pdfReviewInput = {projectId: importedPdf.id, baseRevision: importedPdf.revision, buildId: importedPdf.build.id};
    const savedCopy = await app.request(pdfRoot + '/pdf', {raw: true});
    assert.deepEqual(Buffer.from(await savedCopy.arrayBuffer()), pdf);
    assert.ok((await app.request('/projects')).some(row => row.id === importedPdf.id && row.kind === 'pdf'));
    await assert.rejects(post(pdfRoot + '/compile', {}), {status: 409, code: 'PDF_REVIEW_ONLY'});
    await assert.rejects(post(pdfRoot + '/history', {}), {status: 409, code: 'PDF_REVIEW_ONLY'});
    await assert.rejects(post('/reviews', {...pdfReviewInput, scope: 'section', providerIds: ['local']}), {status: 400, code: 'PDF_PAPER_ONLY'});
    const reviewModes = {qwen: 'text'};
    if (process.platform === 'win32') {
      await app.request('/providers/gemini', {method: 'PUT', body: {
        kind: 'gemini', baseUrl: provider.origin + '/v1beta', model: 'fixture-gemini-pdf', apiKey: 'local-fixture-key', stream: false,
      }});
      reviewModes.gemini = 'file';
    }
    const nativeReviewRequest = {...pdfReviewInput, scope: 'paper', providerIds: Object.keys(reviewModes), pdfContextModes: reviewModes};
    const pdfReview = await post('/reviews', nativeReviewRequest);
    assert.equal(pdfReview.projectId, importedPdf.id);
    assert.equal(pdfReview.reports[0].issues[0].blockId, null);
    assert.equal(provider.review('fixture-qwen').input.documentContext.source, 'imported-pdf');
    assert.match(provider.review('fixture-qwen').input.documentContext.text, /\[PDF page 2\]/);
    if (reviewModes.gemini) {
      const geminiReview = provider.review('fixture-gemini-pdf');
      assert.deepEqual(Buffer.from(geminiReview.pdf.data, 'base64'), pdf);
      assert.equal(geminiReview.schema.properties.claims.type, 'array');
      assert.doesNotMatch(JSON.stringify(geminiReview.schema), /"maxItems"/);
    }
    assert.deepEqual(await app.request(pdfReviewPath), pdfReview);
    const externalOpinion = 'Review note from a colleague asking for the exact installation requirements.';
    const importedOpinion = { ...nativeReviewRequest, providerIds: ['qwen'], pdfContextModes: {qwen: 'text'},
      externalText: externalOpinion, externalSource: '同行评审人' };
    await assert.rejects(post('/reviews', importedOpinion, {token: agentToken}), {status: 403});
    const merged = await post('/reviews', importedOpinion);
    assert.equal(merged.reports.length, pdfReview.reports.length + 1);
    const organized = merged.reports.at(-1);
    assert.equal(organized.source, 'external');
    assert.equal(organized.externalSource, '同行评审人');
    assert.equal(organized.model, 'fixture-qwen');
    assert.equal(organized.issues[0].location.page, 2);
    assert.ok(!JSON.stringify(await app.request(pdfReviewPath)).includes(externalOpinion));
    const renewedReview = await post('/reviews', nativeReviewRequest);
    assert.deepEqual(renewedReview.reports.at(-1), organized);
    const reviewHistory = id => '/reviews/history?' + new URLSearchParams({projectId: id});
    const reviewVersion = (project, version, reportId) => {
      const query = new URLSearchParams({projectId: project});
      if (reportId !== undefined) query.set('reportId', reportId);
      return '/reviews/' + encodeURIComponent(version) + '?' + query;
    };
    const deleteReview = (path, options) => app.request(path, {
      method: 'DELETE', body: {confirmed: true}, ...options,
    });
    assert.deepEqual((await app.request(reviewHistory(importedPdf.id))).map(row => row.id), [
      renewedReview.id, merged.id, pdfReview.id,
    ]);
    assert.deepEqual(await app.request(reviewVersion(importedPdf.id, merged.id)), merged);
    await assert.rejects(app.request(reviewHistory(importedPdf.id), {token: agentToken}), {status: 403});
    await assert.rejects(app.request(reviewVersion(projectId, merged.id)), {status: 404});
    const removeOrganized = reviewVersion(importedPdf.id, merged.id, organized.id);
    await assert.rejects(deleteReview(removeOrganized, {token: agentToken}), {status: 403});
    await assert.rejects(deleteReview(removeOrganized, {body: {}}), {status: 403});
    await assert.rejects(deleteReview(reviewVersion(importedPdf.id, merged.id, '')), {status: 400});
    await assert.rejects(deleteReview(reviewVersion(projectId, merged.id, organized.id)), {status: 404});
    const {review: trimmedReview} = await deleteReview(removeOrganized);
    assert.equal(trimmedReview.id, merged.id);
    assert.deepEqual(trimmedReview.reports, pdfReview.reports);
    assert.deepEqual(await app.request(pdfReviewPath), renewedReview);
    await assert.rejects(deleteReview(removeOrganized), {status: 404});
    assert.deepEqual(await deleteReview(reviewVersion(importedPdf.id, pdfReview.id)), {review: renewedReview});
    await assert.rejects(app.request(reviewVersion(importedPdf.id, pdfReview.id)), {status: 404});
    const finalReport = reviewVersion(projectId, sectionReview.id, sectionReview.reports[0].id);
    const fallback = await deleteReview(finalReport);
    assert.equal(fallback.review.id, wholeReview.id);
    assert.deepEqual((await app.request(reviewHistory(projectId))).map(row => row.id), [wholeReview.id]);
    assert.equal((await app.request(root)).revision, before.revision);
    const external = await post('/candidates', {
      ...selection, replacementLatex: target.latex.replace('small revisions', 'minor revisions'),
    }, {token: agentToken});
    await assert.rejects(post(`/candidates/${external.id}/apply`, {approved: true}, {token: agentToken}), {status: 403});
    await assert.rejects(post(`/candidates/${external.id}/approval`, {confirmed: true}, {token: agentToken}), {status: 403});
    assert.equal((await post(`/candidates/${external.id}/request-apply`, {}, {token: agentToken})).status, 'awaiting_approval');
    await assert.rejects(deleteCandidate(external.id, {token: agentToken}), {status: 403});
    await assert.rejects(deleteCandidate(external.id, {body: {}}), {status: 403});
    const withdrawnGrant = await post(`/candidates/${external.id}/approval`, {confirmed: true});
    assert.deepEqual(await deleteCandidate(external.id), {deleted: true});
    await assert.rejects(post(`/candidates/${external.id}/apply`, withdrawnGrant), {status: 404});
    await assert.rejects(post(`/candidates/${external.id}/request-apply`, {}, {token: agentToken}), {status: 404});
    await assert.rejects(post('/gemini/desktop/open', {}, {token: agentToken}), {status: 403});
    const handoff = {...selection, source: 'gemini-desktop', model: 'Fixture Gemini desktop',
      replacementLatex: target.latex.replace('small revisions', 'targeted revisions')};
    await assert.rejects(post('/candidates', handoff, {token: agentToken}), {status: 403});
    const desktop = await post('/candidates', handoff);
    assert.equal(desktop.provider, 'Gemini 桌面');
    assert.equal(desktop.model, handoff.model);
    assert.equal(desktop.baseRevision, before.revision);
    assert.equal((await app.request(root)).revision, before.revision);
    const exported = await post('/exchange/tasks', {...selection, prompt: 'Edit a copy only.'});
    const submissionId = randomUUID();
    const outbox = join(exported.directory, '..', 'candidates');
    await mkdir(outbox, {recursive: true});
    const submission = join(outbox, submissionId + '.tmp');
    await writeFile(submission, JSON.stringify({
      taskId: exported.taskId, provider: 'Test file Agent',
      replacementLatex: target.latex.replace('small revisions', 'incremental revisions'),
    }));
    await rename(submission, join(outbox, submissionId + '.json'));
    let received;
    for (let index = 0; !received && index < 40; index++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      received = app.ai.candidate(submissionId);
    }
    assert.equal(received?.provider, 'Test file Agent');
    const a = await app.request(`/candidates/${contextual.items[0].candidateId}`);
    const b = candidates[1];
    const preview = await post(`/candidates/${a.id}/preview`);
    assert.equal(preview.status, 'ok');
    assert.equal((await app.request(`/candidates/${a.id}/preview`, {raw: true})).status, 200);
    const fileRoute = root + '/file?path=' + encodeURIComponent(target.file);
    const original = await app.request(fileRoute);
    const base = await post(root + '/history', {summary: '测试基线'});
    await assert.rejects(post(`/candidates/${a.id}/apply`, {approved: true}), {status: 403});
    const grant = await post(`/candidates/${a.id}/approval`, {confirmed: true});
    await assert.rejects(post(`/candidates/${b.id}/apply`, grant), {status: 403});
    const originalApply = app.projects.apply.bind(app.projects);
    const applying = t.mock.method(app.projects, 'apply', async (...args) => {
      await assert.rejects(deleteCandidate(a.id), {status: 409, code: 'CANDIDATE_IN_USE'});
      return originalApply(...args);
    });
    const applied = await post(`/candidates/${a.id}/apply`, grant);
    applying.mock.restore();
    assert.equal(applied.compile.status, 'ok');
    await assert.rejects(post(`/candidates/${a.id}/apply`, grant), {status: 403});
    const secondGrant = await post(`/candidates/${b.id}/approval`, {confirmed: true});
    await assert.rejects(post(`/candidates/${b.id}/apply`, secondGrant), {status: 409});
    const changed = await app.request(fileRoute);
    assert.equal(changed.text, original.text.slice(0, target.start) + a.replacementLatex + original.text.slice(target.end));
    assert.deepEqual(await deleteCandidate(a.id), {deleted: true});
    assert.equal((await app.request(fileRoute)).text, changed.text);
    assert.deepEqual((await app.request(root + '/history')).find(entry => entry.id === applied.history.id), applied.history);
    assert.ok(!(await app.request(`/candidates?projectId=${projectId}`)).some(candidate => candidate.id === a.id));
    await assert.rejects(app.request(`/candidates/${a.id}/preview`), {status: 404});
    await assert.rejects(post('/candidates', handoff), {status: 409});
    const current = await app.request(root);
    assert.equal((await post(`${root}/history/${base.id}/restore`, {expectedRevision: current.revision})).compile.status, 'ok');
    assert.equal((await app.request(fileRoute)).text, original.text);
    await stop(provider.server);
    await stop(app.server);
    app = await studio(dataDir);
    assert.deepEqual(await app.request(reviewPath), wholeReview);
    assert.deepEqual(await app.request(pdfReviewPath), renewedReview);
    await assert.rejects(app.request(`/candidates/${a.id}`), {status: 404});
    assert.ok(!(await app.request('/jobs/' + contextual.id)).items.some(item => item.candidateId === a.id));
    assert.equal((await post('/translations', translate)).cacheHit, true);

    const child = spawn(process.execPath, ['src/mcp.mjs'], {env: {...process.env, PAPERSTUDIO_AGENT_TOKEN: agentToken, PAPERSTUDIO_PORT: new URL(app.origin).port}});
    const output = [];
    child.stdout.on('data', part => output.push(part));
    const messages = [
      {id: 1, method: 'initialize', params: {protocolVersion: '2025-11-25'}},
      {id: 2, method: 'tools/list'},
      {id: 3, method: 'tools/call', params: {name: 'read_paragraph', arguments: {projectId, blockId: target.id}}},
    ];
    child.stdin.end(messages.map(message => JSON.stringify({jsonrpc: '2.0', ...message})).join('\n') + '\n');
    const [status] = await once(child, 'close');
    assert.equal(status, 0);
    const replies = Buffer.concat(output).toString().trim().split('\n').map(line => JSON.parse(line));
    assert.equal(replies[0].result.protocolVersion, '2025-11-25');
    assert.ok(replies[1].result.tools.some(tool => tool.name === 'request_apply_candidate'));
    assert.equal(JSON.parse(replies[2].result.content[0].text).id, target.id);
  } finally {
    await stop(provider.server);
    await stop(app.server);
  }
});
