'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('./db-owner-client');
const gitUtils = require('./git-utils');
const documentReview = require('./lib/document-review');
const { resolveWorktreeRepoRoot } = require('./lib/worktree-cwd');
const reviewSourcesApi = require('./lib/review-sources-api');
// A box-owned target is answered by that box.
const reviewOwnerRoute = require('./lib/review-owner-route');
const { routeError, tagRouteValidationError } = require('./lib/route-error');
const fileReferenceResolver = require('./lib/file-reference-resolver');
const { createFileReferenceService } = require('./lib/file-reference-service');
const filePreview = require('./lib/file-preview');
// The preview split — the resolution half
// (`planPreview`), the render half (`renderPreview`) and the box's plan route share this module, so a
// local preview and a box-owned one cannot drift apart.
const previewPlan = require('./lib/file-preview-plan');
const { blobSha1 } = require('./lib/review-blob');
const { homeDir } = require('@memda/shared/platform/fs-path.js');
const { resolutionStatusCode, resolutionPayload, sendStaticResponse, previewNamespace } = filePreview;

let gitReadRunner = null, sessionIdentityReader = null, reviewRepoRegistry = null, sessionTextMentionReader = null;
function setGitReadRunner(runner) {
  gitReadRunner = typeof runner === 'function' ? runner : null;
}
function setSessionIdentityReader(reader) {
  sessionIdentityReader = typeof reader === 'function' ? reader : null;
}
// The server-held
// evidence read for the printed-path grant. server.js wires it to the read pool off the main
// loop; with no reader injected the grant simply has no session-text evidence and refuses with the coded refusal text.
function setSessionTextMentionReader(reader) {
  sessionTextMentionReader = typeof reader === 'function' ? reader : null;
}
// Review Hub registry: server.js constructs the registry and hands it here so the
// tracked-projects/refresh routes below can call snapshot()/refresh() without api-reviews.js
// owning the DB/git wiring itself.
function setReviewRegistry(registry) {
  reviewRepoRegistry = registry && typeof registry.snapshot === 'function' ? registry : null;
}
function runGitRead(op, payload) {
  if (gitReadRunner) return gitReadRunner(op, payload);
  const error = new Error('Worktree worker is unavailable');
  error.code = 'CTM_WORKTREE_WORKER_UNAVAILABLE';
  error.statusCode = 503;
  return Promise.reject(error);
}

const REVIEW_SEVERITIES = new Set(['comment', 'suggestion', 'issue', 'nit', 'question']),
  REVIEW_STATUSES = new Set(['open', 'resolved']), REVIEW_SIDES = new Set(['old', 'new']);

// --- Helpers ---
async function isValidProjectPath(p) {
  if (!p || typeof p !== 'string') return false;
  let resolved;
  let home;
  try {
    [resolved, home] = await Promise.all([
      fs.promises.realpath(path.resolve(p)),
      fs.promises.realpath(homeDir() || '/'),
    ]);
  } catch (error) {
    return false;
  }
  if (resolved !== home && !resolved.startsWith(home + path.sep)) return false;
  return (await resolveWorktreeRepoRoot(resolved)).ok;
}
// The session read grant's two evidence sources, both resolved LAZILY at call time —
// api-reviews.js is constructed before server.js calls setReviewRegistry(), so a captured
// value would be permanently null.
const grantDeps = {
  admittedRootFor: value => reviewRepoRegistry?.admittedRootFor?.(value) ?? null,
  candidateTexts: (sessionId, needles) => sessionTextMentionReader
    ? Promise.resolve(sessionTextMentionReader(sessionId, needles)).catch(() => [] /* expected: an unreadable transcript store is an evidence miss */)
    : Promise.resolve([]),
};
const { isAuthorizedReviewProject, resolveReviewFile, resolveSourceReference } =
  createFileReferenceService({ runGitRead, getSessionIdentity: id => sessionIdentityReader ? sessionIdentityReader(id) : null,
    isValidProjectPath, resolveSpecial: scratchpadIdentity, grantDeps });
// What lib/file-preview-plan.js needs to plan a preview. Injected (never imported) so the
// plan module stays a leaf that both this file and lib/review-owner-route.js can require.
const previewPlanDeps = {
  isAuthorizedReviewProject,
  scratchpadIdentity: pathValue => scratchpadIdentity(pathValue),
  resolveReviewFile,
  createPreviewScope: filePreview.createPreviewScope,
};

// Resolve `filePath` within `project` and enforce containment AFTER following
// symlinks. A lexical `resolved.startsWith(root + sep)` check is not enough: a
// symlink that lives inside the repo can point at /etc/passwd (or ~/.ssh) and the
// lexical path still looks in-bounds. realpath canonicalizes the link target, so
// containment is checked against where the file ACTUALLY is.
// Returns the safe absolute path to read, or null if it escapes the project.
// A path that doesn't exist yet (ENOENT) can't be a symlink, so the lexical check
// already guarantees safety — return it so the caller can produce its own 404.
function resolveWithinProject(project, filePath) {
  if (!project || typeof filePath !== 'string') return null;
  const root = path.resolve(project);
  const resolved = path.resolve(root, filePath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null; // lexical ../ escape
  let realRoot;
  try { realRoot = fs.realpathSync(root); }
  catch { return null; }
  let realFile;
  try { realFile = fs.realpathSync(resolved); }
  catch (e) {
    if (e && e.code === 'ENOENT') return resolved; // lexically in-bounds, not yet on disk
    return null;
  }
  if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) return null; // symlink escape
  return realFile;
}

// --- GET /api/reviews/source helpers ---

const MAX_SOURCE_BYTES = 2 * 1024 * 1024; // matches lib/document-review.js DEFAULT_MAX_BYTES

// Minimal extension -> hljs language-id map for the source viewer. Deliberately local
// (not gitUtils.detectLanguage, which isn't exported and defaults unknowns to 'plaintext'
// rather than the '' the route contract calls for).
const SOURCE_LANGUAGE_MAP = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript',
  '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust',
  '.java': 'java', '.kt': 'kotlin', '.cs': 'csharp', '.php': 'php', '.swift': 'swift',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp',
  '.css': 'css', '.scss': 'scss', '.less': 'less',
  '.html': 'html', '.htm': 'html', '.xml': 'xml',
  '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml',
  '.md': 'markdown', '.markdown': 'markdown',
  '.sh': 'bash', '.zsh': 'bash', '.bash': 'bash',
  '.sql': 'sql', '.graphql': 'graphql',
  '.toml': 'toml', '.ini': 'ini', '.cfg': 'ini',
  '.svelte': 'svelte', '.vue': 'vue',
};

function languageForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return SOURCE_LANGUAGE_MAP[ext] || '';
}

// A NUL byte in the first ~8KB is a cheap, sufficient signal that content isn't text.
function looksBinary(buffer) {
  const len = Math.min(buffer.length, 8000);
  for (let i = 0; i < len; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function sourceLinesWindow(content, fromParam, toParam) {
  const all = content.split(/\r\n|\r|\n/);
  const total = all.length;
  let from = parseInt(fromParam || '1', 10);
  if (!Number.isFinite(from) || from < 1) from = 1;
  if (from > total) from = Math.max(1, total);
  let to = toParam ? parseInt(toParam, 10) : 0;
  to = Number.isFinite(to) && to > 0 ? Math.min(to, total) : total;
  if (to < from) to = from;
  const lines = all.slice(from - 1, to).map((text, i) => ({ num: from + i, text }));
  const truncated = from > 1 || to < total;
  return { lines, total, truncated };
}

async function handleSourceRoute(res, project, rawPath, searchParams) {
  const ref = searchParams.get('ref') || '';
  const from = searchParams.get('from');
  const to = searchParams.get('to');
  const sessionId = searchParams.get('sessionId') || searchParams.get('session') || '';

  if (ref) {
    // gitUtils.getFileAtRef already rejects '..' and leading '/' internally; a relative,
    // in-repo path is all it (or file-lines) ever supported.
    if (rawPath.includes('..') || path.isAbsolute(rawPath)) {
      return jsonResponse(res, 403, { error: 'Invalid file path' });
    }
    const projectRoot = path.resolve(project);
    let content;
    try {
      content = String(await gitUtils.getFileAtRef(project, rawPath, ref));
    } catch {
      const searchedRoots = [projectRoot];
      const nearMatches = [];
      return jsonResponse(res, 200, { exists: false, path: rawPath, searchedRoots, nearMatches });
    }
    const byteLength = Buffer.byteLength(content, 'utf8');
    // Name the real reason. The viewer surfaces this string, and "file too large" for a
    // 4KB PNG is exactly the kind of false explanation this route exists to remove.
    if (byteLength > MAX_SOURCE_BYTES) {
      return jsonResponse(res, 413, { error: 'file too large', reason: 'size', total: byteLength, limit: MAX_SOURCE_BYTES });
    }
    if (looksBinary(Buffer.from(content.slice(0, 8000)))) {
      return jsonResponse(res, 413, { error: 'binary file', reason: 'binary', total: byteLength, limit: MAX_SOURCE_BYTES });
    }
    const { lines, total, truncated } = sourceLinesWindow(content, from, to);
    return jsonResponse(res, 200, {
      exists: true,
      path: path.resolve(projectRoot, rawPath),
      relPath: rawPath,
      project: projectRoot,
      requestProject: project,
      requestPath: path.resolve(projectRoot, rawPath),
      sessionId,
      revision: { kind: 'ref', ref, dirty: false },
      language: languageForPath(rawPath),
      lines,
      total,
      truncated,
      blob: blobSha1(content),
    });
  }

  const result = await resolveSourceReference(project, rawPath, { sessionId });
  if (result.status !== 'resolved') {
    const suggestionOnly = result.status === 'ambiguous'
      && (result.candidates || []).every(row => row.matchKind !== 'exact');
    const code = result.status === 'not-found' || suggestionOnly ? 200 : resolutionStatusCode(result.status);
    const payload = resolutionPayload(result, rawPath);
    // A coded refusal explains itself here too; the generic text stays for
    // uncoded denials (relative paths, own-root).
    if (result.status === 'denied') payload.error = result.code ? result.reason : 'Invalid file path';
    payload.exists = false;
    payload.path = rawPath;
    payload.searchedRoots = payload.searchedScopes;
    payload.nearMatches = (result.candidates || []).map(row => ({ path: row.canonicalPath, relPath: row.relPath }));
    return jsonResponse(res, code, payload);
  }

  const root = result.root;
  const resolved = result.canonicalPath;
  let handle;
  try { handle = await fs.promises.open(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (error) { return reviewRouteError(res, error); }
  let bounded;
  try { bounded = await filePreview.readHandleBounded(handle, await handle.stat(), MAX_SOURCE_BYTES); }
  finally { await handle.close(); }
  if (bounded.status !== 'ok') {
    const status = bounded.status === 'too-large' ? 413 : bounded.status === 'unsupported' ? 415 : 503;
    return jsonResponse(res, status, { error: bounded.status === 'too-large' ? 'file too large' : bounded.reason || bounded.status, reason: bounded.status === 'too-large' ? 'size' : bounded.status, total: bounded.size, limit: MAX_SOURCE_BYTES });
  }
  const buf = bounded.data;
  if (looksBinary(buf)) {
    return jsonResponse(res, 413, { error: 'binary file', reason: 'binary', total: buf.length, limit: MAX_SOURCE_BYTES });
  }
  const content = buf.toString('utf8');
  const { lines, total, truncated } = sourceLinesWindow(content, from, to);
  return jsonResponse(res, 200, {
    exists: true,
    path: resolved,
    relPath: path.relative(root, resolved) || path.basename(resolved),
    project: root,
    requestProject: project,
    requestPath: resolved,
    sessionId,
    revision: { kind: 'worktree', ref: '', dirty: true },
    language: languageForPath(resolved),
    lines,
    total,
    truncated,
    blob: blobSha1(buf),
  });
}

// The per-session scratchpad lives OUTSIDE the project root AND outside HOME:
//   <tmp>/claude-<uid>/<project-slug>/<session>/scratchpad/<file>.html
// (e.g. <tmpdir>/claude-<uid>/.../scratchpad/plan.html). Agents author HTML there and
// print the absolute path into session output; clicking it built a serve-html URL that
// 403'd because resolveWithinProject (project- and HOME-scoped) rejected it. Serve these
// too — same trust level as project HTML (same uid, mode-0700 temp dir), behind the same
// .html + sandbox-CSP guards, with realpath containment to block a symlink escaping the
// scratchpad. Returns the safe absolute path to read, or null.
function scratchpadRoots() {
  let uid = '';
  try { if (typeof process.getuid === 'function') uid = String(process.getuid()); } catch {}
  if (!uid) return [];
  const roots = new Set();
  // os.tmpdir() (launchd gives a per-user /var/folders/... TMPDIR) plus the /tmp aliases
  // Claude Code actually uses; realpath collapses /tmp → /private/tmp on macOS and dedupes.
  for (const base of [os.tmpdir(), '/tmp', '/private/tmp']) {
    try { roots.add(fs.realpathSync(path.join(base, 'claude-' + uid))); } catch {}
  }
  return [...roots];
}

function resolveWithinScratchpad(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return null;
  const roots = scratchpadRoots();
  if (!roots.length) return null;
  let realFile;
  try { realFile = fs.realpathSync(filePath); } // must exist; no pre-create 404 for scratchpad
  catch { return null; }
  for (const root of roots) {
    if (realFile === root || realFile.startsWith(root + path.sep)) return realFile;
  }
  return null;
}
function jsonResponse(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function reviewRouteError(res, error, options = {}) {
  const payload = reviewErrorPayload(error);
  delete payload.error;
  delete payload.code;
  return routeError(res, res?._ctmRouteScope || 'api-reviews', error, {
    ...options,
    payload: { ...payload, ...(options.payload || {}) },
  });
}

function reviewErrorPayload(err) {
  const payload = { error: err.message || String(err) };
  if (err.code) payload.code = err.code;
  if (Array.isArray(err.candidates)) payload.candidates = err.candidates;
  return payload;
}

const DOCUMENT_REVIEW_CLIENT_CODES = new Set([
  'EACCES',
  'EAMBIGUOUS',
  'EINVAL',
  'ENOENT',
  'ETOOLARGE',
]);

function tagDocumentReviewClientError(error) {
  const status = Number(error?.statusCode || 0);
  if (
    status >= 400
    && status < 500
    && DOCUMENT_REVIEW_CLIENT_CODES.has(String(error?.code || ''))
  ) {
    return tagRouteValidationError(error, { status });
  }
  return error;
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => {
      body += c;
      if (body.length > limit) {
        const error = tagRouteValidationError(new Error('Body too large'), {
          code: 'PAYLOAD_TOO_LARGE',
          error: 'payload_too_large',
          status: 413,
        });
        req.destroy();
        reject(error);
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (error) {
        reject(tagRouteValidationError(error, {
          code: 'INVALID_BODY',
          error: 'invalid_body',
          status: 400,
        }));
      }
    });
    req.on('error', reject);
  });
}

function validationError(message) {
  return tagRouteValidationError(new Error(message), {
    code: 'VALIDATION_ERROR',
    status: 400,
  });
}

function normalizeReviewSeverity(value) {
  value = String(value || 'comment').trim().toLowerCase();
  return REVIEW_SEVERITIES.has(value) ? value : 'comment';
}

function normalizeReviewStatus(value) {
  value = String(value || 'open').trim().toLowerCase();
  if (!REVIEW_STATUSES.has(value)) throw validationError('Invalid review comment status');
  return value;
}

function normalizeReviewSide(value) {
  value = String(value || 'new').trim().toLowerCase();
  return REVIEW_SIDES.has(value) ? value : 'new';
}

function positiveLineNumber(value, fieldName) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw validationError(`${fieldName} must be a positive integer`);
  return n;
}

function sanitizeReviewCommentInput(reviewId, body) {
  body = body || {};
  const filePath = String(body.file_path || '').trim();
  const text = String(body.body || '').trim();
  if (!filePath) throw validationError('file_path required');
  if (!text) throw validationError('body required');
  if (filePath.length > 4096) throw validationError('file_path too long');
  if (text.length > 20000) throw validationError('body too long');
  const lineStart = positiveLineNumber(body.line_start, 'line_start');
  let lineEnd = body.line_end == null || body.line_end === '' ? lineStart : positiveLineNumber(body.line_end, 'line_end');
  if (lineEnd < lineStart) lineEnd = lineStart;
  const out = {
    review_id: reviewId,
    file_path: filePath,
    line_start: lineStart,
    line_end: lineEnd,
    side: normalizeReviewSide(body.side),
    body: text,
    severity: normalizeReviewSeverity(body.severity),
    ai_generated: !!body.ai_generated,
  };
  const anchorKind = String(body.anchor_kind || '').trim().toLowerCase();
  if (['line', 'block', 'file', 'page', 'element', 'text'].includes(anchorKind)) out.anchor_kind = anchorKind;
  const blockId = String(body.block_id || '').trim();
  if (blockId) out.block_id = blockId.slice(0, 2048);
  return out;
}

function parseAnchor(blockId) {
  try { return JSON.parse(String(blockId).slice(2)); } catch { /* expected: undecodable anchor */ return null; }
}

function sanitizeReviewCommentUpdate(body) {
  body = body || {};
  const update = {};
  if (Object.prototype.hasOwnProperty.call(body, 'body')) {
    const text = String(body.body || '').trim();
    if (!text) throw validationError('body required');
    if (text.length > 20000) throw validationError('body too long');
    update.body = text;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'severity')) {
    update.severity = normalizeReviewSeverity(body.severity);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'status')) {
    update.status = normalizeReviewStatus(body.status);
  }
  const has = k => body[k] != null && body[k] !== '';
  if (has('anchor_kind') || has('block_id') || has('line_start')) {
    if (!has('anchor_kind') || !has('block_id') || !has('line_start')) {
      throw validationError('anchor_kind, block_id and line_start are required together');
    }
    const kind = String(body.anchor_kind).trim().toLowerCase();
    if (kind !== 'element' && kind !== 'text') throw validationError('anchor_kind must be element or text');
    const blockId = String(body.block_id);
    const a = blockId.startsWith('a1{') ? parseAnchor(blockId) : null;
    const bad = !a || typeof a.css !== 'string' || !Array.isArray(a.line) || a.line.length !== 2
      || !a.line.every(Number.isInteger) || typeof a.quote?.exact !== 'string';
    if (bad) throw validationError('block_id must be a1 + JSON anchor with css, line[2], quote.exact');
    const lineStart = positiveLineNumber(body.line_start, 'line_start');
    let lineEnd = has('line_end') ? positiveLineNumber(body.line_end, 'line_end') : lineStart;
    if (lineEnd < lineStart) lineEnd = lineStart;
    update.anchor_kind = kind;
    update.block_id = blockId.slice(0, 2048);
    update.line_start = lineStart;
    update.line_end = lineEnd;
  }
  return update;
}

// --- Change Detection for the maintenance sweep's fallback ---
// Last good { files, untracked, checkedAt } per project, for the stale fallback only.
// The stats hash is gone: fileCount is now consistent by construction (diff rows + untracked).
const changeTracker = new Map();

async function checkForChanges(projectPath, options = {}) {
  try {
    const now = Date.now();
    const ttlMs = Math.max(0, Number(options.ttlMs || 0));
    const prev = changeTracker.get(projectPath);
    if (!options.force && ttlMs > 0 && prev && prev.checkedAt && now - prev.checkedAt < ttlMs) {
      return { fileCount: prev.files.length + prev.untracked, untracked: prev.untracked, files: prev.files, cached: true };
    }
    // Use the default review base (all branch work vs main, fallback all-uncommitted) so the
    // chooser badge matches exactly what opening the project shows. Previously this counted
    // only unstaged working-tree changes, which disagreed with the diff view whenever work
    // was staged or committed on a feature branch.
    const response = await runGitRead('getDefaultDiffStat', { cwd: projectPath });
    const { files } = response.diffStat;
    // Untracked (new) files must be counted here too, or this fallback reports a
    // lower count than the registry card for the same repo. Best-effort, exactly as
    // base-info does: a worker/op failure degrades to 0 rather than failing the whole check.
    const untracked = await runGitRead('untrackedCount', { cwd: projectPath })
      .then(r => Number(r && r.total) || 0)
      .catch(() => 0 /* expected: untracked count is best-effort, base-info does the same */);
    changeTracker.set(projectPath, { files, untracked, checkedAt: Date.now() });
    return { fileCount: files.length + untracked, untracked, files };
  } catch (error) {
    const prev = changeTracker.get(projectPath);
    if (prev) {
      return {
        fileCount: prev.files.length + prev.untracked,
        untracked: prev.untracked,
        files: prev.files,
        cached: true,
        stale: true,
        errorCode: error?.code || 'CTM_WORKTREE_WORKER_UNAVAILABLE',
      };
    }
    throw error;
  }
}

// diffForBase moved to lib/review-untracked-diff.js (api-reviews.js is at its
// file-size ceiling) and extended there: the working-tree-family scopes append
// untracked files as all-added new-file rows, read-only.
const diffForBase = require('./lib/review-untracked-diff').createDiffForBase({ gitUtils, runGitRead });
async function diffStatForBase(project, base) {
  if (base === '--uncommitted' || base === 'HEAD') {
    const response = await runGitRead('getDiffStatVsRef', { cwd: project, ref: 'HEAD' });
    return response.files;
  }
  if (base === '--vs-main') {
    const response = await runGitRead('getDefaultReviewBase', { cwd: project });
    const ref = response.reviewBase.kind === 'vs-main' ? response.reviewBase.mergeBase : 'HEAD';
    const stat = await runGitRead('getDiffStatVsRef', { cwd: project, ref });
    return stat.files;
  }
  const response = await runGitRead('getDiffStat', { cwd: project, baseRef: require('./lib/review-base-ref').assertReviewBase(base) || undefined });
  return response.files;
}

function scratchpadIdentity(filePath) {
  const resolved = resolveWithinScratchpad(filePath);
  if (!resolved) return null;
  const broadRoot = scratchpadRoots().find(candidate => resolved.startsWith(candidate + path.sep));
  if (!broadRoot) return null;
  let root = path.dirname(resolved);
  while (root !== broadRoot && path.basename(root) !== 'scratchpad') root = path.dirname(root);
  if (path.basename(root) !== 'scratchpad') return null;
  return {
    status: 'resolved', canonicalPath: resolved, root,
    relPath: path.relative(root, resolved), matchKind: 'scratchpad', provenance: 'session-scratchpad',
  };
}

function documentResolutionFailure(res, resolution, requestedPath, sessionId, cwd) {
  if (resolution.status === 'ambiguous') {
    const error = new Error(`multiple documents match ${requestedPath}`);
    error.code = 'EAMBIGUOUS';
    error.statusCode = 409;
    error.candidates = (resolution.candidates || []).map(row => ({
      path: row.canonicalPath, relativePath: row.relPath, projectRoot: row.root,
    }));
    return reviewRouteError(res, tagDocumentReviewClientError(error));
  }
  return jsonResponse(res, resolutionStatusCode(resolution.status), resolutionPayload(resolution, requestedPath, sessionId, cwd));
}

// --- Route Handler ---
async function handleReviewApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  res._ctmRouteScope = `${m} ${p}`;

  // Owner decision FIRST: remote → the box answers; local → false, request stream untouched.
  if (await reviewOwnerRoute.maybeForwardReviewRequest(req, res, url)) return true;

  // POST /api/reviews/refresh, POST /api/reviews/sources — lib/review-sources-api.js
  // (extracted so new feature surface lives in a new module, not this one).
  if (await reviewSourcesApi.handleReviewSourcesRoutes(req, res, url, {
    registry: reviewRepoRegistry, readBody, jsonResponse, reviewRouteError, validateRoot: reviewSourcesApi.validateReviewRoot, dbModule: db, isValidProjectPath, runGitRead,
    isAuthorizedReviewProject, resolveWithinProject, blobSha1 })) return true;

  // GET /api/reviews/document?path=...&line=...
  if (p === '/api/reviews/document' && m === 'GET') {
    try {
      let filePath = url.searchParams.get('path');
      const line = url.searchParams.get('line') || 1;
      const cwd = url.searchParams.get('cwd') || '';
      const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session') || '';
      if (cwd) {
        if (!await isAuthorizedReviewProject(cwd, sessionId)) return jsonResponse(res, 403, { status: 'denied', reason: 'Invalid project path' });
        const resolution = await resolveReviewFile(cwd, filePath, { sessionId });
        if (resolution.status !== 'resolved') return documentResolutionFailure(res, resolution, filePath, sessionId, cwd);
        filePath = resolution.canonicalPath;
      }
      const document = documentReview.readDocument(filePath, { line, cwd });
      return jsonResponse(res, 200, { document });
    } catch (e) {
      return reviewRouteError(res, tagDocumentReviewClientError(e));
    }
  }

  // POST /api/reviews/document-review - create/reuse a review record for one document
  if (p === '/api/reviews/document-review' && m === 'POST') {
    readBody(req).then(async body => {
      let documentPath = body.path;
      let documentLine = body.line || 1;
      const position = /:(\d+)(?::\d+)?$/.exec(String(documentPath || ''));
      if (position) {
        documentPath = String(documentPath).slice(0, position.index);
        if (!body.line) documentLine = Number(position[1]);
      }
      const cwd = body.cwd || '';
      const sessionId = body.sessionId || body.session_id || '';
      if (cwd) {
        if (!await isAuthorizedReviewProject(cwd, sessionId)) return jsonResponse(res, 403, { status: 'denied', reason: 'Invalid project path' });
        const resolution = await resolveReviewFile(cwd, documentPath, { sessionId });
        if (resolution.status !== 'resolved') return documentResolutionFailure(res, resolution, documentPath, sessionId, cwd);
        documentPath = resolution.canonicalPath;
      }
      const document = documentReview.readDocument(documentPath, { line: documentLine, cwd });
      const review = db.listReviews({
        project_path: document.projectRoot,
        review_type: 'doc',
        artifact_path: document.path,
        limit: 1,
      })[0];
      const id = review?.id || await db.createReview({
        session_id: body.session_id || null,
        project_path: document.projectRoot,
        review_type: 'doc',
        artifact_path: document.path,
        artifact_hash: document.hash,
        base_ref: `doc:${document.relativePath}`,
      });
      await db.updateReview(id, {
        file_count: 1,
        artifact_hash: document.hash,
        summary: document.headings[0]?.text || path.basename(document.path),
      });
      return jsonResponse(res, review ? 200 : 201, {
        id,
        review: db.getReview(id),
        document,
      });
    }).catch(e => reviewRouteError(res, tagDocumentReviewClientError(e), { status: 400 }));
    return true;
  }

  // GET /api/reviews/diff?project=...&base=...
  if (p === '/api/reviews/diff' && m === 'GET') {
    const project = url.searchParams.get('project');
    const base = url.searchParams.get('base') || '';
    if (!project) return jsonResponse(res, 400, { error: 'project required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    diffForBase(project, base)
      .then(({ files, untracked }) => jsonResponse(res, 200, { files, untracked }))
      .catch(e => reviewRouteError(res, e));
    return true;
  }

  // POST /api/reviews/verify-commits — given a repo and a list of candidate SHAs
  // (mined from session output), return only the ones that are real commits, with
  // their short hash + subject. Lets the client linkify commit references safely.
  if (p === '/api/reviews/verify-commits' && m === 'POST') {
    readBody(req).then(async body => {
      const project = body && body.project;
      const shas = (body && Array.isArray(body.shas)) ? body.shas.slice(0, 50) : [];
      if (!project) return jsonResponse(res, 400, { error: 'project required' });
      if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
      gitUtils.verifyCommits(project, shas)
        .then(commits => jsonResponse(res, 200, { commits }))
        .catch(e => reviewRouteError(res, e));
    }).catch(e => reviewRouteError(res, e, { status: 400 }));
    return true;
  }

  // GET /api/reviews/diff-stat?project=...&base=...
  if (p === '/api/reviews/diff-stat' && m === 'GET') {
    const project = url.searchParams.get('project');
    if (!project) return jsonResponse(res, 400, { error: 'project required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    const base = url.searchParams.get('base') || '';
    diffStatForBase(project, base)
      .then(files => jsonResponse(res, 200, { files }))
      .catch(e => reviewRouteError(res, e));
    return true;
  }

  // GET /api/reviews/base-info?project=... — the default review base + per-base file counts,
  // so the client can default the COMPARE selector to "all branch work vs main" and label
  // each option with its count.
  if (p === '/api/reviews/base-info' && m === 'GET') {
    const project = url.searchParams.get('project');
    if (!project) return jsonResponse(res, 400, { error: 'project required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    runGitRead('getDefaultReviewBase', { cwd: project }).then(async (baseResponse) => {
      const def = baseResponse.reviewBase;
      const [vsMain, uncommitted, working, staged, untracked] = await Promise.all([
        def.mergeBase ? runGitRead('getDiffStatVsRef', { cwd: project, ref: def.mergeBase }).then(result => result.files) : Promise.resolve([]),
        runGitRead('getDiffStatVsRef', { cwd: project, ref: 'HEAD' }).then(result => result.files),
        runGitRead('getDiffStat', { cwd: project }).then(result => result.files),
        runGitRead('getDiffStat', { cwd: project, baseRef: '--staged' }).then(result => result.files),
        runGitRead('untrackedCount', { cwd: project }).then(r => r.total).catch(() => 0),
      ]);
      jsonResponse(res, 200, {
        defaultBase: def.sentinel,
        kind: def.kind,
        mainBranch: def.mainBranch,
        mergeBase: def.mergeBase,
        counts: {
          'vs-main': vsMain.length,
          'uncommitted': uncommitted.length,
          'working': working.length,
          'staged': staged.length,
          'untracked': untracked,
        },
      });
    }).catch(e => reviewRouteError(res, e));
    return true;
  }

  // GET /api/reviews/file-lines?project=&path=&from=&to=&ref= — fetch the "new"-side file
  // lines in [from,to] so the diff view can expand context hidden between hunks.
  if (p === '/api/reviews/file-lines' && m === 'GET') {
    const project = url.searchParams.get('project');
    const relPath = url.searchParams.get('path');
    if (!project || !relPath) return jsonResponse(res, 400, { error: 'project and path required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    const from = Math.max(1, parseInt(url.searchParams.get('from') || '1', 10));
    const toRaw = parseInt(url.searchParams.get('to') || '0', 10);
    const ref = url.searchParams.get('ref') || '';
    gitUtils.getFileAtRef(project, relPath, ref).then(content => {
      const all = String(content).split('\n');
      const to = toRaw > 0 ? Math.min(toRaw, all.length) : all.length;
      const lines = all.slice(from - 1, to).map((text, i) => ({ num: from + i, text }));
      jsonResponse(res, 200, { lines, total: all.length });
    }).catch(e => reviewRouteError(res, e));
    return true;
  }

  // GET /api/reviews/file-resolve?project=&path=&sessionId= canonical resolution.
  if (p === '/api/reviews/file-resolve' && m === 'GET') {
    const project = url.searchParams.get('project');
    const requestedPath = url.searchParams.get('path');
    const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session') || '';
    if (!project || !requestedPath) return jsonResponse(res, 400, { status: 'invalid', reason: 'project and path required' });
    if (!await isAuthorizedReviewProject(project, url.searchParams.get('sessionId') || url.searchParams.get('session') || '')) return jsonResponse(res, 403, { status: 'denied', reason: 'Invalid project path' });
    try {
      const result = await resolveReviewFile(project, requestedPath, { sessionId });
      return jsonResponse(res, resolutionStatusCode(result.status), resolutionPayload(result, requestedPath, sessionId, project));
    } catch (error) {
      return reviewRouteError(res, error, { status: 503, payload: { status: 'incomplete', retryable: true } });
    }
  }

  // CTM-owned shell around a static sandboxed document. Legacy serve-html is an adapter.
  // Plan + render, extracted to lib/file-preview-plan.js — same bytes as before.
  if ((p === '/api/reviews/file-preview' || p === '/api/reviews/serve-html') && m === 'GET') {
    const requestedPath = url.searchParams.get('path');
    const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session') || '';
    const plan = await previewPlan.planPreview(url.searchParams.get('project'), requestedPath, sessionId, previewPlanDeps);
    if (plan.kind === 'incomplete' && plan.cause) return reviewRouteError(res, plan.cause, { status: 503, payload: { status: 'incomplete', retryable: true } });
    return previewPlan.renderPreview(req, res, plan, { embed: url.searchParams.get('embed') === '1' });
  }

  // The BOX side of the preview split. The hub forwards this one small JSON call
  // to the machine that owns the document; the box resolves, mints the scope in its own Map and
  // answers the plan, and the hub renders the shell with its own origin.
  if (p === '/api/reviews/file-preview-scope' && m === 'GET') {
    const requestedPath = url.searchParams.get('path');
    const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session') || '';
    const plan = await previewPlan.planPreview(url.searchParams.get('project'), requestedPath, sessionId, previewPlanDeps);
    return previewPlan.sendPlanJson(res, plan);
  }

  const previewResourceMatch = p.match(/^\/api\/reviews\/file-preview-resource\/([a-f0-9]{32})\/(.+)$/);
  if (previewResourceMatch && m === 'GET') {
    const id = previewResourceMatch[1];
    const resource = await filePreview.readPreviewResource(id, previewResourceMatch[2]);
    if (resource.status !== 'ok') {
      const code = { denied: 403, 'not-found': 404, expired: 410, 'too-large': 413, unsupported: 415, invalid: 400, incomplete: 503 }[resource.status] || 500;
      return jsonResponse(res, code, resource);
    }
    // The SAME CSP string the hub writes for a box-owned resource, so a proxied preview
    // is never served under a weaker policy than a local one.
    return sendStaticResponse(res, 200, resource.data, resource.type,
      filePreview.resourceCsp(previewNamespace(req, id)));
  }

  // True bounded raw-text destination.
  if ((p === '/api/reviews/file-raw' || p === '/api/reviews/text') && m === 'GET') {
    const project = url.searchParams.get('project');
    const requestedPath = url.searchParams.get('path');
    if (!project || !requestedPath) return jsonResponse(res, 400, { status: 'invalid', reason: 'project and path required' });
    if (!await isAuthorizedReviewProject(project, url.searchParams.get('sessionId') || url.searchParams.get('session') || '')) return jsonResponse(res, 403, { status: 'denied', reason: 'Invalid project path' });
    let result;
    try { result = await resolveReviewFile(project, requestedPath, { sessionId: url.searchParams.get('sessionId') || url.searchParams.get('session') || '' }); }
    catch (error) { return reviewRouteError(res, error, { status: 503, payload: { status: 'incomplete', retryable: true } }); }
    if (result.status !== 'resolved') return jsonResponse(res, resolutionStatusCode(result.status), resolutionPayload(result, requestedPath));
    const checked = await fileReferenceResolver.safeFile(result.root, result.canonicalPath);
    if (!checked.path) {
      const state = checked.denied ? 'denied' : checked.incomplete ? 'incomplete' : 'not-found';
      return jsonResponse(res, resolutionStatusCode(state), { status: state, reason: checked.reason });
    }
    let handle;
    try { handle = await fs.promises.open(checked.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
    catch (error) { return reviewRouteError(res, error); }
    let bounded;
    try { bounded = await filePreview.readHandleBounded(handle, await handle.stat(), MAX_SOURCE_BYTES); }
    finally { await handle.close(); }
    if (bounded.status !== 'ok') {
      const code = bounded.status === 'too-large' ? 413 : bounded.status === 'unsupported' ? 415 : 503;
      return jsonResponse(res, code, bounded);
    }
    const data = bounded.data;
    if (looksBinary(data)) return jsonResponse(res, 415, { status: 'unsupported', reason: 'binary file' });
    return sendStaticResponse(res, 200, data, 'text/plain; charset=utf-8', "default-src 'none'; sandbox");
  }

  // GET /api/reviews/source?project=&path=&line=&ref=&from=&to= — read-only source viewer
  // primitive. Unlike file-lines (git-tracked content
  // only), an empty `ref` reads the WORKING TREE from disk via resolveWithinProject, so an
  // untracked just-created file still renders. A non-empty `ref` delegates to
  // gitUtils.getFileAtRef, same as file-lines. See the path-resolution order below.
  if (p === '/api/reviews/source' && m === 'GET') {
    const project = url.searchParams.get('project');
    const rawPath = url.searchParams.get('path');
    if (!project || !rawPath) return jsonResponse(res, 400, { error: 'project and path required' });
    const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session') || '';
    if (!await isAuthorizedReviewProject(project, sessionId)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    return handleSourceRoute(res, project, rawPath, url.searchParams);
  }

  // GET /api/reviews/commits?project=...
  if (p === '/api/reviews/commits' && m === 'GET') {
    const project = url.searchParams.get('project');
    if (!project) return jsonResponse(res, 400, { error: 'project required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    gitUtils.getCommits(project, 30)
      .then(commits => jsonResponse(res, 200, { commits }))
      .catch(e => reviewRouteError(res, e));
    return true;
  }

  // GET /api/reviews/commit-log?project=...&count=...
  if (p === '/api/reviews/commit-log' && m === 'GET') {
    const project = url.searchParams.get('project');
    const count = parseInt(url.searchParams.get('count') || '20', 10);
    if (!project) return jsonResponse(res, 400, { error: 'project required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    gitUtils.getCommitLog(project, Math.min(count, 50))
      .then(commits => jsonResponse(res, 200, { commits }))
      .catch(e => reviewRouteError(res, e));
    return true;
  }

  // GET /api/reviews/branch?project=...
  if (p === '/api/reviews/branch' && m === 'GET') {
    const project = url.searchParams.get('project');
    if (!project) return jsonResponse(res, 400, { error: 'project required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    runGitRead('getBranch', { cwd: project })
      .then(result => jsonResponse(res, 200, { branch: result.branch || '' }))
      .catch(e => reviewRouteError(res, e));
    return true;
  }

  // GET /api/reviews/tracked-projects - list all tracked project folders with change counts
  if (p === '/api/reviews/tracked-projects' && m === 'GET') {
    const getTrackedProjects = module.exports._getTrackedProjects;
    if (!getTrackedProjects) return jsonResponse(res, 500, { error: 'tracker not initialized' });
    getTrackedProjects()
      .then(result => {
        if (Array.isArray(result)) return jsonResponse(res, 200, { projects: result });
        const projects = Array.isArray(result && result.projects) ? result.projects : [];
        const generatedAt = result && result.generatedAt || null;
        const refreshing = Boolean(result && result.refreshing);
        const stale = Boolean(result && result.stale);
        jsonResponse(res, 200, {
          projects,
          generatedAt,
          refreshing,
          stale,
          sources: result && result.sources ? result.sources : null,
        });
      })
      .catch(e => reviewRouteError(res, e));
    return true;
  }

  // GET /api/reviews/file?project=...&path=... - serve image files from project
  if (p === '/api/reviews/file' && m === 'GET') {
    const project = url.searchParams.get('project');
    const filePath = url.searchParams.get('path');
    if (!project || !filePath) return jsonResponse(res, 400, { error: 'project and path required' });
    if (!await isValidProjectPath(project)) return jsonResponse(res, 403, { error: 'Invalid project path' });
    // Only allow image extensions
    const ext = path.extname(filePath).toLowerCase();
    const imageExts = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.bmp': 'image/bmp' };
    if (!imageExts[ext]) return jsonResponse(res, 400, { error: 'Only image files are supported' });
    // Prevent path traversal (incl. symlinks escaping the project — see resolveWithinProject)
    const resolved = resolveWithinProject(project, filePath);
    if (!resolved) return jsonResponse(res, 403, { error: 'Invalid file path' });
    try {
      const data = fs.readFileSync(resolved);
      res.writeHead(200, { 'Content-Type': imageExts[ext], 'Content-Length': data.length, 'Cache-Control': 'no-cache' });
      res.end(data);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('File not found');
    }
    return true;
  }

  // --- Review CRUD ---

  // POST /api/reviews - create a new review
  if (p === '/api/reviews' && m === 'POST') {
    readBody(req).then(async body => {
      const { session_id, project_path, base_ref } = body;
      if (!project_path) return jsonResponse(res, 400, { error: 'project_path required' });
      if (!await isValidProjectPath(project_path)) return jsonResponse(res, 403, { error: 'Invalid project path' });
      const id = await db.createReview({ session_id, project_path, base_ref });
      jsonResponse(res, 201, { id });
    }).catch(e => reviewRouteError(res, e, { status: 400 }));
    return true;
  }

  // GET /api/reviews - list reviews
  if (p === '/api/reviews' && m === 'GET') {
    const project_path = url.searchParams.get('project');
    const session_id = url.searchParams.get('session');
    const reviews = db.listReviews({ project_path, session_id });
    return jsonResponse(res, 200, reviews);
  }

  // GET /api/reviews/:id
  const reviewMatch = p.match(/^\/api\/reviews\/(\d+)$/);
  if (reviewMatch && m === 'GET') {
    const review = db.getReview(parseInt(reviewMatch[1]));
    if (!review) return jsonResponse(res, 404, { error: 'Review not found' });
    return jsonResponse(res, 200, review);
  }

  // PUT /api/reviews/:id
  if (reviewMatch && m === 'PUT') {
    readBody(req).then(async body => {
      await db.updateReview(parseInt(reviewMatch[1]), body);
      jsonResponse(res, 200, { ok: true });
    }).catch(e => reviewRouteError(res, e, { status: 400 }));
    return true;
  }

  // DELETE /api/reviews/:id
  if (reviewMatch && m === 'DELETE') {
    void db.deleteReview(parseInt(reviewMatch[1]))
      .then(() => jsonResponse(res, 200, { ok: true }))
      .catch((e) => reviewRouteError(res, e, { status: 400 }));
    return true;
  }

  // --- Review Comments ---

  // POST /api/reviews/:id/comments
  const commentsMatch = p.match(/^\/api\/reviews\/(\d+)\/comments$/);
  if (commentsMatch && m === 'POST') {
    readBody(req).then(async body => {
      const reviewId = parseInt(commentsMatch[1], 10);
      if (!db.getReview(reviewId)) return jsonResponse(res, 404, { error: 'Review not found' });
      const id = await db.addReviewComment(sanitizeReviewCommentInput(reviewId, body));
      jsonResponse(res, 201, { id });
    }).catch(e => reviewRouteError(res, e, { status: 400 }));
    return true;
  }

  // PUT /api/review-comments/:id
  const commentMatch = p.match(/^\/api\/review-comments\/(\d+)$/);
  if (commentMatch && m === 'PUT') {
    readBody(req).then(async body => {
      await db.updateReviewComment(parseInt(commentMatch[1], 10), sanitizeReviewCommentUpdate(body));
      jsonResponse(res, 200, { ok: true });
    }).catch(e => reviewRouteError(res, e, { status: 400 }));
    return true;
  }

  // DELETE /api/review-comments/:id
  if (commentMatch && m === 'DELETE') {
    void db.deleteReviewComment(parseInt(commentMatch[1]))
      .then(() => jsonResponse(res, 200, { ok: true }))
      .catch((e) => reviewRouteError(res, e, { status: 400 }));
    return true;
  }

  // --- Compose review prompt for sending to Claude ---
  const composeMatch = p.match(/^\/api\/reviews\/(\d+)\/compose$/);
  if (composeMatch && m === 'GET') {
    const review = db.getReview(parseInt(composeMatch[1]));
    if (!review) return jsonResponse(res, 404, { error: 'Review not found' });
    const prompt = composeReviewPrompt(review);
    return jsonResponse(res, 200, { prompt });
  }

  // POST /api/reviews/reveal {project, path} — reveal a project file in Finder (macOS
  // `open -R`). Path-validated; best-effort (the file-router menu's "Reveal" action).
  if (p === '/api/reviews/reveal' && m === 'POST') {
    readBody(req).then(async body => {
      const project = String(body.project || '');
      const filePath = String(body.path || '');
      const sessionId = String(body.sessionId || body.session || '');
      if (!project || !filePath) return jsonResponse(res, 400, { error: 'project and path required' });
      if (!await isAuthorizedReviewProject(project, sessionId)) return jsonResponse(res, 403, { error: 'Invalid project path' });
      const result = await resolveReviewFile(project, filePath, { sessionId });
      if (result.status !== 'resolved') {
        return jsonResponse(res, resolutionStatusCode(result.status), resolutionPayload(result, filePath));
      }
      const resolved = result.canonicalPath;
      try {
        const { execFile } = require('child_process');
        const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
        const args = process.platform === 'darwin' ? ['-R', resolved] : [path.dirname(resolved)];
        execFile(cmd, args, () => {});
        jsonResponse(res, 200, { ok: true });
      } catch (e) {
        reviewRouteError(res, e);
      }
    }).catch(e => reviewRouteError(res, e, { status: 400 }));
    return true;
  }

  return false; // Not handled
}

// Compose structured review prompt from comments
function composeReviewPrompt(review) {
  const comments = review.comments.filter(c => c.status === 'open');
  if (comments.length === 0) return 'No review comments to address.';

  const byFile = {};
  for (const c of comments) {
    if (!byFile[c.file_path]) byFile[c.file_path] = [];
    byFile[c.file_path].push(c);
  }

  const reviewKind = review.review_type === 'doc' ? 'documentation review' : 'code review';
  const lines = [`Please address these ${reviewKind} comments:\n`];

  for (const [filePath, fileComments] of Object.entries(byFile)) {
    lines.push(`## ${filePath}\n`);
    for (const c of fileComments) {
      const lineRef = c.line_end && c.line_end !== c.line_start
        ? `Lines ${c.line_start}-${c.line_end}`
        : `Line ${c.line_start}`;
      const anchor = c.anchor_kind === 'block' && c.block_id ? ` (${c.block_id})` : '';
      const normalizedSeverity = normalizeReviewSeverity(c.severity);
      const severity = normalizedSeverity !== 'comment' ? ` [${normalizedSeverity}]` : '';
      const quote = c.anchor_kind === 'element' || c.anchor_kind === 'text' ? parseAnchor(c.block_id)?.quote?.exact : null;
      if (typeof quote === 'string') {
        lines.push(`**Line ${c.line_start}** ("${quote.slice(0, 120)}")${severity}: ${c.body}\n`);
        continue;
      }
      lines.push(`**${lineRef}${anchor}**${severity}: ${c.body}\n`);
    }
  }

  if (review.summary) {
    lines.push(`\n## Overall\n\n${review.summary}`);
  }

  return lines.join('\n');
}

module.exports = {
  handleReviewApi,
  checkForChanges,
  setGitReadRunner,
  setSessionIdentityReader,
  setSessionTextMentionReader,
  setReviewRegistry,
  composeReviewPrompt,
  _normalizeReviewSeverity: normalizeReviewSeverity,
  _normalizeReviewStatus: normalizeReviewStatus,
  _sanitizeReviewCommentInput: sanitizeReviewCommentInput,
  _sanitizeReviewCommentUpdate: sanitizeReviewCommentUpdate,
  _documentReview: documentReview,
  _resolveWithinProject: resolveWithinProject,
  _resolveWithinScratchpad: resolveWithinScratchpad,
  _resolveFileReference: fileReferenceResolver.resolveFileReference,
  _isAuthorizedReviewProject: isAuthorizedReviewProject,
};
