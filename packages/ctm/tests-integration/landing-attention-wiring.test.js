'use strict';

// @test-inputs: ../lib/program/attention-sweeps.js ../lib/program/events-wiring.js ../server-state.js

// The production-
// shaped proof that the landing sweep reads the REAL session list.
//
// The bug this pins: `listLandingRoots` read `S.listSessions`, which is not a member of the server's
// `S` object (server/init/02.js sets S.sessions / S.sessionEvents / S.getSession / S.requireSession
// only), so every 2 s tick saw ZERO roots and the database held zero landing attention rows, ever.
// Before this change, test (b) below fails: the notice is never raised.
//
// Tier: unit. No CTM, no port, no PTY: the router is an in-process record sink, the session lives in
// the REAL server-state map (with a cwd pointing at a real temp git repo), and the landing readers are
// production's own (createLandingReads). Hygiene rules H-1..H-8: no process.env at module scope, every
// console spy restored in a finally, every temp dir removed and every planted session deleted in
// test.after.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { stripComments } = require('../../../tools/lib/lint-mask');
const { createAttentionSweeps, createLandingReads } = require('../lib/program/attention-sweeps');
const { sessionFactsOf } = require('../lib/program/events-wiring');
// The REAL accessor — the same module lib/program/events-wiring.js requires. A test that faked this
// could not tell "the sweep reads the canonical list" from "the sweep reads a local map".
const serverState = require('../server-state');

const TEMP_DIRS = [];
const PLANTED_SESSIONS = [];
test.after(() => {
  for (const id of PLANTED_SESSIONS) serverState.sessions.delete(id);
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

const SESSION_ID = 'sess-wiring-attn';
const JOB = '01mwiringjob';

/** `git` in a throwaway fixture dir, always with the incident-hardened env (tools/git-test-env.js). */
function fixtureGit(cwd, args) {
  return String(execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' }));
}

/** The fake router: every record raised in the pass, in order. */
function fakeRouter() {
  const raised = [];
  return {
    raised,
    raiseAttention: async (record) => { raised.push(record); return raised.length; },
    hasAttention: () => false,
  };
}

/** A console spy pair, restored by the caller's `finally`. */
function spyConsole() {
  const realLog = console.log;
  const realWarn = console.warn;
  const logs = [];
  const warns = [];
  console.log = (...args) => { logs.push(args.join(' ')); };
  console.warn = (...args) => { warns.push(args.join(' ')); };
  return {
    logs,
    warns,
    restore: () => { console.log = realLog; console.warn = realWarn; },
  };
}

// --- (a) the source guard -------------------------------------------------------------------------

test('neither lib/program module reads S.listSessions, and the wiring imports the canonical accessor', () => {
  for (const rel of ['../lib/program/attention-sweeps.js', '../lib/program/events-wiring.js']) {
    const code = stripComments(fs.readFileSync(path.join(__dirname, rel), 'utf8'));
    assert.ok(!code.includes('S.listSessions'), `${rel} must not read S.listSessions (it is undefined in production)`);
    assert.ok(code.includes('listSessions'), `${rel} reads the injected list`);
  }
  const wiring = stripComments(fs.readFileSync(path.join(__dirname, '../lib/program/events-wiring.js'), 'utf8'));
  assert.ok(
    wiring.includes("require('../../server-state')"),
    'events-wiring.js takes the session list from the canonical server-state accessor',
  );
});

// --- (b) the production-shaped wiring: a real session, a real repo, one real notice -----------------

test('a session whose cwd is a repo holding a terminal job hears its outcome through the REAL readers', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wiring-attn-'));
  TEMP_DIRS.push(repo);
  fixtureGit(repo, ['init', '-q', '--initial-branch=main']);
  const commonDir = fixtureGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const root = path.join(commonDir, 'landing');
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'jobs', `${JOB}.json`),
    `${JSON.stringify({
      id: JOB,
      state: 'failed',
      branch: 'design/wiring',
      tip: null,
      reason: 'gate_failed',
      submittedBy: { session: SESSION_ID },
      timestamps: { gated: new Date().toISOString() },
    }, null, 2)}\n`,
  );
  // Deliberately NOTHING under <root>/watchers: no watcher lock, so the asyncRewake fast path cannot be
  // the one that delivers this — the sweep is the holder of last resort.

  serverState.sessions.set(SESSION_ID, { id: SESSION_ID, cwd: repo, title: 'wiring-attn', status: 'idle' });
  PLANTED_SESSIONS.push(SESSION_ID);

  const reads = createLandingReads(
    { getSession: (id) => serverState.getSession(id) },
    { listSessions: serverState.listSessions },
  );
  assert.deepEqual(await reads.listLandingRoots(), [root], 'the real session list yields the repo landing root');
  assert.equal(reads.sessionsWithCwd(), 1, 'the tripwire counts the session that carries a cwd');

  const router = fakeRouter();
  const spy = spyConsole();
  let raised;
  try {
    // EXACTLY production's wiring (lib/program/events-wiring.js): the landing readers are spread in, so
    // `sessionsWithCwd` reaches the sweep the same way it does at CTM boot.
    const sweeps = createAttentionSweeps({ router, ...reads, now: () => Date.now() });
    raised = await sweeps.sweepLandingAttention();
  } finally {
    spy.restore();
  }

  assert.equal(router.raised.length, 1, 'exactly one notice, for the submitter that has no live watcher');
  assert.equal(router.raised[0].session, SESSION_ID);
  assert.equal(router.raised[0].reason, 'outcome:failed');
  assert.equal(router.raised[0].item, JOB);
  assert.equal(router.raised[0].source, 'landing');
  assert.deepEqual(raised, [1], 'the notice was enqueued through the router');
  // The tripwire, on the same pass: one root really was read, and the jobs directory held one file.
  assert.deepEqual(spy.logs, [`[program-events] landing sweep roots=1 jobs=1`]);
  assert.deepEqual(spy.warns, []);
});

// --- (c) the construction throw --------------------------------------------------------------------

test('createLandingReads without a listSessions dependency throws TypeError', () => {
  assert.throws(() => createLandingReads({}), {
    name: 'TypeError',
    message: 'createLandingReads: listSessions must be a function',
  });
  assert.throws(() => createLandingReads({}, {}), TypeError);
  assert.throws(() => createLandingReads({}, { listSessions: [] }), TypeError);
  // ... and the shape production uses constructs fine.
  assert.equal(typeof createLandingReads({}, { listSessions: () => [] }).listLandingRoots, 'function');
});

// --- (d) the ask surface's byTitle reads the injected list ------------------------------------------

test('sessionFactsOf(S, listSessions).byTitle reads the INJECTED list, never S.listSessions', () => {
  const facts = sessionFactsOf({ getSession: () => null }, () => [{ id: 'a', title: 'T' }]);
  assert.deepEqual(facts.byTitle('T'), [{ ctmSessionId: 'a', title: 'T' }]);
  assert.deepEqual(facts.byTitle('nope'), []);
  // The OLD read: an `S` that happens to carry listSessions must not be consulted at all.
  const blind = sessionFactsOf({ getSession: () => null, listSessions: () => [{ id: 'b', title: 'T' }] }, () => []);
  assert.deepEqual(blind.byTitle('T'), [], 'the injected list is the only reader');
});

// --- (e) exactly one log line per sweeps instance --------------------------------------------------

test('the first complete pass logs once — a warn when roots=0 while sessions carry a cwd', async () => {
  const spy = spyConsole();
  try {
    const empty = createAttentionSweeps({
      router: fakeRouter(),
      listLandingRoots: async () => [],
      sessionsWithCwd: () => 1,
    });
    await empty.sweepLandingAttention();
    assert.deepEqual(spy.logs, [], 'a zero-roots pass with sessions present is a WARNING, not a log');
    assert.deepEqual(spy.warns, ['[program-events] landing sweep roots=0 jobs=0']);
    await empty.sweepLandingAttention();
    await empty.sweepLandingAttention();
    assert.deepEqual(spy.warns, ['[program-events] landing sweep roots=0 jobs=0'], 'one line per sweeps instance, not per tick');
    assert.deepEqual(spy.logs, []);

    // No session carries a cwd: zero roots is then the expected state ("no repos here"), so it logs.
    const noCwd = createAttentionSweeps({
      router: fakeRouter(),
      listLandingRoots: async () => [],
      sessionsWithCwd: () => 0,
    });
    await noCwd.sweepLandingAttention();
    assert.deepEqual(spy.warns, ['[program-events] landing sweep roots=0 jobs=0']);
    assert.deepEqual(spy.logs, ['[program-events] landing sweep roots=0 jobs=0']);
    await noCwd.sweepLandingAttention();
    assert.deepEqual(spy.logs, ['[program-events] landing sweep roots=0 jobs=0'], 'still exactly one line');

    // A reader that throws is a diagnostic failure only: the pass still logs and never rejects.
    const brokenCount = createAttentionSweeps({
      router: fakeRouter(),
      listLandingRoots: async () => [],
      sessionsWithCwd: () => { throw new Error('no session map'); },
    });
    await brokenCount.sweepLandingAttention();
    assert.deepEqual(spy.logs.length, 2);
    assert.deepEqual(spy.warns.length, 1);
  } finally {
    spy.restore();
  }
});

test('a pass with one root reports the roots it read and the .json files it saw', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wiring-log-'));
  TEMP_DIRS.push(base);
  const root = path.join(base, 'landing');
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'jobs', '01mone.json'), '{}\n');
  fs.writeFileSync(path.join(root, 'jobs', 'notes.txt'), 'not a job\n');

  const spy = spyConsole();
  try {
    const sweeps = createAttentionSweeps({
      router: fakeRouter(),
      listLandingRoots: async () => [root],
      sessionsWithCwd: () => 1,
    });
    await sweeps.sweepLandingAttention();
    assert.deepEqual(spy.logs, ['[program-events] landing sweep roots=1 jobs=1'], 'only .json files are jobs');
    assert.deepEqual(spy.warns, []);
  } finally {
    spy.restore();
  }
});
