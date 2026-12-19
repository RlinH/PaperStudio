import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';

function run(command, args, bytes, options) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, options, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', () => {}); // An early exit also closes the input pipe.
    child.stdin.end(bytes);
  });
}

export async function extractPdf(bytes, {layout = false, page, metadata = false, signal, timeout = 30_000, maxBuffer = 12 * 1024 * 1024} = {}) {
  signal?.throwIfAborted();
  const options = {timeout, maxBuffer, signal, windowsHide: true};
  const args = layout ? ['-layout'] : [];
  if (page) args.push('-f', String(page), '-l', String(page));
  let text;
  try {
    text = await run('pdftotext', [...args, '-enc', 'UTF-8', '-eol', 'unix', '-', '-'], bytes, options);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // An incomplete system installation can silently return blank pages without its CMaps.
  if (!text?.trim()) {
    signal?.throwIfAborted();
    // Run the bundled parser outside the server, with PDF bytes supplied only over stdin.
    const local = path => fileURLToPath(new URL(path, import.meta.url));
    const output = await run(process.execPath, [
      '--no-addons', '--max-old-space-size=320', '--permission',
      '--allow-fs-read=' + local('../node_modules/pdfjs-dist/'),
      '--allow-fs-read=' + local('../node_modules/@napi-rs/canvas/'),
      local('pdfjs-text.mjs'), layout ? 'layout' : 'text', String(page || 0),
    ], bytes, options);
    return JSON.parse(output);
  }
  const pages = text.split('\f');
  if (pages.length > 1 && !pages.at(-1).trim()) pages.pop();
  if (!metadata) return {pages};
  const info = await run('pdfinfo', ['-enc', 'UTF-8', '-'], bytes, options).catch(() => '');
  return {pages, title: info.match(/^Title:[ \t]*(.+)$/m)?.[1]?.trim() ?? '',
    author: info.match(/^Author:[ \t]*(.+)$/m)?.[1]?.trim() ?? ''};
}
