import { api } from '/client.mjs';
import { button, element, field, formatTime, input, select, toast, visible, workspace } from '/ui.mjs';

const lockTypes = [
  ['phrase', '短语/名称'], ['number', '数值'], ['formula', 'LaTeX 公式'], ['dataset', '数据集'], ['result', '实验结论'],
];

function textarea(value, rows = 2, placeholder = '') {
  const control = element('textarea', 'form-input resize-y');
  control.value = value;
  control.rows = rows;
  control.placeholder = placeholder;
  return control;
}

function group(title, open = false) {
  const node = element('details', 'apple-card p-3 space-y-2');
  node.open = open;
  node.append(element('summary', 'font-semibold cursor-pointer', title));
  return node;
}

function editableItems(title, initial, columns, { max = 50, confirm } = {}) {
  const container = element('section', 'space-y-1.5');
  const rows = element('div', 'space-y-1.5');
  const heading = element('div', 'studio-row');
  const addButton = button('添加', () => add({}), 'text-button', `添加${title}`);
  heading.append(element('h4', 'font-medium', title), addButton);
  container.append(heading, rows);
  const entries = new Map();
  const update = () => { addButton.disabled = entries.size >= max; };

  function add(data, focus = true) {
    if (entries.size >= max) return false;
    const row = element('div', 'flex flex-wrap items-end gap-1.5 rounded-lg border border-black/[0.06] bg-[#F5F5F7]/50 p-2');
    const controls = Object.fromEntries(columns.map(([key, label, options]) => {
      const control = options ? select(options, data[key] || options[0][0]) : input(data[key] ?? '');
      control.setAttribute('aria-label', label);
      const part = field(label, control);
      part.classList.add(options ? 'w-28' : 'flex-1');
      row.append(part);
      return [key, control];
    }));
    const read = () => Object.fromEntries(Object.entries(controls).map(([key, control]) => [key, control.value.trim()]));
    const remove = () => { entries.delete(row); row.remove(); update(); };
    if (confirm) row.append(button('转为已确认', () => {
      const item = read();
      if (!item.text) throw new Error('请输入事实内容');
      if (!confirm(item)) throw new Error('已确认事实达到数量上限');
      remove();
    }, 'text-button'));
    row.append(button('移除', remove, 'text-button', `移除此项${title}`));
    entries.set(row, read);
    rows.append(row);
    update();
    if (focus) Object.values(controls).at(0)?.focus();
    return true;
  }

  for (const item of initial) add(item, false);
  return { container, read: () => [...entries.values()].map(read => read()), add };
}

function profileEditor(profile, path) {
  const pane = element('div', 'space-y-2.5');
  const settings = group('研究信息', true);
  const rows = element('div', 'studio-form');
  const fields = {};
  function add(parent, key, label, multiple = false) {
    const existing = profile[key];
    const value = Array.isArray(existing) ? existing.join('\n') : existing;
    fields[key] = multiple ? textarea(value, 2, Array.isArray(existing) ? '每行一项' : '') : input(value);
    parent.append(field(label, fields[key]));
  }

  for (const [key, label] of [['researchDirection', '研究方向'], ['targetVenue', '目标会议或期刊'], ['methodName', '方法名称']]) add(rows, key, label);
  settings.append(rows);
  add(settings, 'researchQuestion', '研究问题', true);
  add(settings, 'motivation', '研究动机', true);

  const details = group('方法与实验');
  const detailFields = element('div', 'studio-form');
  for (const [key, label] of [['modules', '模块名称'], ['contributions', '贡献'], ['datasets', '数据集'], ['baselines', '基线'], ['results', '实验结论']]) add(detailFields, key, label, true);
  details.append(detailFields);
  const symbols = editableItems('符号定义', profile.symbols, [['symbol', '符号'], ['meaning', '定义']]);
  details.append(symbols.container);

  const facts = group('事实与保护内容');
  facts.append(element('p', 'studio-note', '经确认后可将已确认事实、写作偏好和保护项用于 Agent 上下文。'));
  const factFields = [['text', '事实内容'], ['source', '证据来源（可选）']];
  const confirmed = editableItems('已确认事实', profile.confirmedFacts, factFields);
  const inferred = editableItems('待确认推断', profile.inferredFacts, factFields, { confirm: confirmed.add });
  const locks = editableItems('保护项', profile.protectedContent, [['kind', '类型', lockTypes], ['value', '源码原文'], ['note', '说明（可选）']], { max: 75 });
  facts.append(confirmed.container, inferred.container, locks.container);

  const writing = group('写作偏好');
  add(writing, 'writingPreferences', '偏好措辞与写作风格', true);
  const status = element('p', 'studio-note', profile.updatedAt ? `更新于 ${formatTime(profile.updatedAt)}` : '尚未保存');
  let revision = profile.revision;
  const save = button('保存 Paper Profile', async () => {
    save.disabled = true;
    try {
      const values = Object.fromEntries(Object.entries(fields).map(([key, control]) => [key,
        Array.isArray(profile[key]) ? control.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : control.value]));
      const result = await api(path, { method: 'PUT', body: { ...values, expectedRevision: revision, symbols: symbols.read(),
        confirmedFacts: confirmed.read(), inferredFacts: inferred.read(), protectedContent: locks.read() } });
      revision = result.revision;
      status.textContent = result.updatedAt ? `更新于 ${formatTime(result.updatedAt)}` : '尚未修改';
      toast('已保存 Paper Profile');
    } finally {
      save.disabled = false;
    }
  }, 'primary-button');
  const footer = element('div', 'studio-row pt-2');
  footer.append(status, save);
  pane.append(settings, details, facts, writing, footer);
  return pane;
}

function glossaryEditor(value, projectId) {
  const pane = element('div', 'space-y-3');
  const globalEntries = textarea(value.global, 6, 'Domain Generalization=领域泛化');
  const projectEntries = textarea(value.project, 6, 'Ablation Study=消融实验');
  pane.append(element('p', 'studio-note', '每行输入一组英文术语=中文译法。项目译法优先，变更后重新获取受影响的译文。'),
    field('全局术语表', globalEntries), field('项目术语表', projectEntries));
  const save = button('保存术语表', async () => {
    save.disabled = true;
    try {
      if (globalEntries.value !== value.global) {
        const stored = await api('/glossary', { method: 'PUT', body: { entries: globalEntries.value } });
        globalEntries.value = value.global = stored.global;
      }
      if (projectEntries.value !== value.project) {
        const stored = await api('/glossary', { method: 'PUT', body: { projectId, entries: projectEntries.value } });
        projectEntries.value = value.project = stored.project;
      }
      toast('已保存术语表');
    } finally {
      save.disabled = false;
    }
  }, 'primary-button');
  pane.append(save);
  return pane;
}

export async function openProjectSettings(project) {
  const profilePath = `/projects/${encodeURIComponent(project.id)}/profile`;
  const glossaryPath = `/glossary?${new URLSearchParams({ projectId: project.id })}`;
  const [profile, glossary] = await Promise.all([api(profilePath), api(glossaryPath)]);
  const root = element('div', 'space-y-3');
  const tabs = element('div', 'segmented');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', '项目设置');
  const profilePane = profileEditor(profile, profilePath);
  const glossaryPane = glossaryEditor(glossary, project.id);
  const profileTab = button('Paper Profile', () => toggle(false), '');
  const glossaryTab = button('术语表', () => toggle(true), '');
  function toggle(showGlossary) {
    for (const [tab, active] of [[profileTab, !showGlossary], [glossaryTab, showGlossary]]) {
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    }
    visible(profilePane, !showGlossary);
    visible(glossaryPane, showGlossary);
  }
  for (const tab of [profileTab, glossaryTab]) tab.setAttribute('role', 'tab');
  for (const pane of [profilePane, glossaryPane]) pane.setAttribute('role', 'tabpanel');
  tabs.append(profileTab, glossaryTab);
  root.append(tabs, profilePane, glossaryPane);
  toggle(false);
  workspace(`项目设置 · ${project.name}`, root);
}
