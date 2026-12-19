import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { hash } from './latex.mjs';
import { serviceError } from './studio-db.mjs';

const filename = 'paper.pdf';
const maxFileBytes = 49_999_999;
const maxExtractBytes = 64 * 1024 * 1024;
const maxTextLength = 400_000;

function tooLarge(message) {
  return serviceError(message, 413, 'PDF_CONTEXT_TOO_LARGE');
}

async function readPdf(file, limit, signal) {
  if ((await stat(file)).size > limit) throw tooLarge('整篇 PDF 超出允许的大小，请关闭整篇上下文或改用其他模型');
  const bytes = await readFile(file, { signal });
  if (bytes.length > limit) throw tooLarge('整篇 PDF 超出允许的大小，请关闭整篇上下文或改用其他模型');
  if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw serviceError('当前编译产物不是有效的 PDF，请重新编译', 422, 'INVALID_PDF_CONTEXT');
  }
  return bytes;
}

function allPages(bytes, signal, layout) {
  const args = [...(layout ? ['-layout'] : []), '-enc', 'UTF-8', '-eol', 'unix', '-', '-'];
  const opts = { timeout: 30_000, maxBuffer: maxTextLength * 4, signal, windowsHide: true };
  return new Promise((resolve, reject) => {
    const worker = execFile('pdftotext', args, opts, (error, stdout) => {
      if (!error) return resolve(stdout);
      if (signal?.aborted) return reject(signal.reason);
      if (error.code === 'ENOENT') return reject(serviceError('使用 PDF 全文文本需要安装 Poppler pdftotext', 503, 'PDF_TEXT_EXTRACTION_FAILED'));
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(tooLarge('PDF 全文文本超过 400,000 字符，请选择支持 PDF 文件的模型或关闭整篇上下文'));
      reject(serviceError('无法提取整篇 PDF 的文字，请重新编译或选择支持 PDF 文件的模型', 422, 'PDF_TEXT_EXTRACTION_FAILED'));
    });
    worker.stdin.on('error', () => {});
    worker.stdin.end(bytes);
  });
}

export async function preparePdfContext(projects, target, buildId) {
  const { projectId, baseRevision } = target;
  const { build, revision, kind } = await projects.inspect(projectId);
  if (revision !== baseRevision || build?.revision !== baseRevision || build?.id !== buildId) {
    throw serviceError('当前 PDF 与所选源码版本不一致，请重新编译并确认发送范围', 409, 'PDF_CONTEXT_STALE');
  }
  const artifact = await projects.pdfArtifact(projectId, buildId);
  if (artifact.revision !== baseRevision) {
    throw serviceError('当前 PDF 与所选源码版本不一致，请重新编译并确认发送范围', 409, 'PDF_CONTEXT_STALE');
  }
  const bytes = await readPdf(artifact.pdf, maxExtractBytes);
  const sha256 = hash(bytes);
  if (kind === 'pdf' && sha256 !== revision) throw serviceError('导入的 PDF 发生变化，请重新导入', 409, 'PDF_CONTEXT_CHANGED');
  return { buildId, revision, filename, sha256, byteLength: bytes.length, ...(kind === 'pdf' ? {source: 'imported-pdf'} : {}) };
}

export async function loadPdfContext(projects, { projectId, baseRevision, pdfContext }, mode, signal) {
  const artifact = await projects.pdfArtifact(projectId, pdfContext.buildId);
  const bytes = await readPdf(artifact.pdf, mode === 'file' ? maxFileBytes : maxExtractBytes, signal);
  if (pdfContext.revision !== baseRevision || artifact.revision !== baseRevision ||
      bytes.length !== pdfContext.byteLength || hash(bytes) !== pdfContext.sha256) {
    throw serviceError('已确认的编译 PDF 发生变化，请重新确认整篇上下文', 409, 'PDF_CONTEXT_CHANGED');
  }
  signal?.throwIfAborted();
  if (mode === 'file') return { filename, base64: bytes.toString('base64') };
  const extracted = await allPages(bytes, signal, mode === 'layout');
  const pages = extracted.split('\f');
  if (pages.length > 1 && !pages.at(-1).trim()) pages.pop();
  if (!pages.some(page => page.trim())) {
    throw serviceError('PDF 没有可提取的文本，请选择支持 PDF 文件的模型', 422, 'PDF_TEXT_EXTRACTION_FAILED');
  }
  if (mode === 'layout') return {pages};
  const text = pages.map((page, index) => `[PDF page ${index + 1}]\n${page.trim()}`).join('\n\n');
  if (text.length > maxTextLength) throw tooLarge('PDF 全文文本超过 400,000 字符，请选择支持 PDF 文件的模型或关闭整篇上下文');
  return { filename, text, pages, source: pdfContext.source };
}
