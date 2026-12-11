'use strict';

// Review Hub sources routes: POST /api/reviews/sources
// and POST /api/reviews/refresh — extracted out of api-reviews.js into
// their own module so new feature surface lives in a NEW file, not a growing monolith
// (file-size-lint ratchet). `handleReviewSourcesRoutes` is the one entry point api-reviews.js
// dispatches to; `validateReviewRoot` is exported separately so a unit test can exercise the
// pure-ish validation logic directly, and so api-reviews.js's dispatch call can inject it as
// `deps.validateRoot` (kept as an explicit dependency, not a hardcoded internal call, so a
// future test can swap in a fake one without touching the real filesystem).

const fs = require('fs');
const path = require('path');
const { defaultAdmissionEnv, tmpOrScratchReason } = require('./review-repo-admission');
const { handleReviewTreeRoutes } = require('./review-tree-api');
const { handleReviewDocumentsRoutes } = require('./review-documents-api');
const { handleReviewFileWriteRoutes } = require('./review-file-write-api');

// addRoot validation for POST /api/reviews/sources — isValidProjectPath-style rules
// (realpath must exist as a directory, live under HOME, and not under a temp root), reusing
// defaultAdmissionEnv()'s tmpRoots list so this stays the single source of truth for "what
// counts as temp" (main-thread-lint: fs.promises only, never a sync call).
//
// Order (review): the temp/scratch decision is NOT made here — it is the shared
// `tmpOrScratchReason` from lib/review-repo-admission.js, the same classification
// admitReviewRepo() uses, so admission and validation can never answer differently for one path.
// A tmp root that contains
// HOME is inert there, so a candidate under HOME is never rejected as 'temp' merely because HOME
// itself is nested inside a tmp-like path (the hermetic harness's fake $HOME lives under
// os.tmpdir(), e.g. `<tmp>/ctm-test-.../home`); a candidate under a tmp root that does NOT contain
// HOME still gets 'temp' — including '/private/var/folders' when HOME is not under it.
// This function keeps its own EXTRA reasons the admission filter does not have: 'missing' for a
// path that does not resolve to a directory, and 'home-root' for HOME itself.
//
// `env` is injectable for tests (same seam style as the rest of this module) and defaults to the
// production `defaultAdmissionEnv()`.
async function validateReviewRoot(rawPath, env = defaultAdmissionEnv()) {
  let real;
  try {
    real = await fs.promises.realpath(rawPath);
  } catch {
    return { ok: false, reason: 'missing' }; /* expected: a path that doesn't resolve is a normal validation answer */
  }
  let stat;
  try {
    stat = await fs.promises.stat(real);
  } catch {
    return { ok: false, reason: 'missing' }; /* expected: race between realpath and stat degrades to 'missing' */
  }
  if (!stat.isDirectory()) return { ok: false, reason: 'missing' };
  const isUnder = (candidate, root) => !!root && (candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  // `defaultAdmissionEnv().home` is the raw (unresolved) os.homedir() — on macOS $HOME can
  // itself be a symlink path (e.g. a hermetic test's fake $HOME lives under /var/folders,
  // itself a symlink to /private/var/folders; `real` above is always already realpath'd), so
  // compare against the RESOLVED home, same fix review-repo-registry.js already applies to
  // os.tmpdir() for the identical reason.
  let resolvedHome = env.home;
  try {
    resolvedHome = await fs.promises.realpath(env.home);
  } catch { /* expected: an unresolvable $HOME degrades to the raw value rather than failing validation */ }
  // HOME itself is not a usable review root (it would recursively scan the user's whole
  // home directory) — rejected before the isUnder(home) accept below, same 400 shape as the
  // other rejections.
  if (real === resolvedHome) return { ok: false, reason: 'home-root' };
  // The ONE temp/scratch classification, borrowed from the admission filter so the two agree.
  const rootReason = tmpOrScratchReason(real, { home: resolvedHome, tmpRoots: env.tmpRoots, scratchRoot: env.scratchRoot });
  if (rootReason) return { ok: false, reason: rootReason };
  if (isUnder(real, resolvedHome)) return { ok: true, realpath: real };
  return { ok: false, reason: 'outside-home' };
}

async function _handleRefresh(req, res, url, deps) {
  const { registry, readBody, jsonResponse, reviewRouteError } = deps;
  readBody(req).then((body) => {
    const project = body && typeof body.project === 'string' ? body.project : undefined;
    const force = !!(body && body.force);
    if (registry) {
      void registry.refresh({ project, force, reason: 'client-refresh' }).catch((error) => {
        console.warn('[review-registry] refresh failed:', error && error.message || error);
      });
    }
    jsonResponse(res, 202, { accepted: true });
  }).catch((e) => reviewRouteError(res, e, { status: 400 }));
  return true;
}

// POST /api/reviews/sources { auto?, addRoot?, removeRoot?, hide?, unhide? } — the single
// authority for: validates addRoot, PERSISTS the merged pref itself via
// `deps.dbModule.setSetting('ui_review_sources', …)` (an owner mutation already routed
// through the DB-owner worker), calls `registry.setSources` (in-memory merge, returns the
// merged raw object), re-runs discover() against it, and returns the fresh
// snapshot().sources so the client re-renders from one authoritative response.
async function _handleSources(req, res, url, deps) {
  const { registry, readBody, jsonResponse, reviewRouteError, validateRoot, dbModule } = deps;
  readBody(req).then(async (body) => {
    if (!registry) return jsonResponse(res, 503, { error: 'registry unavailable' });
    const data = body && typeof body === 'object' ? body : {};
    const patch = {};
    if (typeof data.auto === 'boolean') patch.auto = data.auto;
    if (typeof data.addRoot === 'string' && data.addRoot.trim()) {
      const validation = await validateRoot(data.addRoot.trim());
      if (!validation.ok) return jsonResponse(res, 400, { error: 'invalid root', reason: validation.reason });
      patch.addRoot = validation.realpath;
    }
    if (typeof data.removeRoot === 'string' && data.removeRoot.trim()) patch.removeRoot = data.removeRoot.trim();
    if (typeof data.hide === 'string' && data.hide.trim()) patch.hide = data.hide.trim();
    if (typeof data.unhide === 'string' && data.unhide.trim()) patch.unhide = data.unhide.trim();

    const merged = await registry.setSources(patch);
    if (dbModule && typeof dbModule.setSetting === 'function') {
      try {
        await dbModule.setSetting('ui_review_sources', merged);
      } catch (error) {
        console.warn('[review-sources-api] persisting ui_review_sources failed:', error && error.message || error);
        /* REPORT: in-memory sources still apply for this process; the write can be retried on the next POST */
      }
    }
    try {
      await registry.discover({ reason: 'sources-changed' });
    } catch (error) {
      console.warn('[review-registry] sources-changed discover failed:', error && error.message || error);
      /* REPORT: sources are already persisted above; the client's next refresh/discover retries the scan */
    }
    jsonResponse(res, 200, { sources: registry.snapshot().sources });
  }).catch((e) => reviewRouteError(res, e, { status: 400 }));
  return true;
}

// Single dispatch entry point for api-reviews.js's handleReviewApi — returns true when this
// module handled the request (mirroring the if/`return true` convention every other route in
// that file already uses), false otherwise so the caller falls through to its own routes.
// Rule: a dispatcher that MATCHED path+method has handled the request and returns true, even
// when its handler resolves undefined (jsonResponse returns undefined) — a falsy return fell
// through to handleApi's 404 writer.
async function handleReviewSourcesRoutes(req, res, url, deps) {
  const p = url.pathname;
  const m = req.method;
  if (p === '/api/reviews/refresh' && m === 'POST') {
    await _handleRefresh(req, res, url, deps);
    return true;
  }
  if (p === '/api/reviews/sources' && m === 'POST') {
    await _handleSources(req, res, url, deps);
    return true;
  }
  // GET /api/reviews/tree folded in here so api-reviews.js's dispatch call
  // stays the single line it already was — only its deps object grows (isValidProjectPath,
  // runGitRead) to feed lib/review-tree-api.js, which has no line-ceiling of its own.
  if (await handleReviewTreeRoutes(req, res, url, deps)) return true;
  // GET /api/reviews/documents, same fold-in (deps grows by `dbModule`).
  if (await handleReviewDocumentsRoutes(req, res, url, deps)) return true;
  // PUT /api/reviews/file, same fold-in (deps grows by isAuthorizedReviewProject,
  // resolveWithinProject, blobSha1).
  return handleReviewFileWriteRoutes(req, res, url, deps);
}

module.exports = { handleReviewSourcesRoutes, validateReviewRoot };
