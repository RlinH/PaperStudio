import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openStudioDb} from '../src/studio-db.mjs';
import {agentToken, samplePdf, stop, studio, workspace} from './fixtures.mjs';

test('PDF peer libraries persist independently, validate membership and preserve intentional clears', async t => {
  const directory = await workspace('project-peer-libraries-');
  let app = await studio(directory);
  t.after(() => stop(app.server));
  const draftPdf = samplePdf('Manuscript A contains its own evaluation of manuscript revisions.');
  const [first, second, self, other, separate] = await Promise.all([
    app.request('/projects/import-pdf?name=Draft-A.pdf', {method: 'POST', body: draftPdf}),
    app.request('/projects/import-pdf?name=Draft-B.pdf', {method: 'POST', body: samplePdf('Manuscript B studies graph learning.')}),
    app.request('/knowledge/import?name=Duplicate.pdf', {method: 'POST', body: draftPdf}),
    app.request('/knowledge/import?name=Baseline-A.pdf', {method: 'POST', body: samplePdf('Table 1 describes a revision baseline.')}),
    app.request('/knowledge/import?name=Baseline-B.pdf', {method: 'POST', body: samplePdf('Table 2 describes a graph baseline.')}),
  ]);
  const library = id => `/review-baselines/peers?projectId=${id}`;
  const bind = (id, peers, extra) => app.request(library(id), {method: 'PUT', body: {peers, ...extra}});
  assert.deepEqual(await app.request(library(first.id)), {peers: [], saved: false});
  await assert.rejects(app.request(library(first.id), {token: agentToken}), {status: 403});
  await assert.rejects(bind(first.id, [{paperId: self.id}]), {status: 400, code: 'PEER_SELECTION_SELF'});
  await assert.rejects(bind(first.id, [{paperId: other.id, page: 1, chunkId: separate.chunkId}]), {status: 404, code: 'PEER_SELECTION_NOT_FOUND'});
  const a = {paperId: other.id, title: other.title, file: other.file, method: 'Main baseline · 表 1'};
  const b = {paperId: separate.id, title: separate.title, file: separate.file, page: 1, chunkId: separate.chunkId};
  assert.deepEqual(await bind(first.id, [a]), {peers: [a], saved: true});
  assert.deepEqual(await app.request(library(second.id)), {peers: [], saved: false});
  assert.deepEqual(await bind(second.id, [b]), {peers: [b], saved: true});
  await stop(app.server);

  app = await studio(directory);
  assert.deepEqual(await app.request(library(first.id)), {peers: [a], saved: true});
  assert.deepEqual(await app.request(library(second.id)), {peers: [b], saved: true});
  assert.deepEqual(await bind(first.id, []), {peers: [], saved: true});
  assert.deepEqual(await bind(first.id, [a], {ifUnsaved: true}), {peers: [], saved: true});
  assert.deepEqual(await app.request(library(second.id)), {peers: [b], saved: true});
  assert.ok((await app.request(`/knowledge/${other.id}/document`, {raw: true})).ok);
});

test('source filenames and raw TeX metadata fall back to readable PDF filenames on import and existing rows', async t => {
  const directory = await workspace('project-peer-titles-');
  const app = await studio(directory);
  t.after(() => stop(app.server));
  const upload = (name, title) => app.request('/knowledge/import?' + new URLSearchParams({name}),
    {method: 'POST', body: samplePdf('Methods for testing paper titles.', {title})});
  const [dvi, latex, proper, manuscript] = await Promise.all([
    upload('Reciprocal Rank Fusion.pdf', 'sigir_main.dvi'),
    upload('Mem-α.pdf', String.raw`Mem-{\alpha}`),
    upload('Alternate Filename.pdf', 'Canonical Published Paper Title'),
    app.request('/projects/import-pdf?name=Draft.pdf', {method: 'POST', body: samplePdf('A manuscript with a baseline table.')}),
  ]);
  assert.equal(dvi.title, 'Reciprocal Rank Fusion');
  assert.equal(latex.title, 'Mem-α');
  assert.equal(proper.title, 'Canonical Published Paper Title');
  const library = `/review-baselines/peers?projectId=${manuscript.id}`;
  const result = await app.request(library, {method: 'PUT', body: {peers: [dvi, latex].map(({id}) => ({paperId: id}))}});
  assert.deepEqual(result.peers.map(peer => peer.title), [dvi.title, latex.title]);
  const db = openStudioDb(directory);
  try {
    db.prepare('UPDATE knowledge_papers SET title = ? WHERE id = ?').run('sigir_main.dvi', dvi.id);
    db.prepare('UPDATE review_peer_libraries SET peers = ? WHERE project_id = ?')
      .run(JSON.stringify(result.peers.map(peer => ({...peer, title: peer.paperId === dvi.id ? 'sigir_main.dvi' : String.raw`Mem-{\alpha}`}))), manuscript.id);
  } finally {
    db.close();
  }
  assert.equal((await app.request(`/knowledge/${dvi.id}`)).title, dvi.title);
  assert.equal((await app.request('/knowledge?q=Reciprocal')).find(row => row.id === dvi.id).title, dvi.title);
  assert.deepEqual((await app.request(library)).peers.map(peer => peer.title), [dvi.title, latex.title]);
});
