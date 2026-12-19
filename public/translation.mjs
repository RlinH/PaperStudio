import { api } from '/client.mjs';
import {
  byId, button, closeDialog, confirmAction, copy, element, listen, toast, visible, workspace,
} from '/ui.mjs';
import { providerName, remoteProvider, translationProvider } from '/providers.mjs';

const query = (project, block, providerId) => {
  const params = new URLSearchParams({ projectId: project.id });
  if (providerId) params.set('providerId', providerId);
  return `/blocks/${encodeURIComponent(block.id)}/translation?${params}`;
};

export function setupTranslation({ getProject, getTarget, openSettings, onRewrite, pretranslation }) {
  const pop = byId('translationPopover');
  const handle = byId('translationDragHandle');
  let current;
  let translations = new Map();
  let context;
  let progress;
  let drag;
  let positionFrame;
  let bilingualView;
  const activate = (project, block, providerId) => {
    const key = `${project.id}:${project.revision}`;
    if (key !== context) {
      translations = new Map();
      context = key;
      updateCount();
    }
    return `${key}:${block.id}:${providerId ?? ''}`;
  };

  function updateCount() {
    const size = new Set([...translations.keys()].map(key => key.split(':').at(-2))).size;
    byId('cacheIndicator').textContent = size ? `已读取 ${size} 条译文缓存` : '中英翻译缓存';
  }

  function position() {
    if (!current) return;
    const padding = 12;
    const width = pop.offsetWidth;
    const height = pop.offsetHeight;
    const clamp = (x, y) => ({
      x: Math.max(padding, Math.min(window.innerWidth - width - padding, x)),
      y: Math.max(60, Math.min(window.innerHeight - height - padding, y)),
    });
    const selection = current.selection?.getSelectionRect?.();
    const rect = selection?.width && selection.height ? selection : current.anchor?.getBoundingClientRect();
    let placement;
    if (current.manual) {
      placement = clamp(current.manual.x, current.manual.y);
    } else if (rect?.width && rect.height) {
      const offsets = [
        [rect.right + padding, rect.top],
        [rect.left - width - padding, rect.top],
        [rect.left, rect.bottom + padding],
        [rect.left, rect.top - height - padding],
      ];
      placement = offsets.map(([x, y]) => {
        const point = clamp(x, y);
        const overlapX = Math.max(0, Math.min(point.x + width, rect.right) - Math.max(point.x, rect.left));
        const overlapY = Math.max(0, Math.min(point.y + height, rect.bottom) - Math.max(point.y, rect.top));
        return { ...point, overlap: overlapX * overlapY, adjustment: Math.abs(x - point.x) + Math.abs(y - point.y) };
      }).sort((a, b) => a.overlap - b.overlap || a.adjustment - b.adjustment)[0];
    } else {
      placement = clamp((window.innerWidth - width) / 2, 86);
    }
    pop.style.left = `${placement.x}px`;
    pop.style.top = `${placement.y}px`;
  }

  function matchingProgress(project, batch = progress) {
    const provider = translationProvider();
    if (batch?.projectId === project.id && batch.revision === project.revision && batch.providerId === provider?.id &&
        batch.providerModel === provider?.model && batch.providerBaseUrl === provider?.baseUrl) return batch;
  }

  function backgroundMessage(batch) {
    if (batch?.status === 'failed') return batch.error ? `预译未完成 · ${batch.error}` : '预译失败。';
    if (batch?.status === 'running') return '正在预翻译，译文就绪后会在此显示。';
    return '该内容暂无中文缓存。';
  }

  function renderOpen({ result, loading = false, error } = {}) {
    if (!current) return;
    current.result = result;
    current.error = error;
    const batch = matchingProgress(current.project);
    const background = current.backgroundMessage = backgroundMessage(batch);
    const failure = error || (!loading && !result && batch?.status === 'failed' ? background : undefined);
    const body = byId('transPopoverBody');
    const badge = byId('translationCacheState');
    badge.textContent = result ? result.cacheHit ? '缓存命中' : '已缓存' : '';
    visible(badge, Boolean(result));
    body.replaceChildren();
    if (result) {
      body.append(element('p', 'studio-prose', result.translation));
    } else if (!failure) {
      body.append(element('p', 'studio-note', loading ? '正在读取缓存…' : background));
    }
    if (failure) body.append(element('p', 'studio-error', failure));
    if (!loading) {
      const actions = element('div', 'mt-2 flex items-center gap-2');
      actions.append(button(result ? '刷新译文' : failure ? '重试中文译文' : '生成中文译文', () => translateOpen(Boolean(result)), 'text-button'));
      if (!translationProvider()?.configured) actions.append(button('API 配置', openSettings, 'text-button'));
      body.append(actions);
    }
    const note = byId('transFormulaBox');
    note.textContent = result?.formulaNotes || '';
    visible(note, Boolean(note.textContent));
    byId('copyTransBtn').disabled = !result;
    byId('transPopoverSource').textContent = `同步块 · ${current.block.title || current.block.section || current.block.file}`;
    byId('transPopoverSource').classList.add('truncate');
    position();
  }

  async function cached(project, block, providerId = translationProvider()?.id) {
    const key = activate(project, block, providerId);
    if (translations.has(key)) return translations.get(key);
    const result = await api(query(project, block, providerId));
    if (result && key.startsWith(`${context}:`)) {
      translations.set(key, result);
      updateCount();
    }
    return result;
  }

  async function translate(project, block, provider, allowRemote, refresh = false) {
    const key = activate(project, block, provider.id);
    const result = await api('/translations', { method: 'POST', body: {
      projectId: project.id, blockId: block.id, baseRevision: project.revision, providerId: provider.id, allowRemote, refresh,
    } });
    if (key.startsWith(`${context}:`)) {
      translations.set(key, result);
      updateCount();
    }
    return result;
  }

  async function translateOpen(refresh) {
    const state = current;
    if (!state || state.loading) return;
    const provider = translationProvider();
    if (!provider?.configured) {
      await openSettings();
      return;
    }
    const allowRemote = remoteProvider(provider);
    if (allowRemote && !await confirmAction('翻译 PDF 内容块', `将 ${state.block.file} 的第 ${state.block.line}–${state.block.endLine} 行发送给 ${providerName(provider)}。`, '发送并翻译')) return;
    if (state !== current) return;
    const prior = state.result;
    state.loading = true;
    renderOpen({ loading: true });
    byId('transPopoverBody').textContent = '正在生成中文译文…';
    try {
      const result = await translate(state.project, state.block, provider, allowRemote, refresh);
      if (current === state) renderOpen({ result });
    } catch (error) {
      if (current === state) renderOpen({ result: prior, error: error.message });
      throw error;
    } finally {
      state.loading = false;
      if (current === state) refreshOpen();
    }
  }

  async function open(block, anchor, selection) {
    const project = getProject();
    if (!project || !block) return;
    const state = { project, block, anchor, selection, loading: true };
    current = state;
    visible(pop, true);
    renderOpen({ loading: true });
    try {
      const result = await cached(project, block);
      if (current === state) renderOpen({ result });
    } catch (error) {
      if (current === state) renderOpen({ error: error.message });
    } finally {
      state.loading = false;
      if (current === state) refreshOpen();
    }
  }

  function close() {
    current = undefined;
    drag = undefined;
    handle.classList.remove('dragging');
    visible(pop, false);
  }

  function renderBilingualStatus(view) {
    const batch = matchingProgress(view.project);
    view.status.textContent = batch?.total && ['running', 'paused', 'failed', 'done'].includes(batch.status)
      ? `预翻译 ${batch.done}/${batch.total} 个内容块 · ${batch.concurrency} 路并行${batch.failed ? ` · ${batch.failed} 个失败` : ''}`
      : `本地译文缓存 ${view.loaded.size} / ${view.blocks.length}`;
    view.batch.textContent = {
      running: '暂停预翻译', paused: '继续预翻译', failed: '重试失败项', done: '预翻译完成',
    }[batch?.status] || '开始预翻译';
    view.batch.disabled = ['starting', 'done'].includes(batch?.status);
  }

  async function fillBilingual(view, blocks, providerId) {
    for (const block of blocks) {
      if (bilingualView !== view || getProject()?.revision !== view.project.revision) return;
      const key = `${block.id}:${providerId ?? ''}`;
      if (view.pending.has(key)) continue;
      view.pending.add(key);
      try {
        const result = await cached(view.project, block, providerId);
        if (bilingualView !== view) return;
        view.rendered.get(block.id).textContent = [result?.translation || '暂无缓存译文', result?.formulaNotes].filter(Boolean).join('\n\n');
        if (result) view.loaded.add(block.id);
        else view.loaded.delete(block.id);
      } catch {
        if (bilingualView === view) view.rendered.get(block.id).textContent = '读取译文缓存失败';
      } finally {
        view.pending.delete(key);
      }
    }
    if (bilingualView === view) renderBilingualStatus(view);
  }

  function refreshOpen() {
    const state = current;
    if (!state || state.loading || state.result) return;
    const batch = matchingProgress(state.project);
    if (state.backgroundMessage !== backgroundMessage(batch)) renderOpen({error: state.error});
    if (!batch?.completedBlockIds?.includes(state.block.id)) return;
    state.loading = true;
    cached(state.project, state.block, batch.providerId).then(result => {
      if (current === state && result && matchingProgress(state.project, batch)) renderOpen({ result });
    }).catch(() => {}).finally(() => {
      state.loading = false;
      if (current === state && !state.result && state.backgroundMessage !== backgroundMessage(matchingProgress(state.project))) {
        renderOpen({error: state.error});
      }
    });
  }

  async function bilingual() {
    const project = getProject();
    if (!project) return;
    if (!project.blocks.length) {
      toast('当前项目没有可提取的内容块');
      return;
    }
    // Figure/table captions have their own blocks. Keep the drawing and grid code out of the reading view.
    const blocks = project.blocks.filter(block => !['figure', 'table', 'equation'].includes(block.type) &&
      (block.text?.trim() || block.latex?.trim()));
    const panel = element('div', 'space-y-3');
    const head = element('div', 'studio-row');
    const status = element('p', 'studio-note', `读取 ${blocks.length} 个内容块的本地译文缓存…`);
    head.append(status);
    const view = { project, blocks, status, loaded: new Set(), pending: new Set(), rendered: new Map() };
    const batch = button('开始预翻译', async () => {
      const authorizing = matchingProgress(project)?.status === 'waiting';
      await pretranslation.toggle();
      if (authorizing && !bilingualView && getProject()?.revision === project.revision) await bilingual();
    }, 'primary-button');
    view.batch = batch;
    head.append(batch);
    panel.append(head);
    for (const block of blocks) {
      const item = element('section', 'apple-card p-3.5 space-y-2');
      const title = element('div', 'studio-row');
      title.append(element('strong', '', block.title || block.section || block.file), button(
        'AI 重写', () => {
          closeDialog('workspaceModal');
          return onRewrite({ projectId: project.id, revision: project.revision, block });
        }, 'text-button',
      ));
      const texts = element('div', 'studio-split select-text');
      const zh = element('p', 'studio-prose rounded-lg bg-[#F5F5F7] p-2', '读取缓存中…');
      view.rendered.set(block.id, zh);
      texts.append(element('p', 'studio-prose p-2', block.text || block.latex), zh);
      item.append(title, texts);
      panel.append(item);
    }
    workspace('全篇中英对照', panel, { wide: true, onClose: () => {
      if (bilingualView === view) bilingualView = undefined;
      byId('globalBilingualBtn').classList.remove('bg-[#007AFF]/15', 'text-[#007AFF]');
    } });
    bilingualView = view;
    byId('globalBilingualBtn').classList.add('bg-[#007AFF]/15', 'text-[#007AFF]');
    renderBilingualStatus(view);
    await fillBilingual(view, blocks, translationProvider()?.id);
  }

  listen('closeTransPopoverBtn', 'click', close);
  listen('copyTransBtn', 'click', () => copy([current?.result?.translation, current?.result?.formulaNotes].filter(Boolean).join('\n')));
  listen('rewriteTransBtn', 'click', async () => {
    const state = current;
    if (!state) return;
    close();
    await onRewrite({ ...state.selection, projectId: state.project.id, revision: state.project.revision, block: state.block });
  });

  handle.title = '按住标题移动译文窗口';
  handle.addEventListener('pointerdown', event => {
    if (!current || event.button !== 0 || event.target.closest('button')) return;
    event.preventDefault();
    const { left, top } = pop.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX - left, y: event.clientY - top };
    handle.setPointerCapture(event.pointerId);
    handle.classList.add('dragging');
  });
  handle.addEventListener('pointermove', event => {
    if (!current || drag?.id !== event.pointerId) return;
    current.manual = { x: event.clientX - drag.x, y: event.clientY - drag.y };
    position();
  });
  handle.addEventListener('lostpointercapture', () => {
    drag = undefined;
    handle.classList.remove('dragging');
  });

  listen('globalBilingualBtn', 'click', bilingual);
  document.addEventListener('pointerdown', event => {
    if (current && !current.manual && !pop.contains(event.target) && !event.target.closest('.pdf-page-tools, #workspaceModal, #apiModal')) close();
  });
  window.addEventListener('resize', position);
  byId('centerContent').addEventListener('scroll', () => {
    if (!current || current.manual || positionFrame) return;
    positionFrame = requestAnimationFrame(() => {
      positionFrame = undefined;
      position();
    });
  }, { passive: true });
  pretranslation?.subscribe(state => {
    progress = state;
    const view = bilingualView;
    if (view) {
      renderBilingualStatus(view);
      const batch = matchingProgress(view.project);
      if (batch?.completedBlockIds?.length) {
        const done = new Set(batch.completedBlockIds);
        void fillBilingual(view, view.blocks.filter(block => done.has(block.id) && !view.loaded.has(block.id)), batch.providerId);
      }
    }
    refreshOpen();
  });
  return {
    open, close, bilingual, openSelected: () => {
      const target = getTarget();
      if (target) return open(target.block, target.anchor || byId('activeBlockIndicator'), target);
    },
  };
}
