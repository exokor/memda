'use strict';

// Review Hub repo registry. Replaces the old
// server.js transcript-walk cache: the mirror is loaded from the DB once at
// construction, snapshot() is synchronous and never spawns a process, and
// discover()/refresh() are the only paths that ever touch git or the
// session-file feed.

const path = require('path');
const os = require('os');
const fs = require('fs');
const { admitReviewRepo, defaultAdmissionEnv } = require('./review-repo-admission');
const { getDefaultWatchClient } = require('./watch-worker-client');

const DEFAULT_CONCURRENCY = 4;

function _mapBounded(items, concurrency, mapper) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let next = 0;
  async function worker() {
    for (;;) {
      const idx = next++;
      if (idx >= items.length) return;
      await mapper(items[idx], idx);
    }
  }
  return Promise.all(Array.from({ length: limit }, worker));
}

// Several session-feed entries (a repo root + its subdirs) can admit
// to the SAME toplevel path within one discover() pass — merge their sessions instead of
// letting the last one processed win. Dedupe by session id, newest first.
function _mergeSessions(entries) {
  const byId = new Map();
  for (const entry of entries) {
    for (const s of entry.sessions || []) {
      if (s && s.id != null) byId.set(s.id, s);
    }
  }
  const merged = [...byId.values()];
  merged.sort((a, b) => new Date(b.fileModifiedAt || b.modifiedAt || 0) - new Date(a.fileModifiedAt || a.modifiedAt || 0));
  return merged;
}

function _parseStatusJson(row) {
  if (!row || !row.status_json) return {};
  try {
    const parsed = JSON.parse(row.status_json);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; /* expected: a hand-edited or corrupt status_json degrades to defaults, not a crash */
  }
}

// A card is a pure
// function of the mirror row's identity — path, status_at, and the length of status_json — so an
// unchanged row must not re-parse its status_json on every snapshot() (expensive on a large
// store). The key is exactly that identity: a refresh stores a new status_at (and usually
// a new length), which is the only way the answer can change.
//
// The memo rule lives here at file scope, not inside `createReviewRepoRegistry`: the registry
// factory owns tick/refresh/discover orchestration, and this is a self-contained cache whose only
// inputs are the row and the Map (the function-size budget for the factory is a ratchet).
function _cardKey(row) {
  // sessions/last_session_at change without status_at (discover() Phase 3), so they key the card too.
  return `${row.path}\0${row.status_at}\0${String(row.status_json || '').length}\0${row.last_session_at || ''}\0${(row.sessions || []).length}`;
}

// The card for ONE mirror row. Pure — no registry state, no I/O.
function _buildCard(row) {
  const status = _parseStatusJson(row);
  return {
    path: row.path,
    name: path.basename(row.path),
    kind: row.kind,
    repoRoot: row.repo_root || row.path,
    branch: status.branch || '',
    // The v2 status's `changed`/`files` replace the old diff-stat fileCount/files —
    // `status.fileCount` fallback covers a mirror row loaded from an older status_json
    // shape until the sweep/watcher refreshes it.
    // fileCount = tracked changed + untracked. An old status_json without
    // `untracked` reads as 0, so the fallback keeps working unchanged.
    fileCount: (Number(status.changed ?? status.fileCount) || 0) + (Number(status.untracked) || 0),
    untracked: Number(status.untracked) || 0,
    files: Array.isArray(status.files) ? status.files : [],
    upstream: status.upstream || '',
    // An unmeasured ahead/behind stays null — the
    // card then renders no ↑↓ rather than a fabricated 0.
    ahead: Number.isInteger(status.ahead) && status.ahead >= 0 ? status.ahead : null,
    behind: Number.isInteger(status.behind) && status.behind >= 0 ? status.behind : null,
    sessions: row.sessions || [],
    lastSessionAt: row.last_session_at || '',
    statusAt: Number(row.status_at) || 0,
    source: row.source || 'sessions',
    pinned: false,
  };
}

// The row's card, from `memo` when this (path, status_at, status_json length) was seen before.
function _memoCard(memo, row) {
  const key = _cardKey(row);
  const memoized = memo.get(key);
  if (memoized !== undefined) return memoized;
  const card = _buildCard(row);
  memo.set(key, card);
  return card;
}

// Reconciles the memo with the rows the mirror currently holds, on each snapshot(): a path the
// mirror no longer has is dropped, and so is a row that moved to a new status. A long-lived
// process therefore keeps at most one entry per live row, instead of one per row it has ever seen.
function _pruneCardMemo(memo, rows) {
  if (!memo.size) return;
  const live = new Set(rows.map(_cardKey));
  for (const key of memo.keys()) {
    if (!live.has(key)) memo.delete(key);
  }
}

// One snapshot's card list, from `memo`: prune it to the rows the mirror holds right now, then map
// the rows this snapshot serves (auto:false hides — but does NOT delete — session-sourced rows)
// to their cards. File scope for the same reason as the helpers above.
function _snapshotCards(memo, rows, autoEnabled) {
  _pruneCardMemo(memo, rows);
  return rows.filter((row) => autoEnabled || row.source !== 'sessions').map((row) => _memoCard(memo, row));
}

function createReviewRepoRegistry({ db, gitRead, sessionFeed, readSources, broadcast, now = Date.now }, opts = {}) {
  if (!db) throw new Error('createReviewRepoRegistry requires db');
  if (typeof sessionFeed !== 'function') throw new Error('createReviewRepoRegistry requires sessionFeed()');

  const concurrency = Math.max(1, Number(opts.concurrency) || DEFAULT_CONCURRENCY);
  // Test-only seam: production never passes this, so defaultAdmissionEnv()'s real
  // home/tmpRoots/scratchRoot always apply unchanged. A test that needs discover() to admit
  // fixture repos living under a mkdtemp (necessarily under the real os.tmpdir(), which
  // defaultAdmissionEnv() always rejects as 'temp') can override just the fields it needs —
  // same pattern the admission corpus suite already uses for direct admitReviewRepo() calls.
  const admissionEnvOverrides = (opts && typeof opts.admissionEnv === 'object' && opts.admissionEnv) || null;
  let sources = { auto: true, roots: [], hidden: [] };
  if (typeof readSources === 'function') {
    try {
      const patch = readSources();
      if (patch && typeof patch === 'object') sources = { ...sources, ...patch };
    } catch { /* expected: readSources is a best-effort default provider */ }
  }

  // defaultAdmissionEnv() is now truly pure and never calls fs — os.tmpdir()
  // is a symlink on macOS (/var/folders/... -> /private/var/folders/...), so the REAL rejected
  // root is its realpath, not the raw string. Resolved once here (async, cached in this
  // promise) rather than synchronously per admission — kicked off at construction so it's
  // almost certainly already settled by the time the first discover() awaits it.
  const _tmpdirRealpath = fs.promises.realpath(os.tmpdir()).catch(() => null /* expected: os.tmpdir may not resolve in a locked-down sandbox, degrading to no extra resolved tmp root */);

  const mirror = new Map(); // realpath -> row (snake_case DB shape) + sessions[]
  let generatedAt = 0;
  let stale = false;
  let refreshing = false;
  let lastRejected = [];
  let discoverInFlight = null;
  const refreshInFlight = new Map(); // path -> Promise
  // Set by close(). In-flight work (an awaited discover()/refresh() pass) keeps running
  // to completion, but every point that would otherwise ARM new work after close() checks
  // this first — no new watcher, no coalesced rerun, no new debounce timer.
  let closed = false;

  function _loadMirror() {
    let rows = [];
    try {
      rows = db.listReviewRepos ? db.listReviewRepos() : [];
    } catch (error) {
      console.warn('[review-registry] listReviewRepos failed at construction:', error && error.message || error);
      rows = []; /* REPORT: construction must not throw — an empty mirror self-heals on the next discover() */
    }
    for (const row of rows) {
      if (!row || !row.admitted) continue;
      mirror.set(row.path, { ...row, sessions: [] });
    }
  }
  _loadMirror();

  const cardMemo = new Map(); // Card cache — the memo rule (_cardKey/_memoCard/_snapshotCards) is file-scope

  // Setting auto:false hides — but does NOT delete — rows the session feed
  // previously admitted. `_runDiscover` below leaves those DB rows and mirror entries
  // alone while auto is off (so a later re-enable doesn't need a rescan); snapshot() is
  // the one place that actually excludes them from what the client sees.
  function snapshot() {
    const autoEnabled = sources.auto !== false;
    const allRows = [...mirror.values()];
    const projects = _snapshotCards(cardMemo, allRows, autoEnabled);
    projects.sort((a, b) => new Date(b.lastSessionAt || 0) - new Date(a.lastSessionAt || 0));
    const bySource = { sessions: 0, root: 0, worktree: 0 };
    for (const p of projects) {
      if (p.source === 'root') bySource.root += 1;
      else if (p.source === 'worktree') bySource.worktree += 1;
      else bySource.sessions += 1;
    }
    const configuredRoots = Array.isArray(sources.roots) ? sources.roots : [];
    const rootsWithCounts = configuredRoots.map((rootPath) => ({
      path: rootPath,
      repos: projects.filter((p) => p.path === rootPath || p.path.startsWith(rootPath.endsWith(path.sep) ? rootPath : rootPath + path.sep)).length,
    }));
    const hiddenPaths = Array.isArray(sources.hidden) ? sources.hidden : [];
    return {
      projects,
      generatedAt,
      refreshing,
      stale,
      sources: {
        auto: autoEnabled,
        roots: rootsWithCounts,
        hidden: hiddenPaths.length,
        // Additive field beyond the spec's { hidden: number } shape — the Manage sources
        // panel needs the actual paths to render an Unhide list, not just a count.
        hiddenPaths,
        rejected: lastRejected,
        fromSessions: bySource.sessions,
        fromRoots: bySource.root,
        fromWorktrees: bySource.worktree,
      },
    };
  }

  // Review Hub tree endpoint: the tree route needs the "changed" overlay
  // (dots) without reaching into mirror rows itself. `_refreshOne` only persists the numstat
  // `files` list into status_json (not statusV2's raw per-path `entries` — those never
  // survive into the stored JSON), so that's the source here too: every path in it is a
  // changed TRACKED file. Returns `{}` for an unknown project rather than throwing so a route
  // can call this unconditionally.
  function statusEntries(project) {
    const row = mirror.get(project);
    if (!row) return {};
    const status = _parseStatusJson(row);
    const files = Array.isArray(status.files) ? status.files : [];
    const out = {};
    for (const f of files) { if (f && f.path) out[f.path] = 'M'; }
    return out;
  }

  // Resolves admission for one candidate cwd. The realpath resolution moved
  // here from the (now-pure) admission module — `fs.promises.realpath` (async, off the sync
  // main-thread-lint's radar) resolved BEFORE calling admitReviewRepo, then injected as a
  // trivial `() => resolved` closure. Spawns at most one git probe (via gitRead('repoFacts'))
  // and only when the pure sync checks in admitReviewRepo didn't already reject the path for
  // a non-git reason.
  // A REJECTED gitRead('repoFacts') call (worker restart, a lane timeout)
  // used to silently degrade to `{ toplevel: null }`, which admitReviewRepo then reads as a
  // normal 'not-git' answer — indistinguishable from the candidate genuinely not being a git
  // repo. That's wrong: a previously-admitted row must survive a transient worker hiccup, not
  // get upserted admitted=0 and then deleted by the sweep below. Returning reason
  // 'inconclusive' here lets the caller (_runDiscover) treat the candidate as "produced" this
  // pass (preserve, don't touch) instead of "genuinely rejected" (upsert admitted=0, eligible
  // for deletion) — see the `preservedPaths` handling below. 'inconclusive' is NEVER persisted
  // as a reject_reason (the caller never calls upsertReviewRepo for it).
  async function _admitCandidate(candidatePath, envBase) {
    let resolved;
    try {
      resolved = await fs.promises.realpath(candidatePath);
    } catch {
      resolved = null; /* expected: missing/unreadable path is a normal admission answer ('missing') */
    }
    const env = { ...envBase, realpath: () => resolved };
    const probe = admitReviewRepo(candidatePath, { ...env, gitFacts: () => undefined });
    if (!probe.ok && probe.reason !== 'not-git') return probe;
    const cwd = resolved || candidatePath;
    let facts;
    try {
      facts = await gitRead('repoFacts', { cwd });
    } catch (error) {
      return { ok: false, reason: 'inconclusive', resolved: cwd, error: error && error.message || String(error) };
    }
    const final = admitReviewRepo(candidatePath, { ...env, gitFacts: () => facts });
    // `admitReviewRepo` doesn't carry commonDir through (it only needs it to classify
    // primary vs worktree) — stash it here so the row built below can persist it into
    // status_json.commonDir, the only place the watcher can later find refs/ for this repo.
    if (final.ok) final.commonDir = facts.commonDir || null;
    return final;
  }

  // Feed (b) roots — a bounded depth-2 fs walk (workers/worktree-worker.js
  // `scanRoots`, fs-only, no git) per configured root, then admitted through the same
  // _admitCandidate() pipeline as everything else so a root candidate gets the identical
  // home/tmp/dependency-dir/hidden checks a session cwd would.
  // Returns `{ candidates, ok }` — a failed scan (worker restart, a slow
  // pass hitting its own timeout under load) must NOT be indistinguishable from "this root
  // legitimately produced zero candidates", because the deletion sweep below uses exactly
  // that distinction to decide whether root-sourced rows are still safe to drop.
  async function _scanRootCandidates(roots) {
    if (!roots.length) return { candidates: [], ok: true };
    try {
      const result = await gitRead('scanRoots', { roots, depth: 2 });
      return { candidates: Array.isArray(result && result.candidates) ? result.candidates : [], ok: true };
    } catch (error) {
      console.warn('[review-registry] scanRoots failed:', error && error.message || error);
      return { candidates: [], ok: false }; /* REPORT: the deletion sweep skips root rows this pass instead of treating the failure as "no roots found" */
    }
  }

  // Feed (c) worktrees — `git worktree list --porcelain` from each primary
  // admitted so far this pass (by any feed), admitting every linked (non-main) worktree path
  // through the same pipeline so it gets its own row/watchers like any other candidate.
  // Also returns `failedPrimaries` — a primary whose OWN listWorktrees call
  // failed (worker restart, timeout) must not have its already-mirrored worktree rows deleted
  // just because this pass produced zero candidates for it; a primary that's simply not a
  // worktree parent (the common case) is NOT in this set, since it genuinely has none.
  async function _worktreeCandidates(primaryPaths) {
    const candidates = [];
    const failedPrimaries = new Set();
    await _mapBounded(primaryPaths, concurrency, async (primaryPath) => {
      let result;
      try {
        result = await gitRead('listWorktrees', { cwd: primaryPath });
      } catch {
        result = null;
        failedPrimaries.add(primaryPath); /* REPORT: this primary's worktree rows are preserved this pass, not deleted */
      }
      const worktrees = Array.isArray(result && result.worktrees) ? result.worktrees : [];
      for (const wt of worktrees) {
        if (!wt || !wt.path || wt.isMain) continue;
        candidates.push(wt.path);
      }
    });
    return { candidates, failedPrimaries };
  }

  async function _runDiscover(reason) {
    refreshing = true;
    try {
      const autoEnabled = sources.auto !== false;
      const feed = autoEnabled ? await sessionFeed() : { entries: [], stale: false };
      const sessionEntries = Array.isArray(feed && feed.entries) ? feed.entries : [];
      const feedStale = !!(feed && feed.stale);
      const baseEnv = defaultAdmissionEnv();
      const resolvedTmpdir = await _tmpdirRealpath;
      const tmpRoots = resolvedTmpdir ? [...new Set([...baseEnv.tmpRoots, resolvedTmpdir])] : baseEnv.tmpRoots;
      const envBase = { ...baseEnv, tmpRoots, hidden: new Set(sources.hidden || []), ...(admissionEnvOverrides || {}) };
      const rejectedCounts = new Map();
      const changedPaths = [];
      const nowIso = () => new Date(now()).toISOString();
      const SOURCE_RANK = { sessions: 0, root: 1, worktree: 2 };

      // Paths whose admission this pass came back 'inconclusive' (gitRead('repoFacts')
      // rejected — worker restart, a lane timeout) — preserved as-is (not upserted, not
      // deleted, not broadcast) rather than treated as a genuine rejection. Warned once per
      // discover pass, not once per candidate, so a worker-down pass that hits many
      // candidates doesn't spam the log.
      const preservedPaths = new Set();
      let warnedInconclusive = false;
      function _notePreserved(result) {
        if (result.resolved) preservedPaths.add(result.resolved);
        if (!warnedInconclusive) {
          warnedInconclusive = true;
          console.warn('[review-registry] repoFacts inconclusive this discover pass, preserving existing rows:', result.error || '');
        }
      }

      // Phase 1: admit every session-feed entry concurrently (bounded) without touching
      // db/mirror yet. A repo root and its subdirectories (e.g. ~/ws/example +
      // ~/ws/example/memda) can both admit to the SAME toplevel path within this one pass —
      // merging must happen after every admission is known, not as each concurrent one
      // completes, or whichever entry finishes last would silently overwrite the others'
      // sessions.
      const admittedHits = []; // { result, source, entry }
      const rejectedHits = []; // { result, cwd }
      await _mapBounded(sessionEntries, concurrency, async (entry) => {
        let result;
        try {
          result = await _admitCandidate(entry.cwd, envBase);
        } catch {
          result = { ok: false, reason: 'not-git' }; /* expected: any unexpected admission error degrades to a rejection, never a crash */
        }
        if (result.ok) admittedHits.push({ result, source: 'sessions', entry });
        else if (result.reason === 'inconclusive') _notePreserved(result);
        else rejectedHits.push({ result, cwd: entry.cwd });
      });

      // Feed (b): roots — every configured root runs regardless of `auto` (only the session
      // feed is gated by it).
      const configuredRoots = Array.isArray(sources.roots) ? sources.roots : [];
      const { candidates: rootCandidates, ok: rootScanOk } = await _scanRootCandidates(configuredRoots);
      await _mapBounded(rootCandidates, concurrency, async (candidatePath) => {
        let result;
        try {
          result = await _admitCandidate(candidatePath, envBase);
        } catch {
          result = { ok: false, reason: 'not-git' };
        }
        const entry = { cwd: candidatePath, mostRecent: '', sessions: [] };
        if (result.ok) admittedHits.push({ result, source: 'root', entry });
        else if (result.reason === 'inconclusive') _notePreserved(result);
        else rejectedHits.push({ result, cwd: candidatePath });
      });

      // Phase 2: group admitted hits by their resolved realpath. When the SAME
      // realpath is produced by more than one feed, the row's `source` prefers sessions over
      // root over worktree (SOURCE_RANK) — sessions carries real session data worth keeping.
      const grouped = new Map(); // realpath -> { result, source, entries: [] }
      for (const { result, source, entry } of admittedHits) {
        const g = grouped.get(result.realpath);
        if (!g) { grouped.set(result.realpath, { result, source, entries: [entry] }); continue; }
        g.entries.push(entry);
        if (SOURCE_RANK[source] < SOURCE_RANK[g.source]) g.source = source;
      }

      // Feed (c): worktrees — run `listWorktrees` against every PRIMARY admitted so far
      // (from sessions or roots), admitting each linked path through the same pipeline.
      const primaryPaths = [...grouped.entries()].filter(([, g]) => g.result.kind === 'primary').map(([key]) => key);
      const { candidates: worktreeCandidates, failedPrimaries } = await _worktreeCandidates(primaryPaths);
      await _mapBounded(worktreeCandidates, concurrency, async (candidatePath) => {
        let result;
        try {
          result = await _admitCandidate(candidatePath, envBase);
        } catch {
          result = { ok: false, reason: 'not-git' };
        }
        if (result.ok) {
          const g = grouped.get(result.realpath);
          if (!g) grouped.set(result.realpath, { result, source: 'worktree', entries: [{ cwd: candidatePath, mostRecent: '', sessions: [] }] });
          // else: already produced by a higher-ranked feed — keep it as-is.
        } else if (result.reason === 'inconclusive') {
          _notePreserved(result);
        } else {
          rejectedHits.push({ result, cwd: candidatePath });
        }
      });

      // Phase 3: upsert/mirror once per unique path — sequential, not concurrent, so there is
      // no write race.
      for (const [realpath, { result, source, entries: groupEntries }] of grouped) {
        const existing = mirror.get(realpath);
        const mostRecent = groupEntries.reduce((max, e) => {
          const v = e.mostRecent || '';
          if (!v) return max;
          return !max || new Date(v) > new Date(max) ? v : max;
        }, '') || existing?.last_session_at || '';
        // The commonDir is admission-time-stable (it never changes for a given repo), so
        // it's merged into whatever status fields already exist rather than clobbering them
        // — the watcher/sweep below is what keeps branch/ahead/behind/changed current.
        const existingStatus = _parseStatusJson(existing);
        const commonDir = result.commonDir || existingStatus.commonDir || result.gitDir || '';
        const row = {
          path: realpath,
          kind: result.kind,
          repo_root: result.repoRoot,
          git_dir: result.gitDir || '',
          source,
          admitted: 1,
          reject_reason: '',
          first_seen: existing?.first_seen || nowIso(),
          last_seen: nowIso(),
          last_session_at: mostRecent,
          status_key: existing?.status_key || '',
          status_json: JSON.stringify({ ...existingStatus, commonDir }),
          status_at: existing?.status_at || 0,
        };
        try {
          // `upsertReviewRepo` is now a DB-owner mutation action (db.js) that returns a
          // promise when routed through db-owner-client — await it, same as the sequential
          // (not concurrent) write ordering this loop already documents above.
          await db.upsertReviewRepo(row);
        } catch (error) {
          console.warn('[review-registry] upsertReviewRepo failed:', error && error.message || error);
          continue; /* REPORT: skip this candidate's mirror update if the write failed — next discover() retries */
        }
        mirror.set(row.path, { ...row, sessions: _mergeSessions(groupEntries) });
        _watchRepo(row.path, row);
        changedPaths.push(row.path);
      }

      for (const { result, cwd } of rejectedHits) {
        rejectedCounts.set(result.reason, (rejectedCounts.get(result.reason) || 0) + 1);
        try {
          await db.upsertReviewRepo({
            path: cwd,
            kind: 'primary',
            repo_root: cwd,
            git_dir: '',
            source: 'sessions',
            admitted: 0,
            reject_reason: result.reason,
            first_seen: mirror.get(cwd)?.first_seen || nowIso(),
            last_seen: nowIso(),
            last_session_at: '',
            status_key: '',
            status_json: '{}',
            status_at: 0,
          });
        } catch (error) {
          console.warn('[review-registry] upsertReviewRepo (rejected) failed:', error && error.message || error);
          /* REPORT: a rejection row is a nice-to-have audit trail, not required for correctness */
        }
      }

      // Decision: a row that no feed produced this pass gets deleted —
      // UNLESS it's a 'sessions'-sourced row and auto is currently off, in which case it's
      // preserved (just excluded from snapshot()) so re-enabling auto doesn't need a rescan.
      // This is what makes "removing a root drops its rows unless also reachable from
      // sessions" and "hide deletes the row" true in one place.
      //
      // A row must also survive when the FEED that would have reproduced
      // it simply failed to run this pass (worker restart, a timeout under load) — otherwise
      // one transient scanRoots/listWorktrees failure deletes every root-sourced row (or
      // every worktree of the affected primary) and broadcasts their removal, only for the
      // next pass to re-upsert them all. `!rootScanOk` means "the root feed didn't actually
      // run", not "it found nothing" — every 'root' row is preserved in that case. A
      // 'worktree' row is preserved when ITS OWN primary's listWorktrees call failed
      // (`failedPrimaries`), not just because listWorktrees ran fine elsewhere.
      const producedPaths = new Set(grouped.keys());
      // `preservedPaths` holds the CANDIDATE cwd's own realpath, not
      // necessarily a mirror key — the common case is a session cwd that's a SUBDIR of an
      // admitted toplevel (e.g. ~/ws/example/memda when the mirror row's key is ~/ws/example).
      // A bare `preservedPaths.has(existingPath)` only matches when the preserved path IS
      // the toplevel itself, so it missed every subdir case. A toplevel row counts as
      // preserved when any preserved path equals it OR is nested under it.
      function _isPreserved(existingPath) {
        for (const p of preservedPaths) {
          if (p === existingPath || p.startsWith(existingPath.endsWith(path.sep) ? existingPath : existingPath + path.sep)) return true;
        }
        return false;
      }
      const toDelete = [];
      for (const [existingPath, existingRow] of mirror) {
        if (producedPaths.has(existingPath)) continue;
        // A path this pass could only get an 'inconclusive' admission answer for is
        // preserved untouched — never upserted, never deleted, never unwatched/broadcast.
        if (_isPreserved(existingPath)) continue;
        if (!autoEnabled && existingRow.source === 'sessions') continue;
        if (!rootScanOk && existingRow.source === 'root') continue;
        if (existingRow.source === 'worktree' && failedPrimaries.has(existingRow.repo_root)) continue;
        toDelete.push(existingPath);
      }
      for (const deadPath of toDelete) {
        try {
          await db.deleteReviewRepo(deadPath);
        } catch (error) {
          console.warn('[review-registry] deleteReviewRepo failed:', error && error.message || error);
          continue; /* REPORT: leave the stale row for the next discover() pass to retry */
        }
        mirror.delete(deadPath);
        _unwatchRepo(deadPath);
        changedPaths.push(deadPath);
      }

      lastRejected = [...rejectedCounts.entries()].map(([rejectReason, count]) => ({ reason: rejectReason, count }));

      // Fill git status for every admitted/changed repo BEFORE the final broadcast, so a
      // fresh boot snapshot already carries fileCount/branch instead of showing 0 for
      // everything until a client happens to click Refresh. `refreshing` stays true across
      // both this admission phase and this status-fill phase.
      const toRefresh = changedPaths.filter((p) => mirror.has(p));
      if (toRefresh.length) {
        await _mapBounded(toRefresh, concurrency, (p) => _refreshOne(p));
      }

      generatedAt = now();
      stale = feedStale;
      // A pass that admitted/removed/re-statused nothing is a
      // no-op and is NOT broadcast — an empty `changed` makes every open Review Hub refetch
      // tracked-projects. Only the client's own Refresh broadcasts an empty list.
      if (typeof broadcast === 'function' && changedPaths.length > 0) {
        try { broadcast(changedPaths, generatedAt); } catch { /* expected: a broadcast transport failure must not fail discover() */ }
      }
      return { changed: changedPaths, rejected: lastRejected, reason };
    } finally {
      refreshing = false;
    }
  }

  // A discover() call arriving while one is already in flight used to just
  // return the SAME promise — a second caller whose whole point was "I just changed
  // `sources`, go re-scan" got back a promise that resolved with the FIRST pass's (stale)
  // result, and their sources change silently waited for some unrelated future trigger.
  // Coalescing fix: a call that arrives mid-flight sets `discoverRerunReason` and gets back
  // a promise for exactly ONE follow-up pass, queued to start the instant the in-flight one
  // finishes — N calls arriving during the same in-flight pass collapse into that one rerun
  // (their promises all resolve to the SAME rerun), not N reruns. The rerun's `_runDiscover`
  // call reads `sources` at the time it actually STARTS (after the in-flight pass finished),
  // so it always reflects the most recent setSources(), not whatever it was when any of the
  // mid-flight callers called discover().
  let discoverRerunReason = null;
  let discoverRerunWaiters = null; // [{resolve, reject}] for callers coalesced into the next rerun

  function _startDiscoverPass(reason) {
    discoverInFlight = _runDiscover(reason).then((result) => {
      discoverInFlight = null;
      _maybeRunCoalescedDiscover();
      return result;
    }, (error) => {
      discoverInFlight = null;
      _maybeRunCoalescedDiscover();
      throw error;
    });
    return discoverInFlight;
  }

  function _maybeRunCoalescedDiscover() {
    // close() during an awaited discover() must not let a queued rerun actually START
    // once that pass finishes — but any caller already coalesced into it still needs its
    // promise settled (a benign no-op result), not left hanging forever.
    if (closed) {
      if (discoverRerunReason !== null) {
        const waiters = discoverRerunWaiters;
        discoverRerunReason = null;
        discoverRerunWaiters = null;
        for (const waiter of waiters) waiter.resolve({ changed: [], rejected: lastRejected, reason: 'closed' });
      }
      return;
    }
    if (discoverRerunReason === null) return;
    const reason = discoverRerunReason;
    const waiters = discoverRerunWaiters;
    discoverRerunReason = null;
    discoverRerunWaiters = null;
    const rerun = _startDiscoverPass(reason);
    for (const waiter of waiters) rerun.then(waiter.resolve, waiter.reject);
  }

  function discover({ reason } = {}) {
    // A discover called AFTER close must not start a new pass — close already
    // tore down watchers/timers, and starting fresh work here would resurrect them.
    if (closed) return Promise.resolve({ changed: [], rejected: lastRejected, reason: 'closed' });
    if (discoverInFlight) {
      discoverRerunReason = reason || discoverRerunReason || '';
      if (!discoverRerunWaiters) discoverRerunWaiters = [];
      return new Promise((resolve, reject) => { discoverRerunWaiters.push({ resolve, reject }); });
    }
    return _startDiscoverPass(reason || '');
  }

  // --- status_key cache + git-dir watcher + numstat-only-when-dirty -----------------
  // Injectable seams (tests-integration/review-registry-watch.test.js uses fake timers, not
  // sleeps): opts.watch defaults to the process-wide watch client (the
  // git-dir watches churn with ephemeral land-* worktrees, so their open/close must not block the
  // main loop on libuv's FSEvents semaphore), opts.setIntervalFn to setInterval,
  // opts.setTimeoutFn to setTimeout. `now` is already injectable (constructor arg).
  const watchFn = typeof opts.watch === 'function' ? opts.watch : getDefaultWatchClient().watch;
  const setIntervalFn = typeof opts.setIntervalFn === 'function' ? opts.setIntervalFn : setInterval;
  const clearIntervalFn = typeof opts.clearIntervalFn === 'function' ? opts.clearIntervalFn : clearInterval;
  const setTimeoutFn = typeof opts.setTimeoutFn === 'function' ? opts.setTimeoutFn : setTimeout;
  const clearTimeoutFn = typeof opts.clearTimeoutFn === 'function' ? opts.clearTimeoutFn : clearTimeout;
  const sweepIntervalMs = Math.max(1000, Number(opts.sweepIntervalMs) || 60000);
  const watchDebounceMs = Math.max(0, Number(opts.watchDebounceMs) || 500);

  const watchedDirs = new Map(); // dir -> { watcher, repoPaths: Set<path> }
  // ONE pending set + ONE debounce timer + at most ONE watch pass in flight.
  // A single fs.watch event on a commonDir shared by a whole repo's linked worktrees fans out
  // to every path registered under that dir (see _watchDir below) — a per-path debounce timer
  // made that N separate refresh() passes, each fanning out its own _mapBounded(4) statusV2
  // spawns at once (observed: a burst of hundreds of spawns in one second, which
  // starved the serial git lane). Signalled paths now accumulate here and are drained by
  // exactly one bounded pass.
  let watchPending = new Set(); // paths signalled since the last pass started
  let watchTimer = null;
  let watchPassRunning = null; // Promise | null
  const warnedWatchDirs = new Set(); // report a broken fs.watch dir once, not on every discover/sweep pass

  // status_key = `${indexMtimeMs}:${indexSize}:${HEADcontent}:${refsDirMtimeMs}:
  // ${fetchHeadMtimeMs}:${packedRefsMtimeMs}:${origHeadMtimeMs}`.
  // The refs/ dir's own mtime does NOT change when `git fetch` writes a NESTED file
  // (refs/remotes/origin/<branch>) or `.git/FETCH_HEAD` — so ahead/behind went stale until
  // an unrelated index/HEAD change. FETCH_HEAD + packed-refs (gc/pack-refs moves loose refs
  // there) + ORIG_HEAD are added so a fetch/gc alone changes the key. Pure fs.promises
  // reads, never a spawn — this is what lets refresh()/the sweep decide "nothing changed"
  // for the common case without paying for a git process.
  async function _computeStatusKey(row) {
    const status = _parseStatusJson(row);
    const gitDir = row.git_dir || '';
    const commonDir = status.commonDir || gitDir;
    let indexMtimeMs = 0;
    let indexSize = 0;
    let headContent = '';
    let refsDirMtimeMs = 0;
    let fetchHeadMtimeMs = 0;
    let packedRefsMtimeMs = 0;
    let origHeadMtimeMs = 0;
    if (gitDir) {
      try {
        const st = await fs.promises.stat(path.join(gitDir, 'index'));
        indexMtimeMs = st.mtimeMs;
        indexSize = st.size;
      } catch { /* expected: index absent transiently (fresh repo, mid git-op) — key degrades to 0 */ }
      try {
        headContent = (await fs.promises.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
      } catch { /* expected: same */ }
      try {
        origHeadMtimeMs = (await fs.promises.stat(path.join(gitDir, 'ORIG_HEAD'))).mtimeMs;
      } catch { /* expected: ORIG_HEAD only exists after a reset/rebase/merge that set it */ }
    }
    if (commonDir) {
      try {
        refsDirMtimeMs = (await fs.promises.stat(path.join(commonDir, 'refs'))).mtimeMs;
      } catch { /* expected: refs dir missing transiently */ }
      try {
        fetchHeadMtimeMs = (await fs.promises.stat(path.join(commonDir, 'FETCH_HEAD'))).mtimeMs;
      } catch { /* expected: FETCH_HEAD only exists after a fetch/pull has run at least once */ }
      try {
        packedRefsMtimeMs = (await fs.promises.stat(path.join(commonDir, 'packed-refs'))).mtimeMs;
      } catch { /* expected: packed-refs only exists after gc/pack-refs has run */ }
    }
    return `${indexMtimeMs}:${indexSize}:${headContent}:${refsDirMtimeMs}:${fetchHeadMtimeMs}:${packedRefsMtimeMs}:${origHeadMtimeMs}`;
  }

  // Every signalled path joins ONE shared pending set behind ONE debounce timer.
  // A path arriving while the timer is armed, or while a pass is already draining the set,
  // just joins whichever of the two comes next — never a second timer, never a second pass.
  function _scheduleWatchRefresh(repoPath) {
    if (closed) return; // don't arm a new debounce timer after close()
    watchPending.add(repoPath);
    if (watchTimer || watchPassRunning) return; // joins the armed timer or the next pass
    watchTimer = setTimeoutFn(_runWatchPass, watchDebounceMs);
    if (watchTimer && typeof watchTimer.unref === 'function') watchTimer.unref();
  }

  async function _runWatchPass() {
    watchTimer = null;
    const projects = [...watchPending];
    watchPending = new Set();
    watchPassRunning = refresh({ projects, reason: 'watch' })
      .catch((error) => console.warn('[review-registry] watch refresh failed:', error && error.message || error))
      .finally(() => {
        watchPassRunning = null;
        // A path signalled WHILE this pass ran is served by exactly one follow-up pass. Re-arm
        // through the SAME debounce path (not a direct _runWatchPass() call) so the follow-up
        // still honours `closed` and still coalesces any events that land while it waits. No
        // recursion: this only ever schedules, it never runs the pass itself.
        if (watchPending.size && !closed) _scheduleWatchRefresh([...watchPending][0]);
      });
  }

  function _watchDir(dir, repoPath) {
    if (!dir) return;
    const entry = watchedDirs.get(dir);
    if (entry) { entry.repoPaths.add(repoPath); return; }
    const next = { watcher: null, repoPaths: new Set([repoPath]) };
    watchedDirs.set(dir, next);
    try {
      next.watcher = watchFn(dir, { persistent: false }, () => {
        for (const p of next.repoPaths) _scheduleWatchRefresh(p);
      });
      // A synchronous try/catch is NOT an 'error' listener.
      // On macOS libuv broadcasts one FSEventStreamStart failure (UV_EMFILE) to EVERY
      // directory watcher in the loop (src/unix/fsevents.c), asynchronously — so without
      // this listener the EventEmitter throws and the whole CTM process exits (observed:
      // "EMFILE: too many open files, watch" shortly after a dev restart).
      next.watcher.on('error', (error) => {
        // REPORT once per dir; the next discover() pass (boot, a new transcript, or the client
        // Refresh) re-watches it via _watchRepo. Until then the 60 s sweep keeps status correct.
        // No timer and no immediate re-attach: a re-attach rebuilds the one shared FSEvents
        // stream, which would just re-fail every handle.
        if (watchedDirs.get(dir) === next) watchedDirs.delete(dir);
        try { next.watcher.close(); } catch { /* expected: an errored FSWatcher may throw on close */ }
        if (!warnedWatchDirs.has(dir)) {
          warnedWatchDirs.add(dir);
          // A missing/unwatchable dir now arrives HERE, not as the sync throw the
          // catch below still guards — same once-per-dir report, under the old sync-catch text.
          const label = error && error.syncAttach ? '[review-registry] watch failed' : '[review-registry] watch error';
          console.warn(label, dir, error && error.code);
        }
      });
    } catch (error) {
      // REPORT once per dir: the 60s sweep is the fallback for a dir this process can't
      // watch (e.g. an fs.watch fd/inotify-limit failure), not a hard failure.
      if (!warnedWatchDirs.has(dir)) {
        warnedWatchDirs.add(dir);
        console.warn('[review-registry] watch failed', dir, error && error.code);
      }
    }
  }

  // One watcher per unique gitDir, per unique commonDir/refs, and per
  // unique commonDir itself when it differs from gitDir — shared across worktrees of the
  // same primary repo, idempotent, safe to call on every admission/discover pass.
  //
  // For a linked worktree, gitDir is `.git/worktrees/<n>` (its own HEAD/index) while
  // commonDir is the PRIMARY's `.git` — FETCH_HEAD/packed-refs/the primary's own HEAD all
  // live directly in commonDir, not under commonDir/refs, so a worktree that only watched
  // gitDir + commonDir/refs would miss a `git fetch` or `git gc` run from the primary
  // checkout. For a primary repo gitDir === commonDir, so this is a no-op dedup, not a
  // second watcher.
  //
  // fs.watch here is deliberately non-recursive (no recursive:true). Empirically
  // verified on macOS (fixture: a second clone `git fetch`ing a brand-new remote branch,
  // which writes refs/remotes/origin/<new-branch> — see the fs.watch tests in
  // tests-integration/review-registry-watch.test.js): a non-recursive fs.watch(refs/) does
  // NOT report an event for that nested write at all — FSEvents did not surface it up to
  // the watched refs/ directory. So the refs/ watch here only ever catches an update to a
  // ref file living DIRECTLY in the watched dir (not one level down under refs/heads/ or
  // refs/remotes/<name>/); do NOT switch to recursive:true to fix this (out of scope, and
  // recursive watching has its own cost/portability tradeoffs). The signal this registry
  // ACTUALLY relies on for fetch/gc changes is the FETCH_HEAD/packed-refs/ORIG_HEAD mtimes
  // added to the status_key plus the 60s sweep recomputing that key for every
  // mirrored repo — the refs/ and commonDir watches above are a lower-latency nice-to-have
  // on top for the writes they DO catch (a same-level ref update, or any write directly
  // under commonDir itself), not the correctness backstop.
  function _watchRepo(repoPath, row) {
    if (closed) return; // a discover() pass still running after close() must not create a new watcher
    const status = _parseStatusJson(row);
    const gitDir = row.git_dir || '';
    const commonDir = status.commonDir || gitDir;
    if (gitDir) _watchDir(gitDir, repoPath);
    if (commonDir) _watchDir(path.join(commonDir, 'refs'), repoPath);
    if (commonDir && commonDir !== gitDir) _watchDir(commonDir, repoPath);
  }

  // A repo whose row is deleted (root removed, hidden, or no longer produced
  // by any feed) should stop being watched — otherwise a removed root's fs.watch handles
  // (and its debounce timer) leak for the life of the process. Drops repoPath from every
  // watched dir's set; closes and removes any dir left with no repos still watching it.
  function _unwatchRepo(repoPath) {
    for (const [dir, entry] of watchedDirs) {
      if (!entry.repoPaths.has(repoPath)) continue;
      entry.repoPaths.delete(repoPath);
      if (entry.repoPaths.size === 0) {
        try { entry.watcher && entry.watcher.close(); } catch { /* expected: watcher may already be closed/broken */ }
        watchedDirs.delete(dir);
      }
    }
    // There is no per-path timer to clear any more — just drop the path from the one
    // shared pending set so a not-yet-fired pass doesn't refresh a row that is gone.
    watchPending.delete(repoPath);
  }

  for (const [p, row] of mirror) _watchRepo(p, row);

  let sweepTimer = setIntervalFn(() => {
    refresh({ reason: 'sweep' }).catch((error) => {
      console.warn('[review-registry] sweep refresh failed:', error && error.message || error);
    });
  }, sweepIntervalMs);
  if (sweepTimer && typeof sweepTimer.unref === 'function') sweepTimer.unref();

  // Returns true only when it actually recomputed AND stored a new status (false on the
  // no-op path and when the row is missing) — refresh() uses this to
  // decide which paths, if any, are worth broadcasting.
  async function _refreshOne(repoPath, { force, warnState, workTree } = {}) {
    if (refreshInFlight.has(repoPath)) return refreshInFlight.get(repoPath);
    const promise = (async () => {
      const row = mirror.get(repoPath);
      if (!row) return false;
      const key = await _computeStatusKey(row);
      // The git-dir status_key carries no working-tree signal at all (measured,
      // an edit or a create never moves the index mtime/size). A `workTree` refresh
      // (only the server's 30 s live-session sweep passes it) therefore SKIPS this
      // short-circuit and always spawns statusV2; it then no-ops below on `wtSig` instead,
      // which DOES move on an edit/create. Every other caller keeps today's key-only gate.
      if (!workTree && !force && row.status_key && key === row.status_key) return false; // no-op, no spawn

      // statusV2 failing (worker restart, repo mid-delete/detached) — either the
      // gitRead() call REJECTS, or it RESOLVES with null/undefined (no `statusV2 &&` guard
      // left downstream, so touching `.changed` on a nullish value would throw a TypeError
      // inside this IIFE) — must NOT persist the freshly-computed `key`. That would make this
      // failed pass look current (the key reflects real on-disk state that changed, but the
      // stored status/branch/ahead/behind would still be stale), so the NEXT real change
      // would be needed before a retry ever fires again. Bail out before any write;
      // row.status_key stays whatever it was. Warned once per refresh pass (via
      // warnState, shared across all repos in that pass) rather than once per repo per tick,
      // so a worker-down pass across many admitted repos doesn't spam the log.
      let statusV2 = null;
      try {
        statusV2 = await gitRead('statusV2', { cwd: repoPath });
      } catch (error) {
        if (!warnState || !warnState.warned) {
          if (warnState) warnState.warned = true;
          console.warn('[review-registry] statusV2 failed for', repoPath, ':', error && error.message || error);
        }
        return false; /* REPORT: keep the previous status_key so the next pass retries instead of looking up to date */
      }
      if (!statusV2) {
        if (!warnState || !warnState.warned) {
          if (warnState) warnState.warned = true;
          console.warn('[review-registry] statusV2 resolved empty for', repoPath);
        }
        return false; /* REPORT: keep the previous status_key so the next pass retries instead of looking up to date */
      }

      const prevStatus = _parseStatusJson(row);
      // A workTree tick whose statusV2 signature is byte-identical to the stored one
      // is a true no-op — no numstat spawn, no DB write, no mirror update, no broadcast.
      // The git-dir `key` is recomputed and WILL be stored on the first pass (row.status_key
      // is empty then), so this only fires from the second identical tick on. Without
      // `statusV2.wtSig` (an older worker) the check never short-circuits, so behaviour is
      // just today's.
      if (workTree && !force && row.status_key && key === row.status_key && statusV2.wtSig && statusV2.wtSig === prevStatus.wtSig) return false;

      let files = prevStatus.files || [];
      // Numstat runs when there is ANY change (tracked or untracked), because the
      // untracked rows below must be merged onto the tracked rows, not replace them.
      if (Number(statusV2.changed) + Number(statusV2.untracked || 0) > 0) {
        try {
          const diffResult = await gitRead('getDefaultDiffStat', { cwd: repoPath });
          files = Array.isArray(diffResult?.diffStat?.files) ? diffResult.diffStat.files : [];
        } catch { /* expected: numstat is best-effort — untracked rows below still land */ }
      } else {
        files = [];
      }
      // Append a zero-line untracked row for each new path the numstat rows did not
      // already carry. The tracked row wins on a path collision.
      if (Array.isArray(statusV2.untrackedPaths) && statusV2.untrackedPaths.length) {
        const listed = new Set(files.map((f) => f && f.path));
        for (const p of statusV2.untrackedPaths) {
          if (!listed.has(p)) files.push({ path: p, additions: 0, deletions: 0, untracked: true });
        }
      }

      const statusObj = {
        branch: statusV2.branch,
        upstream: statusV2.upstream,
        // The upstream ahead/behind the review
        // card renders. A count the producer did not measure stays null (the card then draws no ↑↓),
        // never a fabricated 0 — matching _buildCard's own read-side rule.
        ahead: Number.isInteger(statusV2.ahead) && statusV2.ahead >= 0 ? statusV2.ahead : null,
        behind: Number.isInteger(statusV2.behind) && statusV2.behind >= 0 ? statusV2.behind : null,
        changed: Number(statusV2.changed) || 0,
        untracked: Number(statusV2.untracked) || 0,
        wtSig: statusV2.wtSig || '',
        staged: Number(statusV2.staged) || 0,
        unstaged: Number(statusV2.unstaged) || 0,
        files,
        commonDir: prevStatus.commonDir || row.git_dir || '',
      };
      const statusJson = JSON.stringify(statusObj);
      const statusAt = now();
      try {
        await db.updateReviewRepoStatus(repoPath, { status_key: key, status_json: statusJson, status_at: statusAt });
      } catch (error) {
        console.warn('[review-registry] updateReviewRepoStatus failed:', error && error.message || error);
        /* REPORT: mirror still updates below so snapshot() reflects the fresh counts this tick even if the write lags */
      }
      // Re-read the CURRENT mirror row rather than merging onto the `row` captured at
      // entry — a discover() Phase-3 `mirror.set` (sessions/last_session_at) can land while
      // the awaits above were in flight, and clobbering it with the stale entry-time `row`
      // would silently drop that update. If the row was deleted meanwhile (hide/sweep), there
      // is nothing left to merge status fields onto.
      const current = mirror.get(repoPath);
      if (!current) return false;
      mirror.set(repoPath, { ...current, status_key: key, status_json: statusJson, status_at: statusAt });
      return true;
    })();
    refreshInFlight.set(repoPath, promise);
    try {
      return await promise;
    } finally {
      refreshInFlight.delete(repoPath);
    }
  }

  // A session cwd living in a SUBDIR of an admitted toplevel (e.g. ~/ws/example/memda when
  // the mirror key is ~/ws/example) never equals a mirror key exactly, so a bare `mirror.has`
  // lookup always misses for it. Resolve by longest-prefix match against the mirror's
  // (toplevel-realpath) keys instead — a plain string-prefix walk, no fs calls.
  function _resolveMirrorKey(candidatePath) {
    if (mirror.has(candidatePath)) return candidatePath;
    let best = null;
    for (const key of mirror.keys()) {
      const prefix = key.endsWith(path.sep) ? key : key + path.sep;
      if (candidatePath.startsWith(prefix) && (!best || key.length > best.length)) best = key;
    }
    return best;
  }

  async function refresh({ project, projects, force, reason, workTree } = {}) {
    // A refresh called AFTER close must not start new fan-out work — mirror/db access
    // below assumes the registry is still live.
    if (closed) return { changed: [], reason: 'closed', matched: false, matchedKey: null };
    // The `projects` array form is what ONE coalesced watch pass drains — every
    // signalled path resolved to its mirror key, deduped (two session cwds under the same
    // toplevel collapse to one target). `project` (single) and the no-arg form are unchanged.
    const isProjectsForm = Array.isArray(projects);
    const matchedKey = project ? _resolveMirrorKey(project) : null;
    const targets = isProjectsForm
      ? [...new Set(projects.map((p) => _resolveMirrorKey(p)).filter(Boolean))]
      : project ? (matchedKey ? [matchedKey] : []) : [...mirror.keys()];
    const matched = isProjectsForm ? true : (project ? !!matchedKey : true);
    // Broadcasting `targets` on every tick — including a 30s/60s sweep tick where
    // nothing's status_key actually changed — made the client refetch its whole snapshot
    // every 30s per live cwd for free. Broadcast only the paths that ACTUALLY got a new
    // status, UNLESS this is the client's own Refresh button (force, or
    // reason:'client-refresh') — broadcasting `targets` (even when
    // empty) is what clears its optimistic spinner regardless of whether anything changed.
    const isClientRefresh = force === true || reason === 'client-refresh';
    // A refresh with zero resolved targets (unmatched project, e.g. the legacy 30s sweep
    // racing a cwd discover() hasn't admitted yet) is a true no-op — don't bump
    // generatedAt/refreshing/broadcast for it, and let the caller (server.js) know via
    // `matched: false` that it should fall back to its own on-demand check instead of
    // treating "no registry row yet" as "nothing changed".
    if (!targets.length && !isClientRefresh) {
      return { changed: [], reason, matched, matchedKey };
    }
    refreshing = true;
    const changedTargets = [];
    const warnState = { warned: false }; // One statusV2-failure warn per refresh pass
    try {
      // Bounded fan-out (not Promise.all over every admitted repo at once) — on a real box
      // with dozens of admitted repos, unbounded Promise.all threw every one of them at the
      // serial git lane simultaneously. _refreshOne's own status_key check is what keeps
      // an unchanged repo from spawning a process at all, force aside.
      if (targets.length) {
        await _mapBounded(targets, concurrency, async (p) => {
          if (await _refreshOne(p, { force, warnState, workTree })) changedTargets.push(p);
        });
      }
    } finally {
      refreshing = false;
    }
    generatedAt = now();
    const broadcastPaths = isClientRefresh ? targets : changedTargets;
    if ((isClientRefresh || broadcastPaths.length) && typeof broadcast === 'function') {
      try { broadcast(broadcastPaths, generatedAt); } catch { /* expected: a broadcast transport failure must not fail refresh() */ }
    }
    return { changed: broadcastPaths, reason, matched, matchedKey };
  }

  // The patch shape: { auto?, addRoot?, removeRoot?, hide?, unhide? }.
  // In-memory merge ONLY — lib/review-sources-api.js's POST /api/reviews/sources is the
  // single persistence authority (it validates addRoot, calls this, persists the RETURNED
  // raw object via dbModule.setSetting, then discover()s); this keeps setSources() the same
  // shape the registry always had. `hide` still deletes the row immediately so
  // The "removes it from the list" doesn't wait for the next discover pass.
  async function setSources(patch) {
    if (!patch || typeof patch !== 'object') return sources;
    const next = { ...sources };
    if (typeof patch.auto === 'boolean') next.auto = patch.auto;
    if (typeof patch.addRoot === 'string' && patch.addRoot) {
      next.roots = [...new Set([...(Array.isArray(next.roots) ? next.roots : []), patch.addRoot])];
    }
    if (typeof patch.removeRoot === 'string' && patch.removeRoot) {
      next.roots = (Array.isArray(next.roots) ? next.roots : []).filter((r) => r !== patch.removeRoot);
    }
    if (typeof patch.hide === 'string' && patch.hide) {
      next.hidden = [...new Set([...(Array.isArray(next.hidden) ? next.hidden : []), patch.hide])];
    }
    if (typeof patch.unhide === 'string' && patch.unhide) {
      next.hidden = (Array.isArray(next.hidden) ? next.hidden : []).filter((h) => h !== patch.unhide);
    }
    sources = next;

    if (typeof patch.hide === 'string' && patch.hide && mirror.has(patch.hide)) {
      try {
        await db.deleteReviewRepo(patch.hide);
      } catch (error) {
        console.warn('[review-registry] deleteReviewRepo (hide) failed:', error && error.message || error);
        /* REPORT: the row still gets cleaned up on the next discover() pass (hidden env excludes it) */
      }
      mirror.delete(patch.hide);
      _unwatchRepo(patch.hide);
      if (typeof broadcast === 'function') {
        try { broadcast([patch.hide], now()); } catch { /* expected: a broadcast transport failure must not fail setSources() */ }
      }
    }
    return sources;
  }

  function close() {
    closed = true; // gates _watchRepo/_scheduleWatchRefresh/_maybeRunCoalescedDiscover
    discoverInFlight = null;
    refreshInFlight.clear();
    for (const entry of watchedDirs.values()) {
      try { entry.watcher && entry.watcher.close(); } catch { /* expected: watcher may already be closed/broken */ }
    }
    watchedDirs.clear();
    // The one shared watch timer is cleared and the pending set emptied, so no coalesced
    // pass can be armed after close(). An already-running pass keeps going (its `.finally`
    // re-arm is gated on `closed`); nothing new is scheduled.
    if (watchTimer) { clearTimeoutFn(watchTimer); watchTimer = null; }
    watchPending = new Set();
    if (sweepTimer) { clearIntervalFn(sweepTimer); sweepTimer = null; }
  }

  // The longest
  // admitted mirror path that contains `realPath`, or null. A pure in-memory lookup over the
  // rows snapshot() already serves — no I/O, no git — so the resolver's grant stage can consult
  // it on the request path. Longest-prefix wins so a nested worktree beats its own repository
  // root. The comparison is on canonical paths (the mirror is keyed by realpath) with a trailing
  // separator, exactly like safeFile's containment check.
  function admittedRootFor(realPath) {
    const value = String(realPath || '');
    if (!value || !path.isAbsolute(value)) return null;
    let best = null;
    for (const [root, row] of mirror) {
      if (!row || !row.admitted) continue;
      if (!root) continue;
      if (value !== root && !value.startsWith(root + path.sep)) continue;
      if (best === null || root.length > best.length) best = root;
    }
    return best;
  }

  return { snapshot, refresh, discover, setSources, close, statusEntries, admittedRootFor };
}

module.exports = { createReviewRepoRegistry };
