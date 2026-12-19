import {api} from '/client.mjs';
import {describePdfContext} from '/inspector.mjs';
import {hasModelTiers, modelForTier, modelTierLabels} from '/model-tiers.mjs';
import {apiKeyProviderLabels, providers, remoteProvider} from '/providers.mjs';
import {button, checkbox, element, field, listen, select, visible} from '/ui.mjs';
import {activeReviewProfile, activeReviewPrompt, checklistContextDescription, reviewProfileLabel, reviewProfilePicker} from '/review-profile-ui.mjs';
import {checklistReviewProfile} from '/review-profiles.mjs';

const projectName = project => project.name || project.filename || project.main || project.id;
const providerBinding = config => [config.id, config.kind, config.baseUrl, config.model, config.pdfContextMode, config.allowRemote, config.hasKey];
const bindingForReview = config => ({kind: config.kind, baseUrl:config.baseUrl, model:config.model, pdfContextMode:config.pdfContextMode});
const batchLimit = 50;

export function setupBatchReviews({getPeerSelection, submitReviewJob, openSettings, isDirty, isQueued}) {
  function controls(getSelection) {
    const section = element('section', 'apple-card project-batch-controls');
    section.id = 'projectBatchReview';
    const details = element('details', 'project-batch-details');
    const summary = element('summary', 'cursor-pointer font-semibold', '批量审稿');
    const content = element('div', 'project-batch-content');
    const modelChoices = element('fieldset', 'project-batch-models');
    const tiers = select([['saved', '已保存模型'], ...modelTierLabels.map((label, index) => [String(index), label])], 'saved');
    tiers.id = 'batchReviewTier';
    const profile = reviewProfilePicker('batchReviewProfileSelect', clearConfirmation);
    const withPeers = checkbox('附加各项目的同行文库', true);
    const counts = element('p', 'studio-note');
    const status = element('p', 'studio-note');
    status.setAttribute('role', 'status');
    const confirmation = element('div', 'project-batch-confirmation hidden');
    confirmation.id = 'batchReviewConfirmation';
    const adjustments = element('div', 'project-batch-actions');
    const selectedModels = new Map();
    function updateModels() {
      const checked = new Set([...selectedModels].filter(([, control]) => control.checked).map(([id]) => id));
      selectedModels.clear();
      modelChoices.replaceChildren(element('legend', 'studio-note', '审稿模型'));
      for (const [id, label] of Object.entries(apiKeyProviderLabels)) {
        const option = checkbox(label, checked.has(id));
        option.control.value = id;
        selectedModels.set(id, option.control);
        modelChoices.append(option.label);
        listen(option.control, 'change', clearConfirmation);
      }
      if (!checked.size) {
        const defaultId = [...selectedModels.keys()].find(id => {
          const config = providers.find(item => item.id === id);
          return config?.configured && (!remoteProvider(config) || config.allowRemote);
        });
        if (defaultId) selectedModels.get(defaultId).checked = true;
      }
    }
    updateModels();
    listen(section, 'providerschange', () => {
      clearConfirmation();
      updateModels();
    });

    let busy = false;
    let plan;
    let updateId = 0;
    const formState = () => JSON.stringify([
      getSelection().map(project => project.id).sort(),
      [...selectedModels].filter(([, control]) => control.checked).map(([id]) => id), tiers.value, activeReviewProfile(), activeReviewPrompt(), withPeers.control.checked,
    ]);

    function clearConfirmation() {
      updateId++;
      plan = undefined;
      visible(confirmation, false);
      confirmation.replaceChildren();
    }

    function refresh() {
      const length = getSelection().length;
      summary.textContent = length ? `批量审稿 · 已选 ${length} 个项目` : '批量审稿';
      counts.textContent = length ? '' : '在项目列表勾选要审稿的论文。';
      prepare.disabled = busy || !length;
      if (plan && plan.state !== formState()) clearConfirmation();
    }

    const prepare = button('核对并批量审稿', async () => {
      if (busy) return;
      clearConfirmation();
      const rows = getSelection();
      if (!rows.length || rows.length > batchLimit) throw new Error(`每次请选择 1 至 ${batchLimit} 个项目。`);
      const modelIds = [...selectedModels].filter(([, control]) => control.checked).map(([id]) => id);
      if (!modelIds.length) throw new Error('请至少选择一个审稿模型。');
      const initial = formState();
      const ticket = updateId;
      const tier = tiers.value;
      const reviewProfile = activeReviewProfile();
      const reviewPrompt = activeReviewPrompt();
      busy = true;
      refresh();
      status.textContent = '正在核对模型和项目的 PDF 修订…';
      try {
        const available = await api('/providers');
        const savedConfigs = modelIds.map(id => available.find(config => config.id === id));
        if (savedConfigs.some(config => !config?.configured || remoteProvider(config) && !config.allowRemote)) {
          throw new Error('请在 API 接口中配置所选模型，并启用需要的远程请求。');
        }
        const configs = await Promise.all(savedConfigs.map(async config => {
          if (tier === 'saved' || !hasModelTiers(config.id)) return config;
          const {models} = await api(`/providers/${encodeURIComponent(config.id)}/models`);
          const model = modelForTier(config.id, models, Number(tier));
          if (!model) throw new Error(`${config.label} 无此档位可用模型。`);
          return {...config, model};
        }));
        const allowedPeers = withPeers.control.checked;
        const projects = [];
        for (let offset = 0; offset < rows.length; offset += 6) {
          if (!section.isConnected || ticket !== updateId || initial !== formState()) return;
          projects.push(...await Promise.all(rows.slice(offset, offset + 6).map(async entry => {
            if (isDirty(entry.id)) return {entry, reason: '源码有未保存的修改或正在处理'};
            if (isQueued(entry.id)) return {entry, reason: '已在审稿任务中'};
            try {
              const project = await api(`/projects/${encodeURIComponent(entry.id)}`);
              if (!project.build || project.build.revision !== project.revision) return {entry, reason: '当前修订尚无 PDF'};
              return {entry, project, peers: allowedPeers ? await getPeerSelection(entry.id) : []};
            } catch (error) { return {entry, reason: error.message}; }
          })));
        }
        if (!section.isConnected || ticket !== updateId || initial !== formState()) return;
        const ready = projects.filter(row => row.project);
        const skipped = projects.filter(row => row.reason);
        const modes = describePdfContext(configs);
        const checklist = reviewProfile === checklistReviewProfile;
        const remote = configs.some(remoteProvider);
        const overrides = tier === 'saved' ? undefined : Object.fromEntries(configs.filter(config => hasModelTiers(config.id)).map(config => [config.id, config.model]));
        const bindings = Object.fromEntries(configs.map(config => [config.id, bindingForReview(config)]));
        const items = ready.map(({project, peers}) => ({
          projectId:project.id, baseRevision:project.revision, buildId:project.build.id,
          scope:'paper', reviewFormat:'conference', reviewProfile, providerIds:modelIds, modelOverrides:overrides, pdfContextModes:modes.modes,
          ...(reviewPrompt ? {reviewPrompt} : {}),
          providerBindings:bindings, allowRemote:remote, includePeers:Boolean(peers.length),
          ...(peers.length ? {peerSelections:peers.map(({paperId, page, chunkId, method}) => ({paperId, page, chunkId, method}))} : {}),
        }));
        const currentPlan = {state:initial, bindings:JSON.stringify(savedConfigs.map(providerBinding)), items};
        plan = currentPlan;
        const sources = element('ul', 'project-batch-projects');
        for (const {entry, peers = [], reason} of projects) {
          const title = reason ? `${projectName(entry)} · 跳过 · ${reason}` :
            peers.length ? `${projectName(entry)} · 同行摘录 ${peers.map(peer => peer.title || peer.method).join('、')}` : projectName(entry);
          sources.append(element('li', reason ? 'studio-note' : '', title));
        }
        const submit = button(remote ? '确认发送并开始审稿' : '开始批量审稿', async () => {
          if (plan !== currentPlan || !items.length || submit.disabled) return;
          submit.disabled = true;
          try {
            const latest = await api('/providers');
            const configured = modelIds.map(id => latest.find(config => config.id === id));
            if (!section.isConnected || plan !== currentPlan || initial !== formState() || configured.some(config => !config) ||
                JSON.stringify(configured.map(providerBinding)) !== currentPlan.bindings || items.some(item => isDirty(item.projectId))) {
              clearConfirmation();
              throw new Error('项目、模型或审稿模板已变化，请重新核对。');
            }
            const job = await submitReviewJob(items);
            clearConfirmation();
            status.textContent = `已提交 ${job.items?.length ?? items.length} 篇论文，进度显示在审稿任务中。`;
          } finally {
            submit.disabled = false;
          }
        }, 'primary-button');
        submit.id = 'batchReviewConfirmBtn';
        submit.disabled = !items.length;
        const actions = element('div', 'project-batch-actions');
        actions.append(button('取消', clearConfirmation), submit);
        const transfer = checklist ? [element('p', 'studio-note', checklistContextDescription)]
          : [element('p', 'studio-prose', modes.description),
            element('p', 'studio-note', '总览按所选模型的发送方式处理，各分项使用带页码的全文。')];
        confirmation.replaceChildren(element('h4', 'font-semibold', '确认批量审稿范围'),
          ...transfer,
          element('p', 'studio-prose', `模型档位 · ${tier === 'saved' ? '已保存模型' : modelTierLabels[Number(tier)]} · ${configs.map(config => config.model).join('、')}`),
          element('p', 'studio-prose', `审稿模板 · ${reviewProfileLabel(reviewProfile)}`),
          ...(reviewPrompt ? [element('p', 'studio-note', `每篇附加自定义提示词 · ${reviewPrompt.length} 字`)] : []),
          element('p', 'studio-note', `${ready.length} 篇整篇审稿${skipped.length ? ` · ${skipped.length} 篇跳过` : ''}`), sources, actions);
        visible(confirmation, true);
      } finally {
        busy = false;
        status.textContent = '';
        refresh();
      }
    }, 'primary-button');
    prepare.id = 'batchReviewPrepareBtn';
    for (const component of [tiers, withPeers.control]) listen(component, 'change', clearConfirmation);
    adjustments.append(button('API 配置', openSettings), prepare);
    content.append(modelChoices, field('统一模型档位', tiers), profile, withPeers.label, counts, adjustments, status, confirmation);
    details.append(summary, content);
    section.append(details);
    refresh();
    return {element:section, refresh};
  }
  return {controls};
}
