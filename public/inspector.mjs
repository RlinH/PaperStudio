import { api } from '/client.mjs';
import {
  byId, button, checkbox, confirmAction, copy, diff, element, field, formatDuration, icon, icons,
  closeDialog, input, listen, select, toast, visible, workspace,
} from '/ui.mjs';
import { apiKeyProviderLabels, providerName, providers, remoteProvider } from '/providers.mjs';
import { openChartDialog } from '/figures.mjs';
import { buildRewritePrompt, rewriteSectionTitle, sectionInstruction } from '/rewrite-prompt.mjs';
import { formatRewriteUsage } from '/rewrite-usage.mjs';
import { hasModelTiers, modelForTier, modelTierLabels } from '/model-tiers.mjs';

const scopeLabels = { paragraph: '段落重写', sentence: '选区重写', section: 'Section 重写', artifact: '表格/图表重绘', table: '表格排版' };
const jobLabels = { queued: '排队中', running: '生成中', ready: '候选已就绪', partial: '部分完成', failed: '失败', cancelled: '已取消' };
const activeStatus = status => status === 'queued' || status === 'running';
const urlFor = id => `/candidates/${encodeURIComponent(id)}`;
const agentIds = () => Object.keys(apiKeyProviderLabels);
const asText = value => typeof value === 'string' ? value : value?.message || String(value);
const candidateName = row => row.externalTitle ? `${row.externalTitle} · 外部注入 · Qwen` : [row.provider, row.model].filter(Boolean).join(' · ');
const sameTarget = (a, b) => a.projectId === b.projectId && a.baseRevision === b.baseRevision &&
  ['file', 'start', 'end', 'hash'].every(key => a.target[key] === b.target[key]);
const isRewriteSection = block => block.type === 'section' || block.type === 'abstract';
const sectionProjectKey = project => JSON.stringify([project?.id, project?.revision]);
const catalogKey = config => JSON.stringify([config.kind, config.baseUrl, config.allowRemote, config.hasKey]);

function sectionChoices(sections) {
  return sections.map(block => {
    const title = rewriteSectionTitle(block);
    const duplicate = sections.some(other => other.id !== block.id && rewriteSectionTitle(other) === title);
    return [block.id, duplicate ? `${title} (${block.file}:${block.line})` : title];
  });
}

export function describePdfContext(configs) {
  const modes = Object.fromEntries(configs.map(config => [config.id, config.pdfContextMode === 'file' ? 'file' : 'text']));
  const description = configs.map(config => `${config.label} · ${config.model} · ${modes[config.id] === 'file' ? '完整 PDF 文件' : '提取 PDF 全文文字'}`).join('\n');
  return { modes, description };
}

export function setupInspector({ getProject, getTarget, getReferences, canApply, canInject, onApplied, showCompile, showPdf, showPdfPair, openSettings }) {
  let boardKey = '';
  let requestId = 0;
  let candidates = [];
  let selectedId;
  let starting = false;
  let applying = false;
  let selectedSection;
  let batchSelection;
  let drawnSections;
  let drawnSelection;
  let pdfContextBuildId;
  let manualAgents;
  let modelTier;
  let tierAgents;
  let pendingComparison;
  let updateComparisonFooter;
  const tierCatalogs = new Map();
  const tierSlider = byId('rewriteModelTier');
  const tierLabels = byId('rewriteModelTierLabels');
  tierLabels.replaceChildren(...modelTierLabels.map(label => element('span', '', label)));
  const providerFor = id => providers.find(config => config.id === id);
  const configuredAgents = () => agentIds().filter(id => providerFor(id)?.configured);
  function activeAgents() {
    if (modelTier !== undefined) return tierAgents;
    if (manualAgents) return manualAgents;
    const ready = configuredAgents();
    return new Set(ready.includes('qwen') ? ['qwen'] : ready.length ? ready : ['gemini']);
  }
  function catalogFor(config) {
    const entry = tierCatalogs.get(config?.id);
    if (entry && entry.key === catalogKey(config)) return entry;
  }
  function tierModel(config) {
    if (config?.configured && !hasModelTiers(config.id)) return config.model;
    const entry = catalogFor(config);
    return config?.configured && entry?.models ? modelForTier(config.id, entry.models, modelTier) : null;
  }
  function loadTierCatalogs(retry = false) {
    if (modelTier === undefined) return;
    for (const id of configuredAgents()) {
      if (!hasModelTiers(id)) continue;
      const config = providerFor(id);
      const previous = catalogFor(config);
      if (previous && !(retry && previous.error)) continue;
      const entry = {key: catalogKey(config)};
      tierCatalogs.set(id, entry);
      void api(`/providers/${encodeURIComponent(id)}/models`).then(
        ({models}) => { entry.models = models; },
        error => { entry.error = error.message; },
      ).then(() => {
        if (tierCatalogs.get(id) !== entry) return;
        renderAgents();
        renderFooter();
      });
    }
  }
  function chooseTier() {
    const next = tierSlider.valueAsNumber;
    if (next === modelTier) return;
    if (modelTier === undefined) tierAgents = new Set(configuredAgents());
    modelTier = next;
    renderAgents();
    renderFooter();
  }
  const jobs = new Map();
  const jobIds = new Set();
  const rejected = new Set();
  const favorite = new Set();
  const deleting = new Set();
  for (const [key, target] of [['jobs', jobIds], ['rejected', rejected], ['favorite', favorite]]) {
    try {
      for (const id of JSON.parse(localStorage.getItem(`paperstudio.${key}`) || '[]')) target.add(id);
    } catch { /* A fresh session can recreate these UI lists. */ }
  }
  const persist = (key, values) => localStorage.setItem(`paperstudio.${key}`, JSON.stringify([...values].slice(-60)));
  const scope = () => byId('rewriteScopeSelect').value;
  const candidate = () => candidates.find(row => row.id === selectedId);
  const fullPdfContext = byId('rewriteFullPdfContext');
  function getSectionTarget() {
    const project = getProject();
    const active = getTarget()?.block;
    const currentSectionId = active?.type === 'abstract' ? active.id : active?.sectionId;
    const selectedSectionId = selectedSection?.projectId === project?.id ? selectedSection?.blockId : undefined;
    const sections = project?.blocks.filter(isRewriteSection) ?? [];
    const section = sections.find(block => block.id === selectedSectionId)
      ?? sections.find(block => block.id === currentSectionId)
      ?? sections[0];
    return section ? { projectId: project.id, revision: project.revision, block: section } : null;
  }

  function checkedSections(target) {
    const project = getProject();
    const ids = batchSelection?.projectId === project?.id ? batchSelection?.ids : undefined;
    return project?.blocks.filter(block => isRewriteSection(block) && (ids ? ids.has(block.id) : block.id === target?.block.id)) ?? [];
  }

  function getRewriteTarget() {
    return scope() === 'section' ? getSectionTarget() : getTarget();
  }

  async function openExternalInjection() {
    const project = getProject();
    const target = getSectionTarget();
    if (!target) throw new Error('请先打开包含章节的论文。');
    if (!canInject() || applying) throw new Error('请保存源码并等待当前操作完成。');
    const qwen = providerFor('qwen');
    const pane = element('div', 'space-y-3');
    if (!qwen?.configured || remoteProvider(qwen) && !qwen.allowRemote) {
      pane.append(element('p', 'studio-prose', '请在 API 配置中保存 Qwen 的模型，并启用该服务所需的远程请求。'),
        button('打开 API 配置', () => { closeDialog('workspaceModal'); openSettings(); }, 'primary-button'));
      workspace('外部注入', pane);
      return;
    }
    const chooser = select(sectionChoices(project.blocks.filter(isRewriteSection)), target.block.id);
    chooser.id = 'externalInjectionSection';
    const paste = element('textarea', 'form-input');
    paste.id = 'externalInjectionText';
    paste.rows = 10;
    paste.maxLength = 30_000;
    paste.placeholder = '粘贴正文或含多个版本、标题和点评的完整回答';
    const note = element('p', 'studio-note select-text', `${qwen.model} · ${qwen.baseUrl}`);
    const status = element('p', 'studio-note');
    status.setAttribute('role', 'status');
    const controller = new AbortController();
    const submit = button('用 Qwen 整理并加入候选', async () => {
      if (!paste.value.trim()) throw new Error('请粘贴要注入的正文或改写方案。');
      if (!canInject() || applying || sectionProjectKey(getProject()) !== sectionProjectKey(project)) {
        throw new Error('项目状态已变化，请重新打开外部注入。');
      }
      const blockId = chooser.value;
      const {kind, baseUrl, model} = qwen;
      submit.disabled = chooser.disabled = paste.readOnly = true;
      status.textContent = 'Qwen 正在识别并整理候选…';
      try {
        const {candidates: rows, usage} = await api('/external-injections', {method: 'POST', signal: controller.signal, body: {
          projectId: project.id, baseRevision: project.revision, blockId, externalText: paste.value,
          provider: {kind, baseUrl, model}, allowRemote: remoteProvider(qwen),
        }});
        if (!rows.length) {
          status.textContent = '未识别到可用于该章节的正文。' + formatRewriteUsage([usage]);
          return;
        }
        closeDialog('workspaceModal');
        toast(`已加入 ${rows.length} 个外部候选`);
        if (!canInject() || sectionProjectKey(getProject()) !== sectionProjectKey(project)) return;
        setScope('section');
        await selectSection(blockId);
        if (byId('workspaceModal').classList.contains('hidden')) compare(rows[0].id);
      } catch (error) {
        if (controller.signal.aborted) {
          if (error.name !== 'AbortError') throw error;
          return;
        }
        status.textContent = error.message;
      } finally {
        submit.disabled = chooser.disabled = paste.readOnly = false;
      }
    }, 'primary-button');
    submit.id = 'externalInjectionSubmit';
    pane.append(field('目标章节', chooser), field('外部文本', paste),
      element('p', 'studio-prose', '点击按钮会把粘贴文本和所选章节的 LaTeX 发给 Qwen。识别出的版本会分别加入候选。'),
      note, status, submit);
    workspace('外部注入', pane, {onClose: () => controller.abort()});
  }

  function pdfBuildFor(target) {
    const project = getProject();
    if (target && project?.id === target.projectId && project.revision === target.revision && project.build?.revision === target.revision) {
      return project.build.id;
    }
  }

  function matchesSelection(row) {
    const target = getRewriteTarget();
    const currentScope = scope() === 'artifact' ? 'table' : scope();
    return target && row.projectId === target.projectId && row.blockIds.includes(target.block.id) &&
      row.scope === currentScope && (currentScope !== 'sentence' || (row.target.file === target.block.file &&
        row.target.start === target.range?.start && row.target.end === target.range?.end));
  }

  const activeBoard = () => {
    const target = getRewriteTarget();
    const currentScope = scope();
    return target ? JSON.stringify([target.projectId, target.block.id, currentScope,
      currentScope === 'sentence' ? target.range?.start : null, currentScope === 'sentence' ? target.range?.end : null]) : '';
  };
  const comparisonContext = () => JSON.stringify([activeBoard(), getRewriteTarget()?.revision]);
  const viewMode = () => byId('centerContent').dataset.mode;

  function renderSelectionSummary(target) {
    const currentScope = scope();
    const sectionPicker = byId('rewriteSectionSelect');
    visible(byId('rewriteSectionSelectWrap'), currentScope === 'section');
    if (currentScope === 'section') {
      const project = getProject();
      const sectionsKey = sectionProjectKey(project);
      if (drawnSections !== sectionsKey) {
        drawnSections = sectionsKey;
        const sections = (project?.blocks ?? []).filter(isRewriteSection);
        const choices = sectionChoices(sections);
        sectionPicker.replaceChildren(...choices.map(([id, label]) => {
          const option = element('option', '', label);
          option.value = id;
          return option;
        }));
        byId('rewriteSectionChecks').replaceChildren(...choices.map(([id, label]) => {
          const item = checkbox(label);
          item.control.value = id;
          listen(item.control, 'change', () => {
            const ids = new Set(checkedSections(getSectionTarget()).map(block => block.id));
            if (item.control.checked) ids.add(id);
            else ids.delete(id);
            batchSelection = {projectId: project.id, ids};
            renderFooter();
          });
          return item.label;
        }));
      }
      sectionPicker.value = target?.block.id ?? '';
      sectionPicker.disabled = !target;
      const selected = new Set(checkedSections(target).map(block => block.id));
      byId('rewriteSectionCount').textContent = `勾选要改的章节（已选 ${selected.size}）`;
      for (const control of byId('rewriteSectionChecks').querySelectorAll('input')) control.checked = selected.has(control.value);
    }
    const automatic = byId('rewriteSectionInstruction');
    const sections = currentScope === 'section' ? checkedSections(target) : [];
    automatic.textContent = sections.length > 1 ? `将为 ${sections.length} 个章节分别生成候选。` :
      sectionInstruction(sections.length ? rewriteSectionTitle(sections[0]) : '');
    visible(automatic, Boolean(automatic.textContent));
    const summary = byId('rewriteSelectionSummary');
    const pdfSelection = currentScope === 'section' ? '' : target?.selection?.trim();
    const key = JSON.stringify([target?.projectId, target?.revision, target?.block.id, currentScope, pdfSelection, target?.uncertain]);
    if (drawnSelection === key) return;
    drawnSelection = key;
    if (!target) {
      summary.replaceChildren(element('p', 'studio-note', currentScope === 'section' ? '当前论文没有可定位的章节' : '从 PDF 选择一个段落'));
      return;
    }
    const { block } = target;
    const excerpt = currentScope === 'section' && block.type === 'section'
      ? getProject()?.blocks.find(item => item.sectionId === block.id && item.type === 'paragraph')?.text
      : pdfSelection || block.text;
    const label = pdfSelection && currentScope === 'paragraph' ? 'PDF 选区 · 改写整段' : scopeLabels[currentScope];
    const title = currentScope === 'section' ? rewriteSectionTitle(block) : block.section || block.title;
    const heading = element('p', 'rewrite-selection-heading', [label, title, target.uncertain && '待核对'].filter(Boolean).join(' · '));
    summary.replaceChildren(heading);
    if (excerpt) summary.append(element('p', 'rewrite-selection-text', excerpt));
  }

  function renderAgents() {
    for (const group of [manualAgents, tierAgents]) {
      for (const id of group ?? []) if (!Object.hasOwn(apiKeyProviderLabels, id)) group.delete(id);
    }
    loadTierCatalogs();
    const chips = byId('agentChips');
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', '改写模型，可多选');
    const active = activeAgents();
    const tierOn = modelTier !== undefined;
    const level = tierOn ? modelTierLabels[modelTier] : '已保存模型';
    byId('rewriteModelTierState').textContent = level;
    tierSlider.setAttribute('aria-valuetext', level);
    tierSlider.title = tierOn ? level : '调整滑杆可按档位选择模型';
    for (const [index, label] of [...tierLabels.children].entries()) label.classList.toggle('font-semibold', index === modelTier);
    visible(byId('resetRewriteModelTier'), tierOn);
    const tierRows = byId('rewriteTierModels');
    const rows = [];
    let catalogError = false;
    chips.replaceChildren(...agentIds().map(id => {
      const config = providerFor(id);
      const label = apiKeyProviderLabels[id];
      const selected = active.has(id);
      let model = config?.configured ? config.model : '未配置';
      if (tierOn) {
        const entry = catalogFor(config);
        if (config?.configured) {
          model = tierModel(config) || (entry?.error ? '模型列表读取失败' : entry?.models ? '该档无可用模型' : '正在读取模型列表…');
          if (!hasModelTiers(id)) model += '（使用已保存型号）';
        }
        const row = element('p', `truncate ${selected ? '' : 'studio-note'}`, `${label} · ${model}${selected ? '' : ' · 未选'}`);
        row.dataset.providerId = id;
        row.title = entry?.error || row.textContent;
        rows.push(row);
        catalogError ||= Boolean(entry?.error);
      }
      const chip = button(label, () => {
        const selection = tierOn ? tierAgents : (manualAgents ??= activeAgents());
        if (selection.has(id)) selection.delete(id);
        else selection.add(id);
        renderAgents();
        renderFooter();
      }, `agent-chip shrink-0 px-2 py-1 rounded-lg text-[11px] font-medium transition ${selected ? 'bg-[#007AFF] text-white' : 'bg-white text-neutral-600 border border-black/10'}`,
      `${label} · ${model}`);
      chip.setAttribute('aria-pressed', String(selected));
      return chip;
    }));
    tierRows.replaceChildren(...rows);
    visible(tierRows, tierOn);
    visible(byId('retryRewriteTierModels'), tierOn && catalogError);
  }

  function renderFooter() {
    const target = getRewriteTarget();
    renderSelectionSummary(target);
    const buildId = pdfBuildFor(target);
    if (buildId !== pdfContextBuildId) {
      pdfContextBuildId = buildId;
      fullPdfContext.checked = false;
    }
    fullPdfContext.disabled = !buildId || scope() === 'artifact';
    fullPdfContext.title = !buildId ? '编译当前修订后可用' : '';
    const selected = candidate();
    const label = byId('selectedCandidateLabel');
    label.textContent = selected ? `当前选中：${candidateName(selected)}` : '请选择改写方案';
    label.title = label.textContent;
    const active = activeAgents();
    const tierUnavailable = modelTier !== undefined && [...active].some(id => !tierModel(providerFor(id)));
    const missingSections = scope() === 'section' && !checkedSections(target).length;
    byId('runAgentsBtn').disabled = !target || missingSections || scope() !== 'artifact' && (!active.size || tierUnavailable) || starting;
    byId('runAgentsBtn').title = missingSections ? '请勾选要改的章节' :
      tierUnavailable && scope() !== 'artifact' ? '请选择有模型的档位，或取消选择不可用的模型' : '';
    const block = selected && applicationBlock(selected);
    byId('applyOverwriteBtn').disabled = !selected || Boolean(block);
    byId('applyOverwriteLabel').textContent = selected?.protectedRemovals ? '核对删项并应用' : '一键覆盖原稿并保存历史版本';
    showApplicationReason(byId('candidateApplyReason'), selected, block);
    const latest = target && [...jobs.values()].filter(job => job.projectId === target.projectId &&
      job.baseRevision === target.revision && job.scope === scope() && job.blockIds.includes(target.block.id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const usage = byId('rewriteUsageSummary');
    const injected = target && candidates.find(row => row.externalBatchId && row.baseRevision === target.revision);
    if (injected && (!latest || injected.createdAt > latest.createdAt)) {
      usage.textContent = '外部注入本轮用量 · ' + formatRewriteUsage([injected.usage]);
    } else if (latest) {
      const entries = latest.items.map(item => item.usage ?? candidates.find(row => row.id === item.candidateId)?.usage);
      entries.push(...(latest.deletedUsage ?? []));
      const report = activeStatus(latest.status) && !entries.some(Boolean) ? '统计中…' : formatRewriteUsage(entries);
      const text = '本轮用量 · ' + report;
      if (usage.textContent !== text) usage.textContent = text;
    }
    visible(usage, Boolean(latest || injected));
    updateComparisonFooter?.();
  }

  function applicationBlock(row, context = comparisonContext()) {
    if (applying) return '正在编译并应用候选…';
    if (row.baseRevision !== getProject()?.revision) return '基础版本已变化，请按当前版本重新生成。';
    if (!matchesSelection(row) || context !== comparisonContext()) return '当前选区已变化，请回到候选对应的范围。';
    if (deleting.has(row.id) || rejected.has(row.id)) return '该候选已拒绝或正在删除。';
    if (getRewriteTarget()?.uncertain) return '请先核对 PDF 选区与源码的对应关系。';
    if (!canApply(row)) return '请保存源码并等待当前操作完成。';
    if (!row.valid && !row.protectedRemovals) return row.validationWarnings?.join(' · ') || '候选未通过保护校验。';
    return '';
  }

  function showApplicationReason(node, row, block) {
    const pending = row?.protectedRemovals;
    node.textContent = block || (pending ? `删除 ${pending.numbers.length} 个数字、${pending.formulas.length} 处行内公式，需核对确认。` :
      row?.previousBaseRevision ? '该章节原文与生成时一致，可按当前版本应用。' : '');
    node.classList.toggle('studio-error', Boolean(block) && !applying);
    node.classList.toggle('text-amber-700', !block && Boolean(pending));
    visible(node, Boolean(node.textContent));
  }

  function render() {
    const container = byId('diffCardsContainer');
    const target = getRewriteTarget();
    const project = getProject();
    const current = candidates.filter(row => !rejected.has(row.id));
    if (!current.some(row => row.id === selectedId)) selectedId = current.find(row => row.baseRevision === project?.revision)?.id ?? current[0]?.id;
    const relatedJobs = [...jobs.values()].filter(job => (
      job.projectId === target?.projectId && job.blockIds?.includes(target.block.id) &&
      job.scope === (scope() === 'artifact' ? 'table' : scope()) &&
      (activeStatus(job.status) || job.items.some(item => item.status === 'failed' || item.status === 'cancelled'))
    ));
    const nodes = relatedJobs.map(renderJob);
    if (current.length) {
      const actions = element('div', 'studio-row px-0.5');
      const compareButton = button('展开版本对比', () => compare(), 'text-button');
      const historyRows = candidates.filter(row => rejected.has(row.id));
      actions.append(element('p', 'text-[10px] studio-note', `${current.length} 个候选`), compareButton);
      if (historyRows.length) actions.append(button('已拒绝', () => openCompare(historyRows, { restoreRejected: true }), 'text-button'));
      nodes.push(actions, ...current.map(renderCard));
    } else if (candidates.length) {
      nodes.push(button('查看已拒绝的版本', () => openCompare(candidates, { restoreRejected: true }), 'text-button'));
    } else if (!nodes.length) {
      nodes.push(element('div', 'text-center text-xs text-neutral-400 py-10', target
        ? '点击上方「生成对比」改写所选内容'
        : '选中 PDF 段落或章节后生成改写候选'));
    }
    container.replaceChildren(...nodes);
    renderFooter();
    icons();
  }

  function renderJob(job) {
    const card = element('section', 'apple-card p-3 space-y-2');
    const heading = element('div', 'studio-row');
    heading.append(element('strong', '', jobLabels[job.status] || job.status));
    if (activeStatus(job.status)) heading.append(button('取消任务', () => updateJob(job, 'cancel'), 'text-button'));
    if (job.items.some(item => item.status === 'failed')) {
      heading.append(button('重试失败项', async () => {
        const retryProviders = providers.filter(provider => job.items.some(item => item.status === 'failed' && item.providerId === provider.id));
        const allowRemote = retryProviders.some(remoteProvider);
        const pdfContext = job.pdfContext && describePdfContext(retryProviders);
        const notice = '重新发送此任务原有的源码、改写指令及已附加的参考摘录。' +
          (pdfContext ? `\n整篇 PDF 上下文 · ${job.pdfContext.filename}\n${pdfContext.description}` : '');
        if (allowRemote && !await confirmAction('重试远程任务', notice, '确认重试')) return;
        await updateJob(job, 'retry', { allowRemote, ...(pdfContext ? {pdfContextModes: pdfContext.modes} : {}) });
      }, 'text-button'));
    }
    card.append(heading);
    for (const item of job.items) {
      const row = element('div', 'studio-row studio-note');
      const status = [providerName(providers.find(config => config.id === item.providerId)),
        item.model, jobLabels[item.status], formatDuration(item.durationMs)].filter(Boolean).join(' · ');
      row.append(element('span', 'text-[11px]', status));
      if (activeStatus(item.status)) row.append(button('取消', () => updateJob(job, 'cancel', { itemId: item.id }), 'text-button'));
      card.append(row);
      if (item.error) card.append(element('p', 'studio-error text-[11px] select-text', asText(item.error)));
      if (item.partial && activeStatus(item.status)) card.append(element('p', 'studio-prose text-[11px] studio-note select-text', item.partial.slice(-450)));
    }
    return card;
  }

  function renderCard(row) {
    const selected = row.id === selectedId;
    const card = element('article', `apple-card p-3.5 cursor-pointer ${selected ? 'selected' : ''}`);
    card.dataset.candidateId = row.id;
    card.tabIndex = 0;
    card.setAttribute('aria-label', `选择候选 ${row.provider} ${row.model}`);
    const choose = () => {
      selectedId = row.id;
      for (const other of card.parentElement.children) other.classList.toggle('selected', other === card);
      renderFooter();
    };
    listen(card, 'click', event => {
      if (!event.target.closest('button') && !window.getSelection()?.toString()) choose();
    });
    listen(card, 'keydown', event => {
      if (event.target === card && ['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        choose();
      }
    });
    const header = element('div', 'flex items-center justify-between gap-2 mb-2');
    const title = element('div', 'flex items-center gap-1.5 min-w-0');
    const tone = row.providerId === 'gemini' ? 'bg-[#007AFF]' : row.providerId === 'codex' ? 'bg-emerald-500' : 'bg-purple-500';
    const name = element('span', 'text-xs font-semibold truncate', candidateName(row));
    name.title = name.textContent;
    title.append(element('span', `w-2 h-2 rounded-full shrink-0 ${tone}`), name);
    if (favorite.has(row.id)) title.append(icon('star', 'w-3 h-3 shrink-0 text-amber-500'));
    const remove = button('删除', () => deleteCandidate(row), 'candidate-delete text-button studio-error shrink-0');
    remove.setAttribute('aria-label', `删除候选 ${candidateName(row)}`);
    remove.disabled = deleting.has(row.id);
    const controls = element('div', 'flex items-center gap-2 shrink-0');
    controls.append(element('span', 'text-[10px] px-1.5 py-0.5 rounded bg-black/[0.05] text-neutral-600 shrink-0', scopeLabels[row.scope] || row.scope), remove);
    header.append(title, controls);
    const body = element('div', 'text-[12px] leading-relaxed text-neutral-800');
    body.append(diff(row.target.text || row.target.latex, row.replacementPlainText || row.replacementLatex));
    card.append(header, body);
    if (byId('diffShowZhToggle').checked && row.chineseTranslation) {
      const zh = element('div', 'mt-2.5 pt-2 border-t border-black/[0.06] text-[11.5px] leading-relaxed text-[#48484A] bg-[#F5F5F7]/80 p-2 rounded-lg select-text studio-prose');
      zh.append(element('span', 'text-[10px] font-semibold text-[#007AFF] mr-1', '中文对照'), document.createTextNode(row.chineseTranslation));
      card.append(zh);
    }
    const warnings = row.validationWarnings ?? [];
    const stale = row.baseRevision !== getProject()?.revision;
    const status = stale ? '基础版本已变化' : row.protectedRemovals ? '受保护删项待确认' : warnings.length ? '保护校验失败' : '保护校验已通过';
    const counts = [
      status, row.approvalRequested && '外部 Agent 已请求审批', formatDuration(row.durationMs),
    ].filter(Boolean);
    card.append(element('p', `mt-2 text-[10px] ${stale || warnings.length ? 'studio-error' : 'studio-note'}`, counts.join(' · ')));
    for (const warning of warnings) card.append(element('p', 'mt-1 text-[11px] studio-error select-text', asText(warning)));
    const actions = element('div', 'mt-2 flex flex-wrap items-center gap-2');
    const preview = button('PDF 预览', () => previewCandidate(row), 'text-button');
    preview.disabled = stale || !row.valid && !row.protectedRemovals;
    actions.append(button('LaTeX Diff', () => openCompare([row], { latexFirst: true }), 'text-button'), preview);
    card.append(actions);
    if (!row.externalBatchId) card.append(element('p', 'candidate-usage mt-1 text-[10px] studio-note', formatRewriteUsage([row.usage])));
    return card;
  }

  async function deleteCandidate(row) {
    if (deleting.has(row.id)) return;
    if (applying) return toast('正在应用候选，请稍后删除');
    const message = `${candidateName(row)}\n删除将永久移除这条候选。已应用的改写可在历史版本中查看。`;
    if (!await confirmAction('删除候选', message, '删除')) return;
    if (applying || deleting.has(row.id)) return;
    deleting.add(row.id);
    render();
    try {
      await api(urlFor(row.id), {method: 'DELETE', body: {confirmed: true}});
      candidates = candidates.filter(item => item.id !== row.id);
      if (favorite.delete(row.id)) persist('favorite', favorite);
    } finally {
      deleting.delete(row.id);
      render();
    }
    toast('已删除候选');
    await refresh();
  }

  function compare(preferredId, { selectPreferred = true } = {}) {
    const visibleRows = candidates.filter(matchesSelection);
    const current = visibleRows.filter(row => !rejected.has(row.id));
    const preferred = current.find(row => row.id === preferredId);
    if (preferredId && !preferred) return toast('请切回候选对应的重写范围查看');
    if (!current.length) {
      if (visibleRows.length) openCompare(visibleRows, { restoreRejected: true });
      else toast('没有候选可以对比');
      return;
    }
    const baseline = preferred ?? current.find(row => row.baseRevision === getProject()?.revision) ?? current[0];
    const related = current.filter(row => sameTarget(row, baseline));
    if (baseline.externalBatchId) {
      const group = related.filter(row => row.externalBatchId === baseline.externalBatchId);
      openCompare([...group, ...related.filter(row => row.externalBatchId !== baseline.externalBatchId)], {preferredId});
      return;
    }
    const jobId = baseline.jobId ?? related.find(row => row.jobId)?.jobId;
    const batch = related.filter(row => row.jobId === jobId);
    const orderedIds = jobs.get(jobId)?.items.flatMap(item => item.candidateId ? [item.candidateId] : []) ?? [];
    const batchOrder = orderedIds.map(id => batch.find(row => row.id === id)).filter(Boolean);
    const inOrder = [...batchOrder, ...related.filter(row => !batchOrder.includes(row))];
    if (preferred && !preferred.jobId) {
      const seen = new Set([candidateName(preferred)]);
      const peers = [];
      for (const row of inOrder) {
        const name = candidateName(row);
        if (seen.has(name)) continue;
        peers.push(row);
        seen.add(name);
        if (peers.length === 2) break;
      }
      const firstGroup = [...peers, preferred];
      openCompare([...firstGroup, ...inOrder.filter(row => !firstGroup.includes(row))], { preferredId });
    } else {
      const seen = new Set();
      const distinct = (batchOrder.length ? batchOrder : batch).filter(row => {
        const name = candidateName(row);
        if (seen.has(name)) return false;
        seen.add(name);
        return true;
      });
      openCompare([...distinct, ...inOrder.filter(row => !distinct.includes(row))], {
        preferredId: selectPreferred ? preferredId : undefined,
      });
    }
  }

  function openCompare(rows, { restoreRejected = false, latexFirst = false, preferredId } = {}) {
    const context = comparisonContext();
    let chosen = rows.find(row => row.id === preferredId);
    let page = chosen ? Math.floor(rows.indexOf(chosen) / 3) : 0;
    const pane = element('div', 'candidate-comparison');
    const toolbar = element('div', 'candidate-toolbar');
    const latex = checkbox('LaTeX Diff', latexFirst);
    const changesOnly = checkbox('仅显示修改部分', false);
    const showChinese = checkbox('显示中文对照', byId('diffShowZhToggle').checked);
    const inline = checkbox('显示原文', false);
    toolbar.append(latex.label, changesOnly.label, showChinese.label, inline.label);
    const original = element('section', 'candidate-original apple-card');
    const grid = element('div', 'candidate-grid');
    const navigation = element('div', 'candidate-pagination');
    const previous = button('上一组', () => { page--; draw(); }, 'text-button');
    const next = button('下一组', () => { page++; draw(); }, 'text-button');
    const pageLabel = element('span', 'studio-note');
    navigation.append(previous, pageLabel, next);
    const footer = element('div', 'candidate-footer');
    const importUsage = element('p', 'studio-note text-[10px]');
    const choiceLabel = element('span', 'studio-note');
    choiceLabel.setAttribute('aria-live', 'polite');
    const applyReason = element('p', 'hidden text-[11px]');
    applyReason.setAttribute('aria-live', 'polite');
    const choiceDetails = element('div', 'space-y-1');
    choiceDetails.append(choiceLabel, applyReason);
    const applyChoice = button('应用选中候选', () => apply(chosen, context), 'primary-button');
    applyChoice.id = 'comparisonApplyBtn';
    footer.append(choiceDetails, applyChoice);
    pane.append(toolbar, original, grid, navigation);
    pane.append(importUsage);
    if (!restoreRejected) pane.append(footer);

    function drawSelection() {
      const current = chosen && (candidates.find(row => row.id === chosen.id) ?? chosen);
      choiceLabel.textContent = current ? `已选 ${candidateName(current)}` : '请选择一个候选';
      const block = current && applicationBlock(current, context);
      applyChoice.disabled = !current || Boolean(block);
      applyChoice.textContent = current?.protectedRemovals ? '核对删项并应用' : '应用选中候选';
      showApplicationReason(applyReason, current, block);
      for (const card of grid.children) {
        const selected = card.dataset.candidateId === chosen?.id;
        card.classList.toggle('selected', selected);
        const control = card.querySelector('.candidate-select');
        if (control) {
          control.textContent = selected ? '已选中' : '选择此候选';
          control.setAttribute('aria-pressed', String(selected));
        }
      }
    }

    function draw() {
      const pageCount = Math.ceil(rows.length / 3);
      page = Math.min(page, pageCount - 1);
      const group = rows.slice(page * 3, page * 3 + 3);
      const first = group[0];
      const batches = new Map(group.filter(row => row.externalBatchId).map(row => [row.externalBatchId, row.usage]));
      importUsage.textContent = batches.size ? '外部注入用量 · ' + formatRewriteUsage([...batches.values()]) : '';
      visible(importUsage, Boolean(batches.size));
      const baseText = latex.control.checked ? first.target.latex : first.target.text || first.target.latex;
      const terms = text => text.trim().split(/\s+/u).filter(Boolean).length;
      visible(original, inline.control.checked);
      if (inline.control.checked) {
        original.replaceChildren(element('h4', 'font-semibold', `原文 · ${first.target.file}`), element('pre', 'studio-diff leading-relaxed select-text', baseText));
      }
      grid.replaceChildren();
      grid.style.setProperty('--candidate-columns', group.length);
      for (const row of group) {
        const base = latex.control.checked ? row.target.latex : row.target.text || row.target.latex;
        const replacement = latex.control.checked ? row.replacementLatex : row.replacementPlainText || row.replacementLatex;
        const card = element('section', 'candidate-choice apple-card');
        card.dataset.candidateId = row.id;
        const wordChange = terms(replacement) - terms(base);
        const header = element('header', 'candidate-choice-header');
        header.append(element('h4', 'font-semibold', candidateName(row)),
          element('p', 'studio-note text-[11px]', `${scopeLabels[row.scope] || row.scope} · ${row.target.file} · ${wordChange >= 0 ? '+' : ''}${wordChange} 词`));
        if (row.externalBatchId) header.append(element('p', 'studio-note text-[11px]', row.model));
        const body = element('div', 'candidate-choice-body');
        if (row.changeSummary) body.append(element('p', 'studio-prose studio-note select-text', row.changeSummary));
        const differences = diff(base, replacement);
        if (changesOnly.control.checked) {
          for (const span of differences.querySelectorAll('span')) span.remove();
          if (!differences.childNodes.length) differences.textContent = '内容一致';
        }
        body.append(differences);
        if (showChinese.control.checked && row.chineseTranslation) body.append(element('p', 'studio-prose select-text p-2 rounded-lg bg-[#F5F5F7]', row.chineseTranslation));
        if (row.baseRevision !== getProject()?.revision) body.append(element('p', 'studio-error', '基础版本已变化'));
        for (const warning of row.validationWarnings ?? []) body.append(element('p', 'studio-error select-text', asText(warning)));
        const actions = element('div', 'candidate-choice-actions');
        actions.append(button('复制英文', () => copy(row.replacementPlainText || row.replacementLatex), 'text-button'));
        if (row.chineseTranslation) actions.append(button('复制中文', () => copy(row.chineseTranslation), 'text-button'));
        const star = button(favorite.has(row.id) ? '取消收藏' : '收藏', () => {
          if (favorite.has(row.id)) favorite.delete(row.id);
          else favorite.add(row.id);
          persist('favorite', favorite);
          render();
          star.textContent = favorite.has(row.id) ? '取消收藏' : '收藏';
        }, 'text-button');
        actions.append(star);
        actions.append(button(restoreRejected ? '恢复候选' : '拒绝', () => {
          if (restoreRejected) rejected.delete(row.id);
          else rejected.add(row.id);
          persist('rejected', rejected);
          render();
          rows = rows.filter(item => item.id !== row.id);
          if (chosen === row) chosen = undefined;
          if (rows.length) draw();
          else byId('closeWorkspaceBtn').click();
        }, 'text-button'));
        if (!row.externalBatchId) actions.append(element('p', 'candidate-usage w-full text-[10px] studio-note', formatRewriteUsage([row.usage])));
        card.append(header, body, actions);
        if (!restoreRejected) {
          const choose = () => {
            chosen = row;
            if (context === comparisonContext()) {
              selectedId = row.id;
              render();
            }
            drawSelection();
          };
          const select = button('选择此候选', choose, 'candidate-select');
          select.setAttribute('aria-label', `选择候选 ${candidateName(row)}`);
          card.append(select);
        }
        grid.append(card);
      }
      visible(navigation, pageCount > 1);
      previous.disabled = page === 0;
      next.disabled = page === pageCount - 1;
      pageLabel.textContent = `${page + 1} / ${pageCount}`;
      drawSelection();
    }
    for (const { control } of [latex, changesOnly, showChinese, inline]) listen(control, 'change', draw);
    draw();
    workspace('候选版本对比', pane, {wide: true, onClose: () => { updateComparisonFooter = undefined; }});
    updateComparisonFooter = drawSelection;
    if (chosen && context === comparisonContext()) {
      selectedId = chosen.id;
      render();
    }
  }

  async function previewCandidate(row) {
    toast('正在隔离编译候选…');
    const result = await api(`${urlFor(row.id)}/preview`, { method: 'POST', body: {} });
    if (result.status !== 'ok') return showCompile(result, '候选编译日志');
    await showPdf(`候选预览 · ${row.provider} · ${row.model}`, `${urlFor(row.id)}/preview`);
  }

  async function refresh({ force = false } = {}) {
    if (pendingComparison && (pendingComparison.context !== comparisonContext() || pendingComparison.mode !== viewMode())) {
      pendingComparison = undefined;
    }
    const key = activeBoard();
    const active = getRewriteTarget();
    if (key !== boardKey) {
      boardKey = key;
      candidates = [];
      selectedId = undefined;
      render();
    }
    if (!active) return;
    const id = ++requestId;
    const result = await api(`/candidates?${new URLSearchParams({ projectId: active.projectId, blockId: active.block.id })}`);
    if (id !== requestId || key !== activeBoard()) return;
    const rows = result.filter(matchesSelection);
    const changed = rows.map(row => row.id).join() !== candidates.map(row => row.id).join();
    candidates = rows;
    if (changed || force) render();
    else renderFooter();
  }

  async function updateJob(job, action, body = {}) {
    const result = await api(`/jobs/${encodeURIComponent(job.id)}/${action}`, { method: 'POST', body });
    if (result?.id) jobs.set(result.id, result);
    render();
  }

  async function pollJobs() {
    let changed = false;
    for (const id of [...jobIds].slice(-60)) {
      if (jobs.has(id) && !activeStatus(jobs.get(id).status)) continue;
      try {
        const job = await api(`/jobs/${encodeURIComponent(id)}`);
        if (JSON.stringify(jobs.get(id)) !== JSON.stringify(job)) {
          jobs.set(id, job);
          changed = true;
        }
      } catch (error) {
        if (error.status === 404) jobIds.delete(id);
      }
    }
    const pendingJob = jobs.get(pendingComparison?.id);
    if (changed || pendingJob?.status === 'ready') await refresh({ force: true });
    if (pendingJob && !activeStatus(pendingJob.status) && pendingComparison?.id === pendingJob.id) {
      const { context, mode } = pendingComparison;
      pendingComparison = undefined;
      const preferred = pendingJob.items.find(item => candidates.some(row => row.id === item.candidateId && !rejected.has(row.id)));
      const dialogOpen = ['workspaceModal', 'apiModal', 'kbModal', 'translationPopover']
        .some(id => !byId(id).classList.contains('hidden'));
      if (pendingJob.status === 'ready' && preferred && context === comparisonContext() && mode === viewMode() && !dialogOpen &&
          !byId('diffCardsContainer').classList.contains('hidden') &&
          !byId('rightInspector').classList.contains('hidden') && !document.hidden &&
          !document.activeElement?.matches('input, select, textarea, [contenteditable="true"]')) {
        compare(preferred.candidateId, { selectPreferred: false });
      }
    }
    persist('jobs', jobIds);
  }

  function selectedModels() {
    const selectedAgents = [...activeAgents()].filter(id => Object.hasOwn(apiKeyProviderLabels, id));
    let configured = selectedAgents.map(providerFor);
    const missing = selectedAgents.filter((_id, index) => !configured[index]?.configured);
    const modelOverrides = {};
    if (!missing.length && modelTier !== undefined) {
      configured = configured.map(config => {
        const model = tierModel(config);
        if (!model) throw new Error('当前档位的所选模型还不可用，请切换档位或取消选择。');
        if (hasModelTiers(config.id)) modelOverrides[config.id] = model;
        return {...config, model};
      });
    }
    return {selectedAgents, configured, missing, modelOverrides};
  }

  async function dispatch() {
    const target = getRewriteTarget();
    if (!target || starting) return;
    const currentScope = scope();
    const context = comparisonContext();
    const mode = viewMode();
    const sections = currentScope === 'section' ? checkedSections(target) : [];
    const sectionIds = sections.map(block => block.id);
    if (currentScope === 'section' && !sections.length) throw new Error('请勾选要改的章节。');
    const sameSelection = () => context === comparisonContext() && (currentScope !== 'section' ||
      JSON.stringify(sectionIds) === JSON.stringify(checkedSections(getRewriteTarget()).map(block => block.id)));
    if (target.uncertain) throw new Error('请核对当前 PDF 选区，或从右栏选择明确的 Section。');
    if (currentScope === 'sentence' && !target.range) throw new Error('当前选区无法精确对齐源码，请改为段落重写。');
    if (currentScope === 'artifact' && target.block.type === 'figure') return openChartDialog(getProject());
    if (currentScope === 'artifact' && target.block.type !== 'table') throw new Error('请从论文大纲选择表格或图表块。');
    const selection = {projectId: target.projectId, blockId: target.block.id, baseRevision: target.revision,
      scope: currentScope === 'artifact' ? 'table' : currentScope, range: currentScope === 'sentence' ? target.range : undefined};
    if (selection.scope === 'table') {
      starting = true;
      renderFooter();
      try {
        const layouts = await api('/tables/layouts', {method: 'POST', body: selection});
        await refresh({force: true});
        const table = element('table', 'w-full text-xs border-y-2 border-neutral-700 select-text');
        const h = element('thead');
        const body = element('tbody');
        function addRow(parent, cells, tag) {
          const row = element('tr', 'border-b border-black/[0.06]');
          row.append(...cells.map(cell => element(tag, 'p-2 text-left', cell)));
          parent.append(row);
        }
        addRow(h, layouts.header, 'th');
        for (const row of layouts.rows) addRow(body, row, 'td');
        table.append(h, body);
        const pane = element('div', 'space-y-3');
        pane.append(table, button('编译并对比两个 PDF', () => showPdfPair(layouts.candidates), 'primary-button'));
        workspace('表格排版候选', pane, {wide: true});
      } finally {
        starting = false;
        renderFooter();
      }
      return;
    }
    const {selectedAgents, configured, missing, modelOverrides} = selectedModels();
    if (!selectedAgents.length) return;
    if (missing.length) {
      const message = `请为 ${missing.map(id => apiKeyProviderLabels[id]).join('、')} 填写 Model ID 和接口信息。`;
      if (await confirmAction('配置改写 Agent', message, '打开 API 配置')) await openSettings();
      return;
    }
    const allowRemote = configured.some(remoteProvider);
    const references = getReferences().slice(0, 8);
    const count = input(String(Math.ceil(3 / configured.length)), 'number');
    count.min = '1';
    count.max = String(Math.min(6, Math.floor(18 / configured.length)));
    count.disabled = configured.length === 3;
    const attach = checkbox(`附带当前的 ${references.length} 条参考摘录`, Boolean(references.length));
    const profile = checkbox('附带已确认的论文事实、偏好与锁定内容', false);
    const pdfBuildId = pdfBuildFor(target);
    const pdf = checkbox('使用整篇 PDF 作为上下文', Boolean(pdfBuildId && fullPdfContext.checked));
    const pdfContext = describePdfContext(configured);
    const pdfSummary = element('p', 'studio-note whitespace-pre-line pl-5', pdfBuildId
      ? `${pdfContext.description}\n写入范围 · ${scopeLabels[currentScope]}`
      : '编译当前修订后可使用整篇 PDF 作为上下文。');
    pdf.control.id = 'useFullPdfContext';
    pdf.control.disabled = !pdfBuildId;
    pdfSummary.id = 'pdfContextSendModes';
    pdf.control.setAttribute('aria-describedby', pdfSummary.id);
    visible(pdfSummary, !pdfBuildId || pdf.control.checked);
    listen(pdf.control, 'change', () => {
      visible(pdfSummary, !pdfBuildId || pdf.control.checked);
      if (pdfBuildId && pdfBuildFor(getRewriteTarget()) === pdfBuildId) fullPdfContext.checked = pdf.control.checked;
    });
    const details = element('div', 'space-y-2');
    const preview = element('details', 'space-y-1');
    const source = await api('/targets/preview', {method: 'POST', body: sections.length ? {...selection, sectionIds} : selection});
    if (!sameSelection()) throw new Error('选区已变化，请重新确认改写范围。');
    const ranges = sections.length ? source : [source];
    preview.append(element('summary', 'text-button cursor-pointer', '查看发送范围'));
    for (const range of ranges) {
      if (ranges.length > 1) preview.append(element('p', 'text-xs font-semibold', range.sectionTitle));
      preview.append(element('p', 'studio-prose bg-[#F5F5F7] rounded-lg p-2 select-text max-h-48 overflow-auto', range.text));
    }
    details.append(field(sections.length > 1 ? '每章每模型候选数量' : '每模型候选数量', count),
      attach.label, profile.label, pdf.label, pdfSummary, preview);
    const titles = sections.length ? ranges.map(range => range.sectionTitle).join('、') : target.block.section || target.block.title;
    const rangeLabel = sections.length > 1 ? `${sections.length} 个章节 · ${titles}` : `${titles} · ${scopeLabels[currentScope]}`;
    const content = `${rangeLabel}\n${configured.map(config => `${config.label} · ${config.model}`).join('\n')}${allowRemote ? '\n远程模型将收到所示范围的 LaTeX 原文、改写指令及勾选的文献摘录和论文档案字段。' : ''}`;
    if (!await confirmAction('生成对比', content, allowRemote ? '发送并生成' : '生成对比', details)) return;
    const includePdfContext = pdf.control.checked;
    if (!sameSelection()) throw new Error('选区已变化，请重新确认改写范围。');
    if (includePdfContext && (!pdfBuildId || pdfBuildFor(getRewriteTarget()) !== pdfBuildId)) {
      throw new Error('编译 PDF 已变化，请重新确认发送范围。');
    }
    const variants = count.disabled ? 1 : count.valueAsNumber;
    if (!Number.isInteger(variants) || variants < 1 || variants > Number(count.max)) throw new Error('请填写有效的候选数量。');
    const extra = byId('agentPromptInput').value;
    const targets = ranges.map(range => ({blockId: range.blockId, prompt: buildRewritePrompt({sectionTitle: range.sectionTitle, extra})}));
    starting = true;
    renderFooter();
    try {
      const response = await api('/rewrite-jobs', { method: 'POST', body: {
        ...selection,
        ...(targets.length > 1 ? {sections: targets} : targets[0]),
        providerIds: configured.map(config => config.id), variants, allowRemote,
        ...(Object.keys(modelOverrides).length ? {modelOverrides} : {}),
        references: attach.control.checked ? references : [],
        includeContext: profile.control.checked,
        includePdfContext,
        ...(includePdfContext ? {pdfBuildId, pdfContextModes: pdfContext.modes} : {}),
      } });
      const launched = response.jobs ?? [response];
      for (const job of launched) {
        jobIds.add(job.id);
        jobs.set(job.id, job);
      }
      persist('jobs', jobIds);
      if (sameSelection() && mode === viewMode()) {
        const focused = launched.find(job => job.blockIds.includes(target.block.id)) ?? launched[0];
        if (currentScope === 'section') {
          byId('rewriteSectionChecklist').open = false;
          if (!focused.blockIds.includes(target.block.id)) await selectSection(focused.blockIds[0]);
        }
        if (focused.blockIds.includes(getRewriteTarget()?.block.id) && mode === viewMode()) {
          pendingComparison = {id: focused.id, context: comparisonContext(), mode};
        }
      }
      if (launched.length > 1) toast(`已提交 ${launched.length} 个章节，可在「查看候选」中切换。`);
      render();
    } catch (error) {
      if (modelTier !== undefined && ['MODEL_CATALOG_REQUIRED', 'MODEL_OVERRIDE_UNAVAILABLE'].includes(error.code)) {
        tierCatalogs.clear();
        renderAgents();
      }
      throw error;
    } finally {
      starting = false;
      renderFooter();
    }
  }

  async function apply(row = candidate(), context = comparisonContext()) {
    if (!row) return;
    row = candidates.find(item => item.id === row.id) ?? row;
    const obstruction = applicationBlock(row, context);
    if (obstruction) return toast(obstruction, true);
    const rebased = row.previousBaseRevision ? '\n该章节原文与生成时一致，将按当前修订定位。' : '';
    const text = `${candidateName(row)}\n${row.target.file}\n确认后将写入本次候选的源码范围，保存可恢复的版本，并编译 PDF。${rebased}`;
    const removals = row.protectedRemovals;
    const detail = element('div', 'space-y-2 max-h-[45vh] overflow-auto');
    if (removals) {
      for (const [label, tokens] of [['将删除的原有数字', removals.numbers], ['将删除的原有行内公式', removals.formulas]]) {
        if (!tokens.length) continue;
        detail.append(element('h4', 'text-xs font-semibold text-amber-700', label),
          element('p', 'studio-prose select-text', tokens.join(' · ')));
      }
    }
    detail.append(diff(row.target.latex, row.replacementLatex));
    const message = removals ? `${text}\n请核对删项。隔离编译通过后才会写入正式稿件。` : text;
    if (!await confirmAction(removals ? '核对受保护删项' : '应用改写候选', message, removals ? '确认删除并应用' : '应用并编译', detail)) return;
    const blocked = applicationBlock(candidates.find(item => item.id === row.id) ?? row, context);
    if (blocked) return toast(blocked, true);
    applying = true;
    renderFooter();
    try {
      const {approvalToken} = await api(`${urlFor(row.id)}/approval`, {method: 'POST',
        body: {confirmed: true, baseRevision: row.baseRevision, confirmProtectedRemovals: Boolean(removals)}});
      const result = await api(`${urlFor(row.id)}/apply`, { method: 'POST', body: { approvalToken } });
      await onApplied(result);
    } catch (error) {
      if (error.code === 'CANDIDATE_PREVIEW_FAILED') showCompile(error.details, '候选隔离编译失败');
      else throw error;
    } finally {
      applying = false;
      renderFooter();
    }
  }

  function setScope(next) {
    if (next !== 'section') selectedSection = undefined;
    byId('rewriteScopeSelect').value = next;
    byId('scopeBadge').textContent = scopeLabels[next];
    renderFooter();
  }
  function selectSection(blockId) {
    selectedSection = {projectId: getProject()?.id, blockId};
    return refresh();
  }
  renderAgents();
  render();
  listen(tierSlider, 'input', chooseTier);
  listen(tierSlider, 'change', chooseTier);
  listen(tierSlider, 'pointerup', chooseTier);
  listen(tierSlider, 'keydown', event => {
    if (modelTier === undefined && ['Home', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      chooseTier();
    }
  });
  listen('resetRewriteModelTier', 'click', () => {
    modelTier = undefined;
    tierCatalogs.clear();
    tierSlider.value = '0';
    tierSlider.focus();
    renderAgents();
    renderFooter();
  });
  listen('retryRewriteTierModels', 'click', () => {
    loadTierCatalogs(true);
    renderAgents();
    renderFooter();
  });
  listen('runAgentsBtn', 'click', dispatch);
  listen('externalInjectionBtn', 'click', openExternalInjection);
  listen('applyOverwriteBtn', 'click', () => apply());
  listen('diffShowZhToggle', 'change', render);
  listen('rewriteScopeSelect', 'change', async () => {
    setScope(scope());
    await refresh();
  });
  listen('rewriteSectionSelect', 'change', event => selectSection(event.target.value));
  for (const chip of document.querySelectorAll('.quick-prompt')) {
    listen(chip, 'click', () => {
      byId('agentPromptInput').value = chip.dataset.prompt;
      if (chip.textContent === '三线表重绘') setScope('artifact');
      byId('agentPromptInput').focus();
    });
  }
  let polling = false;
  setInterval(async () => {
    if (!jobIds.size || polling) return;
    polling = true;
    try { await pollJobs(); }
    catch (error) { toast(error.message, true); }
    finally { polling = false; }
  }, 1000);
  return { refresh, renderAgents, renderFooter, selectedModels, setScope, getRewriteTarget, isApplying: () => applying, compare };
}
