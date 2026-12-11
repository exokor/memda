'use strict';

const path = require('node:path');
const { assertReviewBase } = require('./review-base-ref');

// Review page: untracked files as new-file diffs. Every
// Changes scope today is a plain `git diff` (`api-reviews.js` diffForBase), which never
// lists untracked files. This module closes that gap READ-ONLY: `git ls-files -z --others
// --exclude-standard` lists the paths and `git diff --no-index --no-color
// --no-ext-diff --no-textconv -U5 -- /dev/null <path>` synthesises each file's all-added
// diff (GitHub Desktop's pattern) into the SAME `parseDiff` row shape the tracked rows use.
// NEVER `git add -N`: it would take index.lock on a worktree shared by many
// agent sessions, flip their `git status` from `??` to ` A`, and break `git stash`.
//
// Caps: 200 files per listing (beyond that is `omitted`, not diffed), 256 KB per file
// (`fs.promises.lstat` BEFORE spawning; larger becomes a `tooLarge` row with `size` and no
// hunks), bounded concurrency 8 (the `_hashPathsBounded` pool shape from
// lib/review-tree-scan.js). Success is stdout starting with `diff --git ` — NOT exit code 1,
// which git also returns with EMPTY stdout for a directory or a vanished path.
//
// Pure w.r.t. its injected `git(cwd, args, maxBuffer)` / `parseDiff(raw)` dependencies
// (git-utils.js exports both) so a test can drive it against real temp repos without
// monkey-patching; the module never requires git-utils.js back (git-utils.js is at its
// file-size-lint ceiling, same factory shape as lib/review-tree-scan.js).
const MAX_UNTRACKED_DIFF_FILES = 200;
const MAX_UNTRACKED_DIFF_BYTES = 256 * 1024;
const UNTRACKED_DIFF_CONCURRENCY = 8;

// Listing filter: drop empty entries, entries ending in `/` (`ls-files --others`
// prints an untracked nested repo as `nested/`; diffing it fails with empty stdout), and
// entries containing `\n` (a NUL-split path can never round-trip one safely). Order is
// git's order.
function _filterLsFilesOthers(out) {
  return String(out || '')
    .split('\0')
    .filter((p) => p.length > 0 && !p.endsWith('/') && !p.includes('\n'));
}

function createReviewUntrackedDiff({ git, parseDiff, fs = require('node:fs') }) {
  if (typeof git !== 'function' || typeof parseDiff !== 'function') {
    throw new Error('createReviewUntrackedDiff requires { git, parseDiff } functions');
  }

  // The ONE listing spawn. 32 MB maxBuffer matches lib/review-tree-scan.js's own
  // ls-files call so a large untracked tree is read in one shot.
  async function listUntracked(cwd) {
    const out = await git(cwd, ['ls-files', '-z', '--others', '--exclude-standard'], 32 * 1024 * 1024);
    return _filterLsFilesOthers(out);
  }

  // One untracked path → one row, or null. Bounded-concurrency workers
  // call this; results land in a per-index array so output order is the LISTING order,
  // not completion order.
  async function _diffOne(cwd, p, maxBytes) {
    let st;
    try {
      st = await fs.promises.lstat(path.join(cwd, p));
    } catch {
      return null; // expected: HANDLE — file vanished between listing and lstat
    }
    if (st.isFile() && st.size > maxBytes) {
      // Too-large row: no git spawn at all. `parseDiff` on a synthetic new-file
      // header gives the same `language` (detectLanguage) result the real row would
      // have, without needing git-utils.js's unexported detectLanguage.
      const synthetic = `diff --git a/${p} b/${p}\nnew file mode 100644\n`;
      const [row] = parseDiff(synthetic);
      return {
        path: p,
        oldPath: p,
        language: row ? row.language : 'plaintext',
        additions: 0,
        deletions: 0,
        hunks: [],
        isBinary: false,
        isNew: true,
        isDeleted: false,
        isRenamed: false,
        untracked: true,
        tooLarge: true,
        size: st.size,
      };
    }
    // --no-color --no-ext-diff --no-textconv so a repo's diff.external/diff.*
    // config can never run arbitrary code from a GET read path; --no-index implies
    // exit 1 on differences, and git-utils.js's git() resolves stdout on that.
    const out = await git(cwd, [
      'diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '-U5', '--', '/dev/null', p,
    ]);
    // Exit 1 is NOT success on its own — a directory or vanished path also exits 1
    // with EMPTY stdout. Only `diff --git ` output counts.
    if (!String(out || '').startsWith('diff --git ')) return null;
    const [row] = parseDiff(out);
    if (!row) return null;
    // The listed path is the authority — the header text mangles paths with spaces
    // (a trailing TAB) and would mis-key the client's per-path DOM ids.
    if (row.path !== p) row.path = row.oldPath = p;
    row.isNew = true;
    row.isRenamed = false;
    row.untracked = true;
    return row;
  }

  async function untrackedDiff(cwd, opts = {}) {
    const limit = Number.isFinite(opts.limit) ? Math.max(0, opts.limit) : MAX_UNTRACKED_DIFF_FILES;
    const maxBytes = Number.isFinite(opts.maxBytes) ? Math.max(0, opts.maxBytes) : MAX_UNTRACKED_DIFF_BYTES;
    const list = await listUntracked(cwd);
    const total = list.length;
    const omitted = Math.max(0, total - limit);
    const slice = list.slice(0, limit);
    const rows = new Array(slice.length).fill(null);
    let vanished = 0;
    let next = 0;
    async function worker() {
      while (next < slice.length) {
        const i = next++;
        let row = null;
        try {
          row = await _diffOne(cwd, slice[i], maxBytes);
        } catch {
          row = null; // expected: HANDLE — git() rejection (vanished/dir path), counted below
        }
        if (row) rows[i] = row;
        else vanished += 1;
      }
    }
    await Promise.all(Array.from({ length: Math.min(UNTRACKED_DIFF_CONCURRENCY, slice.length) }, worker));
    const files = rows.filter(Boolean);
    return { files, total, shown: files.length, omitted, vanished };
  }

  return {
    MAX_UNTRACKED_DIFF_FILES,
    MAX_UNTRACKED_DIFF_BYTES,
    listUntracked,
    untrackedDiff,
  };
}

// diffForBase, moved verbatim from api-reviews.js and extended with the untracked
// union. `gitUtils` and `runGitRead` are injected so api-reviews.js keeps its existing
// wiring; the per-file diff work itself runs in the worktree worker (server.js hands
// `runGitRead` a 60 s-timeout op dispatch).
//
// Resolve a COMPARE base sentinel to a unified diff (file list). Sentinels:
//   ''            working tree vs HEAD (unstaged only)
//   '--staged'    staged changes
//   '--uncommitted' (or 'HEAD')  all uncommitted = staged + unstaged
//   '--vs-main'   all branch work: working tree vs merge-base(main, HEAD)
//   <sha>         a single commit's parent..commit diff
function createDiffForBase({ gitUtils, runGitRead }) {
  return async function diffForBase(project, base) {
    // An option-shaped or otherwise invalid base is refused here (HTTP 400 at the route);
    // git-utils resolves any ref that passes before git sees it.
    assertReviewBase(base);
    let tracked;
    if (base === '--staged') tracked = await gitUtils.getStagedDiff(project);
    else if (base === '--uncommitted' || base === 'HEAD') tracked = await gitUtils.getDiffVsRef(project, 'HEAD');
    else if (base === '--vs-main') {
      const response = await runGitRead('getDefaultReviewBase', { cwd: project });
      const def = response.reviewBase;
      tracked = await gitUtils.getDiffVsRef(project, def.kind === 'vs-main' ? def.mergeBase : 'HEAD');
    } else tracked = await gitUtils.getFullDiff(project, base || undefined);

    // Only the working-tree-family scopes gain untracked rows; --staged and a
    // single commit SHA return exactly what they return today (untracked: null).
    if (base !== '' && base !== '--uncommitted' && base !== 'HEAD' && base !== '--vs-main') {
      return { files: tracked, untracked: null };
    }
    try {
      const u = await runGitRead('untrackedDiff', { cwd: project });
      const trackedPaths = new Set((Array.isArray(tracked) ? tracked : []).map((f) => String(f.path || '')));
      let shadowed = 0;
      const kept = [];
      for (const row of u.files || []) {
        // A tracked row for the same path wins (e.g. `git rm --cached x` leaves a
        // staged deletion + an untracked x); the client keys DOM ids by path, so the
        // union must keep paths unique.
        if (trackedPaths.has(String(row.path))) { shadowed += 1; continue; }
        kept.push(row);
      }
      return {
        files: [...tracked, ...kept],
        untracked: { total: u.total, shown: kept.length, omitted: u.omitted, vanished: u.vanished, shadowed },
      };
    } catch {
      // A listing failure (e.g. 32 MB buffer overflow on a pathological
      // untracked tree) must never 500 the whole diff route — degrade to tracked-only.
      return { files: tracked, untracked: { total: 0, shown: 0, omitted: 0, vanished: 0, shadowed: 0, error: 'list_failed' } };
    }
  };
}

module.exports = { createReviewUntrackedDiff, createDiffForBase };
