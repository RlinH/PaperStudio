import {api} from '/client.mjs';
import {button, byId, closeDialog, element, listen, toast, visible, workspace} from '/ui.mjs';

const progressStates = new Set(['queued', 'running']);
const statusLabels = {queued: '等待审稿', running: '正在审稿', completed: '已完成', partial: '部分完成', failed: '失败', interrupted: '已中断'};
const inProgress = row => progressStates.has(row?.status);

export function setupReviewJobs({getProject, onProjectResults, onProgress, openProject}) {
  const top = byId('reviewJobsBtn');
  const jobs = new Map();
  const notices = new Map();
  let retryTimer;
  let noticeTimer;
  let request;
  let loaded = false;

  const ordered = () => [...jobs.values()].sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const isRunning = projectId => ordered().some(job => job.items.some(item => item.projectId === projectId && inProgress(item)));

  function progress(row) {
    const meter = element('progress', 'review-job-meter');
    meter.dataset.status = row.status;
    meter.max = Math.max(1, row.totalUnits);
    meter.value = row.completedUnits;
    meter.setAttribute('aria-label', '审稿批次进度');
    meter.setAttribute('aria-valuetext', `已完成 ${row.completedUnits} / ${row.totalUnits} 批`);
    return meter;
  }

  function renderCard(card) {
    const projectOnly = card.dataset.reviewJobsProgress === 'project';
    const projectId = getProject()?.id;
    const rows = ordered().flatMap(job => projectOnly ? job.items.filter(item => item.projectId === projectId) : [job]);
    const row = rows.find(inProgress) ?? rows[0];
    visible(card, Boolean(row));
    const signature = JSON.stringify(row ?? null);
    if (card.dataset.view === signature) return;
    card.dataset.view = signature;
    if (!row) return card.replaceChildren();
    const title = element('div', 'review-job-progress-label');
    title.append(element('span', '', `${projectOnly ? '' : `${row.items.length} 篇 · `}${statusLabels[row.status]}`),
      element('span', '', `${row.completedUnits} / ${row.totalUnits} 批`));
    const action = button('查看审稿任务', open, 'text-button');
    card.replaceChildren(title, progress(row), action);
  }

  function progressCard({projectOnly = false} = {}) {
    const card = element('section', 'review-job-progress hidden');
    card.dataset.reviewJobsProgress = projectOnly ? 'project' : 'all';
    renderCard(card);
    return card;
  }

  function describeJob(job, beforeOpen = () => {}) {
    const pane = element('section', 'review-job-detail');
    const heading = element('div', 'review-job-progress-label');
    heading.append(element('strong', '', `${job.items.length} 篇 · ${statusLabels[job.status]}`),
      element('span', '', `${job.completedUnits} / ${job.totalUnits} 批`));
    const items = element('ul', 'review-job-items');
    for (const item of job.items) {
      const row = element('li', 'review-job-item');
      const label = element('div', 'review-job-item-label');
      label.append(element('strong', '', item.title || '论文'),
        element('span', '', `${statusLabels[item.status]} · ${item.completedUnits} / ${item.totalUnits} 批`));
      row.append(label);
      if (item.reviewId) row.append(button('打开报告', async () => {
        beforeOpen();
        closeDialog('workspaceModal');
        await openProject(item);
      }, 'text-button'));
      for (const note of new Set([item.error, ...(item.warnings ?? [])].filter(Boolean))) {
        row.append(element('p', 'studio-error studio-prose', typeof note === 'string' ? note : note.message ?? '审稿批次失败'));
      }
      items.append(row);
    }
    pane.append(heading);
    const date = new Date(inProgress(job) ? job.createdAt : job.updatedAt);
    if (Number.isFinite(date.getTime())) pane.append(element('p', 'studio-note',
      `${inProgress(job) ? '提交时间' : '结束时间'} · ${date.toLocaleString('zh-CN', {hour12: false})}`));
    pane.append(progress(job), items);
    return pane;
  }

  function renderDetails(detail) {
    const sequence = ordered().slice(0, 12);
    const signature = JSON.stringify(sequence);
    if (detail.dataset.view === signature) return;
    detail.dataset.view = signature;
    detail.replaceChildren(...(sequence.length ? sequence.map(job => describeJob(job)) : [element('p', 'studio-note', '暂无审稿任务。')]));
  }

  function refreshView() {
    for (const card of document.querySelectorAll('[data-review-jobs-progress]')) renderCard(card);
    const detail = byId('reviewJobsDetail');
    if (detail && !byId('workspaceModal').classList.contains('hidden')) renderDetails(detail);
    if (!top) return;
    const active = ordered().filter(inProgress);
    const totals = active.reduce(([done, total], job) => [done + job.completedUnits, total + job.totalUnits], [0, 0]);
    visible(top, Boolean(jobs.size));
    top.textContent = active.length ? `审稿 ${totals[0]}/${totals[1]}` : '审稿任务';
    top.setAttribute('aria-label', active.length ? `审稿任务，已完成 ${totals[0]} / ${totals[1]} 批` : '审稿任务');
  }

  function open() {
    const detail = element('div', 'review-job-list');
    detail.id = 'reviewJobsDetail';
    renderDetails(detail);
    workspace('审稿任务', detail, {onClose: scheduleNotice});
  }

  function scheduleNotice() {
    if (noticeTimer || ![...notices.values()].includes('pending')) return;
    noticeTimer = setTimeout(showNotice, 600);
  }

  function showNotice() {
    noticeTimer = undefined;
    const done = ordered().reverse().find(job => notices.get(job.id) === 'pending');
    if (!done) return;
    const projectsOpen = Boolean(byId('projectLibrary') && !byId('workspaceModal').classList.contains('hidden'));
    const openModals = ['apiModal', 'kbModal', 'reviewConfirmation'];
    if (!projectsOpen) openModals.push('workspaceModal');
    const modalOpen = openModals.some(id => byId(id)?.classList.contains('hidden') === false) || document.querySelector('dialog[open]');
    if (modalOpen || document.hidden) return scheduleNotice();
    const completed = done.items.filter(item => item.status === 'completed').length;
    const partial = done.items.filter(item => item.status === 'partial').length;
    const failed = done.items.length - completed - partial;
    const noticeTitle = done.status === 'failed' ? '审稿失败' : done.status === 'interrupted' ? '审稿已中断' : '审稿完成';
    const pane = element('div', 'review-job-list');
    pane.append(element('p', 'studio-prose', `完成 ${completed} 篇 · 部分完成 ${partial} 篇 · 失败或中断 ${failed} 篇`));
    notices.set(done.id, 'shown');
    if (projectsOpen) {
      const dialog = element('dialog', 'review-job-notice');
      dialog.id = 'reviewJobCompletion';
      const title = element('h2', '', noticeTitle);
      title.id = 'reviewJobCompletionTitle';
      dialog.setAttribute('aria-labelledby', title.id);
      const close = button('关闭', () => dialog.close());
      const heading = element('header', 'review-job-progress-label');
      heading.append(title, close);
      pane.append(describeJob(done, () => dialog.close()));
      dialog.append(heading, pane);
      dialog.addEventListener('close', () => {
        dialog.remove();
        scheduleNotice();
      }, {once: true});
      document.body.append(dialog);
      dialog.showModal();
      close.focus();
    } else {
      pane.append(describeJob(done));
      workspace(noticeTitle, pane, {onClose: scheduleNotice});
    }
  }

  function merge(incoming, accepted = false) {
    const settled = [];
    for (let job of incoming) {
      const previous = jobs.get(job.id);
      if (previous && (previous.updatedAt > job.updatedAt ||
          previous.completedUnits > job.completedUnits || (!inProgress(previous) && inProgress(job)))) {
        if (!accepted) continue;
        job = previous;
      }
      jobs.set(job.id, job);
      if (!notices.has(job.id) && !inProgress(job) && (accepted || inProgress(previous))) notices.set(job.id, 'pending');
      for (const item of job.items) {
        const before = previous?.items.find(row => row.projectId === item.projectId);
        if (item.reviewId && !inProgress(item) && (inProgress(before) || accepted)) settled.push(item);
      }
    }
    refreshView();
    onProgress?.();
    for (const item of settled) Promise.resolve(onProjectResults?.(item)).catch(error => toast(error.message, true));
    scheduleNotice();
  }

  function schedulePoll() {
    if (retryTimer || (loaded && !ordered().some(inProgress))) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      restore().catch(() => {});
    }, 1100);
  }

  function restore() {
    request ??= api('/review-jobs').then(incoming => {
      loaded = true;
      merge(incoming);
    }).finally(() => {
      request = undefined;
      schedulePoll();
    });
    return request;
  }

  async function start(items) {
    const job = await api('/review-jobs', {method: 'POST', body: {items}});
    merge([job], true);
    schedulePoll();
    return job;
  }

  if (top) listen(top, 'click', open);
  byId('reviewStatus').before(progressCard({projectOnly: true}));
  return {start, isRunning, open, progressCard, refreshView, restore};
}
