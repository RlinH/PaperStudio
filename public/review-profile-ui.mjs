import {checklistReviewProfile, defaultReviewProfile, reviewProfileChoices, reviewProfiles, reviewPromptLimit} from '/review-profiles.mjs';
import {iclrChecklist91} from '/review-checklist-91.mjs';
import {button, element, field, listen, select, visible} from '/ui.mjs';

const storageKey = 'paperstudio.reviewProfile.v2';
const promptKey = id => 'paperstudio.reviewPrompt.' + id;
const prompts = new Map();
const sliderProfiles = [...reviewProfileChoices].reverse();
const validProfile = value => reviewProfileChoices.includes(value) ? value : defaultReviewProfile;
let selectedProfile = defaultReviewProfile;
try {
  const stored = localStorage.getItem(storageKey);
  for (const id of reviewProfileChoices) prompts.set(id, localStorage.getItem(promptKey(id)) ?? '');
  selectedProfile = validProfile(stored);
  if (stored && stored !== selectedProfile) localStorage.setItem(storageKey, selectedProfile);
} catch {}

export const activeReviewProfile = () => selectedProfile;
export const activeReviewPrompt = () => (prompts.get(selectedProfile) ?? '').trim();
export const reviewProfileLabel = value => Object.hasOwn(reviewProfiles, value) ? reviewProfiles[value].label : undefined;
export const checklistContextDescription = '逐项核查使用带页码的整篇 PDF 文本。已选同行文献以证据摘录附加。';

function applySelection(value) {
  selectedProfile = validProfile(value);
  for (const control of document.querySelectorAll('select[data-review-profile-picker]')) {
    if (control.value === selectedProfile) continue;
    control.value = selectedProfile;
    control.dispatchEvent(new Event('change'));
  }
}

function checklistGroups() {
  const groups = new Map();
  for (const item of iclrChecklist91) {
    const group = groups.get(item.dimension) ?? [];
    group.push(item);
    groups.set(item.dimension, group);
  }
  const fields = [
    ['signal', '典型低分信号'], ['question', '精确追问'], ['evidence', '必要证据'],
    ['accept', '接收级别表现'], ['risk', '拒稿风险表现'], ['severity', '风险等级'],
    ['sources', '来源统计'],
  ];
  return [...groups].map(([dimension, items]) => {
    const group = element('details', 'space-y-1');
    const list = element('ul', 'list-disc pl-5 pt-1 space-y-2');
    for (const item of items) {
      const row = element('li', 'space-y-1');
      row.append(element('p', 'font-semibold', `${item.id} · ${item.title}`));
      for (const [key, label] of fields) {
        if (item[key]) row.append(element('p', 'studio-note', `${label} · ${item[key]}`));
      }
      list.append(row);
    }
    group.append(element('summary', 'cursor-pointer font-semibold', `${dimension} · ${items.length} 项`), list);
    return group;
  });
}

listen(window, 'storage', event => {
  if (event.key === null) prompts.clear();
  if (event.key === storageKey || event.key === null) applySelection(event.newValue);
  const profile = reviewProfileChoices.find(id => event.key === promptKey(id));
  if (profile) prompts.set(profile, event.newValue ?? '');
  if (profile === selectedProfile || event.key === null) syncPrompts();
});

function syncPrompts() {
  for (const node of document.querySelectorAll('textarea[data-review-prompt]')) node.dispatchEvent(new Event('sync'));
}

export function reviewProfilePicker(id, onChange) {
  const control = select(reviewProfileChoices.map(value => [value, reviewProfiles[value].label]), selectedProfile);
  control.id = id;
  control.dataset.reviewProfilePicker = '';
  const wrapper = element('div', 'space-y-1');
  const slider = element('input', 'block w-full accent-[#007AFF]');
  Object.assign(slider, {type: 'range', id: id + 'Slider', min: 0, max: sliderProfiles.length - 1, step: 1});
  slider.setAttribute('aria-label', '切换审稿模板');
  const labels = element('div', 'flex justify-between gap-1 text-xs studio-note');
  labels.setAttribute('aria-hidden', 'true');
  labels.append(...sliderProfiles.map(value => element('span', '', reviewProfiles[value].shortLabel)));
  listen(slider, 'input', () => {
    control.value = sliderProfiles[slider.valueAsNumber];
    control.dispatchEvent(new Event('change'));
  });
  const description = element('p', 'studio-note text-xs');
  description.id = `${id}Description`;
  control.setAttribute('aria-describedby', description.id);
  const details = element('details', 'text-xs');
  const instructions = element('ul', 'list-disc pl-5 pt-1 space-y-1');
  details.append(element('summary', 'text-button cursor-pointer', '查看模板提示词'), instructions);
  const checklist = element('details', 'text-xs hidden');
  const list = element('div', 'space-y-1 max-h-72 overflow-auto');
  checklist.append(element('summary', 'text-button cursor-pointer', '查看 91 项核查清单'), list);
  listen(checklist, 'toggle', () => {
    if (checklist.open && !list.childElementCount) list.append(...checklistGroups());
  });
  const custom = element('details', 'text-xs space-y-1');
  const summary = element('summary', 'text-button cursor-pointer');
  const prompt = element('textarea', 'form-input');
  Object.assign(prompt, {id: id + 'Prompt', maxLength: reviewPromptLimit, rows: 3,
    placeholder: '例如，优先核对基线的训练预算，术语首次出现时用白话解释。'});
  prompt.dataset.reviewPrompt = '';
  prompt.setAttribute('aria-label', '自定义审稿提示词');
  const reset = button('恢复默认', () => {
    prompt.value = '';
    prompt.dispatchEvent(new Event('input'));
    prompt.focus();
  }, 'text-button');
  custom.append(summary, prompt, element('p', 'studio-note',
    '按模板保存在本机，审稿时发送给所选模型。补充要求不改变原文核验规则，请勿填写密钥。'), reset);
  wrapper.append(field('审稿模板', control), slider, labels, description, custom, details, checklist);

  function renderPrompt() {
    const value = prompts.get(selectedProfile) ?? '';
    if (value !== prompt.value) prompt.value = value;
    summary.textContent = value.trim() ? '自定义提示词 · 已启用（' + value.trim().length + ' 字）' : '自定义提示词（可选）';
    reset.disabled = !value;
  }
  listen(prompt, 'input', () => {
    prompts.set(selectedProfile, prompt.value);
    try {
      if (prompt.value) localStorage.setItem(promptKey(selectedProfile), prompt.value);
      else localStorage.removeItem(promptKey(selectedProfile));
    } catch {}
    syncPrompts();
  });
  listen(prompt, 'sync', () => { renderPrompt(); onChange(); });

  function render() {
    const profile = reviewProfiles[selectedProfile];
    slider.value = sliderProfiles.indexOf(selectedProfile);
    slider.setAttribute('aria-valuetext', profile.label);
    for (const [index, label] of [...labels.children].entries()) label.classList.toggle('font-semibold', index === slider.valueAsNumber);
    renderPrompt();
    description.textContent = profile.description;
    instructions.replaceChildren(...profile.instructions.map(text => element('li', '', text)));
    visible(details, Boolean(profile.instructions.length));
    visible(checklist, selectedProfile === checklistReviewProfile);
  }

  listen(control, 'change', () => {
    const next = validProfile(control.value);
    if (next !== selectedProfile) {
      try { localStorage.setItem(storageKey, next); } catch {}
      applySelection(next);
    }
    render();
    onChange();
  });
  render();
  return wrapper;
}
