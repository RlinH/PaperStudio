import {button, element, field, listen, select} from '/ui.mjs';

export const reviewModelName = row => [row.provider, row.model].filter(Boolean).join(' · ');

const claimTypes = {novelty: '新颖性', performance: '性能提升', attribution: '效果归因', generalization: '泛化', other: '其他主张'};
const para = value => element('p', 'studio-prose text-xs select-text', value || '当前范围未说明');
const hasText = value => typeof value === 'string' && Boolean(value.trim());

export function reviewBriefCoverage(row) {
  if (row.error) return 0;
  const {task, painPoint, prerequisites, method} = row.background ?? {};
  const hasBackground = [task, painPoint, method].some(hasText) ||
    prerequisites?.some(item => hasText(item.term) && hasText(item.explanation));
  const hasClaims = row.claims?.some(item => hasText(item.claim));
  return Number(Boolean(hasBackground)) + Number(Boolean(hasClaims));
}

export function reviewBrief(reports, locate, {pending = false, hasReport = false, provenance} = {}) {
  const panel = element('div', 'space-y-2');
  const reportsWithBrief = reports.filter(reviewBriefCoverage);
  if (provenance) panel.append(element('p', 'studio-note text-[11px] px-1', provenance));
  if (!reportsWithBrief.length) {
    const message = pending ? '正在查找同版本的论文背景与核心主张…'
      : hasReport ? '此 PDF 版本暂无已保存的论文背景与核心主张。'
      : '开始审稿后，这里会显示任务背景、前置知识和摘要／引言的可验证主张。';
    panel.append(element('p', 'studio-note text-xs p-2', message));
    return panel;
  }
  const body = element('div', 'space-y-2');
  const render = index => {
    const row = reportsWithBrief[index];
    const sections = [];
    if (row.background) {
      const {task, painPoint, prerequisites, method} = row.background;
      const card = element('section', 'apple-card p-2.5 space-y-2');
      for (const [title, value] of [
        ['这篇论文在解决什么任务？', task], ['现有痛点是什么？', painPoint],
        ['前置知识 · 术语白话版', prerequisites?.map(item => `${item.term} · ${item.explanation}`).join('\n')],
        ['本文方法 · 一句话看懂', method],
      ]) {
        card.append(element('h3', 'text-xs font-semibold', title), para(value));
      }
      sections.push(card);
    }
    for (const claim of row.claims ?? []) {
      const card = element('article', 'review-claim apple-card p-2.5 space-y-1.5');
      card.append(element('h3', 'text-xs font-semibold text-[#315578]', claimTypes[claim.kind] || '可验证主张'), para(claim.claim),
        element('h4', 'text-[11px] font-semibold', '成立条件'), para(claim.conditions));
      if (claim.location?.quote) card.append(button('定位主张原文', () => locate(claim.location), 'text-button'));
      card.append(element('h4', 'text-[11px] font-semibold', '作者给出的证据'));
      if (!claim.evidence?.length) card.append(para('当前范围未发现对应证据'));
      for (const item of claim.evidence ?? []) {
        const label = [item.label, item.location?.page && `第 ${item.location.page} 页`].filter(Boolean).join(' · ') || '证据原文';
        if (item.location?.quote) card.append(button(label, () => locate(item.location), 'text-button'));
        else card.append(element('p', 'studio-note text-xs', `${label} · 定位待核对`));
        if (item.quote) card.append(para(item.quote));
      }
      sections.push(card);
    }
    body.replaceChildren(...sections);
  };
  if (reportsWithBrief.length > 1) {
    const model = select(reportsWithBrief.map((row, index) => [String(index), reviewModelName(row)]), '0');
    listen(model, 'change', () => render(Number(model.value)));
    panel.append(field('生成模型', model));
  } else panel.append(element('p', 'studio-note text-[11px] px-1', reviewModelName(reportsWithBrief[0])));
  panel.append(body);
  render(0);
  return panel;
}

const verdictLabels = {
  comparable: '可直接比较', conditional: '在限定条件下可比',
  not_comparable: '比较条件未对齐', insufficient: '证据不足',
};
const findingLabels = {
  shared_dataset: '共同数据集', different_dataset: '数据集设置不同',
  dataset_gap: '数据集覆盖', experiment_gap: '实验覆盖', difference: '对照条件',
};
const findingGroups = [
  ['数据集与覆盖', new Set(['shared_dataset', 'different_dataset', 'dataset_gap'])],
  ['关键差异', new Set(['difference'])],
  ['建议补充的实验', new Set(['experiment_gap'])],
];

function manuscriptEvidence(location, locate) {
  const label = ['本稿', location.page && `第 ${location.page} 页`].filter(Boolean).join(' · ');
  const action = button(label, () => locate(location), 'text-button review-peer-manuscript-link');
  action.title = location.quote;
  return action;
}

function peerEvidenceLink(evidence, openPeer) {
  const label = [evidence.method || evidence.title || evidence.file,
    evidence.page && `第 ${evidence.page} 页`, evidence.table || evidence.section].filter(Boolean).join(' · ');
  const action = button(label || '同行原文', () => openPeer(evidence), 'text-button review-peer-evidence-link');
  action.title = [evidence.title || evidence.file, evidence.quote].filter(Boolean).join('\n');
  return action;
}

function evidenceLinks(row, locate, openPeer) {
  const links = [];
  if (row.manuscriptLocation?.quote) links.push(manuscriptEvidence(row.manuscriptLocation, locate));
  for (const evidence of row.peerEvidence ?? []) {
    if (evidence.paperId && evidence.quote) links.push(peerEvidenceLink(evidence, openPeer));
  }
  if (!links.length) return null;
  const actions = element('div', 'review-peer-evidence-links');
  actions.append(...links);
  return actions;
}

function comparisonConclusions(conclusions, locate, openPeer, modelName) {
  const summary = element('div', 'review-peer-conclusions');
  const verdict = conclusions.verdict;
  const status = Object.hasOwn(verdictLabels, verdict.status) ? verdict.status : 'insufficient';
  const fairness = element('section', 'review-peer-verdict');
  fairness.dataset.status = status;
  const heading = element('div', 'review-peer-verdict-heading');
  heading.append(element('h4', '', '比较公平性'), element('span', 'review-peer-status-label', verdictLabels[status]));
  const source = reviewModelName(conclusions);
  if (source && source !== modelName) heading.append(element('p', 'review-peer-meta', source));
  fairness.append(heading, element('p', 'studio-prose select-text', verdict.text));
  const verdictEvidence = evidenceLinks(verdict, locate, openPeer);
  if (verdictEvidence) fairness.append(verdictEvidence);
  summary.append(fairness);

  for (const [label, kinds] of findingGroups) {
    const findings = (conclusions.findings ?? []).filter(row => kinds.has(row.kind) && row.text);
    if (!findings.length) continue;
    const section = element('section', 'review-peer-finding-group');
    const list = element('ul', 'review-peer-findings');
    for (const finding of findings) {
      const card = element('li', 'review-peer-finding');
      const tags = element('div', 'review-peer-verdict-heading');
      tags.append(element('h5', '', findingLabels[finding.kind]));
      const gap = finding.kind === 'dataset_gap' || finding.kind === 'experiment_gap';
      const badge = finding.status !== 'documented' ? '现有证据待核对' : gap ? '有明确未纳入说明' : '';
      if (badge) tags.append(element('span', 'review-peer-status-label', badge));
      card.append(tags, element('p', 'studio-prose select-text', finding.text));
      const links = evidenceLinks(finding, locate, openPeer);
      if (links) card.append(links);
      list.append(card);
    }
    section.append(element('h4', '', label), list);
    summary.append(section);
  }
  return summary;
}

function peerTable(rows, locate, openPeer) {
  const table = element('table', 'review-table');
  const header = element('tr');
  for (const label of ['核对项', '本稿', '同行论文', '会改变解释的差异']) {
    const cell = element('th', '', label);
    cell.scope = 'col';
    header.append(cell);
  }
  const head = element('thead');
  head.append(header);
  const body = element('tbody');
  for (const row of rows) {
    const tr = element('tr');
    const key = element('th', '', row.label);
    key.scope = 'row';
    const own = element('td');
    if (row.manuscript) own.append(para(row.manuscript));
    if (row.manuscriptLocation?.quote) own.append(manuscriptEvidence(row.manuscriptLocation, locate));
    const peer = element('td');
    if (row.peer) peer.append(para(row.peer));
    for (const evidence of row.peerEvidence ?? []) {
      if (evidence.paperId && evidence.quote) peer.append(peerEvidenceLink(evidence, openPeer));
    }
    const reason = element('td');
    if (row.difference) reason.append(para(row.difference));
    tr.append(key, own, peer, reason);
    body.append(tr);
  }
  table.append(head, body);
  return table;
}

function openPeerMatrix(rows, locate, openPeer, modelName) {
  const dialog = element('dialog', 'review-matrix-dialog');
  dialog.setAttribute('aria-labelledby', 'reviewMatrixTitle');
  const header = element('header', 'review-matrix-header');
  const heading = element('div', 'review-matrix-heading');
  const title = element('h2', '', '同行证据矩阵');
  title.id = 'reviewMatrixTitle';
  heading.append(title);
  if (modelName) heading.append(element('p', 'review-peer-meta', modelName));
  const close = button('退出全屏', () => dialog.close(), 'secondary-button review-matrix-close');
  header.append(heading, close);
  const scroller = element('div', 'review-matrix-scroll');
  scroller.tabIndex = 0;
  scroller.setAttribute('aria-label', '同行证据矩阵，可滚动查看，首列已冻结');
  const navigate = callback => evidence => {
    dialog.close();
    return callback(evidence);
  };
  scroller.append(peerTable(rows, navigate(locate), navigate(openPeer)));
  dialog.append(header, scroller);
  dialog.addEventListener('close', () => dialog.remove(), {once: true});
  document.body.append(dialog);
  dialog.showModal();
  close.focus();
}

export function peerReviewTable(rows, locate, openPeer, modelName, {conclusions, onGenerate, generating = false} = {}) {
  const group = element('div', 'review-peer-table-group');
  if (conclusions?.verdict?.text) {
    group.append(comparisonConclusions(conclusions, locate, openPeer, modelName));
    if (generating || onGenerate) {
      const status = element('div', 'review-peer-conclusion-status');
      if (generating) {
        const note = element('p', 'studio-note', '正在重新核对同行证据…');
        note.setAttribute('role', 'status');
        status.append(note);
      } else status.append(button('重新生成同行对照', onGenerate, 'primary-button review-peer-generate'));
      group.append(status);
    }
  } else {
    const status = element('div', 'review-peer-conclusion-status');
    const note = element('p', 'studio-note', generating ? '正在核对同行证据…' : '本轮尚未生成同行对照结论。');
    note.setAttribute('role', 'status');
    status.append(note);
    if (!generating && onGenerate) status.append(button('生成同行对照结论', onGenerate, 'primary-button review-peer-generate'));
    group.append(status);
  }
  const cited = (rows ?? []).filter(row => row.manuscriptLocation?.quote || row.peerEvidence?.some(item => item.paperId && item.quote));
  if (cited.length) {
    const details = element('details', 'review-peer-evidence-details');
    const actions = element('div', 'review-peer-table-actions');
    actions.append(button('全屏证据矩阵', () => openPeerMatrix(cited, locate, openPeer, modelName), 'secondary-button review-matrix-open'));
    const wrap = element('div', 'review-table-wrap apple-card');
    wrap.tabIndex = 0;
    wrap.setAttribute('aria-label', '同行证据矩阵，可横向滚动');
    wrap.append(peerTable(cited, locate, openPeer));
    details.append(element('summary', '', `证据明细 · ${cited.length} 项`), actions, wrap);
    group.append(details);
  }
  return group;
}
