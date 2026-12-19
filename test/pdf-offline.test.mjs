import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import test from 'node:test';
import {loadPdfContext, preparePdfContext} from '../src/pdf-context.mjs';
import {findReviewBaselines} from '../src/review-baselines.mjs';
import {studio, workspace, stop} from './fixtures.mjs';

test('PDF context and knowledge work without Poppler on PATH', async t => {
  const originalPath = process.env.PATH;
  process.env.PATH = resolve(await workspace('empty-path-'));
  t.after(() => { process.env.PATH = originalPath; });
  assert.equal(spawnSync('pdftotext', ['-v'], {windowsHide: true}).error?.code, 'ENOENT');
  const app = await studio(await workspace('pdf-offline-'));
  t.after(() => stop(app.server));
  const main = await readFile('examples/showcase/main.pdf');
  const row = /Trailing median[ \t]{2,}6[ \t]+0\.286[ \t]+No[ \t]+0\b/;

  await t.test('manuscript text and table layout preserve page boundaries', async () => {
    const draft = await app.request('/projects/import-pdf?name=main.pdf', {method: 'POST', body: main});
    const target = {projectId: draft.id, baseRevision: draft.revision};
    const pdfContext = await preparePdfContext(app.projects, target, draft.build.id);
    const job = {...target, pdfContext};
    const {text, pages} = await loadPdfContext(app.projects, job, 'text');
    assert.equal(pages.length, 2);
    assert.match(text, /\[PDF page 1\][\s\S]*A parcel monitor[\s\S]*\[PDF page 2\][\s\S]*Limitations/);
    const layout = await loadPdfContext(app.projects, job, 'layout');
    assert.equal(layout.pages.length, 2);
    assert.doesNotMatch(layout.pages[0], row);
    assert.match(layout.pages[1], row);
    assert.deepEqual(findReviewBaselines(layout.pages).map(({method, page}) => [method, page]),
      [['Raw', 2], ['Trailing mean', 2], ['Trailing median', 2]]);
  });

  await t.test('knowledge search returns the right page and layout returns only that page', async () => {
    const paper = await app.knowledge.importBytes('main.pdf', main);
    assert.equal(paper.pageCount, 2);
    const [hit] = app.knowledge.search('Limitations');
    assert.equal(hit.id, paper.id);
    assert.equal(hit.page, 2);
    const layout = await app.knowledge.reviewPageLayout(hit.id, hit.page);
    assert.match(layout, row);
    assert.doesNotMatch(layout, /A parcel monitor/);
    const peer = await app.knowledge.importBytes('peer.pdf', await readFile('examples/showcase/peers/duration.pdf'));
    assert.equal(peer.title, 'How Long Must a Jolt Last?');
    assert.equal(peer.author, 'PaperStudio Examples');
    assert.match(await app.knowledge.reviewPageLayout(peer.id, 1), /Trailing mean[ \t]{2,}1\.143[ \t]+11–15/);
  });

  await t.test('local GB-EUC-H CMap decodes Chinese for indexing', async () => {
    const paper = await app.knowledge.importBytes('cjk.pdf', await readFile('test/fixtures/cjk.pdf'));
    assert.match(paper.excerptEn, /中文测试/);
    assert.equal(app.knowledge.search('中文测试')[0].id, paper.id);
  });
});
