'use strict';

// ── Coalescing the primary CTM's self-restarts ───────────────────────────────────
//
// The coalescing policy end to end through `tools/fleet-apply.js`'s LOCAL mode (the helper whose
// launch tests-integration/landing-data-home-pin.test.js covers), over a real scratch repository
// and the same injectable seams the
// fleet tests use (injected `now`, `sleepImpl`, `fetchImpl`, `runGit`). The related cases live in
// tests-integration/fleet-apply.test.js; that file sits at its 1500-line
// `lint/file-size.config.json` cap, which this change may not raise, so they live in their own file in
// the same tier. The `{hold}` contract they depend on is unit-tested in
// tests/fleet-idle-restart.test.js.
//
// Why coalescing matters: without it every landing schedules its own
// `fleet-apply.js --local <sha>`, so a busy landing window produces a burst of overlapping
// primary restarts and a long tail of degraded service. The policy bounds the rate: a few
// restarts/day, at most a small number in any hour, and a bounded landing -> restart latency.
//
// Nothing here binds a socket, runs npm or touches the real repo: the CTM surface is an injected
// `fetchImpl`, `runCmd` is a no-op, every repository is a temp clone under os.tmpdir(), and the clock
// is injected, so a 120-minute wait costs no wall time.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runFleetApply } = require('../../../tools/fleet-apply');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { MAX_WAIT_MS, MIN_INTERVAL_MS, QUIET_MS } = require('../lib/fleet-restart-coalesce');
const { before: coBefore, after: coAfter } = require('node:test');

describe('coalescing through tools/fleet-apply.js --local', () => {
  let root = '';
  let hub = '';
  let from = '';
  let to = '';

  /** A fixture `git`: the sanitized env is INLINE (tools/tier-placement-lint.js checks the call
   * expression itself) and both dates are pinned when a case wants an OLD change. */
  function coGit(args, cwd, committerDate) {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: sanitizedGitEnv({
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'ctm test',
        GIT_AUTHOR_EMAIL: 'ctm-test@invalid',
        GIT_COMMITTER_NAME: 'ctm test',
        GIT_COMMITTER_EMAIL: 'ctm-test@invalid',
        HOME: root,
        ...(committerDate ? { GIT_AUTHOR_DATE: committerDate, GIT_COMMITTER_DATE: committerDate } : {}),
      }),
    }).trim();
  }

  /** The box's `runGit`: argv array, sanitized env, `{ code, stdout, stderr }` — never a throw. */
  async function coBoxGit(args, { cwd } = {}) {
    try {
      return {
        code: 0,
        stdout: execFileSync('git', args, {
          cwd,
          encoding: 'utf8',
          env: sanitizedGitEnv({
            ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
            GIT_AUTHOR_NAME: 'ctm test', GIT_AUTHOR_EMAIL: 'ctm-test@invalid',
            GIT_COMMITTER_NAME: 'ctm test', GIT_COMMITTER_EMAIL: 'ctm-test@invalid', HOME: root,
          }),
        }),
        stderr: '',
      };
    } catch (error) {
      return {
        code: Number.isInteger(error.status) ? error.status : 1,
        stdout: String(error.stdout == null ? '' : error.stdout),
        stderr: String(error.stderr == null ? '' : error.stderr),
      };
    }
  }

  function coBox(name, at = to) {
    const dir = path.join(root, name);
    coGit(['clone', '--quiet', hub, dir], root);
    coGit(['reset', '--hard', at], dir);
    return dir;
  }

  /** A commit main can advance to inside a case; `committerDate` pins its committer time (W's clock). */
  function commitOnMain(boxDir, message, committerDate) {
    coGit(['commit', '--quiet', '--allow-empty', '-m', message], boxDir, committerDate);
    return coGit(['rev-parse', 'HEAD'], boxDir);
  }

  /**
   * The fake CTM surface as an injected `fetchImpl` (no socket): the gate 409s for the first
   * `blockedPolls` reads, a restart POST is recorded with its requester header and handed to
   * `onRestart` (which decides what /readyz reports afterwards), and /readyz serves `build.sha`.
   */
  function coCtm({ startSha, blockedPolls = 0, onRestart = null }) {
    const state = { readySha: startSha, gatePolls: 0, restarts: [] };
    const reply = (status, body) => ({ status, json: async () => body });
    const fetchImpl = async (url, options) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/api/instance/update-gate') {
        state.gatePolls += 1;
        if (state.gatePolls <= blockedPolls) {
          return reply(409, { ok: false, gate: 'blocked', reason: 'active_sessions_would_be_interrupted', active_sessions: 1 });
        }
        return reply(200, { ok: true, gate: 'clear', reason: 'no_blocking_sessions', active_sessions: 0 });
      }
      if (parsed.pathname === '/api/restart/ctm') {
        const headers = (options && options.headers) || {};
        state.restarts.push({ force: parsed.searchParams.get('force') === 'true', requester: String(headers['X-CTM-Restart-Requester'] || '') });
        if (onRestart) onRestart(state);
        return reply(200, { ok: true, message: 'CTM server restarting...' });
      }
      if (parsed.pathname === '/readyz') return reply(200, { ok: true, status: 'ready', build: { sha: state.readySha } });
      return reply(404, { error: 'not_found' });
    };
    return { state, fetchImpl };
  }

  /** An injected clock: `now()` reads `t`; every injected sleep moves it on by what it was asked. */
  function coClock(startMs) {
    const clock = { t: startMs, sleeps: 0 };
    return { clock, now: () => clock.t, sleepImpl: async (ms) => { clock.sleeps += 1; clock.t += Number.isFinite(ms) ? ms : 0; } };
  }

  /**
   * The local-mode apply options, every collaborator injected: `to` is the box's own HEAD (local
   * mode's contract), `runCmd` installs nothing (a scratch tree has no lockfile to move) and
   * `idlePollMs` is one fake minute — a 120-minute minimum interval is 120 polls and no wall time.
   */
  function coOpts(boxDir, dataDir, ctm, clk, extra = {}) {
    return {
      local: true,
      to: coGit(['rev-parse', 'HEAD'], boxDir),
      repoRoot: boxDir,
      dataDir,
      baseUrl: 'http://ctm.invalid',
      runGit: coBoxGit,
      runCmd: async () => ({ code: 0, stdout: '', stderr: '' }),
      fetchImpl: ctm.fetchImpl,
      now: clk.now,
      sleepImpl: clk.sleepImpl,
      idlePollMs: 60000,
      idleMaxMs: 4 * 3600 * 1000,
      readyTimeoutMs: 0,
      readyPollMs: 1,
      log: () => {},
      ...extra,
    };
  }

  function coDataDir(name) { return fs.mkdtempSync(path.join(os.tmpdir(), `fleet-${name}-`)); }

  coBefore(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fleet-coalesce-'));
    hub = path.join(root, 'hub');
    fs.mkdirSync(hub);
    coGit(['init', '--quiet'], hub);
    coGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], hub);
    fs.writeFileSync(path.join(hub, 'tracked.txt'), 'one\n');
    coGit(['add', '-A'], hub);
    coGit(['commit', '--quiet', '-m', 'A'], hub);
    from = coGit(['rev-parse', 'HEAD'], hub);
    fs.writeFileSync(path.join(hub, 'tracked.txt'), 'two\n');
    coGit(['add', '-A'], hub);
    coGit(['commit', '--quiet', '-m', 'B'], hub);
    to = coGit(['rev-parse', 'HEAD'], hub);
  });

  coAfter(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  });

  test('five heads that land while the policy holds are coalesced into ONE restart, onto the last', async () => {
    const boxDir = coBox('coalesce-five-heads');
    const dataDir = coDataDir('coalesce-five-heads');
    const start = Date.now();
    const clk = coClock(start);
    const ctm = coCtm({ startSha: from, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxDir); } });
    const logs = [];
    const heads = [];
    try {
      const result = await runFleetApply(coOpts(boxDir, dataDir, ctm, clk, {
        log: (line) => logs.push(line),
        // "this box restarted a moment ago": M is unmet for its whole 120 minutes.
        readLastRestartMs: () => start,
        // A landing per poll — the burst the policy exists for (p50 6 landings within an hour).
        sleepImpl: async (ms) => {
          await clk.sleepImpl(ms);
          if (heads.length < 5) heads.push(commitOnMain(boxDir, `head-${heads.length + 1}`));
        },
      }));

      assert.equal(result.code, 0, JSON.stringify(logs));
      assert.equal(result.verdict, 'updated');
      assert.equal(result.to, heads[4], 'the restart is onto the LAST head, not the one the wait started at');
      assert.equal(ctm.state.restarts.length, 1, 'one restart for the whole burst');
      assert.equal(ctm.state.restarts[0].force, false, 'coalescing never forces');
      assert.match(ctm.state.restarts[0].requester, new RegExp(`to=${heads[4].slice(0, 12)}$`));
      assert.equal(logs.filter((line) => line.startsWith('adopted ')).length, 5, `five heads adopted: ${JSON.stringify(logs)}`);
      assert.ok(
        logs.includes(`updated: CTM is running ${heads[4].slice(0, 12)} (coalesced 5 head(s))`),
        `the run reports what it coalesced: ${JSON.stringify(logs)}`,
      );
      assert.ok(clk.clock.sleeps >= 30, `the wait really held (${clk.clock.sleeps} polls)`); /* fake-clock: injected clock, no wall time */
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a restart 60 s ago holds until M passes — one restart, exactly M after the last one', async () => {
    const boxDir = coBox('coalesce-hold-60s');
    const dataDir = coDataDir('coalesce-hold-60s');
    const start = Date.now();
    const clk = coClock(start);
    const restartTimes = [];
    const ctm = coCtm({ startSha: from, onRestart: (state) => { restartTimes.push(clk.clock.t); state.readySha = coGit(['rev-parse', 'HEAD'], boxDir); } });
    try {
      const result = await runFleetApply(coOpts(boxDir, dataDir, ctm, clk, {
        readHeadCommitMs: () => start - QUIET_MS - 60000, // main HAS been quiet (Q met)
        readOldestPendingMs: () => null,                  // no W reading, so W can waive nothing here
        readLastRestartMs: () => start - 60000,           // …but the box restarted a minute ago
      }));

      assert.equal(result.code, 0, JSON.stringify(result));
      assert.equal(result.verdict, 'updated');
      assert.equal(ctm.state.restarts.length, 1, 'exactly one restart — and only after M');
      assert.deepEqual(restartTimes, [start - 60000 + MIN_INTERVAL_MS], 'the restart lands exactly on M');
      assert.equal(ctm.state.gatePolls, 1, 'the gate was never read while the policy held');
      assert.equal(ctm.state.restarts[0].force, false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('with main landing on every poll, W — not Q — is what lets the restart through', async () => {
    const boxDir = coBox('coalesce-w-through');
    const dataDir = coDataDir('coalesce-w-through');
    const start = Date.now();
    // The OLDEST pending change is ten minutes old; HEAD itself is fresh (the newest landing).
    commitOnMain(boxDir, 'pending-old', new Date(start - 600000).toISOString());
    commitOnMain(boxDir, 'pending-new');
    const clk = coClock(start);
    const restartTimes = [];
    const logs = [];
    const ctm = coCtm({ startSha: from, onRestart: (state) => { restartTimes.push(clk.clock.t); state.readySha = coGit(['rev-parse', 'HEAD'], boxDir); } });
    try {
      const result = await runFleetApply(coOpts(boxDir, dataDir, ctm, clk, {
        readLastRestartMs: () => start - MIN_INTERVAL_MS - 60000, // M is satisfied from the first poll
        log: (line) => logs.push(line),
        // Main lands again on every poll, committed AT the injected clock's time: Q is never met, so
        // only W can end this wait.
        sleepImpl: async (ms) => {
          await clk.sleepImpl(ms);
          commitOnMain(boxDir, 'lands-again', new Date(clk.clock.t).toISOString());
        },
      }));

      assert.equal(result.code, 0, JSON.stringify(logs));
      assert.equal(result.verdict, 'updated');
      assert.equal(ctm.state.restarts.length, 1);
      assert.deepEqual(restartTimes, [start + MAX_WAIT_MS - 600000], 'the oldest pending change had to reach W');
      assert.ok(logs.includes('coalescing: ready (max_wait)'), `W is named as the reason: ${JSON.stringify(logs)}`);
      assert.ok(logs.some((line) => line.startsWith('coalescing: quiet_wait ')), `the hold was about quiet: ${JSON.stringify(logs)}`);
      assert.equal(ctm.state.gatePolls, 1, 'the gate was not read until the policy was ready');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('--now restarts as soon as the gate is clear — and a busy gate still blocks it', async () => {
    const start = Date.now();
    const unread = (what) => () => { throw new Error(`the urgent path must not read ${what}`); };

    const boxA = coBox('now-gate-clear-a');
    const dataA = coDataDir('now-gate-clear-a');
    const clkA = coClock(start);
    const logsA = [];
    const ctmA = coCtm({ startSha: from, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxA); } });
    try {
      const result = await runFleetApply(coOpts(boxA, dataA, ctmA, clkA, {
        urgent: true,
        log: (line) => logsA.push(line),
        // All three waits are unmet — and UNREAD: --now skips the reads outright.
        readHeadCommitMs: unread('HEAD'),
        readOldestPendingMs: unread('the pending range'),
        readLastRestartMs: unread('the ledger'),
      }));
      assert.equal(result.code, 0, JSON.stringify(logsA));
      assert.equal(result.verdict, 'updated');
      assert.equal(ctmA.state.restarts.length, 1, 'one restart, immediately');
      assert.equal(ctmA.state.restarts[0].force, false, 'urgent is not force');
      assert.equal(clkA.clock.sleeps, 0, 'no Q/M/W wait at all');
      assert.ok(logsA.includes('coalescing: ready (urgent)'), JSON.stringify(logsA));
    } finally {
      fs.rmSync(dataA, { recursive: true, force: true });
    }

    // …and the gate --now never skips: three blocked reads, then the restart.
    const boxB = coBox('now-gate-clear-b');
    const dataB = coDataDir('now-gate-clear-b');
    const ctmB = coCtm({ startSha: from, blockedPolls: 3, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxB); } });
    try {
      const result = await runFleetApply(coOpts(boxB, dataB, ctmB, coClock(start), { urgent: true }));
      assert.equal(result.code, 0);
      assert.equal(ctmB.state.restarts.length, 1, 'the urgent move still waits for the box to be idle');
      assert.equal(ctmB.state.gatePolls, 4, 'three blocked reads, then the one that cleared');
    } finally {
      fs.rmSync(dataB, { recursive: true, force: true });
    }
  });

  test('Q and M satisfied but the gate busy — no POST until the box is idle', async () => {
    const boxDir = coBox('coalesce-gate-busy');
    const dataDir = coDataDir('coalesce-gate-busy');
    const start = Date.now();
    const logs = [];
    const ctm = coCtm({ startSha: from, blockedPolls: 3, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxDir); } });
    try {
      const result = await runFleetApply(coOpts(boxDir, dataDir, ctm, coClock(start), {
        log: (line) => logs.push(line),
        readHeadCommitMs: () => start - (2 * QUIET_MS),
        readOldestPendingMs: () => start - MAX_WAIT_MS,
        readLastRestartMs: () => start - (2 * MIN_INTERVAL_MS),
      }));

      assert.equal(result.code, 0, JSON.stringify(logs));
      assert.equal(ctm.state.restarts.length, 1);
      assert.equal(ctm.state.gatePolls, 4, 'three blocked reads and the one that cleared');
      assert.deepEqual(
        logs.filter((line) => line.startsWith('coalescing: ')),
        ['coalescing: ready (quiet)'],
        `nothing HELD — the gate was what blocked: ${JSON.stringify(logs)}`,
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a 120-minute hold writes ONE line for the hold and one for the decision to go', async () => {
    const boxDir = coBox('coalesce-120min-hold');
    const dataDir = coDataDir('coalesce-120min-hold');
    const start = Date.now();
    const clk = coClock(start);
    const logs = [];
    const ctm = coCtm({ startSha: from, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxDir); } });
    try {
      const result = await runFleetApply(coOpts(boxDir, dataDir, ctm, clk, {
        log: (line) => logs.push(line),
        readHeadCommitMs: () => start - QUIET_MS, // quiet, exactly
        readOldestPendingMs: () => null,
        readLastRestartMs: () => start,           // M unmet for the whole 120 minutes
      }));

      assert.equal(result.code, 0, JSON.stringify(logs));
      assert.equal(ctm.state.restarts.length, 1);
      const holds = logs.filter((line) => line.startsWith('coalescing: '));
      assert.deepEqual(holds, [
        // Both counters derive from the exported policy, so this reads the same rendering branch
        // whatever M is (M = 120 min renders 7200s, not a stale 1800s).
        `coalescing: min_interval — main quiet ${QUIET_MS / 1000}s/${QUIET_MS / 1000}s, last restart 0s/${MIN_INTERVAL_MS / 1000}s`,
        'coalescing: ready (quiet)',
      ], `one line per decision, not one per poll: ${JSON.stringify(logs)}`);
      assert.ok(clk.clock.sleeps >= 29, `the hold lasted ${clk.clock.sleeps} polls, of which exactly one wrote a line`); /* fake-clock: injected clock, no wall time */
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // ── The validated-boot fence is GONE — a 409 is a plain refusal ──
  //
  // A previous change made the door answer 409 `unvalidated_boot` while the box's HEAD was ahead of
  // `refs/landing/validated/main` (V), i.e. the code is on disk but not yet verified, and a caller
  // DEFERRED it (exit 4, verdict `deferred`). The guard is removed: the box's own door refusing a
  // restart is now the ordinary "the box never went idle" — exit 3, verdict `refused`, the same state
  // write as any other refusal. The unit half (`restartAndConfirm` returning the same `refused` for the
  // removed body and for any other 409) is covered in tests/fleet-idle-restart.test.js.

  // The 409 body that change used to write — kept here as INPUT, so the test proves it is NOT special.
  const OLD_FENCE_BODY = {
    ok: false,
    error: 'unvalidated_boot',
    reason: 'main_ahead_of_validated',
    head: 'c'.repeat(40),
    validated: 'd'.repeat(40),
    hint: 'wait for the post-merge verifier to advance refs/landing/validated/main, or pass allow_unvalidated=1',
  };

  test('a door that answers the removed 409 is a plain refusal (exit 3, `refused`), never a deferral', async () => {
    const boxDir = coBox('fence-409');
    const dataDir = coDataDir('fence-409');
    const start = Date.now();
    const clk = coClock(start);
    const logs = [];
    const ctm = coCtm({ startSha: from });
    // The box's own door: every restart POST is answered by the removed fence body, nothing else changes.
    const posts = [];
    const fetchImpl = async (url, options) => {
      if (String(url).includes('/api/restart/ctm')) {
        posts.push(String(url));
        return { status: 409, json: async () => OLD_FENCE_BODY };
      }
      return ctm.fetchImpl(url, options);
    };
    try {
      const result = await runFleetApply(coOpts(boxDir, dataDir, ctm, clk, {
        fetchImpl,
        log: (line) => logs.push(line),
        // Q, M and W are all satisfied, so the ONLY thing standing in the way is the door's refusal.
        readHeadCommitMs: () => start - (2 * QUIET_MS),
        readOldestPendingMs: () => null,
        readLastRestartMs: () => start - (2 * MIN_INTERVAL_MS),
        idlePollMs: 60000,
        idleMaxMs: 3 * 60000,
      }));

      assert.equal(result.code, 3, `the removed fence is now the ordinary refusal code: ${JSON.stringify(logs)}`);
      assert.equal(result.verdict, 'refused');
      assert.notEqual(result.verdict, 'deferred', 'no deferral verdict survives');
      assert.equal(result.reason, 'busy_timeout', 'the box never went idle: the door refused every POST');
      assert.equal(result.to, coGit(['rev-parse', 'HEAD'], boxDir), 'the target is still the box HEAD');
      assert.equal(ctm.state.restarts.length, 0, 'the box never restarted — the door refused every time');
      assert.ok(posts.length >= 2, `the wait re-POSTed across ticks rather than failing on the first refusal (${posts.length})`);
      assert.deepEqual(
        logs.filter((line) => /deferred|unvalidated|validated/.test(line)),
        [],
        `no fence/deferral line is logged: ${JSON.stringify(logs)}`,
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // ── The post-restart health window, PULL MODE ONLY — a `boot_failed` ledger row (or a build that
  //    crash-loops before it can write one) rolls back with the existing `rollback()`; LOCAL mode
  //    does nothing new (CTM itself alerts). Injected clock/fetch/readOutcome — no socket, no wall
  //  time, no real ledger — pull-fixture and local-fixture cases live here.
  describe('health window rollback', () => {
    /**
     * The pull-mode CTM surface: gate clear, restart POSTs recorded (URL + requester), `/readyz`
     * serving `state.readySha`, and `/livez` reachability driven by `livezUp`. `backupOnce` makes the
     * FIRST rollback restart POST (the 2nd POST overall) answer 409 `backup_in_progress` with a 1 s
     * retry-after, so the retry path is proven end to end.
     */
    function hwCtm({ startSha, livezUp = true, backupOnce = false, onRestart = null }) {
      const state = { readySha: startSha, gatePolls: 0, restarts: [], livezProbes: 0, readyzProbes: 0 };
      const reply = (status, body) => ({ status, json: async () => body });
      const fetchImpl = async (url, options) => {
        const parsed = new URL(String(url));
        const headers = (options && options.headers) || {};
        if (parsed.pathname === '/api/instance/update-gate') {
          state.gatePolls += 1;
          return reply(200, { ok: true, gate: 'clear', reason: 'no_blocking_sessions', active_sessions: 0 });
        }
        if (parsed.pathname === '/api/restart/ctm') {
          state.restarts.push({
            url: String(url),
            force: parsed.searchParams.get('force') === 'true',
            abandon: parsed.searchParams.get('abandon_backup'),
            requester: String(headers['X-CTM-Restart-Requester'] || ''),
          });
          if (backupOnce && state.restarts.length === 2) {
            return reply(409, { ok: false, error: 'backup_in_progress', retry_after_s: 1, message: 'a backup is running' });
          }
          if (onRestart) onRestart(state);
          return reply(200, { ok: true, message: 'CTM server restarting...' });
        }
        if (parsed.pathname === '/readyz') {
          state.readyzProbes += 1;
          return reply(200, { ok: true, status: 'ready', build: { sha: state.readySha } });
        }
        if (parsed.pathname === '/livez') {
          state.livezProbes += 1;
          if (!livezUp) throw new Error('ECONNREFUSED 127.0.0.1:0');
          return reply(200, { ok: true });
        }
        return reply(404, { error: 'not_found' });
      };
      return { state, fetchImpl };
    }

    /** A box at `from` whose `refs/fleet/incoming` is the target (pull mode's step-3 precondition). */
    function pullBox(name) {
      const boxDir = coBox(name, from);
      coGit(['update-ref', 'refs/fleet/incoming', to], boxDir);
      return boxDir;
    }

    function hwOpts(boxDir, dataDir, ctm, clk, extra = {}) {
      return {
        local: false,
        to,
        repoRoot: boxDir,
        dataDir,
        baseUrl: 'http://ctm.invalid',
        runGit: coBoxGit,
        runCmd: async () => ({ code: 0, stdout: '', stderr: '' }),
        fetchImpl: ctm.fetchImpl,
        now: clk.now,
        sleepImpl: clk.sleepImpl,
        idlePollMs: 1,
        idleMaxMs: 60000,
        readyTimeoutMs: 0,
        readyPollMs: 1,
        log: () => {},
        ...extra,
      };
    }

    /** A `runGit` that records every argv (joined) while delegating to the real box git. */
    function recordingGit() {
      const calls = [];
      return { calls, runGit: async (args, opts) => { calls.push(args.join(' ')); return coBoxGit(args, opts); } };
    }

    test('a boot_failed row for the target rolls back (exit 5, git reset --hard <from>)', async () => {
      const boxDir = pullBox('boot-failed-rollback');
      const dataDir = coDataDir('boot-failed-rollback');
      const clk = coClock(Date.now());
      const git = recordingGit();
      const ctm = hwCtm({ startSha: from, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxDir); } });
      const logs = [];
      try {
        const result = await runFleetApply(hwOpts(boxDir, dataDir, ctm, clk, {
          runGit: git.runGit,
          log: (line) => logs.push(line),
          healthWindowMs: 600000,
          readHealthOutcome: () => ({ outcome: 'boot_failed', reason: 'fatal_exit', build: to, windowId: 'w1' }),
        }));
        assert.equal(result.code, 5, JSON.stringify(logs));
        assert.equal(result.verdict, 'rolled_back');
        assert.equal(result.reason, 'boot_failed');
        assert.equal(coGit(['rev-parse', 'HEAD'], boxDir), from, 'the box is back on the build it started from');
        assert.ok(git.calls.includes(`reset --hard ${from}`), `the rollback reset to <from>: ${JSON.stringify(git.calls)}`);
        const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'fleet', 'state.json'), 'utf8'));
        assert.equal(state.state, 'idle');
        assert.equal(state.last.verdict, 'rolled_back');
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    });

    test('local mode never runs git reset and never waits on the window (CTM itself alerts)', async () => {
      const boxDir = coBox('local-mode'); // local mode: HEAD == to
      const dataDir = coDataDir('local-mode');
      const clk = coClock(Date.now());
      const git = recordingGit();
      const ctm = hwCtm({ startSha: to, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxDir); } });
      let readOutcomeCalls = 0;
      try {
        const result = await runFleetApply(coOpts(boxDir, dataDir, ctm, clk, {
          runGit: git.runGit,
          healthWindowMs: 1000,
          readHealthOutcome: () => { readOutcomeCalls += 1; return { outcome: 'boot_failed', reason: 'fatal_exit', build: to }; },
        }));
        assert.equal(result.code, 0, JSON.stringify(result));
        assert.equal(result.verdict, 'updated');
        assert.equal(coGit(['rev-parse', 'HEAD'], boxDir), to, 'local mode leaves HEAD where the move left it');
        assert.equal(git.calls.filter((line) => line.startsWith('reset ')).length, 0, 'local mode NEVER resets');
        assert.equal(readOutcomeCalls, 0, 'the health window is not consulted in local mode');
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    });

    test('/livez refused for readyTimeoutMs rolls back; /livez up with a slow /readyz does not', async () => {
      // (1) /livez never answers -> the build is crash-looping -> boot_failed_down -> rollback.
      const boxDown = pullBox('livez-down');
      const dataDown = coDataDir('livez-down');
      const clkDown = coClock(Date.now());
      const gitDown = recordingGit();
      const ctmDown = hwCtm({ startSha: from, livezUp: false, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxDown); } });
      const logsDown = [];
      try {
        const result = await runFleetApply(hwOpts(boxDown, dataDown, ctmDown, clkDown, {
          runGit: gitDown.runGit,
          log: (line) => logsDown.push(line),
          healthWindowMs: 60000,
          readyTimeoutMs: 100, /* fake-clock: injected clock, no wall time */
          readyPollMs: 10,
          readHealthOutcome: () => null,
        }));
        assert.equal(result.code, 5, JSON.stringify(logsDown));
        assert.equal(result.verdict, 'rolled_back');
        assert.equal(result.reason, 'boot_failed_down');
        assert.equal(coGit(['rev-parse', 'HEAD'], boxDown), from);
        assert.ok(ctmDown.state.livezProbes >= 10, `it polled /livez until the down budget elapsed (${ctmDown.state.livezProbes})`);
      } finally {
        fs.rmSync(dataDown, { recursive: true, force: true });
      }

      // (2) /livez is up the whole window and /readyz content is never consulted for the verdict: a
      //     slow/unhappy /readyz is NOT a failure — only a build that stops answering /livez is.
      const boxUp = pullBox('livez-up');
      const dataUp = coDataDir('livez-up');
      const clkUp = coClock(Date.now());
      const gitUp = recordingGit();
      const ctmUp = hwCtm({ startSha: from, livezUp: true, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxUp); } });
      let readyzProbesAtWindowStart = null;
      try {
        const result = await runFleetApply(hwOpts(boxUp, dataUp, ctmUp, clkUp, {
          runGit: gitUp.runGit,
          healthWindowMs: 50,
          readyTimeoutMs: 100, /* fake-clock: injected clock, no wall time */
          readyPollMs: 10,
          readHealthOutcome: () => { if (readyzProbesAtWindowStart === null) readyzProbesAtWindowStart = ctmUp.state.readyzProbes; return null; },
        }));
        assert.equal(result.code, 0, JSON.stringify(result));
        assert.equal(result.verdict, 'updated');
        assert.equal(coGit(['rev-parse', 'HEAD'], boxUp), to, 'no rollback: /livez was reachable the whole window');
        assert.equal(gitUp.calls.filter((line) => line.startsWith('reset ')).length, 0);
        assert.ok(readyzProbesAtWindowStart !== null, 'the window ran');
        assert.equal(ctmUp.state.readyzProbes, readyzProbesAtWindowStart,
          'the window consulted /livez ONLY — /readyz content is never read for the verdict (HARD SIGNALS ONLY)');
        assert.ok(ctmUp.state.livezProbes >= 2, `liveness was polled across the window (${ctmUp.state.livezProbes})`);
      } finally {
        fs.rmSync(dataUp, { recursive: true, force: true });
      }
    });

    test('a rollback restart refused 409 backup_in_progress is waited out and never abandons the backup', async () => {
      const boxDir = pullBox('backup-409');
      const dataDir = coDataDir('backup-409');
      const clk = coClock(Date.now());
      const git = recordingGit();
      const ctm = hwCtm({ startSha: from, backupOnce: true, onRestart: (state) => { state.readySha = coGit(['rev-parse', 'HEAD'], boxDir); } });
      const logs = [];
      try {
        const result = await runFleetApply(hwOpts(boxDir, dataDir, ctm, clk, {
          runGit: git.runGit,
          log: (line) => logs.push(line),
          healthWindowMs: 600000,
          readHealthOutcome: () => ({ outcome: 'boot_failed', reason: 'fatal_exit', build: to }),
        }));
        assert.equal(result.code, 5, JSON.stringify(logs));
        assert.equal(result.verdict, 'rolled_back');
        assert.equal(coGit(['rev-parse', 'HEAD'], boxDir), from);
        // POST #1 forward (200), #2 rollback (409 backup_in_progress), #3 rollback retry (200).
        assert.equal(ctm.state.restarts.length, 3, `the rollback retried past the 409: ${JSON.stringify(ctm.state.restarts)}`);
        assert.equal(ctm.state.restarts[1].force, true, 'the rollback restart still forces');
        assert.equal(ctm.state.restarts[2].force, true);
        for (const post of ctm.state.restarts) {
          assert.equal(post.abandon, null, 'the request never carries abandon_backup');
        }
        assert.ok(logs.some((line) => line.includes('backup_in_progress')), `the refusal was logged: ${JSON.stringify(logs)}`);
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    });
  });
});
