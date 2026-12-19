import {cp, mkdir, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';

const root = fileURLToPath(new URL('../', import.meta.url));
const executableName = process.argv[2] || 'PaperStudio.exe';
if (!/^PaperStudio(?:-[\w-]+)?\.exe$/i.test(executableName)) throw new Error('Expected a PaperStudio EXE filename.');
const build = spawnSync(process.execPath, ['scripts/build.mjs'], {cwd: root, stdio: 'inherit'});
if (build.status !== 0) process.exit(build.status || 1);
const out = process.argv[3] ? resolve(process.argv[3]) : join(root, 'dist');
const staging = join(out, `PaperStudio-${randomUUID().slice(0, 8)}`);
await mkdir(staging, {recursive: true});
const paths = [
  'node_modules/node-forge', 'node_modules/qrcode-generator',
  'public', 'src', 'examples/two-column', 'package.json', 'package-lock.json',
  ...['main.tex','main.pdf','fieldnote.sty','translations.json','extracted.json','checklist.json','traces.csv','reproduce.mjs',
    'peers/duration.tex','peers/duration.pdf','peers/lookahead.tex','peers/lookahead.pdf'].map(file => 'examples/showcase/'+file),
  'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'SECURITY.md', 'API.md',
  'scripts/start.ps1', 'scripts/check.mjs', 'scripts/benchmark.mjs', 'node_modules/adm-zip', 'node_modules/diff', 'node_modules/undici',
  'node_modules/lucide/LICENSE', 'node_modules/lucide/dist/umd/lucide.min.js',
  'node_modules/monaco-editor/LICENSE', 'node_modules/monaco-editor/ThirdPartyNotices.txt', 'node_modules/monaco-editor/min',
  'node_modules/@napi-rs/canvas/geometry.js', 'node_modules/@napi-rs/canvas/LICENSE',
  ...['LICENSE', 'build/pdf.min.mjs', 'build/pdf.worker.min.mjs', 'legacy/build/pdf.worker.min.mjs',
    'web/pdf_viewer.css', 'standard_fonts', 'cmaps', 'wasm', 'iccs']
    .map(path => `node_modules/pdfjs-dist/${path}`),
];
for (const path of paths) await cp(join(root, path), join(staging, path), {recursive: true});
await writeFile(join(staging, 'PaperStudio.cmd'), '@echo off\r\ncd /d "%~dp0"\r\nnode src\\server.mjs --desktop\r\nif errorlevel 1 pause\r\n');
const archive = join(out, 'PaperStudio-Windows-portable.zip');
const packaged = spawnSync('tar.exe', ['-a', '-cf', archive, '-C', staging, '.'], {stdio: 'inherit'});
if (packaged.status !== 0) process.exit(packaged.status || 1);
console.log(archive);

const windows = process.env.WINDIR || 'C:\\Windows';
const compiler = ['Framework64', 'Framework'].map(framework =>
  join(windows, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe')).find(existsSync);
if (!compiler) throw new Error('Windows .NET Framework C# compiler is required to build PaperStudio.exe.');
const exe = join(out, executableName);
const native = spawnSync(compiler, [
  '/nologo', '/target:winexe', '/optimize+', '/codepage:65001', `/out:${exe}`,
  `/win32icon:${join(root, 'public', 'app-ios.ico')}`,
  '/reference:System.IO.Compression.dll', '/reference:System.IO.Compression.FileSystem.dll',
  '/reference:System.Windows.Forms.dll', `/resource:${archive},PaperStudio.zip`, join(root, 'scripts', 'PaperStudioLauncher.cs'),
], {stdio: 'inherit'});
if (native.status !== 0) process.exit(native.status || 1);
console.log(exe);
