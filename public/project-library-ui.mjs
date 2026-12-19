import {api} from '/client.mjs';
import {button, element, input, listen, select, toast, visible} from '/ui.mjs';

const all = 'all';
const unclassified = '';

export function projectLibraryPanel({projects, initial, currentId, onOpen, batchControls}) {
  let {folders, placements} = initial;
  let archive = false;
  let folderId = all;
  let editingId;
  let marked = new Set();
  let shown = [];
  let busy = false;
  const closedFolders = new Set();
  const panel = element('div', 'space-y-2.5');
  panel.id = 'projectLibrary';
  const toolbar = element('div', 'flex flex-wrap items-center gap-2');
  const tabs = element('div', 'segmented');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', '项目归档状态');
  const active = button('进行中', () => filterArchive(false), '');
  active.id = 'projectActiveView';
  const archived = button('已归档', () => filterArchive(true), '');
  archived.id = 'projectArchiveView';
  tabs.append(active, archived);
  const folderFilter = select([], all);
  folderFilter.classList.add('!w-auto', 'flex-1', 'min-w-[7rem]');
  folderFilter.id = 'projectFolderFilter';
  folderFilter.setAttribute('aria-label', '按文件夹筛选');
  const createFolder = button('新建文件夹', () => editFolder(null));
  createFolder.id = 'projectNewFolderBtn';
  const renameFolder = button('重命名', () => editFolder(folders.find(item => item.id === folderId)));
  renameFolder.id = 'projectRenameFolderBtn';
  const renameAction = element('span');
  renameAction.append(renameFolder);
  toolbar.append(tabs, folderFilter, createFolder, renameAction);

  const editor = element('div', 'apple-card flex flex-wrap items-center gap-2 p-2 hidden');
  const name = input('', 'text', '文件夹名称');
  name.setAttribute('aria-label', '文件夹名称');
  name.id = 'projectFolderNameInput';
  name.classList.add('!w-auto', 'min-w-[7rem]', 'flex-1');
  name.maxLength = 80;
  const save = button('保存文件夹', saveFolder, 'primary-button');
  save.id = 'projectFolderSaveBtn';
  const cancel = button('取消', () => { visible(editor, false); createFolder.focus(); });
  editor.append(name, save, cancel);
  listen(name, 'keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) return saveFolder();
  });

  const selectionBar = element('div', 'flex flex-wrap items-center gap-x-3 gap-y-2');
  const allLabel = element('label', 'flex items-center gap-1.5');
  const allCheck = element('input', 'accent-[#007AFF]');
  allCheck.type = 'checkbox';
  allCheck.id = 'projectSelectAll';
  allLabel.append(allCheck, element('span', '', '全选当前列表'));
  const selectedCount = element('span', 'studio-note');
  selectedCount.setAttribute('aria-live', 'polite');
  const moveFolder = select([], unclassified);
  moveFolder.classList.add('!w-auto', 'min-w-[6rem]');
  moveFolder.id = 'projectMoveFolder';
  moveFolder.setAttribute('aria-label', '目标文件夹');
  const move = button('移动所选', () => arrange({folderId: moveFolder.value || null}));
  move.id = 'projectMoveBtn';
  const archiveButton = button('归档所选', () => arrange({archived: !archive}));
  archiveButton.id = 'projectArchiveBtn';
  selectionBar.append(allLabel, selectedCount, moveFolder, move, archiveButton);

  const batch = batchControls(() => shown.filter(project => marked.has(project.id)));
  const list = element('div', 'space-y-2 max-h-[36vh] overflow-y-auto pr-1');
  list.id = 'projectLibraryList';
  panel.append(toolbar, editor, selectionBar, batch.element, list);

  function filterArchive(value) {
    if (archive === value || busy) return;
    archive = value;
    marked.clear();
    visible(editor, false);
    render();
  }

  function editFolder(folder) {
    if (busy) return;
    editingId = folder?.id;
    name.value = folder?.name || '';
    save.textContent = folder ? '保存名称' : '创建文件夹';
    visible(editor, true);
    name.focus();
  }

  async function saveFolder() {
    if (busy) return;
    const value = name.value.trim();
    if (!value) throw new Error('请输入文件夹名称。');
    busy = true;
    refreshSelection();
    try {
      const path = '/project-library/folders' + (editingId ? `/${encodeURIComponent(editingId)}` : '');
      const saved = await api(path, {method: editingId ? 'PUT' : 'POST', body: {name: value}});
      folders = [...folders.filter(folder => folder.id !== saved.id), saved].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      visible(editor, false);
      render();
    } finally {
      busy = false;
      refreshSelection();
    }
    createFolder.focus();
  }

  async function arrange(change) {
    if (!marked.size || busy) return;
    busy = true;
    refreshSelection();
    try {
      const count = marked.size;
      const result = await api('/project-library/placements', {method: 'PUT', body: {projectIds: [...marked], ...change}});
      ({folders, placements} = result);
      marked.clear();
      render();
      if (change.archived === true) toast(`已归档 ${count} 个项目`);
      else if (change.archived === false) toast(`已恢复 ${count} 个项目`);
      else toast(`已移动 ${count} 个项目`);
    } finally {
      busy = false;
      refreshSelection();
    }
  }

  function refreshSelection() {
    const count = marked.size;
    selectedCount.textContent = `已选 ${count} 项`;
    allCheck.checked = shown.length > 0 && count === shown.length;
    allCheck.indeterminate = count > 0 && count < shown.length;
    allCheck.disabled = busy || !shown.length;
    for (const control of [moveFolder, move, archiveButton]) control.disabled = busy || !count;
    for (const control of [folderFilter, createFolder, renameFolder, name, save, cancel, active, archived]) control.disabled = busy;
    for (const box of list.querySelectorAll('input[type=checkbox]')) {
      box.checked = marked.has(box.dataset.projectId);
      box.disabled = busy;
    }
    batch.refresh();
  }

  function projectRow(project) {
    const row = element('div', 'apple-card flex items-center min-w-0 px-2.5 gap-2');
    const title = project.name || project.main;
    const checked = element('input', 'accent-[#007AFF] shrink-0');
    checked.type = 'checkbox';
    checked.dataset.projectId = project.id;
    checked.setAttribute('aria-label', `选择 ${title}`);
    listen(checked, 'change', () => {
      if (checked.checked) marked.add(project.id);
      else marked.delete(project.id);
      refreshSelection();
    });
    const open = button('', () => onOpen(project), 'py-2.5 min-w-0 flex-1 studio-row text-left');
    const summary = element('div', 'min-w-0');
    summary.append(element('p', 'font-semibold truncate', title), element('p', 'studio-note truncate', project.root || project.filename || project.main));
    open.append(summary);
    const labels = element('div', 'flex items-end flex-col shrink-0 gap-0.5');
    if (project.kind === 'pdf') labels.append(element('span', 'studio-note', 'PDF 审稿'));
    if (project.live) labels.append(element('span', 'studio-note', '实时项目'));
    if (project.id === currentId) labels.append(element('span', 'text-[#007AFF]', '当前项目'));
    if (labels.childNodes.length) open.append(labels);
    row.append(checked, open);
    return row;
  }

  function render() {
    const lookup = new Map(placements.map(item => [item.id, item]));
    const titles = new Map(folders.map(item => [item.id, item.name]));
    const folderOf = project => lookup.get(project.id)?.folderId ?? unclassified;
    const byArchive = projects.filter(project => Boolean(lookup.get(project.id)?.archived) === archive);
    shown = byArchive.filter(project => folderId === all || folderOf(project) === folderId);
    for (const [tab, pressed] of [[active, !archive], [archived, archive]]) {
      tab.setAttribute('aria-pressed', String(pressed));
      tab.classList.toggle('active', pressed);
    }
    const groups = [[unclassified, '未分类'], ...folders.map(folder => [folder.id, folder.name])];
    folderFilter.replaceChildren(...select([[all, '全部文件夹'], ...groups], folderId).childNodes);
    folderFilter.value = folderId;
    moveFolder.replaceChildren(...select(groups, unclassified).childNodes);
    moveFolder.value = unclassified;
    archiveButton.textContent = archive ? '恢复所选' : '归档所选';
    visible(renameAction, titles.has(folderId));

    list.replaceChildren(...(folderId === all ? groups.flatMap(([id, label]) => {
      const projectsInFolder = shown.filter(project => folderOf(project) === id);
      if (!projectsInFolder.length) return [];
      const key = `${archive}:${id}`;
      const group = element('details', 'space-y-2');
      group.open = !closedFolders.has(key);
      group.dataset.projectFolder = id;
      group.append(element('summary', 'cursor-pointer px-1 font-semibold', `${label} · ${projectsInFolder.length}`),
        ...projectsInFolder.map(projectRow));
      listen(group, 'toggle', () => {
        if (group.open) closedFolders.delete(key);
        else closedFolders.add(key);
      });
      return [group];
    }) : shown.map(projectRow)));
    if (!shown.length) list.append(element('p', 'studio-note px-2 py-3', archive ? '这里还没有归档项目。' : '这里还没有项目。'));
    refreshSelection();
  }

  listen(folderFilter, 'change', () => {
    folderId = folderFilter.value;
    marked.clear();
    visible(editor, false);
    render();
  });
  listen(allCheck, 'change', () => {
    marked = new Set(allCheck.checked ? shown.map(project => project.id) : []);
    refreshSelection();
  });
  render();
  return panel;
}
