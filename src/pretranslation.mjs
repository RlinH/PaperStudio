import {isLocal} from './provider.mjs';
import {serviceError} from './studio-db.mjs';

export function createPretranslation(ai) {
  let current;
  let running = Promise.resolve();

  function snapshot(job) {
    if (!job) return null;
    return {
      projectId: job.projectId, revision: job.revision, providerId: job.providerId,
      status: job.status, total: job.total, done: job.completed.size, failed: job.failed,
      active: job.active, concurrency: job.concurrency, error: job.error, reused: job.reused,
      completedBlockIds: [...job.completed],
    };
  }

  function status(projectId, providerId, revision) {
    return snapshot(current?.projectId === projectId && current.providerId === providerId &&
      current.revision === revision ? current : null);
  }

  function pause(projectId, providerId, revision) {
    if (current?.projectId === projectId && current.providerId === providerId &&
        current.revision === revision && current.status === 'running') current.status = 'paused';
    return status(projectId, providerId, revision);
  }

  function start(project, {providerId, baseRevision, allowRemote, baseUrl: approvedBase, model: approvedModel}) {
    if (project.revision !== baseRevision) throw serviceError('源码已变化，请重新加载后预翻译', 409, 'STALE_REVISION');
    if (project.live && project.build?.revision !== baseRevision) {
      throw serviceError('请等待最新 PDF 编译成功后再预译', 409, 'PRETRANSLATION_BUILD_PENDING');
    }
    const provider = ai.configs().find(item => item.id === providerId);
    if (provider?.kind === 'antigravity') throw serviceError('Antigravity 仅用于生成重写候选');
    if (!provider?.configured) throw serviceError('请先配置翻译模型', 400, 'PROVIDER_UNCONFIGURED');
    if (provider.baseUrl !== approvedBase || provider.model !== approvedModel) {
      throw serviceError('翻译模型配置已变化，请重新确认', 409, 'PRETRANSLATION_PROVIDER_CHANGED');
    }
    if (!isLocal(provider.baseUrl) && (!provider.allowRemote || allowRemote !== true)) {
      throw serviceError('请确认允许向此模型发送项目内容', 403, 'REMOTE_CONSENT_REQUIRED');
    }
    const {kind, baseUrl, model, systemPrompt} = provider;
    const expectedProvider = {kind, baseUrl, model, systemPrompt};
    const key = JSON.stringify([project.id, baseRevision, providerId, expectedProvider]);
    if (current?.key === key && current.status === 'running') return snapshot(current);
    if (current?.status === 'running') current.status = 'paused';

    const blocks = project.blocks
      .map(block => ({id: block.id, text: block.latex || block.text}))
      .filter(block => block.text?.trim());
    const job = current = {
      key, projectId: project.id, revision: baseRevision, providerId, status: 'running',
      total: blocks.length, completed: new Set(), failed: 0, active: 0, reused: 0, error: null,
      concurrency: Math.min(Math.max(1, provider.concurrency || 2), 4),
    };
    let next = 0;
    let consecutiveTimeouts = 0;
    let lastTimeout;
    async function work() {
      while (job.status === 'running' && next < blocks.length) {
        const block = blocks[next++];
        job.active++;
        try {
          const result = await ai.translate({text: block.text, projectId: job.projectId, providerId, allowRemote, expectedProvider});
          if (result.cacheHit) job.reused++;
          else consecutiveTimeouts = 0;
          job.completed.add(block.id);
        } catch (failure) {
          job.failed++;
          job.error ??= failure.status ? failure.message : '背景翻译失败';
          if (job.status !== 'running') continue;
          if (failure.code === 'PROVIDER_TIMEOUT') {
            // Repeated blocks can share one in-flight translation and the same error.
            if (failure !== lastTimeout && ++consecutiveTimeouts === 2) {
              job.error = '连续两次模型请求超时，已停止预译。可重试剩余段落。';
              job.status = 'failed';
            }
            lastTimeout = failure;
          } else if (['REMOTE_CONSENT_REQUIRED', 'PROVIDER_UNCONFIGURED', 'PRETRANSLATION_PROVIDER_CHANGED',
            'PROVIDER_HTTP_401', 'PROVIDER_HTTP_403', 'PROVIDER_HTTP_429', 'PROVIDER_NETWORK'].includes(failure.code)) {
            job.status = 'failed';
          }
        } finally {
          job.active--;
        }
      }
    }
    // Wait for the preceding batch's in-flight requests before starting another one.
    running = running.then(async () => {
      await Promise.all(Array.from({length: job.concurrency}, () => work()));
      if (job.status === 'running') job.status = job.failed ? 'failed' : 'done';
    });
    return snapshot(job);
  }

  return {
    start, status, pause,
    close() {
      if (current?.status === 'running') current.status = 'paused';
    },
  };
}
