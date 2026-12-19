import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { agentToken, stop, studio, workspace } from './fixtures.mjs';

test('project folders and archive persist without moving sources or hiding projects from the established API', async () => {
  const directory = resolve(await workspace('project-library-'));
  let app = await studio(directory);
  const catalog = '/project-library';
  const folders = catalog + '/folders';
  const placements = catalog + '/placements';
  try {
    const active = await app.request('/projects/create', {method: 'POST', body: {title: 'Graph Experiment', path: resolve(directory, 'experiment')}});
    const live = await app.request('/projects/create', {method: 'POST', body: {title: 'Baseline Notes', path: resolve(directory, 'notes')}});
    const initialPath = resolve(active.root, active.main);
    const initialSource = await readFile(initialPath);
    assert.deepEqual(await app.request(catalog), {folders: [], placements: []});
    await assert.rejects(app.request(catalog, {token: agentToken}), {status: 403});
    await assert.rejects(app.request(placements, {method: 'PUT', token: agentToken, body: {projectIds: [active.id], archived: true}}), {status: 403});

    const folder = await app.request(folders, {method: 'POST', body: {name: ' Experiment '}});
    await assert.rejects(app.request(folders, {method: 'POST', body: {name: 'ｅxperiment'}}), {status: 409, code: 'PROJECT_FOLDER_EXISTS'});
    await assert.rejects(app.request(placements, {method: 'PUT', body: {projectIds: [active.id, 'missing-project'], folderId: folder.id}}), {status: 404});
    assert.deepEqual((await app.request(catalog)).placements, []);
    await app.request(placements, {method: 'PUT', body: {projectIds: [active.id, live.id], folderId: folder.id}});
    await app.request(placements, {method: 'PUT', body: {projectIds: [active.id], archived: true}});
    await app.request(`${folders}/${folder.id}`, {method: 'PUT', body: {name: 'Experiments and baselines'}});
    await stop(app.server);
    app = await studio(directory);

    const library = await app.request(catalog);
    assert.deepEqual(library.folders, [{id: folder.id, name: 'Experiments and baselines'}]);
    const byId = new Map(library.placements.map(row => [row.id, row]));
    assert.deepEqual(byId.get(active.id), {id: active.id, folderId: folder.id, archived: true});
    assert.deepEqual(byId.get(live.id), {id: live.id, folderId: folder.id, archived: false});
    assert.equal((await app.request('/projects')).length, 2);
    assert.equal((await app.request(`/projects/${active.id}`)).root, active.root);
    assert.deepEqual(await readFile(initialPath), initialSource);
    await app.request(placements, {method: 'PUT', body: {projectIds: [active.id], archived: false}});
    assert.deepEqual((await app.request(catalog)).placements.find(row => row.id === active.id), {id: active.id, folderId: folder.id, archived: false});
    await app.request(placements, {method: 'PUT', body: {projectIds: [active.id], folderId: null}});
    assert.deepEqual((await app.request(catalog)).placements.map(row => row.id), [live.id]);
  } finally {
    await stop(app.server);
  }
});
