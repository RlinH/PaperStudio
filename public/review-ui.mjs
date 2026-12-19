import {api} from '/client.mjs';
import {byId, button, closeDialog, confirmAction, element, field, input, listen, select, toast, visible, workspace} from '/ui.mjs';
import {apiKeyProviderLabels, providers, remoteProvider} from '/providers.mjs';
import {describePdfContext} from '/inspector.mjs';
import {rewriteSectionTitle} from '/rewrite-prompt.mjs';
import {formatRewriteUsage} from '/rewrite-usage.mjs';
import {peerReviewTable, reviewBrief, reviewBriefCoverage, reviewModelName} from '/review-details.mjs';
import {activeReviewProfile, activeReviewPrompt, checklistContextDescription, reviewProfileLabel, reviewProfilePicker} from '/review-profile-ui.mjs';
import {checklistReviewProfile} from '/review-profiles.mjs';

const isSection = block => block?.type === 'section' || block?.type === 'abstract';
const categories = {strength: '优势', weakness: '劣势', question: '问题'};
const filters = [['all', '全部'], ['strength', '优势'], ['weakness', '劣势'], ['question', '问题'],
  ['major', '严重'], ['minor', '建议'], ['unverified', '待核对'], ['peers', '同行对照'], ['summary', '报告概要']];
const priorityLabels = {critical: '关键', major: '重要', minor: '次要', unverified: '待核对'};
const severityRank = {critical: 0, major: 1, minor: 2, unverified: 3};
const isLocated = issue => Boolean(issue.location || (!Object.hasOwn(issue, 'location') && issue.quote));
const issuePage = ({issue}) => issue.location?.page || Number.MAX_SAFE_INTEGER;
const reviewSource = row => row.source === 'external'
  ? [row.externalSource === '外部审稿意见' ? row.externalSource : ['外部意见', row.externalSource].filter(Boolean).join(' · '),
    '整理模型 ' + reviewModelName(row)].join(' · ')
  : reviewModelName(row);
const roundTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
const roundLabel = row => [roundTime.format(new Date(row.createdAt)), row.section || '整篇论文', reviewProfileLabel(row.reviewProfile)]
  .filter(Boolean).join(' · ');
const reviewUrl = (projectId, reviewId, reportId) => {
  const query = new URLSearchParams({projectId});
  if (reportId) query.set('reportId', reportId);
  return `/reviews${reviewId ? '/' + encodeURIComponent(reviewId) : ''}?${query}`;
};

function reportIssues(rows, checklist) {
  return rows.flatMap((row, index) => {
    const legacy = (checklist ? [] : row.issues ?? []).map((issue, issueIndex) => ({
      id: `${index}-${issueIndex}`, row, issue, severity: isLocated(issue) ? issue.severity : 'unverified',
    }));
    const findings = (row.findings ?? []).filter(issue => !checklist || issue.checklistId && issue.kind === 'weakness' && issue.location?.page > 0);
    const structured = findings.map((issue, issueIndex) => ({
      id: `${index}-finding-${issueIndex}`, row, issue, kind: issue.kind,
      severity: issue.location ? issue.priority : 'unverified',
    }));
    return [...legacy, ...structured];
  });
}

export function setupReview({getProject, getTarget, selectedModels, openSettings, isDirty, onEvidence, onEvidencePage, onPeerEvidence,
  onClearEvidence, onEdit, onOutline, startReviewJob, isReviewJobPending = () => false, getPeerSelection = () => [], loadPeerSelection,
  onSavedReport}) {
  const scope = byId('reviewScope');
  const chapter = byId('reviewSection');
  const control = byId('startReviewBtn');
  const status = byId('reviewStatus');
  const results = byId('reviewResults');
  const inject = byId('reviewInjectBtn');
  const includePeers = byId('reviewIncludePeers');
  const confirmation = element('section', 'review-confirmation hidden');
  confirmation.id = 'reviewConfirmation';
  confirmation.setAttribute('aria-label', '确认审稿发送范围');
  control.setAttribute('aria-controls', confirmation.id);
  control.setAttribute('aria-expanded', 'false');
  status.before(reviewProfilePicker('reviewProfileSelect', () => {
    syncReviewScope();
    clearConfirmation();
    renderStatus();
  }), confirmation);
  const history = element('div', 'review-history hidden');
  const historySelect = select([], '');
  historySelect.id = 'reviewHistorySelect';
  const deleteRound = button('删除本轮', () => deleteReview(), 'review-delete');
  deleteRound.id = 'deleteReviewBtn';
  history.append(field('审稿历史', historySelect), deleteRound);
  results.before(history);
  const toolbar = element('div', 'review-issue-toolbar hidden');
  toolbar.id = 'reviewIssueToolbar';
  const reportCounts = element('p', 'review-report-meta review-report-counts');
  reportCounts.setAttribute('role', 'status');
  const pills = element('div', 'review-filter-pills');
  pills.setAttribute('aria-label', '审稿意见筛选');
  const filterButtons = new Map(filters.map(([value, label]) => {
    const control = button(label, () => changeFilter(value), 'review-filter-pill');
    control.dataset.filter = value;
    pills.append(control);
    return [value, control];
  }));
  const source = select([['all', '全部来源']], 'all');
  source.id = 'reviewSourceFilter';
  source.setAttribute('aria-label', '审稿来源');
  const sort = select([['severity', '按严重度排序'], ['page', '按 PDF 页码排序']], 'severity');
  sort.id = 'reviewIssueSort';
  sort.setAttribute('aria-label', '审稿意见排序');
  const sortControls = element('div', 'review-filter-controls');
  sortControls.append(source, sort);
  toolbar.append(reportCounts, pills, sortControls);
  const issueStack = element('div', 'review-issue-stack');
  const summaries = element('div', 'review-model-summaries');
  const keyboard = element('p', 'review-keyboard-hints');
  keyboard.append(element('kbd', '', 'J'), element('kbd', '', 'K'), document.createTextNode(' 切换意见'));
  const editHint = element('span', 'review-edit-hint');
  editHint.append(element('kbd', '', 'E'), document.createTextNode(' 转入修改模式'));
  keyboard.append(editHint);
  toolbar.append(keyboard);
  results.replaceChildren(toolbar, issueStack, summaries);
  results.setAttribute('aria-keyshortcuts', 'J K E');
  let active = false;
  let shownKey;
  let loadedId;
  let readVersion = 0;
  let historyVersion = 0;
  let rounds = [];
  let report;
  let briefLookup;
  let transient;
  let loading = false;
  let loadingId;
  const deleting = new Set();
  const comparing = new Set();
  let pending;
  let confirmRequest;
  let filter = 'all';
  let activeIssue;
  let issueCards = [];
  let sourceOptions = '';
  let evidenceOrder = Promise.resolve();
  let evidenceVersion = 0;

  const current = () => {
    const project = getProject();
    return report && project?.id === report.projectId && project.revision === report.revision && project.build?.id === report.buildId;
  };
  const ready = () => {
    const project = getProject();
    return project && !isDirty() && project.build?.revision === project.revision;
  };
  const showingProject = id => id === loadedId && id === getProject()?.id;
  const mutationPending = id => deleting.has(id) || Boolean(pending && pending.id === id) || isReviewJobPending(id);

  function renderStatus() {
    const project = getProject();
    const queued = project && isReviewJobPending(project.id);
    const running = queued || Boolean(pending);
    const unavailable = project?.kind === 'pdf' ? '请重新导入完整的 PDF，再开始审稿。' : '请保存并编译当前论文，再开始审稿。';
    control.disabled = running || deleting.has(project?.id) || !ready() || (scope.value === 'section' && !chapter.value);
    inject.disabled = control.disabled;
    control.textContent = running ? '正在审稿…' : '开始审稿';
    if (!ready()) clearConfirmation();
    status.textContent = queued ? '正在按审稿任务进度处理本稿。'
      : pending ? (pending.id === project?.id ? '已提交，正在等待审稿结果。' : '另一篇论文正在审稿。')
      : !project ? '打开一篇论文开始审稿。'
      : deleting.has(project.id) ? '正在删除审稿记录…'
      : !ready() ? unavailable
      : report && !current() ? '此审稿结果来自较早版本。' : '';
  }

  async function locate(anchor, stillSelected = () => true, notify = true) {
    if (!active || loading || !stillSelected()) return;
    if (!current()) return toast('请在当前 PDF 修订重新审稿后定位。', true);
    const saved = report;
    const stillOpen = () => active && !loading && saved === report && stillSelected();
    const page = await onEvidence(anchor.quote, anchor.page, anchor, stillOpen);
    if (page) return {page, exact: true};
    if (!stillOpen()) return null;
    if (Number.isInteger(anchor.page) && anchor.page > 0 && onEvidencePage?.(anchor.page)) {
      if (notify) toast(`已跳到第 ${anchor.page} 页。PDF 文本层未能精确高亮，请核对卡片中的引文。`);
      return {page: anchor.page, exact: false};
    }
    toast('PDF 文本层没有找到唯一对应位置。', true);
    return null;
  }

  function canHandoff(issue) {
    const project = getProject();
    if (issue.kind === 'strength' || project?.kind === 'pdf' || !current() || isDirty()) return false;
    const target = project?.blocks.find(block => block.id === issue.blockId);
    return ['paragraph', 'abstract'].includes(target?.type);
  }

  function selectIssue(id) {
    if (activeIssue !== id) evidenceVersion++;
    activeIssue = id;
    for (const {id: key, card} of issueCards) {
      const selected = key === id;
      card.classList.toggle('is-active', selected);
      if (selected) card.setAttribute('aria-current', 'true');
      else card.removeAttribute('aria-current');
    }
  }

  function locateIssue(anchor, location, issue) {
    const revision = ++evidenceVersion;
    const saved = report;
    const request = evidenceOrder.catch(() => {}).then(async () => {
      if (revision !== evidenceVersion || saved !== report || !active) return;
      location.textContent = '正在核对 PDF 原文…';
      try {
        const stillSelected = () => revision === evidenceVersion && saved === report;
        const match = await locate(anchor, stillSelected, false);
        if (stillSelected()) location.textContent = match
          ? [`第 ${match.page} 页`, match.exact ? issue.section : '引文待核对'].filter(Boolean).join(' · ')
          : 'PDF 定位待核对';
      } catch (error) {
        if (revision === evidenceVersion && saved === report) location.textContent = 'PDF 定位待核对';
        throw error;
      }
    });
    evidenceOrder = request;
    return request;
  }

  function renderIssue({id, issue, row, severity, kind}) {
    const card = element('article', 'apple-card review-issue');
    card.dataset.severity = severity;
    if (kind) card.dataset.kind = kind;
    card.dataset.issueId = id;
    card.tabIndex = -1;
    const anchor = issue.location || (issue.quote ? {quote: issue.quote} : null);
    const initial = [issue.location?.page && `第 ${issue.location.page} 页`, issue.section].filter(Boolean).join(' · ');
    const location = element('p', 'review-issue-location', initial || '定位待核对');
    location.setAttribute('aria-live', 'polite');
    const reveal = () => {
      selectIssue(id);
      if (anchor && current()) return locateIssue(anchor, location, issue);
    };
    const meta = element('div', 'review-issue-meta');
    if (kind) meta.append(element('span', 'review-kind', categories[kind]));
    if (issue.checklistId) {
      card.dataset.checklistId = issue.checklistId;
      meta.append(element('span', 'review-kind', issue.checklistId));
    }
    const label = kind ? priorityLabels[severity] : filters.find(([value]) => value === severity)?.[1];
    meta.append(element('span', 'review-severity', label ?? '待核对'),
      element('span', 'review-issue-source', reviewSource(row)), location);
    const heading = element('h4', 'review-issue-heading');
    if (anchor && current()) heading.append(button(issue.title, () => {
      if (window.getSelection()?.isCollapsed !== false) return reveal();
    }, 'review-issue-title'));
    else heading.textContent = issue.title;
    const summary = element('div', 'review-issue-summary select-text');
    summary.append(element('p', 'studio-prose select-text', issue.why));
    if (issue.suggestion) summary.append(element('p', 'studio-prose select-text', (kind === 'question' ? '期待回答 · ' : '建议 · ') + issue.suggestion));
    card.append(meta, heading);
    if (issue.target) card.append(element('p', 'review-issue-target select-text', `核对项 · ${issue.target}`));
    card.append(summary);
    for (const quote of [issue.quote, issue.relatedQuote].filter(Boolean)) {
      card.append(element('blockquote', 'review-issue-quote studio-prose select-text', quote));
    }
    const actions = element('div', 'review-issue-actions');
    if (anchor && current()) actions.append(button(severity === 'unverified' ? '核对引文' : '定位 PDF', reveal, 'text-button'));
    if (issue.relatedLocation && current()) {
      actions.append(button('定位对照证据', () => {
        selectIssue(id);
        return locateIssue(issue.relatedLocation, location, issue);
      }, 'text-button'));
    }
    if (kind !== 'strength' && getProject()?.kind !== 'pdf') {
      const edit = button('带去修改', () => handoff(issue), 'review-edit-action text-button', '转入修改模式（E）');
      edit.setAttribute('aria-keyshortcuts', 'E');
      edit.disabled = !canHandoff(issue);
      actions.append(edit);
    }
    if (actions.childNodes.length) card.append(actions);
    issueCards.push({id, issue, card, reveal});
    listen(card, 'click', event => {
      if (!event.target.closest('button, a') && window.getSelection()?.isCollapsed !== false) return reveal();
    });
    return card;
  }

  function sourceKey(row) {
    return row.source === 'external' ? 'external' : JSON.stringify([row.providerId, row.model]);
  }

  function renderChecklistCoverage(row) {
    const coverage = row.checklistCoverage;
    const coverageList = element('ul', 'review-coverage');
    for (const [label, value] of [
      ['已核查', `${coverage.checked}/${coverage.total} 项`], ['确认弱点', `${coverage.present} 项`],
      ['未发现弱点', `${coverage.notFound} 项`], ['证据不足', `${coverage.insufficient} 项`],
      ['不适用', `${coverage.notApplicable} 项`], ['未完成', `${coverage.unchecked} 项`],
    ]) coverageList.append(element('li', '', `${label} ${value}`));
    const summary = element('div', 'space-y-2');
    summary.append(element('h4', '', '91 项核查覆盖'), coverageList);
    const annotated = row.checklistResults?.filter(item => item.note);
    if (annotated?.length) {
      const notes = element('details', 'space-y-2');
      const labels = {present:'弱点',not_found:'未发现弱点',not_applicable:'不适用',insufficient:'证据不足'};
      notes.append(element('summary', 'text-button cursor-pointer', '逐项查看示例判定依据'));
      for (const item of annotated) notes.append(element('p', 'studio-prose select-text',
        [item.id, labels[item.status], item.note].join(' · ')));
      summary.append(notes);
    }
    const unresolved = element('ul', 'review-coverage');
    for (const [key, label] of [['insufficient', '证据不足'], ['unchecked', '未完成']]) {
      const ids = (row.checklistResults ?? []).filter(item => item.status === key).map(item => item.id);
      if (ids.length) unresolved.append(element('li', 'studio-prose select-text', `${label} · ${ids.join('、')}`));
    }
    if (unresolved.childElementCount) {
      const details = element('details', 'text-xs');
      details.append(element('summary', 'text-button cursor-pointer', '查看证据不足与未完成的编号'), unresolved);
      summary.append(details);
    }
    return summary;
  }

  function renderSummaries(rows) {
    const sections = [];
    const saved = report;
    for (const row of rows) {
      const section = element('section', 'review-model-summary');
      const legacyStrengths = typeof row.strengths === 'string' ? row.strengths : '';
      if (filter === 'strength' && !legacyStrengths && !row.error) continue;
      const heading = element('header', 'review-model-heading');
      heading.append(element('h3', '', reviewSource(row)));
      if (saved.id && row.id) {
        const remove = button('删除报告', () => deleteReview(row), 'review-delete review-delete-report');
        remove.dataset.reportId = row.id;
        remove.setAttribute('aria-label', `删除报告：${reviewSource(row)}`);
        remove.disabled = mutationPending(saved.projectId);
        heading.append(remove);
      }
      section.append(heading);
      if (row.error) section.append(element('p', 'studio-error', row.error));
      else {
        const fields = filter === 'peers' ? [] : filter === 'strength' ? [['优势', legacyStrengths]] : [['总体评价', row.summary], ['优点', legacyStrengths]];
        for (const [label, value] of fields) {
          if (value) section.append(element('h4', '', label), element('p', 'studio-prose select-text', value));
        }
        if (row.coverage && filter !== 'peers') {
          const coverage = element('ul', 'review-coverage');
          for (const [kind, label] of Object.entries(categories)) {
            const item = row.coverage[kind];
            if (!item) continue;
            const duplicates = item.duplicates ?? 0;
            const rejected = item.discarded - duplicates;
            coverage.append(element('li', '', [
              `${label} ${item.grounded}/${item.target} 条`,
              rejected && `${rejected} 条未通过证据校验`,
              duplicates && `${duplicates} 条重复意见已合并`,
            ].filter(Boolean).join(' · ')));
          }
          section.append(element('h4', '', '证据覆盖'), coverage);
        }
        if (row.checklistCoverage && filter !== 'peers') section.append(renderChecklistCoverage(row));
        if ((row.coverage || row.checklistCoverage) && filter !== 'peers') {
          for (const failure of row.batchErrors ?? []) {
            const name = failure.label || categories[failure.kind];
            section.append(element('p', 'studio-error studio-prose', [name, failure.error].filter(Boolean).join(' · ')));
          }
        }
        const showPeers = filter === 'peers' || ['all', 'summary'].includes(filter) && (row.peerConclusion || row.peerComparison?.length);
        if (showPeers) {
          const generating = comparing.has(row.id);
          const canGenerate = !generating && (!row.peerConclusion || row.peerConclusion.verdict?.status === 'insufficient') &&
            saved.scope === 'paper' && saved.id && row.id && row.providerId && row.source !== 'external' &&
            current() && !isDirty() && !mutationPending(saved.projectId);
          section.append(element('h3', '', '同行对照结论'), peerReviewTable(row.peerComparison ?? [],
            anchor => locate(anchor, () => saved === report), evidence => {
              if (saved === report) return onPeerEvidence(evidence);
            }, reviewSource(row), {conclusions: row.peerConclusion, generating,
              onGenerate: canGenerate ? () => supplementPeerConclusion(row) : undefined}));
        }
        if (['all', 'summary'].includes(filter)) section.append(element('p', 'review-usage', formatRewriteUsage(row.batchUsage ?? [row.usage])));
      }
      sections.push(section);
    }
    summaries.replaceChildren(...sections);
  }

  function changeFilter(value) {
    filter = value;
    renderReport();
    results.scrollTop = 0;
  }

  function renderReport() {
    issueCards = [];
    visible(toolbar, Boolean(report) && !loading);
    if (!report || loading) {
      issueStack.replaceChildren(element('p', 'studio-note text-xs px-1', loading ? '正在读取审稿记录…' : '审稿意见会显示在这里。'));
      summaries.replaceChildren();
      return;
    }
    const checklist = report.reviewProfile === checklistReviewProfile || report.reports.some(row => row.checklistCoverage);
    const reportRows = checklist ? report.reports.filter(row => row.source !== 'external') : report.reports;
    const choices = new Map(reportRows.map(row => [sourceKey(row), row.source === 'external' ? '外部审稿意见' : reviewModelName(row)]));
    const signature = JSON.stringify([...choices]);
    if (signature !== sourceOptions) {
      const value = choices.has(source.value) ? source.value : 'all';
      source.replaceChildren(...select([['all', '全部来源'], ...choices], value).childNodes);
      source.value = value;
      sourceOptions = signature;
    }
    const showSource = row => source.value === 'all' || sourceKey(row) === source.value;
    const rows = reportRows.filter(showSource);
    const allIssues = reportIssues(reportRows, checklist);
    const issues = allIssues.filter(entry => showSource(entry.row));
    const failed = rows.filter(row => row.error);
    const conference = checklist || reportRows.some(row => Array.isArray(row.findings));
    const strengths = rows.filter(row => typeof row.strengths === 'string' && row.strengths).length;
    const supplemental = checklist ? ['summary'] : conference ? ['weakness', 'question', 'summary'] : ['major', 'minor', 'unverified'];
    if (report.scope === 'paper' || rows.some(row => Array.isArray(row.peerComparison))) supplemental.push('peers');
    if (conference && issues.some(entry => entry.severity === 'unverified')) supplemental.push('unverified');
    const categoryFilter = value => value === 'all' || !checklist && value === 'strength' || supplemental.includes(value);
    if (!categoryFilter(filter)) filter = 'all';
    const reportTab = filter === 'summary' || filter === 'peers';
    sort.options[0].textContent = conference ? '按重要程度排序' : '按严重度排序';
    const matches = (entry, value) => value === 'all' || entry.kind === value ||
      (!Object.hasOwn(categories, value) && entry.severity === value);
    for (const [value, label] of filters) {
      const pill = filterButtons.get(value);
      visible(pill, categoryFilter(value));
      const count = !conference && value === 'strength' ? strengths : issues.filter(entry => matches(entry, value)).length;
      const target = rows.reduce((total, row) => total + (row.coverage?.[value]?.target ?? 0), 0);
      const grounded = issues.filter(entry => entry.kind === value && entry.severity !== 'unverified').length;
      const display = checklist && value === 'all' ? '弱点' : checklist && value === 'summary' ? '核查覆盖' : label;
      pill.textContent = ['summary', 'peers'].includes(value) ? display : target ? `${display} ${grounded}/${target}` : `${display} ${count}`;
      if (target) pill.title = `已定位 ${grounded} 条，目标 ${target} 条`;
      else pill.removeAttribute('title');
      pill.setAttribute('aria-pressed', String(filter === value));
    }
    const notes = issues.filter(entry => matches(entry, filter));
    const bySeverity = (a, b) => (severityRank[a.severity] ?? 3) - (severityRank[b.severity] ?? 3);
    notes.sort((a, b) => sort.value === 'page'
      ? issuePage(a) - issuePage(b) || bySeverity(a, b)
      : bySeverity(a, b) || issuePage(a) - issuePage(b));
    const modelReports = reportRows.filter(row => row.source !== 'external');
    const failedModels = modelReports.filter(row => row.error);
    const externalCount = reportRows.length - modelReports.length;
    const counts = [checklist ? `确认 ${issues.length} 条弱点` : `共 ${allIssues.length} 条审稿意见`];
    if (checklist) {
      const covered = rows.reduce((totals, row) => [
        totals[0] + (row.checklistCoverage?.checked ?? 0), totals[1] + (row.checklistCoverage?.total ?? 0),
      ], [0, 0]);
      if (covered[1]) counts.push(`已核查 ${covered[0]}/${covered[1]} 项`);
    }
    if (modelReports.length && modelReports.every(row => row.providerId === 'showcase')) {
      counts.push('预置教学示例');
    } else if (modelReports.length) {
      const failedNames = failedModels.map(row => row.provider || row.model).filter(Boolean).join('、');
      counts.push(`模型报告 ${modelReports.length - failedModels.length} 份成功、${failedModels.length} 份失败${failedNames ? `（${failedNames}）` : ''}`);
    }
    if (externalCount) counts.push(`外部报告 ${externalCount} 份`);
    const failedBatches = rows.reduce((total, row) => total + (row.batchErrors?.length ?? 0), 0);
    if (failedBatches) counts.push(`${failedBatches} 批未通过`);
    if (!checklist && !reportTab && notes.length < allIssues.length) counts.push(!conference && filter === 'strength'
      ? `当前筛选 ${strengths} 份优势` : `当前筛选 ${notes.length} 条`);
    reportCounts.textContent = counts.join(' · ');
    const nodes = [element('p', 'review-report-meta', [report.section || '整篇论文', new Date(report.createdAt).toLocaleString('zh-CN'),
      reviewProfileLabel(report.reviewProfile), report.reviewPromptApplied && '已应用自定义提示词'].filter(Boolean).join(' · '))];
    if (['all', 'peers', 'summary'].includes(filter) && report.peerEvidenceCount === 0) {
      nodes.push(element('p', 'review-report-meta', '同行文库未找到与当前论文匹配的可核对证据。'));
    }
    if (!reportTab && !notes.length && (filter !== 'strength' || !strengths)) {
      const kind = categories[filter] ?? '审稿意见';
      const empty = !failed.length ? (checklist ? '暂无证据充分的弱点。可在「核查覆盖」查看核查状态。' : `当前筛选下没有${kind}。`)
        : failed.length === rows.length ? '当前来源审稿失败，原因见下方报告。'
        : `已返回的报告中没有符合当前筛选的${kind}。失败原因见下方报告。`;
      nodes.push(element('p', 'review-report-meta', empty));
    }
    const unresolved = notes.filter(entry => entry.severity === 'unverified');
    nodes.push(...notes.filter(entry => filter !== 'all' || entry.severity !== 'unverified').map(renderIssue));
    if (filter === 'all' && unresolved.length) {
      const pendingEvidence = element('details', 'apple-card review-unverified-list');
      pendingEvidence.open = Boolean(issueStack.querySelector('.review-unverified-list[open]'));
      pendingEvidence.append(element('summary', 'cursor-pointer', `待核对 ${unresolved.length} 条`), ...unresolved.map(renderIssue));
      nodes.push(pendingEvidence);
    }
    issueStack.replaceChildren(...nodes);
    if (!issueCards.some(entry => entry.id === activeIssue)) activeIssue = undefined;
    selectIssue(activeIssue);
    visible(keyboard, Boolean(issueCards.length));
    visible(editHint, issues.some(entry => canHandoff(entry.issue)));
    renderSummaries(reportTab || ['all', 'strength'].includes(filter) ? rows : failed);
  }

  function renderHistory() {
    visible(history, Boolean(rounds.length));
    const value = loadingId ?? report?.id ?? '';
    const options = rounds.map(round => [round.id, [round.models?.join('、'), roundLabel(round), `${round.reportsCount} 份报告`]
      .filter(Boolean).join(' · ')]);
    if (transient) options.unshift(['', '本次审稿（未保存）']);
    historySelect.replaceChildren(...select(options, value).childNodes);
    historySelect.value = value;
    historySelect.disabled = (loading && !loadingId) || deleting.has(loadedId);
    visible(deleteRound, Boolean(report?.id) && !loading);
    deleteRound.disabled = mutationPending(loadedId);
  }

  function render() {
    renderStatus();
    if (!active) return;
    renderHistory();
    renderReport();
    onOutline();
  }

  function showReport(next, resetFilters = true) {
    if (next?.id !== report?.id || !next && report) onSavedReport?.(Boolean(next?.id));
    if (report !== next) briefLookup = undefined;
    if (report && report !== next) {
      activeIssue = undefined;
      evidenceVersion++;
      onClearEvidence();
    }
    report = next;
    if (resetFilters) {
      filter = 'all';
      source.value = 'all';
      results.scrollTop = 0;
    }
  }

  function rememberRound(row) {
    if (!row?.id) return;
    const {id, createdAt, scope, section, revision, reviewProfile} = row;
    const entry = {id, createdAt, scope, section, revision, reviewProfile, reportsCount: row.reports.length,
      models: [...new Set(row.reports.map(report => report.model).filter(Boolean))]};
    rounds = rounds.some(item => item.id === id) ? rounds.map(item => item.id === id ? entry : item) : [entry, ...rounds];
  }

  async function refreshHistory(projectId) {
    const version = ++historyVersion;
    try {
      const found = await api('/reviews/history?' + new URLSearchParams({projectId}));
      if (version === historyVersion && showingProject(projectId)) {
        rounds = found;
        if (active) {
          renderHistory();
          if (!loading) onOutline();
        }
      }
    } catch (error) {
      if (version === historyVersion && showingProject(projectId)) throw error;
    }
  }

  function findBriefFallback(saved, coverage) {
    if (coverage === 2 || !saved.revision || !saved.buildId) return;
    const candidates = rounds.filter(row => row.id !== saved.id && row.scope === 'paper' && row.revision === saved.revision);
    if (!candidates.length) {
      briefLookup = undefined;
      return;
    }
    const key = JSON.stringify(candidates.map(row => [row.id, row.reportsCount]));
    if (briefLookup?.key === key) return briefLookup;
    const lookup = {key, pending: true};
    briefLookup = lookup;
    void (async () => {
      let rank = coverage * 2 + 1;
      for (const entry of candidates) {
        if (lookup !== briefLookup || saved !== report || !active || !showingProject(saved.projectId)) break;
        const round = await api(reviewUrl(saved.projectId, entry.id)).catch(() => null);
        if (round?.scope !== 'paper' || round.projectId !== saved.projectId || round.revision !== saved.revision ||
            round.buildId !== saved.buildId) continue;
        for (const row of round.reports) {
          if (row.source === 'external') continue;
          const candidateRank = reviewBriefCoverage(row) * 2 + Number(row.providerId === 'gemini');
          if (candidateRank <= rank) continue;
          rank = candidateRank;
          lookup.match = {row, round};
        }
        if (rank === 5) break;
      }
      lookup.pending = false;
      if (lookup === briefLookup && saved === report && active && !loading && showingProject(saved.projectId)) onOutline();
    })();
    return lookup;
  }

  async function selectRound(id) {
    const projectId = loadedId;
    if (!active || !showingProject(projectId) || deleting.has(projectId)) return;
    const version = ++readVersion;
    if (!id || id === report?.id) {
      loading = false;
      loadingId = undefined;
      if (!id) showReport(transient);
      render();
      return;
    }
    loading = true;
    loadingId = id;
    render();
    try {
      const found = await api(reviewUrl(projectId, id));
      if (version === readVersion && showingProject(projectId)) showReport(found);
    } catch (error) {
      if (version === readVersion && showingProject(projectId)) throw error;
    } finally {
      if (version === readVersion && showingProject(projectId)) {
        loading = false;
        loadingId = undefined;
        render();
      }
    }
  }

  async function jobResults(projectId, reviewId, {open = false} = {}) {
    if (!reviewId || projectId !== getProject()?.id) return;
    if (!active) {
      if (loadedId === projectId && !report?.id) loadedId = undefined;
    } else {
      await sync();
    }
    if (!showingProject(projectId)) return;
    await refreshHistory(projectId);
    if (active && showingProject(projectId) && (open || !report?.id && !loading)) await selectRound(reviewId);
  }

  async function deleteReview(row) {
    const saved = report;
    const projectId = saved?.projectId;
    if (!active || loading || !saved?.id || !showingProject(projectId) || mutationPending(projectId)) return;
    if (row && (!row.id || !saved.reports.includes(row))) return;
    const title = row ? '删除审稿报告' : '删除整轮审稿';
    const message = row
      ? `永久删除「${roundLabel(saved)}」中「${reviewSource(row)}」的报告及其意见和证据。${saved.reports.length === 1 ? '这是本轮唯一的报告，删除后会移除本轮记录。' : '本轮其他报告会保留。'}`
      : `永久删除「${roundLabel(saved)}」的整轮审稿及其 ${saved.reports.length} 份报告、意见和证据。`;
    if (!await confirmAction(title, message, row ? '删除报告' : '删除本轮')) return;
    if (!active || loading || report !== saved || !showingProject(projectId) || mutationPending(projectId)) return;
    deleting.add(projectId);
    render();
    try {
      const {review: next} = await api(reviewUrl(projectId, saved.id, row?.id), {method: 'DELETE', body: {confirmed: true}});
      if (!showingProject(projectId)) return;
      ++readVersion;
      loading = false;
      loadingId = undefined;
      if (next?.id !== saved.id) rounds = rounds.filter(item => item.id !== saved.id);
      rememberRound(next);
      showReport(next, next?.id !== saved.id);
      render();
      toast(row ? '已删除审稿报告' : '已删除本轮审稿');
      await refreshHistory(projectId).catch(error => toast(`无法刷新审稿历史。${error.message}`, true));
    } finally {
      deleting.delete(projectId);
      render();
    }
  }

  async function supplementPeerConclusion(row) {
    const saved = report;
    if (!current() || isDirty() || !saved.id || !row.id || comparing.has(row.id) || mutationPending(saved.projectId)) return;
    const [configs, peers] = await Promise.all([api('/providers'), loadPeerSelection?.(saved.projectId) ?? getPeerSelection(saved.projectId)]);
    if (report !== saved || !current()) return;
    if (!peers.length) {
      toast('先在「基线论文检索」为本稿绑定同行论文。');
      byId('reviewBaselineBtn').click();
      return;
    }
    const config = configs.find(item => item.id === row.providerId);
    if (!config?.configured || remoteProvider(config) && !config.allowRemote) throw new Error('请在 API 接口启用此报告的模型。');
    const remote = remoteProvider(config);
    const destination = `${config.label} · ${row.model}`;
    const title = remote ? '确认发送同行对照材料' : '生成同行对照结论';
    const message = `${remote ? '发送至 ' : '使用 '}${destination}\n${saved.section || getProject().name || getProject().filename || '当前稿件'}的带页码全文\n同行摘录 · ${peers.map(peer => peer.title || peer.file).join('、')}`;
    if (!await confirmAction(title, message, remote ? '发送并对照' : '生成结论')) return;
    if (report !== saved || !current() || isDirty() || comparing.has(row.id) || mutationPending(saved.projectId)) return;
    comparing.add(row.id);
    render();
    try {
      if (row.model !== config.model) {
        const {models} = await api(`/providers/${encodeURIComponent(row.providerId)}/models`);
        if (!models.includes(row.model)) throw new Error('此报告使用的模型已不可选，请用可用模型审稿。');
      }
      if (report !== saved || !current() || isDirty()) return;
      const next = await api(`/reviews/${encodeURIComponent(saved.id)}/peer-conclusion`, {method: 'POST', body: {
        projectId: saved.projectId, reportId: row.id, confirmed: true, allowRemote: remote,
        providerBinding: {kind: config.kind, baseUrl: config.baseUrl, model: row.model, pdfContextMode: config.pdfContextMode},
        peerSelections: peers.map(({paperId, page, chunkId, method}) => ({paperId, page, chunkId, method})),
      }});
      if (report === saved && showingProject(saved.projectId)) showReport(next, false);
    } finally {
      comparing.delete(row.id);
      if (showingProject(saved.projectId)) render();
    }
  }

  function selectChapter(block) {
    const id = isSection(block) ? block.id : block?.sectionId;
    if (id && [...chapter.options].some(option => option.value === id)) chapter.value = id;
  }

  function syncReviewScope() {
    const wholePaper = getProject()?.kind === 'pdf' || activeReviewProfile() === checklistReviewProfile;
    scope.querySelector('option[value="section"]').hidden = wholePaper;
    if (wholePaper) scope.value = 'paper';
    visible(chapter, scope.value === 'section');
  }

  async function sync(force = false) {
    if (!active) return;
    const project = getProject();
    const key = JSON.stringify([project?.id, project?.revision, project?.build?.id]);
    if (key !== shownKey) {
      shownKey = key;
      clearConfirmation();
      syncReviewScope();
      const sections = project?.blocks.filter(isSection) ?? [];
      chapter.replaceChildren(...sections.map(block => {
        const option = element('option', '', rewriteSectionTitle(block));
        option.value = block.id;
        return option;
      }));
      selectChapter(getTarget()?.block);
      force = true;
    }
    if (loadedId === project?.id) {
      if (force) render();
      else renderStatus();
      return;
    }
    loadedId = project?.id;
    ++historyVersion;
    rounds = [];
    transient = undefined;
    showReport(undefined);
    sort.value = 'severity';
    const version = ++readVersion;
    loading = Boolean(project);
    loadingId = undefined;
    render();
    if (!project) return;
    try {
      const [found] = await Promise.all([api(reviewUrl(project.id)), refreshHistory(project.id)]);
      if (version === readVersion && showingProject(project.id)) showReport(found);
    } catch (error) {
      if (version === readVersion && showingProject(project.id)) {
        loadedId = undefined;
        throw error;
      }
    } finally {
      if (version === readVersion) {
        loading = false;
        render();
      }
    }
  }

  function clearConfirmation() {
    if (confirmation.classList.contains('hidden')) return;
    confirmRequest = undefined;
    confirmation.replaceChildren();
    visible(confirmation, false);
    control.setAttribute('aria-expanded', 'false');
  }

  function showConfirmation(title, description, label, action) {
    const cancel = button('取消', () => {
      clearConfirmation();
      control.focus();
    }, 'secondary-button');
    cancel.id = 'reviewCancelBtn';
    const confirm = button(label, action, 'primary-button');
    confirm.id = 'reviewConfirmBtn';
    const actions = element('div', 'review-confirmation-actions');
    actions.append(cancel, confirm);
    confirmation.replaceChildren(element('h3', 'review-confirmation-title', title),
      element('p', 'review-confirmation-text studio-prose', description), actions);
    visible(confirmation, true);
    control.setAttribute('aria-expanded', 'true');
    confirm.focus();
  }

  function reviewDispatch() {
    const {selectedAgents, configured, missing, modelOverrides} = selectedModels();
    if (!selectedAgents.length || missing.length) return null;
    const project = getProject();
    const reviewProfile = activeReviewProfile();
    const reviewPrompt = activeReviewPrompt();
    const checklist = reviewProfile === checklistReviewProfile;
    const section = !checklist && project.kind !== 'pdf' && scope.value === 'section';
    const blockId = section ? chapter.value : undefined;
    if (section && !blockId) return null;
    const allowRemote = configured.some(remoteProvider);
    const pdf = section ? null : describePdfContext(configured);
    const models = configured.map(config => config.label + ' · ' + config.model).join('\n');
    const range = section ? '发送章节源码 · ' + chapter.options[chapter.selectedIndex]?.textContent :
      project.kind === 'pdf' ? '发送范围 · ' + project.filename + '（整篇）' : '发送范围 · 当前修订的整篇 PDF';
    const peerSelection = includePeers.checked ? getPeerSelection() : [];
    const peerDescription = peerSelection.length
      ? `同行证据摘录 · ${[...new Set(peerSelection.map(({title, method}) => [title, method].filter(Boolean).join(' · ')))].join('、')}`
      : includePeers.checked ? '本稿同行文库为空。' : '';
    const formatDescription = checklist ? `${checklistContextDescription} 逐项核查 91 项，只报告可定位的弱点。`
      : !section ? '整篇审稿将按优势 10、劣势 30、问题 15 的目标分项检查。各分项使用带页码的全文，仅保留可定位的意见。' : '';
    const providerBindings = Object.fromEntries(configured.map(({id, kind, baseUrl, model, pdfContextMode}) =>
      [id, {kind, baseUrl, model, pdfContextMode}]));
    const body = {scope: section ? 'section' : 'paper', blockId, allowRemote, includePeers: Boolean(peerSelection.length), reviewProfile,
      ...(reviewPrompt ? {reviewPrompt} : {}),
      providerIds: selectedAgents, modelOverrides, providerBindings, ...(pdf ? {pdfContextModes: pdf.modes} : {}),
      ...(!section ? {reviewFormat: 'conference'} : {}),
      ...(peerSelection.length ? {peerSelections: peerSelection.map(({paperId, page, chunkId, method}) => ({paperId, page, chunkId, method}))} : {})};
    return {project, body, description: [range, checklist ? models : pdf?.description ?? models, `审稿模板 · ${reviewProfileLabel(reviewProfile)}`,
      reviewPrompt && `附加自定义提示词 · ${reviewPrompt.length} 字`,
      formatDescription, peerDescription].filter(Boolean).join('\n'),
      signature: JSON.stringify([body, configured.map(({id, model, baseUrl, allowRemote}) => [id, model, baseUrl, allowRemote])])};
  }

  async function run() {
    if (!active || !ready() || pending || mutationPending(getProject()?.id)) return;
    if (!confirmation.classList.contains('hidden')) {
      clearConfirmation();
      return;
    }
    const projectId = getProject()?.id;
    if (includePeers.checked) await loadPeerSelection?.(projectId);
    if (!active || !ready() || projectId !== getProject()?.id || !confirmation.classList.contains('hidden')) return;
    const request = reviewDispatch();
    if (!request) {
      showConfirmation('配置审稿模型', '请选择已配置的模型，或打开 API 配置。', '打开 API 配置', () => {
        clearConfirmation();
        return openSettings();
      });
      return;
    }
    confirmRequest = request;
    showConfirmation('确认审稿范围', request.description, request.body.allowRemote ? '发送并审稿' : '开始审稿', async () => {
      if (confirmRequest !== request) return;
      if (includePeers.checked) await loadPeerSelection?.(projectId);
      if (confirmRequest !== request || projectId !== getProject()?.id) return;
      const changed = !ready() || reviewDispatch()?.signature !== request.signature;
      clearConfirmation();
      if (changed) throw new Error('审稿范围、模型或模板已变化，请重新确认。');
      return runRequest(request.project, request.body);
    });
  }

  async function runRequest(project, body) {
    if (!active || !ready() || project.id !== getProject()?.id || project.revision !== getProject()?.revision ||
        project.build.id !== getProject()?.build?.id || pending || mutationPending(project.id)) throw new Error('论文或审稿状态已变化，请重新确认审稿范围。');
    const selectionAtStart = readVersion;
    pending = {id: project.id};
    render();
    try {
      const input = {
        projectId: project.id, baseRevision: project.revision, buildId: project.build.id,
        ...body,
      };
      if (body.externalText === undefined) return await startReviewJob([input]);
      const completed = await api('/reviews', {method: 'POST', body: input});
      if (showingProject(completed.projectId)) {
        transient = completed.id ? undefined : completed;
        rememberRound(completed);
        if (readVersion === selectionAtStart) {
          ++readVersion;
          loading = false;
          loadingId = undefined;
          showReport(completed);
        }
        render();
        await refreshHistory(completed.projectId).catch(error => toast(`无法刷新审稿历史。${error.message}`, true));
      }
    } finally {
      pending = undefined;
      render();
    }
  }

  async function openExternalReview() {
    if (!ready() || !active || pending || mutationPending(getProject()?.id)) return;
    clearConfirmation();
    const modelNames = Object.keys(apiKeyProviderLabels);
    const choices = modelNames.map(id => providers.find(row => row.id === id))
      .filter(row => row?.configured && (!remoteProvider(row) || row.allowRemote));
    if (!choices.length) {
      if (await confirmAction('配置整理模型', '请在 API 配置中启用一个可用模型。', '打开 API 配置')) await openSettings();
      return;
    }
    const project = getProject();
    const section = project.kind !== 'pdf' && scope.value === 'section';
    const blockId = section ? chapter.value : undefined;
    const pane = element('div', 'space-y-3');
    const picker = select(choices.map(config => [config.id, `${config.label} · ${config.model}`]), choices[0].id);
    const source = input('', 'text', '审稿人或原生成模型');
    source.maxLength = 120;
    const paste = element('textarea', 'form-input');
    paste.id = 'externalReviewText';
    paste.rows = 10;
    paste.maxLength = 30000;
    const submit = button('确认并整理', async () => {
      if (!paste.value.trim()) throw new Error('请粘贴要整理的外部审稿意见。');
      const model = choices.find(item => item.id === picker.value);
      const context = section ? null : describePdfContext([model]);
      const body = {scope: section ? 'section' : 'paper', blockId,
        allowRemote: remoteProvider(model), providerIds: [model.id],
        ...(context ? {pdfContextModes: context.modes} : {}), externalText: paste.value, externalSource: source.value};
      submit.disabled = true;
      try {
        await runRequest(project, body);
        if (pane.isConnected) closeDialog('workspaceModal');
        toast('已整理并加入审稿候选');
      } finally { submit.disabled = false; }
    }, 'primary-button');
    const transfer = element('p', 'studio-note text-xs');
    const describe = () => {
      const model = choices.find(item => item.id === picker.value);
      const range = section ? '所选章节源码' : model.pdfContextMode === 'file' ? '完整 PDF 文件' : 'PDF 全文文字';
      transfer.textContent = `发送范围 · 粘贴的意见及${range}`;
    };
    describe();
    listen(picker, 'change', describe);
    pane.append(field('整理模型', picker), field('意见来源（可选）', source), field('外部审稿意见', paste), transfer, submit);
    workspace('导入外部审稿意见', pane);
  }

  function handoff(issue) {
    if (!canHandoff(issue)) return;
    return onEdit(issue, report);
  }

  function focusIssue(card) {
    card.focus({preventScroll: true});
    const view = results.getBoundingClientRect();
    const bounds = card.getBoundingClientRect();
    const top = Math.max(view.top, toolbar.getBoundingClientRect().bottom) + 8;
    const bottom = view.bottom - 8;
    if (bounds.top < top || bounds.height > bottom - top) results.scrollTop += bounds.top - top;
    else if (bounds.bottom > bottom) results.scrollTop += bounds.bottom - bottom;
  }

  listen(document, 'keydown', event => {
    const key = event.key.toLowerCase();
    if (!active || event.defaultPrevented || event.isComposing || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey ||
        !['j', 'k', 'e'].includes(key) || !results.getClientRects().length || document.querySelector('dialog[open]') ||
        ['apiModal', 'kbModal', 'workspaceModal'].some(id => !byId(id).classList.contains('hidden'))) return;
    if (event.target instanceof Element &&
        event.target.closest('#reviewConfirmation, input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    const cards = issueCards.filter(({card}) => !card.closest('details:not([open])') && card.getClientRects().length);
    if (!cards.length) return;
    const currentIndex = cards.findIndex(entry => entry.id === activeIssue);
    if (key === 'e') {
      const entry = cards[currentIndex];
      if (!entry || !canHandoff(entry.issue)) return;
      event.preventDefault();
      return handoff(entry.issue);
    }
    event.preventDefault();
    const nextIndex = currentIndex < 0 ? (key === 'j' ? 0 : cards.length - 1) : currentIndex + (key === 'j' ? 1 : -1);
    const entry = cards[nextIndex];
    if (!entry) return;
    focusIssue(entry.card);
    return entry.reveal();
  });
  listen(scope, 'change', () => { syncReviewScope(); clearConfirmation(); renderStatus(); });
  listen(chapter, 'change', () => { clearConfirmation(); renderStatus(); });
  listen(includePeers, 'change', clearConfirmation);
  listen(historySelect, 'change', () => selectRound(historySelect.value));
  listen(source, 'change', () => { renderReport(); results.scrollTop = 0; });
  listen(sort, 'change', () => { renderReport(); results.scrollTop = 0; });
  listen(control, 'click', run);
  listen(inject, 'click', openExternalReview);
  return {
    sync,
    jobResults,
    updateJobStatus() {
      renderStatus();
      deleteRound.disabled = mutationPending(loadedId);
    },
    setActive(value) {
      active = value;
      if (active) return sync(true);
      if (loadedId !== getProject()?.id) loadedId = undefined;
      visible(history, false);
      briefLookup = undefined;
      clearConfirmation();
      evidenceVersion++;
    },
    renderBrief(holder) {
      const saved = report;
      const rows = !loading && saved?.projectId === getProject()?.id ? saved?.reports ?? [] : [];
      const coverage = Math.max(0, ...rows.map(reviewBriefCoverage));
      const lookup = rows.length && findBriefFallback(saved, coverage);
      const match = lookup?.match;
      const stillSelected = () => saved === report && (!match || briefLookup === lookup);
      holder.append(reviewBrief(match ? [match.row] : rows, anchor => locate(anchor, stillSelected), {
        pending: loading || lookup?.pending, hasReport: Boolean(saved),
        ...(match ? {provenance: `同版本审稿 · ${roundLabel(match.round)}`} : {}),
      }));
    },
  };
}
