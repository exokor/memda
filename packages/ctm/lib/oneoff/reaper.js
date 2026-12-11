'use strict';

// `lib/oneoff/reaper.js`: the ONE reaper that releases every resource an
// ended one-off attempt holds.
//
// WHY. The fixer already closed its session but left its worktree and branch behind; the
// resolver left the tab open forever. The reaper is deterministic: no
// LLM, no program event, no session prompt. It runs on a timer beside the fixer tick and
// moves rows FORWARD ONLY, through the ledger's own state machine.
//
// TICK ORDER (fixed, and the order the acceptance criteria are written against):
//   (1) adopt     — every live automatic root with no row is recorded `family='adopted'`;
//                   a root is "automatic" when its `session_queue_origin` row says so OR when the
//                   spawner's own record names it (SPAWNER-RECORDS, lib/api/fleet.js);
//                   an adopted row whose work item is already gone moves to `ending` at once
//   (1b) spawning — a `spawning` row older than `spawnGraceMs` whose session never
//                   appeared ends `dropped/spawn_incomplete`
//   (1c) orphans  — at most once per `orphanSweepMs`, a spawn-family worktree or branch
//                   with no session and no ledger row is archived and released (dirty ones are kept)
//   (2) work item closed → `beginEnd` (`workItems.isClosed(row)` is the caller's reader)
//   (3) hard cap  — a `running` row at `hard_cap_at` → `ending` with why `hard_cap` (the backstop)
//   (4) `ending` → disposition → ONE terminal state: escalated on dirty files (the reason is
//       `uncommitted_changes:<n>`), landed when the work reached base or its land job landed,
//       superseded when the work item closed, dropped otherwise. A ladder end (`loop:*`, `stuck:*`)
//       or `hard_cap` on a `red_fixer` row also records ONE failed outcome on its fix request
//   (5) terminal → close the session NOW (step 1) via `effects.closeSession(id,
//       {reason: 'oneoff_<state>'})`, REFUSED while `effects.closeBlockers(id)` holds (a running
//       turn, a fresh draft, a background shell) — refused rows are retried next tick
//   (6) terminal and `now - ended_at >= ttlAfterEndMs`: archive ref → non-force worktree removal →
//       `branch -D` (merged or archived only) → `markReaped(released)` (steps 2..5)
//
// THE ONE RULE THAT OUTRANKS EVERYTHING: a `spawning`, `running` or `ending` row is
// NEVER closed and its worktree and branch are NEVER removed, whatever its age. Release happens for
// terminal rows only.
//
// NO LLM IN THE LOOP. The only outward signals are the injected notifier's ONCE-PER-ATTEMPT
// escalation for a dirty tree (a kept dirty orphan takes the same door, once per process), and one log
// line per tick:
//   `[oneoff] open=N ending=N noProgress=0 laddered=0 unreaped=N adopted=0`
// The line's SHAPE is fixed; the orphan pass's own counter rides `stats.orphaned`
// and shows up in the ledger rows it writes, not here.

const fsp = require('node:fs/promises');
const path = require('node:path');

const { dispositionOf } = require('./disposition');
// The ONE family matcher / work-item resolver, shared with bin/oneoff-census.js so
// the census's `--plan` and this tick can never disagree about what a branch names.
const { classifyName, workItemFor, ORPHAN_BRANCH_GLOBS } = require('./families');
const {
  ONEOFF_LIVE_STATES,
  ONEOFF_TERMINAL_STATES,
  ONEOFF_STATES,
  ONEOFF_ORPHAN_SWEEP_MS,
  ONEOFF_ORPHAN_MIN_AGE_MS,
  ONEOFF_SPAWN_INCOMPLETE_MS,
  spawnerForWorkKind,
} = require('./constants');
// The "let the owner look first" grace, shared with the program lane close path so one
// constant means one thing across CTM (lib/program/lane-close.js:41).
const { LANE_CLOSE_GRACE_MS } = require('../program/lane-close');

/** Where an attempt's unlanded commits are kept, per attempt id. */
const ARCHIVE_REF_PREFIX = 'refs/ctm-archive/oneoff/';
const DEFAULT_INTERVAL_MS = 60_000;
// Bounded release work per tick, so one reaper tick can never turn into a bulk deletion.
const DEFAULT_MAX_PER_TICK = 2;
// How many orphan CANDIDATES one sweep may look at. Removals are bounded by `maxPerTick`; this
// only stops a pathological checkout (thousands of `fix`/`sync` refs) from turning one tick into a
// long git walk. Fresh and dirty candidates cost no budget, so they need their own ceiling.
const DEFAULT_MAX_ORPHAN_CANDIDATES = 50;

function typedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function messageOf(error) {
  return (error && (error.message || error.code)) || String(error);
}

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function intOf(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

function zeroStats() {
  // `orphaned` is its own counter. It is deliberately NOT part of the tick log
  // line, whose shape is pinned — `released` already carries the same removals, because an
  // orphan goes through the SAME release path. `disowned` counts the attempts whose session
  // proved owner-claimed at act time: they are stamped reaped and nothing else is touched, and they are
  // reported on their own line rather than in the tick line, for the same reason.
  return { adopted: 0, orphaned: 0, ended: 0, closed: 0, released: 0, escalated: 0, errors: 0, disowned: 0 };
}

/**
 * Is this attempt's session CLAIMED — by the owner, or by a program? Asked IMMEDIATELY before
 * the destructive acts (the close, and so the release), because an attempt is adopted ticks before it
 * is released: the owner can rename the session, or a program can take it, in between.
 * @param {Function|null} read the reaper's `effects.ownerClaim` (unwired ⇒ unclaimed)
 * @returns {Promise<string>} '' = unclaimed (the queue's, as adoption decided); else the reason
 */
async function ownerClaimVia(read, sessionId) {
  if (typeof read !== 'function' || !sessionId) return '';
  return stringOf(await read(sessionId));
}

/** One path, resolved, for comparing what git reports with what the ledger records. */
function pathKey(target) {
  const raw = stringOf(target).trim();
  if (!raw) return '';
  try {
    return path.resolve(raw);
  } catch (error) {
    // REPORT: an unresolvable path keeps its literal text as its key — a comparison that fails is
    // the safe direction here (the candidate is then treated as unknown, never as removable).
    void error;
    return raw;
  }
}

/** Is `candidate` the same directory as `parent`, or inside it? */
function insideOrEqual(candidate, parent) {
  const child = pathKey(candidate);
  const base = pathKey(parent);
  if (!child || !base) return false;
  if (child === base) return true;
  return child.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

/**
 * The ADOPTION step, built here (module level) so the reaper closure stays small.
 *
 * Every LIVE automatic root (`automaticRoots()`, lib/api/fleet.js) with no ledger row is recorded
 * `family='adopted'` ONCE. A root that is a `session_queue_origin` automatic root carries no work item
 * of its own, so its work item is read from the branch name and then from the worktree directory name
 * (families.js, the same matcher bin/oneoff-census.js plans with). A root the SPAWNER'S OWN RECORD
 * named (`spawner`/`workKind`/`workKey(s)`/`recordWorktree`, lib/api/fleet.js) is read from that record
 * instead — which is the only way a session whose checkout was moved back to the main checkout, or
 * whose branch was detached, can still be filed against its work item (SPAWNER-RECORDS).
 *
 * An adopted row with no live work item goes straight to `ending`, so the ordinary path
 * releases it. A session named by no origin row and no spawner record is never in `automaticRoots()`,
 * so a human session is never adopted.
 *
 * @param {{ledger: object, git: Function|null, automaticRoots: Function|null, workItems: object|null,
 *          warn: Function}} deps
 * @returns {(stats: object) => Promise<void>}
 */
function createAdoptStep({ ledger, git, automaticRoots, workItems, warn }) {
  /**
   * The branch a workspace is on, or `''` when it cannot be read. The adoption predicate never depends
   * on this: a session whose branch is unreadable is still adopted, and its work item then comes from
   * the worktree directory name (families.js) or is `unknown`.
   * @returns {Promise<string>}
   */
  async function branchAt(cwd) {
    if (!cwd) return '';
    try {
      const name = stringOf(await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).trim();
      // `HEAD` is what a detached checkout reports: not a branch name, so nothing readable.
      return name === 'HEAD' ? '' : name;
    } catch (error) {
      // expected: a workspace that was already released, and a cwd outside any repository, both answer
      // "no branch here" — the work item then falls back to the directory name, exactly as `workItemFor` does
      void error;
      return '';
    }
  }

  /**
   * An adopted session's workspace identity, resolved from its own cwd: `repoRoot` (the checkout the
   * worktree belongs to) and `landingRoot` (`<git common dir>/landing`, exactly what lib/oneoff/spawn.js
   * writes at the door, so the work-item readers and the release path below find the same files).
   *
   * Optional by design: an unreadable cwd yields `''`s, the row is still adopted, and the release path
   * then takes its own conservative line (nothing is removed on an unreadable disposition).
   */
  async function workspaceIdentity(cwd) {
    if (!cwd) return { repoRoot: '', landingRoot: '' };
    try {
      const common = stringOf(await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd })).trim();
      // The MAIN checkout (not the linked worktree this session happens to sit in): `--git-common-dir`
      // is `<main>/.git` for every worktree of one repository, exactly the value the census computes.
      const repoRoot = path.basename(common) === '.git' ? path.dirname(common) : common;
      return { repoRoot, landingRoot: common ? path.join(common, 'landing') : '' };
    } catch (error) {
      // expected: a workspace that is already gone (or a cwd outside any repository) has no identity to
      // read — the adopted row keeps empty roots and the release path stays conservative
      void error;
      return { repoRoot: '', landingRoot: '' };
    }
  }

  /**
   * The adoption predicate: the session has no row at ALL (any state, `reaped` included), read back
   * through the ledger's UNIQUE session index. A read that THROWS is "assume recorded": adopting on a
   * failed read would write a second row for a session that already has one.
   */
  function hasRow(sessionId) {
    try {
      return Boolean(ledger.bySession(sessionId));
    } catch (error) {
      warn(`[oneoff] adoption check for ${sessionId} failed: ${messageOf(error)}`);
      return true;
    }
  }

  /**
   * Read (the reaper's own `workClosed`, at the scope this factory can see): is the adopted
   * attempt's work item already finished? An unwired reader, and one that throws, read as "open" — the
   * row then stays `running` and the next tick asks again.
   */
  async function workClosed(row) {
    const reader = workItems && typeof workItems.isClosed === 'function' ? workItems.isClosed : null;
    if (!reader) return false;
    try {
      return Boolean(await reader(row));
    } catch (error) {
      warn(`[oneoff] adopted attempt ${stringOf(row && row.id)}: work-item check failed: ${messageOf(error)}`);
      return false;
    }
  }

  /**
   * The work item an adopted root serves: the root's OWN `workKind`/`workKey(s)` when the spawner's
   * record named them (lib/api/fleet.js — the only reading that survives a session moved back to the
   * main checkout, or a detached branch), else the branch name and then the worktree directory name
   * — PURE.
   * @returns {{workKind: string, workKeys: string[]}}
   */
  function workItemOf(root, branch, cwd) {
    const kind = stringOf(root && root.workKind);
    if (kind) {
      const keys = Array.isArray(root && root.workKeys)
        ? root.workKeys.map(stringOf).filter(Boolean)
        : (stringOf(root && root.workKey) ? [stringOf(root.workKey)] : []);
      return { workKind: kind, workKeys: keys };
    }
    const item = workItemFor({ branch, cwd });
    return { workKind: item.workKind, workKeys: item.workKey ? [item.workKey] : [] };
  }

  /**
   * Where the attempt's workspace is: the session's own cwd, EXCEPT when the spawner's record named a
   * `recordWorktree` the cwd is not inside (a session whose tab was re-pointed at the main checkout —
   * its CTM record says `main`, while the work was cut in `<recordWorktree>`). Recording the main
   * checkout would be a lie about where the work is, so the record wins; the release path keeps its
   * own `skipped:main_checkout` guard either way. PURE.
   */
  function worktreeOf(root, cwd) {
    const record = stringOf(root && root.recordWorktree);
    if (record && !insideOrEqual(cwd, record)) return record;
    return cwd || record;
  }

  /**
   * (1) adoption. Every LIVE automatic root (`automaticRoots()`, lib/api/fleet.js — a
   * `session_queue_origin` automatic root, or a session the spawner's own durable record names) with no
   * ledger row is recorded `family='adopted'` ONCE, its work item read from the root's own record when
   * it has one and from the branch/worktree name otherwise. An adopted row with no live work
   * item goes straight to `ending`, so the ordinary path releases it. A session named
   * by neither reader is never in `automaticRoots()` at all, so a human session is never adopted.
   *
   * `adoptStep` wins when a caller supplies one (the hook left here); otherwise this is the step.
   */
  return async function adoptStep(stats) {
    let roots = [];
    try {
      roots = (await automaticRoots()) || [];
    } catch (error) {
      // REPORT: the origin read is one step of a tick; a store this process cannot read must not stop
      // the release work below it.
      stats.errors += 1;
      warn(`[oneoff] adoption could not read the queue origins: ${messageOf(error)}`);
      return;
    }
    for (const root of Array.isArray(roots) ? roots : []) {
      const sessionId = stringOf(root && root.ctmSessionId).trim();
      if (!sessionId || hasRow(sessionId)) continue;
      try {
        const cwd = stringOf(root && root.cwd);
        const branch = stringOf(root && root.branch) || await branchAt(cwd);
        const item = workItemOf(root, branch, cwd);
        // The workspace identity is read only when the caller did not already know it, so a tick that
        // injects it (a test, a wiring that has the row) spends no git call.
        const identity = (stringOf(root && root.repoRoot) && stringOf(root && root.landingRoot))
          ? { repoRoot: stringOf(root.repoRoot), landingRoot: stringOf(root.landingRoot) }
          : await workspaceIdentity(cwd);
        const row = ledger.adopt({
          ctmSessionId: sessionId,
          family: 'adopted',
          workKind: item.workKind,
          workKeys: item.workKeys,
          repoRoot: stringOf(root && root.repoRoot) || identity.repoRoot,
          landingRoot: stringOf(root && root.landingRoot) || identity.landingRoot,
          worktreePath: worktreeOf(root, cwd),
          branch,
          // The service this attempt hangs under. The spawner's own record names it when it can;
          // otherwise the work kind does (`sync_job` → fleet sync, `fix_request` → merge queue), so an
          // adopted attempt is grouped rather than left unowned. `unknown` stays '' (no guess).
          spawner: stringOf(root && root.spawner) || spawnerForWorkKind(item.workKind),
          workLabel: stringOf(root && root.workLabel),
        });
        stats.adopted += 1;
        // "an adopted attempt with no live work item (closed, missing, or a mirror's request)
        // goes straight to ending". A name that names no family at all is the same statement said
        // differently — and `work_item_unreadable` is the label bin/oneoff-census.js `--plan` prints
        // for it, so an operator who read the plan sees the same word in the ledger.
        if (item.workKind === 'unknown') {
          ledger.beginEnd(row.id, { why: 'work_item_unreadable' });
          stats.ended += 1;
        } else if (await workClosed(row)) {
          ledger.beginEnd(row.id, { why: 'work_item_closed' });
          stats.ended += 1;
        }
      } catch (error) {
        // REPORT: one unadoptable session must not stop the others; the insert is the first statement,
        // so nothing was written for it and the next tick tries again.
        stats.errors += 1;
        warn(`[oneoff] adoption of ${sessionId} failed: ${messageOf(error)}`);
      }
    }
  };
}

/**
 * The ORPHAN PASS, built here (module level) so the reaper closure stays small.
 *
 * A spawn-family worktree or branch with NO ledger row (any state) and NO live session whose cwd is
 * inside it is archived when it holds unique commits and then removed through the caller's OWN
 * release path (`release`, the reaper's `releaseOne`), leaving one
 * `family='adopted', state='dropped', reason='orphan'` row each. It runs at most once per `sweepMs`,
 * never touches the main checkout, never forces a dirty tree (kept, owner told once) and never looks at
 * a name that is not a spawn family. A candidate touched within `minAgeMs` is kept.
 *
 * @param {{ledger: object, git: Function, notifier: object|null, warn: Function, now: Function,
 *          orphanRepos: Function, liveSessions: Function, release: Function, sweepMs: number,
 *          minAgeMs: number, maxPerTick: number, maxCandidates: number}} deps
 * @returns {(stats: object) => Promise<void>}
 */
function createOrphanPass({
  ledger, git, notifier, warn, now, orphanRepos, liveSessions, release, sweepMs, minAgeMs, maxPerTick, maxCandidates,
}) {
  // in-process, like the reaper's own sets — after a restart the FIRST tick sweeps, which is
  // exactly "when the reaper first arms".
  let lastSweepAt = null;
  // A kept dirty orphan has no ledger row, so there is no row id to key "once" on: once per process
  // per path.
  const escalated = new Set();

    /** `git worktree list --porcelain`, in git's own order (the main checkout first). */
    async function readWorktrees(repoRoot) {
      let output = '';
      try {
        output = stringOf(await git(['worktree', 'list', '--porcelain'], { cwd: repoRoot }));
      } catch (error) {
        // REPORT: an unreadable worktree list means this repository has no orphan candidates this
        // sweep — never a throw out of the tick, and never a guess at what the paths are.
        void error;
        return [];
      }
      const entries = [];
      let current = null;
      for (const line of output.split('\n')) {
        if (!line.trim()) {
          if (current) entries.push(current);
          current = null;
          continue;
        }
        const space = line.indexOf(' ');
        const key = space === -1 ? line : line.slice(0, space);
        const value = space === -1 ? '' : line.slice(space + 1).trim();
        if (key === 'worktree') {
          if (current) entries.push(current);
          current = { path: value, branch: '', detached: false };
          continue;
        }
        if (!current) continue;
        if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
        else if (key === 'detached') current.detached = true;
      }
      if (current) entries.push(current);
      return entries;
    }

    /** Every local branch in the `fix`/`sync` namespaces (its own globs), short-named. */
    async function readFamilyBranches(repoRoot) {
      try {
        const output = stringOf(await git(
          ['for-each-ref', '--format=%(refname)', ...ORPHAN_BRANCH_GLOBS], { cwd: repoRoot },
        ));
        return output.split('\n').map((line) => line.trim()).filter(Boolean)
          .map((ref) => ref.replace(/^refs\/heads\//, ''));
      } catch (error) {
        // REPORT: as above — no branches read means no branch candidates this sweep.
        void error;
        return [];
      }
    }

    /** The newest instant a ref moved (its tip commit time, ms), or 0 when it cannot be read. */
    async function tipTimeOf(repoRoot, ref) {
      if (!ref) return 0;
      try {
        const seconds = Number(stringOf(await git(['log', '-1', '--format=%ct', ref], { cwd: repoRoot })).trim());
        return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
      } catch (error) {
        // expected: a ref that vanished between the list and this read — "unknown" (0) is treated as
        // recent by the caller, so an unreadable candidate is KEPT, never removed.
        void error;
        return 0;
      }
    }

    /** The worktree directory's mtime, or 0 when it cannot be read (same "keep it" reading as above). */
    async function dirTimeOf(target) {
      if (!target) return 0;
      try {
        const stat = await fsp.stat(target);
        return Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0;
      } catch (error) {
        // expected: the directory is already gone (another actor removed it) — the candidate has no
        // directory of its own to protect, so 0 is the honest answer here
        void error;
        return 0;
      }
    }

    function isRecent(stamp) {
      // An unreadable tip is "recent": the owner's rule is "keep anything touched in the last day", and
      // a candidate whose age this process cannot prove is kept, not removed.
      if (!stamp) return true;
      return now() - stamp < minAgeMs;
    }

    /**
     * The candidate set for ONE repository: spawn-family worktrees and spawn-family branches with NO
     * ledger row (any state) and NO live session whose cwd is inside them (ANY session, human or not).
     * The main checkout is never a candidate, and a non-family name is never listed at all
     * — this is the census's own `ownershipIndex`, in the same three lines.
     */
    async function orphanCandidates(repoRoot, known, sessions) {
      const worktrees = await readWorktrees(repoRoot);
      const mainCheckout = worktrees.length ? worktrees[0].path : '';
      const checkedOut = new Set(worktrees.map((entry) => entry.branch).filter(Boolean));
      const held = (target, branch) => sessions.some((session) => insideOrEqual(target, session.cwd) || (branch && session.branch === branch));
      const candidates = [];

      for (const entry of worktrees) {
        const name = path.basename(stringOf(entry.path));
        const family = classifyName(name);
        if (!family.spawnFamily) continue;                                  // never a non-family tree
        if (pathKey(entry.path) === pathKey(mainCheckout)) continue;        // never the main checkout
        if (held(entry.path, entry.branch)) continue;                       // a live session holds it
        if (known.paths.has(pathKey(entry.path))) continue;                 // the ledger knows this row
        if (entry.branch && known.branches.has(entry.branch)) continue;
        candidates.push({
          kind: 'worktree', name, path: entry.path, branch: entry.branch || '',
          workKind: family.workKind, workKey: family.workKey, repoRoot,
        });
      }

      for (const branch of await readFamilyBranches(repoRoot)) {
        const family = classifyName(branch);
        if (!family.spawnFamily) continue;
        if (checkedOut.has(branch)) continue;   // its worktree entry owns it (or a non-family tree does)
        if (known.branches.has(branch)) continue;
        if (held('', branch)) continue;
        candidates.push({
          kind: 'branch', name: branch, path: '', branch,
          workKind: family.workKind, workKey: family.workKey, repoRoot,
        });
      }
      return candidates;
    }

    /** The escalation: the owner is told ONCE per kept dirty orphan (it has no attempt row). */
    async function escalateOrphanOnce(candidate, reason) {
      const key = `${candidate.repoRoot}\u0000${candidate.path || candidate.branch}`;
      if (escalated.has(key)) return;
      escalated.add(key);
      const notify = notifier && typeof notifier.escalated === 'function' ? notifier.escalated : null;
      if (!notify) {
        warn(`[oneoff] orphan ${candidate.name} needs the owner (${reason}) and no escalation notifier is wired`);
        return;
      }
      try {
        await notify([{ id: stringOf(candidate.branch) || stringOf(candidate.name), label: stringOf(candidate.name) }], reason);
      } catch (error) {
        // REPORT: a push that fails is not a failed escalation — the candidate is kept either way, and
        // the next sweep after the interval reports it again.
        warn(`[oneoff] orphan escalation for ${candidate.name} failed: ${messageOf(error)}`);
      }
    }

    /**
     * ONE orphan leaves through the SAME release path every other attempt uses. The row
     * is written FIRST — `family='adopted'`, `state='dropped'`, `reason='orphan'` — so the removal has a
     * ledger line even if a later step throws, and the archive ref is the row's own id prefix.
     */
    async function removeOrphan(candidate, stats) {
      const row = ledger.adopt({
        ctmSessionId: null,
        family: 'adopted',
        workKind: candidate.workKind || 'unknown',
        workKeys: candidate.workKey ? [candidate.workKey] : [],
        repoRoot: candidate.repoRoot,
        worktreePath: candidate.path,
        branch: candidate.branch,
        workLabel: `orphan:${stringOf(candidate.name)}`,
      });
      ledger.end(row.id, { state: 'dropped', reason: 'orphan' });
      // The release path re-reads the row it is given (`state`, `ended_at`, `archive_ref`), so hand it
      // the row as the ledger now stores it rather than the one `adopt` returned.
      const terminal = typeof ledger.byId === 'function' ? ledger.byId(row.id) : null;
      await release(terminal || row, stats);
      stats.orphaned += 1;
    }

    /**
     * (1d): the orphan pass. Spawn-family worktrees and branches with no session and no ledger row
     * are archived (when they hold unique commits) and removed through the release path, leaving
     * one `family='adopted', state='dropped', reason='orphan'` row each. It runs at most once per
     * `sweepMs`, releases at most `maxPerTick` candidates, never touches the main checkout,
     * never forces a dirty tree (it is kept and the owner is told once), and never looks at a name that
     * is not a spawn family.
     *
     * An UNWIRED `liveSessions` reader SKIPS the pass entirely: "no session holds this" and "this
     * process cannot see the sessions" must never be the same answer when the consequence is deleting a
     * worktree a live session is working in.
     */
    async function sweep(stats) {
      const at = now();
      if (lastSweepAt !== null && at - lastSweepAt < sweepMs) return;
      lastSweepAt = at;

      let repos = [];
      let sessions = [];
      try {
        repos = (await orphanRepos()) || [];
        sessions = ((await liveSessions()) || []).map((entry) => ({
          cwd: stringOf(entry && entry.cwd),
          branch: stringOf(entry && entry.branch),
        }));
      } catch (error) {
        // REPORT: the readers are the pass's whole world; an unreadable one means this sweep does
        // nothing at all (it is retried after the interval), never a half-known candidate set.
        stats.errors += 1;
        warn(`[oneoff] orphan pass could not read its inputs: ${messageOf(error)}`);
        return;
      }

      let known;
      try {
        known = knownLedgerTargets();
      } catch (error) {
        stats.errors += 1;
        warn(`[oneoff] orphan pass could not read the ledger: ${messageOf(error)}`);
        return;
      }

      let budget = maxPerTick;
      for (const repoRoot of Array.isArray(repos) ? repos : []) {
        if (!stringOf(repoRoot) || budget <= 0) continue;
        let candidates = [];
        try {
          candidates = await orphanCandidates(stringOf(repoRoot), known, sessions);
        } catch (error) {
          stats.errors += 1;
          warn(`[oneoff] orphan candidates for ${path.basename(stringOf(repoRoot))} could not be read: ${messageOf(error)}`);
          continue;
        }
        let inspected = 0;
        for (const candidate of candidates) {
          if (budget <= 0 || inspected >= maxCandidates) break;
          inspected += 1;
          try {
            // "keep anything touched in the last day". EITHER timestamp is a touch, so BOTH
            // must be older than the age floor: the branch tip (always read) and, when the candidate is a
            // worktree, the directory's own mtime. An unreadable tip keeps the candidate; a missing
            // directory has nothing left to protect (it is released, and the branch decides the rest).
            if (isRecent(await tipTimeOf(candidate.repoRoot, candidate.branch))) continue;
            const dirTime = await dirTimeOf(candidate.path);
            if (dirTime && isRecent(dirTime)) continue;
            if (candidate.path) {
              const dirty = await dirtyCount(candidate.path);
              if (dirty > 0) {
                // A dirty tree is never forced: it is kept, and the owner is told ONCE. Nothing is
                // written for it — there is no removal to record — so it stays a candidate next sweep.
                stats.escalated += 1;
                await escalateOrphanOnce(candidate, `orphan_uncommitted_changes:${dirty}`);
                continue;
              }
            }
            budget -= 1;
            await removeOrphan(candidate, stats);
          } catch (error) {
            // REPORT: one failed orphan must not stop the sweep; nothing was released half-way (the
            // release path writes the row before it removes anything) and the next sweep retries.
            stats.errors += 1;
            warn(`[oneoff] orphan ${candidate.name} could not be released: ${messageOf(error)}`);
          }
        }
      }
    }

    /** `git status --porcelain` line count in a worktree; 0 when it cannot be read. */
    async function dirtyCount(worktreePath) {
      try {
        const output = stringOf(await git(['status', '--porcelain'], { cwd: worktreePath }));
        return output.split('\n').filter((line) => line.trim() !== '').length;
      } catch (error) {
        // expected: a directory that is not a checkout (already removed, or a path another actor owns)
        // reports no changes — the caller then treats the candidate as clean, and the release path's own
        // `dispositionOf` takes the same line
        void error;
        return 0;
      }
    }

    /** Every worktree path and every branch the ledger already records, in ANY state. */
    function knownLedgerTargets() {
      const paths = new Set();
      const branches = new Set();
      for (const row of ledger.open({ states: ONEOFF_STATES })) {
        const target = pathKey(row.worktree_path);
        if (target) paths.add(target);
        const branch = stringOf(row.branch);
        if (branch) branches.add(branch);
      }
      return { paths, branches };
    }

  return sweep;
}


/**
 * Create the reaper. Every I/O-shaped dependency is injected, so a test drives it with an injected
 * clock, fake effects and a temp repository, and production wires the same object once
 * (lib/api/fleet.js).
 *
 * @param {object} deps
 *   ledger      lib/oneoff/ledger.js — REQUIRED; the reaper never writes a table of its own
 *   effects.closeSession(id, {reason})            the × close (server/parts/39-handle-kill.js)
 *   effects.ownerClaim(id) → Promise<string>      WHO OWNS this session, re-read at the
 *                     destructive act — '' = unclaimed (the attempt is the queue's, as adoption
 *                     decided), any other string is the reason it is claimed (`owner_renamed`,
 *                     `program_member`, `program_lane`, `live_renamed`). A claimed attempt is
 *                     DISOWNED: nothing is closed, no worktree removed, no branch deleted; the row is
 *                     stamped reaped with `skipped:owner_claimed:<reason>` on every released field. A
 *                     THROW means the claim could not be read, and the attempt is deferred
 *                     (`deferred:owner_claim_unreadable`) — ownership is never assumed unknown-safe.
 *                     Optional: an unwired effect is treated as "unclaimed" (production always wires
 *                     it — lib/api/fleet.js), so a harness that does not care about claims is unaffected.
 *   effects.closeBlockers(id) → string[]          the lane-close gate's blockers (may be async)
 *   effects.removeWorktree({repoRoot, worktreePath, force})   non-force removal
 *   effects.writeArchiveRef({repoRoot, ref, sha})             create-only `update-ref`
 *   effects.deleteBranch({repoRoot, branch})                  `branch -D` after the archive/none
 *   git         the registered git runner `(args, {cwd}) -> stdout`, for the disposition reads
 *   notifier    `{ escalated([entry], reason) }` — the owner push, ONCE per attempt
 *   workItems   `{ isClosed(row) → Promise<boolean>, landJobLanded?(row) → Promise<boolean>,
 *                   onAttemptEnded?(row, reason) → Promise<number> }`
 *   intervalMs / maxPerTick / ttlAfterEndMs / now / logger  the knobs (see the constants above)
 *   adoptStep / progressStep   later steps' hooks (adoption, progress + ladder)
 *   automaticRoots / orphanRepos / liveSessions / orphanSweepMs / orphanMinAgeMs / spawnGraceMs
 *                               The readers and knobs, all optional: an unwired reader
 *                               means that step does nothing rather than guessing
 * @returns {{start: Function, stop: Function, tick: Function}}
 */
function createOneOffReaper({
  ledger = null,
  effects = {},
  git = null,
  notifier = null,
  workItems = null,
  intervalMs = DEFAULT_INTERVAL_MS,
  maxPerTick = DEFAULT_MAX_PER_TICK,
  ttlAfterEndMs = LANE_CLOSE_GRACE_MS,
  now = Date.now,
  logger = console,
  adoptStep = null,
  progressStep = null,
  automaticRoots = null,
  orphanRepos = null,
  liveSessions = null,
  orphanSweepMs = ONEOFF_ORPHAN_SWEEP_MS,
  orphanMinAgeMs = ONEOFF_ORPHAN_MIN_AGE_MS,
  maxOrphanCandidates = DEFAULT_MAX_ORPHAN_CANDIDATES,
  spawnGraceMs = ONEOFF_SPAWN_INCOMPLETE_MS,
} = {}) {
  if (!ledger || typeof ledger.open !== 'function') throw new TypeError('createOneOffReaper: a ledger is required');
  if (typeof git !== 'function') throw new TypeError('createOneOffReaper: a git runner is required');

  const ttl = Math.max(0, intOf(ttlAfterEndMs, LANE_CLOSE_GRACE_MS));
  const releaseBudget = Math.max(0, intOf(maxPerTick, DEFAULT_MAX_PER_TICK));
  const spawnGrace = Math.max(0, intOf(spawnGraceMs, ONEOFF_SPAWN_INCOMPLETE_MS));
  let timer = null;
  let running = false;
  // In-process release bookkeeping. The LEDGER is the durable record (a row is back to `unreaped`
  // after a restart, which is exactly the retry this path asks for); these two sets only stop this
  // process from re-closing a session it already closed and from re-notifying the owner inside one
  // run — the "once per attempt" the notifier promises.
  const closedIds = new Set();
  const escalatedIds = new Set();

  function nowMs() {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }

  function effect(name) {
    const fn = effects ? effects[name] : null;
    return typeof fn === 'function' ? fn : null;
  }

  function warn(line) {
    if (logger && typeof logger.warn === 'function') logger.warn(line);
  }

  function attemptArgs(row) {
    return {
      repoRoot: stringOf(row.repo_root),
      worktreePath: stringOf(row.worktree_path),
      branch: stringOf(row.branch),
      baseRef: stringOf(row.base_ref) || 'main',
    };
  }

  /** Is this attempt's work item finished? An unwired reader is "unknown", never "yes". */
  async function workClosed(row) {
    const reader = workItems && typeof workItems.isClosed === 'function' ? workItems.isClosed : null;
    if (!reader) return false;
    if (!Array.isArray(row.workKeys) || row.workKeys.length === 0) return false;
    return Boolean(await reader(row));
  }

  /** Did the attempt's work reach base? An ancestor branch has landed by definition. */
  async function landed(row, disposition) {
    if (disposition.mergedIntoBase) return true;
    if (!stringOf(row.land_job_id)) return false;
    const reader = workItems && typeof workItems.landJobLanded === 'function' ? workItems.landJobLanded : null;
    if (!reader) return false;
    return Boolean(await reader(row));
  }

  /** The lane-close blockers for a session (step 1): an unwired gate blocks nothing. */
  async function blockersOf(sessionId) {
    const gate = effect('closeBlockers');
    if (!gate || !sessionId) return [];
    const blockers = await gate(sessionId);
    return (Array.isArray(blockers) ? blockers : []).map(stringOf).filter(Boolean);
  }

  /**
   * Step 1: close the attempt's session through the ONE owner close. The answer is
   * recorded per row so step (6) can refuse to release a session that is still live.
   * @returns {Promise<true|string>} true, or `deferred:<blockers>` / `skipped:<why>`
   */
  async function closeSessionNow(row) {
    const sessionId = stringOf(row.ctm_session_id);
    if (!sessionId) return 'skipped:no_session';
    if (closedIds.has(row.id)) return true;
    // The claim is checked BEFORE the lane-close gate and BEFORE the close. A claimed session
    // is disowned by the caller (nothing is destroyed); an unreadable claim defers the attempt rather
    // than acting on an unknown ownership answer — `effects.ownerClaim` is the one place that answer
    // comes from, and production always wires it (lib/api/fleet.js).
    let claim = '';
    try {
      claim = await ownerClaimVia(effect('ownerClaim'), sessionId);
    } catch (error) {
      warn(`[oneoff] owner claim for attempt ${row.id} could not be read (${messageOf(error)}); deferring`);
      return 'deferred:owner_claim_unreadable';
    }
    if (claim) return `skipped:owner_claimed:${claim}`;
    const blockers = await blockersOf(sessionId);
    // The gate exists to protect a live turn or unsent text: a close that would DESTROY either is
    // refused, and the next tick retries.
    if (blockers.length) return `deferred:${blockers.join('+')}`;
    const close = effect('closeSession');
    if (!close) throw typedError('oneoff_effect_unwired', 'effects.closeSession is not wired');
    // The state-specific reason is unchanged; the source names THIS pass in the close record.
    await close(sessionId, { reason: `oneoff_${stringOf(row.state)}`, source: 'oneoff-reaper' });
    closedIds.add(row.id);
    return true;
  }

  /** The ONE owner-facing signal, at most once per attempt. */
  async function escalateOnce(row, reason) {
    if (escalatedIds.has(row.id)) return;
    escalatedIds.add(row.id);
    const notify = notifier && typeof notifier.escalated === 'function' ? notifier.escalated : null;
    if (!notify) {
      warn(`[oneoff] attempt ${row.id} needs the owner (${reason}) and no escalation notifier is wired`);
      return;
    }
    try {
      await notify([{ id: row.id, label: stringOf(row.work_label) || stringOf(row.work_kind) || stringOf(row.family) }], reason);
    } catch (error) {
      // REPORT: a push that fails is not a failed escalation — the ledger row already carries the
      // terminal state and the reason, and the owner still sees it in `land status`.
      warn(`[oneoff] escalation push for ${row.id} failed: ${messageOf(error)}`);
    }
  }

  // ── (1): both steps are module-level factories (createAdoptStep / createOrphanPass,
  // and the orphan pass releases through THIS closure's `releaseOne`). An unwired reader does nothing.
  const adopt = typeof automaticRoots === 'function'
    ? createAdoptStep({ ledger, git, automaticRoots, workItems, warn })
    : null;
  const orphan = (typeof orphanRepos === 'function' && typeof liveSessions === 'function')
    ? createOrphanPass({
      ledger, git, notifier, warn, now: nowMs, orphanRepos, liveSessions, release: releaseOne,
      sweepMs: Math.max(0, intOf(orphanSweepMs, ONEOFF_ORPHAN_SWEEP_MS)),
      minAgeMs: Math.max(0, intOf(orphanMinAgeMs, ONEOFF_ORPHAN_MIN_AGE_MS)),
      maxPerTick: releaseBudget,
      maxCandidates: Math.max(1, intOf(maxOrphanCandidates, DEFAULT_MAX_ORPHAN_CANDIDATES)),
    })
    : null;

  /** (1) adoption — the hook left here wins when a caller supplies one. */
  async function runAdopt(stats) {
    if (typeof adoptStep === 'function') {
      stats.adopted = intOf(await adoptStep({ ledger, effects, now: nowMs() }), 0);
      return;
    }
    if (adopt) await adopt(stats);
  }

  // ── (1c): a `spawning` row whose session never appeared ────────────────────────────────

  /**
   * The second half: a row still `spawning` — the door wrote its intent and crashed before
   * `bind` — whose session does not exist after `spawnGraceMs` is resolved `dropped/spawn_incomplete`.
   * The window is what makes this safe to run beside a live spawn: a row created seconds ago is left
   * alone, and one that never produced a session is not allowed to hold a worktree for ever.
   */
  async function endIncompleteSpawns(stats) {
    for (const row of ledger.open({ states: ['spawning'] })) {
      try {
        if (stringOf(row.ctm_session_id)) continue;
        if (nowMs() - intOf(row.created_at, 0) < spawnGrace) continue;
        ledger.end(row.id, { state: 'dropped', reason: 'spawn_incomplete' });
        stats.ended += 1;
      } catch (error) {
        stats.errors += 1;
        warn(`[oneoff] spawn-incomplete resolution for ${row.id} failed: ${messageOf(error)}`);
      }
    }
  }

  /** (1d): the orphan pass — at most once per sweep interval, through the SAME release path. */
  async function runOrphan(stats) {
    if (orphan) await orphan(stats);
  }



  /** (1b) progress + ladder — a later step. */
  async function runProgress(stats) {
    if (typeof progressStep !== 'function') return;
    await progressStep({ ledger, effects, now: nowMs(), stats });
  }

  /**
   * (2): the work item closed. This is the coupling to guard against — sessions can
   * outlive the fix request they served. Every `running` attempt whose work item is closed
   * moves to `ending`; the disposition below decides what that means for the branch.
   */
  async function endOnWorkItemClose(stats) {
    for (const row of ledger.open({ states: ['running'] })) {
      try {
        if (!(await workClosed(row))) continue;
        ledger.beginEnd(row.id, { why: 'work_item_closed' });
        stats.ended += 1;
      } catch (error) {
        stats.errors += 1;
        warn(`[oneoff] work-item check for ${row.id} failed: ${messageOf(error)}`);
      }
    }
  }

  /** (3): the 24 h backstop. Reaching it ends the attempt through the normal disposition. */
  async function endOnHardCap(stats) {
    for (const row of ledger.open({ states: ['running'] })) {
      try {
        if (nowMs() < intOf(row.hard_cap_at, Infinity)) continue;
        ledger.beginEnd(row.id, { why: 'hard_cap' });
        stats.ended += 1;
      } catch (error) {
        stats.errors += 1;
        warn(`[oneoff] hard-cap end for ${row.id} failed: ${messageOf(error)}`);
      }
    }
  }

  /** (4): the finalizer — `ending` → ONE terminal state, always with the reason it happened. */
  async function terminalizeEnding(stats) {
    for (const row of ledger.open({ states: ['ending'] })) {
      try {
        const disposition = await dispositionOf(attemptArgs(row), { git });
        const decision = await terminalDecisionFor(row, disposition);
        ledger.end(row.id, { state: decision.state, reason: decision.reason });
        stats.ended += 1;
        if (decision.state === 'escalated') {
          stats.escalated += 1;
          await escalateOnce(row, decision.reason);
        }
        await countFailedAttempt(row, decision.reason, stats);
      } catch (error) {
        stats.errors += 1;
        warn(`[oneoff] attempt ${row.id} could not reach a terminal state: ${messageOf(error)}`);
      }
    }
  }

  /**
   * A ladder end IS a failed attempt. When a `red_fixer` attempt
   * reaches a terminal state for a reason only the ladder produces — `loop:<tool>`, `stuck:<rung>`, or
   * the `hard_cap` — the fix request it served gets ONE `failed` outcome, through the SAME writer
   * `lib/landing-fix-sessions.js#endAttempt` uses (`fixRequest.recordAttempt`, built here as
   * `workItems.onAttemptEnded`). That is what makes two stuck attempts on one request escalate to the
   * owner exactly once: `planFixer`'s `FIXER_MAX_FAILED_ATTEMPTS = 2` counts those records.
   *
   * IDEMPOTENT BY CONSTRUCTION: this runs at the ONE transition out of `ending`, and a row that has
   * already reached a terminal state is never in that set again. The writer itself also refuses to
   * record a second outcome for the same session (see lib/api/fleet.js), so a retried tick or a second
   * reaper cannot double-count.
   */
  async function countFailedAttempt(row, reason, stats) {
    const writer = workItems && typeof workItems.onAttemptEnded === 'function' ? workItems.onAttemptEnded : null;
    if (!writer) return;
    const text = stringOf(reason);
    if (stringOf(row.family) !== 'red_fixer') return;
    if (text !== 'hard_cap' && !text.startsWith('loop:') && !text.startsWith('stuck:')) return;
    try {
      await writer(row, text);
    } catch (error) {
      // REPORT: the ledger row is already terminal and correct; a failed request record is retried by
      // the fixer's own `failedAttempts` path on the next attempt, and must not fail the tick.
      stats.errors += 1;
      warn(`[oneoff] failed-attempt record for ${row.id} failed: ${messageOf(error)}`);
    }
  }

  /**
   * In the order the owner's decisions put it: a dirty tree is the loudest outcome (the owner
   * is told once and the worktree is KEPT), then "the work is on base", then "the work item closed",
   * then plain dropped. The attempt's own reason (the fixer's `gone`/`budget`/`idle`, the
   * `work_item_closed`, the `hard_cap`) is preserved when it has one.
   */
  async function terminalDecisionFor(row, disposition) {
    const why = stringOf(row.reason);
    if (disposition.dirtyFiles > 0) return { state: 'escalated', reason: `uncommitted_changes:${disposition.dirtyFiles}` };
    if (await landed(row, disposition)) return { state: 'landed', reason: why || 'landed' };
    if (await workClosed(row)) return { state: 'superseded', reason: why || 'work_item_closed' };
    return { state: 'dropped', reason: why || 'dropped' };
  }

  /**
   * (5) step 1: a terminal attempt's session closes NOW — the state the reaper just
   * decided is terminal is the state the close reason names (`oneoff_landed`, `oneoff_dropped`, …).
   */
  async function closeTerminal(stats) {
    for (const row of ledger.open({ states: ONEOFF_TERMINAL_STATES })) {
      try {
        const outcome = await closeSessionNow(row);
        if (outcome === true) stats.closed += 1;
        else if (typeof outcome === 'string' && outcome.startsWith('deferred:')) {
          warn(`[oneoff] close of attempt ${row.id} is blocked by ${outcome.slice('deferred:'.length)}; retrying next tick`);
        }
        // `skipped:owner_claimed:<reason>` is deliberately NEITHER counted as closed NOR warned
        // here — no close happened, and the line would repeat on every 60 s tick for an attempt the
        // release step below disowns exactly once (its own one-line report).
      } catch (error) {
        stats.errors += 1;
        warn(`[oneoff] session close for ${row.id} failed: ${messageOf(error)}`);
      }
    }
  }

  /** The branch tip the archive ref must hold, or '' when the branch is already gone. */
  async function branchTip(repoRoot, branch) {
    try {
      return stringOf(await git(['rev-parse', branch], { cwd: repoRoot })).trim();
    } catch (error) {
      // expected: the branch was deleted by another actor between the disposition read and the
      // archive — a release must then stop, not invent a sha (the row stays unreaped and retries).
      void error;
      return '';
    }
  }

  /**
   * (6) steps 2..5 for ONE terminal row, in the fixed order: archive the commits the branch
   * holds before anything is deleted, remove the worktree WITHOUT `--force`, delete the branch only
   * when it is merged into base or its tip is archived, then stamp the row reaped. Any throw leaves
   * the row unreaped: the next tick retries from the top, and nothing was destroyed twice.
   */
  async function releaseOne(row, stats) {
    const args = attemptArgs(row);
    const released = { session: false, worktree: false, branch: false, archiveRef: false };
    const session = await closeSessionNow(row);
    released.session = session;
    if (typeof session === 'string' && session.startsWith('deferred:')) {
      // The session is still live. Nothing else may be released while the close is
      // refused, and the next tick retries (a blocked close must never become a removed worktree).
      return false;
    }
    if (typeof session === 'string' && session.startsWith('skipped:owner_claimed:')) {
      // The session is the OWNER's or a PROGRAM's, re-read at the act. Nothing is
      // destroyed — no git call, no removal, no branch delete, no disposition read — and the row is
      // stamped reaped with the same skip on every released field, so the ledger stops tracking a
      // session it does not own and no later tick revisits it. Reported ONCE, here.
      const disowned = { session, worktree: session, branch: session, archiveRef: session };
      ledger.markReaped(row.id, disowned);
      stats.disowned = intOf(stats.disowned, 0) + 1;
      warn(`[oneoff] attempt ${row.id} disowned: session ${stringOf(row.ctm_session_id)} ${session}`);
      return true;
    }
    // `stats.closed` is counted by step (5), which already ran for every terminal row this tick.

    const disposition = await dispositionOf(args, { git });

    // Step 2 — the commits the queue cannot lose, archived create-only before the branch goes.
    let archiveRef = stringOf(row.archive_ref);
    if (archiveRef) {
      released.archiveRef = archiveRef;
    } else if (disposition.uniqueCommits.length) {
      const write = effect('writeArchiveRef');
      if (!write) throw typedError('oneoff_effect_unwired', 'effects.writeArchiveRef is not wired');
      const tip = await branchTip(args.repoRoot, args.branch);
      if (!tip) throw typedError('oneoff_branch_tip_missing', `attempt ${row.id}: branch ${args.branch} has no resolvable tip`);
      archiveRef = `${ARCHIVE_REF_PREFIX}${row.id}`;
      await write({ repoRoot: args.repoRoot, ref: archiveRef, sha: tip });
      if (typeof ledger.setArchiveRef === 'function') ledger.setArchiveRef(row.id, archiveRef);
      released.archiveRef = archiveRef;
    } else {
      released.archiveRef = 'skipped:no_commits';
    }

    // Step 3 — never `--force`, never the main checkout.
    if (!disposition.worktreeExists) {
      released.worktree = 'skipped:absent';
    } else if (disposition.isMainCheckout) {
      released.worktree = 'skipped:main_checkout';
    } else if (disposition.dirtyFiles > 0) {
      released.worktree = `skipped:dirty:${disposition.dirtyFiles}`;
    } else {
      const remove = effect('removeWorktree');
      if (!remove) throw typedError('oneoff_effect_unwired', 'effects.removeWorktree is not wired');
      await remove({ repoRoot: args.repoRoot, worktreePath: args.worktreePath, force: false });
      released.worktree = true;
    }

    // Step 4 — `branch -D` only when the work is on base or its tip is archived, and only once
    // the worktree that had it checked out is actually gone: git refuses the delete otherwise, and a
    // dirty tree the reaper deliberately kept (step 3) must keep its branch with it.
    const worktreeGone = !disposition.worktreeExists || released.worktree === true;
    if (!args.branch) {
      released.branch = 'skipped:no_branch';
    } else if (!(disposition.mergedIntoBase || archiveRef)) {
      released.branch = 'skipped:unmerged';
    } else if (!worktreeGone) {
      released.branch = 'skipped:worktree_kept';
    } else {
      const del = effect('deleteBranch');
      if (!del) throw typedError('oneoff_effect_unwired', 'effects.deleteBranch is not wired');
      await del({ repoRoot: args.repoRoot, branch: args.branch });
      released.branch = true;
    }

    // Step 5 — the row is released, and the record says what actually happened to each resource.
    ledger.markReaped(row.id, released);
    stats.released += 1;
    return true;
  }

  async function releaseTerminal(stats) {
    let budget = releaseBudget;
    for (const row of ledger.terminalUnreaped({ olderThanMs: ttl })) {
      if (budget <= 0) break;
      budget -= 1;
      try {
        await releaseOne(row, stats);
      } catch (error) {
        stats.errors += 1;
        warn(`[oneoff] release of attempt ${row.id} failed and will be retried: ${messageOf(error)}`);
      }
    }
  }

  /**
   * The one line an operator reads: counts only, no ids, no paths. The ladder
   * counters are the ladder's — they are read off the tick's own stats so the line's shape never changes.
   */
  function logTick(stats) {
    const live = ledger.open({ states: ONEOFF_LIVE_STATES });
    const ending = live.filter((row) => row.state === 'ending').length;
    const unreaped = ledger.terminalUnreaped({ olderThanMs: 0 }).length;
    const line = `[oneoff] open=${live.length} ending=${ending} noProgress=${intOf(stats.noProgress, 0)} `
      + `laddered=${intOf(stats.laddered, 0)} unreaped=${unreaped} adopted=${intOf(stats.adopted, 0)}`;
    if (logger && typeof logger.log === 'function') logger.log(line);
  }

  /**
   * One pass. Never throws — every step is caught on its own (REPORT) and the next tick retries
   * whatever was left, so a slow or broken step can never stop the timer.
   * @returns {Promise<{adopted: number, orphaned: number, ended: number, closed: number,
   *                    released: number, escalated: number, errors: number, disowned: number}>}
   */
  async function tick() {
    if (running) return zeroStats();
    running = true;
    const stats = zeroStats();
    try {
      await runAdopt(stats);
      await endIncompleteSpawns(stats);
      await runOrphan(stats);
      await runProgress(stats);
      await endOnWorkItemClose(stats);
      await endOnHardCap(stats);
      await terminalizeEnding(stats);
      await closeTerminal(stats);
      await releaseTerminal(stats);
    } catch (error) {
      stats.errors += 1;
      warn(`[oneoff] tick failed: ${messageOf(error)}`);
    } finally {
      running = false;
    }
    try {
      logTick(stats);
    } catch (error) {
      // REPORT: the census line is diagnostics; a ledger read that fails under it must not lose the
      // tick's own outcome.
      warn(`[oneoff] census line failed: ${messageOf(error)}`);
    }
    return stats;
  }

  function start() {
    if (timer || typeof setInterval !== 'function') return;
    timer = setInterval(() => {
      tick().catch((error) => {
        /* REPORT: tick() catches per step, so this is unreachable in practice — it exists so an
           unexpected throw cannot kill the timer and silently stop every release. */
        warn(`[oneoff] reaper tick threw: ${messageOf(error)}`);
      });
    }, intervalMs);
    // Unref'd: an optional background timer must never hold CTM open.
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  return { start, stop, tick };
}

module.exports = {
  createOneOffReaper,
  ARCHIVE_REF_PREFIX,
  DEFAULT_MAX_PER_TICK,
  // Exported so the census can print the same candidate ceiling the pass uses.
  DEFAULT_MAX_ORPHAN_CANDIDATES,
};
