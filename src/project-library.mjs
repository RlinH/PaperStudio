import { randomUUID } from 'node:crypto';
import { openStudioDb, serviceError } from './studio-db.mjs';

export function createProjectLibrary(dataDir, projects) {
  const db = openStudioDb(dataDir);
  const folders = db.prepare('SELECT id, name FROM project_library_folders ORDER BY folded_name');
  const findFolder = db.prepare('SELECT id FROM project_library_folders WHERE id = ?');
  const findName = db.prepare('SELECT id FROM project_library_folders WHERE folded_name = ?');
  const insertFolder = db.prepare('INSERT INTO project_library_folders (id, name, folded_name) VALUES (?, ?, ?)');
  const updateFolder = db.prepare('UPDATE project_library_folders SET name = ?, folded_name = ? WHERE id = ?');
  const placements = db.prepare('SELECT project_id AS id, folder_id AS folderId, archived FROM project_library_entries');
  const findPlacement = db.prepare('SELECT folder_id AS folderId, archived FROM project_library_entries WHERE project_id = ?');
  const setPlacement = db.prepare(`INSERT INTO project_library_entries (project_id, folder_id, archived) VALUES (?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET folder_id = excluded.folder_id, archived = excluded.archived`);
  const resetPlacement = db.prepare('DELETE FROM project_library_entries WHERE project_id = ?');

  function list() {
    return {folders: folders.all(), placements: placements.all().map(row => ({...row, archived: Boolean(row.archived)}))};
  }

  function folderName(value) {
    const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
    if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/u.test(name)) {
      throw serviceError('请输入有效的文件夹名称（最多 80 字）');
    }
    return {name, folded: name.normalize('NFKC').toLowerCase()};
  }

  function saveFolder(value, id) {
    const {name, folded} = folderName(value);
    if (id !== undefined && !findFolder.get(id)) throw serviceError('文件夹不存在', 404, 'PROJECT_FOLDER_NOT_FOUND');
    const prior = findName.get(folded);
    if (prior && prior.id !== id) throw serviceError('已有同名文件夹', 409, 'PROJECT_FOLDER_EXISTS');
    if (id === undefined) {
      id = randomUUID();
      insertFolder.run(id, name, folded);
    } else {
      updateFolder.run(name, folded, id);
    }
    return {id, name};
  }

  async function place({projectIds, folderId, archived}) {
    if (!Array.isArray(projectIds) || !projectIds.length || projectIds.some(id => typeof id !== 'string') ||
        (folderId !== undefined && folderId !== null && typeof folderId !== 'string') ||
        (archived !== undefined && typeof archived !== 'boolean') || (folderId === undefined && archived === undefined)) {
      throw serviceError('请选择要整理的项目和操作');
    }
    const ids = [...new Set(projectIds)];
    const known = new Set((await projects.list()).map(project => project.id));
    if (ids.some(id => !known.has(id))) throw serviceError('一个或多个项目已不存在', 404, 'PROJECT_NOT_FOUND');
    if (folderId != null && !findFolder.get(folderId)) throw serviceError('文件夹不存在', 404, 'PROJECT_FOLDER_NOT_FOUND');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids) {
        const previous = findPlacement.get(id);
        const nextFolder = folderId === undefined ? previous?.folderId ?? null : folderId;
        const nextArchived = archived === undefined ? Boolean(previous?.archived) : archived;
        if (nextFolder !== null || nextArchived) setPlacement.run(id, nextFolder, Number(nextArchived));
        else resetPlacement.run(id);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return list();
  }

  return {list, saveFolder, place, close: () => db.close()};
}
