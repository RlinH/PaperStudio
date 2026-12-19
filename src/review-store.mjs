import { randomUUID } from 'node:crypto';
import { finalizeReview } from './review-external.mjs';
import { serviceError } from './studio-db.mjs';

function withReviewIds(review) {
  return {...review, id: randomUUID(), reports: review.reports.map(report => ({...report, id: randomUUID()}))};
}

export function createReviewStore(db) {
  const latest = db.prepare('SELECT result FROM paper_review_versions WHERE project_id = ? ORDER BY sequence DESC LIMIT 1');
  const find = db.prepare('SELECT result FROM paper_review_versions WHERE project_id = ? AND id = ?');
  const insert = db.prepare('INSERT INTO paper_review_versions (id, project_id, result) VALUES (?, ?, ?)');
  const update = db.prepare('UPDATE paper_review_versions SET result = ? WHERE project_id = ? AND id = ?');
  const remove = db.prepare('DELETE FROM paper_review_versions WHERE project_id = ? AND id = ?');
  const history = db.prepare(`SELECT id, json_extract(result, '$.createdAt') AS createdAt,
    json_extract(result, '$.scope') AS scope, json_extract(result, '$.section') AS section,
    json_extract(result, '$.revision') AS revision, json_array_length(result, '$.reports') AS reportsCount,
    json_extract(result, '$.reviewProfile') AS reviewProfile,
    (SELECT json_group_array(DISTINCT json_extract(value, '$.model')) FROM json_each(result, '$.reports')
      WHERE json_type(value, '$.model') = 'text' AND json_extract(value, '$.model') <> '') AS models
    FROM paper_review_versions WHERE project_id = ? ORDER BY sequence DESC`);

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function append(review) {
    insert.run(review.id, review.projectId, JSON.stringify(review));
    return review;
  }

  // Empty the legacy table atomically so a deleted version cannot return on the next launch.
  if (db.prepare('SELECT 1 FROM paper_reviews LIMIT 1').get()) {
    transaction(() => {
      for (const row of db.prepare('SELECT project_id, result FROM paper_reviews').iterate()) {
        append(withReviewIds({...JSON.parse(row.result), projectId: row.project_id}));
      }
      db.exec('DELETE FROM paper_reviews');
    });
  }

  function getReview(projectId, reviewId) {
    const row = reviewId === undefined ? latest.get(projectId) : find.get(projectId, reviewId);
    return row ? JSON.parse(row.result) : null;
  }

  function listReviews(projectId) {
    return history.all(projectId).map(({reviewProfile, models, ...row}) => ({...row, models: JSON.parse(models),
      ...(reviewProfile ? {reviewProfile} : {})}));
  }

  function finishReview(draft, options) {
    if (draft.reports.every(report => report.error)) return finalizeReview(draft, getReview(draft.projectId), options);
    const review = withReviewIds(draft);
    return transaction(() => append({
      ...finalizeReview(review, getReview(review.projectId), options), id: review.id, createdAt: review.createdAt,
    }));
  }

  function deleteReview(projectId, reviewId, reportId) {
    return transaction(() => {
      if (reportId !== undefined) {
        const review = getReview(projectId, reviewId);
        if (!review) throw serviceError('找不到此审稿版本', 404, 'REVIEW_NOT_FOUND');
        const index = review.reports.findIndex(report => report.id === reportId);
        if (index < 0) throw serviceError('找不到此模型结果', 404, 'REVIEW_REPORT_NOT_FOUND');
        review.reports.splice(index, 1);
        if (review.reports.length) {
          update.run(JSON.stringify(review), projectId, reviewId);
          return {review};
        }
      }
      if (!remove.run(projectId, reviewId).changes) throw serviceError('找不到此审稿版本', 404, 'REVIEW_NOT_FOUND');
      return {review: getReview(projectId)};
    });
  }

  function savePeerConclusion(projectId, reviewId, reportId, conclusion) {
    return transaction(() => {
      const review = getReview(projectId, reviewId);
      const report = review?.reports.find(row => row.id === reportId);
      if (!report) throw serviceError('找不到此模型结果', 404, 'REVIEW_REPORT_NOT_FOUND');
      report.peerConclusion = conclusion;
      update.run(JSON.stringify(review), projectId, reviewId);
      return review;
    });
  }

  return {getReview, listReviews, finishReview, deleteReview, savePeerConclusion};
}
