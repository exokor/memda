'use strict';

/* ------------------------------------------------------------------------------------------------
 * THE COORDINATOR'S ROWLESS POKE (the SENDER half).
 *
 * THE DEFECT THIS CLOSES. The coordinator issues the credentials members use to reach each other
 * (rows: `peer.memberKey`, the LAN pin, relay origins, urls, membership), but it had no way to say
 * "the directory moved" — a member only ever PULLED, at most once per 300 s, so a member could miss
 * another member's key for five minutes, or forever if its read kept failing.
 *
 * THE FIX. After a write that bumps the directory revision, the ROOT (and only the root — a standby
 * mirrors, it does not issue) fans out one bounded, row-less poke to every enabled pool row except
 * itself. The poke carries no row, so a forged one can at worst cost a receiver one extra
 * authenticated read from the real coordinator. Every dial rides the same per-target peer credential
 * and bounded transport the announcement ladder uses; a target the root cannot reach is logged ONCE
 * per target per rev and never retried — the 300 s pull is the backstop.
 *
 * WHY THIS FILE EXISTS. The logic lived in lib/population-directory.js and pushed that file past its
 * 1500-line cap, so it moved here whole.
 *
 * WHAT THIS MODULE IS NOT. No timer of its own beyond the 2000 ms coalescing window, no schedule, no
 * retry loop, no configuration, no identity, no row store: the directory core hands it read-only
 * accessors (see `createPokeSender`), so this file requires the directory core NOTHING — one edge
 * (population-directory.js -> this file), no cycle, and the core keeps its own require graph.
 * ---------------------------------------------------------------------------------------------- */

/** The poke route the coordinator dials — the SAME literal lib/api/population-directory.js registers. */
const DIRECTORY_CHANGED_PATH = '/api/pool/directory/changed';
// The fan-out bounds: one dial per target inside this deadline, at most this many dials in
// flight, and at most one fan-out per window (carrying the latest rev seen in it).
const DIRECTORY_POKE_DEADLINE_MS = 5000;
const DIRECTORY_POKE_CONCURRENCY = 4;
const DIRECTORY_POKE_COALESCE_MS = 2000;

/**
 * The poke route's own two refusals and their statuses. The directory family's
 * BUSINESS_STATUS table holds the family's codes; these two belong to THIS route's contract, so they
 * live with the poke and lib/api/population-directory.js reads them off the core's re-export.
 */
const POKE_FAIL_STATUS = Object.freeze({ bad_poke: 400, directory_poke_not_coordinator: 403 });

/** A fresh coalescing/courtesy ledger — one per sender (reset by `resetForTests`). */
function _emptyState() {
  return { pendingRev: 0, timer: null, flush: null, loggedRev: null, logged: null };
}

/**
 * Build the sender over the directory core's read-only seams.
 *
 * @param {object} accessors
 *   `deps()`               the core's injected deps (`{now,setTimer,clearTimer,pokeHeadersFor,pokeTransport}`)
 *   `currentConfiguration()`/`selfInstanceId()`/`roleFor(assignment, self)`  identity + role, never cached here
 *   `listRows()`           the registered machine rows (already the caller's own snapshot)
 *   `isPoolMember(id)`     the pool-membership predicate; only members are poked
 *   `isStrictId(id)`       the id gate the rest of the module uses
 *   `pinnedRootBase(id)`   the target's row-pinned base url ('' when the row pins none)
 *   `requestJson(args)`    the bounded transport the announcement ladder already uses
 * @returns {{pokeMembers: (rev: number) => Promise<object>, resetForTests: () => void, reexports: object}}
 *   `reexports` is EXACTLY the set of names lib/population-directory.js spreads into its own
 *   `module.exports` (`pokeMembers` plus the four poke constants), so that capped file can re-export
 *   the poke surface in ONE line and never keep a second copy of it.
 */
function createPokeSender(accessors = {}) {
  const A = accessors;
  const deps = () => {
    const value = typeof A.deps === 'function' ? A.deps() : null;
    return value && typeof value === 'object' ? value : {};
  };
  let state = _emptyState();

  function _timerSet(fn, ms) {
    const injected = deps().setTimer;
    if (typeof injected === 'function') return injected(fn, ms);
    const handle = setTimeout(fn, ms);
    if (handle && typeof handle.unref === 'function') handle.unref();
    return handle;
  }

  function _timerClear(handle) {
    const injected = deps().clearTimer;
    if (typeof injected === 'function') return injected(handle);
    return clearTimeout(handle);
  }

  /**
   * This machine's credential for ONE poke target (the per-target rule), `{}` safe on any fault.
   * INJECTED ONLY, exactly like lib/owner-machine-channel.js: the credential builder lives in
   * lib/remote-machine-create.js, and a literal `require('./remote-machine-create')` here would add the
   * static edge lib/population-directory.js -> lib/remote-machine-create.js, pulling that module's
   * closure (packages/shared/platform/process-tree.js, packages/shared/github-paths.js) into every test that reaches the
   * directory core and pushing packages/shared/github-paths.js past the 25 % hub ceiling
   * (tools/test-reach-lint.js). The composition wires the SAME builder through
   * lib/api/population-directory.js `configure({ pokeHeadersFor })` (lib/api/machine-pool.js,
   * lib/api/machines/parts/01-self-hub.js). Unwired, no credential is resolved: the poke goes out
   * anonymous and is refused (logged once per target) — it never guesses.
   */
  function _headersFor(instanceId) {
    const injected = deps().pokeHeadersFor;
    if (typeof injected === 'function') {
      try { return injected(instanceId) || {}; } catch { return {}; }
    }
    return {}; // unwired: no credential — the poke is sent anonymous and refused, never guessed
  }

  /** A fixed-size worker pool: at most `limit` workers run at once, and one target's throw never stops the rest. */
  async function _mapConcurrent(items, limit, worker) {
    const queue = items.slice();
    const width = Math.max(1, Math.min(limit, queue.length || 1));
    const runners = [];
    for (let index = 0; index < width; index += 1) {
      runners.push((async () => {
        for (;;) {
          const next = queue.shift();
          if (next === undefined) return;
          try {
            await worker(next);
          } catch (error) {
            // REPORT: a throw here must not abandon the rest of the fan-out (and never fails the write
            // that triggered it), so it is logged and the next target runs.
            console.error(`[population-directory] poke fan-out worker threw: ${(error && error.message) || error}`);
          }
        }
      })());
    }
    await Promise.all(runners);
  }

  /** ONE poke dial: the row-pinned base url, the receiver's current pool secret, a 5 s deadline. */
  async function _send({ target, rev, assignmentRevision }) {
    const base = A.pinnedRootBase(target);
    if (!base) return { ok: false, status: 0, code: 'directory_unavailable' };
    const body = { rev, assignmentRevision };
    const headers = _headersFor(target);
    const transport = deps().pokeTransport;
    const send = transport && typeof transport.postPoke === 'function'
      ? transport.postPoke
      : (args) => A.requestJson({ ...args, pathname: DIRECTORY_CHANGED_PATH, method: 'POST' });
    try {
      return await send({ baseUrl: base, body, headers, deadlineMs: DIRECTORY_POKE_DEADLINE_MS });
    } catch {
      return { ok: false, status: 0, code: 'directory_transport_failed' };
    }
  }

  /** The one fan-out: one poke per enabled non-self pool MEMBER row, bounded concurrency, no retries. */
  async function _fanOut(rev) {
    const configuration = A.currentConfiguration();
    const self = A.selfInstanceId();
    const assignmentRevision = Number(configuration && configuration.revision) || 0;
    const targets = A.listRows()
      .filter((row) => {
        const id = String((row && row.instanceId) || '');
        return !!id && id !== self && A.isStrictId(id) && Number((row && row.enabled) ?? 1) !== 0
          // A registered row that is NOT a pool member (a legacy env-token box that never joined) is no
          // poke target: it holds no pool secret, so dialling it with the pool bearer is refused — and it
          // leaks the pool's existence to a non-member (the pool-pairing rule). Unwired = no target.
          && typeof A.isPoolMember === 'function' && A.isPoolMember(id) === true;
      })
      .map((row) => String(row.instanceId));
    // A fresh rev opens a fresh log ledger, so "logged once per target per rev" is bounded by the table.
    if (state.loggedRev !== rev) { state.loggedRev = rev; state.logged = new Set(); }
    const result = { ok: true, rev, targets: targets.length, poked: 0, failed: 0 };
    await _mapConcurrent(targets, DIRECTORY_POKE_CONCURRENCY, async (target) => {
      const answer = await _send({ target, rev, assignmentRevision });
      if (answer && answer.ok) { result.poked += 1; return; }
      result.failed += 1;
      const code = String((answer && answer.code) || 'directory_transport_failed');
      // A 404 (a member on an older build with no such route) is NORMAL — debug only.
      if (Number(answer && answer.status) === 404 || code === 'directory_poke_unsupported') {
        console.debug(`[population-directory] poke ${target} unsupported: ${code}`);
        return;
      }
      if (state.logged.has(target)) return;
      state.logged.add(target);
      console.error(`[population-directory] poke ${target} failed: ${code}`);
    });
    return result;
  }

  /**
   * The ROOT tells its members the directory changed. Only the pinned PRIMARY
   * fans out — a standby mirrors the coordinator's directory and issues nothing of its own.
   *
   * COALESCE: at most one fan-out per DIRECTORY_POKE_COALESCE_MS, carrying the LATEST rev. A
   * bump inside the window folds into the pending fan-out (updating the rev it will carry) instead of
   * scheduling a second; the returned promise resolves with the fan-out that actually ran, so two bumps
   * within the window resolve with the same single fan-out.
   *
   * @returns {Promise<{ok: boolean, rev: number, targets: number, poked: number, failed: number, skipped?: string}>}
   */
  function pokeMembers(rev) {
    const configuration = A.currentConfiguration();
    const assignment = configuration && configuration.configured === true ? configuration.assignment : null;
    const self = A.selfInstanceId();
    if (!assignment || !self || A.roleFor(assignment, self) !== 'primary') {
      return Promise.resolve({ ok: true, rev: Number(rev) || 0, targets: 0, poked: 0, failed: 0, skipped: 'not_root' });
    }
    const latest = Number(rev) || 0;
    // A fan-out is already pending: fold this rev in (the latest wins) — never a second timer, never a
    // second fan-out inside the window.
    if (state.timer !== null) {
      state.pendingRev = Math.max(state.pendingRev, latest);
      return state.flush;
    }
    state.pendingRev = latest;
    state.flush = new Promise((resolve) => {
      state.timer = _timerSet(() => {
        state.timer = null;
        const carried = state.pendingRev;
        state.pendingRev = 0;
        _fanOut(carried).then(resolve, resolve);
      }, DIRECTORY_POKE_COALESCE_MS);
    });
    return state.flush;
  }

  /** Drop any pending window and the courtesy ledger (tests only — the core resets this from `_resetForTests`). */
  function resetForTests() {
    if (state.timer !== null) {
      try { _timerClear(state.timer); } catch { /* expected: a timer the test already consumed */ }
    }
    state = _emptyState();
  }

  return {
    pokeMembers,
    resetForTests,
    // The names lib/population-directory.js re-exports verbatim (see the doc block above).
    reexports: {
      pokeMembers,
      DIRECTORY_CHANGED_PATH,
      DIRECTORY_POKE_DEADLINE_MS,
      DIRECTORY_POKE_CONCURRENCY,
      DIRECTORY_POKE_COALESCE_MS,
      POKE_FAIL_STATUS,
    },
  };
}

module.exports = {
  createPokeSender,
  DIRECTORY_CHANGED_PATH,
  DIRECTORY_POKE_DEADLINE_MS,
  DIRECTORY_POKE_CONCURRENCY,
  DIRECTORY_POKE_COALESCE_MS,
  POKE_FAIL_STATUS,
};
