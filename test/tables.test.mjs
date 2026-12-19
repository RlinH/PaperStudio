import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatTable } from '../src/tables.mjs';
import { ProjectStore } from '../src/project.mjs';

const example = fileURLToPath(new URL('../examples/two-column', import.meta.url));
const artifactDirectory = fileURLToPath(new URL('../.artifacts', import.meta.url));
const hasTeX = ['latexmk', 'pdflatex', 'bibtex'].every(command => !spawnSync(command, ['--version'], { windowsHide: true }).error);

test('keeps numeric cells, math, citation keys and comments verbatim in both layouts', () => {
  const table = String.raw`\begin{tabular}{lrr}
% Documentation on the row below.
\toprule
Fixture & Score & Source \\[1pt]
\midrule
Escape \& character & $0.72$ & \cite{local-source} \\
\bottomrule
\end{tabular}`;
  const result = formatTable(table);
  assert.equal(result.columns, 3);
  assert.deepEqual(result.header, ['Fixture', 'Score', 'Source']);
  assert.deepEqual(result.rows, [[String.raw`Escape \& character`, '$0.72$', String.raw`\cite{local-source}`]]);
  for (const variant of result.variants) {
    assert.match(variant.replacementLatex, /% Documentation on the row below\./);
    assert.deepEqual(formatTable(variant.replacementLatex).rows, result.rows);
  }
  assert.throws(() => formatTable(table.replace('Fixture & Score', String.raw`\multicolumn{2}{c}{Scores}`)), { status: 422, code: 'table_source_mode' });
});

test('compiles two distinct table candidates to real PDFs without changing project source', { skip: !hasTeX }, async t => {
  await mkdir(artifactDirectory, { recursive: true });
  const directory = await mkdtemp(path.join(artifactDirectory, 'test-table-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const projectDir = path.join(directory, 'paper');
  await cp(example, projectDir, { recursive: true });
  const store = new ProjectStore(path.join(directory, 'store'));
  const project = await store.importFolder(projectDir);
  const block = project.blocks.find(item => item.type === 'table');
  const target = await store.target(project.id, { blockId: block.id, scope: 'table' });
  const table = formatTable(target.latex);
  assert.deepEqual(table.rows, [['Small', '32', '2'], ['Medium', '128', '5']]);
  const artifacts = await Promise.all(table.variants.map(async variant => {
    const preview = await store.preview(project.id, { target, replacement: variant.replacementLatex });
    assert.equal(preview.status, 'ok', preview.log);
    const pdf = await readFile(await store.previewPdf(project.id, preview.previewId));
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    return pdf;
  }));
  assert.notDeepEqual(artifacts[0], artifacts[1]);
  assert.deepEqual(await readFile(path.join(projectDir, 'main.tex')), await readFile(path.join(example, 'main.tex')));
});
