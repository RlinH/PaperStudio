import {api} from '/client.mjs';
import {providerName, remoteProvider, translationProvider} from '/providers.mjs';
import {byId, confirmAction, listen, visible} from '/ui.mjs';

const preferenceKey = (project, provider) =>
  `paperstudio.pretranslation.${JSON.stringify([project.id, provider?.id, provider?.baseUrl, provider?.model])}`;

export function setupPretranslation({getProject, openSettings}) {
  const control = byId('pretranslationToggle');
  const summary = byId('pretranslationStatus');
  const progress = byId('pretranslationProgress');
  const listeners = new Set();
  let context;
  let state;
  let timer;
  let pollVersion = 0;
  let transition = Promise.resolve();

  const labels = {
    waiting: '启用预译', unconfigured: '配置翻译', running: '暂停预译',
    paused: '继续预译', failed: '重试预译', done: '关闭自动预译', starting: '启动预译…', building: '等待编译',
  };

  function publish(next) {
    if (next) next = {...next, providerModel: context.provider?.model, providerBaseUrl: context.provider?.baseUrl};
    state = next;
    const show = Boolean(next && next.status !== 'empty');
    visible(control, show);
    visible(summary, show);
    visible(progress, show && ['running', 'paused', 'done', 'failed'].includes(next.status) && next.total > 0);
    if (show) {
      const count = `${next.done}/${next.total}`;
      control.textContent = labels[next.status];
      control.disabled = ['starting', 'building'].includes(next.status);
      const reused = next.reused ? ` · 复用 ${next.reused}` : '';
      summary.textContent = {
        waiting: '自动预译需确认', unconfigured: '待配置翻译模型', starting: '正在检查译文缓存',
        running: `预译 ${count} · ${next.concurrency} 路${reused}`, paused: `预译暂停 ${count}`,
        done: `预译完成 ${count}${reused}`, failed: `${next.error || '预译失败'}${next.total ? ` · ${count}` : ''}`,
        building: '最新 PDF 编译成功后检查译文缓存',
      }[next.status];
      summary.classList.toggle('studio-error', next.status === 'failed');
      summary.title = next.error || summary.textContent;
      progress.max = next.total || 1;
      progress.value = next.done;
    }
    for (const notify of listeners) notify(next);
  }

  function set(context, status, patch = {}) {
    publish({
      projectId: context.project.id, revision: context.project.revision, providerId: context.provider?.id,
      total: context.total, done: 0, concurrency: context.provider?.concurrency || 2, failed: 0,
      active: 0, completedBlockIds: [], ...patch, status,
    });
  }

  function reschedule(target) {
    clearTimeout(timer);
    const version = ++pollVersion;
    if (target !== context || !(state.status === 'running' || state.active > 0)) return;
    timer = setTimeout(async () => {
      if (target !== context) return;
      try {
        const result = await api(`${target.route}?${new URLSearchParams(target.identity)}`);
        if (target !== context || version !== pollVersion) return;
        if (result) publish(result);
        else set(target, 'paused', {...state, active: 0});
        reschedule(target);
      } catch (error) {
        if (target === context && version === pollVersion) set(target, 'failed', {...state, active: 0, error: error.message});
      }
    }, 650);
  }

  function start(target) {
    clearTimeout(timer);
    pollVersion++;
    set(target, 'starting');
    async function run() {
      if (target !== context) return;
      try {
        const {baseUrl, model} = target.provider;
        const result = await api(target.route, {method: 'POST', body: {
          ...target.identity, baseUrl, model, allowRemote: target.remote,
        }});
        if (target !== context) {
          await pause(target);
          return;
        }
        publish(result);
        reschedule(target);
      } catch (error) {
        if (target === context) set(target, 'failed', {error: error.message});
      }
    }
    transition = transition.then(run, run);
    return transition;
  }

  function pause(target) {
    return api(`${target.route}/pause`, {method: 'POST', body: target.identity});
  }

  function sync() {
    const project = getProject();
    const provider = translationProvider();
    const building = project?.live && project.build?.revision !== project.revision;
    const key = project && JSON.stringify([project.id, project.revision, provider?.id, provider?.baseUrl, provider?.model,
      provider?.systemPrompt, provider?.allowRemote, provider?.configured, provider?.concurrency, Boolean(building)]);
    if (key === context?.key) return;
    const previous = context;
    if (previous?.provider?.configured && ['starting', 'running', 'failed'].includes(state?.status)) {
      transition = transition.then(() => pause(previous)).catch(() => {});
    }
    clearTimeout(timer);
    if (!project) {
      context = undefined;
      publish(undefined);
      return;
    }
    const total = project.blocks.filter(block => (block.latex || block.text)?.trim()).length;
    const target = context = {
      key, project, provider, total, remote: Boolean(provider?.configured && remoteProvider(provider)),
      storage: preferenceKey(project, provider),
      route: `/projects/${encodeURIComponent(project.id)}/pretranslation`,
      identity: {providerId: provider?.id, baseRevision: project.revision},
    };
    const allowed = localStorage.getItem(target.storage);
    if (!total) set(target, 'empty');
    else if (!provider?.configured || target.remote && !provider.allowRemote) set(target, 'unconfigured');
    else if (allowed === 'paused') set(target, 'paused');
    else if (target.remote && allowed !== 'enabled') set(target, 'waiting');
    else if (building) set(target, 'building');
    else return start(target);
  }

  async function toggle() {
    const target = context;
    if (!target || !state || ['starting', 'empty', 'building'].includes(state.status)) return;
    if (state.status === 'unconfigured') return openSettings();
    if (['running', 'done'].includes(state.status)) {
      localStorage.setItem(target.storage, 'paused');
      clearTimeout(timer);
      pollVersion++;
      const paused = await pause(target);
      if (target === context) {
        set(target, 'paused', paused || state);
        reschedule(target);
      }
      return;
    }
    if (state.status === 'waiting') {
      const name = target.project.name || target.project.main;
      const approved = await confirmAction('启用自动预翻译',
        `将「${name}」中尚无译文的内容块发送给 ${providerName(target.provider)}。此后打开该项目或修改源码时会补齐缺失的译文。可随时暂停。`,
        '同意并启用');
      if (!approved || target !== context) return;
    }
    localStorage.setItem(target.storage, 'enabled');
    if (target.project.live && target.project.build?.revision !== target.project.revision) return set(target, 'building');
    return start(target);
  }

  listen(control, 'click', toggle);
  publish(undefined);
  return {
    sync, toggle,
    isAuthorized(project, provider) {
      return Boolean(provider?.allowRemote && ['enabled', 'paused'].includes(localStorage.getItem(preferenceKey(project, provider))));
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
  };
}
