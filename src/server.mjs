import {createServer} from 'node:http';
import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {readFile, stat, mkdir, cp} from 'node:fs/promises';
import {createReadStream, existsSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {dirname, extname, resolve, sep, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {ProjectStore, validateReplacement} from './project.mjs';
import {createShowcase} from './showcase.mjs';
import {createProjectLibrary} from './project-library.mjs';
import {createAI} from './ai.mjs';
import {createAntigravityRuntime} from './antigravity-runtime.mjs';
import {requestAntigravity} from './antigravity-acp.mjs';
import {createPretranslation} from './pretranslation.mjs';
import {createKnowledge, knowledgeTitle} from './knowledge.mjs';
import {createProfiles} from './profile.mjs';
import {figureArchive, parseCsv, renderChart} from './figures.mjs';
import {createInbox} from './inbox.mjs';
import {formatTable} from './tables.mjs';
import {loadPdfContext, preparePdfContext} from './pdf-context.mjs';
import {findReviewBaselines} from './review-baselines.mjs';
import {searchPublishedPapers} from './review-library-search.mjs';
import {resolveReviewPublications} from './review-publications.mjs';
import {mergePeerConclusions, prepareSelectedReviewPeerEvidence} from './review-peers.mjs';
import {createReviewPeerLibrary} from './review-peer-library.mjs';
import {createReviewJobs} from './review-jobs.mjs';

import {ipadShare} from './ipad.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const publicDir = resolve(root, 'public');
const jsonType = 'application/json; charset=utf-8';
const maxUpload = 64 * 1024 * 1024;
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': jsonType, '.pdf': 'application/pdf', '.wasm': 'application/wasm',
  '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

function error(status, message, code = 'request_error', details) {
  return Object.assign(new Error(message), {status, code, details});
}

function equal(left, right) {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function body(request, limit = 2 * 1024 * 1024) {
  if (Number(request.headers['content-length']) > limit) throw error(413, '请求超过大小限制');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw error(413, '请求超过大小限制');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function jsonBody(request) {
  const bytes = await body(request);
  if (!bytes.length) return {};
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw error(400, '需要 JSON 对象');
  }
}

function json(response, status, value) {
  response.writeHead(status, {'Content-Type': jsonType, 'Cache-Control': 'no-store'});
  response.end(JSON.stringify(value ?? null));
}

function scoped(dir, path) {
  const absolute = resolve(dir, path);
  if (!absolute.startsWith(dir + sep)) throw error(404, '资源不存在');
  return absolute;
}

function staticPath(path) {
  const modules = resolve(root, 'node_modules');
  if (path === '/') return join(publicDir, 'index.html');
  if (path === '/favicon.ico' || path === '/app-ios.ico') return join(publicDir, 'app-ios.ico');
  if (path === '/app-ios.png') return join(publicDir, 'app-ios.png');
  if (path === '/vendor/lucide.js') return join(modules, 'lucide/dist/umd/lucide.min.js');
  if (path.startsWith('/vendor/diff/')) return scoped(join(modules, 'diff/libesm'), path.slice(13));
  if (path.startsWith('/vendor/monaco/')) return scoped(join(modules, 'monaco-editor/min/vs'), path.slice(15));
  if (/^\/vendor\/pdf\/(build|cmaps|standard_fonts|wasm|iccs)\//.test(path)) {
    return scoped(join(modules, 'pdfjs-dist'), path.slice(12));
  }
  if (path === '/vendor/pdf-viewer.css') return join(modules, 'pdfjs-dist/web/pdf_viewer.css');
  if (/^\/[\w-]+\.(?:html|mjs|css)$/.test(path)) return scoped(publicDir, path.slice(1));
  throw error(404, '资源不存在');
}

async function sendFile(response, file, {method, cache = false}) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw error(404, '资源不存在');
  response.writeHead(200, {
    'Content-Type': types[extname(file)] || 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': cache ? 'private, max-age=3600' : 'no-store',
  });
  if (method === 'HEAD') response.end();
  else createReadStream(file).on('error', () => response.destroy()).pipe(response);
}

function publicProject(project) {
  const {root: _root, ...rest} = project;
  return rest;
}

function integer(query, key, fallback) {
  const value = query.get(key);
  if (value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw error(400, `参数 ${key} 无效`);
  return parsed;
}

export async function createStudioServer({dataDir, agentToken = '', sessionToken = randomBytes(32).toString('hex')} = {}) {
  dataDir = resolve(dataDir || process.env.PAPERSTUDIO_DATA_DIR || join(root, '.paperstudio'));
  await mkdir(dataDir, {recursive: true});
  const projects = new ProjectStore(dataDir);
  const projectLibrary = createProjectLibrary(dataDir, projects);
  const subscribers = new Set();
  function emit(event) {
    const value = `data: ${JSON.stringify(event)}\n\n`;
    for (const response of subscribers) response.write(value);
  }
  const liveRevisions = new Map();
  let checkingLive = false;
  let liveStopped = false;
  const liveTimer = setInterval(async () => {
    if (checkingLive || liveStopped) return;
    checkingLive = true;
    try {
      const live = (await projects.list()).filter(project => project.live);
      for (const id of liveRevisions.keys()) {
        if (!live.some(project => project.id === id)) liveRevisions.delete(id);
      }
      await Promise.allSettled(live.map(async ({id}) => {
        const project = await projects.inspect(id);
        if (liveStopped || !project.live) return;
        const previous = liveRevisions.get(id);
        liveRevisions.set(id, project.revision);
        if (previous !== project.revision || project.build?.revision === project.revision ||
            project.lastCompile?.status === 'failed' && project.lastCompile.revision === project.revision) return;
        const report = await projects.compile(id);
        emit({type: 'compile', projectId: id, status: report.status});
      }));
    } catch {
      // Retry if the local data folder was temporarily unavailable.
    } finally {
      checkingLive = false;
    }
  }, 2600);
  liveTimer.unref();
  const antigravity = createAntigravityRuntime(dataDir);
  const ai = createAI(dataDir, {emit, loadCompiledPdf: (job, mode, signal) => loadPdfContext(projects, job, mode, signal), antigravity: {
    status: () => antigravity.status(),
    async request(config, system, input, fields, signal, onPartial) {
      const options = await antigravity.options();
      try {
        return await requestAntigravity({...options, model: config.model, timeoutMs: config.timeoutMs}, system, input, fields, signal, onPartial);
      } catch (failure) {
        if (failure.code === 'ANTIGRAVITY_SIGN_IN') await antigravity.invalidate();
        throw failure;
      } finally {
        await options.cleanup?.();
      }
    },
  }});
  const pretranslation = createPretranslation(ai);
  const knowledge = createKnowledge(dataDir);
  const reviewPeerLibrary = createReviewPeerLibrary(dataDir, knowledge);
  const peerConclusionRequests = new Set();
  const reviewJobs = createReviewJobs(dataDir, {plan: ai.planReview, run: runReview, emit});
  const profiles = createProfiles(dataDir);
  const previews = new Map();
  const requests = new Map();
  const approvals = new Map();
  const applyingCandidates = new Set();
  const inbox = await createInbox(join(dataDir, 'exchange'), {
    async accept(submission, task, {submissionId}) {
      const prior = ai.candidate(submissionId);
      if (prior && prior.projectId === task.projectId && prior.baseRevision === task.baseRevision &&
        prior.target.hash === task.target.hash && prior.replacementLatex === submission.replacementLatex) return prior;
      const target = await projects.target(task.projectId, {
        blockId: task.target.blockId || task.blockIds[0], scope: task.scope, baseRevision: task.baseRevision,
        range: {start: task.target.start, end: task.target.end},
      });
      if (target.file !== task.target.file || target.hash !== task.target.hash ||
        target.start !== task.target.start || target.end !== task.target.end) throw error(409, '任务源选区已变化');
      return ai.submitCandidate({...submission, projectId: task.projectId, baseRevision: task.baseRevision,
        blockIds: [target.blockId], target, scope: target.scope, prompt: task.prompt, references: task.references}, submissionId);
    },
  });

  async function findBlock(projectId, blockId) {
    const project = await projects.inspect(projectId);
    const block = project.blocks.find(item => item.id === blockId);
    if (!block) throw error(404, '内容块不存在');
    return {project, block};
  }

  async function candidateTarget(input) {
    if (!input.baseRevision) throw error(400, '缺少基线 revision');
    return projects.target(input.projectId, {
      blockId: input.blockId, scope: input.scope || 'paragraph', range: input.range,
      baseRevision: input.baseRevision,
    });
  }

  async function currentSectionTarget(candidate) {
    if (!candidate?.batchId || candidate.scope !== 'section') return null;
    try {
      return await projects.target(candidate.projectId, {blockId: candidate.target.blockId, scope: 'section'});
    } catch (failure) {
      if (!failure.status) throw failure;
      return null;
    }
  }

  function currentSectionCandidate(candidate, current) {
    if (!candidate.batchId || !current || current.baseRevision === candidate.baseRevision ||
        candidate.target.blockId !== current.blockId || candidate.target.file !== current.file ||
        candidate.target.hash !== current.hash || candidate.target.latex !== current.latex) return candidate;
    return {...candidate, previousBaseRevision: candidate.baseRevision, baseRevision: current.baseRevision, target: current};
  }

  function candidateWithLocks(candidate) {
    const {valid, warnings, removals} = validateReplacement(candidate.target.latex, candidate.replacementLatex, candidate.target.scope);
    const locked = profiles.protectionWarnings(candidate.projectId, candidate.target.latex, candidate.replacementLatex);
    return {...candidate, valid: valid && !locked.length, validationWarnings: [...warnings, ...locked],
      protectedRemovals: locked.length ? null : removals ?? null};
  }

  async function chartSource(input) {
    if (!/\.csv$/i.test(input.file || '')) throw error(400, '请选择项目里的 CSV');
    const file = await projects.readFile(input.projectId, input.file);
    if (input.hash && input.hash !== file.hash) throw error(409, 'CSV 已变化，请重新载入', 'conflict');
    return file;
  }

  function knowledgeExcerpt(id, page, chunkId) {
    if (chunkId != null && (!Number.isSafeInteger(chunkId) || chunkId < 1)) throw error(400, '摘录标识无效');
    const document = knowledge.get(id, page);
    if (!document) throw error(404, '找不到文献');
    if (chunkId == null) return document;
    const matched = document.chunks.find(chunk => chunk.chunkId === chunkId);
    if (!matched) throw error(404, '找不到此页的摘录');
    return {...document, ...matched};
  }

  function freezeReviewPeers(input) {
    if (input?.includePeers !== true || input.externalText !== undefined) return input;
    if (typeof input.projectId !== 'string') throw error(400, '请选择审稿项目');
    return {...input, peerSelections: reviewPeerLibrary.requireBound(input.projectId, input.peerSelections)};
  }

  async function runReview(input, {signal, expectedFingerprint, onProgress}) {
    if (!['paper', 'section'].includes(input.scope)) throw error(400, '请选择审稿范围');
    const project = await projects.inspect(input.projectId);
    if (project.revision !== input.baseRevision || project.build?.revision !== input.baseRevision || project.build?.id !== input.buildId) {
      throw error(409, '当前 PDF 已变化，请核对论文版本后重新审稿', 'PDF_CONTEXT_STALE');
    }
    let section;
    let blocks = project.blocks;
    if (input.scope === 'section') {
      if (project.kind === 'pdf') throw error(400, 'PDF 审稿项目请选择整篇论文', 'PDF_PAPER_ONLY');
      const block = project.blocks.find(item => item.id === input.blockId && ['section', 'abstract'].includes(item.type));
      if (!block) throw error(400, '请选择可定位的章节');
      const target = await projects.target(project.id, {blockId: block.id, baseRevision: project.revision, scope: 'section'});
      section = {id: block.id, title: block.type === 'abstract' ? 'Abstract' : block.title, latex: target.latex};
      blocks = blocks.filter(item => item.file === target.file && item.start >= target.start && item.end <= target.end);
    }
    signal.throwIfAborted();
    const target = {projectId: project.id, baseRevision: project.revision};
    const artifact = await preparePdfContext(projects, target, input.buildId);
    let localPdf;
    function evidence(evidenceSignal) {
      localPdf ??= loadPdfContext(projects, {...target, pdfContext: artifact}, 'text', evidenceSignal)
        .catch(failure => {
          if (evidenceSignal?.aborted || !['PDF_TEXT_EXTRACTION_FAILED', 'PDF_CONTEXT_TOO_LARGE'].includes(failure.code)) throw failure;
          return null;
        });
      return localPdf;
    }
    let peerEvidence;
    if (input.includePeers === true && input.externalText === undefined) {
      const selected = reviewPeerLibrary.requireBound(project.id, input.peerSelections);
      peerEvidence = [];
      if (selected.length) {
        const manuscript = {...project, pdfSha256: artifact.sha256};
        peerEvidence = await prepareSelectedReviewPeerEvidence(knowledge, manuscript, (await evidence(signal))?.text ?? '', selected,
          {comparison: input.scope === 'paper' && (input.reviewFormat === 'conference' || input.reviewProfile === 'iclr-checklist-91')});
        reviewPeerLibrary.requireBound(project.id, selected);
      }
    }
    signal.throwIfAborted();
    const getEvidencePages = async evidenceSignal => (await evidence(evidenceSignal))?.pages ?? [];
    return ai.review(project, input, {section, blocks, pdfContext: section ? undefined : artifact,
      peerEvidence, getEvidencePages, getEvidenceDocument: evidence, signal, expectedFingerprint, onProgress});
  }

  async function supplementPeerConclusion(reviewId, input, signal) {
    if (input.confirmed !== true) throw error(403, '请先确认同行对照的发送范围', 'approval_required');
    const project = await projects.inspect(input.projectId);
    const saved = ai.getReview(project.id, reviewId);
    const report = saved?.reports.find(row => row.id === input.reportId);
    if (!report || report.error || report.source === 'external') throw error(404, '找不到此模型结果', 'REVIEW_REPORT_NOT_FOUND');
    if (saved.scope !== 'paper') throw error(400, '请在整篇审稿报告中生成同行对照');
    const samePdf = current => current.revision === saved.revision && current.build?.revision === saved.revision && current.build?.id === saved.buildId;
    if (!samePdf(project)) throw error(409, '当前 PDF 与此报告的版本不同', 'PDF_CONTEXT_STALE');
    if (!Array.isArray(input.peerSelections) || !input.peerSelections.length) throw error(400, '请选择已经绑定到本稿的同行论文');
    if (!input.providerBinding) throw error(400, '请先核对生成同行对照的模型配置');
    const selected = reviewPeerLibrary.requireBound(project.id, input.peerSelections);
    const {providerId, model} = report;
    const taskKey = JSON.stringify([project.id, reviewId, input.reportId]);
    if (peerConclusionRequests.has(taskKey)) throw error(409, '正在生成这份报告的同行对照', 'REVIEW_IN_PROGRESS');
    peerConclusionRequests.add(taskKey);
    try {
      const target = {projectId: project.id, baseRevision: project.revision};
      const artifact = await preparePdfContext(projects, target, saved.buildId);
      const document = await loadPdfContext(projects, {...target, pdfContext: artifact}, 'text', signal);
      if (!document.pages.some(page => page.trim())) throw error(422, '当前 PDF 暂无可核对的全文文本', 'REVIEW_EVIDENCE_UNAVAILABLE');
      const evidence = await prepareSelectedReviewPeerEvidence(knowledge, {...project, pdfSha256: artifact.sha256}, document.text, selected,
        {comparison: true});
      reviewPeerLibrary.requireBound(project.id, selected);
      const conclusion = await ai.generatePeerConclusion(project, {
        scope: 'paper', providerIds: [providerId], modelOverrides: {[providerId]: model},
        providerBindings: {[providerId]: input.providerBinding}, allowRemote: input.allowRemote === true,
      }, {document, evidence, signal});
      signal.throwIfAborted();
      reviewPeerLibrary.requireBound(project.id, selected);
      if (!samePdf(await projects.inspect(project.id))) throw error(409, '生成期间 PDF 版本已变化', 'PDF_CONTEXT_STALE');
      const previous = report.peerConclusion;
      const allowedPeers = new Set(selected.map(peer => peer.paperId));
      const sameSources = previous && [previous.verdict, ...previous.findings].every(row =>
        row.peerEvidence.every(item => allowedPeers.has(item.paperId)));
      return ai.savePeerConclusion(project.id, reviewId, input.reportId, sameSources ? mergePeerConclusions(previous, conclusion) : conclusion);
    } finally {
      peerConclusionRequests.delete(taskKey);
    }
  }

  const ipad = ipadShare({projects, ai, dataDir, root});
  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; img-src 'self' data: blob:; font-src 'self' data: blob:; worker-src 'self' blob:; frame-src blob:; frame-ancestors 'none'; form-action 'none'");
    try {
      const address = server.address();
      const origin = `http://127.0.0.1:${address.port}`;
      if (request.headers.host !== `127.0.0.1:${address.port}` ||
          request.headers.origin && request.headers.origin !== origin ||
          request.headers['sec-fetch-site'] === 'cross-site') {
        throw error(403, '仅允许本地会话访问');
      }
      const url = new URL(request.url, origin);
      if (url.origin !== origin) throw error(403, '仅允许本地会话访问');
      const {searchParams: query} = url;
      const method = request.method;
      if (!url.pathname.startsWith('/api/v1/')) {
        if (!['GET', 'HEAD'].includes(method)) throw error(405, '不支持此方法');
        return await sendFile(response, staticPath(decodeURIComponent(url.pathname)), {method, cache: url.pathname.startsWith('/vendor/')});
      }
      const supplied = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      const ui = equal(supplied, sessionToken);
      if (!ui && !(agentToken.length >= 32 && equal(supplied, agentToken))) throw error(401, '请使用有效的本地 API 令牌', 'unauthorized');
      const desktopOnly = () => {
        if (!ui) throw error(403, '此操作需由桌面会话确认', 'approval_required');
      };
      const [resource, id, action, sub, end] = url.pathname.slice(8).split('/').map(decodeURIComponent);
      const result = async value => json(response, 200, await value);
      if (resource === 'ipad') {
        desktopOnly();
        if (id === 'notes' && ['GET','POST'].includes(method)) {
          return await result(ipad.notes(action, method === 'POST' ? (await jsonBody(request)).text : undefined));
        }
        if (method === 'POST') return await result(ipad.start(await jsonBody(request)));
        if (method === 'DELETE') ipad.stop();
        return await result(ipad.status());
      }
      const approved = input => {
        if (input.trusted !== true) throw error(400, '请确认只编译信任的 LaTeX 项目');
      };

      if (resource === 'openapi.json' && method === 'GET') return await result(openAPI(origin));
      if (resource === 'contracts.schema.json' && method === 'GET') return await result(JSON.parse(await readFile(new URL('./contracts.schema.json', import.meta.url), 'utf8')));
      if (resource === 'events' && method === 'GET') {
        const desktopWindow = query.get('desktop') === '1';
        if (desktopWindow) desktopOnly();
        response.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive'});
        response.write(': connected\n\n');
        if (desktopWindow) server.emit('desktop-window', response);
        else subscribers.add(response);
        const ping = setInterval(() => response.write(': ping\n\n'), 15000);
        response.on('close', () => {
          clearInterval(ping);
          subscribers.delete(response);
        });
        return;
      }

      if (resource === 'project-library') {
        desktopOnly();
        if (method === 'GET' && !id) return await result(projectLibrary.list());
        if (id === 'folders' && !sub) {
          if (method === 'POST' && !action) return await result(projectLibrary.saveFolder((await jsonBody(request)).name));
          if (method === 'PUT' && action) return await result(projectLibrary.saveFolder((await jsonBody(request)).name, action));
        }
        if (method === 'PUT' && id === 'placements' && !action) return await result(projectLibrary.place(await jsonBody(request)));
      }

      if (resource === 'projects') {
        if (!id && method === 'GET') {
          const list = await projects.list();
          return await result(ui ? list : list.map(publicProject));
        }
        if (method === 'POST' && id === 'import') {
          desktopOnly();
          const input = await jsonBody(request);
          approved(input);
          return await result(projects.importFolder(input.path, {main: input.main, engine: input.engine, live: input.live === true ? true : undefined}));
        }
        if (method === 'POST' && id === 'import-zip') {
          desktopOnly();
          approved({trusted: query.get('trusted') === 'true'});
          return await result(projects.importZip(await body(request, maxUpload), {
            name: query.get('name') || 'Overleaf.zip',
            main: query.get('main') || undefined,
            engine: query.get('engine') || undefined,
          }));
        }
        if (method === 'POST' && id === 'import-pdf' && !action) {
          desktopOnly();
          return await result(projects.importReviewPdf(await body(request, maxUpload), query.get('name')));
        }
        if (method === 'POST' && id === 'create') {
          desktopOnly();
          const input = await jsonBody(request);
          const folder = input.path || join(dataDir, 'documents', randomUUID());
          return await result(projects.create(folder, {title: input.title, engine: input.engine}));
        }
        if (method === 'POST' && id === 'showcase') {
          desktopOnly();
          return await result(createShowcase({root, dataDir, projects, ai, knowledge, reviewPeerLibrary}));
        }
        if (method === 'POST' && id === 'example') {
          desktopOnly();
          const folder = join(dataDir, 'examples', randomUUID(), 'two-column');
          await cp(join(root, 'examples/two-column'), folder, {recursive: true, errorOnExist: true, force: false});
          return await result(projects.importFolder(folder));
        }
        if (id && method === 'GET' && !action) {
          const project = await projects.inspect(id);
          return await result(ui ? project : publicProject(project));
        }
        if (id && method === 'GET' && ['files', 'structure', 'blocks', 'context'].includes(action)) {
          const project = await projects.inspect(id);
          if (action === 'context') return await result({name: project.name, main: project.main, revision: project.revision, ...profiles.context(id), outline: project.blocks.filter(block => /section|heading|abstract/.test(block.type)).map(({id, title, section}) => ({id, title, section}))});
          if (action === 'structure') return await result(project.blocks.filter(block => block.type !== 'paragraph'));
          return await result(project[action]);
        }
        if (id && action === 'file' && method === 'GET') return await result(projects.readFile(id, query.get('path')));
        if (id && action === 'profile') {
          desktopOnly();
          await projects.inspect(id);
          if (method === 'GET') return await result(profiles.get(id));
          if (method === 'PUT') return await result(profiles.put(id, await jsonBody(request)));
        }
        if (id && action === 'file' && method === 'PUT') {
          desktopOnly();
          const input = await jsonBody(request);
          return await result(projects.saveFile(id, {...input, file: query.get('path')}));
        }
        if (id && action === 'live' && method === 'PUT') {
          desktopOnly();
          const {enabled} = await jsonBody(request);
          if (typeof enabled !== 'boolean') throw error(400, '请选择是否启用实时编译');
          return await result(projects.setLive(id, enabled));
        }
        if (id && action === 'compile' && method === 'POST') {
          desktopOnly();
          const compiled = await projects.compile(id);
          emit({type: 'compile', projectId: id, status: compiled.status});
          return await result(compiled);
        }
        if (id && action === 'pretranslation') {
          desktopOnly();
          if (!sub && method === 'GET') return await result(pretranslation.status(id, query.get('providerId'), query.get('baseRevision')));
          if (!sub && method === 'POST') {
            const input = await jsonBody(request);
            return await result(pretranslation.start(await projects.inspect(id), input));
          }
          if (sub === 'pause' && method === 'POST') {
            const {providerId, baseRevision} = await jsonBody(request);
            return await result(pretranslation.pause(id, providerId, baseRevision));
          }
        }
        if (id && action === 'pdf' && ['GET', 'HEAD'].includes(method)) {
          return await sendFile(response, await projects.pdf(id, query.get('build') || undefined), {method});
        }
        if (id && action === 'sync' && sub === 'forward' && method === 'GET') return await result(projects.syncForward(id, {
          file: query.get('file'), line: integer(query, 'line', 1), column: integer(query, 'column', 1),
        }));
        if (id && action === 'sync' && sub === 'reverse' && method === 'POST') return await result(projects.syncReverse(id, await jsonBody(request)));
        if (id && action === 'history') {
          if (!sub && method === 'GET') return await result(projects.history(id));
          if (sub && !end && method === 'GET') return await result(projects.historyDiff(id, sub));
          if (!sub && method === 'POST') {
            desktopOnly();
            const input = await jsonBody(request);
            return await result(projects.snapshot(id, input.summary));
          }
          if (end === 'restore' && method === 'POST') {
            desktopOnly();
            const input = await jsonBody(request);
            if (!input.expectedRevision) throw error(400, '缺少当前 revision');
            return await result(projects.restore(id, sub, input.expectedRevision));
          }
        }
      }

      if (resource === 'blocks' && id && method === 'GET') {
        const {project, block} = await findBlock(query.get('projectId'), id);
        if (!action) return await result(block);
        if (action === 'translation') return await result(ai.cachedTranslation({
          text: block.latex || block.text, projectId: project.id, providerId: query.get('providerId') || undefined,
        }));
      }
      if (resource === 'translations' && method === 'POST') {
        desktopOnly();
        const input = await jsonBody(request);
        const {project, block} = await findBlock(input.projectId, input.blockId);
        if (input.baseRevision && input.baseRevision !== project.revision) throw error(409, '源码版本已改变，请重新选择', 'conflict');
        return await result(ai.translate({text: block.latex || block.text, projectId: project.id, providerId: input.providerId, allowRemote: input.allowRemote === true, refresh: input.refresh === true}));
      }

      if (resource === 'glossary') {
        desktopOnly();
        if (method === 'GET') return await result(ai.glossary(query.get('projectId') || ''));
        if (method === 'PUT') {
          const input = await jsonBody(request);
          if (input.projectId) await projects.inspect(input.projectId);
          return await result(ai.saveGlossary(input.projectId || '', input.entries));
        }
      }
      if (resource === 'providers') {
        desktopOnly();
        if (!id && method === 'GET') return await result(ai.configs());
        if (id && !action && method === 'PUT') return await result(ai.saveConfig(id, await jsonBody(request)));
        if (id && !action && method === 'DELETE') return await result(ai.removeConfig(id));
        if (id && action === 'models' && method === 'GET') return await result(ai.models(id));
        if (id && action === 'test' && method === 'POST') return await result(ai.test(id));
      }
      if (resource === 'antigravity' && !action) {
        desktopOnly();
        if (!id && method === 'GET') return await result(antigravity.status());
        if (id === 'login' && method === 'POST') return await result(antigravity.login());
        if (id === 'check' && method === 'POST') return await result(antigravity.check());
      }
      if (resource === 'targets' && id === 'preview' && method === 'POST') {
        desktopOnly();
        const input = await jsonBody(request);
        if (input.sectionIds !== undefined) {
          return await result(projects.sectionTargets(input.projectId, input.sectionIds, input.baseRevision));
        }
        return await result(candidateTarget(input));
      }
      if (resource === 'tables' && id === 'layouts' && method === 'POST') {
        desktopOnly();
        const input = await jsonBody(request);
        const target = await candidateTarget({...input, scope: 'table'});
        const {header, rows, variants} = formatTable(target.latex);
        const candidates = variants.map(variant => candidateWithLocks(ai.submitCandidate({
          projectId: target.projectId, baseRevision: target.baseRevision, blockIds: [target.blockId], target,
          scope: 'table', provider: '本地表格排版', model: variant.title, replacementLatex: variant.replacementLatex,
          changeSummary: variant.title,
        })));
        return await result({header, rows, candidates});
      }
      if (resource === 'review-baselines' && id === 'search' && !action && method === 'POST') {
        desktopOnly();
        const {query} = await jsonBody(request);
        return await result(searchPublishedPapers(query));
      }
      if (resource === 'review-baselines' && id === 'peers' && !action && ['GET', 'PUT'].includes(method)) {
        desktopOnly();
        const project = await projects.inspect(query.get('projectId'));
        if (method === 'GET') return await result(reviewPeerLibrary.get(project.id));
        const input = await jsonBody(request);
        let digest = project.kind === 'pdf' ? project.revision : undefined;
        if (!digest && project.build?.revision === project.revision && Array.isArray(input.peers) && input.peers.length) {
          const target = {projectId: project.id, baseRevision: project.revision};
          digest = (await preparePdfContext(projects, target, project.build.id)).sha256;
        }
        return await result(reviewPeerLibrary.save(project, input, digest));
      }
      if (resource === 'review-baselines' && !id && method === 'GET') {
        desktopOnly();
        const project = await projects.inspect(query.get('projectId'));
        const buildId = query.get('buildId');
        const target = {projectId: project.id, baseRevision: project.revision};
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.once('close', cancel);
        try {
          if (response.destroyed) return;
          const pdfContext = await preparePdfContext(projects, target, buildId);
          const {pages} = await loadPdfContext(projects, {...target, pdfContext}, 'layout', controller.signal);
          const baselines = resolveReviewPublications(findReviewBaselines(pages), pages.slice(0, 2).join('\n'));
          return await result({buildId, baselines});
        } finally {
          response.off('close', cancel);
        }
      }
      if (resource === 'review-jobs' && !action) {
        desktopOnly();
        if (method === 'GET') return await result(id ? reviewJobs.get(id) : reviewJobs.list());
        if (method === 'POST' && !id) {
          const {items} = await jsonBody(request);
          const rows = await projects.list();
          return await result(reviewJobs.enqueue(Array.isArray(items) ? items.map(freezeReviewPeers) : items, rows));
        }
      }
      if (resource === 'reviews' && !action && method === 'GET') {
        desktopOnly();
        const projectId = query.get('projectId');
        await projects.inspect(projectId);
        if (id === 'history') return await result(ai.listReviews(projectId));
        const review = ai.getReview(projectId, id || undefined);
        if (id && !review) throw error(404, '找不到此审稿版本', 'REVIEW_NOT_FOUND');
        for (const report of review?.reports ?? []) {
          for (const row of report.peerComparison ?? []) {
            for (const evidence of row.peerEvidence ?? []) {
              if (evidence.file) evidence.title = knowledgeTitle(evidence.file, evidence.title);
            }
          }
        }
        return await result(review);
      }
      if (resource === 'reviews' && id && id !== 'history' && !action && method === 'DELETE') {
        desktopOnly();
        const input = await jsonBody(request);
        if (input.confirmed !== true) throw error(403, '请在界面确认删除此审稿结果', 'approval_required');
        const projectId = query.get('projectId');
        const reportId = query.get('reportId');
        if (reportId === '') throw error(400, '请选择要删除的模型结果');
        await projects.inspect(projectId);
        return await result(ai.deleteReview(projectId, id, reportId ?? undefined));
      }
      if (resource === 'reviews' && id && action === 'peer-conclusion' && !sub && method === 'POST') {
        desktopOnly();
        const input = await jsonBody(request);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.once('close', cancel);
        try {
          if (response.destroyed) return;
          return await result(supplementPeerConclusion(id, input, controller.signal));
        } finally {
          response.off('close', cancel);
        }
      }
      if (resource === 'reviews' && !id && method === 'POST') {
        desktopOnly();
        const input = await jsonBody(request);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.once('close', cancel);
        try {
          if (response.destroyed) return;
          return await result(runReview(freezeReviewPeers(input), {signal: controller.signal}));
        } finally {
          response.off('close', cancel);
        }
      }
      if (resource === 'external-injections' && !id && method === 'POST') {
        desktopOnly();
        const input = await jsonBody(request);
        const {block} = await findBlock(input.projectId, input.blockId);
        if (!['section', 'abstract'].includes(block.type)) throw error(400, '请选择可定位的章节');
        const target = await candidateTarget({...input, scope: 'section'});
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.once('close', cancel);
        try {
          if (response.destroyed) return;
          const {candidates, usage} = await ai.injectExternal({
            ...input, target, section: block.type === 'abstract' ? 'Abstract' : block.title,
          }, controller.signal);
          return await result({candidates: candidates.map(candidateWithLocks), usage});
        } finally {
          response.off('close', cancel);
        }
      }
      if (resource === 'rewrite-jobs' && method === 'POST') {
        desktopOnly();
        const input = await jsonBody(request);
        const batch = input.sections !== undefined;
        if (batch && (input.scope !== 'section' || !Array.isArray(input.sections))) throw error(400, '请选择章节重写范围');
        const targets = batch ? await projects.sectionTargets(input.projectId, input.sections.map(row => row?.blockId), input.baseRevision)
          : [await candidateTarget(input)];
        const pdfContext = input.includePdfContext === true ? await preparePdfContext(projects, targets[0], input.pdfBuildId) : undefined;
        const references = [];
        if (Array.isArray(input.references)) {
          for (const ref of input.references.slice(0, 8)) {
            const evidence = knowledge.reference(ref.id, ref.page, ref.chunkId);
            if (evidence) references.push(evidence);
          }
        }
        const options = targets.map((target, index) => ({
          projectId: input.projectId, baseRevision: target.baseRevision, blockIds: [target.blockId], target,
          prompt: batch ? input.sections[index].prompt : input.prompt, scope: target.scope, providerIds: input.providerIds, variants: input.variants,
          modelOverrides: input.modelOverrides,
          references, context: input.includeContext === true ? profiles.context(input.projectId) : '',
          allowRemote: input.allowRemote === true,
          pdfContext, pdfContextModes: input.pdfContextModes,
        }));
        return await result(batch ? {jobs: ai.startRewrites(options)} : ai.startRewrite(options[0]));
      }
      if (resource === 'exchange' && id === 'tasks' && method === 'POST') {
        desktopOnly();
        const input = await jsonBody(request);
        const target = await candidateTarget(input);
        const referenceIds = Array.isArray(input.references) ? input.references.slice(0, 8) : [];
        const references = referenceIds.map(ref => knowledge.reference(ref.id, ref.page, ref.chunkId)).filter(Boolean);
        const context = input.includeContext === true ? profiles.context(target.projectId) : null;
        const taskId = randomUUID();
        await inbox.publish({id: taskId, projectId: target.projectId, baseRevision: target.baseRevision, scope: target.scope,
          blockIds: [target.blockId], target, prompt: input.prompt, references, context: context ? JSON.stringify(context) : '',
          protectedContent: context?.protectedContent.map(item => item.value)});
        return await result({taskId, directory: inbox.paths.tasks, filename: taskId + '.json'});
      }
      if (resource === 'figures' && id && method === 'POST') {
        desktopOnly();
        const input = await jsonBody(request);
        const file = await chartSource(input);
        if (id === 'data') {
          const data = parseCsv(file.text);
          return await result({columns: data.header, rowCount: data.rows.length, hash: file.hash});
        }
        if (id === 'render') return await result(renderChart(file.text, input.options || {}));
        if (id === 'export') {
          const archive = figureArchive(file.text, input.options || {}, file.path);
          response.writeHead(200, {'Content-Type': 'application/zip', 'Content-Length': archive.length, 'Cache-Control': 'no-store'});
          response.end(archive);
          return;
        }
      }
      if (resource === 'jobs' && !id && method === 'GET') return await result(ai.jobs(query.get('projectId')));
      if (resource === 'jobs' && id) {
        if (!action && method === 'GET') {
          const job = ai.job(id);
          if (!job) throw error(404, '找不到任务');
          return await result(job);
        }
        desktopOnly();
        if (action === 'cancel' && method === 'POST') return await result(ai.cancel(id, (await jsonBody(request)).itemId));
        if (action === 'retry' && method === 'POST') {
          const input = await jsonBody(request);
          return await result(ai.retry(id, input.itemId, input.allowRemote === true, input.pdfContextModes));
        }
      }
      if (resource === 'gemini' && id === 'desktop' && action === 'open' && !sub && method === 'POST') {
        desktopOnly();
        const localAppData = process.env.LOCALAPPDATA;
        const launcher = process.platform === 'win32' && localAppData && join(localAppData, 'Google', 'Gemini', 'GeminiAppLauncher.exe');
        if (!launcher || !existsSync(launcher)) throw error(404, '找不到 Gemini Windows 桌面版。');
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PAPERSTUDIO_/i.test(name)));
        const app = spawn(launcher, [], {cwd: dirname(launcher), env, detached: true, stdio: 'ignore'});
        await new Promise((resolve, reject) => app.once('spawn', resolve).once('error', reject));
        app.unref();
        return await result({opened: true});
      }
      if (resource === 'candidates') {
        if (!id && method === 'GET') {
          const blockId = query.get('blockId');
          const rows = ai.candidates(query.get('projectId'), blockId || undefined);
          const sample = ui && rows.find(row => row.batchId && row.target.blockId === blockId);
          const target = await currentSectionTarget(sample);
          return await result(rows.map(row => ({...candidateWithLocks(currentSectionCandidate(row, target)), approvalRequested: requests.has(row.id)})));
        }
        if (!id && method === 'POST') {
          const input = await jsonBody(request);
          const fromGemini = input.source === 'gemini-desktop';
          if (fromGemini) desktopOnly();
          const target = await candidateTarget(input);
          const validation = validateReplacement(target.latex, input.replacementLatex);
          return await result(candidateWithLocks(ai.submitCandidate({
            projectId: input.projectId, baseRevision: target.baseRevision, blockIds: [input.blockId], target,
            scope: target.scope, replacementLatex: input.replacementLatex,
            provider: fromGemini ? 'Gemini 桌面' : 'External Agent', model: fromGemini ? input.model : undefined,
            replacementPlainText: input.replacementPlainText, chineseTranslation: input.chineseTranslation,
            changeSummary: input.changeSummary, validationWarnings: validation.warnings,
          })));
        }
        if (id && !action && method === 'DELETE') {
          desktopOnly();
          const input = await jsonBody(request);
          if (input.confirmed !== true) throw error(403, '请在界面确认删除此候选', 'approval_required');
          if (applyingCandidates.has(id)) throw error(409, '此候选正在应用，请完成后再删除', 'CANDIDATE_IN_USE');
          ai.deleteCandidate(id);
          requests.delete(id);
          previews.delete(id);
          for (const [key, grant] of approvals) if (grant.id === id) approvals.delete(key);
          return await result({deleted: true});
        }
        if (id) {
          const saved = ai.candidate(id);
          if (!saved) throw error(404, '找不到候选');
          const current = ui && ['approval', 'apply', 'preview', undefined].includes(action) ? await currentSectionTarget(saved) : null;
          const candidate = candidateWithLocks(currentSectionCandidate(saved, current));
          if (!action && method === 'GET') return await result({...candidate, approvalRequested: requests.has(id)});
          if (action === 'request-apply' && method === 'POST') {
            requests.set(id, Date.now());
            emit({type: 'approval-requested', candidateId: id, projectId: candidate.projectId});
            return await result({candidateId: id, status: 'awaiting_approval'});
          }
          if (action === 'approval' && method === 'POST') {
            desktopOnly();
            const input = await jsonBody(request);
            if (input.confirmed !== true) throw error(403, '请在界面确认应用此候选', 'approval_required');
            if (!ai.candidate(id)) throw error(404, '找不到候选');
            if (candidate.batchId && candidate.baseRevision !== input.baseRevision) {
              throw error(409, '当前项目版本已变化，请重新核对此章节的候选', 'conflict');
            }
            const approvedRemovals = input.confirmProtectedRemovals === true && Boolean(candidate.protectedRemovals);
            if (candidate.protectedRemovals && !approvedRemovals) {
              throw error(422, '请先核对并确认删除原有数字或行内公式', 'PROTECTED_REMOVAL_CONFIRMATION');
            }
            const now = Date.now();
            for (const [key, grant] of approvals) if (grant.expiresAt <= now || grant.id === id) approvals.delete(key);
            const approvalToken = randomBytes(24).toString('hex');
            const expiresAt = now + 60000;
            approvals.set(approvalToken, {id, expiresAt, hash: candidate.target.hash, revision: candidate.baseRevision, approvedRemovals});
            return await result({approvalToken, expiresAt});
          }
          if (action === 'apply' && method === 'POST') {
            desktopOnly();
            const input = await jsonBody(request);
            if (!ai.candidate(id)) throw error(404, '找不到候选');
            if (applyingCandidates.has(id)) throw error(409, '此候选正在应用', 'CANDIDATE_IN_USE');
            const grant = approvals.get(input.approvalToken);
            if (!grant || grant.id !== id || grant.revision !== candidate.baseRevision ||
                grant.hash !== candidate.target.hash || grant.expiresAt < Date.now()) {
              throw error(403, '请在界面确认应用此候选', 'approval_required');
            }
            approvals.delete(input.approvalToken);
            const allowProtectedRemovals = grant.approvedRemovals && Boolean(candidate.protectedRemovals);
            if (!candidate.valid && !allowProtectedRemovals) throw error(422, candidate.validationWarnings.join('；'), 'protected_content');
            applyingCandidates.add(id);
            try {
              const change = {target: candidate.target, replacement: candidate.replacementLatex, allowProtectedRemovals};
              let metadata = candidate;
              if (allowProtectedRemovals) {
                const preview = await projects.preview(candidate.projectId, {...change, keepPreview: false});
                if (preview.status !== 'ok') throw error(422, '候选的隔离编译失败，正式稿件未写入', 'CANDIDATE_PREVIEW_FAILED', preview);
                metadata = candidateWithLocks(candidate);
                if (!metadata.protectedRemovals) throw error(422, metadata.validationWarnings.join('；'), 'protected_content');
                metadata = {...metadata, approvedProtectedRemovals: metadata.protectedRemovals};
              }
              const applied = await projects.apply(candidate.projectId, {...change, metadata});
              requests.delete(id);
              emit({type: 'applied', candidateId: id, projectId: candidate.projectId, status: applied.compile?.status});
              return await result(applied);
            } finally {
              applyingCandidates.delete(id);
            }
          }
          if (action === 'preview' && method === 'POST') {
            desktopOnly();
            if (!candidate.valid && !candidate.protectedRemovals) throw error(422, candidate.validationWarnings.join('；'), 'protected_content');
            const preview = await projects.preview(candidate.projectId, {target: candidate.target, replacement: candidate.replacementLatex,
              allowProtectedRemovals: Boolean(candidate.protectedRemovals)});
            if (!ai.candidate(id)) throw error(404, '找不到候选');
            if (preview.previewId) previews.set(id, preview.previewId);
            return await result(preview);
          }
          if (action === 'preview' && method === 'GET') {
            desktopOnly();
            const key = previews.get(id);
            if (!key) throw error(404, '候选尚无编译预览');
            return await sendFile(response, await projects.previewPdf(candidate.projectId, key), {method});
          }
        }
      }

      if (resource === 'knowledge') {
        if (!id && method === 'GET') return await result(knowledge.search(query.get('q') || ''));
        if (id === 'search' && method === 'POST') {
          const input = await jsonBody(request);
          if (input.mode === 'hybrid') return await result(knowledge.searchHybrid(input.query, input.limit));
          return await result(knowledge.search(input.query, input.limit));
        }
        if (id === 'embedding' && method === 'GET') return await result(knowledge.embeddingStatus());
        if (id === 'import' && method === 'POST') {
          desktopOnly();
          return await result(knowledge.importBytes(query.get('name') || '', await body(request, maxUpload)));
        }
        if (id && !action && method === 'GET') {
          const excerpt = knowledgeExcerpt(id, integer(query, 'page'), integer(query, 'chunkId'));
          const cached = excerpt.excerptEn ? ai.cachedTranslation({text: excerpt.excerptEn}) : null;
          return await result({...excerpt, excerptZh: cached?.translation || ''});
        }
        if (id && action === 'document' && method === 'GET') {
          return await sendFile(response, knowledge.document(id), {method});
        }
        if (id && action === 'translation' && method === 'POST') {
          desktopOnly();
          const input = await jsonBody(request);
          const excerpt = knowledgeExcerpt(id, input.page, input.chunkId);
          if (!excerpt?.excerptEn) throw error(404, '此页无可翻译摘录');
          return await result(ai.translate({text: excerpt.excerptEn, providerId: input.providerId, allowRemote: input.allowRemote === true}));
        }
      }
      throw error(404, '接口不存在', 'not_found');
    } catch (failure) {
      if (response.headersSent) return response.destroy();
      const status = Number.isInteger(failure.status) ? failure.status : 500;
      json(response, status, {
        error: {
          code: failure.code || 'internal_error',
          message: status < 500 || failure.status ? failure.message : '本地服务操作失败',
          details: failure.details,
        },
      });
      if (!failure.status && process.env.PAPERSTUDIO_DEBUG === '1') console.error(failure.stack);
    }
  });
  server.requestTimeout = 180000;
  server.headersTimeout = 15000;
  inbox.start();
  server.on('close', async () => {
    liveStopped = true;
    clearInterval(liveTimer);
    for (const client of subscribers) client.end();
    pretranslation.close();
    reviewJobs.close();
    reviewPeerLibrary.close();
    await inbox.stop();
    ai.close?.();
    await antigravity.close();
    knowledge.close?.();
    profiles.close();
    projectLibrary.close();
  });
  server.once('close', ipad.stop);
  return {server, sessionToken, projects, ai, knowledge};
}

function openAPI(origin) {
  const paths = {
    '/projects': ['get'], '/projects/import': ['post'], '/projects/import-zip': ['post'], '/projects/import-pdf': ['post'],
    '/project-library': ['get'], '/project-library/folders': ['post'], '/project-library/folders/{id}': ['put'], '/project-library/placements': ['put'],
    '/projects/create': ['post'], '/projects/example': ['post'], '/projects/showcase': ['post'],
    '/projects/{id}': ['get'], '/projects/{id}/files': ['get'], '/projects/{id}/file': ['get', 'put'],
    '/projects/{id}/structure': ['get'], '/projects/{id}/blocks': ['get'], '/projects/{id}/context': ['get'],
    '/projects/{id}/pdf': ['get'], '/projects/{id}/history': ['get', 'post'], '/projects/{id}/profile': ['get', 'put'],
    '/projects/{id}/history/{version}': ['get'], '/projects/{id}/history/{version}/restore': ['post'],
    '/projects/{id}/sync/forward': ['get'], '/projects/{id}/sync/reverse': ['post'],
    '/projects/{id}/pretranslation': ['get', 'post'], '/projects/{id}/pretranslation/pause': ['post'],
    '/blocks/{id}': ['get'], '/blocks/{id}/translation': ['get'], '/candidates': ['get', 'post'],
    '/candidates/{id}': ['get', 'delete'], '/candidates/{id}/request-apply': ['post'],
    '/knowledge': ['get'], '/knowledge/import': ['post'], '/knowledge/search': ['post'], '/knowledge/embedding': ['get'],
    '/knowledge/{id}': ['get'], '/knowledge/{id}/translation': ['post'], '/knowledge/{id}/document': ['get'],
    '/providers': ['get'], '/providers/{id}': ['put', 'delete'], '/providers/{id}/models': ['get'], '/providers/{id}/test': ['post'], '/glossary': ['get', 'put'],
    '/antigravity': ['get'], '/antigravity/login': ['post'], '/antigravity/check': ['post'],
    '/jobs': ['get'], '/jobs/{id}': ['get'], '/jobs/{id}/cancel': ['post'], '/jobs/{id}/retry': ['post'],
    '/events': ['get'], '/targets/preview': ['post'], '/exchange/tasks': ['post'], '/tables/layouts': ['post'],
    '/gemini/desktop/open': ['post'],
    '/figures/data': ['post'], '/figures/render': ['post'], '/figures/export': ['post'],
    '/projects/{id}/compile': ['post'], '/projects/{id}/live': ['put'], '/translations': ['post'], '/rewrite-jobs': ['post'], '/reviews': ['get', 'post'],
    '/reviews/history': ['get'], '/reviews/{reviewId}': ['get', 'delete'], '/reviews/{reviewId}/peer-conclusion': ['post'],
    '/review-jobs': ['get', 'post'], '/review-jobs/{id}': ['get'],
    '/review-baselines': ['get'], '/review-baselines/search': ['post'], '/review-baselines/peers': ['get', 'put'],
    '/external-injections': ['post'],
    '/candidates/{id}/preview': ['post', 'get'], '/candidates/{id}/approval': ['post'], '/candidates/{id}/apply': ['post'],
    '/openapi.json': ['get'], '/contracts.schema.json': ['get'],
  };
  const readWrite = new Set(['/projects/{id}/file', '/projects/{id}/history', '/candidates/{id}']);
  const desktop = /^\/(?:figures\/|tables\/|targets\/|exchange\/|gemini\/desktop\/open$|antigravity(?:\/|$)|providers(?:\/|$)|glossary$|translations$|rewrite-jobs$|reviews(?:\/|$)|review-baselines(?:\/|$)|external-injections$|projects\/(?:import(?:-zip|-pdf)?|create|example|showcase)$|projects\/\{id\}\/(?:compile|live|profile|pretranslation(?:\/pause)?|history\/\{version\}\/restore)$|knowledge\/(?:import|\{id\}\/translation)$|jobs\/\{id\}\/(?:cancel|retry)$|candidates\/\{id\}\/(?:preview|approval|apply)$)/;
  return {
    openapi: '3.1.0', info: {title: 'PaperStudio Local API', version: '0.1.0'},
    servers: [{url: origin + '/api/v1'}], security: [{bearerAuth: []}],
    components: {securitySchemes: {bearerAuth: {type: 'http', scheme: 'bearer'}}},
    paths: Object.fromEntries(Object.entries(paths).map(([route, methods]) => [route,
      Object.fromEntries(methods.map(method => [method, {
        parameters: [
          ...[...route.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({name, in: 'path', required: true, schema: {type: 'string'}})),
          ...(route.startsWith('/reviews') && method !== 'post'
            ? [{name: 'projectId', in: 'query', required: true, schema: {type: 'string'}}] : []),
          ...(route === '/review-baselines' ? ['projectId', 'buildId'].map(name =>
            ({name, in: 'query', required: true, schema: {type: 'string'}})) : []),
          ...(route === '/review-baselines/peers' ? [{name: 'projectId', in: 'query', required: true, schema: {type: 'string'}}] : []),
          ...(route === '/reviews/{reviewId}' && method === 'delete'
            ? [{name: 'reportId', in: 'query', required: false, schema: {type: 'string'}}] : []),
        ],
        'x-desktop-only': /^\/review-jobs(?:\/|$)/.test(route) || route.startsWith('/project-library') || desktop.test(route) || readWrite.has(route) && method !== 'get',
        ...(route === '/candidates' && method === 'post' ? {
          requestBody: {required: true, content: {'application/json': {schema: {$ref: './contracts.schema.json#/$defs/proposal'}}}},
        } : {}),
        ...(method === 'delete' && ['/candidates/{id}', '/reviews/{reviewId}'].includes(route) ? {
          requestBody: {required: true, content: {'application/json': {schema: {
            type: 'object', required: ['confirmed'], properties: {confirmed: {const: true}},
          }}}},
        } : {}),
        responses: {'200': {description: 'Success'}, '401': {description: 'Invalid bearer token'}, '403': {description: 'Permission denied'}},
      }])),
    ])),
  };
}

function openDesktop(url, dataDir, managed = false) {
  const candidates = process.platform === 'win32' ? [
    process.env.PAPERSTUDIO_BROWSER,
    process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'Microsoft/Edge/Application/msedge.exe'),
  ].filter(Boolean) : [process.env.PAPERSTUDIO_BROWSER].filter(Boolean);
  const browser = candidates.find(file => existsSync(file));
  if (!browser) {
    if (!managed) console.log(`未找到独立窗口浏览器，打开 ${url}`);
    return;
  }
  const child = spawn(browser, [`--app=${url}`, `--user-data-dir=${join(dataDir, 'browser-profile')}`, '--no-first-run', '--disable-background-networking', '--disable-background-mode', '--disable-sync', '--window-size=1440,900'], {
    detached: !managed, stdio: 'ignore',
  });
  if (!managed) {
    child.on('error', () => console.log(`无法打开桌面窗口，打开 ${url}`));
  }
  child.unref();
  return child;
}

function openManagedDesktop(server, url, dataDir) {
  let windows = 0;
  let started = false;
  let retried = false;
  let timer;
  function stop(message) {
    clearTimeout(timer);
    if (message) {
      console.error(message);
      process.exitCode = 1;
    }
    server.close();
    server.closeAllConnections();
  }
  server.on('desktop-window', response => {
    clearTimeout(timer);
    started = true;
    windows++;
    response.once('close', () => {
      if (--windows === 0 && server.listening) timer = setTimeout(stop, 1400);
    });
  });
  function launchBrowser() {
    if (started || !server.listening) return;
    const browser = openDesktop(url, dataDir, true);
    if (!browser) return stop('找不到 Edge 或 Chrome。可用 PAPERSTUDIO_BROWSER 指定浏览器路径。');
    browser.once('error', () => stop('无法启动桌面浏览器。请检查 Edge 或 Chrome。'));
    const startupTimeout = '桌面窗口未能连接。请检查 Edge 或 Chrome 是否可以打开本地页面。';
    timer = setTimeout(() => {
      if (!retried && (browser.exitCode !== null || browser.signalCode !== null)) {
        retried = true;
        launchBrowser();
      } else stop(startupTimeout);
    }, 12000);
    // Chromium can hand the window to an existing process and exit immediately.
    // Wait for the authenticated window connection even if the bootstrap has exited.
    browser.once('exit', code => {
      if (!code || started || retried || !server.listening) return;
      retried = true;
      clearTimeout(timer);
      timer = setTimeout(launchBrowser, 400);
    });
  }
  server.once('close', () => clearTimeout(timer));
  launchBrowser();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dataDir = resolve(process.env.PAPERSTUDIO_DATA_DIR || join(root, '.paperstudio'));
  const port = Number(process.env.PAPERSTUDIO_PORT || 17890);
  const managed = process.argv.includes('--managed-desktop');
  const {server, sessionToken} = await createStudioServer({dataDir, agentToken: process.env.PAPERSTUDIO_AGENT_TOKEN || ''});
  let retries = 0;
  const bind = () => server.listen(port, '127.0.0.1');
  server.on('error', failure => {
    if (managed && failure.code === 'EADDRINUSE' && retries++ < 8) {
      setTimeout(bind, 250);
      return;
    }
    const message = failure.code === 'EADDRINUSE' ? `端口 ${port} 仍被占用` : failure.code || failure.message;
    console.error(`PaperStudio 启动失败 · ${message}`);
    process.exitCode = 1;
  });
  server.once('listening', () => {
    const url = `http://127.0.0.1:${server.address().port}/#session=${sessionToken}`;
    if (managed) openManagedDesktop(server, url + '&desktop=1', dataDir);
    else if (process.argv.includes('--desktop')) openDesktop(url, dataDir);
    else console.log(url);
    console.log(`PaperStudio 数据目录 · ${dataDir}`);
  });
  bind();
}
