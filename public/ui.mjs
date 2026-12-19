import { diffWordsWithSpace } from '/vendor/diff/index.js';

export const byId = id => document.getElementById(id);
export const icons = () => window.lucide?.createIcons();
export const visible = (element, show) => element.classList.toggle('hidden', !show);
export const formatTime = time => time ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : '';
export const formatDuration = ms => Number.isFinite(ms) ? `${(ms / 1000).toFixed(2)}s` : '';

export function element(tag, className = '', text = '') {
  const result = document.createElement(tag);
  if (className) result.className = className;
  result.textContent = text;
  return result;
}

export function icon(name, style = 'w-3.5 h-3.5') {
  const node = element('i', style);
  node.dataset.lucide = name;
  return node;
}

let toastTimer;
export function toast(message, isError = false) {
  byId('toastText').textContent = message;
  byId('toastText').classList.toggle('toast-error', isError);
  visible(byId('toast'), true);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => visible(byId('toast'), false), isError ? 6500 : 2900);
}

export function listen(target, event, callback) {
  const node = typeof target === 'string' ? byId(target) : target;
  node.addEventListener(event, async e => {
    try {
      await callback(e);
    } catch (error) {
      toast(error.message, true);
    }
  });
}

export function button(label, callback, style = 'secondary-button', title = '') {
  const node = element('button', style, label);
  node.type = 'button';
  if (title) node.title = title;
  listen(node, 'click', callback);
  return node;
}

export function field(label, control) {
  const wrapper = element('label', 'block space-y-1 min-w-0');
  wrapper.append(element('span', 'block studio-note', label), control);
  return wrapper;
}

export function input(value = '', type = 'text', placeholder = '') {
  const node = element('input', 'form-input');
  node.type = type;
  node.value = value;
  node.placeholder = placeholder;
  return node;
}

export function select(options, value) {
  const node = element('select', 'form-input');
  for (const [id, label] of options) {
    const option = element('option', '', label);
    option.value = id;
    node.append(option);
  }
  node.value = value;
  return node;
}

export function checkbox(text, checked = false) {
  const control = element('input', 'accent-[#007AFF]');
  control.type = 'checkbox';
  control.checked = checked;
  const label = element('label', 'inline-flex items-start gap-1.5 select-text');
  label.append(control, element('span', '', text));
  return { label, control };
}

export function diff(original, replacement) {
  const output = element('div', 'studio-diff select-text');
  if (original.length + replacement.length > 20000) {
    output.append(element('del', 'diff-del', original), element('ins', 'diff-add', replacement));
    return output;
  }
  for (const part of diffWordsWithSpace(original, replacement, { timeout: 150 }) ?? [
    { value: original, removed: true }, { value: replacement, added: true }
  ]) {
    const tag = part.added ? 'ins' : part.removed ? 'del' : 'span';
    output.append(element(tag, part.added ? 'diff-add' : part.removed ? 'diff-del' : '', part.value));
  }
  return output;
}

const openDialogs = new Map();
let workspaceClose;
export function showDialog(id) {
  const dialog = byId(id);
  if (!openDialogs.has(dialog)) openDialogs.set(dialog, document.activeElement);
  visible(dialog, true);
  const first = dialog.querySelector('button, input, select, [tabindex]');
  first?.focus();
  icons();
}

export function closeDialog(id) {
  const dialog = byId(id);
  if (dialog.classList.contains('hidden')) return;
  visible(dialog, false);
  const restore = openDialogs.get(dialog);
  openDialogs.delete(dialog);
  restore?.focus();
  if (id === 'workspaceModal') {
    const callback = workspaceClose;
    workspaceClose = undefined;
    callback?.();
  }
}

export function workspace(title, content, { wide = false, onClose } = {}) {
  workspaceClose?.();
  workspaceClose = onClose;
  byId('workspaceTitle').textContent = title;
  byId('workspaceBody').replaceChildren(content);
  const dialog = byId('workspaceDialog');
  dialog.classList.toggle('max-w-xl', !wide);
  dialog.classList.toggle('max-w-6xl', wide);
  showDialog('workspaceModal');
}

export function confirmAction(title, message, label = '确认', details) {
  return new Promise(resolve => {
    const content = element('div', 'space-y-3');
    content.append(element('p', 'studio-prose leading-relaxed select-text', message));
    if (details) content.append(details);
    const actions = element('div', 'flex items-center justify-end gap-2');
    const finish = value => {
      resolve(value);
      closeDialog('workspaceModal');
    };
    actions.append(button('取消', () => finish(false)), button(label, () => finish(true), 'primary-button'));
    content.append(actions);
    workspace(title, content, { onClose: () => resolve(false) });
  });
}

export function initDialogs() {
  for (const id of ['apiModal', 'kbModal', 'workspaceModal']) {
    listen(id, 'click', event => {
      if (event.target === event.currentTarget) closeDialog(id);
    });
  }
  listen('closeWorkspaceBtn', 'click', () => closeDialog('workspaceModal'));
  document.addEventListener('keydown', event => {
    if (document.querySelector('dialog[open]')) return;
    const dialog = [...openDialogs.keys()].at(-1);
    if (!dialog) return;
    if (event.key === 'Escape') {
      closeDialog(dialog.id);
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    if (event.key === 'Tab') {
      const nodes = [...dialog.querySelectorAll('button, a[href], input, select, textarea, [tabindex]')]
        .filter(node => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length);
      const index = nodes.indexOf(document.activeElement);
      if (index < 0 || (event.shiftKey ? index === 0 : index === nodes.length - 1)) {
        (event.shiftKey ? nodes.at(-1) : nodes[0])?.focus();
        event.preventDefault();
      }
    }
  }, true);
}

export async function copy(value) {
  if (!value) return;
  await navigator.clipboard.writeText(value);
  toast('已复制');
}
