import {randomUUID} from 'node:crypto';
import {openStudioDb, serviceError} from './studio-db.mjs';

const pending = new Set(['queued', 'running']);
const now = () => new Date().toISOString();
const interruption = 'PaperStudio 已关闭，剩余审稿没有继续发送。';

function settleInterrupted(job) {
  job.status = 'interrupted';
  for (const item of job.items) {
    if (pending.has(item.status)) Object.assign(item, {status: 'interrupted', error: interruption});
  }
}

function summarizeReport(report) {
  const warnings = report.reports.flatMap(model => {
    const name = model.provider || model.model;
    if (model.error) return [`${name} · ${model.error}`];
    return (model.batchErrors ?? []).map(batch => `${name} · ${batch.label} · ${batch.error}`);
  });
  if (!report.id) return {status: 'failed', error: warnings[0] || '审稿没有产生可保存的结果', warnings};
  return {status: warnings.length ? 'partial' : 'completed', reviewId: report.id, warnings};
}

export function createReviewJobs(dataDir, {plan, run, emit = () => {}}) {
  const db = openStudioDb(dataDir);
  const insert = db.prepare('INSERT INTO review_jobs (id, state) VALUES (?, ?)');
  const save = db.prepare('UPDATE review_jobs SET state = ? WHERE id = ?');
  const find = db.prepare('SELECT state FROM review_jobs WHERE id = ?');
  const recent = db.prepare('SELECT state FROM review_jobs ORDER BY sequence DESC LIMIT 30');
  const active = [];
  const reserved = new Set();
  const lifetime = new AbortController();
  let draining = false;

  function persist(job) {
    job.updatedAt = now();
    job.completedUnits = job.items.reduce((total, item) => total + item.completedUnits, 0);
    save.run(JSON.stringify(job), job.id);
    emit({type: 'review-job', jobId: job.id, status: job.status});
  }

  for (const row of db.prepare(`SELECT state FROM review_jobs WHERE json_extract(state, '$.status') IN ('queued','running')`).all()) {
    const job = JSON.parse(row.state);
    settleInterrupted(job);
    persist(job);
  }

  async function drain() {
    if (draining || lifetime.signal.aborted) return;
    draining = true;
    try {
      while (active.length) {
        const {job, work} = active[0];
        job.status = 'running';
        for (const [index, item] of job.items.entries()) {
          item.status = 'running';
          persist(job);
          try {
            const report = await run(work[index].input, {
              signal: lifetime.signal,
              expectedFingerprint: work[index].fingerprint,
              onProgress() {
                if (lifetime.signal.aborted || item.status !== 'running' || item.completedUnits >= item.totalUnits) return;
                item.completedUnits++;
                persist(job);
              },
            });
            if (lifetime.signal.aborted) return;
            Object.assign(item, summarizeReport(report));
          } catch (failure) {
            if (lifetime.signal.aborted) return;
            Object.assign(item, {status: 'failed', error: failure.status ? failure.message : '无法完成此项目的审稿'});
          }
          item.completedUnits = item.totalUnits;
          reserved.delete(item.projectId);
          persist(job);
        }
        job.status = job.items.every(item => item.status === 'completed') ? 'completed'
          : job.items.some(item => item.reviewId) ? 'partial' : 'failed';
        persist(job);
        active.shift();
      }
    } finally {
      draining = false;
    }
  }

  function enqueue(items, projects) {
    if (lifetime.signal.aborted) throw serviceError('审稿队列已关闭', 503, 'REVIEW_QUEUE_CLOSED');
    if (!Array.isArray(items) || !items.length || items.length > 50) throw serviceError('每次请选择 1 至 50 个项目');
    if (active.length >= 6) throw serviceError('审稿队列已满，请等待正在进行的任务', 429, 'REVIEW_QUEUE_LIMIT');
    const titles = new Map(projects.map(project => [project.id, project.name || project.filename || project.id]));
    const seen = new Set();
    const work = items.map(input => {
      if (!input || typeof input.projectId !== 'string' || !titles.has(input.projectId) || !['paper', 'section'].includes(input.scope)) {
        throw serviceError('审稿项目或范围无效');
      }
      if (seen.has(input.projectId)) throw serviceError('一轮审稿中每个项目只能出现一次');
      if (reserved.has(input.projectId)) throw serviceError('选中的项目已在审稿队列中', 409, 'REVIEW_IN_PROGRESS');
      seen.add(input.projectId);
      return {input, ...plan(input)};
    });
    const date = now();
    const job = {
      id: randomUUID(), status: 'queued', createdAt: date, updatedAt: date, completedUnits: 0,
      totalUnits: work.reduce((sum, entry) => sum + entry.totalUnits, 0),
      items: work.map(({input, totalUnits}) => ({projectId: input.projectId, title: titles.get(input.projectId),
        status: 'queued', completedUnits: 0, totalUnits})),
    };
    insert.run(job.id, JSON.stringify(job));
    for (const id of seen) reserved.add(id);
    active.push({job, work});
    emit({type: 'review-job', jobId: job.id, status: job.status});
    queueMicrotask(() => { void drain(); });
    return structuredClone(job);
  }

  function get(id) {
    const row = find.get(id);
    if (!row) throw serviceError('找不到该审稿任务', 404, 'REVIEW_JOB_NOT_FOUND');
    return JSON.parse(row.state);
  }

  function close() {
    lifetime.abort();
    for (const {job} of active) {
      settleInterrupted(job);
      persist(job);
    }
    active.length = 0;
    reserved.clear();
    db.close();
  }

  return {enqueue, get, list: () => recent.all().map(({state}) => JSON.parse(state)), close};
}
