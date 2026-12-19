import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import AdmZip from 'adm-zip';
import { alignLiteral, decodeSource, hash, includedSources, indexSource, plainText, protectedChanges, validateReplacement, withoutComments } from './latex.mjs';

export { validateReplacement } from './latex.mjs';

const engines = { pdflatex: '-pdf', xelatex: '-xelatex', lualatex: '-lualatex' };
const editable = /\.(?:tex|ltx|bib|sty|cls|bst|tikz|csv|json|txt|md|bbl)$/i;
const tex = /\.(?:tex|ltx)$/i;
const generated = /\.(?:aux|blg|log|out|toc|lof|lot|fls|fdb_latexmk|synctex(?:\.gz)?|xdv|bcf|run\.xml)$/i;
const idPattern = /^[a-z0-9-]{16,40}$/;
const maxFiles = 5000;
const maxBytes = 180 * 1024 * 1024;
const maxTextLength = 4 * 1024 * 1024;
const unzip = promisify(gunzip);
const windows = process.platform === 'win32';
const caseFold = value => windows ? value.toLowerCase() : value;
const slash = value => value.replaceAll('\\', '/');
const buildOutput = id => `paperstudio-output-${id.slice(0, 8)}`;

function fail(message, status = 400, code = 'invalid_project') {
  return Object.assign(new Error(message), { status, code });
}

function relativeFile(value) {
  if (typeof value !== 'string' || value.length > 1024 || value.split('/').some(part =>
    !part || part === '.' || part === '..' || /[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw fail('文件路径不合法');
  }
  return value;
}

function inDirectory(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

async function atomicWrite(target, contents) {
  const temporary = path.join(path.dirname(target), `.paperstudio-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

const writeJson = (target, data) => atomicWrite(target, JSON.stringify(data));
async function readJson(target, fallback) {
  try { return JSON.parse(await readFile(target, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

function decode(file, data) {
  try { return decodeSource(data); }
  catch { throw fail(`${file} 不是有效的 UTF-8 文件`, 422, 'encoding'); }
}

function engineName(engine) {
  if (!Object.hasOwn(engines, engine)) throw fail('不支持的 LaTeX 引擎');
  return engine;
}

function lineFor(input, offset) {
  return input.slice(0, offset).split('\n').length;
}

function matchLineEndings(source, replacement) {
  if (/\r\n/.test(source) && !/(?<!\r)\n/.test(source)) return replacement.replace(/\r?\n/g, '\r\n');
  return replacement;
}

function safeEnv(cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|HOME|LANG|LC_ALL)$/i.test(key)));
  return { ...env, TMP: cwd, TEMP: cwd, TMPDIR: cwd, openin_any: 'p', openout_any: 'p' };
}

function run(command, args, cwd, timeoutMs = 180_000, additions = {}) {
  return new Promise(resolve => {
    const worker = spawn(command, args, { cwd, env: { ...safeEnv(cwd), ...additions }, windowsHide: true, detached: !windows });
    let log = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (!worker.pid) return;
      if (windows) {
        const terminate = spawn('taskkill.exe', ['/PID', String(worker.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        terminate.on('error', () => worker.kill());
      } else {
        try { process.kill(-worker.pid, 'SIGKILL'); } catch { worker.kill(); }
      }
    }, timeoutMs);
    const append = data => { log = (log + data.toString('utf8')).slice(-64_000); };
    worker.stdout.on('data', append);
    worker.stderr.on('data', append);
    worker.on('error', error => append(error.message));
    worker.on('close', code => {
      clearTimeout(timer);
      resolve({ code, log: timedOut ? `${log}\n${command} 超时` : log });
    });
  });
}

export class ProjectStore {
  #data;
  #writes = new Map();
  #compiles = new Map();

  constructor(dataDir) { this.#data = path.resolve(dataDir); }

  #directory(id) {
    if (!idPattern.test(id)) throw fail('项目不存在', 404, 'not_found');
    return path.join(this.#data, 'projects', id);
  }

  async #load(id) {
    const project = await readJson(path.join(this.#directory(id), 'project.json'), null);
    if (!project) throw fail('项目不存在', 404, 'not_found');
    return project;
  }

  async #loadSource(id) {
    const project = await this.#load(id);
    if (project.kind === 'pdf') throw fail('PDF 审稿项目没有可编辑的 LaTeX 源码', 409, 'PDF_REVIEW_ONLY');
    return project;
  }

  #writeLock(id, task) {
    const previous = this.#writes.get(id) ?? Promise.resolve();
    const active = previous.catch(() => {}).then(task);
    this.#writes.set(id, active);
    return active.finally(() => { if (this.#writes.get(id) === active) this.#writes.delete(id); });
  }

  async list() {
    const directory = path.join(this.#data, 'projects');
    await mkdir(directory, { recursive: true });
    const ids = (await readdir(directory, { withFileTypes: true })).filter(item => item.isDirectory() && idPattern.test(item.name));
    const projects = await Promise.all(ids.map(item => readJson(path.join(directory, item.name, 'project.json'), null)));
    return projects.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  }

  async #files(root, main = '') {
    const files = [];
    let total = 0;
    const walk = async (directory, relative = '') => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const file = relative ? `${relative}/${entry.name}` : entry.name;
        relativeFile(file);
        const full = path.join(directory, entry.name);
        if ((inDirectory(root, this.#data) && inDirectory(this.#data, full)) || entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (inDirectory(root, await realpath(full))) await walk(full, file);
        } else if (entry.isFile() && !generated.test(file) && file !== main.replace(tex, '.pdf')) {
          if (!inDirectory(root, await realpath(full))) continue;
          const info = await stat(full);
          total += info.size;
          if (total > maxBytes || files.length >= maxFiles) throw fail('项目超过文件大小或数量限制', 413);
          const data = await readFile(full);
          files.push({ path: file, size: data.length, hash: hash(data), data, editable: editable.test(file) });
        }
      }
    };
    // Imported ZIP projects live underneath the managed data directory.
    await walk(root);
    return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }

  async importFolder(folder, { main, engine, name, prebuiltPdf, live } = {}) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw fail('请选择本地项目目录');
    if (prebuiltPdf !== undefined && (!Buffer.isBuffer(prebuiltPdf) || prebuiltPdf.subarray(0, 5).toString('ascii') !== '%PDF-')) {
      throw fail('示例 PDF 无效', 422, 'invalid_pdf');
    }
    const root = await realpath(folder).catch(() => { throw fail('项目目录不存在', 404); });
    if (!(await stat(root)).isDirectory()) throw fail('项目路径不是目录');
    const id = hash(caseFold(root)).slice(0, 24);
    return this.#writeLock(id, async () => {
      const directory = this.#directory(id);
      const existing = await readJson(path.join(directory, 'project.json'), null);
      const files = await this.#files(root);
      const roots = files.filter(file => tex.test(file.path) && /\\documentclass\b/.test(withoutComments(file.data.toString('utf8'))))
        .sort((a, b) => (a.path.includes('/') ? 1 : 0) - (b.path.includes('/') ? 1 : 0) ||
          Number(!/^main\./i.test(path.basename(a.path))) - Number(!/^main\./i.test(path.basename(b.path))) ||
          a.path.localeCompare(b.path));
      const selected = main ?? existing?.main ?? roots[0]?.path;
      if (!selected || !files.some(file => file.path === relativeFile(selected) && tex.test(file.path))) {
        throw fail('找不到主 LaTeX 文件，请选择包含 \\documentclass 的项目');
      }
      if (selected.startsWith('-') || /[$`%!]/.test(selected)) throw fail('主文件名包含不支持的命令字符');
      const project = { id, root, main: selected, name: String(name ?? existing?.name ?? path.basename(root)).slice(0, 200),
        engine: engineName(engine ?? existing?.engine ?? 'pdflatex'), createdAt: existing?.createdAt ?? Date.now() };
      if ((live ?? existing?.live) === true) project.live = true;
      await mkdir(path.join(directory, 'history'), { recursive: true });
      await writeJson(path.join(directory, 'project.json'), project);
      if (!existing) {
        const state = await this.#state(project);
        await this.#record(id, this.#entry(state, state, '导入项目', 'import'), this.#sourceSet(state));
        if (prebuiltPdf) {
          const buildId = randomUUID();
          const buildRoot = path.join(directory, 'builds', buildId);
          const output = path.join(buildRoot, 'source', buildOutput(buildId));
          const build = { id: buildId, revision: state.revision, main: state.main, prebuilt: true };
          await mkdir(output, { recursive: true });
          await atomicWrite(path.join(output, path.basename(state.main).replace(tex, '.pdf')), prebuiltPdf);
          await writeJson(path.join(buildRoot, 'manifest.json'), build);
          await writeJson(path.join(directory, 'build.json'), build);
        }
      }
      return this.#inspect(project);
    });
  }

  async importReviewPdf(bytes, filename) {
    if (!Buffer.isBuffer(bytes) || bytes.subarray(0, 5).toString('ascii') !== '%PDF-' ||
        !bytes.subarray(-2048).includes('%%EOF')) throw fail('请选择有效的 PDF 文件', 422, 'INVALID_PDF');
    filename = path.basename(String(filename || 'paper.pdf').replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '');
    if (!/\.pdf$/i.test(filename) || filename.length > 255) throw fail('请选择有效的 PDF 文件名');
    const revision = hash(bytes);
    const id = hash('pdf-review:' + revision).slice(0, 24);
    const directory = this.#directory(id);
    return this.#writeLock(id, async () => {
      const existing = await readJson(path.join(directory, 'project.json'), null);
      if (existing) return this.#inspect(existing);
      const project = {id, kind: 'pdf', name: filename.slice(0, -4) || 'PDF 审稿', filename, main: 'paper.pdf', revision, createdAt: Date.now()};
      const buildId = randomUUID();
      const buildRoot = path.join(directory, 'builds', buildId);
      const output = path.join(buildRoot, 'source', buildOutput(buildId));
      const build = {id: buildId, revision, main: project.main, prebuilt: true};
      try {
        await mkdir(output, {recursive: true});
        await atomicWrite(path.join(output, project.main), bytes);
        await writeJson(path.join(buildRoot, 'manifest.json'), build);
        await writeJson(path.join(directory, 'build.json'), build);
        await writeJson(path.join(directory, 'project.json'), project);
      } catch (error) {
        await rm(buildRoot, {recursive: true, force: true});
        throw error;
      }
      return this.#inspect(project);
    });
  }

  async importZip(input, options = {}) {
    const source = Buffer.isBuffer(input) ? input : await readFile(input);
    if (source.length > maxBytes) throw fail('ZIP 超过大小限制', 413);
    const destination = path.join(this.#data, 'imports', randomUUID());
    let zip;
    try { zip = new AdmZip(source).getEntries(); } catch { throw fail('ZIP 格式错误'); }
    if (zip.length > maxFiles) throw fail('ZIP 包含过多文件', 413);
    let total = 0;
    const names = new Set();
    const extraction = [];
    for (const entry of zip) {
      const name = relativeFile(entry.entryName.replace(/\/$/, ''));
      const key = caseFold(name);
      const kind = (entry.attr >>> 16) & 0xf000;
      if (names.has(key) || (kind && kind !== 0x8000 && kind !== 0x4000)) throw fail('ZIP 存在重复路径或特殊文件');
      names.add(key);
      total += entry.header.size;
      if (total > maxBytes || (entry.header.size === 0 && entry.header.compressedSize > 2 && !entry.isDirectory)) {
        throw fail('ZIP 超过解压大小限制', 413);
      }
      if (!entry.isDirectory) extraction.push({ name, entry });
    }
    await mkdir(destination, { recursive: true });
    try {
      for (const { name, entry } of extraction) {
        const target = path.join(destination, name);
        await mkdir(path.dirname(target), { recursive: true });
        const data = entry.getData();
        if (data.length !== entry.header.size) throw fail('ZIP 文件大小不一致');
        await writeFile(target, data, { flag: 'wx' });
      }
      const top = await readdir(destination, { withFileTypes: true });
      const root = top.length === 1 && top[0].isDirectory() && !options.main ? path.join(destination, top[0].name) : destination;
      const name = options.name ?? (typeof input === 'string' ? path.basename(input, '.zip') : path.basename(root));
      return await this.importFolder(root, { ...options, name });
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw error.status ? error : fail('无法解压 ZIP');
    }
  }

  async create(folder, { title = 'New Paper', engine } = {}) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw fail('请指定绝对项目路径');
    const safeTitle = String(title).replace(/[\\{}%$#&_~^\r\n]/g, ' ').trim().slice(0, 200) || 'New Paper';
    await mkdir(folder, { recursive: true });
    try {
      await writeFile(path.join(folder, 'main.tex'), `\\documentclass[twocolumn]{article}\n\\title{${safeTitle}}\n\\begin{document}\n\\maketitle\n\n\\section{Introduction}\n\n\\end{document}\n`, { flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') throw fail('该目录已经包含 main.tex', 409);
      throw error;
    }
    return this.importFolder(folder, { main: 'main.tex', engine });
  }

  async #state(project) {
    if (project.kind === 'pdf') return {...project, files: [], blocks: [], ambiguousFiles: []};
    const files = await this.#files(project.root, project.main);
    const revision = hash(JSON.stringify([project.main, project.engine, files.map(file => [file.path, file.hash])]));
    const blocks = [];
    const byFile = new Map(files.map(file => [file.path, file]));
    const indexed = new Set();
    const ambiguousFiles = [];
    const index = (name, context = {}, active = false) => {
      const file = byFile.get(name);
      if (!file || !tex.test(name) || file.size > maxTextLength) return;
      if (indexed.has(name)) {
        if (active && !ambiguousFiles.includes(name)) ambiguousFiles.push(name);
        return;
      }
      indexed.add(name);
      let source;
      try { source = decodeSource(file.data); } catch { return; }
      const local = indexSource(name, source, context);
      const includes = includedSources(source);
      let next = 0;
      let section = context;
      const push = block => {
        blocks.push(block);
        if (block.type === 'section') section = block;
      };
      for (const include of includes) {
        while (next < local.length && local[next].start < include.start) push(local[next++]);
        const target = tex.test(include.path) ? include.path : `${include.path}.tex`;
        index(byFile.has(target) ? target : path.posix.normalize(path.posix.join(path.posix.dirname(name), target)), section, active);
      }
      while (next < local.length) push(local[next++]);
    };
    index(project.main, {}, true);
    for (const file of files) index(file.path);
    return { ...project, revision, files, blocks, ambiguousFiles };
  }

  async #inspect(project) {
    const state = await this.#state(project);
    const directory = this.#directory(project.id);
    const [build, lastCompile] = await Promise.all([
      readJson(path.join(directory, 'build.json'), null), readJson(path.join(directory, 'compile.json'), null),
    ]);
    return { ...state, files: state.files.map(({ data, ...file }) => file), build, lastCompile };
  }

  async inspect(id) {
    return this.#writeLock(id, async () => {
      const project = await this.#load(id);
      await this.#recover(project);
      return this.#inspect(project);
    });
  }

  async setLive(id, enabled) {
    return this.#writeLock(id, async () => {
      const project = await this.#loadSource(id);
      if (enabled) project.live = true;
      else delete project.live;
      await writeJson(path.join(this.#directory(id), 'project.json'), project);
      return project;
    });
  }

  async #filePath(project, file) {
    const expected = path.join(project.root, relativeFile(file));
    const actual = await realpath(expected).catch(() => { throw fail('文件不存在', 404, 'not_found'); });
    if (caseFold(actual) !== caseFold(expected) || !inDirectory(project.root, actual) || !(await stat(actual)).isFile()) {
      throw fail('拒绝访问项目外的文件或链接');
    }
    return actual;
  }

  async readFile(id, file) {
    if (!editable.test(file)) throw fail('该文件不支持源码编辑');
    const location = await this.#filePath(await this.#loadSource(id), file);
    if ((await stat(location)).size > maxTextLength) throw fail('源码文件过大', 413);
    const data = await readFile(location);
    return { path: file, text: decode(file, data), hash: hash(data) };
  }

  #sourceSet(state) {
    return Object.fromEntries(state.files.filter(file => file.editable && file.size <= maxTextLength).flatMap(file => {
      try { return [[file.path, decodeSource(file.data)]]; } catch { return []; }
    }));
  }

  #entry(before, after, summary, kind, extra = {}) {
    return { id: randomUUID(), time: Date.now(), summary, kind, baseRevision: before.revision,
      revision: after.revision, ...extra };
  }

  async #record(id, entry, files) {
    await writeJson(path.join(this.#directory(id), 'history', `${entry.id}.json`), { ...entry, files });
    return entry;
  }

  async #historyItem(id, version) {
    await this.#load(id);
    if (!idPattern.test(version)) throw fail('历史版本不存在', 404);
    const entry = await readJson(path.join(this.#directory(id), 'history', `${version}.json`), null);
    if (!entry) throw fail('历史版本不存在', 404);
    return entry;
  }

  async history(id) {
    if ((await this.#load(id)).kind === 'pdf') return [];
    const directory = path.join(this.#directory(id), 'history');
    const entries = await Promise.all((await readdir(directory)).filter(name => name.endsWith('.json')).map(async name => {
      const { files, ...entry } = await readJson(path.join(directory, name));
      return entry;
    }));
    return entries.sort((a, b) => b.time - a.time);
  }

  async snapshot(id, summary = '命名快照') {
    return this.#writeLock(id, async () => {
      const project = await this.#loadSource(id);
      await this.#recover(project);
      const state = await this.#state(project);
      return this.#record(id, this.#entry(state, state, String(summary).slice(0, 200), 'snapshot'), this.#sourceSet(state));
    });
  }

  async historyDiff(id, version, against) {
    const { files, ...history } = await this.#historyItem(id, version);
    const target = against ? (await this.#historyItem(id, against)).files : this.#sourceSet(await this.#state(await this.#load(id)));
    const paths = [...new Set([...Object.keys(files), ...Object.keys(target)])];
    return { history, changes: paths.filter(file => files[file] !== target[file]).map(file =>
      ({ file, before: files[file] ?? null, after: target[file] ?? null })) };
  }

  async #recover(project) {
    const journal = path.join(this.#directory(project.id), 'pending.json');
    const pending = await readJson(journal, null);
    if (!pending) return;
    const complete = await readJson(path.join(this.#directory(project.id), 'history', `${pending.id}.json`), null);
    if (!complete) {
      const restore = [];
      for (const change of pending.changes) {
        const location = await this.#filePath(project, change.file);
        const actual = await readFile(location);
        if (hash(actual) === hash(change.before)) continue;
        if (hash(actual) !== hash(change.after)) throw fail('中断事务遇到外部修改，需要检查源文件', 409, 'conflict');
        restore.push({ location, change });
      }
      for (const { location, change } of restore) {
        if (hash(await readFile(location)) !== hash(change.after)) throw fail('恢复期间源码已改变', 409, 'conflict');
        await atomicWrite(location, change.before);
      }
    }
    await rm(journal, { force: true });
  }

  async #commit(project, state, changes, summary, kind, extra = {}) {
    const journal = path.join(this.#directory(project.id), 'pending.json');
    const id = randomUUID();
    await writeJson(journal, { id, changes });
    try {
      for (const change of changes) {
        const file = await this.#filePath(project, change.file);
        if (hash(await readFile(file)) !== hash(change.before)) throw fail('写入前源码发生变化', 409, 'conflict');
        await atomicWrite(file, change.after);
      }
      const after = await this.#state(project);
      const entry = this.#entry(state, after, summary, kind, { ...extra, id });
      const history = await this.#record(project.id, entry, this.#sourceSet(after));
      await rm(journal, { force: true });
      return history;
    } catch (error) {
      await this.#recover(project);
      throw error;
    }
  }

  async saveFile(id, { file, text, hash: expectedHash }) {
    if (typeof text !== 'string' || Buffer.byteLength(text) > maxTextLength || text.includes('\0')) throw fail('源码文本不合法');
    return this.#writeLock(id, async () => {
      const project = await this.#loadSource(id);
      await this.#recover(project);
      const current = await this.readFile(id, file);
      if (current.hash !== expectedHash) throw fail('文件已在外部修改，请重新加载', 409, 'conflict');
      text = matchLineEndings(current.text, text);
      if (current.text === text) return { history: null, file: current };
      const state = await this.#state(project);
      const history = await this.#commit(project, state, [{ file, before: current.text, after: text }],
        `保存 ${file}`, 'edit', { file });
      return { history, file: { path: file, text, hash: hash(text) } };
    });
  }

  async restore(id, version, expectedRevision) {
    const history = await this.#writeLock(id, async () => {
      const project = await this.#loadSource(id);
      await this.#recover(project);
      const state = await this.#state(project);
      if (expectedRevision && state.revision !== expectedRevision) throw fail('项目已修改，请重新确认历史版本', 409, 'conflict');
      const item = await this.#historyItem(id, version);
      const current = this.#sourceSet(state);
      const changes = Object.entries(item.files).filter(([file, after]) => current[file] !== after).map(([file, after]) => {
        if (!Object.hasOwn(current, file)) throw fail(`无法恢复缺失的文件 ${file}`, 409, 'conflict');
        return { file, before: current[file], after };
      });
      if (!changes.length) {
        const { files, ...entry } = item;
        return entry;
      }
      return this.#commit(project, state, changes, `恢复版本 · ${item.summary}`, 'restore', { restoredVersion: version });
    });
    return { history, compile: await this.compile(id) };
  }

  #makeTarget(state, { blockId, scope = 'paragraph', range, baseRevision }) {
    if (baseRevision && baseRevision !== state.revision) throw fail('源码版本已改变，请重新选择', 409, 'conflict');
    const block = state.blocks.find(item => item.id === blockId);
    if (!block) throw fail('内容块不存在，请重新选择', 404, 'not_found');
    let { file, start, end } = block;
    // The index already limits an abstract block to its environment body.
    if (scope === 'section' && block.type !== 'abstract') {
      const section = state.blocks.find(item => item.id === block.sectionId);
      if (!section) throw fail('当前选区不属于可定位的章节');
      const contents = state.blocks.filter(item => item.id !== section.id && (item.sectionId === section.id ||
        (item.file === section.file && section.sectionStart <= item.start && item.end <= section.sectionEnd)));
      const files = [...new Set(contents.map(item => item.file))];
      if (files.length > 1) throw fail('此章节横跨多个源码文件，请选择段落重写');
      file = files[0] ?? section.file;
      if (file === section.file) {
        start = section.sectionStart;
        end = section.sectionEnd;
      } else {
        start = Math.min(...contents.map(item => item.start));
        end = Math.max(...contents.map(item => item.end));
      }
    } else if (scope === 'sentence' && range) {
      if (!Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < start || range.end > end || range.start >= range.end) {
        throw fail('精准选区超出内容块范围');
      }
      ({ start, end } = range);
    } else if (['table', 'figure', 'equation', 'abstract', 'caption'].includes(scope)) {
      if (block.type !== scope) throw fail(`请选择对应的 ${scope} 块`);
    } else if (!['paragraph', 'sentence', 'section'].includes(scope)) {
      throw fail('不支持该重写范围');
    }
    const source = decode(file, state.files.find(item => item.path === file).data);
    if (scope === 'sentence' && (/[\uDC00-\uDFFF]/.test(source[start] ?? '') || /[\uDC00-\uDFFF]/.test(source[end] ?? ''))) {
      throw fail('精准选区跨越了一个 Unicode 字符边界');
    }
    if (scope === 'section') {
      const sectionText = source.slice(start, end);
      start += sectionText.length - sectionText.trimStart().length;
      end -= sectionText.length - sectionText.trimEnd().length;
    }
    const latex = source.slice(start, end);
    if (!latex.trim() || latex.length > 200_000) throw fail('选区过大或没有可改写内容');
    const blockIds = state.blocks.filter(item => item.file === file && item.start >= start && item.end <= end).map(item => item.id);
    return { projectId: state.id, baseRevision: state.revision, blockId, blockIds: blockIds.length ? blockIds : [blockId],
      file, start, end, hash: hash(latex), latex, text: plainText(latex), scope };
  }

  async target(id, selection) {
    return this.#makeTarget(await this.#state(await this.#loadSource(id)), selection);
  }

  async sectionTargets(id, blockIds, baseRevision) {
    if (!baseRevision) throw fail('缺少基线 revision');
    if (!Array.isArray(blockIds) || !blockIds.length || blockIds.length > 32 ||
        blockIds.some(blockId => typeof blockId !== 'string') || new Set(blockIds).size !== blockIds.length) {
      throw fail('请选择 1 至 32 个不同的章节');
    }
    const state = await this.#state(await this.#loadSource(id));
    if (state.revision !== baseRevision) throw fail('源码版本已改变，请重新选择', 409, 'conflict');
    const targets = blockIds.map(blockId => {
      const block = state.blocks.find(item => item.id === blockId);
      if (!block || !['section', 'abstract'].includes(block.type)) throw fail('请选择可定位的章节');
      const sectionTitle = block.type === 'abstract' ? 'Abstract' : block.title;
      try {
        return {...this.#makeTarget(state, {blockId, scope: 'section', baseRevision}), sectionTitle};
      } catch (error) {
        if (error.status) error.message = `${sectionTitle}：${error.message}`;
        throw error;
      }
    });
    const sorted = [...targets].sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      const before = sorted[i - 1];
      const after = sorted[i];
      if (before.file === after.file && after.start < before.end) {
        throw fail(`「${before.sectionTitle}」与「${after.sectionTitle}」的源码范围重叠，请只勾选其中一项`, 409, 'OVERLAPPING_SECTIONS');
      }
    }
    return targets;
  }

  #checkTarget(state, target, replacement, allowProtectedRemovals) {
    if (!target || target.projectId !== state.id || state.revision !== target.baseRevision) {
      throw fail('候选基于旧版本，请重新生成', 409, 'conflict');
    }
    const checked = this.#makeTarget(state, { ...target, range: { start: target.start, end: target.end } });
    for (const field of ['file', 'start', 'end', 'hash', 'latex']) {
      if (checked[field] !== target[field]) throw fail('候选的源文件、范围或哈希不匹配', 409, 'conflict');
    }
    const validation = validateReplacement(checked.latex, replacement, checked.scope);
    if (!validation.valid && !(allowProtectedRemovals === true && validation.removals)) {
      throw Object.assign(fail(validation.warnings.join('；'), 422, 'protected_content'), validation);
    }
    const before = decode(checked.file, state.files.find(file => file.path === checked.file).data);
    const normalized = matchLineEndings(before, replacement);
    const after = before.slice(0, checked.start) + normalized + before.slice(checked.end);
    if (checked.scope === 'sentence') {
      const warnings = protectedChanges(before, after);
      if (warnings.length) throw Object.assign(fail(warnings.join('；'), 422, 'protected_content'), { valid: false, warnings });
    }
    return { file: checked.file, before, after };
  }

  async apply(id, { target, replacement, metadata, allowProtectedRemovals }) {
    const history = await this.#writeLock(id, async () => {
      const project = await this.#load(id);
      await this.#recover(project);
      const state = await this.#state(project);
      const change = this.#checkTarget(state, target, replacement, allowProtectedRemovals);
      return this.#commit(project, state, [change], `${metadata?.provider ?? 'Agent'} 修改 ${target.file}:${lineFor(change.before, target.start)}`,
        'apply', { file: target.file, before: target.latex, after: replacement, metadata });
    });
    const compile = await this.compile(id);
    const entry = await this.#historyItem(id, history.id);
    entry.compileStatus = compile.revision === history.revision ? compile.status : 'superseded';
    const { files, ...result } = entry;
    return { history: await this.#record(id, result, files), compile };
  }

  async #compileState(state, { change, preview = false } = {}) {
    const started = Date.now();
    const directory = this.#directory(state.id);
    const buildId = randomUUID();
    const buildRoot = path.join(directory, preview ? 'previews' : 'builds', buildId);
    const cwd = path.join(buildRoot, 'source');
    const output = path.join(cwd, buildOutput(buildId));
    await mkdir(output, { recursive: true });
    for (const file of state.files) {
      const destination = path.join(cwd, file.path);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, file.path === change?.file ? change.after : file.data);
    }
    const args = ['-norc', engines[state.engine], '-synctex=1', '-file-line-error', '-interaction=nonstopmode',
      '-halt-on-error', '-latexoption=-no-shell-escape', `-outdir=${buildOutput(buildId)}`];
    const environment = { TEXMFOUTPUT: output };
    if (state.engine === 'lualatex') {
      args.push('-latexoption=--nosocket');
      // Luaotfload reads its system font data by absolute path. LuaLaTeX is available for trusted projects.
      environment.openin_any = 'a';
      environment.TEXMFCACHE = buildOutput(buildId);
    }
    const version = await run(state.engine, ['--version'], cwd, 5000);
    if (/MiKTeX/i.test(version.log)) args.push('-latexoption=--disable-installer');
    const result = await run('latexmk', [...args, state.main], cwd, 180_000, environment);
    const pdf = path.join(output, path.basename(state.main).replace(tex, '.pdf'));
    const artifact = await stat(pdf).catch(() => null);
    const status = result.code === 0 && artifact?.size > 0 ? 'ok' : 'failed';
    const diagnostic = /^(.*?\.(?:tex|sty|cls)):(\d+):\s*(.+)$/igm;
    const diagnostics = [...result.log.matchAll(diagnostic)].map(match => ({ file: slash(match[1]).replace(/^\.\//, ''),
      line: Number(match[2]), message: match[3].trim() })).slice(0, 40);
    const durationMs = Date.now() - started;
    return { status, revision: state.revision, durationMs, log: result.log, diagnostics, buildId, buildRoot };
  }

  async compile(id) {
    const state = await this.#writeLock(id, async () => {
      const project = await this.#loadSource(id);
      await this.#recover(project);
      return this.#state(project);
    });
    const running = this.#compiles.get(id);
    if (running) {
      if (running.revision === state.revision) return running.promise;
      await running.promise;
      return this.compile(id);
    }
    const promise = (async () => {
      const { buildId, buildRoot, ...result } = await this.#compileState(state);
      const directory = this.#directory(id);
      let build = await readJson(path.join(directory, 'build.json'), null);
      if (result.status === 'ok') {
        const latest = await this.#state(await this.#load(id));
        if (latest.revision !== state.revision) result.status = 'stale';
      }
      if (result.status === 'ok') {
        build = { id: buildId, revision: state.revision, durationMs: result.durationMs, main: state.main };
        await writeJson(path.join(buildRoot, 'manifest.json'), build);
        await writeJson(path.join(directory, 'build.json'), build);
      } else {
        await rm(buildRoot, { recursive: true, force: true });
      }
      await writeJson(path.join(directory, 'compile.json'), result);
      return { ...result, build };
    })();
    this.#compiles.set(id, { revision: state.revision, promise });
    try { return await promise; }
    finally { if (this.#compiles.get(id)?.promise === promise) this.#compiles.delete(id); }
  }

  async preview(id, { target, replacement, allowProtectedRemovals, keepPreview = true }) {
    const state = await this.#state(await this.#load(id));
    const change = this.#checkTarget(state, target, replacement, allowProtectedRemovals);
    const { buildId, buildRoot, ...result } = await this.#compileState(state, { change, preview: true });
    if (result.status !== 'ok' || !keepPreview) {
      await rm(buildRoot, { recursive: true, force: true });
      return { ...result, build: null };
    }
    await writeJson(path.join(buildRoot, 'manifest.json'), { id: buildId, main: state.main });
    return { ...result, build: null, previewId: buildId };
  }

  async #artifact(id, kind, specificId) {
    await this.#load(id);
    const directory = this.#directory(id);
    const artifactId = specificId ?? (await readJson(path.join(directory, 'build.json'), null))?.id;
    if (!artifactId || !idPattern.test(artifactId)) throw fail('没有可用的编译 PDF', 404, 'not_found');
    const root = path.join(directory, kind, artifactId);
    const build = await readJson(path.join(root, 'manifest.json'), null);
    if (!build) throw fail('没有可用的编译 PDF', 404, 'not_found');
    const cwd = path.join(root, 'source');
    const name = path.basename(build.main).replace(tex, '.pdf');
    const current = path.join(cwd, buildOutput(artifactId), name);
    const legacy = path.join(root, 'output', name);
    const pdf = (await stat(current).catch(() => null))?.isFile() ? current : legacy;
    if (!(await stat(pdf).catch(() => null))?.isFile()) throw fail('没有可用的编译 PDF', 404, 'not_found');
    return { ...build, cwd, pdf };
  }

  async pdf(id, buildId) { return (await this.#artifact(id, 'builds', buildId)).pdf; }
  async pdfArtifact(id, buildId) {
    const build = await this.#artifact(id, 'builds', buildId);
    const pdf = await realpath(build.pdf);
    const directory = path.join(await realpath(this.#data), 'projects', id, 'builds', build.id);
    if (build.id !== buildId || !inDirectory(directory, pdf)) {
      throw fail('编译 PDF 与指定构建不匹配，请重新编译', 409, 'PDF_CONTEXT_CHANGED');
    }
    return { id: build.id, revision: build.revision, pdf };
  }
  async previewPdf(id, previewId) { return (await this.#artifact(id, 'previews', previewId)).pdf; }

  async syncForward(id, { file, line, column = 0, buildId }) {
    const build = await this.#artifact(id, 'builds', buildId);
    relativeFile(file);
    if (!Number.isInteger(line) || line < 1 || !Number.isInteger(column) || column < 0) throw fail('源码位置不合法');
    if (build.prebuilt) return [];
    // Synctex lists the filenames as TeX saw them, which may be quoted or relative to the staged project.
    const syncFile = build.pdf.replace(/\.pdf$/i, '.synctex.gz');
    let sourcePaths = [];
    try {
      const input = await unzip(await readFile(syncFile));
      sourcePaths = [...input.toString('utf8').matchAll(/^Input:\d+:(.+)\r?$/gm)].map(match => match[1].trim());
    } catch { /* fallback to the usual relative input names */ }
    const stagedPath = path.join(build.cwd, file);
    const candidates = [...new Set([...sourcePaths.filter(name => caseFold(path.resolve(build.cwd, name)) === caseFold(stagedPath)), file, `./${file}`])];
    for (const name of candidates) {
      const { log } = await run('synctex', ['view', '-i', `${line}:${column}:${name}`, '-o', build.pdf], build.cwd, 10_000);
      const matches = [...log.matchAll(/^Page:(\d+)\r?\nx:([\d.-]+)\r?\ny:([\d.-]+)\r?\nh:([\d.-]+)\r?\nv:([\d.-]+)\r?\nW:([\d.-]+)\r?\nH:([\d.-]+)/gm)];
      if (matches.length) return matches.map(([, page, x, y, boxX, boxY, width, height]) =>
        ({ page: Number(page), x: Number(x), y: Number(y), boxX: Number(boxX), boxY: Number(boxY) - Number(height),
          width: Number(width), height: Number(height) }));
    }
    return [];
  }

  async syncReverse(id, { page, x, y, text = '', buildId }) {
    if (!Number.isInteger(page) || page < 1 || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) throw fail('PDF 坐标不合法');
    if (typeof text !== 'string' || text.length > 20_000) throw fail('PDF 选区不合法');
    const state = await this.#state(await this.#load(id));
    const build = await this.#artifact(id, 'builds', buildId);
    const current = build.revision === state.revision;
    if (build.prebuilt) {
      if (current && text.trim()) {
        const needle = text.replace(/\s+/g, ' ').trim();
        const matching = state.blocks.filter(block => block.latex.replace(/\s+/g, ' ').includes(needle));
        const [block] = matching;
        const range = matching.length === 1 && !state.ambiguousFiles.includes(block.file) && alignLiteral(block.latex, text);
        if (range) return { file: block.file, line: block.line - 1 + lineFor(block.latex, range.start), column: 0, block,
          confidence: 'medium', revision: build.revision, current };
      }
      return { file: null, line: null, column: null, block: null, confidence: 'low', revision: build.revision, current };
    }
    const { log } = await run('synctex', ['edit', '-o', `${page}:${x}:${y}:${build.pdf}`], build.cwd, 10_000);
    const matches = [...log.matchAll(/^Input:(.+)\r?\nLine:(-?\d+)\r?\nColumn:(-?\d+)/gm)];
    for (const [, input, sourceLine, sourceColumn] of matches) {
      const source = path.resolve(build.cwd, input.trim());
      if (!inDirectory(build.cwd, source)) continue;
      const file = slash(path.relative(build.cwd, source));
      const line = Number(sourceLine);
      const column = Number(sourceColumn);
      const nearby = state.blocks.filter(block => block.file === file && block.line <= line && line <= block.endLine);
      const block = nearby.find(item => item.type === 'paragraph') ?? nearby[0] ?? null;
      const reliable = current && !state.ambiguousFiles.includes(file);
      if (text && reliable) {
        const aligned = state.blocks.flatMap(item => {
          const range = alignLiteral(item.latex, text);
          return range ? [{ block: item, range }] : [];
        }).sort((a, b) => (a.block.end - a.block.start) - (b.block.end - b.block.start));
        const first = aligned[0];
        if (first && first.block.file === file && line >= first.block.line && line <= first.block.endLine &&
          aligned.every(item => item.block.file === file &&
          item.block.start + item.range.start === first.block.start + first.range.start)) {
          return { file, line, column, block: first.block, confidence: 'high', revision: build.revision, current,
            range: { start: first.block.start + first.range.start, end: first.block.start + first.range.end } };
        }
      }
      return { file, line, column, block, confidence: reliable && nearby.length === 1 && !text ? 'medium' : 'low', revision: build.revision, current };
    }
    return { file: null, line: null, column: null, block: null, confidence: 'low', revision: build.revision, current };
  }
}
