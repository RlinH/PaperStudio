import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import AdmZip from 'adm-zip';
import { ProjectStore, validateReplacement } from '../src/project.mjs';

const fixture = fileURLToPath(new URL('../examples/two-column', import.meta.url));
const artifactDirectory = fileURLToPath(new URL('../.artifacts', import.meta.url));
const hasTeX = ['latexmk', 'pdflatex', 'bibtex', 'synctex'].every(command => !spawnSync(command, ['--version'], { windowsHide: true }).error);

async function setup(t) {
  await mkdir(artifactDirectory, { recursive: true });
  const directory = await mkdtemp(path.join(artifactDirectory, 'test-project-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const projectDir = path.join(directory, 'paper');
  await cp(fixture, projectDir, { recursive: true });
  const stateDir = path.join(directory, 'data');
  return { projectDir, stateDir, store: new ProjectStore(stateDir) };
}

test('real two-column PDF, SyncTeX, stale selection, Section patch preview, apply, conflict and restore', { skip: !hasTeX }, async t => {
  const { projectDir, stateDir, store } = await setup(t);
  const project = await store.importFolder(projectDir);
  const initial = (await store.history(project.id))[0];
  const intro = project.blocks.find(block => block.type === 'paragraph' && block.file === 'sections/introduction.tex');
  assert.equal(intro.section, 'Introduction');
  const fullSection = await store.target(project.id, { blockId: intro.id, scope: 'section' });
  assert.equal(fullSection.file, intro.file);
  assert.match(fullSection.latex, /We illustrate the workflow/);

  const [build, sameBuild] = await Promise.all([store.compile(project.id), store.compile(project.id)]);
  assert.equal(build.status, 'ok', build.log);
  assert.equal(sameBuild.build.id, build.build.id);
  const pdf = await store.pdf(project.id);
  const originalPdf = await readFile(pdf);
  assert.equal(originalPdf.subarray(0, 5).toString(), '%PDF-');
  assert.match(build.log, /2 pages?/i);
  assert.match(build.log, /applying rule 'bibtex/i);
  const positions = await store.syncForward(project.id, { file: intro.file, line: intro.line });
  assert.equal(positions[0]?.page, 1);
  const selection = 'Academic drafts evolve through many small revisions.';
  const exact = await store.syncReverse(project.id, { ...positions[0], text: selection });
  assert.equal(exact.confidence, 'high');
  assert.equal(exact.block.id, intro.id);
  assert.deepEqual(exact.range, { start: 0, end: selection.length });
  const wrong = await store.syncReverse(project.id, { ...positions[0], text: 'The goal is to test navigation' });
  assert.equal(wrong.confidence, 'low');

  const replacement = fullSection.latex.replace('Academic drafts evolve', 'Academic manuscripts evolve');
  const preview = await store.preview(project.id, { target: fullSection, replacement });
  assert.equal(preview.status, 'ok', preview.log);
  assert.match((await store.readFile(project.id, intro.file)).text, /^Academic drafts/);
  assert.equal((await readFile(await store.previewPdf(project.id, preview.previewId))).subarray(0, 5).toString(), '%PDF-');

  const originalMain = await readFile(path.join(projectDir, 'main.tex'));
  const mathParagraph = project.blocks.find(block => block.type === 'paragraph' && block.latex.includes('Here $d(x,y)$'));
  const mathStart = mathParagraph.start + mathParagraph.latex.indexOf('d(x,y)');
  const mathSelection = await store.target(project.id, { blockId: mathParagraph.id, scope: 'sentence', range: { start: mathStart, end: mathStart + 6 } });
  await assert.rejects(store.apply(project.id, { target: mathSelection, replacement: 'c(x,y)' }), { code: 'protected_content' });
  const update = await store.apply(project.id, { target: fullSection, replacement, metadata: { provider: 'Mock 测试' } });
  assert.equal(update.compile.status, 'ok', update.compile.log);
  assert.deepEqual(await readFile(path.join(projectDir, 'main.tex')), originalMain);
  assert.equal(update.history.compileStatus, 'ok');
  assert.match((await store.readFile(project.id, intro.file)).text, /^Academic manuscripts/);
  await assert.rejects(store.apply(project.id, { target: fullSection, replacement: replacement + ' More text.' }), { status: 409 });
  const stale = await store.syncReverse(project.id, { ...positions[0], text: selection, buildId: build.build.id });
  assert.equal(stale.current, false);
  assert.equal(stale.confidence, 'low');
  assert.equal(stale.range, undefined);

  const freshStore = new ProjectStore(stateDir);
  const diff = await freshStore.historyDiff(project.id, initial.id);
  assert.equal(diff.changes.length, 1);
  assert.equal(diff.changes[0].file, intro.file);
  const restore = await freshStore.restore(project.id, initial.id, (await freshStore.inspect(project.id)).revision);
  assert.equal(restore.compile.status, 'ok', restore.compile.log);
  assert.equal((await freshStore.readFile(project.id, intro.file)).text, await readFile(path.join(fixture, intro.file), 'utf8'));

  const previousPdf = await freshStore.pdf(project.id);
  const main = await freshStore.readFile(project.id, 'main.tex');
  await freshStore.saveFile(project.id, { file: 'main.tex', hash: main.hash,
    text: main.text.replace('\\maketitle', '\\maketitle\n\\unknownFixtureCommand') });
  const failed = await freshStore.compile(project.id);
  assert.equal(failed.status, 'failed');
  assert.equal(await freshStore.pdf(project.id), previousPdf);
  assert.match(failed.log, /Undefined control sequence/);
  assert.ok(failed.diagnostics.some(error => error.file === 'main.tex' && error.line > 0));
});

test('section scope rewrites only the indexed abstract body', async t => {
  const { projectDir, store } = await setup(t);
  const main = path.join(projectDir, 'main.tex');
  const begin = '\\begin{abstract}';
  const end = '\\end{abstract}';
  const draft = 'This manuscript provides 32 examples using $x+y$ and \\cite{studio-fixture}.\n\nWe evaluate local navigation.';
  const source = (await readFile(main, 'utf8')).replace(/\r\n/g, '\n')
    .replace(/\\begin\{abstract\}[\s\S]*?\\end\{abstract\}/,
      () => `${begin}\n  % Keep this opening comment.\n  ${draft}\n  % Keep this closing comment.\n${end}`);
  await writeFile(main, source);
  const project = await store.importFolder(projectDir);
  const abstract = project.blocks.find(block => block.type === 'abstract');
  const target = await store.target(project.id, { blockId: abstract.id, scope: 'section', baseRevision: project.revision });
  assert.equal(target.scope, 'section');
  assert.deepEqual(target.blockIds, [abstract.id]);
  assert.equal(target.start, source.indexOf(draft));
  assert.equal(target.end, target.start + draft.length);
  assert.equal(target.latex, draft);

  const replacement = draft.replace('This manuscript provides', 'The study presents');
  for (const invalid of [replacement.replace('32', '64'), `${replacement}\n\\input{other}`, `${end}\n${replacement}\n${begin}`]) {
    await assert.rejects(store.apply(project.id, { target, replacement: invalid }), { code: 'protected_content' });
  }
  await assert.rejects(store.apply(project.id, { target: {...target, end: target.end + 1}, replacement }), { status: 409 });
  assert.equal(await readFile(main, 'utf8'), source);

  const applied = await store.apply(project.id, { target, replacement });
  if (hasTeX) assert.equal(applied.compile.status, 'ok', applied.compile.log);
  assert.equal(applied.history.before, draft);
  assert.equal(await readFile(main, 'utf8'), source.replace(draft, replacement));
});

test('proper ZIP extraction and CRLF source conflict checks', async t => {
  const { projectDir, store } = await setup(t);
  const file = path.join(projectDir, 'main.tex');
  const content = (await readFile(file, 'utf8')).replace(/\r?\n/g, '\r\n');
  await writeFile(file, content, 'utf8');
  const zip = new AdmZip();
  zip.addFile('paper/main.tex', Buffer.from(content));
  zip.addFile('paper/sections/introduction.tex', await readFile(path.join(fixture, 'sections/introduction.tex')));
  const imported = await store.importZip(zip.toBuffer(), { name: 'Overleaf Export' });
  assert.equal(imported.name, 'Overleaf Export');
  assert.equal((await store.readFile(imported.id, 'main.tex')).text, content);

  const project = await store.importFolder(projectDir);
  const source = await store.readFile(project.id, 'main.tex');
  const same = await store.saveFile(project.id, { file: 'main.tex', text: source.text.replace(/\r\n/g, '\n'), hash: source.hash });
  assert.equal(same.history, null);
  assert.equal(await readFile(file, 'utf8'), content);
  const target = await store.target(project.id, { blockId: project.blocks.find(block => block.type === 'abstract').id });
  assert.equal(content.slice(target.start, target.end), target.latex);
  await writeFile(file, content.replace('This manuscript provides', 'This sample provides'), 'utf8');
  await assert.rejects(store.saveFile(project.id, { file: 'main.tex', text: source.text, hash: source.hash }), { status: 409 });
  await assert.rejects(store.apply(project.id, { target, replacement: 'Revised abstract.' }), { status: 409 });
  await assert.rejects(store.readFile(project.id, '../main.tex'), { status: 400 });
});

test('bundled PDF is available without local compilation and stays bound to its source revision', async t => {
  const { projectDir, stateDir, store } = await setup(t);
  const prebuiltPdf = Buffer.from('%PDF-1.7\nTest fixture');
  await assert.rejects(store.importFolder(projectDir, { prebuiltPdf: Buffer.from('invalid') }), { code: 'invalid_pdf' });
  const project = await store.importFolder(projectDir, { prebuiltPdf });
  assert.equal(project.lastCompile, null);
  assert.equal(project.build.prebuilt, true);
  assert.equal(project.build.revision, project.revision);
  const reopened = new ProjectStore(stateDir);
  const artifact = await reopened.pdfArtifact(project.id, project.build.id);
  assert.equal(artifact.revision, project.revision);
  assert.deepEqual(await readFile(artifact.pdf), prebuiltPdf);

  const text = 'Academic drafts evolve through many small revisions.';
  const location = { page: 1, x: 0, y: 0, text };
  const match = await reopened.syncReverse(project.id, location);
  assert.equal(match.confidence, 'medium');
  assert.equal(match.file, 'sections/introduction.tex');
  assert.equal(match.range, undefined);
  const source = await reopened.readFile(project.id, match.file);
  await reopened.saveFile(project.id, { file: match.file, hash: source.hash, text: source.text + '\n% New revision' });
  const stale = await reopened.syncReverse(project.id, location);
  assert.equal(stale.current, false);
  assert.equal(stale.block, null);
});

test('deterministic protection for numeric values, references, formulas and LaTeX commands', () => {
  const original = 'The 32 inputs use $x+y$ and follow \\cite{source}.';
  const allowed = 'We group the 32 inputs using $x+y$, following \\cite{source}.';
  assert.equal(validateReplacement(original, allowed).valid, true);
  for (const edit of [
    allowed.replace('32', '31'), allowed.replace('x+y', 'x-y'), allowed.replace('{source}', '{invented}'),
    allowed + '\\input{other}', allowed + '{', allowed + '%' ,
  ]) assert.equal(validateReplacement(original, edit).valid, false, edit);
});

test('opening the project recovers the original bytes after an interrupted write', async t => {
  const { projectDir, stateDir, store } = await setup(t);
  const project = await store.importFolder(projectDir);
  const file = 'main.tex';
  const filePath = path.join(projectDir, file);
  const before = await readFile(filePath, 'utf8');
  const after = before.replace('This manuscript provides', 'This draft provides');
  const journal = path.join(stateDir, 'projects', project.id, 'pending.json');
  await writeFile(journal, JSON.stringify({ id: randomUUID(), changes: [{ file, before, after }] }));
  await writeFile(filePath, after);

  const freshStore = new ProjectStore(stateDir);
  const reopened = await freshStore.inspect(project.id);
  assert.equal(reopened.revision, project.revision);
  assert.equal(await readFile(filePath, 'utf8'), before);
  await assert.rejects(readFile(journal), { code: 'ENOENT' });
});
