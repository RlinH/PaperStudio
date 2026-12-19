import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProjectStore } from '../src/project.mjs';

const base = fileURLToPath(new URL('../.artifacts/', import.meta.url));
await mkdir(base, { recursive: true });
const run = await mkdtemp(path.join(base, 'benchmark-'));
try {
  const paper = path.join(run, 'paper');
  await mkdir(paper);
  const paragraph = 'This synthetic manuscript measures how a local workbench handles a document with narrow text columns and repeated content. The fixture uses predictable page boundaries, ordinary cross references, and deterministic prose so the same input can be built in a fresh workspace.';
  const column = Array.from({ length: 4 }, (_, i) => `${paragraph} This is synthetic paragraph ${i + 1}.`).join('\n\n');
  const body = Array.from({ length: 10 }, (_, i) => `\\section{Benchmark page ${i + 1}}\n${column}\n\\newpage\n${column}\n\\clearpage`).join('\n');
  const source = `\\documentclass[10pt,twocolumn]{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
  await writeFile(path.join(paper, 'main.tex'), source);
  const projects = new ProjectStore(path.join(run, 'store'));
  const project = await projects.importFolder(paper);
  const samples = [];
  const compile = async label => {
    const result = await projects.compile(project.id);
    if (result.status !== 'ok') throw new Error(result.log);
    const pdf = await projects.pdf(project.id);
    const text = execFileSync('pdftotext', ['-layout', pdf, '-'], { encoding: 'utf8', windowsHide: true });
    const pages = text.split('\f').filter(page => page.trim()).length;
    if (pages !== 10) throw new Error(`Expected 10 text-bearing PDF pages, got ${pages}`);
    samples.push({ label, pages, durationMs: result.durationMs });
  };
  await compile('fresh-workspace');
  await compile('same-source-repeat');
  const main = await projects.readFile(project.id, 'main.tex');
  await projects.saveFile(project.id, { file: 'main.tex', hash: main.hash,
    text: main.text.replace('narrow text columns', 'narrow columns') });
  await compile('single-phrase-edit');
  const engine = execFileSync('pdflatex', ['--version'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0];
  console.log(JSON.stringify({ os: `${os.platform()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model,
    memoryGiB: Math.round(os.totalmem() / 2 ** 30), node: process.version, engine, sourceBytes: Buffer.byteLength(source), samples }, null, 2));
} finally {
  const parent = await realpath(base);
  const target = await realpath(run);
  if (path.dirname(target) === parent && path.basename(target).startsWith('benchmark-')) {
    await rm(target, { recursive: true, force: true });
  }
}
