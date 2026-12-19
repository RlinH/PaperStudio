import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const taskLimit = 1024 * 1024;
const candidateLimit = 256 * 1024;
const optionalFields = new Set(['replacementPlainText', 'chineseTranslation', 'changeSummary', 'provider', 'model']);
const inboxFiles = ['tasks', 'candidates', 'reports', 'artifacts'];
const decoder = new TextDecoder('utf-8', { fatal: true });
const writes = new Map();

class Rejected extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

function samePath(first, second) {
  return process.platform === 'win32' ? first.toLowerCase() === second.toLowerCase() : first === second;
}

async function checkDir(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(directory), directory)) {
    throw new Error('文件收件箱路径必须是其数据目录下的实际目录');
  }
}

async function readJson(filename, maxBytes, { incoming = false } = {}) {
  const before = await lstat(filename);
  if (!before.isFile() || before.isSymbolicLink() || (incoming && before.nlink !== 1) || !samePath(await realpath(filename), filename)) {
    throw new Rejected('记录必须是单独保存的普通文件', 'invalid_file');
  }
  if (!before.size || before.size > maxBytes) throw new Rejected('JSON 文件为空或超出大小限制', 'invalid_size');
  const document = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await document.stat();
    if (before.dev !== info.dev || before.ino !== info.ino || before.size !== info.size || before.mtimeMs !== info.mtimeMs) {
      throw new Rejected('文件在读取时被改动', 'changed_file');
    }
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await document.read(bytes);
    const after = await document.stat();
    if (bytesRead !== info.size || info.size !== after.size || info.mtimeMs !== after.mtimeMs) {
      throw new Rejected('文件在读取时被改动', 'changed_file');
    }
    try {
      return JSON.parse(decoder.decode(bytes.subarray(0, bytesRead)));
    } catch {
      throw new Rejected('无法读取 UTF-8 JSON', 'invalid_json');
    }
  } finally {
    await document.close();
  }
}

async function writeAtomic(directory, file, value, maxBytes) {
  await checkDir(directory);
  try {
    await lstat(file);
    return false;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const data = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(data) > maxBytes) throw new Error('文件收件箱记录超出大小限制');
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    return true;
  } finally {
    await unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function writeOnce(directory, id, value, maxBytes) {
  const file = join(directory, `${id}.json`);
  const write = (writes.get(file) ?? Promise.resolve()).catch(() => {}).then(() => writeAtomic(directory, file, value, maxBytes));
  writes.set(file, write);
  try {
    return await write;
  } finally {
    if (writes.get(file) === write) writes.delete(file);
  }
}

function relativeFile(value) {
  return typeof value === 'string' && value.length <= 1000 && value.length > 0 &&
    !/[\\:\u0000-\u001f]/u.test(value) && !posix.isAbsolute(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..');
}

function immutableTask(input) {
  const { id, projectId, baseRevision, blockIds, scope, target, prompt, context, protectedContent, references } = input;
  const { file, start, end, hash, latex, text } = target ?? {};
  if (!uuid.test(id) || typeof projectId !== 'string' || !projectId || typeof baseRevision !== 'string' || !baseRevision ||
      !Array.isArray(blockIds) || !blockIds.length || !blockIds.every(value => typeof value === 'string' && value) ||
      !relativeFile(file) || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end <= start ||
      typeof latex !== 'string' || latex.length !== end - start || !/^[a-f0-9]{64}$/iu.test(hash)) {
    throw new Error('文件收件箱的任务或目标范围无效');
  }
  const safeRefs = Array.isArray(references) ? references.map(ref => ({
    id: ref.id, title: ref.title, file: typeof ref.file === 'string' ? posix.basename(ref.file.replace(/\\/g, '/')) : undefined,
    page: ref.page, chunkId: ref.chunkId, excerpt: ref.excerptEn ?? ref.excerpt ?? ref.text,
  })) : [];
  return {
    schemaVersion: 1, id, projectId, baseRevision, blockIds, scope,
    target: { file, start, end, hash, latex, text: typeof text === 'string' ? text : '' },
    prompt: typeof prompt === 'string' ? prompt : '',
    context: typeof context === 'string' ? context : '',
    protectedContent: Array.isArray(protectedContent) ? protectedContent.filter(value => typeof value === 'string') : [],
    references: safeRefs,
    outputSchema: {
      type: 'object', required: ['taskId', 'replacementLatex'], additionalProperties: false,
      properties: Object.fromEntries(['taskId', 'replacementLatex', ...optionalFields].map(field => [field, { type: 'string' }])),
    },
  };
}

function candidateFrom(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.taskId !== 'string' || !uuid.test(input.taskId) ||
      typeof input.replacementLatex !== 'string' || !input.replacementLatex.trim() || input.replacementLatex.length > 120000) {
    throw new Rejected('候选须包含有效的 taskId 与 replacementLatex', 'invalid_candidate');
  }
  const candidate = { taskId: input.taskId, replacementLatex: input.replacementLatex };
  for (const [field, value] of Object.entries(input)) {
    if (field === 'taskId' || field === 'replacementLatex') continue;
    if (!optionalFields.has(field) || typeof value !== 'string') throw new Rejected('包含未支持的候选字段', 'invalid_candidate');
    candidate[field] = value;
  }
  return candidate;
}

export async function createInbox(dataDir, { accept }) {
  await mkdir(resolve(dataDir), { recursive: true });
  const directory = await realpath(dataDir);
  const paths = Object.fromEntries(inboxFiles.map(name => [name, join(directory, name)]));
  for (const child of Object.values(paths)) {
    await mkdir(child, { recursive: true });
    await checkDir(child);
  }

  async function publish(input) {
    const task = immutableTask(input);
    if (!await writeOnce(paths.tasks, task.id, task, taskLimit)) {
      const existing = await readJson(join(paths.tasks, `${task.id}.json`), taskLimit);
      if (JSON.stringify(existing) !== JSON.stringify(task)) throw new Error('该任务已发布且内容不同');
    }
    return task;
  }

  async function acceptFile(filename, submissionId) {
    let status = 'accepted';
    let candidateId;
    let reason;
    let message;
    try {
      const candidate = candidateFrom(await readJson(join(paths.candidates, filename), candidateLimit, { incoming: true }));
      let task;
      try {
        task = await readJson(join(paths.tasks, `${candidate.taskId}.json`), taskLimit);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw new Rejected('任务不存在', 'task_missing');
      }
      if (task.id !== candidate.taskId || task.schemaVersion !== 1) throw new Rejected('任务记录不匹配', 'task_mismatch');
      const accepted = await accept(candidate, task, { submissionId });
      candidateId = accepted?.id;
      if (typeof candidateId !== 'string' || !uuid.test(candidateId)) throw new Error('候选服务未返回有效标识');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error instanceof Rejected) {
        status = 'rejected';
        reason = error.reason;
        message = error.message;
      } else if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
        status = 'rejected';
        reason = error.status === 409 ? 'conflict' : 'validation_failed';
        message = error.status === 409 ? '任务的源码版本已变化' : '候选未通过项目校验';
      } else {
        return { submissionId, status: 'retry' };
      }
    }
    const report = { schemaVersion: 1, submissionId, status, candidateId, reason, message, time: new Date().toISOString() };
    await writeOnce(paths.reports, submissionId, report, candidateLimit);
    return report;
  }

  let pending;
  async function scanFiles() {
    await Promise.all([checkDir(paths.tasks), checkDir(paths.candidates), checkDir(paths.reports)]);
    const [submissions, previous] = await Promise.all([readdir(paths.candidates), readdir(paths.reports)]);
    const seen = new Set(previous);
    const reports = [];
    for (const filename of submissions) {
      if (!filename.endsWith('.json') || seen.has(filename)) continue;
      const id = filename.slice(0, -5);
      if (!uuid.test(id)) continue;
      const notice = await acceptFile(filename, id);
      if (notice) reports.push(notice);
    }
    return reports;
  }

  function scan() {
    if (!pending) pending = scanFiles().finally(() => { pending = undefined; });
    return pending;
  }

  let timer;
  return {
    directory, paths, publish, scan,
    start() {
      if (!timer) {
        timer = setInterval(() => scan().catch(() => {}), 1000);
        timer.unref();
      }
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await pending?.catch(() => {});
    },
  };
}
