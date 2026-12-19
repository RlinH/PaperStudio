import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {knowledgeTitle} from './knowledge.mjs';
import {openStudioDb, serviceError} from './studio-db.mjs';
import {normalizeReviewPeerSelections} from './review-peers.mjs';

export function createReviewPeerLibrary(dataDir, knowledge) {
  const db = openStudioDb(dataDir);
  const find = db.prepare('SELECT peers FROM review_peer_libraries WHERE project_id = ?');
  const write = db.prepare(`INSERT INTO review_peer_libraries (project_id, peers) VALUES (?, ?)
    ON CONFLICT(project_id) DO UPDATE SET peers = excluded.peers`);
  const insert = db.prepare('INSERT OR IGNORE INTO review_peer_libraries (project_id, peers) VALUES (?, ?)');

  function get(projectId) {
    const row = find.get(projectId);
    const peers = row ? JSON.parse(row.peers).map(peer => ({...peer, title: knowledgeTitle(peer.file, peer.title)})) : [];
    return {peers, saved: Boolean(row)};
  }

  async function save(project, {peers, ifUnsaved = false}, pdfDigest) {
    if (typeof ifUnsaved !== 'boolean') throw serviceError('同行文库迁移标识无效');
    if (ifUnsaved) {
      const existing = get(project.id);
      if (existing.saved) return existing;
    }
    const entries = [];
    for (const {paperId, page, chunkId, method} of normalizeReviewPeerSelections(peers)) {
      const paper = knowledge.get(paperId, page);
      const pdf = knowledge.document(paperId);
      if (!paper.indexedChunks) throw serviceError('选中的同行 PDF 没有可检索的原文', 422, 'PEER_SELECTION_NO_TEXT');
      if (page != null && !knowledge.reference(paperId, page, chunkId)?.excerptEn) {
        throw serviceError('找不到选中的同行页或摘录', 404, 'PEER_SELECTION_NOT_FOUND');
      }
      if (pdfDigest) {
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(pdf)) digest.update(chunk);
        if (digest.digest('hex') === pdfDigest) throw serviceError('当前稿件不能当作自己的同行证据', 400, 'PEER_SELECTION_SELF');
      }
      entries.push({paperId, title: paper.title, file: paper.file, page, chunkId, ...(method ? {method} : {})});
    }
    (ifUnsaved ? insert : write).run(project.id, JSON.stringify(entries));
    return get(project.id);
  }

  function requireBound(projectId, selections) {
    const {peers} = get(projectId);
    if (selections === undefined) return normalizeReviewPeerSelections(peers);
    const approved = normalizeReviewPeerSelections(selections);
    const bound = new Map(peers.map(peer => [peer.paperId, peer]));
    if (approved.some(({paperId, page, chunkId, method}) => {
      const current = bound.get(paperId);
      return !current || current.page !== page || current.chunkId !== chunkId || (current.method ?? '') !== method;
    })) throw serviceError('本稿同行文库已变化，请重新核对审稿发送范围', 409, 'REVIEW_PEERS_CHANGED');
    return approved;
  }

  return {get, save, requireBound, close: () => db.close()};
}
