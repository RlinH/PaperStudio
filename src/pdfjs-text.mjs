// One-shot Node process. Reserve stdout for the result, including when PDF.js warns about fonts.
import {buffer} from 'node:stream/consumers';
import {fileURLToPath} from 'node:url';
import {DOMMatrix} from '@napi-rs/canvas/geometry.js';

console.log = console.warn;
globalThis.DOMMatrix ??= DOMMatrix;
const {getDocument, GlobalWorkerOptions} = await import('pdfjs-dist/build/pdf.min.mjs');
// The compatibility worker includes typed-array methods missing on earlier Node 24 builds.
GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs');
const assets = fileURLToPath(new URL('../node_modules/pdfjs-dist/', import.meta.url)).replaceAll('\\', '/');

function layoutText(page, items) {
  const viewport = page.getViewport({scale: 1});
  const words = [];
  let left = Infinity;
  for (const item of items) {
    const text = item.str.trim();
    if (!text) continue;
    const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    left = Math.min(left, x);
    words.push({x, y, text, width: item.width, height: item.height});
  }
  const rows = [];
  for (const word of words.sort((a,b) => a.y - b.y)) {
    const row = rows.at(-1);
    if (row && word.y - row[0].y <= Math.max(1, word.height * 0.3)) row.push(word);
    else rows.push([word]);
  }
  // Keep columns aligned for table detection, without expanding arbitrary PDF coordinates unboundedly.
  return rows.map(row => {
    let line = '', end = left;
    for (const word of row.sort((a,b) => a.x - b.x)) {
      const gap = word.x - end;
      if (!line || gap > word.height * 0.75) {
        const column = Math.min(320, Math.round((word.x - left) / 4));
        line += ' '.repeat(Math.max(line ? 2 : 0, column - line.length));
      } else if (gap > word.height * 0.12) line += ' ';
      line += word.text;
      end = word.x + word.width;
    }
    return line;
  }).join('\n');
}

const requested = Number(process.argv[3]);
const task = getDocument({
  data: new Uint8Array(await buffer(process.stdin)), useWorkerFetch: false, useWasm: false,
  cMapUrl: assets + 'cmaps/', cMapPacked: true, standardFontDataUrl: assets + 'standard_fonts/',
  useSystemFonts: false, disableFontFace: true, verbosity: 0,
});
try {
  const doc = await task.promise;
  const {info} = await doc.getMetadata();
  const pages = [];
  for (let n = requested || 1; n <= (requested || doc.numPages); n++) {
    const page = await doc.getPage(n);
    const {items} = await page.getTextContent();
    const text = process.argv[2] === 'layout' ? layoutText(page, items)
      : items.map(item => item.str + (item.hasEOL ? '\n' : '')).join('');
    pages.push(text);
    page.cleanup();
  }
  process.stdout.write(JSON.stringify({pages, title: info.Title || '', author: info.Author || ''}));
} finally {
  await task.destroy();
}
