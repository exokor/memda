'use strict';
// Code Review Module. Depends on: window._ctmState (from index.html), window.escHtml, window.toast, window.send

// --- Pure source-view helpers (node-testable; no DOM) -------------------------------- Mirrors file-context-menu.js:85's `typeof document === 'undefined'` split: the URL/anchor construction and the exists:false / 413 state selection for the read-only source viewer must be testable without a browser, and the browser code below must call these exact functions (not a copy) so a node test exercises the real composition, not a stand-in for it.
var CTMSourceViewCore = (function() {
  function clampLine(line, total) {
    const n = Math.max(1, Math.floor(Number(line)) || 1);
    if (total == null) return n;
    const t = Math.max(1, Math.floor(Number(total)) || 1);
    return Math.min(n, t);
  }

  // Builds the hash CR.openSourceView writes via history.replaceState (and the canonical
  // form it rewrites to once the server confirms the resolved path). Anchor grammar is
  // GitHub's `#L<n>`, appended AFTER the query string — so the
  // hash literally contains a second `#`. That is valid (everything after the first `#`
  // in a URL is the fragment; a `#` inside it is just a character), but it means the
  // generic `&`-splitting hash parser in index.html would otherwise glue `#L<n>` onto
  // whichever query param happens to come last — callers reading the hash back out
  // must strip a trailing `#L\d+` from any param value they trust (see index.html's
  // `type === 'src'` branch).
  function buildSourceHash(opts) {
    opts = opts || {};
    const line = clampLine(opts.line, opts.total);
    const params = new URLSearchParams();
    params.set('type', 'src');
    params.set('path', opts.path || '');
    params.set('line', String(line));
    if (opts.cwd) params.set('cwd', opts.cwd);
    if (opts.sessionId) params.set('session', opts.sessionId); if (opts.machine) params.set('machine', opts.machine); if (opts.col) params.set('col', String(Math.max(1, Number(opts.col) || 1)));
    return '#review&' + params.toString() + '#L' + line;
  }
  function buildSourceRequestPath(opts) { opts = opts || {}; const params = new URLSearchParams(); params.set('project', opts.cwd || ''); params.set('path', opts.path || ''); if (opts.sessionId) params.set('sessionId', opts.sessionId); return '/reviews/source?' + params.toString(); }
  // Classifies a GET /api/reviews/source response (http status + parsed JSON body) into
  // exactly one render state. The one invariant this whole design exists to protect:
  // exists:false WITH a non-empty degraded[] means "we could not search
  // properly", not "this file is not here" — those must render as different states, and
  // resolving that ambiguity happens here, once, rather than being reinvented per call site.
  function classifySourceResponse(status, body) {
    body = body || {};
    if (status === 403) {
      return { kind: 'invalid', message: body.error || 'Invalid path' };
    }
    if (status === 413) {
      const reason = body.reason === 'binary' ? 'binary' : 'size';
      return { kind: reason === 'binary' ? 'binary' : 'too-large', reason, total: body.total, limit: body.limit };
    }
    if (body.exists === false) {
      const degraded = Array.isArray(body.degraded) ? body.degraded : [];
      return {
        kind: degraded.length ? 'incomplete-search' : 'not-found',
        path: body.path || '',
        searchedRoots: Array.isArray(body.searchedRoots) ? body.searchedRoots : [],
        nearMatches: Array.isArray(body.nearMatches) ? body.nearMatches : [],
        degraded,
      };
    }
    if (body.exists === true) {
      return {
        kind: 'ok',
        path: body.path || '', requestPath: body.requestPath || body.path || '',
        relPath: body.relPath || '', requestProject: body.requestProject || '',
        project: body.project || '', sessionId: body.sessionId || '',
        revision: body.revision || null,
        language: body.language || '',
        lines: Array.isArray(body.lines) ? body.lines : [],
        total: Number(body.total) || 0,
        truncated: !!body.truncated,
      };
    }
    return { kind: 'error', message: 'Unexpected /api/reviews/source response' };
  }

  // Human-readable byte size for the binary/too-large states. Pure formatting,
  // no locale surprises needed for a developer-facing viewer.
  function formatBytes(n) {
    const bytes = Number(n) || 0;
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  // highlight.js is regex-based and runs synchronously on the main thread. The server
  // will serve a file up to MAX_SOURCE_BYTES (2 MiB), and highlighting something that
  // size blocks the event loop long enough to freeze the UI — the exact class of stall
  // bin/main-thread-lint.js polices on the server side. Above these bounds we render
  // the (already correct, already escaped) plain text and SAY SO in the UI rather than
  // silently dropping colour or silently janking.
  const MAX_HIGHLIGHT_BYTES = 256 * 1024;
  const MAX_HIGHLIGHT_LINES = 5000;

  function highlightDecision(view) {
    const lines = (view && Array.isArray(view.lines)) ? view.lines : [];
    const lineCount = lines.length;
    let bytes = 0;
    for (const l of lines) bytes += (l && typeof l.text === 'string' ? l.text.length : 0) + 1;
    if (lineCount > MAX_HIGHLIGHT_LINES) {
      return { highlight: false, reason: 'lines', lineCount, bytes, limitLines: MAX_HIGHLIGHT_LINES };
    }
    if (bytes > MAX_HIGHLIGHT_BYTES) {
      return { highlight: false, reason: 'bytes', lineCount, bytes, limitBytes: MAX_HIGHLIGHT_BYTES };
    }
    return { highlight: true, reason: '', lineCount, bytes };
  }

  const core = {
    clampLine, buildSourceHash, buildSourceRequestPath, classifySourceResponse, formatBytes,
    highlightDecision, MAX_HIGHLIGHT_BYTES, MAX_HIGHLIGHT_LINES,
  };
  if (typeof window !== 'undefined') window.CTMSourceView = core;
  return core;
})();
if (typeof module === 'object' && module.exports) {
  module.exports = CTMSourceViewCore;
}

function _ctmReviewsMain() {

const CR = {};
let pinnedProjects = []; // Array of pinned project paths, persisted via savePref
let projectChooserState = {
  projects: [],
  query: '',
  filter: 'all',
  generatedAt: 0,
  refreshing: false,
  stale: false,
  sources: { auto: true, roots: [], hidden: 0, hiddenPaths: [], rejected: [], fromSessions: 0, fromRoots: 0, fromWorktrees: 0 },
};

let crState = {
  reviewType: 'code',    // code | doc | src
  reviewId: null,        // Current review DB id
  sessionId: null,       // Linked session
  projectPath: null,     // Project directory
  baseRef: '',           // Base commit ref (empty = working tree)
  branch: '',
  files: [],             // Parsed diff files
  untrackedInfo: null,   // Untracked summary from GET /reviews/diff, or null
  tree: null, pane: 'diff', // repo tree cache + diff|file pane for activeFile
  activeFile: null,      // Currently viewed file path
  comments: [],          // All comments for current review
  viewedFiles: new Set(),// Paths marked "Viewed" (review progress), persisted per review+base
  diffMode: 'unified',   // unified | split
  document: null,         // Current document artifact in doc review mode
  documentCandidates: null,
  docViewMode: 'rendered',// rendered | source | split
  activeBlock: null,      // Current document block id
  source: null,           // Loaded source-view artifact ({path, relPath, project, revision, language, lines, total})
  sourceView: null,       // Classified render state from CTMSourceView.classifySourceResponse
  sourceLine: 1,          // Target line for the source viewer
  fileBlob: null,         // git blob sha of the File pane's loaded content
  focusedLine: null,      // last-clicked File-pane gutter line, for the `c` shortcut
  _sourceCwd: '',         // cwd/project used for the current source view (for refresh)
  selectStart: null,     // Line selection start for range comments
  fileChangeCount: 0,    // For badge
  fileChangeUntracked: 0, // new-file share for the session bar
  docLine: 1,
  _view: 'projects',
  _openSeq: 0,
  _diffSeq: 0,
  _projectSeq: 0, machine: '', // The box this review is open on ('' = this hub); set before the first request
};

// --- Review navigation history (browser-style back/forward between review locations) --- A small in-module stack of review "locations" (hub / a code target / a document); independent of the global browser history so it only tracks moves inside the Review page. navRecord() is suppressed while a back/forward replay is in flight.
let navStack = [];
let navIndex = -1;
let _navInProgress = false;

function navCurrent() { return navIndex >= 0 ? navStack[navIndex] : null; }
function navCanBack() { return navIndex > 0; }
function navCanForward() { return navIndex >= 0 && navIndex < navStack.length - 1; }

function navRecord(entry) {
  if (_navInProgress || !entry || !entry.hash) return;
  const cur = navCurrent();
  if (cur && cur.hash === entry.hash) { navStack[navIndex] = entry; updateNavButtons(); return; }
  if (navIndex < navStack.length - 1) navStack = navStack.slice(0, navIndex + 1);
  navStack.push(entry);
  if (navStack.length > 50) { navStack = navStack.slice(navStack.length - 50); }
  navIndex = navStack.length - 1;
  updateNavButtons();
}

function navGo(entry) {
  if (!entry) return;
  _navInProgress = true;
  const done = () => { _navInProgress = false; updateNavButtons(); };
  try {
    let p;
    if (entry.kind === 'doc' && entry.path) {
      p = CR.openDocumentReview(entry.path, entry.line || 1, entry.opts || {});
    } else if (entry.kind === 'src' && entry.path) {
      p = CR.openSourceView(entry.path, entry.line || 1, entry.opts || {});
    } else if (entry.kind === 'code' && entry.projectPath) {
      p = CR.openReview(entry.sessionId || null, entry.projectPath);
    } else {
      p = CR.showProjectList();
    }
    if (p && typeof p.finally === 'function') p.finally(done); else done();
  } catch { done(); }
}

CR.navBack = function() { if (navCanBack()) { CR.guardedNav(() => { navIndex--; navGo(navStack[navIndex]); }); } };
CR.navForward = function() { if (navCanForward()) { CR.guardedNav(() => { navIndex++; navGo(navStack[navIndex]); }); } };
CR.returnToCode = function() { CR.guardedNav(() => { const e = navStack.slice(0, navIndex + 1).reverse().find(x => x.kind === 'code' && x.projectPath); if (!e) return CR.showProjectList(); CR.openReview(e.sessionId || null, e.projectPath, paramsFromHash(e.hash).get('file') || undefined); }); };

function updateNavButtons() {
  document.querySelectorAll('.cr-nav-back').forEach(b => { b.disabled = !navCanBack(); });
  document.querySelectorAll('.cr-nav-fwd').forEach(b => { b.disabled = !navCanForward(); });
}

// Shared shell: back/forward cluster + breadcrumb, used by every review header so
// navigation reads the same in the hub, the diff viewer, and the doc reviewer.
function _navClusterHTML(crumbs) {
  const items = (crumbs || []).map((c, i) => {
    const sep = i > 0 ? '<span class="cr-crumb-sep" aria-hidden="true">&rsaquo;</span>' : '';
    const last = i === crumbs.length - 1;
    const extraClass = c.className ? ` ${escAttr(c.className)}` : '';
    const dir = c.dir ? `<span class="cr-doc-header-dir" title="${escAttr(c.title || c.label)}"><bdi>${escHtml(c.dir)}</bdi></span>` : '';
    if (last || !c.onclick) return `${sep}${dir}<span class="cr-crumb active${extraClass}" title="${escAttr(c.title || c.label)}">${escHtml(c.label)}</span>`;
    return `${sep}<span class="cr-crumb${extraClass}" role="link" tabindex="0" title="${escAttr(c.title || c.label)}" onclick="${c.onclick}">${escHtml(c.label)}</span>`;
  }).join('');
  return `<div class="cr-navcluster">
    <div class="cr-nav-history" role="group" aria-label="Review history">
      <button class="cr-nav-btn cr-nav-back" type="button" title="Back (Alt+&larr;)" onclick="CR.navBack()" ${navCanBack() ? '' : 'disabled'}>&#x2190;</button>
      <button class="cr-nav-btn cr-nav-fwd" type="button" title="Forward (Alt+&rarr;)" onclick="CR.navForward()" ${navCanForward() ? '' : 'disabled'}>&#x2192;</button>
    </div>
    <nav class="cr-breadcrumb" aria-label="Breadcrumb">${items}</nav>
  </div>`;
}

async function api(path, method, body) {
  const token = window._ctmState?.token || '';
  const opts = { method: method || 'GET', headers: {} };
  if (body) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(ReviewTarget.apiPath(path, crState.machine, token), opts);
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (!res.ok || (data && data.error)) {
    const err = new Error((data && data.error) || ('HTTP ' + res.status));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data || {};
}

function normalizeReviewSeverity(severity) {
  severity = String(severity || 'comment').trim().toLowerCase();
  return ['comment', 'suggestion', 'issue', 'nit', 'question'].includes(severity) ? severity : 'comment';
}

function basename(p) { return globalThis.CtmFsPath?.baseName(p, globalThis.CtmFsPath?.flavorForPath(p)) || 'document'; } // The one copy of the path rules

function _reviewPathSegments(p) { return globalThis.CtmFsPath?.splitSegments(p, globalThis.CtmFsPath?.flavorForPath(p)) ?? []; }

function replaceHash(hash) {
  history.replaceState(null, '', location.pathname + location.search + (hash || ''));
  const cur = navCurrent();
  if (cur && cur.kind === 'code' && String(hash || '').startsWith('#review&')) cur.hash = hash;
}

function paramsFromHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  const amp = raw.indexOf('&');
  if (amp >= 0) return new URLSearchParams(raw.slice(amp + 1));
  return new URLSearchParams(raw);
}

function sessionIdFromHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  if (raw.startsWith('session=')) return decodeURIComponent(raw.slice('session='.length));
  const params = paramsFromHash(hash);
  return params.get('session') || params.get('sessionId') || '';
}

function activateSessionRoute(sessionId) {
  if (!sessionId) return false;
  const state = window._ctmState || window.state;
  if (state) {
    state.pendingHashSession = sessionId;
    state.pendingHashType = 'active';
  }
  if (state?.sessions && typeof state.sessions.has === 'function' && state.sessions.has(sessionId) &&
      typeof window.activateTab === 'function') {
    window.activateTab(sessionId);
  } else {
    replaceHash('#session=' + encodeURIComponent(sessionId));
  }
  return true;
}

function isRecoverableDocumentOpenError(err) {
  const status = Number(err && (err.status || err.statusCode)) || 0;
  if (status === 400 || status === 404) return true;
  return /document not found|relative document path requires|document path must be a file|unsupported document type/i
    .test(String(err && err.message || ''));
}

function recoverFailedDocumentReviewNavigation(err, opts, previousHash) {
  if (!isRecoverableDocumentOpenError(err)) return false;
  const currentHash = String(location.hash || '');
  const sessionId = opts?.sessionId || sessionIdFromHash(currentHash) || sessionIdFromHash(previousHash);
  if (activateSessionRoute(sessionId)) return true;
  if (previousHash && previousHash !== currentHash && !String(previousHash).startsWith('#review&type=doc')) {
    replaceHash(previousHash);
    return true;
  }
  if (currentHash.startsWith('#review') || currentHash === '#codereview') {
    replaceHash('#review');
    return true;
  }
  return false;
}

function markdownToSafeHtml(markdown) {
  const text = String(markdown || '');
  if (typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
    const clean = DOMPurify.sanitize(marked.parse(text, { breaks: true, gfm: true }));
    return _highlightHtmlCodeBlocks(clean);
  }
  return escHtml(text).replace(/\n/g, '<br>');
}

// Post-process already-sanitized markdown HTML: syntax-highlight fenced code
// blocks via highlight.js. marked emits `<pre><code class="language-x">`; hljs
// adds <span class="hljs-…"> children (no new tags/attrs beyond what DOMPurify
// already permits), so the result stays safe to inject.
function _highlightHtmlCodeBlocks(html) {
  if (typeof hljs === 'undefined') return html;
  try {
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    tmp.querySelectorAll('pre code').forEach(block => {
      // Only highlight fences with an explicit language (```js). Skip plain/ASCII
      // blocks — auto-detection mis-colors diagrams and prose-in-fences.
      const lang = [...block.classList].find(c => c.startsWith('language-'));
      if (!lang || !hljs.getLanguage(lang.slice('language-'.length))) return;
      try { hljs.highlightElement(block); } catch {}
    });
    return tmp.innerHTML;
  } catch { return html; }
}

// Highlight one diff line's content for a given language. Single-line highlight
// (no cross-line block context) — the standard trade-off for per-row diff tables.
// Falls back to plain escaped text when hljs or the language is unavailable.
function _highlightLine(text, language) {
  const s = String(text || '');
  if (!s) return '';
  if (typeof hljs !== 'undefined' && language) {
    try {
      if (hljs.getLanguage && hljs.getLanguage(language)) {
        return hljs.highlight(s, { language, ignoreIllegal: true }).value;
      }
    } catch {}
  }
  return escHtml(s);
}

function docRawForBlock(block) {
  const doc = crState.document;
  if (!doc || !block) return '';
  return (doc.lines || [])
    .slice(Math.max(0, block.lineStart - 1), Math.max(block.lineStart, block.lineEnd))
    .map(line => line.text)
    .join('\n');
}

// Delegates to review-doc-blocks.js's pure, node-tested lookup — one
// implementation, not a second copy that could drift from it.
function findDocBlock(blockId) {
  const blocks = crState.document?.blocks || [];
  return window.ReviewDocBlocks ? window.ReviewDocBlocks.findBlockById(blocks, blockId) : blocks.find(b => b.id === blockId) || null;
}

function findDocBlockForLine(line) {
  const n = Math.max(1, Number(line) || 1);
  return (crState.document?.blocks || []).find(block => block.lineStart <= n && block.lineEnd >= n)
    || (crState.document?.blocks || [])[0]
    || null;
}

function docCommentMatchesPath(comment) {
  return crState.document && comment.file_path === crState.document.path;
}

function docCommentsEndingAtLine(line) {
  const n = Number(line) || 1;
  return crState.comments.filter(c => docCommentMatchesPath(c) && Number(c.line_end || c.line_start) === n);
}

function renderCurrentReviewSurface() {
  if (crState.reviewType === 'doc') {
    renderDocTree();
    renderDocReview();
  } else {
    renderDiff();
    renderTreePane();
  }
  if (window.ReviewCommentsRail) window.ReviewCommentsRail.render(_panelCtx());
}

// --- Pinned projects ---
CR.togglePinProject = function(projectPath) {
  const idx = pinnedProjects.indexOf(projectPath);
  if (idx >= 0) pinnedProjects.splice(idx, 1);
  else pinnedProjects.push(projectPath);
  if (typeof window.savePref === 'function') window.savePref('pinned_projects', pinnedProjects);
  CR.showProjectList();
};

CR.loadPinnedProjects = function(prefs) {
  if (prefs && Array.isArray(prefs)) pinnedProjects = prefs;
};

function homeShortPath(value) { return globalThis.CtmFsPath?.shortenHome(String(value || ''), globalThis.CtmFsPath?.flavorForPath(value)) ?? String(value || ''); }

function reviewTargetInfo(project) {
  const projectPath = String(project?.path || project?.cwd || '');
  const name = String(project?.name || basename(projectPath) || 'folder');
  const branch = String(project?.branch || '');
  const repoRoot = String(project?.repoRoot || projectPath);
  const projectSegments = _reviewPathSegments(projectPath), wtAt = projectSegments.findIndex((seg, i) => (seg === '.claude' || seg === '.memda') && projectSegments[i + 1] === 'worktrees' && projectSegments[i + 2]); // The pattern reads SEGMENTS, so a win32 path matches too
  const isWorktree = project?.kind === 'worktree' || (project?.kind == null && wtAt >= 0); // registry `kind` wins when present (hub cards); path-only callers (renderHeader after open, hash/session-bar entry) fall back to the path pattern

  if (isWorktree) {
    const claudeMatch = wtAt >= 0 && projectSegments[wtAt] === '.claude' ? [null, projectSegments[wtAt + 2]] : null;
    const memdaMatch = wtAt >= 0 && projectSegments[wtAt] === '.memda' ? [null, projectSegments[wtAt + 2]] : null;
    const provider = claudeMatch ? 'Claude' : memdaMatch ? 'Memda' : '';
    const worktreeName = (claudeMatch && claudeMatch[1]) || (memdaMatch && memdaMatch[1]) || name;
    return {
      kind: claudeMatch ? 'claude-worktree' : memdaMatch ? 'memda-worktree' : 'worktree',
      label: provider ? `${provider} worktree` : 'Worktree',
      isWorktree: true,
      displayName: name,
      worktreeName,
      repoName: basename(repoRoot),
      repoRoot,
      innerFolder: '',
      path: projectPath,
      shortPath: homeShortPath(projectPath),
      branch,
    };
  }

  const looksLikeGit = !!branch;
  return {
    kind: looksLikeGit && branch === 'main' ? 'main-checkout' : looksLikeGit ? 'git-folder' : 'folder',
    label: looksLikeGit && branch === 'main' ? 'Main checkout' : looksLikeGit ? 'Git folder' : 'Folder',
    isWorktree: false,
    displayName: name,
    worktreeName: '',
    repoName: name,
    repoRoot,
    innerFolder: '',
    path: projectPath,
    shortPath: homeShortPath(projectPath),
    branch,
  };
}

function projectMatchesChooserFilter(project, info) {
  const filter = projectChooserState.filter || 'all';
  if (filter === 'changed') return Number(project.fileCount || 0) > 0;
  if (filter === 'worktrees') return !!info.isWorktree;
  if (filter === 'main') return !info.isWorktree;
  return true;
}

function projectMatchesChooserQuery(project, info) {
  const query = String(projectChooserState.query || '').trim().toLowerCase();
  if (!query) return true;
  const sessionsText = (project.sessions || []).map(s => s.label || s.id || '').join(' ');
  const haystack = [
    project.name,
    project.path,
    project.branch,
    info.label,
    info.displayName,
    info.worktreeName,
    info.repoName,
    sessionsText,
  ].join(' ').toLowerCase();
  return haystack.includes(query);
}

function filteredReviewProjects() {
  return (projectChooserState.projects || []).filter((project) => {
    const info = reviewTargetInfo(project);
    return projectMatchesChooserFilter(project, info) && projectMatchesChooserQuery(project, info);
  });
}

function reviewProjectChooserCounts(projects) {
  const changed = projects.filter(p => Number(p.fileCount || 0) > 0).length;
  const worktrees = projects.filter(p => reviewTargetInfo(p).isWorktree).length;
  return {
    total: projects.length,
    changed,
    worktrees,
    folders: Math.max(0, projects.length - worktrees),
  };
}

// Registry-backed hub: no timer ever re-fetches tracked-projects. The snapshot paints
// once from the DB; a WS `review-projects-updated` message (or the Refresh button below)
// is the only thing that triggers another fetch.
CR.refreshReviewProjects = function() {
  if (projectChooserState.refreshing) return;
  projectChooserState.refreshing = true;
  updateReviewProjectResults();
  api('/reviews/refresh', 'POST', {}).then(() => {
    // An empty registry has nothing to refresh, so the server's refresh() broadcasts
    // immediately with zero changed paths — handleReviewProjectsUpdated's `changed` check
    // still re-fetches in that case, but with zero projects there is nothing to reorder and
    // the spinner should not wait on that round-trip. Clear it here so it can't stick.
    if ((projectChooserState.projects || []).length === 0) {
      projectChooserState.refreshing = false;
      updateReviewProjectResults();
    }
  }).catch(() => {
    projectChooserState.refreshing = false;
    updateReviewProjectResults();
  });
};

function renderProjectScanStatus() {
  if (projectChooserState.stale) {
    return '<span class="cr-project-scan-status stale">Session titles unavailable</span>';
  }
  if (projectChooserState.refreshing) {
    return '<span class="cr-project-scan-status active"><span class="spinner"></span>Refreshing counts</span>';
  }
  const updated = projectChooserState.generatedAt
    ? `Updated ${escHtml(formatTimeAgo(projectChooserState.generatedAt))}`
    : '';
  return `<span class="cr-project-scan-status">${updated}${updated ? ' &middot; ' : ''}<button type="button" class="cr-project-refresh-btn" onclick="CR.refreshReviewProjects()">Refresh</button></span>`;
}

function renderReviewProjectFilterButton(filter, label, count) {
  const active = projectChooserState.filter === filter ? ' active' : '';
  const suffix = typeof count === 'number' ? ` <span>${count}</span>` : '';
  return `<button class="cr-project-filter${active}" type="button" data-filter="${escAttr(filter)}" onclick="CR.setProjectFilter('${escAttr(filter)}')">${escHtml(label)}${suffix}</button>`;
}

// One compact project/worktree card — a single clickable row (icon · name + branch · path · change stats). The whole card opens the review; pin is a small hover action. Worktrees nest under their repo group header.
function renderReviewProjectCard(p) {
  const info = reviewTargetInfo(p);
  const sessions = p.sessions || [];
  const hasChanges = Number(p.fileCount || 0) > 0;
  const isPinned = pinnedProjects.includes(p.path);
  const targetLabel = info.isWorktree ? `${info.label}: ${info.worktreeName}` : info.label;
  const name = info.isWorktree ? info.worktreeName : info.displayName;
  // ahead/behind only when statusV2 reported an upstream AND both counts are
  // known — an unmeasured side draws no ↑↓ (never a fabricated 0). The title names upstream + repo.
  const aheadBehind = p.upstream && Number.isInteger(p.ahead) && p.ahead >= 0 && Number.isInteger(p.behind) && p.behind >= 0
    ? ` <span class="cr-pc-ab" title="${escAttr(`↑${p.ahead} ↓${p.behind} relative to ${p.upstream} in ${info.repoName}`)}">&#8593;${p.ahead} &#8595;${p.behind}</span>`
    : '';
  const branchChip = info.isWorktree && info.branch
    ? `<span class="cr-pc-branch" title="${escAttr(info.path)}">&#x2387; ${escHtml(info.branch)}${aheadBehind}</span>`
    : (!info.isWorktree && p.branch ? `<span class="cr-pc-branch main" title="${escAttr(p.path)}">${escHtml(p.branch)}${aheadBehind}</span>` : '');
  // N already includes u, so a repo with only 2 new files reads "2 files (2 new)".
  const untracked = Number(p.untracked) || 0;
  const stat = hasChanges
    ? `<span class="cr-pc-files">${p.fileCount} file${p.fileCount !== 1 ? 's' : ''}${untracked > 0 ? ` (${untracked} new)` : ''}</span>`
    : '<span class="cr-pc-clean">Clean</span>';
  const sub = `${escHtml(info.shortPath)}${sessions.length ? ` &middot; ${sessions.length} session${sessions.length !== 1 ? 's' : ''}` : ''}`;

  return `<div class="cr-project-card compact ${hasChanges ? 'has-changes' : ''}${isPinned ? ' pinned' : ''}${info.isWorktree ? ' is-worktree' : ''}"
    data-project-path="${escAttr(p.path)}"
    role="button"
    tabindex="0"
    aria-label="Review ${escAttr(targetLabel)}"
    onclick="CR.openReviewForProject('${escAttr(p.path)}', '')"
    onkeydown="CR.onProjectCardKey(event, '${escAttr(p.path)}', '')"
    ${isPinned ? `draggable="true" ondragstart="CR.onPinnedDragStart(event)" ondragover="CR.onPinnedDragOver(event)" ondragleave="CR.onPinnedDragLeave(event)" ondrop="CR.onPinnedDrop(event)"` : ''}>
    <span class="cr-pc-icon ${info.isWorktree ? 'worktree' : 'folder'}" aria-hidden="true">${info.isWorktree ? '&#x2387;' : '&#x1F4C1;'}</span>
    <div class="cr-pc-body">
      <div class="cr-pc-name">
        ${isPinned ? '<span class="cr-pc-star" title="Pinned">&#9733;</span>' : ''}
        <span class="cr-pc-title">${escHtml(name)}</span>
        ${branchChip}
        <span class="cr-pc-type ${escAttr(info.kind)}">${escHtml(info.label)}</span>
      </div>
      <div class="cr-pc-sub" title="${escAttr(p.path)}">${sub}</div>
    </div>
    <div class="cr-pc-stat">${stat}</div>
    <button class="cr-pc-pin ${isPinned ? 'pinned' : ''}" onclick="event.stopPropagation(); CR.togglePinProject('${escAttr(p.path)}')" title="${isPinned ? 'Unpin' : 'Pin'}" aria-label="${isPinned ? 'Unpin' : 'Pin'}">&#x1F4CC;</button>${window.ReviewSourcesPanel ? window.ReviewSourcesPanel.renderHideButton(p.path) : ''}
  </div>`;
}

// --- Collapsible project groups (default collapsed; persisted) ---
let expandedGroups = null;
function _loadExpandedGroups() {
  if (expandedGroups) return expandedGroups;
  try { expandedGroups = new Set(JSON.parse(localStorage.getItem('ctm.review.expandedGroups') || '[]')); }
  catch { expandedGroups = new Set(); }
  return expandedGroups;
}
function _saveExpandedGroups() {
  try { localStorage.setItem('ctm.review.expandedGroups', JSON.stringify([...(expandedGroups || [])])); } catch {}
}
CR.toggleProjectGroup = function(key) {
  const set = _loadExpandedGroups();
  if (set.has(key)) set.delete(key); else set.add(key);
  _saveExpandedGroups();
  const groupEl = document.querySelector(`.cr-project-group[data-repo-root="${CSS.escape(key)}"]`);
  if (groupEl) {
    const on = set.has(key);
    groupEl.classList.toggle('expanded', on);
    const hdr = groupEl.querySelector('.cr-project-group-header');
    if (hdr) hdr.setAttribute('aria-expanded', on ? 'true' : 'false');
  }
};

// Group key: a project and its worktrees share the same repo root, so grouping
// by repoRoot nests "tools / coding-2 / perf-…" under one "tools" header.
function _projectGroupKey(p) {
  const info = reviewTargetInfo(p);
  return info.repoRoot || info.path || p.path || '';
}

function renderReviewProjectSkeleton() {
  return `<div class="cr-project-skeleton-group">
    <div class="cr-project-skeleton"></div>
    <div class="cr-project-skeleton"></div>
    <div class="cr-project-skeleton"></div>
  </div>`;
}

// One repo group's markup (solo bare card, or full chrome + toggle); the section chrome wraps the concatenation of these.
function _renderProjectGroupHtml(key, members, querying, expandSet) {
  members.sort((a, b) => {
    const pa = pinnedProjects.includes(a.path) ? 0 : 1;
    const pb = pinnedProjects.includes(b.path) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const wa = reviewTargetInfo(a).isWorktree ? 1 : 0;
    const wb = reviewTargetInfo(b).isWorktree ? 1 : 0;
    return wa - wb;
  });
  const wtCount = members.filter(m => reviewTargetInfo(m).isWorktree).length;
  const changedCount = members.filter(m => Number(m.fileCount || 0) > 0).length;
  const repoName = basename(key);
  if (members.length === 1 && wtCount === 0) {
    return `<div class="cr-project-group solo">${renderReviewProjectCard(members[0])}</div>`;
  }
  const expanded = querying || expandSet.has(key);
  return `<div class="cr-project-group${expanded ? ' expanded' : ''}" data-repo-root="${escAttr(key)}">
    <button class="cr-project-group-header" type="button" title="${escAttr(key)}" aria-expanded="${expanded ? 'true' : 'false'}" onclick="CR.toggleProjectGroup('${escAttr(key)}')">
      <span class="cr-group-chevron" aria-hidden="true">&#x25B8;</span>
      <span class="cr-project-group-icon" aria-hidden="true">&#x1F4E6;</span>
      <span class="cr-project-group-name">${escHtml(repoName)}</span>
      <span class="cr-project-group-meta">${members.length} checkout${members.length !== 1 ? 's' : ''}${wtCount ? ` &middot; ${wtCount} worktree${wtCount !== 1 ? 's' : ''}` : ''}</span>
      ${changedCount ? `<span class="cr-project-group-changes">${changedCount} changed</span>` : '<span class="cr-project-group-clean">Clean</span>'}
    </button>
    <div class="cr-project-group-members">
      ${members.map(renderReviewProjectCard).join('')}
    </div>
  </div>`;
}

function renderReviewProjectResults() {
  const projects = filteredReviewProjects();
  if (!projects.length) {
    const query = String(projectChooserState.query || '').trim();
    const totalProjects = (projectChooserState.projects || []).length;
    if (!query && totalProjects === 0) {
      if (projectChooserState.refreshing) return renderReviewProjectSkeleton();
      return `<div class="cr-project-empty-state">
        <div class="cr-project-empty-title">No repos yet</div>
        <div class="cr-project-empty-copy">Start a session in a git repository to see it here.</div>
      </div>`;
    }
    return `<div class="cr-project-empty-state">
      <div class="cr-project-empty-title">No matching review targets</div>
      <div class="cr-project-empty-copy">${query ? 'Try a folder, worktree, branch, or session name.' : 'Change the filter to see more folders and worktrees.'}</div>
    </div>`;
  }

  // Group by repo root, preserving the upstream pinned-first / recency order
  // (Map keeps insertion order, and `projects` is already sorted).
  const groups = new Map();
  for (const p of projects) {
    const key = _projectGroupKey(p);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }

  // A live search query forces every group open so matches are never hidden.
  const querying = !!String(projectChooserState.query || '').trim();
  const expandSet = _loadExpandedGroups();
  const groupList = [...groups].map(([key, members]) => ({ key, members }));
  const sections = window.ReviewHubSections.sectionize(groupList, { now: Date.now() });
  const body = window.ReviewHubSections.renderSectionsHtml(sections, {
    sectionState: window.ReviewHubSections.loadSectionState(),
    renderGroupHtml: (g) => _renderProjectGroupHtml(g.key, g.members, querying, expandSet),
  });
  return `<div class="cr-project-groups">${body}</div>`;
}

function renderReviewProjectChooser(projects) {
  const counts = reviewProjectChooserCounts(projects);
  return `<div class="cr-project-picker">
    <div class="cr-project-chooser-header">
      <div class="cr-project-chooser-copy">
        <div class="cr-picker-eyebrow">Review Hub</div>
        <h2>Choose code or a document to review</h2>
        <p>Changed code is grouped by project — a repo's worktrees nest under it. Open a project, then switch to Docs to review its Markdown/HTML documents.</p>
      </div>
      ${renderProjectScanStatus()}
    </div>${window.ReviewSourcesPanel ? window.ReviewSourcesPanel.renderChrome(projectChooserState.sources) : ''}
    <div class="cr-project-toolbar">
      <label class="cr-project-search">
        <span class="cr-project-search-icon">&#x2315;</span>
        <input type="search" value="${escAttr(projectChooserState.query)}" placeholder="Search projects, worktrees, branches, and documents..." aria-label="Search review targets" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" oninput="CR.setProjectSearch(this.value)">
      </label>
      <div class="cr-project-filters" aria-label="Filter review targets">
        ${renderReviewProjectFilterButton('all', 'All', counts.total)}
        ${renderReviewProjectFilterButton('changed', 'Changed', counts.changed)}
        ${renderReviewProjectFilterButton('worktrees', 'Worktrees', counts.worktrees)}
        ${renderReviewProjectFilterButton('main', 'Folders', counts.folders)}
      </div>
      <span class="cr-project-result-count" id="cr-project-result-count"></span>
    </div>
    <div class="cr-project-results" id="cr-project-results">${renderReviewProjectResults()}</div>
  </div>`;
}

function updateReviewProjectResults() {
  const results = document.getElementById('cr-project-results');
  if (results) results.innerHTML = renderReviewProjectResults();
  const count = document.getElementById('cr-project-result-count');
  if (count) {
    const filtered = filteredReviewProjects().length;
    const total = (projectChooserState.projects || []).length;
    count.textContent = filtered === total ? `${total} targets` : `${filtered} of ${total}`;
  }
  document.querySelectorAll('.cr-project-filter').forEach((button) => {
    button.classList.toggle('active', button.dataset.filter === projectChooserState.filter);
  });
}

CR.setProjectSearch = function(value) {
  projectChooserState.query = String(value || '');
  updateReviewProjectResults();
};

CR.setProjectFilter = function(filter) {
  projectChooserState.filter = ['all', 'changed', 'worktrees', 'main'].includes(filter) ? filter : 'all';
  updateReviewProjectResults();
};

CR.onProjectCardKey = function(event, projectPath, sessionId) {
  if (!event || (event.key !== 'Enter' && event.key !== ' ')) return;
  event.preventDefault();
  CR.openReviewForProject(projectPath, sessionId || '');
};

// --- Show project list (default view when panel opens) ---
CR.showProjectList = async function(options = {}) {
  const seq = ++crState._projectSeq;
  const quiet = !!options.quiet;
  if (!quiet) navRecord({ kind: 'hub', hash: '#review', label: 'Review' });
  crState._view = 'projects'; crState.machine = ReviewTarget.filterMachine(); // follow the global Computers filter ('' = Local/All = this hub's own list)
  crState.reviewType = 'code';
  crState.reviewId = null;
  crState.document = null;
  crState.documentCandidates = null;
  crState.activeBlock = null;
  const header = document.getElementById('cr-header');
  const tree = document.getElementById('cr-file-tree');
  const area = document.getElementById('cr-diff-area');
  if (window.ReviewSourcesPanel) window.ReviewSourcesPanel.mount({ getSources: () => projectChooserState.sources, onChange: (s) => { projectChooserState.sources = s || projectChooserState.sources; CR.showProjectList({ quiet: true }); } });
  const footer = document.getElementById('cr-footer');

  // Chooser view has no file tree — hide the empty left rail (restored on open).
  document.getElementById('codereview-panel')?.classList.add('cr-choosing');
  if (header) header.innerHTML = _navClusterHTML([{ label: 'Review' }]) + '<span class="cr-hub-tagline">Choose code or a document to review</span>' + ReviewTarget.hubComputerHtml(crState.machine); // a box-selected hub NAMES its computer
  if (tree) tree.innerHTML = '';
  if (footer) footer.innerHTML = '';
  if (area && (!quiet || !(projectChooserState.projects || []).length)) {
    area.innerHTML = projectChooserState.projects.length
      ? renderReviewProjectChooser(projectChooserState.projects)
      : '<div class="cr-loading"><span class="spinner"></span> Loading cached review targets...</div>';
  }

  try {
    const data = await api('/reviews/tracked-projects');
    if (seq !== crState._projectSeq || crState._view !== 'projects') return;
    const projects = data.projects || [];
    projectChooserState.generatedAt = data.generatedAt || 0;
    projectChooserState.refreshing = Boolean(data.refreshing);
    projectChooserState.stale = Boolean(data.stale); if (data.sources) projectChooserState.sources = data.sources;

    if (projects.length === 0) {
      projectChooserState.projects = [];
      if (area) area.innerHTML = renderReviewProjectChooser([]);
      updateReviewProjectResults();
      return;
    }

    // Sort: pinned first (in pinned array order), then unpinned by most recent
    projects.sort((a, b) => {
      const aIdx = pinnedProjects.indexOf(a.path);
      const bIdx = pinnedProjects.indexOf(b.path);
      const aPin = aIdx >= 0 ? 1 : 0;
      const bPin = bIdx >= 0 ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      if (aPin && bPin) return aIdx - bIdx; // Preserve pinned order
      return 0; // Keep original (most recent) order for unpinned
    });

    projectChooserState.projects = projects;
    if (area) area.innerHTML = renderReviewProjectChooser(projects);
    updateReviewProjectResults();
  } catch (e) {
    if (seq !== crState._projectSeq || crState._view !== 'projects') return;
    if (area) area.innerHTML = `<div class="cr-diff-empty" style="color:var(--red)">${escHtml(ReviewTarget.projectListErrorText(e, crState.machine, ReviewTarget.filterComputerName()))}</div>`; // a failed box is NAMED, never an empty hub list
  }
};

// --- Open review for a project from the project list ---
CR.openReviewForProject = function(projectPath, sessionId, file, baseRef) {
  CR.openReview(sessionId || null, projectPath, file || '', baseRef || '', sessionId ? undefined : { machine: crState.machine }); // A sessionless hub card keeps the list's machine; a named session still derives its own
};

// --- Open or reuse a Claude session at the project directory ---
CR.openSessionForProject = function() {
  const projectPath = crState.projectPath;
  if (!projectPath) return;

  // Check for existing active session at this project directory
  if (typeof window._ctmState !== 'undefined' && window._ctmState.sessions) {
    for (const [sid, s] of window._ctmState.sessions) {
      if (s.meta && s.meta.cwd === projectPath && s.meta.cmd === 'claude') {
        // Reuse existing session
        if (typeof window.activateTab === 'function') {
          window.activateTab(sid);
        }
        if (typeof window.toast === 'function') {
          window.toast('Switched to existing Claude session', { type: 'info' });
        }
        return;
      }
    }
  }

  // No existing session — create a new Claude session at the project directory
  if (typeof window.send === 'function') {
    window.send({
      type: 'create',
      cmd: 'claude',
      args: [],
      cwd: projectPath,
      label: projectPath.replace(/^.*\//, '') + ' (review)',
      // A review session's name is composed here, so it is a default (tier 3), not a rename.
      titleIntent: 'default',
    });
    if (typeof window.toast === 'function') {
      window.toast('Starting Claude session at ' + projectPath.replace(/^.*\//, ''), { type: 'success' });
    }
  }
};

// --- Initialize review for a session ---
CR.openReview = async function(sessionId, projectPath, focusFile, baseRef, opts) {
  const seq = ++crState._openSeq;
  window.ReviewPane.resetState(crState, 'code', { sessionId, projectPath, machine: opts && opts.machine });
  crState.untrackedInfo = null; // resetState clears files; clear its companion too
  crState.viewedFiles = new Set();
  try { crState.diffMode = localStorage.getItem('ctm.review.diffMode') === 'split' ? 'split' : 'unified'; } catch {}
  document.getElementById('codereview-panel')?.classList.remove('cr-choosing');

  // Show panel
  if (typeof window.activateTab === 'function') {
    if (!window._ctmState.tabOrder.includes('codereview')) {
      window._ctmState.tabOrder.push('codereview');
    }
    window.activateTab('codereview');
    if (typeof window.renderTabs === 'function') window.renderTabs();
  }

  // Update URL hash with folder info
  const hashParts = ['#review'];
  if (projectPath) hashParts.push('project=' + encodeURIComponent(projectPath));
  if (sessionId) hashParts.push('session=' + encodeURIComponent(sessionId));
  if (focusFile) hashParts.push('file=' + encodeURIComponent(focusFile));
  if (baseRef) hashParts.push('base=' + encodeURIComponent(baseRef)); if (crState.machine) hashParts.push('machine=' + encodeURIComponent(crState.machine));
  history.replaceState(null, '', location.pathname + location.search + hashParts.join('&'));
  navRecord({
    kind: 'code', hash: hashParts.join('&'), projectPath, sessionId: sessionId || '',
    label: basename(projectPath) || 'Review',
  });

  renderHeader();
  renderLoading();

  try {
    // Load branch, commits, rich commit log, and the default review base in parallel
    const [branchData, commitsData, logData, baseInfo] = await Promise.all([
      api(`/reviews/branch?project=${encodeURIComponent(projectPath)}`),
      api(`/reviews/commits?project=${encodeURIComponent(projectPath)}`),
      api(`/reviews/commit-log?project=${encodeURIComponent(projectPath)}&count=20`),
      api(`/reviews/base-info?project=${encodeURIComponent(projectPath)}`).catch(() => null),
    ]);
    if (seq !== crState._openSeq || crState._view !== 'review') return;
    crState.branch = branchData.branch || '';
    crState._commitLog = logData.commits || [];
    crState._baseInfo = baseInfo;
    // Default to "all branch work vs main" (PR model); fall back through uncommitted →
    // working tree → staged to the first base that actually has changes, so a freshly
    // opened project never lands on a misleading empty "No changes detected" screen.
    // An explicit baseRef (e.g. a commit SHA from a clicked commit link) wins;
    // otherwise default to "all branch work vs main" via pickInitialBaseRef.
    crState.baseRef = baseRef || pickInitialBaseRef(baseInfo);
    renderHeader(commitsData.commits || []);

    // Create review record in DB
    const { id } = await api('/reviews', 'POST', {
      session_id: sessionId,
      project_path: projectPath,
      base_ref: crState.baseRef,
    });
    if (seq !== crState._openSeq || crState._view !== 'review') return;
    crState.reviewId = id;

    // Load diff
    await loadDiff();
  } catch (e) {
    if (seq !== crState._openSeq || crState._view !== 'review') return;
    const area = document.getElementById('cr-diff-area');
    if (area) area.innerHTML = `<div class="cr-diff-empty" style="color:var(--red)">Failed to open review: ${escHtml(e.message)}</div>`;
    if (typeof window.toast === 'function') window.toast('Failed to open review: ' + e.message, { type: 'error' });
  }
};

CR.openDocumentReview = async function(filePath, line, opts) {
  opts = opts || {};
  const seq = ++crState._openSeq;
  const targetLine = Math.max(1, Number(line) || 1);
  const previousHash = location.hash || '';
  window.ReviewPane.resetState(crState, 'doc', { sessionId: opts.sessionId, filePath, targetLine, machine: opts.machine !== undefined ? opts.machine : (opts.fromHash ? undefined : (crState.machine || undefined)) }); // An in-review doc keeps the review's machine (a deep link derives it from its session; an explicit machine wins)
  document.getElementById('codereview-panel')?.classList.remove('cr-choosing');

  if (typeof window.activateTab === 'function') {
    if (!window._ctmState.tabOrder.includes('codereview')) {
      window._ctmState.tabOrder.push('codereview');
    }
    window.activateTab('codereview');
    if (typeof window.renderTabs === 'function') window.renderTabs();
  }

  const routeParams = new URLSearchParams();
  routeParams.set('type', 'doc');
  routeParams.set('path', filePath || '');
  routeParams.set('line', String(targetLine));
  if (opts.cwd) routeParams.set('cwd', opts.cwd);
  if (crState.sessionId) routeParams.set('session', crState.sessionId); if (crState.machine) routeParams.set('machine', crState.machine);
  history.replaceState(null, '', location.pathname + location.search + '#review&' + routeParams.toString());
  navRecord({
    kind: 'doc', hash: '#review&' + routeParams.toString(),
    path: filePath, line: targetLine, opts: { sessionId: crState.sessionId || '', cwd: opts.cwd || '' },
    label: basename(filePath) || 'Document',
  });

  renderDocHeader();
  renderLoading();

  try {
    const data = await api('/reviews/document-review', 'POST', {
      path: filePath,
      line: targetLine,
      cwd: opts.cwd || undefined,
      session_id: crState.sessionId || undefined,
    });
    if (seq !== crState._openSeq || crState.reviewType !== 'doc') return;
    crState.reviewId = data.id;
    crState.document = data.document || null;
    crState.documentCandidates = null;
    crState.projectPath = crState.document?.projectRoot || data.review?.project_path || null;
    crState.activeFile = crState.document?.path || filePath;
    crState.comments = data.review?.comments || [];
    const targetBlock = findDocBlockForLine(crState.document?.line || targetLine);
    crState.activeBlock = targetBlock?.id || null;
    if (crState.document?.path) {
      const canonicalParams = new URLSearchParams();
      canonicalParams.set('type', 'doc');
      canonicalParams.set('path', crState.document.path);
      canonicalParams.set('line', String(crState.document.line || targetLine));
      if (opts.cwd) canonicalParams.set('cwd', opts.cwd);
      if (crState.sessionId) canonicalParams.set('session', crState.sessionId); if (crState.machine) canonicalParams.set('machine', crState.machine);
      history.replaceState(null, '', location.pathname + location.search + '#review&' + canonicalParams.toString());
    }
    renderDocHeader();
    renderDocTree();
    renderDocReview();
  } catch (e) {
    if (seq !== crState._openSeq || crState.reviewType !== 'doc') return;
    if (e?.data?.code === 'EAMBIGUOUS' && Array.isArray(e.data.candidates) && e.data.candidates.length) {
      renderDocumentCandidateChooser(filePath, targetLine, opts, e.data.candidates);
      if (typeof window.toast === 'function') window.toast('Choose which document to review', { type: 'info' });
      return;
    }
    const area = document.getElementById('cr-diff-area');
    if (area) area.innerHTML = `<div class="cr-diff-empty" style="color:var(--red)">Failed to open document review: ${escHtml(e.message)}</div>`;
    if (typeof window.toast === 'function') window.toast('Failed to open document review: ' + e.message, { type: 'error' });
    recoverFailedDocumentReviewNavigation(e, opts, previousHash);
  }
};

CR.openDocumentReference = async function(rawReference, opts) {
  const parsed = window.CTMDocLinks && typeof window.CTMDocLinks.splitReference === 'function'
    ? window.CTMDocLinks.splitReference(rawReference, opts && opts.line)
    : { path: String(rawReference || ''), line: opts && opts.line || 1 };
  return CR.openDocumentReview(parsed.path, parsed.line, opts || {});
};

// --- Read-only source viewer ------------------------------------------------- Mirrors CR.openDocumentReview/openDocumentReference above, but for `GET /api/reviews/source` instead of the markdown/doc pipeline. Routing is NOT flipped — the only entry point is a direct `#review&type=src&...` hash (wired in index.html) or a manual call; file-context-menu.js / hashForReference are untouched.
CR.openSourceView = async function(filePath, line, opts) {
  opts = opts || {};
  const seq = ++crState._openSeq;
  const targetLine = CTMSourceViewCore.clampLine(line);
  const _keepReview = crState.reviewType === 'src' && crState.activeFile === filePath && crState._sourceCwd === (opts.cwd || crState._sourceCwd)
    ? { id: crState.reviewId, comments: crState.comments } : null;
  window.ReviewPane.resetState(crState, 'src', { sessionId: opts.sessionId, filePath, targetLine, cwd: opts.cwd, keepReview: _keepReview, machine: opts.machine !== undefined ? opts.machine : (opts.fromHash ? undefined : (crState.machine || undefined)) }); // Same rule as openDocumentReview — an in-review source keeps the review's machine
  document.getElementById('codereview-panel')?.classList.remove('cr-choosing');

  if (typeof window.activateTab === 'function') {
    if (!window._ctmState.tabOrder.includes('codereview')) {
      window._ctmState.tabOrder.push('codereview');
    }
    window.activateTab('codereview');
    if (typeof window.renderTabs === 'function') window.renderTabs();
  }

  const hash = CTMSourceViewCore.buildSourceHash({
    path: filePath, line: targetLine, col: opts.col, cwd: opts.cwd, sessionId: crState.sessionId, machine: crState.machine,
  });
  history.replaceState(null, '', location.pathname + location.search + hash);
  navRecord({
    kind: 'src', hash,
    path: filePath, line: targetLine, opts: { sessionId: crState.sessionId || '', cwd: opts.cwd || '', col: opts.col || null },
    label: basename(filePath) || 'Source',
  });

  renderSourceHeader();
  renderLoading();

  try {
    const project = opts.cwd || crState._sourceCwd || '';
    const data = await api(CTMSourceViewCore.buildSourceRequestPath({ cwd: project, path: filePath || '', sessionId: crState.sessionId || '' }));
    if (seq !== crState._openSeq || crState.reviewType !== 'src') return;
    crState.sourceView = CTMSourceViewCore.classifySourceResponse(200, data);
    if (crState.sourceView.kind === 'ok') {
      crState.source = crState.sourceView;
      crState.activeFile = crState.sourceView.path || filePath;
      crState.sourceLine = CTMSourceViewCore.clampLine(targetLine, crState.sourceView.total);
      crState.fileBlob = data.blob || null;
      // Canonicalize the route to the server's resolved path/project (the resolution may have
      // widened the search to a repo root or sibling worktree).
      const canonicalHash = CTMSourceViewCore.buildSourceHash({
        path: crState.sourceView.requestPath || crState.sourceView.path || filePath,
        line: crState.sourceLine, total: crState.sourceView.total,
        cwd: crState.sourceView.requestProject || project, sessionId: crState.sourceView.sessionId || crState.sessionId, col: opts.col, machine: crState.machine,
      });
      history.replaceState(null, '', location.pathname + location.search + canonicalHash);
    }
    renderSourceHeader();
    renderSourceView();
  } catch (e) {
    if (seq !== crState._openSeq || crState.reviewType !== 'src') return;
    // A thrown api() error carries the real HTTP status + parsed body for 403/413
    // responses; anything else (network failure, 500, a body
    // that failed to parse as JSON) has no such shape and is a genuine failure, not one
    // of the designed non-2xx states — surface it rather than mislabeling it exists:false.
    const status = Number(e && e.status) || 0;
    if ((status === 409 || status === 503) && window.FileContextMenu?.Router?.['open-source']) { crState.sourceView = { kind: 'error', message: e.message || 'Choose a source file' }; renderSourceView(); await window.FileContextMenu.Router['open-source'](filePath, { cwd: opts.cwd || '', sessionId: crState.sessionId || '', line: targetLine, col: opts.col || null }); return; }
    crState.sourceView = (status === 403 || status === 413)
      ? CTMSourceViewCore.classifySourceResponse(status, e.data || {})
      : { kind: 'error', message: e && e.message ? e.message : 'Failed to load file' };
    renderSourceHeader();
    renderSourceView();
    if (typeof window.toast === 'function' && crState.sourceView.kind === 'error') {
      window.toast('Failed to open source view: ' + crState.sourceView.message, { type: 'error', key: 'source-view-error' });
    }
  }
};

CR.openSourceReference = async function(rawReference, opts) {
  const parsed = window.CTMDocLinks && typeof window.CTMDocLinks.splitReference === 'function'
    ? window.CTMDocLinks.splitReference(rawReference, opts && opts.line)
    : { path: String(rawReference || ''), line: opts && opts.line || 1 };
  return CR.openSourceView(parsed.path, parsed.line, opts || {});
};

CR.refreshSourceView = async function() {
  if (crState.reviewType !== 'src' || !crState.activeFile) { CR.refreshDiff(); return; }
  await CR.openSourceView(crState.activeFile, crState.sourceLine || 1, {
    sessionId: crState.sessionId, cwd: crState._sourceCwd,
  });
};

CR.openNearMatchSource = function(index) {
  const view = crState.sourceView;
  const match = view && Array.isArray(view.nearMatches) ? view.nearMatches[index] : null;
  if (!match || !match.path) return;
  return CR.openSourceView(match.path, 1, { sessionId: crState.sessionId, cwd: crState._sourceCwd });
};

CR.openDocumentCandidate = function(index) {
  const state = crState.documentCandidates;
  const candidate = state && Array.isArray(state.candidates) ? state.candidates[index] : null;
  if (!candidate || !candidate.path) return;
  const opts = Object.assign({}, state.opts || {});
  delete opts.cwd;
  return CR.openDocumentReview(candidate.path, state.line || 1, opts);
};

function renderDocumentCandidateChooser(rawPath, line, opts, candidates) {
  crState.documentCandidates = {
    rawPath: rawPath || '',
    line: Math.max(1, Number(line) || 1),
    opts: Object.assign({}, opts || {}),
    candidates: candidates.slice(0, 50),
  };
  crState.document = null;
  crState.projectPath = candidates[0]?.projectRoot || null;
  crState.comments = [];
  crState.activeBlock = null;
  renderDocHeader();
  const tree = document.getElementById('cr-file-tree');
  const footer = document.getElementById('cr-footer');
  const area = document.getElementById('cr-diff-area');
  if (tree) {
    tree.innerHTML = candidates.slice(0, 50).map((candidate, index) => `
      <div class="cr-file-item ${index === 0 ? 'active' : ''}" onclick="CR.openDocumentCandidate(${index})">
        <span class="cr-file-icon">MD</span>
        <span class="cr-file-name">${escHtml(candidate.relativePath || candidate.path || '')}</span>
      </div>
    `).join('');
  }
  if (footer) footer.innerHTML = '';
  if (!area) return;
  const title = escHtml(rawPath || 'document');
  const list = candidates.slice(0, 50).map((candidate, index) => `
    <button class="cr-doc-candidate" type="button" onclick="CR.openDocumentCandidate(${index})">
      <span class="cr-doc-candidate-name">${escHtml(candidate.relativePath || basename(candidate.path))}</span>
      <span class="cr-doc-candidate-path">${escHtml(candidate.projectRoot || '')}</span>
    </button>
  `).join('');
  area.innerHTML = `
    <div class="cr-doc-candidate-shell">
      <div class="cr-doc-candidate-panel">
        <div class="cr-doc-candidate-eyebrow">Document Review</div>
        <h2>Choose the document for ${title}</h2>
        <p>The reference matches multiple Markdown/text files in this project. Pick the artifact to review; CTM will then canonicalize the route to the exact file.</p>
        <div class="cr-doc-candidate-list">${list}</div>
      </div>
    </div>
  `;
}

// GET /api/reviews/tree, cached on crState.tree — independent of the diff.
async function _loadTree() { // catch: the rail degrades to empty; diff/source pane still works
  try { crState.tree = await api(`/reviews/tree?project=${encodeURIComponent(crState.projectPath)}`); } catch (e) { crState.tree = null; window.ReviewTree?.reportTreeLoadFailure(e); }
}

async function loadDiff() {
  const seq = ++crState._diffSeq;
  renderLoading();
  try {
    const [data] = await Promise.all([
      api(`/reviews/diff?project=${encodeURIComponent(crState.projectPath)}&base=${encodeURIComponent(crState.baseRef)}`),
      _loadTree(),
    ]);
    if (seq !== crState._diffSeq || crState._view !== 'review') return;
    crState.files = data.files || [];
    crState.untrackedInfo = data.untracked || null; // Untracked summary for the footer note

    // Update file count on review record
    if (crState.reviewId) {
      api(`/reviews/${crState.reviewId}`, 'PUT', { file_count: crState.files.length }).catch(() => {});
    }

    _loadViewedFiles();
    crState.pane = 'diff'; renderTreePane();
    if (window.ReviewCommentsRail) window.ReviewCommentsRail.render(_panelCtx());
    // `&file=` deep-link: in-diff focuses it; not-in-diff (and an all-clean repo) opens the File pane.
    const focus = paramsFromHash(location.hash).get('file');
    if (crState.files.length === 0) {
      if (focus) { CR.openTreeFile(focus); return; }
      renderNoChanges();
    } else {
      const focusMatch = focus && crState.files.find(f => f.path === focus || f.path.endsWith('/' + focus) || f.path.endsWith(focus));
      if (focus && !focusMatch) { CR.openTreeFile(focus); return; }
      crState.activeFile = focusMatch ? focusMatch.path : crState.files[0].path;
      renderHeader(); renderTreePane();
      renderDiff();
      if (focusMatch) setTimeout(() => CR.selectFile(focusMatch.path), 60);
    }
  } catch (e) {
    if (seq !== crState._diffSeq || crState._view !== 'review') return;
    const area = document.getElementById('cr-diff-area');
    if (area) area.innerHTML = `<div class="cr-diff-empty" style="color:var(--red)">Failed to load diff: ${escHtml(e.message)}</div>`;
  }
}

CR.changeBase = async function(value) {
  crState.baseRef = value;
  if (crState.reviewId) {
    api(`/reviews/${crState.reviewId}`, 'PUT', { base_ref: value }).catch(() => {});
  }
  await loadDiff();
};

CR.refreshDiff = function() { loadDiff(); };

// Diff layout: 'unified' (default) or 'split' (side-by-side). Persisted globally.
CR.setDiffMode = function(mode) {
  mode = mode === 'split' ? 'split' : 'unified';
  if (crState.diffMode === mode) return;
  crState.diffMode = mode;
  try { localStorage.setItem('ctm.review.diffMode', mode); } catch {}
  renderHeader();
  if (crState.reviewType === 'code' && crState.pane === 'diff' && crState.files.length) renderDiff();
};

// --- "Viewed" file state + review progress (persisted per review+base in localStorage) ---
function _viewedStorageKey() {
  // Key by project + base (stable across reopens) rather than the ephemeral review row id,
  // which is recreated on each open and would lose viewed-state between sessions.
  return `ctm.review.viewed.${crState.projectPath || 'none'}.${crState.baseRef || 'wt'}`;
}
// Viewed-state key `<path>@<blob>` — blob resolution
// (real working-tree hash over the committed fallback) is review-tree.js's blobForPath().
function _loadViewedFiles() {
  crState.viewedFiles = new Set();
  try {
    const raw = localStorage.getItem(_viewedStorageKey());
    if (!raw) return;
    const present = new Set(crState.files.map(f => f.path));
    for (const entry of JSON.parse(raw)) {
      const at = String(entry).lastIndexOf('@');
      if (at < 1) continue; // legacy bare-path entry (pre-blob-keying) — dropped, never restored
      const p = entry.slice(0, at);
      if (present.has(p) && entry.slice(at + 1) === window.ReviewTree.blobForPath(crState.tree, p)) crState.viewedFiles.add(p);
    }
  } catch {}
}
function _saveViewedFiles() {
  try {
    const entries = [...crState.viewedFiles].map(p => `${p}@${window.ReviewTree.blobForPath(crState.tree, p)}`);
    localStorage.setItem(_viewedStorageKey(), JSON.stringify(entries));
  } catch {}
}
CR.toggleViewed = function(filePath, ev) {
  if (ev) { ev.stopPropagation(); ev.preventDefault(); }
  if (crState.viewedFiles.has(filePath)) crState.viewedFiles.delete(filePath);
  else crState.viewedFiles.add(filePath);
  _saveViewedFiles();
  // Update just the affected DOM: the tree item + the diff section collapse + progress.
  renderTreePane();
  const section = document.querySelector(`.cr-diff-file-section[data-file-path="${CSS.escape(filePath)}"]`);
  if (section) section.classList.toggle('viewed', crState.viewedFiles.has(filePath));
  _renderReviewProgress();
};
CR.markAllViewed = function(viewed) {
  crState.viewedFiles = viewed ? new Set(crState.files.map(f => f.path)) : new Set();
  _saveViewedFiles();
  renderTreePane();
  renderDiff();
};
// Progress indicator ("N / M reviewed" + bar) lives in the footer; updated in place.
function _renderReviewProgress() {
  const el = document.getElementById('cr-progress');
  if (!el) return;
  const total = crState.files.length;
  const done = crState.files.filter(f => crState.viewedFiles.has(f.path)).length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  el.innerHTML = total
    ? `<span class="cr-progress-label">${done} / ${total} reviewed</span>
       <span class="cr-progress-bar"><span class="cr-progress-fill" style="width:${pct}%"></span></span>`
    : '';
}

// Order the "working-set" bases by preference for the initial view, given base-info counts.
// On a feature branch: all-branch-work → all-uncommitted → working tree → staged.
// On main/detached: all-uncommitted → working tree → staged.
// Each tuple is [val, label, trackedCount, untrackedCount] — untracked files are mixed into
// the three working-tree-family scopes, never staged.
function _workingBaseOrder(baseInfo) {
  const c = (baseInfo && baseInfo.counts) || {};
  const u = c['untracked'] || 0;
  const vsMain = ['--vs-main', 'All changes vs ' + ((baseInfo && baseInfo.mainBranch) || 'main'), c['vs-main'] || 0, u];
  const rest = [
    ['--uncommitted', 'All uncommitted', c['uncommitted'] || 0, u],
    ['', 'Working tree (unstaged)', c['working'] || 0, u],
    ['--staged', 'Staged changes', c['staged'] || 0, 0],
  ];
  return (baseInfo && baseInfo.kind === 'vs-main') ? [vsMain, ...rest] : rest;
}

// Choose the initial base ref: the first working-set base with a non-zero count, else the
// server's default sentinel (so a truly-clean repo still shows an honest empty state).
// Untracked files count: a repo with ONLY new files still lands on a working-tree scope,
// not on the misleading staged/commit empty state.
function pickInitialBaseRef(baseInfo) {
  if (!baseInfo) return '';
  const firstNonEmpty = _workingBaseOrder(baseInfo).find(([, , n, u]) => (n + u) > 0);
  return firstNonEmpty ? firstNonEmpty[0] : (baseInfo.defaultBase || '');
}

// Scope label suffix — "(n + u new)" when a scope has both tracked and untracked
// changes, "(u new)" when it has only untracked ones, "(n)" otherwise.
function _scopeCountLabel(n, u) {
  if (typeof n !== 'number') return '';
  if (u > 0) return n > 0 ? ` (${n} + ${u} new)` : ` (${u} new)`;
  return ` (${n})`;
}

// --- Render functions ---

function renderHeader(commits) {
  const h = document.getElementById('cr-header');
  if (!h) return;
  const targetInfo = reviewTargetInfo({
    path: crState.projectPath,
    name: basename(crState.projectPath),
    branch: crState.branch,
  });
  const crumbs = [{ label: 'Review', onclick: 'CR.backToSession()' }];
  if (targetInfo.isWorktree) {
    crumbs.push({ label: targetInfo.repoName || basename(targetInfo.repoRoot), title: targetInfo.repoRoot });
    crumbs.push({ label: targetInfo.worktreeName || targetInfo.displayName, title: crState.projectPath });
  } else {
    crumbs.push({ label: targetInfo.displayName, title: crState.projectPath });
  }
  const navCluster = _navClusterHTML(crumbs);
  const targetMeta = targetInfo.isWorktree
    ? `${targetInfo.label} · ${targetInfo.worktreeName}`
    : targetInfo.label;
  const targetHtml = `<div class="cr-review-target" title="${escAttr(crState.projectPath || '')}">
    <span class="cr-review-target-kicker">Target</span>
    <span class="cr-review-target-name">${escHtml(targetInfo.displayName)}</span>
    <span class="cr-review-target-meta">${escHtml(targetMeta)}${crState.branch ? ` · ${escHtml(crState.branch)}` : ''}</span>
  </div>`;
  const modeTabs = `<div class="cr-review-mode-tabs" aria-label="Review type">
    <button class="cr-review-mode-btn active" type="button">Code</button>
    <button class="cr-review-mode-btn" type="button" onclick="CR.showDocumentOpenState()" title="Open a Markdown document URL to review docs">Docs</button>
  </div>`;

  // Base ref selector — enrich with author + time from rich commit log
  // logMap keyed by both full SHA and short SHA for flexible lookup
  const logMap = {};
  for (const lc of (crState._commitLog || [])) { logMap[lc.sha] = lc; logMap[lc.shortSha] = lc; }
  // Working-set bases first (all branch work / uncommitted / working / staged), each
  // labelled with its file count so the choice is obvious; then a commits group.
  const knownVals = new Set();
  let baseOptions = '';
  for (const [val, label, count, u] of _workingBaseOrder(crState._baseInfo)) {
    knownVals.add(val);
    const sel = crState.baseRef === val ? ' selected' : '';
    baseOptions += `<option value="${escAttr(val)}"${sel}>${escHtml(label)}${_scopeCountLabel(count, u)}</option>`;
  }
  let commitOptions = '';
  const commitList = commits || crState._commits;
  if (commits) crState._commits = commits; // store for later re-render
  if (commitList) {
    for (const c of commitList) {
      knownVals.add(c.sha);
      const sel = crState.baseRef === c.sha ? ' selected' : '';
      const rich = logMap[c.sha];
      const meta = rich ? ` \u00B7 ${rich.author.split(' ')[0]} \u00B7 ${formatCommitDate(rich.authorDate)}` : '';
      commitOptions += `<option value="${escHtml(c.sha)}"${sel}>${escHtml(c.sha.slice(0,7))} ${escHtml(c.message.slice(0,40))}${meta}</option>`;
    }
  }
  // A commit linked from session output may be a short SHA, or sit outside the
  // recent-commit window \u2014 neither matches an option above. Surface it as a
  // transient selected option so the selector reflects the actual diff base.
  let transientOption = '';
  if (crState.baseRef && !knownVals.has(crState.baseRef) && /^[0-9a-f]{7,40}$/i.test(crState.baseRef)) {
    const rich = logMap[crState.baseRef];
    const label = rich ? `${escHtml(crState.baseRef.slice(0,7))} ${escHtml((rich.message || '').slice(0,40))}` : `${escHtml(crState.baseRef.slice(0,8))} (commit)`;
    transientOption = `<option value="${escAttr(crState.baseRef)}" selected>${label}</option>`;
  }
  const commitGroup = (transientOption || commitOptions) ? `<optgroup label="Since a commit">${transientOption}${commitOptions}</optgroup>` : '';
  // Toggle shown only once a file is active and in-diff (nothing to toggle otherwise).
  const canTogglePane = crState.activeFile && crState.files.some(f => f.path === crState.activeFile);
  const paneToggleHtml = canTogglePane && window.ReviewTree ? window.ReviewTree.paneToggleHtml(crState.pane) : '';

  h.innerHTML = `
    ${navCluster}
    ${modeTabs}
    ${targetHtml}
    ${paneToggleHtml}
    <div class="cr-header-actions">
      ${_chatToggleHTML()}
      <div class="cr-diff-mode-toggle" role="group" aria-label="Diff layout">
        <button class="cr-diff-mode-btn ${crState.diffMode !== 'split' ? 'active' : ''}" type="button" onclick="CR.setDiffMode('unified')" title="Unified diff">Unified</button>
        <button class="cr-diff-mode-btn ${crState.diffMode === 'split' ? 'active' : ''}" type="button" onclick="CR.setDiffMode('split')" title="Side-by-side diff">Split</button>
      </div>
      <label class="cr-compare-label">Compare:</label>
      <select class="cr-base-select" onchange="CR.changeBase(this.value)"><optgroup label="Changes">${baseOptions}</optgroup>${commitGroup}</select>
      <button class="cr-btn" onclick="CR.refreshDiff()" title="Refresh diff">&#x21BB; Refresh</button>
      ${crState.pane === 'file' || crState.pane === 'edit' ? (window.ReviewEdit ? window.ReviewEdit.headerButtonHtml(crState) : '') : ''}
      ${window.ReviewCommentsRail?.toggleButtonHtml(_panelCtx()) || ''}
      <div class="send-dropdown-wrap" id="cr-send-dropdown-wrap">
        <button class="cr-btn primary btn-main" onclick="CR.submitReview()" id="cr-submit-btn" disabled>Send</button>
        <button class="cr-btn primary btn-caret" onclick="CR.toggleSendDropdown(event)">&#9660;</button>
        ${_sendDropdownMenuHTML('cr')}
      </div>
    </div>
  `;
}

// The directory part of a relative path ("docs/example/"), '' when there is none.
function _crumbDir(relPath) {
  const i = relPath ? String(relPath).lastIndexOf('/') : -1;
  return i > 0 ? String(relPath).slice(0, i + 1) : '';
}

// The review chat is no longer a sidebar — it is the Memda chat's review
// thread (`review-<ctmSessionId>`). One button opens it on the MEMDA tab; the
// server ensures the thread row on the first message. The label is its own span
// so the one-line doc header can show the icon alone (reviews.css).
function _chatToggleHTML() {
  return `<button class="cr-chat-toggle" onclick="CR.toggleChat()" title="Discuss this review in the Memda chat (${CtmClientPlatform.chordLabel('Mod+Shift+C')})" aria-label="Discuss in Memda chat" id="cr-chat-toggle-btn">&#x1F4AC;<span class="cr-chat-toggle-label"> Discuss in Memda chat</span></button>`;
}

function renderDocHeader() {
  const h = document.getElementById('cr-header');
  if (!h) return;
  const doc = crState.document;
  const title = doc ? basename(doc.path) : 'Document';
  const modeTabs = `<div class="cr-review-mode-tabs" aria-label="Review type">
    <button class="cr-review-mode-btn" type="button" onclick="CR.returnToCode()">Code</button>
    <button class="cr-review-mode-btn active" type="button">Docs</button>
  </div>`;
  const viewTabs = `<div class="cr-doc-view-tabs" aria-label="Document view">
    <button class="cr-doc-view-btn ${crState.docViewMode === 'rendered' ? 'active' : ''}" type="button" onclick="CR.setDocViewMode('rendered')">Rendered</button>
    <button class="cr-doc-view-btn ${crState.docViewMode === 'source' ? 'active' : ''}" type="button" onclick="CR.setDocViewMode('source')">Source</button>
    <button class="cr-doc-view-btn ${crState.docViewMode === 'split' ? 'active' : ''}" type="button" onclick="CR.setDocViewMode('split')">Split</button>
  </div>`;

  const docCrumbs = [
    { label: 'Review', onclick: 'CR.backToSession()' },
    { label: 'Documents', onclick: 'CR.showProjectList()' },
    { label: title, title: doc?.path || title, dir: _crumbDir(doc?.relativePath), className: 'cr-doc-header-name' },
  ];
  const isHtmlDoc = doc && (doc.language === 'html' || doc.language === 'htm');
  const openUrl = doc && window.CTMFileResolutionClient
    ? (isHtmlDoc
      ? window.CTMFileResolutionClient.buildHtmlPreviewUrl(crState.projectPath, doc.path, crState.sessionId || '', crState.machine)
      : window.CTMFileResolutionClient.buildRawTextUrl(crState.projectPath, doc.path, crState.sessionId || '', crState.machine))
    : '';
  const openLink = doc
    ? `<a class="cr-btn cr-doc-open-link" href="${escAttr(openUrl)}" target="_blank" rel="noopener noreferrer" title="Open in a new tab">${isHtmlDoc ? 'Open in new tab' : 'Open raw'} &#x2197;</a>`
    : '';
  h.innerHTML = `
    ${_navClusterHTML(docCrumbs)}
    ${modeTabs}
    <div class="cr-header-actions">
      ${viewTabs}
      ${openLink}
      ${window.ReviewDocBlocks?.outlineButtonHtml() || ''}
      <button class="cr-btn" onclick="CR.refreshDocument()" title="Refresh document" aria-label="Refresh document">&#x21BB;</button>
      ${_chatToggleHTML()}
      ${window.ReviewCommentsRail?.toggleButtonHtml(_panelCtx()) || ''}
      <div class="send-dropdown-wrap" id="cr-send-dropdown-wrap">
        <button class="cr-btn primary btn-main" onclick="CR.submitReview()" id="cr-submit-btn" disabled>Send</button>
        <button class="cr-btn primary btn-caret" onclick="CR.toggleSendDropdown(event)">&#9660;</button>
        ${_sendDropdownMenuHTML('cr')}
      </div>
    </div>
  `;
}

// Mirrors renderDocHeader(). The revision label is always visible — "working tree"
// (plus "(uncommitted)" when dirty) or the ref — the file on disk can move mid-turn.
function renderSourceHeader() {
  const h = document.getElementById('cr-header');
  if (!h) return;
  const src = crState.source;
  const displayPath = src?.path || crState.activeFile || '';
  const title = displayPath ? basename(displayPath) : 'Source';
  let revisionLabel = '';
  if (src?.revision) {
    revisionLabel = src.revision.kind === 'ref'
      ? '@ ' + String(src.revision.ref || '').slice(0, 12)
      : 'working tree' + (src.revision.dirty ? ' (uncommitted)' : '');
  }
  const revisionBadge = revisionLabel
    ? `<span class="cr-src-revision-badge" title="Revision shown">${escHtml(revisionLabel)}</span>`
    : '';
  const modeTabs = `<div class="cr-review-mode-tabs" aria-label="Review type">
    <button class="cr-review-mode-btn" type="button" onclick="CR.returnToCode()">Code</button>
    <button class="cr-review-mode-btn active" type="button">Source</button>
  </div>`;
  const srcCrumbs = [
    { label: 'Review', onclick: 'CR.backToSession()' },
    { label: 'Source', onclick: 'CR.returnToCode()' },
    { label: title, title: displayPath || title, dir: _crumbDir(src?.relPath), className: 'cr-doc-header-name' },
  ];
  h.innerHTML = `
    ${_navClusterHTML(srcCrumbs)}
    ${modeTabs}
    ${revisionBadge}
    <div class="cr-header-actions">
      ${_chatToggleHTML()}
      ${crState.pane === 'edit' ? '' : '<button class="cr-btn" onclick="CR.refreshSourceView()" title="Refresh file">&#x21BB; Refresh</button>'}${window.ReviewEdit ? window.ReviewEdit.headerButtonHtml(crState) : ''}
      ${window.ReviewCommentsRail?.toggleButtonHtml(_panelCtx()) || ''}
    </div>
  `;
}

CR.showDocumentOpenState = function() {
  crState.reviewType = 'doc';
  crState._view = 'review';
  crState.reviewId = null;
  crState.document = null;
  crState.documentCandidates = null;
  crState.comments = [];
  renderDocHeader();
  renderDocTree();
  const area = document.getElementById('cr-diff-area');
  const footer = document.getElementById('cr-footer');
  if (footer) footer.innerHTML = '';
  if (area) area.innerHTML = `<div class="cr-diff-empty">
    <div class="cr-empty-stack">
      <div class="cr-empty-title">No document selected</div>
      <div class="cr-empty-note">Pick a document from the list on the left.</div>
    </div>
  </div>`;
};

CR.setDocViewMode = function(mode) {
  if (!['rendered', 'source', 'split'].includes(mode)) return;
  if (!crState.document) return; // no-op until a document is loaded
  crState.docViewMode = mode;
  renderDocHeader();
  renderDocReview();
};

CR.refreshDocument = async function() {
  await window.ReviewPane.refreshDocumentPane(_panelCtx());
};

// The Docs tab's left rail is the same window.ReviewTree module the Code tab
// uses, mounted with a doc-only path list (filter box → the deleted hub Documents column's
// search), grouped docs/README-first, badged with each doc's open
// comment count. `docsListState` is per-project — repoRoot is `crState.projectPath`, the
// currently open project's root — and self-heals: a repoRoot change (new project, or a
// forced reload from CR.refreshDocument/ReviewPane.refreshDocumentPane invalidating it)
// re-fetches automatically the next time renderDocTree() runs.
let docsListState = { repoRoot: '', documents: [], loading: false, error: '' };

function _loadDocsListIfNeeded(repoRoot) {
  if (!repoRoot || docsListState.loading || docsListState.repoRoot === repoRoot) return;
  docsListState = { repoRoot, documents: [], loading: true, error: '' };
  api('/reviews/documents?project=' + encodeURIComponent(repoRoot)).then((data) => {
    if (docsListState.repoRoot !== repoRoot) return;
    docsListState.documents = data.documents || [];
    docsListState.loading = false;
    if (crState.reviewType === 'doc') renderDocTree();
  }).catch((e) => {
    if (docsListState.repoRoot !== repoRoot) return;
    docsListState.loading = false;
    docsListState.error = e.message || 'error';
    if (crState.reviewType === 'doc') renderDocTree();
  });
}

CR.reloadDocumentList = function() {
  docsListState = { repoRoot: '', documents: [], loading: false, error: '' };
  renderDocTree();
};

function renderDocTree() {
  const tree = document.getElementById('cr-file-tree');
  if (!tree) return;
  const repoRoot = crState.projectPath || '';
  _loadDocsListIfNeeded(repoRoot);
  if (docsListState.loading && !docsListState.documents.length) {
    tree.innerHTML = '<div class="cr-tree-empty"><span class="spinner"></span> Finding documents…</div>';
    return;
  }
  if (docsListState.error) {
    tree.innerHTML = `<div class="cr-tree-empty">Could not list documents: ${escHtml(docsListState.error)}</div>`;
    return;
  }
  const badges = {};
  for (const d of docsListState.documents) if (d.openComments) badges[d.path] = d.openComments;
  window.ReviewTree.mount(tree, {
    project: 'docs:' + repoRoot,
    treeData: { entries: docsListState.documents.map((d) => ({ path: d.path })), untracked: [] },
    diffFilePaths: [],
    badges,
    docOrder: true,
    activeFile: crState.document?.relativePath || '',
    onSelect: (path) => CR.openDocumentReview(path, 1, { cwd: repoRoot, sessionId: crState.sessionId }),
  });
}

CR.selectDocBlock = function(blockId) {
  crState.activeBlock = blockId || null;
  renderDocTree();
  const area = document.getElementById('cr-diff-area');
  if (!area) return;
  const target = blockId
    ? area.querySelector(`.cr-doc-block[data-block-id="${CSS.escape(blockId)}"]`)
    : area.querySelector('.cr-doc-canvas');
  if (target) area.scrollTo({ top: Math.max(0, target.offsetTop - 12), behavior: 'smooth' });
};

function renderDocReview() {
  const area = document.getElementById('cr-diff-area');
  const doc = crState.document;
  if (!area) return;
  if (!doc) {
    area.innerHTML = '<div class="cr-diff-empty">No document loaded</div>';
    renderFooter();
    return;
  }

  const isHtmlDoc = doc.language === 'html' || doc.language === 'htm';
  const rendered = crState.docViewMode === 'rendered' || crState.docViewMode === 'split';
  const source = crState.docViewMode === 'source' || crState.docViewMode === 'split';
  let html = `<div class="cr-doc-workspace cr-doc-mode-${escAttr(crState.docViewMode)}">`;
  html += `<div class="cr-doc-canvas ${source && rendered ? 'split' : ''}">`;
  if (rendered) {
    html += isHtmlDoc && window.ReviewDocBlocks
      ? window.ReviewDocBlocks.renderPane(_docBlocksCtx(), doc, crState.activeBlock)
      : `<div class="cr-doc-pane cr-doc-rendered-pane">${renderDocRenderedPane(doc)}</div>`;
  }
  if (source) html += `<div class="cr-doc-pane cr-doc-source-pane">${renderDocSourcePane(doc)}</div>`;
  html += '</div></div>';
  area.innerHTML = html;
  if (isHtmlDoc && rendered && window.ReviewDocBlocks) window.ReviewDocBlocks.mount(_docBlocksCtx(), area.querySelector('.cr-doc-html-frame'));
  else if (window.ReviewDocBlocks) window.ReviewDocBlocks.dispose();

  if (crState.activeBlock) {
    const target = area.querySelector(`.cr-doc-block[data-block-id="${CSS.escape(crState.activeBlock)}"]`);
    if (target) area.scrollTop = Math.max(0, target.offsetTop - 12);
  } else {
    area.scrollTop = 0;
  }
  renderFooter();
}

// Mirrors renderDocReview(). Renders a 10,000-line file with exactly ONE
// hljs.highlightElement() call for the whole document — never per-line — plus a plain
// (unhighlighted) line-number gutter built from a single string join. Line targeting
// is done with an absolutely-positioned overlay computed from the pane's real
// line-height/padding rather than one DOM node per line, so the render stays O(1) DOM
// nodes regardless of file size.
function renderSourceView() {
  // Never clears #cr-file-tree — also reused as the tree's File pane.
  const area = document.getElementById('cr-diff-area');
  if (!area) return;
  const view = crState.sourceView;

  if (!view || view.kind === 'loading') { renderLoading(); return; }

  if (view.kind === 'not-found' || view.kind === 'incomplete-search') {
    area.innerHTML = renderSourceNotFoundHtml(view);
    renderFooter();
    return;
  }
  if (view.kind === 'binary') {
    area.innerHTML = `<div class="cr-diff-empty"><div class="cr-empty-stack">
      <div class="cr-empty-title">Binary file</div>
      <div class="cr-empty-note">${escHtml(basename(crState.activeFile || ''))} is a binary file (${escHtml(CTMSourceViewCore.formatBytes(view.total))}) and can't be shown as text. This is not a "too large" error — the file simply isn't text.</div>
    </div></div>`;
    renderFooter();
    return;
  }
  if (view.kind === 'too-large') {
    area.innerHTML = `<div class="cr-diff-empty"><div class="cr-empty-stack">
      <div class="cr-empty-title">File too large</div>
      <div class="cr-empty-note">${escHtml(basename(crState.activeFile || ''))} is ${escHtml(CTMSourceViewCore.formatBytes(view.total))}, over the ${escHtml(CTMSourceViewCore.formatBytes(view.limit))} viewer limit.</div>
    </div></div>`;
    renderFooter();
    return;
  }
  if (view.kind === 'invalid') {
    area.innerHTML = `<div class="cr-diff-empty" style="color:var(--red)">${escHtml(view.message || 'Invalid path')}</div>`;
    renderFooter();
    return;
  }
  if (view.kind !== 'ok') {
    area.innerHTML = `<div class="cr-diff-empty" style="color:var(--red)">${escHtml(view.message || 'Failed to load file')}</div>`;
    renderFooter();
    return;
  }

  area.innerHTML = renderSourceOkHtml(view, crState.sourceLine);
  const codeEl = area.querySelector('.cr-src-code');
  const hl = CTMSourceViewCore.highlightDecision(view);
  if (codeEl && !hl.highlight) {
    // Say it out loud. Silently serving unhighlighted text would look like a bug in the
    // language detection rather than a deliberate cap.
    const note = document.createElement('div');
    note.className = 'cr-src-detail';
    note.textContent = hl.reason === 'lines'
      ? `Syntax highlighting is off for this file (${hl.lineCount.toLocaleString()} lines, over the ${hl.limitLines.toLocaleString()}-line limit) so the viewer stays responsive.`
      : `Syntax highlighting is off for this file (${CTMSourceViewCore.formatBytes(hl.bytes)}, over the ${CTMSourceViewCore.formatBytes(hl.limitBytes)} limit) so the viewer stays responsive.`;
    const wrap = area.querySelector('.cr-src-view');
    if (wrap && wrap.parentNode) wrap.parentNode.insertBefore(note, wrap);
  }
  if (codeEl && hl.highlight && typeof hljs !== 'undefined') {
    try {
      hljs.highlightElement(codeEl);
    } catch (e) {
      // hljs failed on this content (e.g. an unregistered/mis-detected language) — the
      // plain escaped text set above is still correct and readable, just unhighlighted.
      // Not a rendering failure: log it so a bad language mapping is discoverable.
      console.warn('[source-view] hljs.highlightElement failed', view.language, e);
    }
  }
  positionSourceHighlight(area, crState.sourceLine);
  scrollToSourceLine(area, crState.sourceLine);
  if (window.ReviewFileComments) window.ReviewFileComments.render(_panelCtx(), area);
  if (window.ReviewCommentsRail) window.ReviewCommentsRail.render(_panelCtx());
  renderFooter();
}

function renderSourceOkHtml(view, targetLine) {
  const lines = view.lines || [];
  const numbers = lines.map(l => String(l.num)).join('\n');
  const rawText = lines.map(l => l.text).join('\n');
  const lang = view.language || '';
  const langClass = lang ? ` language-${escAttr(lang)}` : '';
  return `<div class="cr-src-view">
    <div class="cr-src-gutter" aria-hidden="true">${escHtml(numbers)}</div>
    <div class="cr-src-code-wrap">
      <pre class="cr-src-pre"><code class="cr-src-code${langClass}">${escHtml(rawText)}</code></pre>
      <div class="cr-src-highlight" data-target-line="${targetLine}"></div>
    </div>
  </div>`;
}

function renderSourceNotFoundHtml(view) {
  const incomplete = view.kind === 'incomplete-search';
  const title = incomplete ? 'Search was incomplete' : 'File not found';
  const note = incomplete
    ? `CTM could not fully search for <code>${escHtml(view.path || '')}</code> — some locations below could not be checked. This does NOT mean the file doesn't exist.`
    : `<code>${escHtml(view.path || '')}</code> was not found in any of the locations searched.`;
  // The server truncates searchedRoots (a repo can resolve against many worktrees) but
  // reports the true count, so the label stays honest about how wide the search was.
  const shownRoots = view.searchedRoots || [];
  const totalRoots = Number(view.searchedRootCount) || shownRoots.length;
  const moreRoots = Math.max(0, totalRoots - shownRoots.length);
  const rootsHtml = shownRoots.length
    ? `<div class="cr-src-detail"><div class="cr-src-detail-label">Searched ${escHtml(String(totalRoots))} location${totalRoots === 1 ? '' : 's'}</div><ul>${
        shownRoots.map(r => `<li>${escHtml(r)}</li>`).join('')
      }</ul>${moreRoots ? `<div class="cr-src-detail-more">…and ${escHtml(String(moreRoots))} more</div>` : ''}</div>`
    : '';
  const degradedHtml = incomplete && (view.degraded || []).length
    ? `<div class="cr-src-detail cr-src-detail-degraded"><div class="cr-src-detail-label">Could not check</div><ul>${
        view.degraded.map(d => `<li>${escHtml(d.step || 'lookup')} on ${escHtml(d.target || '?')} (${escHtml(d.code || 'error')})</li>`).join('')
      }</ul></div>`
    : '';
  const nearHtml = (view.nearMatches || []).length
    ? `<div class="cr-src-detail"><div class="cr-src-detail-label">Did you mean</div><div class="cr-src-near-matches">${
        view.nearMatches.map((m, i) => `<button class="cr-btn cr-src-near-match" type="button" onclick="CR.openNearMatchSource(${i})">${escHtml(m.relPath || m.path || '')}</button>`).join('')
      }</div></div>`
    : '';
  return `<div class="cr-diff-empty"><div class="cr-empty-stack">
    <div class="cr-empty-title">${escHtml(title)}</div>
    <div class="cr-empty-note">${note}</div>
    ${rootsHtml}
    ${degradedHtml}
    ${nearHtml}
  </div></div>`;
}

// Reads the pane's real (CSS-driven) line-height and top padding rather than hardcoding
// them in JS, so the highlight/scroll math tracks reviews.css instead of silently
// drifting from it.
function _sourceGeometry(area) {
  const view = area.querySelector('.cr-src-view');
  const pre = area.querySelector('.cr-src-pre');
  if (!view || !pre) return null;
  const viewCs = window.getComputedStyle(view);
  const preCs = window.getComputedStyle(pre);
  const lineHeight = parseFloat(preCs.lineHeight);
  const topPad = parseFloat(viewCs.paddingTop);
  return {
    view,
    lineHeight: Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 18,
    topPad: Number.isFinite(topPad) ? topPad : 0,
  };
}

function positionSourceHighlight(area, targetLine) {
  const geo = _sourceGeometry(area);
  const overlay = area.querySelector('.cr-src-highlight');
  if (!geo || !overlay) return;
  const offset = geo.topPad + Math.max(0, (targetLine - 1)) * geo.lineHeight;
  overlay.style.top = offset + 'px';
  overlay.style.height = geo.lineHeight + 'px';
}

function scrollToSourceLine(area, targetLine) {
  const geo = _sourceGeometry(area);
  if (!geo) return;
  const offset = geo.topPad + Math.max(0, (targetLine - 1)) * geo.lineHeight;
  area.scrollTop = Math.max(0, offset - area.clientHeight / 2);
}

function renderDocRenderedPane(doc) {
  let html = `<article class="cr-doc-article" data-doc-path="${escAttr(doc.path)}">`;
  for (const block of doc.blocks) {
    const raw = docRawForBlock(block);
    const comments = window.ReviewDocBlocks ? window.ReviewDocBlocks.commentsForBlock(crState.comments, doc.path, block, doc.blocks) : [];
    const active = crState.activeBlock === block.id;
    html += `<section class="cr-doc-block ${active ? 'active' : ''}" data-block-id="${escAttr(block.id)}" data-line-start="${block.lineStart}" data-line-end="${block.lineEnd}">
      <button class="cr-doc-comment-btn" type="button" onclick="CR.onDocBlockComment('${escAttr(block.id)}')" title="Add comment">+</button>
      <div class="cr-doc-block-lines">${block.lineStart}${block.lineEnd !== block.lineStart ? '-' + block.lineEnd : ''}</div>
      <div class="cr-doc-markdown">${markdownToSafeHtml(raw)}</div>
      ${comments.length ? renderCommentCards(comments) : ''}
    </section>`;
  }
  html += '</article>';
  return html;
}

function renderDocSourcePane(doc) {
  let html = '<table class="cr-doc-source-table"><tbody>';
  for (const line of doc.lines) {
    const comments = docCommentsEndingAtLine(line.number);
    html += `<tr class="cr-doc-source-line" data-line="${line.number}">
      <td class="cr-doc-line-num" onmousedown="CR.onDocLineClick(event, ${line.number})">${line.number}</td>
      <td class="cr-doc-line-text">${escHtml(line.text || ' ')}</td>
    </tr>`;
    if (comments.length) {
      html += `<tr class="cr-doc-comment-row"><td colspan="2">${renderCommentCards(comments)}</td></tr>`;
    }
  }
  html += '</tbody></table>';
  return html;
}

CR.onDocBlockComment = function(blockId) {
  const block = findDocBlock(blockId);
  if (!block) {
    // Was a silent `if (!block) return;` — blockId not in the
    // current extraction (stale onclick vs. a re-extracted doc) must say so, not no-op.
    console.warn('[review] block comment: unknown block id', blockId);
    if (typeof window.toast === 'function') window.toast('Could not open comment form — reload the document', { type: 'error', key: 'doc-comment-anchor-error' });
    return;
  }
  crState.activeBlock = block.id;
  renderDocTree();
  const target = document.querySelector(`.cr-doc-block[data-block-id="${CSS.escape(block.id)}"]`);
  showDocCommentForm({
    lineStart: block.lineStart,
    lineEnd: block.lineEnd,
    anchorKind: 'block',
    blockId: block.id,
  }, target);
};

CR.onDocLineClick = function(event, lineNum) {
  event.stopPropagation();
  event.preventDefault();
  const target = event.target.closest('tr.cr-doc-source-line');
  const block = findDocBlockForLine(lineNum);
  crState.activeBlock = block?.id || null;
  renderDocTree();
  showDocCommentForm({
    lineStart: lineNum,
    lineEnd: lineNum,
    anchorKind: 'line',
    blockId: '',
  }, target);
};

function showDocCommentForm(anchor, target) {
  const existing = document.querySelector('.cr-new-comment');
  if (existing) {
    const row = existing.closest('.cr-doc-comment-form-row');
    if (row) row.remove();
    else existing.remove();
  }
  const inPage = anchor.anchorKind === 'element' || anchor.anchorKind === 'text';
  if (!target && !inPage) {
    // Was a silent `if (!target) return;` — no anchor element
    // in the DOM for this mode (e.g. the strip isn't mounted) must say so, not no-op.
    console.warn('[review] block comment: no anchor element for', anchor && anchor.blockId, crState.docViewMode);
    if (typeof window.toast === 'function') window.toast('Could not open comment form — reload the document', { type: 'error', key: 'doc-comment-anchor-error' });
    return;
  }
  crState._pendingDocAnchor = anchor;
  const range = anchor.lineEnd && anchor.lineEnd !== anchor.lineStart ? `${anchor.lineStart}-${anchor.lineEnd}` : `${anchor.lineStart}`;
  const label = inPage ? `Line ${range} · ${anchor.tag.toUpperCase()} · "${anchor.quote.slice(0, 60)}"` : `Line${range.includes('-') ? 's' : ''} ${range}`;
  const formHtml = `<div class="cr-new-comment">
    <div style="font-size:10px;color:var(--fg-dim);margin-bottom:4px">
      ${escHtml(label)} &middot; ${escHtml(crState.document?.relativePath || basename(crState.document?.path))}
    </div>
    <textarea id="cr-doc-comment-input" placeholder="Write a review comment... (Markdown supported)" autocomplete="off" spellcheck="true" autofocus></textarea>
    <div class="cr-new-comment-bar">
      <select class="cr-severity-select" id="cr-doc-severity-select">
        <option value="comment">Comment</option>
        <option value="suggestion">Suggestion</option>
        <option value="issue">Issue</option>
        <option value="nit">Nit</option>
        <option value="question">Question</option>
      </select>
      <button class="cr-btn primary" onclick="CR.savePendingDocComment()">Add Comment</button>
      <button class="cr-btn" onclick="CR.cancelDocCommentForm(this)">Cancel</button>
    </div>
  </div>`;

  let textarea;
  if (inPage) {
    let wrap = document.querySelector('.cr-doc-compose');
    if (!wrap) { wrap = document.createElement('div'); wrap.className = 'cr-doc-compose'; document.querySelector('.cr-doc-html-pane')?.appendChild(wrap); }
    wrap.innerHTML = formHtml;
    window.ReviewDocBlocks?.toggleOutline(false);
    textarea = wrap.querySelector('textarea');
  } else if (target.matches && target.matches('tr.cr-doc-source-line')) {
    const row = document.createElement('tr');
    row.className = 'cr-doc-comment-form-row';
    row.innerHTML = `<td colspan="2">${formHtml}</td>`;
    target.insertAdjacentElement('afterend', row);
    textarea = row.querySelector('textarea');
  } else {
    const wrap = document.createElement('div');
    wrap.className = 'cr-doc-comment-form-row';
    wrap.innerHTML = formHtml;
    // `.cr-doc-block-row` (review-doc-blocks.js) has its OWN
    // onclick="CR.selectDocBlock(...)" — any click inside an appended form bubbles up to
    // it, and selectDocBlock() calls renderDocReview() for HTML docs, wiping the form with
    // no error (pendingDocAnchor stays orphaned). Markdown's `.cr-doc-block` has no such
    // row onclick, so it never hit this.
    wrap.addEventListener('click', (e) => e.stopPropagation());
    target.appendChild(wrap);
    textarea = wrap.querySelector('textarea');
  }
  if (textarea) {
    textarea.focus();
    textarea.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') CR.savePendingDocComment();
      if (e.key === 'Escape') CR.cancelDocCommentForm(textarea);
    });
  }
}

CR.cancelDocCommentForm = function(btn) {
  const row = btn?.closest?.('.cr-doc-comment-form-row');
  if (row) row.remove();
  else btn?.closest?.('.cr-new-comment')?.remove();
  document.querySelector('.cr-doc-compose')?.remove();
  if (window.ReviewDocBlocks) window.ReviewDocBlocks.clearHover();
  crState._pendingDocAnchor = null;
};

CR.savePendingDocComment = async function() {
  const input = document.getElementById('cr-doc-comment-input');
  const severitySelect = document.getElementById('cr-doc-severity-select');
  const anchor = crState._pendingDocAnchor;
  if (!input || !input.value.trim() || !anchor || !crState.reviewId || !crState.document) return;
  const body = input.value.trim();
  const severity = normalizeReviewSeverity(severitySelect?.value);
  try {
    const { id } = await api(`/reviews/${crState.reviewId}/comments`, 'POST', {
      file_path: crState.document.path,
      line_start: anchor.lineStart,
      line_end: anchor.lineEnd,
      side: 'new',
      anchor_kind: anchor.anchorKind,
      block_id: anchor.blockId,
      body,
      severity,
    });
    crState.comments.push({
      id,
      review_id: crState.reviewId,
      file_path: crState.document.path,
      line_start: anchor.lineStart,
      line_end: anchor.lineEnd,
      side: 'new',
      anchor_kind: anchor.anchorKind,
      block_id: anchor.blockId,
      body,
      severity,
      status: 'open',
      ai_generated: 0,
    });
    crState._pendingDocAnchor = null;
    document.querySelector('.cr-doc-compose')?.remove();
    refreshDocSurface();
  } catch (e) {
    if (typeof window.toast === 'function') window.toast('Failed to save comment: ' + e.message, { type: 'error' });
  }
};

// Doc comment changes on an HTML rendered view repaint pins in place; the iframe is never re-created.
function refreshDocSurface() {
  const d = crState.document;
  if (crState.reviewType !== 'doc' || !d || !/^html?$/.test(d.language) || crState.docViewMode === 'source' || !window.ReviewDocBlocks) return renderCurrentReviewSurface();
  renderDocTree();
  window.ReviewDocBlocks.paint(_docBlocksCtx());
  const sp = crState.docViewMode === 'split' && document.querySelector('.cr-doc-source-pane');
  if (sp) sp.innerHTML = renderDocSourcePane(d);
  if (window.ReviewCommentsRail) window.ReviewCommentsRail.render(_panelCtx());
  renderFooter();
}

function formatCommitDate(dateStr) {
  if (!dateStr) return '';
  try {
    const d = new Date(dateStr);
    const now = new Date();
    const diffMs = now - d;
    const diffH = diffMs / 3600000;
    if (diffH < 1) return Math.floor(diffMs / 60000) + 'm ago';
    if (diffH < 24) return Math.floor(diffH) + 'h ago';
    if (diffH < 168) return Math.floor(diffH / 24) + 'd ago';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch { return dateStr.slice(0, 10); }
}

function renderLoading() {
  // Never clears #cr-file-tree.
  const area = document.getElementById('cr-diff-area');
  const label = crState.reviewType === 'doc' ? 'Loading document...'
    : (crState.reviewType === 'src' || crState.pane === 'file') ? 'Loading file...'
    : 'Loading diff...';
  if (area) area.innerHTML = `<div class="cr-loading"><span class="spinner"></span> ${escHtml(label)}</div>`;
  renderFooter();
}

function renderNoChanges() {
  // Never touches #cr-file-tree.
  const area = document.getElementById('cr-diff-area');
  const mainBranch = (crState._baseInfo && crState._baseInfo.mainBranch) || 'main';
  let message;
  if (crState.baseRef === '--vs-main') message = `This branch has no changes vs ${mainBranch}`;
  else if (crState.baseRef === '--uncommitted') message = 'Nothing uncommitted — working tree and index are clean';
  else if (crState.baseRef === '--staged') message = 'No staged changes';
  else if (crState.baseRef) message = `Commit ${crState.baseRef.slice(0,7)} has no file changes`;
  else message = 'Working tree is clean against HEAD';

  // Offer one-click switches to any OTHER comparison that actually has changes,
  // so a clean checkout doesn't dead-end on an empty page. Untracked files count
  // toward the three working-tree-family scopes, never staged.
  const counts = (crState._baseInfo && crState._baseInfo.counts) || {};
  const untrackedCount = counts['untracked'] || 0;
  const baseLabel = { '--vs-main': `vs ${mainBranch}`, '--uncommitted': 'All uncommitted', '': 'Working tree', '--staged': 'Staged' };
  const scopeCount = { '--vs-main': (counts['vs-main'] || 0) + untrackedCount, '--uncommitted': (counts['uncommitted'] || 0) + untrackedCount, '': (counts['working'] || 0) + untrackedCount, '--staged': counts['staged'] || 0 };
  const candidates = [['--vs-main'], ['--uncommitted'], [''], ['--staged']]
    .filter(([val]) => val !== crState.baseRef && Number(scopeCount[val]) > 0);
  const suggestions = candidates.length
    ? `<div class="cr-no-changes-suggest">
        <div class="cr-no-changes-suggest-label">Other comparisons with changes</div>
        <div class="cr-no-changes-suggest-row">
          ${candidates.map(([val]) => `<button class="cr-btn cr-no-changes-base" type="button" onclick="CR.changeBase('${escAttr(val)}')">${escHtml(baseLabel[val] || val)} <span class="cr-suggest-count">${scopeCount[val]}</span></button>`).join('')}
        </div>
      </div>`
    : '';

  if (area) area.innerHTML = `<div class="cr-no-changes">
    <div class="cr-no-changes-icon">&#x2714;</div>
    <div class="cr-no-changes-text">No changes detected</div>
    <div class="cr-no-changes-sub">${escHtml(message)}</div>
    ${suggestions}
    <button class="cr-no-changes-back" type="button" onclick="CR.backToSession()">&#x2190; Back to Review Hub</button>
  </div>`;
  renderFooter();
}

// The left rail is the whole repo tree; review-tree.js owns build/sort/filter/expand.
function renderTreePane() {
  if (window.ReviewCommentsRail) window.ReviewCommentsRail.mount(document.getElementById('cr-comments-rail'));
  const tree = document.getElementById('cr-file-tree');
  if (!tree || !window.ReviewTree) return;
  const commitInfo = _getSelectedCommitInfo();
  const prefixHtml = commitInfo ? `<div class="cr-file-item summary ${crState.activeFile === '__summary__' ? 'active' : ''}" onclick="CR.selectFile('__summary__')">
      <span class="cr-file-icon">&#x1F4CB;</span><span class="cr-file-name">Summary</span></div>` : '';
  const diffFilePaths = crState.files.map(f => f.path);
  window.ReviewTree.mount(tree, {
    project: crState.projectPath || crState._sourceCwd || '', treeData: crState.tree, prefixHtml,
    diffFilePaths, expandHintPaths: diffFilePaths.length ? diffFilePaths : Object.keys((crState.tree && crState.tree.changed) || {}),
    activeFile: crState.activeFile, comments: crState.comments, viewedFiles: crState.viewedFiles,
    onSelect: CR.openTreeFile, onToggleViewed: CR.toggleViewed,
  });
  if (crState.reviewType === 'code') _renderReviewProgress();
}

// public/js/review-pane.js owns the routing (diff vs. file pane); reviews.js's own
// render fns/api/crState are private closures, so they're threaded through as `ctx`.
function _docBlocksCtx() {
  return {
    projectPath: crState.projectPath, sessionId: crState.sessionId, comments: crState.comments, machine: crState.machine,
    buildHtmlPreviewUrl: window.CTMFileResolutionClient && window.CTMFileResolutionClient.buildHtmlPreviewUrl,
    docPath: crState.document && crState.document.path, targetLine: crState.docLine || 1, api, refreshDocSurface, selectDocBlock: CR.selectDocBlock, isHtml: !!crState.document && /^html?$/.test(crState.document.language), blocks: (crState.document && crState.document.blocks) || [], rerenderRail: () => window.ReviewCommentsRail && window.ReviewCommentsRail.render(_panelCtx()),
    onCreateAnchor: (a) => showDocCommentForm({ lineStart: a.line[0] || 1, lineEnd: a.line[1] || a.line[0] || 1, anchorKind: a.kind, blockId: window.ReviewDocBlocks.encodeAnchor(a), quote: a.quote.exact, tag: a.tag }, null),
    onCancel: () => CR.cancelDocCommentForm(),
    onPinClick: (id) => { crState.activeCommentId = id; if (window.ReviewCommentsRail) { window.ReviewCommentsRail.setCollapsed(false); window.ReviewCommentsRail.render(_panelCtx()); } },
    onHover: (id) => { document.querySelectorAll('.cr-rail-comment.hover').forEach((r) => r.classList.remove('hover')); if (id) document.querySelector('.cr-rail-comment[data-comment-id="' + id + '"]')?.classList.add('hover'); },
  };
}

function _panelCtx() {
  return { crState, api, renderHeader, renderSourceHeader, renderTreePane, renderDiff, renderSourceView, selectFile: CR.selectFile, CTMSourceViewCore, paramsFromHash, replaceHash, openTreeFile: (p, f) => CR.openTreeFile(p, f), escHtml, basename, normalizeReviewSeverity, renderCommentCards, loadDiff, openDocumentReview: CR.openDocumentReview, reloadDocumentList: CR.reloadDocumentList, ...(crState.reviewType === 'doc' && window.ReviewDocBlocks ? window.ReviewDocBlocks.railHooks(_docBlocksCtx()) : {}) };
}
CR.openTreeFile = (path, forcePane) => window.ReviewPane.openTreeFile(_panelCtx(), path, forcePane);
CR.setPane = (pane) => window.ReviewPane.setPane(_panelCtx(), pane);
CR.editAction = (action) => window.ReviewEdit && window.ReviewEdit.perform(_panelCtx(), action);
CR.guardedNav = (proceed) => (window.ReviewEdit ? window.ReviewEdit.guardNavigation(_panelCtx(), proceed) : proceed());

CR.selectFile = function(filePath) {
  crState.pane = 'diff';
  crState.activeFile = filePath;
  renderHeader();
  renderTreePane();
  if (filePath === '__summary__') {
    // Scroll to the summary section at top
    const area = document.getElementById('cr-diff-area');
    if (area) area.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  // Smooth-scroll to the file section in the continuous diff
  const area = document.getElementById('cr-diff-area');
  const target = document.querySelector(`.cr-diff-file-section[data-file-path="${CSS.escape(filePath)}"]`);
  if (area && target) {
    area.scrollTo({ top: target.offsetTop, behavior: 'smooth' });
  }
};

function _getSelectedCommitInfo() {
  if (!crState.baseRef || !crState._commitLog) return null;
  // baseRef may be short SHA (from getCommits) or full SHA — match either way
  return crState._commitLog.find(c => c.sha === crState.baseRef || c.shortSha === crState.baseRef || c.sha.startsWith(crState.baseRef)) || null;
}

function _renderCommitSummaryCard(c) {
  let html = '<div class="cr-commit-summary"><div class="cr-commit-summary-grid">';
  html += '<span class="cr-commit-summary-label">Author:</span>';
  html += '<span class="cr-commit-summary-value">' + escHtml(c.author) + ' &lt;' + escHtml(c.authorEmail) + '&gt;  ' + escHtml(c.authorDate) + '</span>';
  if (c.parents.length) {
    html += '<span class="cr-commit-summary-label">Parent:</span>';
    html += '<span class="cr-commit-summary-value mono">' + c.parents.map(p => escHtml(p.slice(0, 7))).join(' ') + '</span>';
  }
  const refs = (c.refs || '').split(',').map(r => r.trim()).filter(Boolean);
  if (refs.length) {
    html += '<span class="cr-commit-summary-label">Refs:</span>';
    html += '<span class="cr-commit-summary-value">' + refs.map(r => escHtml(r)).join(', ') + '</span>';
  }
  html += '<span class="cr-commit-summary-label">SHA:</span>';
  html += '<span class="cr-commit-summary-value mono">' + escHtml(c.sha) + '</span>';
  html += '</div>';
  if (c.body) {
    html += '<div class="cr-commit-summary-body">' + escHtml(c.body) + '</div>';
  }
  html += '</div>';
  return html;
}

// Comment threads anchored exactly at (file, lineNum, side). Shared by unified + split.
function _commentThreadRows(file, lineNum, side) {
  if (!lineNum) return '';
  const threadComments = crState.comments.filter(c =>
    c.file_path === file.path && c.side === side && (c.line_end || c.line_start) === lineNum
  );
  return threadComments.length ? renderCommentThread(threadComments, file.path, lineNum, side) : '';
}

// An "expand hidden context" row. from/to are new-side line numbers; oldDelta maps a new
// line number to its old number (oldNum = newNum + oldDelta) in the unchanged gap.
function _expandRow(file, from, to, oldDelta) {
  const count = to > 0 ? (to - from + 1) : 0;
  if (to > 0 && count <= 0) return '';
  const label = count > 0 ? `Expand ${count} line${count > 1 ? 's' : ''}` : 'Expand remaining lines';
  return `<tr class="cr-diff-expand-row"><td colspan="4">
    <button class="cr-expand-btn" onclick="CR.expandContext(this, '${escAttr(file.path)}', ${from}, ${to}, ${oldDelta})">&#x22EF; ${label}</button>
  </td></tr>`;
}

// Unified diff table for one file (old + new gutters, single content column).
function _renderFileDiffUnified(file) {
  let html = '<table class="cr-diff-table" data-file-path="' + escAttr(file.path) + '"><tbody>';
  for (let hi = 0; hi < file.hunks.length; hi++) {
    const hunk = file.hunks[hi];
    // Expand row for the gap before this hunk (leading context, or between hunks).
    if (!file.isNew && !file.isDeleted) {
      const oldDelta = hunk.oldStart - hunk.newStart;
      if (hi === 0) {
        if (hunk.newStart > 1) html += _expandRow(file, 1, hunk.newStart - 1, oldDelta);
      } else {
        const prev = file.hunks[hi - 1];
        const gapStart = prev.newStart + prev.newLines;
        const gapEnd = hunk.newStart - 1;
        if (gapEnd >= gapStart) html += _expandRow(file, gapStart, gapEnd, oldDelta);
      }
    }
    html += `<tr class="cr-diff-hunk-header"><td colspan="4">@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${escHtml(hunk.header)}</td></tr>`;
    for (const line of hunk.lines) {
      const cls = line.type === 'add' ? 'add' : line.type === 'del' ? 'del' : '';
      const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
      const oldNum = line.oldNum != null ? line.oldNum : '';
      const newNum = line.newNum != null ? line.newNum : '';
      const side = line.type === 'del' ? 'old' : 'new';
      const lineNum = newNum || oldNum;
      const lineId = `${file.path}:${side}:${lineNum}`;
      html += `<tr class="cr-diff-line ${cls}" data-line-id="${escAttr(lineId)}" data-file="${escAttr(file.path)}" data-line="${lineNum}" data-side="${side}">
        <td class="cr-line-num" onmousedown="CR.onLineClick(event, '${escAttr(file.path)}', ${oldNum || 'null'}, '${side}')">${oldNum}</td>
        <td class="cr-line-num" onmousedown="CR.onLineClick(event, '${escAttr(file.path)}', ${newNum || 'null'}, 'new')">${newNum}</td>
        <td class="cr-line-prefix">${prefix}</td>
        <td class="cr-line-content">${_highlightLine(line.content, file.language)}</td>
      </tr>`;
      html += _commentThreadRows(file, lineNum, side);
    }
  }
  // Trailing expand row (context after the last hunk, to end of file).
  if (!file.isNew && !file.isDeleted && file.hunks.length) {
    const last = file.hunks[file.hunks.length - 1];
    const lastNewEnd = last.newStart + last.newLines - 1;
    const oldDelta = (last.oldStart + last.oldLines - 1) - lastNewEnd;
    html += _expandRow(file, lastNewEnd + 1, 0, oldDelta);
  }
  return html + '</tbody></table>';
}

// Fetch hidden context lines and splice them in where the "Expand" row was clicked.
CR.expandContext = async function(btn, filePath, from, to, oldDelta) {
  if (!btn || btn._loading) return;
  btn._loading = true;
  const row = btn.closest('tr');
  const original = btn.innerHTML;
  btn.innerHTML = '&#x22EF; Loading…';
  try {
    const q = new URLSearchParams({ project: crState.projectPath, path: filePath, from: String(from) });
    if (to > 0) q.set('to', String(to));
    if (crState.baseRef) q.set('ref', crState.baseRef);
    const data = await api('/reviews/file-lines?' + q.toString());
    const lines = data.lines || [];
    if (!lines.length) { row.remove(); return; }
    const expandLang = crState.files.find(f => f.path === filePath)?.language || '';
    const rowsHtml = lines.map(l => {
      const newNum = l.num;
      const oldNum = newNum + oldDelta;
      const lineId = `${filePath}:new:${newNum}`;
      return `<tr class="cr-diff-line" data-line-id="${escAttr(lineId)}" data-file="${escAttr(filePath)}" data-line="${newNum}" data-side="new">
        <td class="cr-line-num" onmousedown="CR.onLineClick(event, '${escAttr(filePath)}', ${oldNum}, 'old')">${oldNum}</td>
        <td class="cr-line-num" onmousedown="CR.onLineClick(event, '${escAttr(filePath)}', ${newNum}, 'new')">${newNum}</td>
        <td class="cr-line-prefix"> </td>
        <td class="cr-line-content">${_highlightLine(l.text, expandLang)}</td>
      </tr>`;
    }).join('');
    row.insertAdjacentHTML('beforebegin', rowsHtml);
    row.remove();
  } catch (e) {
    btn.innerHTML = original;
    btn._loading = false;
    if (typeof window.toast === 'function') window.toast('Could not expand context: ' + e.message, { type: 'error' });
  }
};

// Align hunk lines into side-by-side rows: context lines pair 1:1; runs of deletions and
// additions are paired index-wise (extra rows on one side get a blank cell opposite).
function _alignHunkRows(lines) {
  const rows = [];
  let dels = [], adds = [];
  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) rows.push({ left: dels[i] || null, right: adds[i] || null });
    dels = []; adds = [];
  };
  for (const line of lines) {
    if (line.type === 'del') dels.push(line);
    else if (line.type === 'add') adds.push(line);
    else { flush(); rows.push({ left: line, right: line, ctx: true }); }
  }
  flush();
  return rows;
}

// Side-by-side diff table for one file (old | new columns).
function _renderFileDiffSplit(file) {
  const fp = escAttr(file.path);
  const cell = (line, sideNum, sideName, sideCls) => {
    if (!line) return `<td class="cr-line-num"></td><td class="cr-line-content cr-split-empty"></td>`;
    const num = line[sideNum] != null ? line[sideNum] : '';
    return `<td class="cr-line-num" onmousedown="CR.onLineClick(event, '${fp}', ${num || 'null'}, '${sideName}')">${num}</td>
      <td class="cr-line-content ${sideCls}">${_highlightLine(line.content, file.language)}</td>`;
  };
  // Explicit colgroup: with table-layout:fixed the column widths are read from the
  // first row, which is the colspan=4 hunk header — that would split all four columns
  // equally (25% each) and balloon the line-number gutters, leaving a dead channel in
  // the middle. The colgroup pins the gutters narrow and lets the two code columns share
  // the rest evenly (true 50/50 panes).
  let html = '<table class="cr-diff-table split">'
    + '<colgroup><col class="cr-col-num"><col class="cr-col-code">'
    + '<col class="cr-col-num"><col class="cr-col-code"></colgroup><tbody>';
  for (const hunk of file.hunks) {
    html += `<tr class="cr-diff-hunk-header"><td colspan="4">@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${escHtml(hunk.header)}</td></tr>`;
    for (const row of _alignHunkRows(hunk.lines)) {
      const leftCls = row.ctx ? '' : (row.left ? 'del' : '');
      const rightCls = row.ctx ? '' : (row.right ? 'add' : '');
      html += `<tr class="cr-diff-line-split">
        ${cell(row.left, 'oldNum', 'old', leftCls)}
        ${cell(row.right, 'newNum', 'new', rightCls)}
      </tr>`;
      // Comment threads: anchor under the new side when present, else the old side.
      if (row.right && row.right.newNum != null) html += _commentThreadRows(file, row.right.newNum, 'new');
      else if (row.left && row.left.oldNum != null) html += _commentThreadRows(file, row.left.oldNum, 'old');
    }
  }
  return html + '</tbody></table>';
}

function renderDiff() {
  const area = document.getElementById('cr-diff-area');
  if (!area) return;

  if (crState.files.length === 0) {
    area.innerHTML = '<div class="cr-diff-empty">Select a file</div>';
    return;
  }

  // Commit context banner — enrich with author + time from rich commit log
  let html = '';
  const _logLookup = {};
  for (const lc of (crState._commitLog || [])) { _logLookup[lc.sha] = lc; _logLookup[lc.shortSha] = lc; }
  if (crState.baseRef && crState._commits && crState._commits.length) {
    const baseIdx = crState._commits.findIndex(c => c.sha === crState.baseRef);
    if (baseIdx >= 0) {
      const reviewCommits = crState._commits.slice(0, baseIdx);
      const baseCommit = crState._commits[baseIdx];
      if (reviewCommits.length > 0) {
        html += '<div class="cr-commit-banner">';
        html += `<div class="cr-commit-banner-title">Reviewing ${reviewCommits.length} commit${reviewCommits.length > 1 ? 's' : ''} since <code>${escHtml(baseCommit.sha.slice(0,7))}</code></div>`;
        html += '<div class="cr-commit-list">';
        for (const c of reviewCommits) {
          const r = _logLookup[c.sha];
          const meta = r ? `<span class="cr-commit-meta">${escHtml(r.author.split(' ')[0])}, ${formatCommitDate(r.authorDate)}</span>` : '';
          html += `<div class="cr-commit-item"><span class="cr-commit-sha">${escHtml(c.sha.slice(0,7))}</span><span class="cr-commit-msg">${escHtml(c.message)}</span>${meta}</div>`;
        }
        html += '</div></div>';
      } else {
        html += '<div class="cr-commit-banner">';
        html += `<div class="cr-commit-banner-title">Uncommitted changes since <code>${escHtml(baseCommit.sha.slice(0,7))}</code></div>`;
        const r = _logLookup[baseCommit.sha];
        const meta = r ? `<span class="cr-commit-meta">${escHtml(r.author.split(' ')[0])}, ${formatCommitDate(r.authorDate)}</span>` : '';
        html += `<div class="cr-commit-list"><div class="cr-commit-item"><span class="cr-commit-sha">HEAD</span><span class="cr-commit-msg">${escHtml(baseCommit.message)}</span>${meta}</div></div>`;
        html += '</div>';
      }
    }
  }

  // Commit summary card (Author, Parent, Refs, SHA, body)
  const commitInfo = _getSelectedCommitInfo();
  if (commitInfo) {
    html += _renderCommitSummaryCard(commitInfo);
  }

  // Render ALL files as one continuous scroll
  for (const file of crState.files) {
    const fileId = 'cr-file-' + escAttr(file.path);

    // Sticky file header — viewed files collapse to just this header (click to expand).
    const viewed = crState.viewedFiles.has(file.path);
    html += `<div class="cr-diff-file-section ${viewed ? 'viewed' : ''}" id="${fileId}" data-file-path="${escAttr(file.path)}">`;
    html += `<div class="cr-diff-file-header sticky">
      <span class="cr-diff-file-viewed ${viewed ? 'on' : ''}" role="checkbox" aria-checked="${viewed}"
            title="${viewed ? 'Mark as not viewed' : 'Mark as viewed'} (v)"
            onclick="CR.toggleViewed('${escAttr(file.path)}', event)">${viewed ? '&#x2714; Viewed' : 'Viewed'}</span>
      <span class="cr-diff-file-path">${escHtml(file.path)}</span>
      ${file.untracked ? '<span class="cr-file-badge new" title="Untracked — not yet added to git">new</span>' : ''}
      <span class="cr-file-stats" style="font-size:12px">
        ${file.tooLarge
          ? `<span class="cr-file-size">${Math.round(file.size / 1024)} KB</span>`
          : `<span class="cr-file-add">+${file.additions}</span>
        <span class="cr-file-del">-${file.deletions}</span>`}
      </span>
    </div>`;

    if (file.isBinary) {
      const imgExts = ['.png','.jpg','.jpeg','.gif','.svg','.webp','.ico','.bmp'];
      const ext = (file.path.match(/\.[^.]+$/) || [''])[0].toLowerCase();
      if (imgExts.includes(ext)) {
        const imgId = 'cr-img-' + escAttr(file.path).replace(/[^a-zA-Z0-9]/g, '_');
        const imgUrl = ReviewTarget.url(`/api/reviews/file?project=${encodeURIComponent(crState.projectPath)}&path=${encodeURIComponent(file.path)}`, crState.machine) + `&token=${window._ctmState?.token || ''}`;
        html += `<div class="cr-diff-empty" style="padding:20px;text-align:center;">
          <div style="margin-bottom:8px;color:var(--fg-dim)">Image file</div>
          <button class="cr-btn" onclick="this.style.display='none';document.getElementById('${imgId}').style.display=''" id="${imgId}-btn">Show Preview</button>
          <div id="${imgId}" style="display:none;margin-top:12px;">
            <img src="${imgUrl}" style="max-width:100%;max-height:600px;border-radius:6px;border:1px solid var(--border);" alt="${escHtml(file.path)}" onerror="this.outerHTML='<div style=\\'color:var(--red)\\'>Failed to load image</div>'">
          </div>
        </div>`;
      } else {
        html += '<div class="cr-diff-empty" style="padding:20px">Binary file — cannot display diff</div>';
      }
      html += '</div>';
      continue;
    }

    // An untracked file over the size cap renders as a header + note, no hunks.
    if (file.tooLarge) {
      const kb = Math.round(file.size / 1024);
      html += `<div class="cr-diff-empty" style="padding:20px">New file, ${kb} KB — too large to show. <button class="cr-btn" onclick="CR.openTreeFile('${escAttr(file.path)}', 'file')">Open in File view</button></div>`;
      html += '</div>';
      continue;
    }

    // A NEW file that is empty — no hunks, no additions — says so instead of a
    // blank section. New files only: a tracked rename-only/mode-only change also has no
    // hunks, and that keeps its (empty) diff table, not an "Empty file" label.
    if (file.isNew && (!file.hunks || file.hunks.length === 0)) {
      html += '<div class="cr-diff-empty" style="padding:20px">Empty file</div>';
      html += '</div>';
      continue;
    }

    // Diff table — unified or side-by-side depending on crState.diffMode
    html += crState.diffMode === 'split' ? _renderFileDiffSplit(file) : _renderFileDiffUnified(file);
    html += '</div>'; // close file section
  }

  area.innerHTML = html;

  // Scroll to active file if set, otherwise start at top
  if (crState.activeFile) {
    const target = area.querySelector(`.cr-diff-file-section[data-file-path="${CSS.escape(crState.activeFile)}"]`);
    if (target) area.scrollTop = target.offsetTop;
  } else {
    area.scrollTop = 0;
  }

  // Track which file is in view for file tree highlighting
  _setupScrollSpy(area);

  renderFooter();
}

// Highlight the file in the tree that's currently scrolled into view
function _setupScrollSpy(area) {
  if (area._scrollSpyAttached) return;
  area._scrollSpyAttached = true;
  let ticking = false;
  area.addEventListener('scroll', function() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      const sections = area.querySelectorAll('.cr-diff-file-section');
      const areaTop = area.scrollTop + 60; // offset for sticky header
      let current = null;
      for (const sec of sections) {
        if (sec.offsetTop <= areaTop) current = sec.dataset.filePath;
      }
      if (current && current !== crState.activeFile) {
        crState.activeFile = current;
        renderTreePane();
      }
    });
  });
}

function renderCommentThread(comments, filePath, lineNum, side) {
  return `<tr class="cr-comment-row"><td colspan="4">${renderCommentCards(comments)}</td></tr>`;
}

function renderCommentCards(comments) {
  // A doc block comment whose block_id no longer matches any block in the
  // current extraction gets the same stale badge review-file-comments.js uses for a
  // blob-changed line comment — computed here (not per-caller) so every doc comment
  // renderer (Markdown sections, the HTML blocks strip, the doc Source pane) gets it for
  // free from this one shared card renderer.
  const docBlocks = crState.document?.blocks || [];
  let html = `<div class="cr-comment-thread">`;
  for (const c of comments) {
    const severityCls = normalizeReviewSeverity(c.severity);
    const lineRange = c.line_end && c.line_end !== c.line_start
      ? `Lines ${c.line_start}-${c.line_end}`
      : `Line ${c.line_start}`;
    const stale = crState.reviewType === 'doc' && window.ReviewDocBlocks && window.ReviewDocBlocks.isStaleComment(c, docBlocks);
    html += `<div class="cr-comment-item${stale ? ' cr-comment-stale' : ''}" data-comment-id="${c.id}">
      <div class="cr-comment-header">
        <span class="cr-comment-author">${c.ai_generated ? 'AI' : 'You'}</span>
        <span class="cr-comment-severity ${severityCls}">${escHtml(severityCls)}</span>
        ${c.ai_generated ? '<span class="cr-comment-ai">AI suggestion</span>' : ''}
        ${stale ? '<span class="cr-comment-stale-badge">stale \u2014 target not found</span>' : ''}
        <span style="font-size:10px;color:var(--fg-dim);margin-left:auto">${escHtml(lineRange)}</span>
      </div>
      <div class="cr-comment-body">${escHtml(c.body)}</div>
      <div class="cr-comment-actions">
        ${c.status === 'open'
          ? `<button class="resolve" onclick="CR.resolveComment(${c.id})">Resolve</button>`
          : `<button onclick="CR.reopenComment(${c.id})">Reopen</button>`}
        <button onclick="CR.deleteComment(${c.id})">Delete</button>
      </div>
    </div>`;
  }
  html += `</div>`;
  return html;
}

function renderFooter() {
  const footer = document.getElementById('cr-footer');
  if (!footer) return;
  // The source viewer is read-only — no review/comment record exists for it
  // (crState.reviewId stays null), so it gets its own minimal footer instead of the
  // comment-count summary + Send button built for code/doc review below.
  if (crState.reviewType === 'src') {
    const view = crState.sourceView;
    const summary = view && view.kind === 'ok'
      ? `${basename(crState.activeFile || '')} · ${view.total} line${view.total === 1 ? '' : 's'}`
      : 'Read-only source viewer';
    footer.innerHTML = `<div class="cr-footer-summary">${escHtml(summary)}</div>`;
    return;
  }
  const openComments = crState.comments.filter(c => c.status === 'open');
  const issues = openComments.filter(c => normalizeReviewSeverity(c.severity) === 'issue').length;
  const suggestions = openComments.filter(c => normalizeReviewSeverity(c.severity) === 'suggestion').length;
  const nits = openComments.filter(c => normalizeReviewSeverity(c.severity) === 'nit').length;
  const other = openComments.length - issues - suggestions - nits;
  const fileCount = crState.reviewType === 'doc' && crState.document ? 1 : crState.files.length;

  const parts = [];
  if (issues) parts.push(`<strong>${issues}</strong> issue${issues > 1 ? 's' : ''}`);
  if (suggestions) parts.push(`<strong>${suggestions}</strong> suggestion${suggestions > 1 ? 's' : ''}`);
  if (nits) parts.push(`<strong>${nits}</strong> nit${nits > 1 ? 's' : ''}`);
  if (other) parts.push(`<strong>${other}</strong> comment${other > 1 ? 's' : ''}`);
  const commentWord = openComments.length === 1 ? 'comment' : 'comments';

  // Code reviews append the omitted-untracked note; doc/src reviews never
  // (untrackedInfo only ever comes from loadDiff, and gating here also makes a stale
  // value from a previous code review harmless).
  const omittedNote = crState.reviewType === 'code' && crState.untrackedInfo && crState.untrackedInfo.omitted > 0
    ? ` · ${crState.untrackedInfo.omitted} more untracked files not shown` : '';
  const summary = crState.reviewType === 'doc'
    ? (openComments.length > 0
      ? `${openComments.length} ${commentWord} (${parts.join(', ')}) on ${fileCount} document`
      : `${crState.document ? '1 document' : 'No document'} loaded, no comments yet`)
    : (openComments.length > 0
      ? `${openComments.length} ${commentWord} (${parts.join(', ')}) across ${fileCount} files`
      : `${fileCount} files changed, no comments yet`) + omittedNote;

  const resolveAllBtn = openComments.length > 1
    ? `<button class="cr-btn cr-resolve-all" onclick="CR.resolveAllComments()" title="Resolve all open comments">Resolve all (${openComments.length})</button>`
    : '';

  footer.innerHTML = `
    <div class="cr-footer-summary">${summary}</div>
    <div class="cr-progress" id="cr-progress"></div>
    ${resolveAllBtn}
  `;

  // Also update submit button in header
  const submitBtn = document.getElementById('cr-submit-btn');
  if (submitBtn) submitBtn.disabled = openComments.length === 0;

  _renderReviewProgress();
}

// --- Line selection (click-drag or shift-click) → add comment ---
crState._dragSelect = null;

function _clearLineSelection() {
  document.querySelectorAll('.cr-diff-line.selected').forEach(r => r.classList.remove('selected'));
}

function _highlightRange(filePath, startLine, endLine) {
  _clearLineSelection();
  const rows = document.querySelectorAll(`tr.cr-diff-line[data-file="${CSS.escape(filePath)}"]`);
  for (const row of rows) {
    const ln = parseInt(row.dataset.line, 10);
    if (!isNaN(ln) && ln >= startLine && ln <= endLine) {
      row.classList.add('selected');
    }
  }
}

CR.onLineClick = function(event, filePath, lineNum, side) {
  if (lineNum == null) return;
  event.stopPropagation();
  event.preventDefault();

  // Shift-click: range from last selectStart
  if (event.shiftKey && crState.selectStart && crState.selectStart.file === filePath) {
    const start = Math.min(crState.selectStart.line, lineNum);
    const end = Math.max(crState.selectStart.line, lineNum);
    _clearLineSelection();
    showCommentForm(filePath, start, end, side);
    crState.selectStart = null;
    return;
  }

  // Start drag selection
  crState._dragSelect = { file: filePath, startLine: lineNum, endLine: lineNum, side, moved: false };
  crState.selectStart = { file: filePath, line: lineNum, side };
  _highlightRange(filePath, lineNum, lineNum);
  document.body.style.userSelect = 'none';
};

// Mouseover on diff lines extends drag selection
document.addEventListener('mouseover', function(e) {
  const drag = crState._dragSelect;
  if (!drag) return;
  const row = e.target.closest('tr.cr-diff-line');
  if (!row || row.dataset.file !== drag.file) return;
  const ln = parseInt(row.dataset.line, 10);
  if (isNaN(ln)) return;
  if (ln !== drag.endLine) drag.moved = true;
  drag.endLine = ln;
  const lo = Math.min(drag.startLine, drag.endLine);
  const hi = Math.max(drag.startLine, drag.endLine);
  _highlightRange(drag.file, lo, hi);
});

// Mouseup finalizes drag selection
document.addEventListener('mouseup', function() {
  const drag = crState._dragSelect;
  if (!drag) return;
  crState._dragSelect = null;
  document.body.style.userSelect = '';
  const lo = Math.min(drag.startLine, drag.endLine);
  const hi = Math.max(drag.startLine, drag.endLine);
  _clearLineSelection();
  showCommentForm(drag.file, lo, hi, drag.side);
});

function showCommentForm(filePath, lineStart, lineEnd, side) {
  // Remove any existing form
  const existing = document.querySelector('.cr-new-comment');
  if (existing) existing.closest('tr')?.remove();

  // Find the line row to insert after
  const selector = lineEnd
    ? `tr.cr-diff-line[data-file="${CSS.escape(filePath)}"][data-line="${lineEnd}"][data-side="${side}"]`
    : `tr.cr-diff-line[data-file="${CSS.escape(filePath)}"][data-line="${lineStart}"]`;
  let target = document.querySelector(selector);
  // Fallback: find any line with this number in this file
  if (!target) {
    target = document.querySelector(`tr.cr-diff-line[data-file="${CSS.escape(filePath)}"][data-line="${lineEnd || lineStart}"]`);
  }
  if (!target) return;

  const formRow = document.createElement('tr');
  formRow.className = 'cr-comment-row';
  formRow.innerHTML = `<td colspan="4"><div class="cr-comment-thread"><div class="cr-new-comment">
    <div style="font-size:10px;color:var(--fg-dim);margin-bottom:4px">
      ${lineEnd && lineEnd !== lineStart ? `Lines ${lineStart}-${lineEnd}` : `Line ${lineStart}`} &middot; ${escHtml(filePath)}
    </div>
    <textarea id="cr-comment-input" placeholder="Write a review comment... (Markdown supported)" autocomplete="off" spellcheck="true" autofocus></textarea>
    <div class="cr-new-comment-bar">
      <select class="cr-severity-select" id="cr-severity-select">
        <option value="comment">Comment</option>
        <option value="suggestion">Suggestion</option>
        <option value="issue">Issue</option>
        <option value="nit">Nit</option>
        <option value="question">Question</option>
      </select>
      <button class="cr-btn primary" onclick="CR.saveComment('${escAttr(filePath)}', ${lineStart}, ${lineEnd}, '${side}')">Add Comment</button>
      <button class="cr-btn" onclick="this.closest('tr').remove()">Cancel</button>
    </div>
  </div></div></td>`;

  target.insertAdjacentElement('afterend', formRow);

  // Focus and handle Ctrl+Enter
  const textarea = document.getElementById('cr-comment-input');
  if (textarea) {
    textarea.focus();
    textarea.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        CR.saveComment(filePath, lineStart, lineEnd, side);
      }
      if (e.key === 'Escape') {
        formRow.remove();
      }
    });
  }
}

CR.saveComment = async function(filePath, lineStart, lineEnd, side) {
  const input = document.getElementById('cr-comment-input');
  const severitySelect = document.getElementById('cr-severity-select');
  if (!input || !input.value.trim()) return;

  const body = input.value.trim();
  const severity = normalizeReviewSeverity(severitySelect?.value);

  if (!crState.reviewId) return;

  try {
    const { id } = await api(`/reviews/${crState.reviewId}/comments`, 'POST', {
      file_path: filePath,
      line_start: lineStart,
      line_end: lineEnd,
      side: side === 'old' ? 'old' : 'new',
      body: body,
      severity: severity,
    });

    crState.comments.push({
      id, review_id: crState.reviewId, file_path: filePath,
      line_start: lineStart, line_end: lineEnd, side: side === 'old' ? 'old' : 'new',
      body, severity, status: 'open', ai_generated: 0,
    });
  } catch (e) {
    if (typeof window.toast === 'function') window.toast('Failed to save comment: ' + e.message, { type: 'error' });
    return;
  }

  // Remove form and re-render
  renderCurrentReviewSurface();
};

CR.resolveComment = async function(commentId) {
  try {
    await api(`/review-comments/${commentId}`, 'PUT', { status: 'resolved' });
    const c = crState.comments.find(c => c.id === commentId);
    if (c) c.status = 'resolved';
    refreshDocSurface();
  } catch (e) {
    if (typeof window.toast === 'function') window.toast('Failed to resolve comment: ' + e.message, { type: 'error' });
  }
};

CR.resolveAllComments = async function() {
  const open = crState.comments.filter(c => c.status === 'open');
  if (!open.length) return;
  if (typeof window.confirm === 'function' && !window.confirm(`Resolve all ${open.length} open comment${open.length > 1 ? 's' : ''}?`)) return;
  // Optimistic local update + render once; persist each in parallel.
  open.forEach(c => { c.status = 'resolved'; });
  refreshDocSurface();
  const results = await Promise.allSettled(open.map(c => api(`/review-comments/${c.id}`, 'PUT', { status: 'resolved' })));
  const failed = results.filter(r => r.status === 'rejected').length;
  if (failed && typeof window.toast === 'function') window.toast(`${failed} comment(s) failed to resolve — reload to retry`, { type: 'error' });
};

CR.reopenComment = async function(commentId) {
  try {
    await api(`/review-comments/${commentId}`, 'PUT', { status: 'open' });
    const c = crState.comments.find(c => c.id === commentId);
    if (c) c.status = 'open';
    refreshDocSurface();
  } catch (e) {
    if (typeof window.toast === 'function') window.toast('Failed to reopen comment: ' + e.message, { type: 'error' });
  }
};

CR.deleteComment = async function(commentId) {
  try {
    await api(`/review-comments/${commentId}`, 'DELETE');
    crState.comments = crState.comments.filter(c => c.id !== commentId);
    refreshDocSurface();
  } catch (e) {
    if (typeof window.toast === 'function') window.toast('Failed to delete comment: ' + e.message, { type: 'error' });
  }
};

// --- Submit review: compose prompt and send to session ---
// Pending review send state (for new session creation flow)
let _pendingReviewSend = null;

// Generate the send dropdown menu HTML (header Send only)
function _sendDropdownMenuHTML(idPrefix) {
  return `<div class="send-dropdown" id="${idPrefix}-send-dropdown">
    <div class="send-dropdown-section">
      <div class="send-dropdown-item" onclick="CR.submitReviewToNew()">
        <span class="item-icon">&#128640;</span>
        <span class="item-label">Send to New Session</span>
      </div>
    </div>
    <div class="send-dropdown-section" id="${idPrefix}-active-sessions">
      <div class="section-label">Send to Session</div>
      <div class="send-dropdown-item disabled">
        <span class="item-icon">&#128268;</span>
        <span class="item-label">No active sessions</span>
      </div>
    </div>
    <div class="send-dropdown-section">
      <div class="send-dropdown-item" onclick="CR.addToQueue()">
        <span class="item-icon">&#128220;</span>
        <span class="item-label">Add to Queue</span>
      </div>
    </div>
    <div class="send-dropdown-section">
      <div class="send-dropdown-item" onclick="CR.copyAsText()">
        <span class="item-icon">&#128203;</span>
        <span class="item-label">Copy as Text</span>
      </div>
      <div class="send-dropdown-item" onclick="CR.copyAsMarkdown()">
        <span class="item-icon">&#128221;</span>
        <span class="item-label">Copy as Markdown</span>
      </div>
      <div class="send-dropdown-item" onclick="CR.copyForCLI()">
        <span class="item-icon">&#9000;</span>
        <span class="item-label">Copy Selection for CLI</span>
        <span class="item-meta">with image paths</span>
      </div>
    </div>
  </div>`;
}

async function _composeReviewPrompt() {
  if (!crState.reviewId) return null;
  const openComments = crState.comments.filter(c => c.status === 'open');
  if (openComments.length === 0) {
    if (typeof window.toast === 'function') window.toast('No open comments to submit', { type: 'warning' });
    return null;
  }
  try {
    const { prompt } = await api(`/reviews/${crState.reviewId}/compose`);
    await api(`/reviews/${crState.reviewId}`, 'PUT', { status: 'submitted' });
    return prompt;
  } catch (e) {
    if (typeof window.toast === 'function') window.toast('Failed to compose review: ' + e.message, { type: 'error' });
    return null;
  }
}

// Main "Send" button — auto-detects best session (existing project session or new)
CR.submitReview = async function() {
  const prompt = await _composeReviewPrompt();
  if (!prompt) return;

  let targetSession = null;
  if (crState.sessionId && window._ctmState?.sessions?.has(crState.sessionId)) {
    targetSession = crState.sessionId;
  } else if (crState.projectPath && window._ctmState?.sessions) {
    for (const [id, sess] of window._ctmState.sessions) {
      if (sess.meta?.cwd === crState.projectPath && sess.meta?.cmd === 'claude') {
        targetSession = id;
        break;
      }
    }
  }

  if (targetSession) {
    _sendReviewToSession(targetSession, prompt);
  } else {
    _createSessionAndSendReview(prompt);
  }
};

// Send to a specific existing session (from dropdown)
CR.submitReviewToExisting = async function(sessionId) {
  _closeSendDropdowns();
  const prompt = await _composeReviewPrompt();
  if (!prompt) return;
  _sendReviewToSession(sessionId, prompt);
};

// Always create a new session (from dropdown)
CR.submitReviewToNew = async function() {
  _closeSendDropdowns();
  const prompt = await _composeReviewPrompt();
  if (!prompt) return;
  _createSessionAndSendReview(prompt);
};

// --- Send dropdown toggle ---
CR.toggleSendDropdown = function(e) {
  e && e.stopPropagation();
  const wrap = e.target.closest('.send-dropdown-wrap');
  const dd = wrap && wrap.querySelector('.send-dropdown');
  if (!dd) return;
  dd.classList.toggle('open');
  if (dd.classList.contains('open')) {
    _refreshReviewSessionsList(wrap);
    document.addEventListener('click', _closeSendDropdownOutside, true);
  } else {
    document.removeEventListener('click', _closeSendDropdownOutside, true);
  }
};

function _closeSendDropdownOutside(e) {
  const wraps = document.querySelectorAll('.send-dropdown-wrap');
  let inside = false;
  wraps.forEach(w => { if (w.contains(e.target)) inside = true; });
  if (!inside) {
    _closeSendDropdowns();
    document.removeEventListener('click', _closeSendDropdownOutside, true);
  }
}

function _closeSendDropdowns() {
  document.querySelectorAll('#cr-send-dropdown').forEach(dd => dd.classList.remove('open'));
  document.removeEventListener('click', _closeSendDropdownOutside, true);
}

// --- Copy / Queue actions for code review ---
CR.copyAsText = async function() {
  _closeSendDropdowns();
  const prompt = await _composeReviewPromptSilent();
  if (!prompt) { if (typeof window.toast === 'function') window.toast('No open comments to copy', { type: 'warning' }); return; }
  CtmClientPlatform.copyText(prompt).then((result) => {
    if (typeof window.toast === 'function') window.toast(result && result.ok ? 'Copied review as text' : 'Copy failed', { type: result && result.ok ? 'success' : 'error' });
  });
};

CR.copyAsMarkdown = async function() {
  _closeSendDropdowns();
  const prompt = await _composeReviewPromptSilent();
  if (!prompt) { if (typeof window.toast === 'function') window.toast('No open comments to copy', { type: 'warning' }); return; }
  CtmClientPlatform.copyText(prompt).then((result) => {
    if (typeof window.toast === 'function') window.toast(result && result.ok ? 'Copied review as markdown' : 'Copy failed', { type: result && result.ok ? 'success' : 'error' });
  });
};

CR.copyForCLI = async function() {
  _closeSendDropdowns();
  const prompt = await _composeReviewPromptSilent();
  if (!prompt) { if (typeof window.toast === 'function') window.toast('No open comments to copy', { type: 'warning' }); return; }
  CtmClientPlatform.copyText(prompt).then((result) => {
    if (typeof window.toast === 'function') window.toast(result && result.ok ? 'Copied review for CLI' : 'Copy failed', { type: result && result.ok ? 'success' : 'error' });
  });
};

CR.addToQueue = async function() {
  _closeSendDropdowns();
  const prompt = await _composeReviewPromptSilent();
  if (!prompt) { if (typeof window.toast === 'function') window.toast('No open comments to queue', { type: 'warning' }); return; }
  if (typeof qpItems === 'undefined') { if (typeof window.toast === 'function') window.toast('Queue builder not loaded', { type: 'warning' }); return; }
  const title = crState.reviewType === 'doc'
    ? `Doc Review: ${basename(crState.document?.path)}`
    : `Code Review: ${crState.branch || 'review'}`;
  qpItems.push({ type: 'review', title, text: prompt, images: [] });
  if (typeof saveQpDraft === 'function') saveQpDraft();
  if (typeof renderQpItems === 'function') renderQpItems();
  if (typeof window.toast === 'function') window.toast('Review added to queue', { type: 'success' });
};

// Compose review prompt without marking the review as submitted (for copy/queue)
async function _composeReviewPromptSilent() {
  if (!crState.reviewId) return null;
  const openComments = crState.comments.filter(c => c.status === 'open');
  if (openComments.length === 0) return null;
  try {
    const { prompt } = await api(`/reviews/${crState.reviewId}/compose`);
    return prompt;
  } catch { return null; }
}

function _refreshReviewSessionsList(wrap) {
  const container = wrap.querySelector('[id$="-active-sessions"]');
  if (!container) return;
  const sessions = [];
  if (window._ctmState?.sessions) {
    for (const [id, s] of window._ctmState.sessions) {
      if (s.meta?.cmd === 'claude') {
        sessions.push({ id, label: s.meta?.label || s.meta?.cwd?.replace(/^.*\//, '') || id.slice(0, 8), pid: s.meta?.pid });
      }
    }
  }
  // Build safe DOM content — all values are escaped via escHtml or textContent
  if (sessions.length === 0) {
    container.textContent = '';
    const lbl = document.createElement('div'); lbl.className = 'section-label'; lbl.textContent = 'Active Sessions';
    const item = document.createElement('div'); item.className = 'send-dropdown-item disabled';
    const ico = document.createElement('span'); ico.className = 'item-icon'; ico.textContent = '\uD83D\uDD0C';
    const txt = document.createElement('span'); txt.className = 'item-label'; txt.textContent = 'No active sessions';
    item.append(ico, txt); container.append(lbl, item);
    return;
  }
  container.textContent = '';
  const lbl = document.createElement('div'); lbl.className = 'section-label'; lbl.textContent = 'Send to Session';
  container.appendChild(lbl);
  sessions.forEach(s => {
    const item = document.createElement('div'); item.className = 'send-dropdown-item';
    item.onclick = () => CR.submitReviewToExisting(s.id);
    const ico = document.createElement('span'); ico.className = 'item-icon'; ico.textContent = '\uD83E\uDD16';
    const txt = document.createElement('span'); txt.className = 'item-label'; txt.textContent = s.label;
    item.append(ico, txt);
    if (s.pid) { const meta = document.createElement('span'); meta.className = 'item-meta'; meta.textContent = 'PID ' + s.pid; item.appendChild(meta); }
    container.appendChild(item);
  });
}

async function _sendReviewToSession(sessionId, prompt) {
  if (typeof window.clearWaitingState === 'function') window.clearWaitingState(sessionId);
  crState.sessionId = sessionId;
  const result = await window.submitPrompt(sessionId, prompt, { source: 'review' });
  if (typeof window.toast === 'function' && result.status !== 'sent') {
    window.toast(result.message || 'Review prompt needs attention', { type: 'warning', key: 'review-submit:' + sessionId });
  }

  setTimeout(() => {
    if (typeof window.activateTab === 'function') {
      window.activateTab(sessionId);
    }
  }, 300);
}

function _createSessionAndSendReview(prompt) {
  if (_pendingReviewSend) {
    if (typeof window.toast === 'function') window.toast('Session already being created...', { type: 'info' });
    return;
  }

  const sessionId = crypto.randomUUID();
  const cwd = crState.projectPath || '';
  const label = crState.reviewType === 'doc'
    ? `Doc Review: ${basename(crState.document?.path)}`
    : `Code Review: ${crState.branch || globalThis.CtmFsPath?.baseName(cwd, globalThis.CtmFsPath?.flavorForPath(cwd)) || 'review'}`;

  _pendingReviewSend = { sessionId, prompt };

  const submitBtns = document.querySelectorAll('#cr-submit-btn');
  submitBtns.forEach(btn => { btn.disabled = true; btn.textContent = 'Creating...'; });

  if (typeof window.toast === 'function') {
    window.toast('Creating new Claude session...', { type: 'info' });
  }

  // `Code Review:`/`Doc Review:` is CTM-composed — mark it default so it lands tier 3.
  window.send({ type: 'create', id: sessionId, cmd: 'claude', args: [], cwd, label: label.slice(0, 60), titleIntent: 'default', machine: crState.machine || undefined });

  setTimeout(() => {
    if (_pendingReviewSend?.sessionId === sessionId) {
      _pendingReviewSend = null;
      submitBtns.forEach(btn => { btn.disabled = false; btn.textContent = 'Send'; });
      if (typeof window.toast === 'function') {
        window.toast('Session creation timed out', { type: 'error' });
      }
    }
  }, 15000);
}

// Called from index.html onCreated when a new session is created
CR.onSessionCreated = async function(msg) {
  if (_pendingReviewSend && _pendingReviewSend.sessionId === msg.id) {
    const prompt = _pendingReviewSend.prompt;
    _pendingReviewSend = null;

    const submitBtns = document.querySelectorAll('#cr-submit-btn');
    submitBtns.forEach(btn => { btn.disabled = false; btn.textContent = 'Send'; });

    crState.sessionId = msg.id;
    const result = await window.submitPrompt(msg.id, prompt, { source: 'review' });
    if (typeof window.toast === 'function' && result.status !== 'sent') {
      window.toast(result.message || 'Review prompt needs attention', { type: 'warning', key: 'review-submit:' + msg.id });
    }
    if (typeof window.activateTab === 'function') window.activateTab(msg.id);
  }
};

// --- Back to project list or session ---
CR.backToSession = function() { CR.guardedNav(() => {
  crState.reviewId = null; // Reset review state and show project list
  crState.sessionId = null;
  crState.projectPath = null;
  crState.files = [];
  crState.untrackedInfo = null; // no stale untracked summary on the hub
  crState.comments = [];
  crState.activeFile = null;
  CR.showProjectList();
}); };

// --- Session bar: "N files changed" shown above terminal ---
CR.renderSessionBar = function(sessionId, container) {
  const session = window._ctmState?.sessions?.get(sessionId);
  if (!session) return;

  // Check if bar already exists
  let bar = container.querySelector('.cr-session-bar');

  const fileCount = crState.fileChangeCount;
  if (fileCount === 0) {
    if (bar) bar.remove();
    return;
  }

  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'cr-session-bar';
    container.insertBefore(bar, container.firstChild);
  }

  bar.innerHTML = `
    <span class="cr-session-bar-icon">&#x1F4CB;</span>
    <span class="cr-session-bar-text"><strong>${fileCount} file${fileCount !== 1 ? 's' : ''}</strong> changed${crState.fileChangeUntracked > 0 ? ` (${crState.fileChangeUntracked} new)` : ''}</span>
    <button class="cr-btn primary" onclick="CR.openReview('${escAttr(sessionId)}', '${escAttr(session.cwd || '')}')">
      Review Changes &#x2192;
    </button>
  `;
};

// --- Track per-project change counts ---
const projectChanges = new Map(); // projectPath -> fileCount

// --- Handle WebSocket file-changed messages ---
CR.handleFilesChanged = function(msg) {
  projectChanges.set(msg.project, msg.fileCount || 0);

  // Total badge = sum across all projects
  let total = 0;
  for (const count of projectChanges.values()) total += count;
  updateBadge(total);

  // Keep the chooser responsive: update the visible cached row immediately and
  // let the server's bounded background scan refresh exact branch/file metadata.
  if (!crState.reviewId && crState._view === 'projects') {
    const panel = document.getElementById('codereview-panel');
    if (panel && panel.classList.contains('active')) {
      const projects = projectChooserState.projects || [];
      const project = projects.find(p => p && p.path === msg.project);
      if (project) {
        project.fileCount = Number(msg.fileCount || 0);
        project.untracked = Number(msg.untracked || 0);
        if (Array.isArray(msg.files)) {
          project.files = msg.files.map(f => typeof f === 'string'
            ? { path: f, additions: 0, deletions: 0 }
            : f).filter(Boolean);
        }
        updateReviewProjectResults();
      }
    }
  }

  // Update session bars for active sessions
  if (window._ctmState?.sessions) {
    for (const [id, sess] of window._ctmState.sessions) {
      if (sess.cwd === msg.project) {
        crState.fileChangeCount = msg.fileCount || 0;
        crState.fileChangeUntracked = Number(msg.untracked || 0);
        CR.renderSessionBar(id, sess.container);
      }
    }
  }
};

// Registry broadcast handler: the message carries only `changed` paths + a
// timestamp, never the full project list — one immediate refetch (no delay, no polling
// loop) is how the hub picks up the new snapshot. Cards are patched in place instead.
CR.handleReviewProjectsUpdated = function(msg) {
  if (crState._view !== 'projects') return;
  const panel = document.getElementById('codereview-panel');
  if (!panel || !panel.classList.contains('active')) return;
  // A box's change arrives slim (machine + generatedAt, no paths) — only the review SHOWING that machine refreshes.
  if (((msg && msg.machine) || '') !== (crState.machine || '')) return;
  CR.showProjectList({ quiet: true });
};

function updateBadge(count) {
  let badge = document.getElementById('cr-nav-badge');
  const navBtn = document.querySelector('[data-nav="codereview"]');
  if (!navBtn) return;

  if (count === 0) {
    if (badge) badge.remove();
    return;
  }

  if (!badge) {
    badge = document.createElement('span');
    badge.id = 'cr-nav-badge';
    badge.className = 'cr-badge pulse';
    navBtn.appendChild(badge);
  }
  badge.textContent = count;
}

// --- Re-review (after Claude fixes) ---
CR.reReview = async function() {
  if (!crState.projectPath) return;
  // Resolve all current comments
  for (const c of crState.comments) {
    if (c.status === 'open') {
      await api(`/review-comments/${c.id}`, 'PUT', { status: 'resolved' });
      c.status = 'resolved';
    }
  }
  // Create new review linked to same session
  const { id } = await api('/reviews', 'POST', {
    session_id: crState.sessionId,
    project_path: crState.projectPath,
    base_ref: crState.baseRef,
  });
  crState.reviewId = id;
  crState.comments = [];
  await loadDiff();
  if (typeof window.toast === 'function') {
    window.toast('Re-review started — previous comments resolved', { type: 'info' });
  }
};

// --- Pinned project drag-and-drop reorder ---
let pinnedDragPath = null;

CR.onPinnedDragStart = function(e) {
  const card = e.target.closest('.cr-project-card');
  if (!card) return;
  pinnedDragPath = card.dataset.projectPath;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', pinnedDragPath);
  setTimeout(() => { card.style.opacity = '0.4'; }, 0);
};

CR.onPinnedDragOver = function(e) {
  e.preventDefault();
  const card = e.target.closest('.cr-project-card.pinned');
  if (card) card.classList.add('drag-over');
};

CR.onPinnedDragLeave = function(e) {
  const card = e.target.closest('.cr-project-card.pinned');
  if (card) card.classList.remove('drag-over');
};

CR.onPinnedDrop = function(e) {
  e.preventDefault();
  e.stopPropagation();
  const card = e.target.closest('.cr-project-card.pinned');
  if (card) card.classList.remove('drag-over');

  const targetPath = card?.dataset.projectPath;
  if (!pinnedDragPath || !targetPath || pinnedDragPath === targetPath) {
    pinnedDragPath = null;
    return;
  }

  const fromIdx = pinnedProjects.indexOf(pinnedDragPath);
  const toIdx = pinnedProjects.indexOf(targetPath);
  if (fromIdx === -1 || toIdx === -1) { pinnedDragPath = null; return; }

  pinnedProjects.splice(fromIdx, 1);
  pinnedProjects.splice(toIdx, 0, pinnedDragPath);
  pinnedDragPath = null;

  if (typeof window.savePref === 'function') window.savePref('pinned_projects', pinnedProjects);
  CR.showProjectList();
};

function formatTimeAgo(dateStr) {
  if (!dateStr) return '';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString();
}

// --- Utility ---
function escAttr(s) {
  return (s || '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '\\x27').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, ' ').replace(/\r/g, '');
}

function escHtml(s) {
  return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// --- Resizable file tree / diff area divider ---
(function() {
  const handle = document.getElementById('cr-resize-handle');
  const tree = document.getElementById('cr-file-tree');
  if (!handle || !tree) return;

  let startX, startW;
  handle.addEventListener('mousedown', function(e) {
    e.preventDefault();
    startX = e.clientX;
    startW = tree.offsetWidth;
    handle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    function onMove(e) {
      const w = Math.max(120, Math.min(600, startW + e.clientX - startX));
      tree.style.width = w + 'px';
    }
    function onUp() {
      handle.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      // Persist width
      if (typeof window.savePref === 'function') {
        window.savePref('cr_tree_width', tree.offsetWidth);
      }
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });

  // Restore saved width (loadPrefs sets it directly on the element)
})();

// --- Cmd+Shift+C: Toggle chat sidebar ---
document.addEventListener('keydown', function(e) {
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'C') {
    var crPanel = document.getElementById('codereview-panel');
    var reviewPanel = document.getElementById('review-panel');
    if (crPanel && crPanel.classList.contains('active')) {
      e.preventDefault();
      CR.toggleChat();
    } else if (reviewPanel && reviewPanel.style.display !== 'none') {
      e.preventDefault();
      if (typeof openMemdaChatThread === 'function') openMemdaChatThread(crState && crState.sessionId || '');
    }
  }
});

// --- Alt+Left / Alt+Right: review history back / forward ---
document.addEventListener('keydown', function(e) {
  const panel = document.getElementById('codereview-panel');
  if (!panel || !panel.classList.contains('active')) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
  if (!e.altKey || e.metaKey || e.ctrlKey) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); CR.navBack(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); CR.navForward(); }
});

// --- j/k walk the whole VISIBLE tree; F/C toggle the tree/comments rails; n/p/c are the comment shortcuts ---
document.addEventListener('keydown', function(e) {
  const panel = document.getElementById('codereview-panel');
  if (!panel || !panel.classList.contains('active')) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
  if (e.key === 'F') {
    e.preventDefault();
    window.ReviewTree?.toggleCollapsed();
    return;
  }
  if (e.key === 'C') {
    e.preventDefault();
    window.ReviewCommentsRail?.toggleCollapsed();
    return;
  }
  if (e.key === 'o' && !e.metaKey && !e.ctrlKey && !e.altKey) { window.ReviewDocBlocks?.toggleOutline(); return; }
  if (!crState.activeFile) return;
  const inFilePane = crState.reviewType === 'src' || crState.pane === 'file';
  if (e.key === 'e' && inFilePane && crState.pane !== 'edit') { e.preventDefault(); CR.editAction('mount'); return; }
  if (e.key === 'c' && inFilePane) {
    e.preventDefault();
    window.ReviewFileComments?.openFormAtFocusedLine(_panelCtx());
    return;
  }
  if (e.key === 'n' || e.key === 'p') {
    e.preventDefault();
    const dir = e.key === 'n' ? 1 : -1;
    if (inFilePane) window.ReviewFileComments?.stepComment(_panelCtx(), dir);
    else window.ReviewPane?.stepHunk?.(_panelCtx(), dir);
    return;
  }

  const treeOrder = crState.reviewType === 'code' && window.ReviewTree ? window.ReviewTree.visibleFilePaths() : [];
  const order = treeOrder.length ? treeOrder : crState.files.map(f => f.path);
  const curIdx = order.indexOf(crState.activeFile);
  if (curIdx === -1) return;

  if ((e.key === 'j' || e.key === ']') && curIdx < order.length - 1) {
    e.preventDefault();
    CR.openTreeFile(order[curIdx + 1]);
  } else if ((e.key === 'k' || e.key === '[') && curIdx > 0) {
    e.preventDefault();
    CR.openTreeFile(order[curIdx - 1]);
  } else if (e.key === 'v' && crState.reviewType === 'code') {
    e.preventDefault();
    CR.toggleViewed(crState.activeFile);
  }
});

// --- Review chat: open the Memda chat's review thread for this session ---
CR.toggleChat = function() {
  var sessionId = crState.sessionId || '';
  if (typeof openMemdaChatThread === 'function') { openMemdaChatThread(sessionId); return; }
  if (typeof navTo === 'function') navTo('memda');
};

// Expose globally
window.CR = CR;
window.crState = crState;

const _afterScripts = (fn) => document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', fn, { once: true }) : setTimeout(fn, 0); // review-pane.js is a later script tag
if (window._ctmState?.pendingDocumentReview) {
  const pending = window._ctmState.pendingDocumentReview;
  delete window._ctmState.pendingDocumentReview;
  _afterScripts(() => CR.openDocumentReview(pending.path, pending.line || 1, {
    cwd: pending.cwd || '',
    sessionId: pending.sessionId || '',
    fromHash: !!pending.fromHash, machine: pending.machine,
  }));
}
if (window._ctmState?.pendingSourceView) {
  const pending = window._ctmState.pendingSourceView;
  delete window._ctmState.pendingSourceView;
  _afterScripts(() => CR.openSourceView(pending.path, pending.line || 1, {
    cwd: pending.cwd || '',
    sessionId: pending.sessionId || '',
    fromHash: !!pending.fromHash, machine: pending.machine,
  }));
}

}
if (typeof document !== 'undefined') { _ctmReviewsMain(); }
