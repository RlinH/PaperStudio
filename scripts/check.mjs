import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';

console.log(`Node ${process.version} · ${process.platform}/${process.arch}`);
const checks = [
  ['latexmk', ['-v']],
  ['pdflatex', ['--version']],
  ['xelatex', ['--version']],
  ['lualatex', ['--version']],
  ['bibtex', ['--version']],
  ['biber', ['--version']],
  ['synctex', ['help']],
  ['pdftotext', ['-v']],
];
for (const [file, args] of checks) {
  const checked = spawnSync(file, args, {encoding: 'utf8', windowsHide: true, timeout: 5000});
  const line = `${checked.stdout || ''}\n${checked.stderr || ''}`.split(/\r?\n/).find(text => new RegExp(file, 'i').test(text));
  console.log(`${file}: ${checked.error ? checked.error.code : line?.trim() || '可运行'}`);
}
const browsers = [process.env.PAPERSTUDIO_BROWSER, process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'), process.env.ProgramFiles && join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe')];
console.log(`桌面窗口: ${browsers.find(file => file && existsSync(file)) || '可通过 PAPERSTUDIO_BROWSER 配置 Chromium 路径'}`);
