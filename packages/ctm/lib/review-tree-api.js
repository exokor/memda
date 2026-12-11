'use strict';

const { isValidRef } = require('./review-tree-scan');

// Review Hub whole-repo tree route: GET /api/reviews/tree?project=&ref=.
// Extracted into its own module (not api-reviews.js, which is at its file-size-lint ceiling)
// and dispatched from lib/review-sources-api.js's existing single dispatch call so
// api-reviews.js itself only needs a couple of extra dependency names threaded into that one
// call, not a new line per route (MONOLITH rule).
async function _handleTree(req, res, url, deps) {
  const { jsonResponse, reviewRouteError, isValidProjectPath, runGitRead, registry } = deps;
  try {
    const project = url.searchParams.get('project') || '';
    const ref = url.searchParams.get('ref') || 'HEAD';
    if (!project) return jsonResponse(res, 400, { error: 'project required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    // `ref` reaches git's argv in lib/review-tree-scan.js's lsTree() — reject argv flag
    // smuggling (e.g. `?ref=--output=/tmp/x`) here too, before ever posting to the worker,
    // so a rejected ref never even reaches the git spawn.
    if (!isValidRef(ref)) return jsonResponse(res, 400, { error: 'invalid ref' });
    // Computed FIRST (cheap, cached, no spawn) so its keys can ride
    // along into the SAME worker call that hashes working-tree blobs — one hash-object spawn,
    // not a second round trip.
    const changed = (registry && typeof registry.statusEntries === 'function') ? registry.statusEntries(project) : {};
    const result = await runGitRead('lsTree', { cwd: project, ref, changedPaths: Object.keys(changed) });
    return jsonResponse(res, 200, {
      ref: result.ref, entries: result.entries, untracked: result.untracked,
      changed, total: result.total, truncated: !!result.truncated, blobs: result.blobs || {},
    });
  } catch (error) {
    return reviewRouteError(res, error);
  }
}

// Single dispatch entry point — mirrors handleReviewSourcesRoutes's own shape so
// review-sources-api.js can fold this in as a tiny composite on its existing dispatch call.
async function handleReviewTreeRoutes(req, res, url, deps) {
  if (url.pathname === '/api/reviews/tree' && req.method === 'GET') {
    await _handleTree(req, res, url, deps);
    return true;
  }
  return false;
}

module.exports = { handleReviewTreeRoutes };
