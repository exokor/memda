'use strict';

// Shared polling helper. Both projects hand-roll a
// poll-until-truthy loop (server-fixture readiness, restart-loop tests,
// approval-delivery tests, etc). This is the ONE implementation: a bare
// predicate poller (waitFor) and an HTTP-2xx poller built on it (waitForHttpOk).
// Zero deps, CommonJS, node:http only (no fetch).

const http = require('node:http');

// Clock/load-independent tests (the load-independence rule):
// a test-side wait deadline is a HANG GUARD, not a verdict -- it sits just under the
// runner's own ceiling for the file so a genuinely hung wait still fails with a named
// label before that ceiling kills the file anonymously (the ceiling is
// whichever of the file's tier budget and its silent-file stall grace is LOWER -- see
// the rule below).
//
// "just under the file's budget" is NOT enough -- the runner also kills a
// SILENT file well before its own timeout. tools/test-process-launcher.js
// effectivePostTestStallGraceMs(fileTimeoutMs) = max(POST_TEST_STALL_GRACE_FLOOR_MS,
// floor(fileTimeoutMs / 2)) (30_000 / 150_000 / 450_000 at unit/integration/e2e), and
// an exit-hang killed by THAT grace comes back as `postTestStall: true` with no named
// wait-failure label. So the guard must sit under BOTH ceilings:
//
//   hangGuardMsFor(file) = floor(HANG_GUARD_FRACTION
//     * min(budget, max(POST_TEST_STALL_GRACE_FLOOR_MS, floor(budget / 2))))
//
// -> unit 27_000, integration 135_000, e2e/slow 405_000 (an env budget override runs
// through the same formula). POST_TEST_STALL_GRACE_FLOOR_MS duplicates the launcher's
// DEFAULT_POST_TEST_STALL_GRACE_MS for the same reason TIER_FILE_TIMEOUT_MS is
// duplicated below (this file ships in the create-memda runtime payload); the parity
// test in tests/wait-for.test.js holds the duplicate against the launcher's real code.
const HANG_GUARD_FRACTION = 0.9;
const POST_TEST_STALL_GRACE_FLOOR_MS = 30_000;

// The greedy `.*` prefix makes the match the LAST tier-root segment in the path, so
// `/x/tests/foo/tests-integration/a.test.js` classifies as tests-integration.
const TEST_ROOT_RE = /^(?:.*\/)?(tests-slow|tests-e2e|tests-integration|tests)\/(.+)$/;

// Per-file `--test-timeout` budget by tier. MUST equal tools/lib-test-env.js
// TIER_FILE_TIMEOUT_MS (tests/wait-for.test.js asserts deep equality and per-path
// parity). Duplicated instead of required because this file ships in the
// create-memda public runtime payload (packages/installer/lib/build-surface.js) and
// tools/lib-test-env.js is test-only infrastructure that does NOT ship; the public
// runtime closure guard (tools/check-public-runtime-closure.js) refuses any relative
// load that does not resolve inside the payload.
const TIER_FILE_TIMEOUT_MS = Object.freeze({ unit: 60_000, integration: 300_000, e2e: 900_000, slow: 900_000 });

// Mirrors lib-test-env.js tierForFile for a path already reduced to `<tier-root>/<rest>`.
function tierForTestRoot(root, rest) {
  if (root === 'tests-slow') return 'slow';
  if (root === 'tests-e2e') return 'e2e';
  if (root === 'tests-integration') return 'integration';
  if (rest.startsWith('rendering/')) return 'e2e';
  return 'unit';
}

function hangGuardMsFor(file = process.argv[1], { env = process.env } = {}) {
  if (typeof file !== 'string' || file === '') return null;
  const match = TEST_ROOT_RE.exec(file.replace(/\\/g, '/'));
  if (!match) return null;
  // Same override rule as lib-test-env.js fileTimeoutMsFor: a positive safe integer
  // in the chosen env key wins over the tier default.
  const envKey = env.CTM_TEST_FILE_TIMEOUT_MS !== undefined ? 'CTM_TEST_FILE_TIMEOUT_MS' : 'MEMDA_TEST_FILE_TIMEOUT_MS';
  let budget = TIER_FILE_TIMEOUT_MS[tierForTestRoot(match[1], match[2])];
  const raw = env[envKey];
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) budget = parsed;
  }
  // The guard is under the launcher's silent-file stall grace as well as the
  // file budget -- see the rule at the top of this file.
  const stallGraceMs = Math.max(POST_TEST_STALL_GRACE_FLOOR_MS, Math.floor(budget / 2));
  return Math.floor(HANG_GUARD_FRACTION * Math.min(budget, stallGraceMs));
}

// waitFor(predicate, opts) polls `predicate()` every `intervalMs` until it
// returns a truthy value (resolves with that value) or the attempt budget
// (Math.floor(timeoutMs / intervalMs) + 1 calls) is exhausted (rejects).
// `predicate` may return a promise; a rejection from `predicate` propagates
// immediately rather than being retried.
//
// Deliberately attempt-count-bounded rather than Date.now()-deadline-bounded:
// the only clock this touches is setTimeout, so a caller can drive the whole
// loop deterministically under `t.mock.timers.enable({ apis: ['setTimeout'] })`
// without also having to fake Date.
//
// The default `timeoutMs` is a hang guard, not a verdict: inside a test file it
// is 90% of that file's tier budget (hangGuardMsFor), evaluated per call, and
// 10_000 everywhere else. An optional `signal` (AbortSignal) stops polling and
// rejects with `waitFor: <label> aborted` (cause = signal.reason).
//
// NORMALIZATION RULE: the timeout is normalized BEFORE the attempt budget is
// computed. `null`, `undefined`, a non-finite number and any number <= 0 all mean
// "no usable timeout" and resolve to the documented default above --
// `hangGuardMsFor() ?? 10_000`. Only a positive finite number is used unchanged.
// This matters because a destructuring default applies ONLY to `undefined`, while
// the documented call shape at many call sites is an explicit
// `timeoutMs: hangGuardMsFor()`, and hangGuardMsFor returns null outside a test
// file (e.g. the bundled runner, where process.argv[1] is the bundle entry): a raw
// null would give `Math.floor(null / intervalMs) + 1 === 1`, i.e. a single poll,
// and reject with `... not satisfied within nullms`. hangGuardMsFor's own contract
// (null = "not inside a test file") is unchanged.
function normalizeTimeoutMs(timeoutMs) {
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs;
  return hangGuardMsFor() ?? 10_000;
}

function waitFor(predicate, { timeoutMs, intervalMs = 25, label = 'condition', setTimeoutFn = setTimeout, signal } = {}) {
  const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs);
  const maxAttempts = Math.floor(effectiveTimeoutMs / intervalMs) + 1;
  return new Promise((resolve, reject) => {
    let attempts = 0;
    let last;
    let settled = false;
    let timer = null;

    function abortError() {
      return new Error(`waitFor: ${label} aborted`, { cause: signal.reason });
    }
    function onAbort() {
      if (timer !== null && setTimeoutFn === setTimeout) clearTimeout(timer);
      timer = null;
      settle(reject, abortError());
    }
    function settle(fn, value) {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    }

    function tick() {
      timer = null;
      if (settled) return;
      attempts += 1;
      let result;
      try {
        result = predicate();
      } catch (err) {
        settle(reject, err);
        return;
      }
      Promise.resolve(result).then((value) => {
        if (settled) return;
        last = value;
        if (value) {
          settle(resolve, value);
          return;
        }
        if (attempts >= maxAttempts) {
          settle(reject, new Error(`waitFor: ${label} not satisfied within ${effectiveTimeoutMs}ms; last=${String(last)}`));
          return;
        }
        try { timer = setTimeoutFn(tick, intervalMs); } catch (error) { settle(reject, error); }
      }, (err) => settle(reject, err));
    }

    if (signal) {
      if (signal.aborted) {
        settle(reject, abortError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    tick();
  });
}

// waitForHttpOk(url, opts) polls `url` via node:http.get until it responds
// with a 2xx status. A connection error (server not up yet) counts as "not yet
// satisfied" rather than a rejection, so the poll keeps retrying until the
// deadline. `opts` is forwarded to waitFor (timeoutMs/intervalMs/label).
function waitForHttpOk(url, opts = {}) {
  const label = opts.label || `HTTP GET ${url}`;
  return waitFor(() => new Promise((resolve) => {
    const req = http.get(url, (res) => {
      const ok = typeof res.statusCode === 'number' && res.statusCode >= 200 && res.statusCode < 300;
      res.resume(); // drain so the socket can be reused/closed
      resolve(ok ? res.statusCode : false);
    });
    req.on('error', () => resolve(false));
  }), { ...opts, label });
}

module.exports = { waitFor, waitForHttpOk, hangGuardMsFor, HANG_GUARD_FRACTION, POST_TEST_STALL_GRACE_FLOOR_MS, TIER_FILE_TIMEOUT_MS };
