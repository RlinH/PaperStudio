import { api } from '/client.mjs';
import { LatexEditor } from '/editor.mjs';
import { PdfReader, validateReviewPdf } from '/pdf.mjs';
import { setupInspector } from '/inspector.mjs';
import { setupKnowledge } from '/knowledge.mjs';
import { refreshProviders, setupProviderDialog } from '/providers.mjs';
import { setupTranslation } from '/translation.mjs';
import { setupPretranslation } from '/pretranslation.mjs';
import { openProjectSettings } from '/project-settings.mjs';
import { projectLibraryPanel } from '/project-library-ui.mjs';
import { openChartDialog } from '/figures.mjs';
import { openGeminiHandoff } from '/gemini-handoff.mjs';
import { buildRewritePrompt, rewriteSectionTitle } from '/rewrite-prompt.mjs';
import { setupReview } from '/review-ui.mjs';
import { setupReviewPeerWorkspace } from '/review-peer-ui.mjs';
import { setupReviewBaselines } from '/review-baseline-ui.mjs';
import { setupBatchReviews } from '/review-batch-ui.mjs';
import { setupReviewJobs } from '/review-jobs-ui.mjs';
import {
  byId, button, checkbox, closeDialog, confirmAction, diff, element, field, formatDuration, formatTime,
  icon, icons, initDialogs, input, listen, select, toast, visible, workspace,
} from '/ui.mjs';

const state = { project: null, target: null, versions: [], mode: 'pdf', workflow: 'modify', dirty: false, load: 0, sync: 0, compile: null, restoring: false };
const projectUrl = id => `/projects/${encodeURIComponent(id)}`;
const currentProject = () => state.project;
document.getElementById('ipadBtn').onclick = async () => {
  try { await (await import('./ipad-dialog.mjs')).openIPad(currentProject()); }
  catch (e) { toast(e.message, true); }
};
const currentTarget = () => state.target;
const reviewing = () => state.workflow === 'review';
const pdfReviewProject = () => state.project?.kind === 'pdf';
const supportedSource = /\.(?:tex|bib|ltx|sty|cls|txt|md|csv|json|py|m|r)$/i;
const readonlyStatus = () => state.project?.build?.revision !== state.project?.revision;
const pdfScroll = byId('centerContent');
const paperThemes = new Set(['light', 'sepia', 'dark']);
const reader = new PdfReader({
  host: byId('pdfReader'), scrollHost: pdfScroll,
  sourceActions: () => !pdfReviewProject(),
  onSelect: hit => ensure(pdfSelection(hit)),
  onTranslate: hit => {
    if (readonlyStatus()) toast('PDF 来自较早的源码，重新编译后可查看对应译文。');
    else ensure(translations.open(hit.block, hit.anchor, hit));
  },
  onRewrite: hit => ensure(focusRewrite(hit)),
  onStatus: report => {
    if (report.error) toast(report.error.message || report.error, true);
    byId('pdfZoomLabel').textContent = report.pages
      ? `${report.page}/${report.pages} · ${report.zoom === 1 ? '适宽' : `${Math.round(report.zoom * 100)}%`}`
      : '适宽';
    const pageInput = byId('reviewPageInput');
    if (pageInput && reader.id === state.project?.id && report.page && document.activeElement !== pageInput) {
      pageInput.value = report.page;
    }
  },
});
const reviewPeer = setupReviewPeerWorkspace({manuscript: pdfScroll});
let editor;
let editorFile;
const getEditor = () => editor ??= new LatexEditor(byId('latexCodeView'), {
  onChange: text => {
    if (!editorFile) return;
    state.dirty = editorFile.text.replace(/\r\n/g, '\n') !== text.replace(/\r\n/g, '\n');
    renderEditorStatus();
    inspector.renderFooter();
  },
  onForward: location => ensure(jumpToPdf(location)),
  onSave: () => ensure(saveSource()),
});

function ensure(promise) {
  return Promise.resolve(promise).catch(error => toast(error.message, true));
}

function titleFor(block) {
  return block.title || block.section || block.file;
}

function showCompile(report, title = '本地 LaTeX 编译日志') {
  const details = element('div', 'space-y-3');
  const status = report?.status === 'ok' ? '编译成功' : report?.status === 'stale' ? '编译期间源码发生变化' : '编译失败';
  details.append(element('p', 'studio-note', [status, formatDuration(report?.durationMs)].filter(Boolean).join(' · ')));
  for (const item of report?.diagnostics ?? []) {
    const line = element('div', 'studio-row');
    line.append(element('p', 'studio-error studio-prose select-text', item.message || item.error || String(item)));
    if (item.file && item.line) line.append(button(
      `${item.file}:${item.line}`, async () => {
        closeDialog('workspaceModal');
        await revealSource({file: item.file, line: item.line, column: 1});
      }, 'text-button shrink-0',
    ));
    details.append(line);
  }
  details.append(element('pre', 'studio-prose p-3 rounded-xl bg-[#1E1E22] text-[#E5E5EA] select-text max-h-[55vh] overflow-auto', report?.log || '暂无编译日志'));
  workspace(title, details, { wide: true });
}

function pdfPreview() {
  const host = element('div', 'max-w-[760px] w-full mx-auto');
  const scroller = element('div', 'studio-preview max-h-[69vh] p-3 overflow-auto bg-[#EFEFF2] rounded-xl');
  scroller.append(host);
  const preview = new PdfReader({ host, scrollHost: scroller, onStatus: ({ error }) => {
    if (error) toast(error.message || error, true);
  } });
  const dispose = () => {
    preview.clear();
    preview.observer.disconnect();
    preview.resizer.disconnect();
  };
  const load = async (path, page = 1) => {
    await preview.load({id: path, revision: 'preview', url: path}, url => api(url, {raw: true}));
    if (page > 1) preview.jump({page});
  };
  return {scroller, load, dispose, locate: (quote, page) => preview.locateReviewEvidence(quote, page)};
}

async function showPdf(title, path, page = 1, quote) {
  const preview = pdfPreview();
  workspace(title, preview.scroller, {wide: true, onClose: preview.dispose});
  await preview.load(path, page);
  if (quote) await preview.locate(quote, page);
}

async function showPdfPair(candidates) {
  const comparison = element('div', 'grid grid-cols-2 gap-3');
  let closed = false;
  const panels = candidates.map(candidate => {
    const preview = pdfPreview();
    const column = element('section', 'min-w-0 space-y-2');
    const status = element('p', 'studio-note', '正在隔离编译…');
    column.append(element('strong', '', candidate.model), status, preview.scroller);
    comparison.append(column);
    return {preview, status, candidate};
  });
  workspace('表格 PDF 并排对比', comparison, {wide: true, onClose: () => {
    closed = true;
    for (const item of panels) item.preview.dispose();
  }});
  await Promise.all(panels.map(async ({preview, status, candidate}) => {
    const path = `/candidates/${encodeURIComponent(candidate.id)}/preview`;
    try {
      const result = await api(path, {method: 'POST', body: {}});
      if (closed) return;
      status.textContent = result.status === 'ok' ? `本地编译 ${formatDuration(result.durationMs)}` : '编译失败';
      if (result.status === 'ok') await preview.load(path);
      else preview.scroller.append(element('pre', 'studio-prose', result.log));
    } catch (error) {
      status.textContent = error.message;
    }
  }));
}

const openSettings = setupProviderDialog(() => {
  inspector.renderAgents();
  ensure(pretranslation.sync());
});
const knowledge = setupKnowledge({
  getProject: currentProject, showPdf,
  reviewEvidence: excerpt => reviewing() && reviewPeer.open({
    paperId: excerpt.id, file: excerpt.file, title: excerpt.title, page: excerpt.page, quote: excerpt.excerptEn,
  }),
});
const pretranslation = setupPretranslation({getProject: currentProject, openSettings});
const translations = setupTranslation({ getProject: currentProject, getTarget: currentTarget, openSettings, onRewrite: focusRewrite, pretranslation });
const inspector = setupInspector({
  getProject: currentProject, getTarget: currentTarget, getReferences: knowledge.references,
  canInject: () => !reviewing() && !state.dirty && !state.compile && !state.restoring,
  canApply: () => !reviewing() && !state.dirty && !state.compile && !state.restoring && !inspector.getRewriteTarget()?.uncertain,
  onApplied: async result => {
    await refreshProject();
    await refreshHistory();
    if (result.compile?.status === 'ok') toast('已应用候选，保存历史并重新编译 PDF');
    else showCompile(result.compile);
  },
  showCompile, showPdf, showPdfPair, openSettings,
});

async function openReviewEvidence(quote, page, location, stillSelected = () => true) {
  if (!reviewing() || readonlyStatus()) return null;
  const target = state.project;
  reviewPeer.showManuscript();
  if (state.mode === 'latex') changeMode('pdf');
  await new Promise(resolve => requestAnimationFrame(resolve));
  const stillOpen = () => stillSelected() && target?.id === state.project?.id && target?.revision === state.project?.revision && reviewing();
  if (!stillOpen()) return null;
  const matched = await reader.locateReviewEvidence(quote, page);
  if (matched || !stillOpen() || !location?.file || !location.line || target?.build?.prebuilt) return matched;
  const params = new URLSearchParams({file: location.file, line: location.line, column: 1});
  const [mapped] = await api(`${projectUrl(target.id)}/sync/forward?${params}`);
  if (!mapped || !stillOpen()) return null;
  reader.jump({...mapped, center: true});
  return mapped.page;
}

const reviewBaselines = setupReviewBaselines({
  getProject: currentProject,
  onPeer: evidence => reviewPeer.open(evidence),
  onManuscript: async item => {
    const project = currentProject();
    const matched = await openReviewEvidence(item.quote, item.page);
    if (!matched && currentProject()?.id === project?.id && currentProject()?.build?.id === project?.build?.id && reviewing() && !readonlyStatus()) {
      reader.jump({page: item.page});
    }
  },
  onSelection: count => {
    renderReviewLibrary();
    const include = byId('reviewIncludePeers');
    if (count) include.checked = true;
    include.dispatchEvent(new Event('change'));
  },
});

const reviewJobs = setupReviewJobs({
  getProject: currentProject,
  onProgress: () => queueMicrotask(() => review.updateJobStatus()),
  onProjectResults: item => review.jobResults(item.projectId, item.reviewId),
  openProject: async item => {
    if (currentProject()?.id !== item.projectId) await openProject(item.projectId);
    if (currentProject()?.id !== item.projectId) return;
    setWorkflow('review');
    await review.jobResults(item.projectId, item.reviewId, {open:true});
  },
});

const reviewBatch = setupBatchReviews({
  getPeerSelection: reviewBaselines.loadSelection,
  submitReviewJob: reviewJobs.start,
  openSettings,
  isQueued: reviewJobs.isRunning,
  isDirty: id => id === currentProject()?.id && (state.dirty || Boolean(state.compile) || state.restoring || inspector.isApplying()),
});

let reviewSetupProject;
let reviewSetupChanged = false;

const review = setupReview({
  getProject: currentProject, getTarget: currentTarget, selectedModels: inspector.selectedModels, openSettings,
  getPeerSelection: reviewBaselines.selection,
  loadPeerSelection: reviewBaselines.loadSelection,
  startReviewJob: reviewJobs.start,
  isReviewJobPending: reviewJobs.isRunning,
  isDirty: () => state.dirty || Boolean(state.compile) || state.restoring || inspector.isApplying(),
  onOutline: renderOutline,
  onSavedReport: opened => setReviewSetup(!opened, {automatic:true}),
  onEvidence: openReviewEvidence,
  onEvidencePage: page => reviewing() && !readonlyStatus() && reader.jump({page}),
  onPeerEvidence: evidence => reviewPeer.open(evidence),
  onClearEvidence: () => {
    reader.clearReviewEvidence();
    reviewPeer.reset();
  },
  onEdit: (issue, report) => {
    const project = state.project;
    if (!reviewing() || state.dirty || state.compile || state.restoring || project?.id !== report.projectId ||
        project.revision !== report.revision || project.build?.id !== report.buildId) throw new Error('请核对当前版本后再带入修改。');
    const block = project.blocks.find(item => item.id === issue.blockId);
    if (!['paragraph', 'abstract'].includes(block?.type)) throw new Error('请在 PDF 中核对并选择要修改的段落。');
    setWorkflow('modify');
    state.sync++;
    choose(block, {source: 'review'});
    const prompt = byId('agentPromptInput');
    prompt.value = [prompt.value.trim(), '审稿意见 · ' + issue.title + '\n修改要求 · ' + issue.suggestion].filter(Boolean).join('\n\n');
    return focusRewrite();
  },
});

function setReviewSetup(expanded, {automatic = false} = {}) {
  const projectId = currentProject()?.id;
  if (reviewSetupProject !== projectId) {
    reviewSetupProject = projectId;
    reviewSetupChanged = false;
  }
  if (automatic && reviewSetupChanged) return;
  const dispatch = byId('inspectorDispatch');
  const confirmation = byId('reviewConfirmation');
  if (!expanded && confirmation && !confirmation.classList.contains('hidden')) {
    if (!automatic) byId('reviewConfirmBtn')?.focus();
    return;
  }
  if (!expanded && automatic && dispatch.contains(document.activeElement)) return;
  if (!automatic) reviewSetupChanged = true;
  byId('paperWorkspace').toggleAttribute('data-review-setup-collapsed', !expanded);
  const toggle = byId('toggleReviewSetupBtn');
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.textContent = expanded ? '收起审稿设置' : '展开审稿设置';
}

listen('toggleReviewSetupBtn', 'click', () => setReviewSetup(byId('paperWorkspace').hasAttribute('data-review-setup-collapsed')));

function setWorkflow(mode) {
  const wasReviewing = reviewing();
  state.workflow = pdfReviewProject() ? 'review' : mode;
  const active = reviewing();
  if (active && !wasReviewing && state.mode !== 'pdf') changeMode('pdf');
  byId('paperWorkspace').dataset.workflow = state.workflow;
  document.documentElement.dataset.workflow = state.workflow;
  visible(byId('reviewRail'), active);
  visible(byId('paperThemeSelect'), active);
  visible(byId('peerLibraryPanel'), !active);
  visible(byId('reviewLibraryPanel'), active);
  byId('leftResize').hidden = !active && byId('leftSidebar').classList.contains('hidden');
  reviewPeer.setActive(active);
  if (active !== wasReviewing) {
    setReviewDrawer(null);
    reader.refreshPaper();
  }
  for (const id of ['rewriteInspectorHeading', 'rewriteSelectionSummary', 'rewriteScopeSelect',
    'rewritePromptControls', 'diffCardsContainer', 'rewriteInspectorFooter']) visible(byId(id), !active);
  for (const id of ['reviewInspectorHeading', 'reviewControls', 'reviewResults']) visible(byId(id), active);
  for (const [id, pressed] of [['modeModifyBtn', !active], ['modeReviewBtn', active]]) {
    const tab = byId(id);
    tab.classList.toggle('active', pressed);
    tab.setAttribute('aria-pressed', String(pressed));
  }
  if (active && byId('rightInspector').classList.contains('hidden')) toggleSidebar('right');
  if (!active) reader.clearReviewEvidence();
  reader.select(active ? undefined : state.target?.block.id);
  editor?.setReadOnly(active);
  renderHeader();
  renderOutline();
  inspector.renderFooter();
  ensure(review.setActive(active));
}

listen('modeModifyBtn', 'click', () => setWorkflow('modify'));
listen('modeReviewBtn', 'click', () => setWorkflow('review'));

function setPaperTheme(theme) {
  const chosen = paperThemes.has(theme) ? theme : 'light';
  document.documentElement.dataset.paperTheme = chosen;
  for (const button of byId('paperThemeSelect').querySelectorAll('[data-paper-theme-control]')) {
    const selected = button.dataset.paperThemeControl === chosen;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  }
  reader.refreshPaper();
  reviewPeer.refreshPaper?.();
}

setPaperTheme(localStorage.getItem('paperstudio.paperTheme'));
for (const button of byId('paperThemeSelect').querySelectorAll('[data-paper-theme-control]')) {
  listen(button, 'click', () => {
    const theme = button.dataset.paperThemeControl;
    localStorage.setItem('paperstudio.paperTheme', theme);
    setPaperTheme(theme);
  });
}

listen('geminiDesktopBtn', 'click', () => openGeminiHandoff({
  getTarget: () => {
    if (readonlyStatus() || state.dirty || state.compile || state.restoring) return null;
    return inspector.getRewriteTarget();
  },
  onImported: async candidate => {
    await inspector.refresh({force: true});
    const dialogOpen = ['workspaceModal', 'apiModal', 'kbModal'].some(id => !byId(id).classList.contains('hidden'));
    if (!dialogOpen && state.project?.id === candidate.projectId && state.project.revision === candidate.baseRevision) {
      inspector.compare(candidate.id);
    }
  },
}));

function statusText(text, tone) {
  const toolbar = byId('compileStatusText');
  const colors = { success: ['text-emerald-600', 'bg-emerald-500'], warning: ['text-amber-600', 'bg-amber-500'], failure: ['text-red-600', 'bg-red-500'], neutral: ['text-neutral-500', 'bg-neutral-400'] };
  const [foreground, background] = colors[tone];
  const classes = Object.values(colors).map(row => row[0]);
  toolbar.classList.remove(...classes);
  toolbar.classList.add(foreground);
  toolbar.replaceChildren(element('span', `w-1.5 h-1.5 rounded-full shrink-0 ${background}`), element('span', 'truncate', text));
}

function renderHeader() {
  const project = state.project;
  reviewBaselines.refresh();
  reviewJobs.refreshView();
  const pdfReview = pdfReviewProject();
  const label = byId('openProjectsBtn');
  label.textContent = (pdfReview ? project.filename : project?.main) || '打开项目';
  label.title = [pdfReview ? project.filename : project?.root, '打开项目与文件'].filter(Boolean).join('\n');
  byId('projectTypeIcon').textContent = pdfReview ? 'PDF' : 'TeX';
  byId('outlineHeading').textContent = reviewing() ? '拆解核心主张' : '论文大纲 Outline';
  for (const id of ['modeModifyBtn', 'modeSplitBtn', 'modeLatexBtn', 'recompileBtn', 'globalBilingualBtn',
    'translationToolbar', 'activeBlockIndicator']) visible(byId(id), !pdfReview);
  visible(byId('sourceHistoryPanel'), !reviewing());
  byId('recompileBtn').disabled = !project || Boolean(state.compile) || reviewing() && state.dirty;
  byId('globalBilingualBtn').disabled = !project;
  byId('pdfPanBtn').disabled = !project?.build || state.mode === 'latex';
  for (const tab of document.querySelectorAll('[data-mode]')) tab.disabled = !project && tab.dataset.mode !== 'pdf';
  const compileReport = project?.lastCompile;
  if (state.compile?.projectId === project?.id && state.compile) statusText('本地编译中…', 'warning');
  else if (!project) statusText('尚未打开项目', 'neutral');
  else if (compileReport?.status === 'failed') statusText(project.build ? '编译失败 · 保留上次 PDF' : '编译失败 · 查看日志', 'failure');
  else if (project.build && readonlyStatus()) statusText('源码已更新 · PDF 待编译', 'warning');
  else if (project.build) statusText(pdfReview ? '本地 PDF · 审稿项目' :
    project.build.prebuilt ? '已加载示例 PDF' : `本地 PDF 已渲染 · ${formatDuration(project.build.durationMs)}`, 'success');
  else statusText('尚无本地 PDF', 'neutral');
  byId('compileStatusText').classList.toggle('cursor-pointer', Boolean(compileReport));
  renderEditorStatus();
}

function renderEditorStatus() {
  byId('editorPath').textContent = editorFile ? `${editorFile.path}${state.dirty ? ' · 未保存' : ''}` : 'LaTeX 源码';
  byId('editorEngine').textContent = state.project ? `UTF-8 · ${state.project.engine}` : '';
  byId('editorSaveBtn').disabled = reviewing() || !state.dirty;
}

function renderOutline() {
  const summary = byId('outlineList');
  if (reviewing()) {
    const total = reader.id === state.project?.id ? reader.pages.length : 0;
    summary.replaceChildren();
    if (total) {
      const line = element('form', 'flex items-end gap-2 px-2');
      const page = input(String(reader.position()?.page || 1), 'number');
      page.id = 'reviewPageInput';
      page.required = true;
      page.min = '1';
      page.max = String(total);
      const jump = element('button', 'secondary-button shrink-0', '跳转');
      jump.type = 'submit';
      listen(line, 'submit', event => {
        event.preventDefault();
        reader.jump({page: page.valueAsNumber});
        page.blur();
      });
      line.append(field(`页码 · 共 ${total} 页`, page), jump);
      summary.append(line);
    }
    review.renderBrief(summary);
    return;
  }
  const rows = state.project?.blocks ?? [];
  const display = rows.filter(block => ['section', 'abstract', 'table', 'figure', 'equation'].includes(block.type));
  const visibleRows = display.length ? display : rows.filter(block => block.type === 'paragraph');
  const selected = state.target?.block;
  let sectionNumber = 0;
  summary.replaceChildren(...visibleRows.map(block => {
    const active = selected?.id === block.id || selected?.sectionId === block.id;
    const role = {equation: '公式', table: '表格', figure: '图表'}[block.type];
    const name = block.type === 'section' && (block.rank ?? 2) === 2
      ? `${++sectionNumber}. ${titleFor(block)}` : role ? `${role} · ${titleFor(block)}` : titleFor(block);
    const choose = button('', () => navigateOutline(block), `w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between transition ${active ? 'bg-[#007AFF] text-white font-medium' : 'text-neutral-700 hover:bg-black/[0.05]'}`);
    if (block.type === 'section' && block.rank > 2) choose.style.paddingLeft = `${10 + (block.rank - 2) * 8}px`;
    choose.append(element('span', 'truncate', name));
    if (active) choose.append(element('span', 'w-1.5 h-1.5 rounded-full bg-white shrink-0'));
    return choose;
  }));
  if (!visibleRows.length) summary.append(element('p', 'text-[11px] text-neutral-400 px-2 py-2', state.project ? '暂无可识别的论文结构' : '打开项目后显示论文大纲'));
}

function renderSelection() {
  const target = state.target;
  const status = byId('activeBlockIndicator');
  status.textContent = target ? `已选：${titleFor(target.block)}${target.uncertain ? ' · 待核对' : ''}` : '未选择段落';
  status.title = target ? `${target.block.file}:${target.block.line}` : '';
  status.classList.toggle('text-amber-700', Boolean(target?.uncertain));
  visible(byId('verifyBlockBtn'), Boolean(target?.uncertain && !readonlyStatus()));
  reader.select(reviewing() ? undefined : target?.block.id);
  renderOutline();
  inspector.renderFooter();
}

function choose(block, options = {}, keepScope = false) {
  if (!block || !state.project) {
    state.target = null;
  } else {
    state.target = { ...options, projectId: state.project.id, revision: state.project.revision, block };
    if (!keepScope) inspector.setScope(['figure', 'table'].includes(block.type) && options.source !== 'pdf' ? 'artifact' : 'paragraph');
  }
  renderSelection();
  ensure(inspector.refresh({ force: true }));
}

async function loadPdf(project) {
  const pane = byId('pdfReader');
  reader.setBlocks(project?.build && project.build.revision === project.revision ? project.blocks : []);
  visible(pane, Boolean(project?.build));
  visible(byId('pdfEmpty'), !project?.build);
  visible(byId('emptyProjectActions'), !project);
  byId('pdfEmptyText').textContent = project ? '编译项目以打开本地 PDF' : '打开 LaTeX 项目或导入 PDF 开始阅读';
  if (!project?.build) {
    reader.clear();
    return;
  }
  const url = `${projectUrl(project.id)}/pdf?build=${encodeURIComponent(project.build.id)}`;
  await reader.load({ id: project.id, revision: project.build.revision, url }, path => api(path, { raw: true }));
  if (reviewing()) renderOutline();
}

async function refreshProject() {
  const id = state.project?.id;
  if (!id) return;
  const ticket = state.load;
  const next = await api(projectUrl(id));
  if (ticket !== state.load) return;
  const prior = state.project;
  const changed = prior.revision !== next.revision;
  state.project = next;
  if (changed) {
    const selected = state.target;
    const current = next.blocks.find(block => block.id === selected?.block.id);
    const keepSection = byId('rewriteScopeSelect').value === 'section';
    if (selected?.source === 'pdf') choose(current, {uncertain: true, source: 'pdf'}, keepSection);
    else choose(current || next.blocks.find(block => block.type === 'paragraph') || next.blocks[0], {}, keepSection);
    translations.close();
    if (editorFile && !state.dirty && next.files.find(file => file.path === editorFile.path)?.hash !== editorFile.hash) {
      if (next.files.some(file => file.path === editorFile.path)) await openSource(editorFile.path, false);
      else await openSource(next.main, false);
    }
  }
  renderHeader();
  if (changed || prior.build?.id !== next.build?.id) await loadPdf(next);
  if (changed || prior.build?.id !== next.build?.id || prior.live !== next.live) ensure(pretranslation.sync());
  ensure(review.sync());
  return { changed, before: prior, project: next };
}

function renderHistory() {
  byId('historyCountBadge').textContent = String(state.versions.length);
  const holder = byId('historyList');
  holder.replaceChildren(...state.versions.slice(0, 8).map((version, index) => {
    const row = element('article', 'px-2.5 py-2 rounded-xl bg-white/80 border border-black/[0.06] hover:border-[#007AFF]/40 transition');
    const head = element('div', 'studio-row');
    const versionLabel = element('span', 'text-[11px] font-semibold flex items-center gap-1.5');
    versionLabel.append(element('span', `w-2 h-2 rounded-full ${index ? 'bg-neutral-300' : 'bg-[#007AFF]'}`),
      document.createTextNode(version.revision?.slice(0, 8) || '版本'));
    head.append(versionLabel, element('time', 'text-[10px] text-neutral-400', formatTime(version.time)));
    row.append(head, element('p', 'text-[11px] text-neutral-600 mt-0.5 leading-snug', version.summary));
    const actions = element('div', 'mt-1.5 flex gap-2');
    actions.append(button('查看差异', () => inspectHistory(version), 'text-button'));
    if (index > 0 || version.revision !== state.project?.revision) actions.append(button('回滚到此版本', () => restoreVersion(version), 'text-button'));
    row.append(actions);
    return row;
  }));
  if (state.project) {
    const actions = element('div', 'flex items-center gap-3 px-2 py-1');
    actions.append(button('保存快照', namedSnapshot, 'text-button'));
    if (state.versions.length) actions.append(button('完整历史', historyDialog, 'text-button'));
    holder.append(actions);
  }
  if (!state.versions.length) holder.append(element('p', 'text-[11px] text-neutral-400 px-2 py-2', '暂无历史版本'));
}

async function refreshHistory() {
  const projectId = state.project?.id;
  if (!projectId || pdfReviewProject()) return;
  const versions = await api(`${projectUrl(projectId)}/history`);
  if (state.project?.id !== projectId) return;
  state.versions = versions;
  renderHistory();
}

async function namedSnapshot() {
  const projectId = state.project?.id;
  if (!projectId) return;
  if (state.dirty) throw new Error('保存源码后再创建历史快照。');
  const name = input('', 'text', '版本名称');
  if (!await confirmAction('命名历史快照', '保存当前磁盘上的项目源码。', '保存快照', name)) return;
  if (!name.value.trim()) throw new Error('请填写版本名称。');
  await api(`${projectUrl(projectId)}/history`, { method: 'POST', body: { summary: name.value.trim() } });
  await refreshHistory();
  toast('已保存历史快照');
}

function historyDialog() {
  const contents = element('div', 'space-y-2');
  if (!state.versions.length) contents.append(element('p', 'studio-note', '暂无历史版本'));
  for (const version of state.versions) {
    const row = element('div', 'apple-card p-3 studio-row');
    const summary = element('div', 'space-y-1');
    summary.append(element('p', 'font-semibold', version.summary), element('p', 'studio-note', formatTime(version.time)));
    const actions = element('div', 'flex gap-2 shrink-0');
    actions.append(button('查看差异', () => inspectHistory(version), 'text-button'), button('恢复', () => restoreVersion(version), 'text-button'));
    row.append(summary, actions);
    contents.append(row);
  }
  workspace('历史版本与变动', contents);
}

async function inspectHistory(version) {
  const project = state.project;
  if (!project) return;
  const details = await api(`${projectUrl(project.id)}/history/${encodeURIComponent(version.id)}`);
  const box = element('div', 'space-y-3');
  box.append(element('p', 'studio-note', `${details.summary || version.summary} · ${formatTime(details.time || version.time)}`));
  for (const change of details.changes ?? []) {
    const card = element('section', 'apple-card p-3.5 space-y-2');
    card.append(element('h4', 'font-semibold', change.file), diff(change.before ?? '', change.after ?? ''));
    box.append(card);
  }
  if (!details.changes?.length) box.append(element('p', 'studio-note', '与当前源码没有差异'));
  box.append(button('回滚到此版本', () => restoreVersion(version), 'primary-button'));
  workspace('历史版本差异', box, { wide: true });
}

async function restoreVersion(version) {
  const project = state.project;
  if (!project || !version) return;
  if (reviewing()) throw new Error('切换到修改模式后可恢复版本。');
  if (state.dirty) throw new Error('请先保存编辑器中的修改。');
  if (!await confirmAction('恢复历史版本', `恢复「${version.summary}」的项目源码，保存当前版本并重新编译 PDF。`, '恢复并编译')) return;
  state.restoring = true;
  renderHeader();
  inspector.renderFooter();
  try {
    const result = await api(`${projectUrl(project.id)}/history/${encodeURIComponent(version.id)}/restore`, {
      method: 'POST', body: { expectedRevision: project.revision },
    });
    await refreshProject();
    await refreshHistory();
    if (result.compile?.status === 'ok') toast('已恢复选定版本并重新编译 PDF');
    else showCompile(result.compile);
  } finally {
    state.restoring = false;
    renderHeader();
    inspector.renderFooter();
  }
}

async function openProject(info, { autoCompile = false } = {}) {
  if (state.dirty && !await confirmAction('切换项目', '当前源码有未保存的修改。', '放弃未保存修改并切换')) return;
  const ticket = ++state.load;
  state.sync++;
  const projectId = typeof info === 'string' ? info : info.id;
  const next = await api(projectUrl(projectId));
  if (ticket !== state.load) return;
  if (state.project?.id !== next.id) {
    reviewPeer.reset();
    setReviewDrawer(null);
  }
  const wasPdfReview = pdfReviewProject();
  state.project = next;
  state.target = null;
  state.versions = [];
  editorFile = undefined;
  state.dirty = false;
  translations.close();
  knowledge.setProject(next.id);
  renderReviewLibrary();
  ensure(reviewBaselines.loadSelection(next.id).then(() => {
    if (currentProject()?.id === next.id) renderReviewLibrary();
  }));
  ensure(pretranslation.sync());
  localStorage.setItem('paperstudio.currentProject', next.id);
  closeDialog('workspaceModal');
  changeMode('pdf');
  setWorkflow(next.kind === 'pdf' ? 'review' : wasPdfReview ? 'modify' : state.workflow);
  choose(next.blocks.find(block => block.type === 'paragraph') || next.blocks[0]);
  await Promise.all([loadPdf(next), refreshHistory()]);
  ensure(review.sync());
  if (autoCompile && !next.build && !next.live) await compileProject();
}

async function compileProject({ save = true, modalOnFailure = true } = {}) {
  const project = state.project;
  if (!project || pdfReviewProject() || state.compile || state.restoring || inspector.isApplying()) return;
  if (reviewing() && state.dirty) throw new Error('切换到修改模式保存源码后再编译。');
  if (save && state.dirty) await saveSource({ compile: false });
  const task = { projectId: project.id };
  state.compile = task;
  renderHeader();
  inspector.renderFooter();
  try {
    const report = await api(`${projectUrl(project.id)}/compile`, { method: 'POST', body: {} });
    if (state.project?.id === project.id) {
      await refreshProject();
      if (report.status === 'ok') toast('已编译本地 PDF');
      else if (modalOnFailure) showCompile(report);
    }
  } finally {
    if (state.compile === task) state.compile = null;
    renderHeader();
    inspector.renderFooter();
    ensure(review.sync());
  }
}

async function openSource(path, discard = true) {
  const project = state.project;
  if (!project || pdfReviewProject()) return false;
  if (state.dirty && editorFile?.path !== path) {
    if (!discard || !await confirmAction('切换源文件', '当前源码有未保存的修改。', '放弃修改并切换')) return false;
  }
  if (state.dirty && editorFile?.path === path) return true;
  const record = await api(`${projectUrl(project.id)}/file?path=${encodeURIComponent(path)}`);
  if (project.id !== state.project?.id) return false;
  editorFile = { ...record, projectId: project.id };
  state.dirty = false;
  const instance = getEditor();
  instance.setReadOnly(reviewing());
  await instance.setFile(editorFile);
  renderEditorStatus();
  return true;
}

async function saveSource({ compile = true } = {}) {
  const record = editorFile;
  if (!record || !state.dirty) return;
  if (reviewing()) throw new Error('切换到修改模式后可保存源码。');
  const text = getEditor().getValue();
  await api(`${projectUrl(record.projectId)}/file?path=${encodeURIComponent(record.path)}`, {
    method: 'PUT', body: { text, hash: record.hash },
  });
  const saved = await api(`${projectUrl(record.projectId)}/file?path=${encodeURIComponent(record.path)}`);
  if (editorFile !== record) return;
  editorFile = { ...saved, projectId: record.projectId };
  state.dirty = getEditor().getValue().replace(/\r\n/g, '\n') !== saved.text.replace(/\r\n/g, '\n');
  if (!state.dirty) await getEditor().setFile(editorFile);
  await refreshProject();
  await refreshHistory();
  toast('已保存源码');
  if (compile && !state.dirty && autoCompileEnabled()) await compileProject({ save: false, modalOnFailure: false });
}

function changeMode(mode) {
  if (mode !== 'pdf' && (!state.project || pdfReviewProject())) return;
  if (reviewing()) reviewPeer.showManuscript();
  state.mode = mode;
  pdfScroll.dataset.mode = mode;
  visible(byId('latexPane'), mode !== 'pdf');
  visible(byId('pdfPane'), mode !== 'latex');
  for (const tab of document.querySelectorAll('[data-mode]')) {
    const active = tab.dataset.mode === mode;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  for (const id of ['pdfZoomOut', 'pdfZoomIn', 'pdfZoomLabel']) byId(id).disabled = mode === 'latex';
  byId('pdfPanBtn').disabled = mode === 'latex' || !state.project?.build;
  if (mode === 'latex') {
    setPdfPan(false);
    state.sync++;
    translations.close();
  }
  if (mode !== 'pdf' && !editorFile) ensure(openSource(state.project.main, false));
  requestAnimationFrame(() => editor?.layout());
}

async function jumpToPdf({ file, line = 1, column = 1 }) {
  if (!state.project?.build || readonlyStatus()) throw new Error('请先编译当前源码，以更新 PDF 的位置信息。');
  if (state.mode === 'latex') changeMode('split');
  const params = new URLSearchParams({ file, line, column });
  const matches = await api(`${projectUrl(state.project.id)}/sync/forward?${params}`);
  if (matches.length) reader.jump(matches[0]);
  else toast('当前源码行没有直接对应的 PDF 位置。');
}

async function navigateOutline(block) {
  if (reviewing()) return;
  const current = state.project;
  state.sync++;
  const related = block.type === 'section' && current.blocks.find(child => child.type === 'paragraph' && child.sectionId === block.id);
  const selected = related || block;
  choose(selected);
  if (state.mode === 'latex') changeMode('pdf');
  if (current.build && !readonlyStatus()) await jumpToPdf({ file: selected.file, line: selected.line });
}

function reverse(project, hit) {
  return api(`${projectUrl(project.id)}/sync/reverse`, {
    method: 'POST', body: { ...hit.point, text: hit.selection || undefined },
  });
}

async function pdfSelection(hit, { translate = true } = {}) {
  const project = state.project;
  if (!project?.build || pdfReviewProject() || readonlyStatus()) return;
  const call = ++state.sync;
  const expected = hit.block;
  if (expected) choose(expected, { ...hit, uncertain: true, source: 'pdf' });
  const match = await reverse(project, hit);
  if (call !== state.sync || state.project?.revision !== project.revision || !match.current) return;
  if (!match.block || (expected && expected.id !== match.block.id)) {
    if (expected) toast('该选区对应的段落不唯一，请核对右栏段落或从大纲选择。');
    return;
  }
  const agrees = expected?.id === match.block.id && hit.confidence === 'aligned' && match.confidence === 'medium';
  const exact = match.confidence === 'high' && match.range;
  const uncertain = !(agrees || exact);
  choose(match.block, { ...hit, source: 'pdf', uncertain, range: exact || undefined }, Boolean(expected));
  if (translate && hit.selection && !uncertain) await translations.open(match.block, hit.anchor, state.target);
}

async function focusRewrite(hit = state.target) {
  if (pdfReviewProject() || !hit || (hit.projectId && hit.projectId !== state.project?.id) ||
      (hit.revision && hit.revision !== state.project?.revision)) return;
  if (reviewing()) setWorkflow('modify');
  if (byId('rightInspector').classList.contains('hidden')) toggleSidebar('right');
  const target = state.target;
  if (hit.point && (target?.point !== hit.point || target?.selection !== hit.selection)) {
    await pdfSelection(hit, {translate: false});
  } else if (!hit.point && hit.block && target?.block.id !== hit.block.id) {
    state.sync++;
    choose(hit.block);
  }
  if (state.mode === 'latex') changeMode('pdf');
  byId('agentPromptInput').focus({preventScroll: true});
}

async function revealSource(location) {
  if (!await openSource(location.file)) return;
  changeMode(state.mode === 'latex' ? 'latex' : 'split');
  await getEditor().reveal(location);
}

async function verifyMapping() {
  const target = state.target;
  if (!target?.uncertain || readonlyStatus()) return;
  const block = target.block;
  const excerpt = element('p', 'studio-prose select-text rounded-lg bg-[#F5F5F7] p-2 max-h-[40vh] overflow-auto', block.text);
  if (!await confirmAction('核对 PDF 对应段落', block.title || block.section || '', '选用此段落', excerpt)) return;
  if (target !== state.target || target.revision !== state.project?.revision) throw new Error('源码或选区已变化，请重新核对。');
  choose(block, { source: 'verified' });
}

function autoCompileEnabled() {
  return !state.project?.live && localStorage.getItem(`paperstudio.autocompile.${state.project?.id}`) !== 'off';
}

const chooseReviewPdf = () => byId('reviewPdfPicker').click();

async function projectsDialog() {
  const [projects, library] = await Promise.all([api('/projects'), api('/project-library')]);
  const pane = element('div', 'space-y-3');
  const head = element('div', 'studio-row');
  const projectActions = element('div', 'flex flex-wrap gap-2');
  projectActions.append(button('体验离线示例', openShowcase), button('导入 PDF 审稿', chooseReviewPdf), button('新建项目', createDialog));
  head.append(element('h4', 'font-semibold', '已打开项目'), projectActions);
  pane.append(head, reviewJobs.progressCard());
  pane.append(projectLibraryPanel({projects, initial: library, currentId: state.project?.id,
    onOpen: openProject, batchControls: chosen => reviewBatch.controls(chosen)}));
  if (state.project && !pdfReviewProject()) {
    const tools = element('div', 'flex flex-wrap gap-2');
    tools.append(button('论文档案与术语', () => openProjectSettings(state.project)), button('从 CSV 重绘图表', () => openChartDialog(state.project)));
    pane.append(tools);
    const project = state.project;
    const live = checkbox('实时编译（切换到其他论文时继续监听）', project.live === true);
    listen(live.control, 'change', async () => {
      live.control.disabled = true;
      try {
        await api(`${projectUrl(project.id)}/live`, {method: 'PUT', body: {enabled: live.control.checked}});
        if (state.project?.id === project.id) await refreshProject();
        await projectsDialog();
      } catch (error) {
        live.control.checked = project.live === true;
        throw error;
      } finally { live.control.disabled = false; }
    });
    pane.append(live.label);
    if (!project.live) {
      const auto = checkbox('打开时监听源码变化并自动编译', autoCompileEnabled());
      listen(auto.control, 'change', () => localStorage.setItem(`paperstudio.autocompile.${project.id}`, auto.control.checked ? 'on' : 'off'));
      pane.append(auto.label);
    }
    const files = element('details', 'apple-card p-3 space-y-2');
    files.open = true;
    files.append(element('summary', 'font-semibold cursor-pointer', '项目文件'));
    for (const file of state.project.files) {
      const row = button(file.path, async () => {
        if (!await openSource(file.path)) return;
        closeDialog('workspaceModal');
        changeMode('latex');
      }, 'block text-left text-[#007AFF] studio-file w-full py-0.5');
      if (supportedSource.test(file.path)) files.append(row);
      else files.append(element('p', 'studio-note studio-file py-0.5', file.path));
    }
    pane.append(files);
  }
  const local = element('section', 'apple-card p-3 space-y-2');
  local.append(element('h4', 'font-semibold', '导入项目'));
  const folder = input('', 'text', '本地项目文件夹完整路径');
  const main = input('', 'text', 'main.tex');
  const engine = select([['', '自动检测'], ['pdflatex', 'pdfLaTeX'], ['xelatex', 'XeLaTeX'], ['lualatex', 'LuaLaTeX']], '');
  const options = element('div', 'studio-form');
  options.append(field('主文件（可选）', main), field('编译引擎', engine));
  const trust = checkbox('我信任这份 LaTeX 源码及其项目文件。');
  const live = checkbox('设为实时项目');
  const buttons = element('div', 'flex flex-wrap justify-end gap-2');
  const importButton = button('导入文件夹', async () => {
    if (!trust.control.checked || !folder.value.trim()) throw new Error('请填写目录，并确认已核对项目来源。');
    importButton.disabled = true;
    try {
      const imported = await api('/projects/import', { method: 'POST', body: {
        path: folder.value.trim().replace(/^"(.*)"$/, '$1'), main: main.value.trim() || undefined,
        engine: engine.value || undefined, live: live.control.checked, trusted: true,
      } });
      await openProject(imported, { autoCompile: true });
    } finally { importButton.disabled = false; }
  }, 'primary-button');
  buttons.append(button('导入 Overleaf ZIP', () => byId('zipPicker').click()), importButton);
  local.append(folder, options, trust.label, live.label, buttons);
  pane.append(local);
  workspace('项目与文件', pane);
}

async function createDialog() {
  const title = input('', 'text', '论文标题');
  const folder = input('', 'text', '留空则使用应用本地文档目录');
  const engine = select([['pdflatex', 'pdfLaTeX'], ['xelatex', 'XeLaTeX'], ['lualatex', 'LuaLaTeX']], 'pdflatex');
  const fields = element('div', 'space-y-2');
  fields.append(field('标题', title), field('新项目目录（可选）', folder), field('编译引擎', engine));
  if (!await confirmAction('新建项目', '创建可编译的本地双栏 LaTeX 项目。', '创建项目', fields)) return;
  if (!title.value.trim()) throw new Error('请输入论文标题。');
  const created = await api('/projects/create', { method: 'POST', body: {
    title: title.value.trim(), path: folder.value.trim() || undefined, engine: engine.value,
  } });
  await openProject(created, { autoCompile: true });
}

async function exportAgentTask() {
  const target = inspector.getRewriteTarget();
  const project = state.project;
  if (!target || !project || target.uncertain || readonlyStatus() || state.dirty) {
    throw new Error('请保存、编译并选中一个已经确认的源码范围。');
  }
  const chosenScope = byId('rewriteScopeSelect').value;
  const options = {projectId: project.id, blockId: target.block.id, baseRevision: target.revision,
    scope: chosenScope === 'artifact' ? target.block.type : chosenScope,
    range: chosenScope === 'sentence' ? target.range : undefined};
  const extra = byId('agentPromptInput').value;
  const prompt = chosenScope === 'artifact' ? extra.trim() : buildRewritePrompt({
    sectionTitle: chosenScope === 'section' ? rewriteSectionTitle(target.block) : undefined, extra,
  });
  const source = await api('/targets/preview', {method: 'POST', body: options});
  const excerpt = element('pre', 'studio-prose select-text bg-[#F5F5F7] rounded-lg p-2 max-h-56 overflow-auto', source.latex);
  if (!await confirmAction('导出外部 Agent 任务', '把所示源码和改写指令写入本地文件收件箱。', '导出任务', excerpt)) return;
  const data = await api('/exchange/tasks', {method: 'POST', body: {...options, prompt}});
  workspace('外部 Agent 任务已导出', element('p', 'studio-prose select-text', `${data.directory}\\${data.filename}`));
}

function commandPalette() {
  const actions = [
    ['打开项目与文件', projectsDialog], ['导入 PDF 审稿', chooseReviewPdf],
  ];
  if (!pdfReviewProject()) actions.push(
    ['快速编译', compileProject], ['外部 Agent 文件任务', exportAgentTask],
    ['当前段落翻译', translations.openSelected], ['历史版本与变动', historyDialog],
  );
  const content = element('div', 'flex flex-wrap gap-2');
  content.append(...actions.map(([label, action]) => button(label, action)));
  workspace('命令面板', content);
}

function initResize(separator, panel, direction) {
  const handle = byId(separator);
  const sidebar = byId(panel);
  const workspace = byId('paperWorkspace');
  function limits() {
    if (!reviewing()) return [direction === 1 ? 170 : 275, 540];
    const width = workspace.clientWidth;
    if (direction === 1) {
      const max = Math.max(0, Math.min(560, width - 48));
      return [Math.min(270, max), max];
    }
    const min = Math.min(285, width * 0.45);
    const drawer = workspace.dataset.reviewDrawer && matchMedia('(min-width: 1280px)').matches ? byId('leftSidebar').offsetWidth : 0;
    const pdfWidth = drawer ? Math.min(width * 0.30, 440) : Math.min(width * 0.44, 360);
    return [min, Math.max(min, width - 48 - drawer - pdfWidth)];
  }
  function updateValue() {
    const [min, max] = limits();
    const width = Math.max(min, Math.min(max, sidebar.offsetWidth));
    handle.setAttribute('aria-valuemin', String(Math.round(min)));
    handle.setAttribute('aria-valuemax', String(Math.round(max)));
    handle.setAttribute('aria-valuenow', String(Math.round(width)));
    handle.setAttribute('aria-valuetext', `${Math.round(width)} 像素`);
  }
  function adjust(width) {
    const [min, max] = limits();
    const value = `${Math.max(min, Math.min(max, width))}px`;
    if (direction === 1 && reviewing()) workspace.style.setProperty('--review-left-width', value);
    else if (direction === 1) sidebar.style.width = value;
    else sidebar.style.setProperty(reviewing() ? '--review-inspector-width' : '--modify-inspector-width', value);
    updateValue();
  }
  listen(handle, 'pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    const start = event.clientX;
    const width = sidebar.offsetWidth;
    handle.setPointerCapture(event.pointerId);
    const move = next => adjust(width + direction * (next.clientX - start));
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', () => handle.removeEventListener('pointermove', move), { once: true });
  });
  listen(handle, 'keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const [min, max] = limits();
    const width = event.key === 'Home' ? min : event.key === 'End' ? max : sidebar.offsetWidth + direction * (event.key === 'ArrowRight' ? 16 : -16);
    adjust(width);
  });
  const observer = new ResizeObserver(updateValue);
  observer.observe(sidebar);
  observer.observe(workspace);
}

function toggleSidebar(name) {
  const left = name === 'left';
  if (left && reviewing()) return toggleReviewDrawer('claims');
  const collapsed = byId(left ? 'leftSidebar' : 'rightInspector').classList.toggle('hidden');
  byId(left ? 'toggleLeftBtn' : 'toggleRightBtn').setAttribute('aria-expanded', String(!collapsed));
  byId(left ? 'leftResize' : 'rightResize').hidden = collapsed;
}

function renderReviewLibrary() {
  const entries = reviewBaselines.selection();
  const rows = entries.map(peer => button(peer.title || peer.file, () => reviewPeer.open(peer),
    'text-button block max-w-full text-left break-words'));
  byId('reviewLibraryList').replaceChildren(...(rows.length ? rows : [element('p', 'studio-note', '本稿尚未绑定同行论文。')]));
}

function setReviewDrawer(section) {
  const workspace = byId('paperWorkspace');
  if (section) workspace.dataset.reviewDrawer = section;
  else delete workspace.dataset.reviewDrawer;
  byId('reviewRailToggle').setAttribute('aria-expanded', String(section === 'claims'));
  byId('reviewRailLibrary').setAttribute('aria-expanded', String(section === 'library'));
  byId('toggleLeftBtn').setAttribute('aria-expanded', String(reviewing() ? Boolean(section) : !byId('leftSidebar').classList.contains('hidden')));
  if (section) byId('leftSidebar').scrollTop = 0;
  const projectId = currentProject()?.id;
  if (section === 'library' && projectId) {
    ensure(reviewBaselines.loadSelection(projectId).then(() => {
      if (currentProject()?.id === projectId) renderReviewLibrary();
    }));
  }
}

function toggleReviewDrawer(section) {
  const open = byId('paperWorkspace').dataset.reviewDrawer;
  setReviewDrawer(open === section ? null : section);
}

initDialogs();
initResize('leftResize', 'leftSidebar', 1);
initResize('rightResize', 'rightInspector', -1);
listen('closeReviewDrawerBtn', 'click', () => {
  const trigger = byId('paperWorkspace').dataset.reviewDrawer === 'library' ? 'reviewRailLibrary' : 'reviewRailToggle';
  setReviewDrawer(null);
  byId(trigger).focus();
});
for (const tab of document.querySelectorAll('[data-mode]')) listen(tab, 'click', () => changeMode(tab.dataset.mode));
for (const id of ['openProjectsBtn', 'projectMenuBtn', 'filesBtn', 'emptyImportBtn']) listen(id, 'click', projectsDialog);
listen('emptyPdfImportBtn', 'click', chooseReviewPdf);
listen('reviewPdfPicker', 'change', async event => {
  const picker = event.target;
  const [file] = picker.files;
  picker.value = '';
  if (!file || picker.disabled) return;
  picker.disabled = true;
  try {
    await validateReviewPdf(file);
    const imported = await api('/projects/import-pdf?' + new URLSearchParams({name: file.name}), {method: 'POST', body: file});
    await openProject(imported);
  } finally { picker.disabled = false; }
});
async function openShowcase() {
  if (byId('exampleProjectBtn').disabled) return;
  byId('exampleProjectBtn').disabled = true;
  try {
    const project = await api('/projects/showcase', {method: 'POST', body: {}});
    await Promise.all([openProject(project), ensure(knowledge.search())]);
    if (currentProject()?.id === project.id) {
      setWorkflow('modify');
      toast('教学示例已载入 · 选中引言首段查看三份候选，切换审稿模式查看同行对照');
    }
  } finally { byId('exampleProjectBtn').disabled = false; }
}
listen('exampleProjectBtn', 'click', openShowcase);
listen('zipPicker', 'change', async event => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  if (!await confirmAction('导入 Overleaf ZIP', `确认信任「${file.name}」中的 LaTeX 源码和项目文件。`, '导入并编译')) return;
  const imported = await api(`/projects/import-zip?name=${encodeURIComponent(file.name)}&trusted=true`, { method: 'POST', body: file });
  await openProject(imported, { autoCompile: true });
});
listen('toggleLeftBtn', 'click', () => toggleSidebar('left'));
listen('toggleRightBtn', 'click', () => toggleSidebar('right'));
listen('reviewRailToggle', 'click', () => toggleReviewDrawer('claims'));
listen('reviewRailLibrary', 'click', () => toggleReviewDrawer('library'));
listen('reviewLibraryManage', 'click', () => byId('reviewBaselineBtn').click());
listen('reviewRailProjects', 'click', projectsDialog);
listen('recompileBtn', 'click', () => compileProject());
listen('compileStatusText', 'click', () => { if (state.project?.lastCompile) showCompile(state.project.lastCompile); });
listen('editorSaveBtn', 'click', () => saveSource());
listen('verifyBlockBtn', 'click', verifyMapping);
listen('pdfZoomIn', 'click', () => reader.setZoom(reader.zoom + 0.15));
listen('pdfZoomOut', 'click', () => reader.setZoom(reader.zoom - 0.15));
listen('pdfZoomLabel', 'click', () => reader.setZoom(1));
function setPdfPan(enabled) {
  reader.setPan(enabled);
  byId('pdfPanBtn').setAttribute('aria-pressed', String(enabled));
}
listen('pdfPanBtn', 'click', () => setPdfPan(!reader.panMode));
listen(document, 'keydown', event => {
  if (event.key === 'Escape') {
    translations.close();
    const drawer = byId('paperWorkspace').dataset.reviewDrawer;
    if (reviewing() && drawer) {
      setReviewDrawer(null);
      byId(drawer === 'library' ? 'reviewRailLibrary' : 'reviewRailToggle').focus();
    }
  }
  if (!(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  if (pdfReviewProject() && key !== 'k') return;
  let action;
  if (key === 'enter') action = compileProject;
  else if (key === 's' && !event.shiftKey) action = saveSource;
  else if (event.shiftKey && key === 't') action = translations.openSelected;
  else if (event.shiftKey && key === 'r') action = () => focusRewrite();
  else if (event.shiftKey && key === 'd' && !reviewing()) action = inspector.compare;
  else if (event.shiftKey && key === 'h') action = historyDialog;
  else if (event.shiftKey && key === 'k') action = () => {
    if (reviewing()) {
      setReviewDrawer('library');
      byId('reviewLibraryManage').focus();
    } else byId('kbSearchInput').focus();
  };
  else if (key === 'k') action = commandPalette;
  if (!action) return;
  event.preventDefault();
  return action();
});

let refreshing = false;
setInterval(async () => {
  if (refreshing || !state.project || pdfReviewProject() || document.hidden || state.restoring || inspector.isApplying()) return;
  refreshing = true;
  try {
    const change = await refreshProject();
    if (change?.changed) await refreshHistory();
    if (change?.changed && !state.compile && !state.dirty && autoCompileEnabled() && readonlyStatus()) {
      await compileProject({ save: false, modalOnFailure: false });
    }
    await inspector.refresh();
  } catch {
    // The next poll can recover if the project is temporarily unavailable.
  } finally { refreshing = false; }
}, 2800);

renderHeader();
renderOutline();
renderHistory();
icons();
await Promise.all([
  ensure(reviewJobs.restore()),
  ensure(knowledge.search()),
  ensure(refreshProviders().then(() => {
    inspector.renderAgents();
    return pretranslation.sync();
  })),
  ensure((async () => {
    const list = await api('/projects');
    const saved = localStorage.getItem('paperstudio.currentProject');
    const fallback = list.find(project => project.id === saved) ?? list.find(project => project.live) ?? list[0];
    if (fallback) await openProject(fallback);
    else if (!saved && sessionStorage.getItem('paperstudio.desktop') === '1') await openShowcase();
  })()),
]);
