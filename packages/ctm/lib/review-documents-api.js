'use strict';

const path = require('path');
const fs = require('fs');

// GET /api/reviews/documents?project=... — the Docs tab's real document
// list. Tracked + untracked-not-ignored Markdown/text/HTML files (worker op
// listReviewDocuments already returns `kind` per doc), enriched here with `openComments`
// per path — read-only join against db.listReviews+ db.getReview
// (each doc review is small; no schema change, no new db.js accessor — db.js is at its
// file-size-lint ceiling). Extracted into its own module (api-reviews.js is at ITS ceiling
// too) and folded into review-sources-api.js's existing composite dispatch call, the same
// way lib/review-tree-api.js was (see handleReviewTreeRoutes / handleReviewSourcesRoutes).
async function _handleDocuments(req, res, url, deps) {
  const { jsonResponse, reviewRouteError, isValidProjectPath, runGitRead, dbModule } = deps;
  try {
    const project = url.searchParams.get('project');
    if (!project) return jsonResponse(res, 400, { error: 'project required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    const root = path.resolve(project);
    let rootReal = root;
    try { rootReal = await fs.promises.realpath(root); } catch { /* expected: root already canonical, or unreadable — fall back to the raw resolved path */ }
    const result = await runGitRead('listReviewDocuments', { cwd: root });
    const documents = Array.isArray(result?.documents) ? result.documents : [];
    // doc reviews are stored with a realpath'd project_path/artifact_path (documentReview.
    // readDocument resolves through fs.realpathSync.native) — match against rootReal, not
    // the raw resolved `root`, or a project path through a symlinked $HOME (macOS tmp dirs
    // routinely are) would silently show openComments: 0 for every document.
    const openByArtifactPath = _openCommentCountsByArtifactPath(dbModule, rootReal);
    const enriched = documents.map((doc) => ({
      ...doc,
      openComments: openByArtifactPath.get(path.join(rootReal, doc.path)) || 0,
    }));
    return jsonResponse(res, 200, {
      documents: enriched,
      total: Number(result?.total || enriched.length),
      truncated: !!result?.truncated,
      ...(result?.error ? { error: result.error } : {}),
    });
  } catch (error) {
    return reviewRouteError(res, error, { status: 503 });
  }
}

// Reads only — one listReviews() (bounded, cheap: doc reviews are created only when a human
// actually opens one) plus one getReview() per doc review to filter to `status === 'open'`
// comments. No new db.js accessor: db.js is at its file-size-lint ceiling, and getReview/
// listReviews already exist and are already called synchronously elsewhere in
// api-reviews.js (e.g. composeReviewPrompt's GET .../compose route).
function _openCommentCountsByArtifactPath(dbModule, projectRoot) {
  const counts = new Map();
  if (!dbModule || typeof dbModule.listReviews !== 'function' || typeof dbModule.getReview !== 'function') {
    return counts;
  }
  const reviews = dbModule.listReviews({ project_path: projectRoot, review_type: 'doc', limit: 1000 });
  for (const review of reviews) {
    const full = dbModule.getReview(review.id);
    const openCount = (full?.comments || []).filter((c) => c.status === 'open').length;
    if (openCount) counts.set(review.artifact_path, openCount);
  }
  return counts;
}

// Single dispatch entry point — mirrors handleReviewTreeRoutes's shape.
async function handleReviewDocumentsRoutes(req, res, url, deps) {
  if (url.pathname === '/api/reviews/documents' && req.method === 'GET') {
    await _handleDocuments(req, res, url, deps);
    return true;
  }
  return false;
}

module.exports = { handleReviewDocumentsRoutes };
