// The landing
// rewake watcher.
//
// The whole point of the module is that it blocks for hours and then either prints one paragraph
// and exits 2 (wake) or exits 0 silently — so every test here injects the clock, the sleep and the
// job reader. Nothing in this file sleeps, touches a real repository, or reads a real landing root.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');

const rw = require('../lib/landing/rewake-watch');

const JOB_ID = '01examplejob0000';
const SESSION = 'ctm-lead-1';
const TIP = 'a'.repeat(40);
const TRAIN = 'b'.repeat(40);

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rewake-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
}

/** A job record shaped like bin/land.js's submit payload, in `state`. */
function jobInState(state, extra = {}) {
  return {
    id: JOB_ID,
    branch: 'design/landing-followup-wake',
    tip: TIP,
    train: null,
    state,
    reason: null,
    target: 'main',
    submittedBy: { session: SESSION, pid: 4242, cwd: '/repo' },
    timestamps: { queued: '2026-11-03T10:00:00.000Z', started: '2026-11-03T10:05:00.000Z', [state]: '2026-11-03T11:00:00.000Z' },
    ...extra,
  };
}

/** The stdin JSON Claude Code hands a PostToolUse hook for a scripted `land submit`. */
function submitStdin() {
  return JSON.stringify({
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    cwd: '/repo',
    tool_input: { command: 'node packages/ctm/bin/land.js submit --json' },
    tool_response: JSON.stringify({ ok: true, jobId: JOB_ID, position: 1 }),
  });
}

/** Run `main` with stderr captured; the hook's contract is "stderr is the message". */
async function runMain(args) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const code = await rw.main(args);
    return { code, stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

// ─── Recognising a landing submit in a PostToolUse payload ────────────────────────────

test('an MCP landing submit is recognized in all three tool_response shapes', () => {
  const base = { hook_event_name: 'PostToolUse', tool_name: rw.MCP_SUBMIT_TOOL, cwd: '/repo' };
  const payload = JSON.stringify({ ok: true, jobId: JOB_ID, position: 3, next_step: 'x' });
  assert.deepStrictEqual(
    rw.landingSubmitFromHook({ ...base, tool_response: payload }),
    { jobId: JOB_ID, cwd: '/repo' },
    'a plain string response',
  );
  assert.deepStrictEqual(
    rw.landingSubmitFromHook({ ...base, tool_response: [{ type: 'text', text: payload }] }),
    { jobId: JOB_ID, cwd: '/repo' },
    'an array of content blocks',
  );
  assert.deepStrictEqual(
    rw.landingSubmitFromHook({ ...base, tool_response: JSON.parse(payload) }),
    { jobId: JOB_ID, cwd: '/repo' },
    'a structured object',
  );
});

test('a Bash land submit is recognized from the --json payload and from the human line', () => {
  const base = { tool_name: 'Bash', cwd: '/repo', tool_input: { command: 'node packages/ctm/bin/land.js submit --json' } };
  assert.deepStrictEqual(
    rw.landingSubmitFromHook({ ...base, tool_response: JSON.stringify({ ok: true, jobId: JOB_ID }) }),
    { jobId: JOB_ID, cwd: '/repo' },
    'the --json stdout carries the job id',
  );
  assert.deepStrictEqual(
    rw.landingSubmitFromHook({ ...base, tool_response: `job ${JOB_ID} queued (position 2 of 4)` }),
    { jobId: JOB_ID, cwd: '/repo' },
    'the human progress line carries the job id',
  );
  assert.deepStrictEqual(
    rw.landingSubmitFromHook({ ...base, tool_input: { command: 'land submit' }, tool_response: `job ${JOB_ID} queued` }),
    { jobId: JOB_ID, cwd: '/repo' },
    'the bare CLI name matches too',
  );
});

test('everything that is not a queued landing submit returns null', () => {
  const nul = (label, payload) => assert.strictEqual(rw.landingSubmitFromHook(payload), null, label);
  nul('a non-Bash, non-MCP tool', { tool_name: 'Read', cwd: '/repo', tool_input: { file_path: '/x' }, tool_response: 'x' });
  nul('a plain ls', { tool_name: 'Bash', cwd: '/repo', tool_input: { command: 'ls -la' }, tool_response: `job ${JOB_ID} queued` });
  nul('land status --json', { tool_name: 'Bash', cwd: '/repo', tool_input: { command: 'land status --json' }, tool_response: JSON.stringify({ ok: true, jobId: JOB_ID }) });
  nul('land wait', { tool_name: 'Bash', cwd: '/repo', tool_input: { command: 'land wait' }, tool_response: `job ${JOB_ID} queued` });
  nul('a refused submit', { tool_name: 'Bash', cwd: '/repo', tool_input: { command: 'land submit --json' }, tool_response: JSON.stringify({ ok: false, error: { code: 'conflict_at_submit', message: 'nope' } }) });
  nul('a refused MCP submit', { tool_name: rw.MCP_SUBMIT_TOOL, cwd: '/repo', tool_response: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'tip_not_descendant', message: 'nope' } }) }] });
  nul('a backgrounded Bash that queued nothing yet', { tool_name: 'Bash', cwd: '/repo', tool_input: { command: 'node tools/bounded.js --deadline-ms 60000 -- land submit' }, tool_response: 'Command running in background with ID: b1a2c3' });
  nul('a successful submit whose payload names no job id', { tool_name: 'Bash', cwd: '/repo', tool_input: { command: 'land submit' }, tool_response: '{ "ok": true }' });
  nul('a non-object payload', 'not json');
  nul('null', null);
});

// ─── A terminal job wakes the session with the standard paragraph ────────────────────────

test('a culprit-ejected job’s wake names the identity and its rerun command', () => {
  const job = {
    id: 'j-5', branch: 'b5', tip: 'a'.repeat(40), state: 'failed', reason: 'attributed',
    timestamps: { finished: '2026-11-10T00:00:00.000Z' },
    attributed: { wake: 'culprit for lint `node ../bin/x-lint.js`: rerun `cd ctm && node ../bin/x-lint.js`' },
  };
  const text = rw.outcomeText(job, { target: 'main' });
  assert.match(text, /culprit for lint `node \.\.\/bin\/x-lint\.js`: rerun `cd ctm && node \.\.\/bin\/x-lint\.js`/);
  assert.match(text, /Inspect: land inspect j-5\./);
  // A job without a culprit wake reads exactly as before.
  const plain = rw.outcomeText({ ...job, attributed: undefined }, { target: 'main' });
  assert.doesNotMatch(plain, /culprit for/);
});

// The runner no longer writes a post-merge wake on a landed job's record, and this
// reader no longer prints one. A landed job carrying `postMergeCulprit` reads as its OWN outcome only.
test('a landed job with a post-merge verdict prints only the landed sentence', () => {
  const job = {
    id: 'j-9', branch: 'b9', tip: 'b'.repeat(40), train: 'c'.repeat(40), state: 'landed', reason: null,
    timestamps: { queued: '2026-11-09T23:00:00.000Z', landed: '2026-11-10T00:00:00.000Z' },
    postMergeCulprit: {
      identity: 'test\u0000\u0000tests/toy.test.js',
      identities: ['test\u0000\u0000tests/toy.test.js'],
      rerun: 'cd . && node bin/run-test-suite.js tests/toy.test.js',
      verifierTip: 'd'.repeat(40),
      at: '2026-11-10T01:00:00.000Z',
    },
  };
  const text = rw.outcomeText(job, { target: 'main' });
  assert.strictEqual(
    text,
    `Landing job j-9 (b9@${'b'.repeat(12)}) landed at 2026-11-10T00:00:00.000Z.`
    + ` main is now at ${'c'.repeat(12)}. If your plan continues after this landing, continue it now;`
    + ' otherwise report the outcome to your user.',
  );
  assert.doesNotMatch(text, /toy\.test\.js|broke|Fix forward|re-run/i, 'no post-merge notice is printed');
});

test('main resolves 2 with outcomeText on stderr for every terminal state', async () => {
  for (const state of ['landed', 'failed', 'blocked', 'canceled']) {
    const root = tempRoot();
    try {
      const walk = ['queued', 'in_progress', state];
      let reads = 0;
      const readJob = () => jobInState(walk[Math.min(reads++, walk.length - 1)]);
      const { code, stderr } = await runMain({
        stdinText: submitStdin(),
        env: { CTM_SESSION_ID: SESSION },
        now: () => 0,
        sleep: async () => {},
        readJob,
        landingRootFor: () => root,
      });
      const terminal = jobInState(state);
      assert.strictEqual(code, 2, `${state}: a terminal job wakes the session`);
      assert.strictEqual(stderr, `${rw.outcomeText(terminal, { target: 'main' })}\n`, `${state}: stderr is exactly outcomeText`);
      assert.match(stderr, new RegExp(`^Landing job ${JOB_ID} \\(design/landing-followup-wake@${'a'.repeat(12)}\\) ${state} at `));
      assert.ok(stderr.includes('If your plan continues after this landing, continue it now; otherwise report the outcome to your user.'), `${state}: the next-action sentence is always present`);
      if (state === 'landed') {
        // `job.train || job.tip`: the fixture carries no train, so the job tip is what it falls back to.
        assert.match(stderr, /main is now at a{12}\./, 'a landed job names where the target moved');
      } else {
        assert.ok(!stderr.includes('is now at'), `${state}: no target move is claimed`);
      }
      if (state === 'failed' || state === 'blocked') {
        assert.ok(stderr.includes(`Inspect: land inspect ${JOB_ID}.`), `${state}: the inspection pointer is present`);
      }
      assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), `${state}: the lock is released`);
    } finally {
      cleanup(root);
    }
  }
});

test('a landed job reports the train tip and a reason is carried verbatim', async () => {
  const root = tempRoot();
  try {
    const job = jobInState('landed', { train: TRAIN, reason: null });
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => job,
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 2);
    assert.ok(stderr.includes(`main is now at ${TRAIN.slice(0, 12)}.`), 'the train tip, not the job tip, is reported');
  } finally {
    cleanup(root);
  }
});

test('the target falls back to main when the job names none (a repository that cannot be read)', async () => {
  const root = tempRoot();
  try {
    const job = jobInState('landed', { target: undefined });
    const { code, stderr } = await runMain({
      stdinText: JSON.stringify({ tool_name: 'Bash', cwd: '/nonexistent-landing-repo', tool_input: { command: 'land submit' }, tool_response: `job ${JOB_ID} queued` }),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => job,
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 2);
    assert.match(stderr, / main is now at /, "the default target is 'main'");
  } finally {
    cleanup(root);
  }
});

// ─── Exit 0, silently, whenever there is nothing to say ───────────────────────────────

test('another session\'s job is never watched', async () => {
  const root = tempRoot();
  try {
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: 'ctm-other' },
      now: () => 0,
      sleep: async () => {},
      readJob: () => jobInState('landed', { submittedBy: { session: SESSION, pid: 1, cwd: '/repo' } }),
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock was never taken');
  } finally {
    cleanup(root);
  }
});

test('no CTM session id means no watcher', async () => {
  const root = tempRoot();
  try {
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: {},
      now: () => 0,
      sleep: async () => {},
      readJob: () => jobInState('landed'),
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
    assert.strictEqual(fs.existsSync(path.join(root, 'watchers')), false, 'nothing was created');
  } finally {
    cleanup(root);
  }
});

test('a lock held by a live pid is another watcher\'s — exit 0 and leave it alone', async () => {
  const root = tempRoot();
  try {
    const lockPath = rw.lockPathFor(root, JOB_ID, SESSION);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, `${process.pid}\n`);
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => jobInState('landed'),
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
    // This lock belongs to a live watcher, so the correct behaviour is to leave it in place —
    // deleting it would hand a second watcher the same (job, session).
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), `${process.pid}\n`, 'the live watcher\'s lock survives');
  } finally {
    cleanup(root);
  }
});

test('a stale lock (dead pid) is replaced, and removed on the way out', async () => {
  const root = tempRoot();
  try {
    const lockPath = rw.lockPathFor(root, JOB_ID, SESSION);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, '999999999\n');
    const { code } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => jobInState('landed'),
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 2, 'a stale lock does not block the watcher');
    assert.ok(!fs.existsSync(lockPath), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('the deadline ends a watch over a job that never finishes', async () => {
  const root = tempRoot();
  try {
    let clock = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => clock,
      sleep: async () => { clock += 60_000; },
      deadlineMs: 1000,
      readJob: () => jobInState('in_progress'),
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
    assert.ok(clock >= 1000, 'the watch really outlived its deadline');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('a missing job file is nothing to say', async () => {
  const root = tempRoot();
  try {
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => null,
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'no lock is left behind');
  } finally {
    cleanup(root);
  }
});

test('three consecutive read errors end the watch silently, a transient one is retried', async () => {
  const root = tempRoot();
  try {
    let reads = 0;
    const flaky = () => {
      reads += 1;
      if (reads === 2) throw new Error('torn read');
      return jobInState(reads === 1 ? 'queued' : 'landed');
    };
    const transient = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: flaky,
      landingRootFor: () => root,
    });
    assert.strictEqual(transient.code, 2, 'one bad read does not abandon a job that then lands');

    const broken = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: (() => { let n = 0; return () => { n += 1; if (n === 1) return jobInState('queued'); throw new Error('unreadable'); }; })(),
      landingRootFor: () => root,
    });
    assert.strictEqual(broken.code, 0);
    assert.strictEqual(broken.stderr, '', 'a failed watcher never fabricates an outcome');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('a payload that is not a landing submit exits 0 without touching the filesystem', async () => {
  const root = tempRoot();
  try {
    const { code, stderr } = await runMain({
      stdinText: JSON.stringify({ tool_name: 'Bash', cwd: '/repo', tool_input: { command: 'ls' }, tool_response: 'x' }),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => { throw new Error('readJob must not be called'); },
      landingRootFor: () => { throw new Error('landingRootFor must not be called'); },
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
    assert.strictEqual(fs.existsSync(path.join(root, 'watchers')), false);
  } finally {
    cleanup(root);
  }
});

test('unparseable stdin exits 0', async () => {
  const { code, stderr } = await runMain({ stdinText: 'not json at all', env: { CTM_SESSION_ID: SESSION }, sleep: async () => {} });
  assert.strictEqual(code, 0);
  assert.strictEqual(stderr, '');
});

// ─── Exactly one watcher per (job, session) ─────────────────────────────────────────────

// The lock is created atomically WITH its pid (link-from-temp), so no reader can
// ever observe `lockPath` existing and empty. The previous acquire opened the lock with `wx` and
// wrote the pid afterwards; a concurrent loser that read the file between those two steps saw "no
// pid", called a LIVE lock stale, unlinked it and took one of its own — two winners, which is the
// flake (its `waitFor: nineteen watchers decline the held lock` timeout). That race is
// timing-dependent (it needs to lose a microtask race against the writer, and load widens the
// window), so this test pins the invariant at every observation point it can reach
// deterministically — including inside a contender's own `isPidAlive` decision, which runs exactly
// when the contender has just read the lock — plus the temp-file cleanup on both the fresh and the
// stale-replacement path. No `fs` monkeypatching, no sleeps.
test('the lock appears atomically with its pid — a contender never reads an empty lock', async () => {
  const root = tempRoot();
  try {
    const lockPath = rw.lockPathFor(root, JOB_ID, SESSION);
    assert.strictEqual(await rw.acquireLock(lockPath, () => true), true, 'the first watcher takes the lock');
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), await rw.lockBody(process.pid), 'the lock appeared with its pid already written');

    // `isPidAlive` is called with the lock already read and while the contender is deciding —
    // precisely the moment the old code could hand back an empty file.
    const seen = [];
    const contender = await rw.acquireLock(lockPath, (pid) => {
      seen.push({ pid, content: fs.readFileSync(lockPath, 'utf8') });
      return true;
    });
    assert.strictEqual(contender, false, 'a lock whose pid is alive is never taken');
    assert.deepStrictEqual(seen, [{ pid: process.pid, content: await rw.lockBody(process.pid) }], 'the contender read a lock that already carried its owner pid');
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), await rw.lockBody(process.pid), 'and it left the live lock alone');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(lockPath)), [path.basename(lockPath)], 'no link-from-temp scratch file survives a fresh acquire or a declined one');

    // The stale-replacement path (EEXIST -> unlink -> link) cleans up its temp file too.
    await rw.releaseLock(lockPath);
    fs.writeFileSync(lockPath, '999999999\n');
    assert.strictEqual(await rw.acquireLock(lockPath, () => false), true, 'a dead-pid lock is replaced');
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), await rw.lockBody(process.pid), 'the replacement carries the new owner pid');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(lockPath)), [path.basename(lockPath)], 'no scratch file survives the replacement either');

    await rw.releaseLock(lockPath);
    assert.ok(!fs.existsSync(lockPath), 'release removes the lock');
  } finally {
    cleanup(root);
  }
});

test('twenty concurrent watchers on one (job, session) produce exactly one wake and no lock', async () => {
  const root = tempRoot();
  try {
    let landed = false;
    const readJob = () => jobInState(landed ? 'landed' : 'queued');
    // The winner HOLDS its lock for the whole watch — in production for hours, here until the test
    // releases it. The loser's fate must be decided while the winner still holds it (a loser that
    // arrives after the release is a legitimately fresh watcher, and would report the same job).
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    const sleep = async () => { await gate; landed = true; };
    const chunks = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    const settled = [];
    let codes;
    try {
      const runs = Array.from({ length: 20 }, () => rw.main({
        stdinText: submitStdin(),
        env: { CTM_SESSION_ID: SESSION },
        now: () => 0,
        sleep,
        readJob,
        landingRootFor: () => root,
      }).then((code) => { settled.push(code); return code; }));
      // Nineteen losers must decide while the winner is parked holding the lock.
      await waitFor(() => settled.length === 19, { intervalMs: 5, label: 'nineteen watchers decline the held lock' });
      openGate();
      codes = await Promise.all(runs);
    } finally {
      process.stderr.write = original;
      openGate(); // no-op once the gate is open; keeps a failed waitFor from stranding the winner
    }
    assert.strictEqual(codes.filter((c) => c === 2).length, 1, 'exactly one watcher wakes the session');
    assert.strictEqual(codes.filter((c) => c === 0).length, 19, 'the other nineteen exit silently');
    assert.strictEqual(chunks.length, 1, 'exactly one outcome paragraph is printed');
    assert.strictEqual(chunks[0], `${rw.outcomeText(jobInState('landed'), { target: 'main' })}\n`);
    const watchersDir = path.join(root, 'watchers');
    const left = fs.existsSync(watchersDir) ? fs.readdirSync(watchersDir).filter((n) => !n.endsWith('.delivered')) : []; // the winner's delivered marker stays on purpose
    assert.deepStrictEqual(left, [], 'no lock file survives the race');
  } finally {
    cleanup(root);
  }
});

test('a watcher never writes a metrics row on a silent exit', async () => {
  const root = tempRoot();
  try {
    await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: 'ctm-other' },
      now: () => 0,
      sleep: async () => {},
      readJob: () => jobInState('landed'),
      landingRootFor: () => root,
    });
    assert.strictEqual(fs.existsSync(path.join(root, 'metrics')), false, 'no metrics directory is created for a non-event');
  } finally {
    cleanup(root);
  }
});

test('a wake appends exactly one rewake-armed row and one rewake row', async () => {
  const root = tempRoot();
  try {
    const { code } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => jobInState('landed'),
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 2);
    const files = fs.readdirSync(path.join(root, 'metrics'));
    assert.strictEqual(files.length, 1);
    const rows = fs.readFileSync(path.join(root, 'metrics', files[0]), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    // Arming is counted first (after the lock is taken, before the poll loop), the terminal
    // wake second — a wake is therefore two rows, not one.
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0].event, 'rewake-armed');
    assert.strictEqual(rows[0].contract, rw.REWAKE_EVENT_CONTRACT);
    assert.strictEqual(rows[0].jobId, JOB_ID);
    assert.strictEqual(rows[0].tool, 'bash');
    assert.strictEqual(rows[0].session, SESSION);
    assert.strictEqual(rows[1].event, 'rewake');
    assert.strictEqual(rows[1].contract, rw.REWAKE_EVENT_CONTRACT);
    assert.strictEqual(rows[1].jobId, JOB_ID);
    assert.strictEqual(rows[1].state, 'landed');
    assert.strictEqual(rows[1].session, SESSION);
  } finally {
    cleanup(root);
  }
});

// ─── The bridge route needs no CTM ────────────────────────────────────────────────────
// The child-process half (`claude-hook.js 1 landing-watch` exits 0 with no CTM on the
// other end) lives in tests-integration/agent-hooks-installer.test.js: spawning a process from a
// unit-tier file is a tier-placement violation (this file must stay classifier-unit).

test('the bridge stays dependency-free — the module exports its own entry point', () => {
  assert.strictEqual(typeof rw.main, 'function');
  assert.strictEqual(typeof rw.landingSubmitFromHook, 'function');
  assert.strictEqual(typeof rw.outcomeText, 'function');
  assert.strictEqual(rw.HOOK_TIMEOUT_S, 43200, 'the installed timeout is 12 h');
  assert.strictEqual(rw.DEFAULT_DEADLINE_MS, (43200 - 60) * 1000, 'the watcher deadline sits 60 s under it');
});

// ─── object-shaped hook payloads ──
// Claude Code hands a PostToolUse hook the Bash result as an OBJECT {stdout, stderr, interrupted,
// isImage, …}, not the printed text. Every fixture below is a payload in that recorded shape;
// exit codes, the lock, the deadline and the outcome paragraph are unchanged.

const JOB = '01samplejob00000a';
// The command: the submit runs through a pipeline, so the receipt is one line among others.
const I1_COMMAND = 'cd /x && node land.js submit < /dev/null 2>&1 | tail -6';
// Row 1 — a toolUseResult for a queued submit, in the shape the host records.
const I1_RESPONSE = {
  stdout: 'land: Job 01samplejob00000a is queued at position 5. A newer commit on this branch can be submitted the same way; it joins this job. Claude Code sessions are woken when it finishes.\njob 01samplejob00000a queued at position 5 of 5 (runner: other), eta ~2289s',
  stderr: '\nShell cwd was reset to /home/u/ws/project/.claude/worktrees/sample-agent',
  interrupted: false,
  isImage: false,
  noOutputExpected: false,
};
// Row 2 — a `--json` submit whose receipt line follows a clean-check line and a runner notice.
const I2_RESPONSE = {
  stdout: 'clean-check-done\nland: runner 6636 started (log: /x/runner.log)\n{"contract":1,"jobId":"01examplejob0001","position":1,"queued":1,"runner":"self","eta_s":513,"priority":"normal","preempt":null,"next_step":"Job 01examplejob0001 is queued at position 1."}',
  stderr: '',
  interrupted: false,
  isImage: false,
};

/** A PostToolUse payload for a Bash tool call, in the shape the host hands the hook. */
function bashPayload(command, toolResponse) {
  return { hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: '/repo', tool_input: { command }, tool_response: toolResponse };
}

test('the recorded Bash object response arms the watcher', () => {
  assert.deepStrictEqual(
    rw.landingSubmitFromHook(bashPayload(I1_COMMAND, I1_RESPONSE)),
    { jobId: JOB, cwd: '/repo' },
    'the real {stdout, stderr, …} object carries the job id in its stdout',
  );
});

test('a --json receipt is read from its own line, and from the bare receipt object', () => {
  assert.deepStrictEqual(
    rw.landingSubmitFromHook(bashPayload('node land.js submit --json', I2_RESPONSE)),
    { jobId: '01examplejob0001', cwd: '/repo' },
    'the receipt is the last JSON line of a multi-line stdout',
  );
  assert.deepStrictEqual(
    rw.landingSubmitFromHook(bashPayload('land submit --json', { stdout: '{"contract":1,"jobId":"01examplejob0001"}' })),
    { jobId: '01examplejob0001', cwd: '/repo' },
    'a stdout holding nothing but the receipt still arms',
  );
});

test('the stderr progress line alone arms the watcher', () => {
  assert.deepStrictEqual(
    rw.landingSubmitFromHook(bashPayload('land submit', { stdout: 'land: Job 01samplejob00000a is queued at position 5.' })),
    { jobId: JOB, cwd: '/repo' },
    'the capitalized `land: Job <id>` line is recognized',
  );
});

test('refusals and backgrounded submits still arm nothing', () => {
  const nul = (label, response) => assert.strictEqual(rw.landingSubmitFromHook(bashPayload('land submit', response)), null, label);
  nul('a refusal on stdout', { stdout: '{"contract":1,"ok":false,"error":"conflict_at_submit","message":"x"}' });
  nul('a backgrounded command', { stdout: 'Command running in background with ID: b1. Output is being written to: /tmp/x' });
  nul('a structural refusal that also names a job id', { ok: false, jobId: JOB });
});

test('main wakes on the recorded payload once the response is decoded', async () => {
  const root = tempRoot();
  try {
    const { code, stderr } = await runMain({
      stdinText: JSON.stringify(bashPayload(I1_COMMAND, I1_RESPONSE)),
      env: { CTM_SESSION_ID: 's1' },
      readJob: () => ({
        id: JOB, branch: 'b', tip: 'abc', state: 'failed', reason: 'train_only',
        submittedBy: { session: 's1' }, timestamps: { failed: '2026-11-08T10:02:50.969Z' },
      }),
      landingRootFor: () => root,
      sleep: async () => {},
      isPidAlive: () => false,
    });
    assert.strictEqual(code, 2, 'the watcher arms on the object response and reports the terminal job');
    assert.ok(stderr.includes(`Landing job ${JOB}`), `stderr names the job: ${JSON.stringify(stderr)}`);
    assert.ok(stderr.includes('failed'), `stderr names the state: ${JSON.stringify(stderr)}`);
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB, 's1')), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

// ─── every submit is counted — armed or unarmed ─
// A submit the watcher cannot arm on was invisible for four days (184 of 211 Bash submits armed
// nothing). Every real submit is now counted — armed after the lock is taken, unarmed on no_job_id —
// so the miss rate is a query instead of a silent exit 0. Exit codes, the lock and the outcome
// paragraph are unchanged.

/** Every metrics row written under `<root>/metrics`, in file-name order. */
function readMetricRows(root) {
  const dir = path.join(root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8').trim();
    if (text) for (const line of text.split('\n')) rows.push(JSON.parse(line));
  }
  return rows;
}

test('submitArmVerdict classifies every arm / no-arm case', () => {
  assert.deepStrictEqual(rw.submitArmVerdict({ tool_name: 'Read', cwd: '/repo' }), { kind: 'not_submit' }, 'an unrelated tool');
  assert.deepStrictEqual(rw.submitArmVerdict(null), { kind: 'not_submit' }, 'a non-object payload');
  assert.deepStrictEqual(
    rw.submitArmVerdict(bashPayload('land status --json', { stdout: '{}' })),
    { kind: 'not_submit' },
    'a land subcommand that is not submit',
  );
  assert.deepStrictEqual(
    rw.submitArmVerdict(bashPayload('land submit', { ok: false, jobId: JOB })),
    { kind: 'refused', tool: 'bash' },
    'a structural refusal wins even when it names a job id',
  );
  assert.deepStrictEqual(
    rw.submitArmVerdict({ tool_name: rw.MCP_SUBMIT_TOOL, cwd: '/repo', tool_response: [{ type: 'text', text: JSON.stringify({ ok: false }) }] }),
    { kind: 'refused', tool: 'mcp' },
    'a refusal in the decoded text',
  );
  assert.deepStrictEqual(
    rw.submitArmVerdict(bashPayload('land submit', { stdout: 'Command running in background with ID: b1. Output is being written to: /tmp/x' })),
    { kind: 'backgrounded', tool: 'bash' },
    'a backgrounded call is neither an arm nor a miss',
  );
  assert.deepStrictEqual(
    rw.submitArmVerdict(bashPayload('land submit', { stdout: 'land: something went sideways', stderr: '' })),
    { kind: 'no_job_id', tool: 'bash' },
    'a real submit whose response names no job id',
  );
  assert.deepStrictEqual(
    rw.submitArmVerdict({ tool_name: rw.MCP_SUBMIT_TOOL, cwd: '/repo', tool_response: { ok: true, jobId: JOB_ID } }),
    { kind: 'armed', jobId: JOB_ID, cwd: '/repo', tool: 'mcp' },
    'a structural job id arms',
  );
  assert.deepStrictEqual(
    rw.submitArmVerdict(bashPayload(I1_COMMAND, I1_RESPONSE)),
    { kind: 'armed', jobId: JOB, cwd: '/repo', tool: 'bash' },
    'the recorded object response arms',
  );
});

test('an armed submit appends exactly one rewake-armed row; the lock loser appends none', async () => {
  const root = tempRoot();
  try {
    let landed = false;
    const readJob = () => jobInState(landed ? 'landed' : 'queued');
    // The winner is parked holding the lock until the gate opens; the loser decides meanwhile, while
    // the winner's lock is live (same process pid), which is the case a second watcher meets.
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    const sleep = async () => { await gate; landed = true; };
    const chunks = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    let winnerCode;
    let loserCode;
    try {
      const winner = rw.main({
        stdinText: submitStdin(), env: { CTM_SESSION_ID: SESSION }, now: () => 0, sleep, readJob, landingRootFor: () => root,
      });
      await waitFor(() => fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), { intervalMs: 5, label: 'the first watcher holds the lock' });
      loserCode = await rw.main({
        stdinText: submitStdin(), env: { CTM_SESSION_ID: SESSION }, now: () => 0, sleep: async () => {}, readJob, landingRootFor: () => root,
      });
      openGate();
      winnerCode = await winner;
    } finally {
      process.stderr.write = original;
      openGate(); // no-op once open; keeps a failed waitFor from stranding the winner
    }
    assert.strictEqual(loserCode, 0, 'the watcher that loses the lock exits silent');
    assert.strictEqual(winnerCode, 2, 'the lock holder still reports the terminal job');
    const rows = readMetricRows(root);
    const armed = rows.filter((row) => row.event === 'rewake-armed');
    assert.strictEqual(armed.length, 1, 'exactly one rewake-armed row');
    assert.deepStrictEqual(armed[0], {
      contract: rw.REWAKE_EVENT_CONTRACT, event: 'rewake-armed', jobId: JOB_ID, tool: 'bash', session: SESSION, at: new Date(0).toISOString(),
    });
    assert.deepStrictEqual(rows.filter((row) => row.event === 'rewake-unarmed'), [], 'the armed submit is not also counted as a miss');
    assert.strictEqual(chunks.length, 1, 'the loser printed nothing');
  } finally {
    cleanup(root);
  }
});

test('a Bash submit whose response names no job id appends one rewake-unarmed row and exits 0', async () => {
  const root = tempRoot();
  try {
    const { code, stderr } = await runMain({
      stdinText: JSON.stringify(bashPayload('land submit', { stdout: 'land: something went sideways', stderr: '' })),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => { throw new Error('readJob must not be called for an unarmed submit'); },
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0, 'the exit code is unchanged');
    assert.strictEqual(stderr, '');
    const rows = readMetricRows(root);
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual(rows[0], {
      contract: rw.REWAKE_EVENT_CONTRACT, event: 'rewake-unarmed', reason: 'no_job_id', tool: 'bash', session: SESSION, at: new Date(0).toISOString(),
    });
  } finally {
    cleanup(root);
  }
});

test('a non-submit, a refused submit and a backgrounded submit append nothing', async () => {
  const cases = [
    ['a Read tool call', { tool_name: 'Read', cwd: '/repo', tool_input: { file_path: '/x' }, tool_response: 'x' }],
    ['a land status Bash call', bashPayload('land status --json', { stdout: JSON.stringify({ ok: true, jobId: JOB_ID }) })],
    ['a refused submit', bashPayload('land submit', { stdout: '{"ok":false,"error":"x"}' })],
    ['a backgrounded submit', bashPayload('land submit', { stdout: 'Command running in background with ID: b1. Output is being written to: /tmp/x' })],
  ];
  for (const [label, payload] of cases) {
    const root = tempRoot();
    try {
      const { code, stderr } = await runMain({
        stdinText: JSON.stringify(payload),
        env: { CTM_SESSION_ID: SESSION },
        now: () => 0,
        sleep: async () => {},
        readJob: () => { throw new Error(`readJob must not be called: ${label}`); },
        landingRootFor: () => root,
      });
      assert.strictEqual(code, 0, label);
      assert.strictEqual(stderr, '', label);
      assert.strictEqual(fs.existsSync(path.join(root, 'metrics')), false, `${label}: no metric row`);
    } finally {
      cleanup(root);
    }
  }
});

test('a metrics append that throws does not change the exit code', async () => {
  // `metrics` as a FILE (not a directory) makes queue.appendMetric throw; the watcher must still
  // deliver its outcome and its silent miss unchanged.
  const armedRoot = tempRoot();
  const unarmedRoot = tempRoot();
  try {
    fs.writeFileSync(path.join(armedRoot, 'metrics'), 'not a directory');
    fs.writeFileSync(path.join(unarmedRoot, 'metrics'), 'not a directory');

    const armed = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => jobInState('landed'),
      landingRootFor: () => armedRoot,
    });
    assert.strictEqual(armed.code, 2, 'the wake is delivered even though the metric could not be written');
    assert.ok(armed.stderr.includes(`Landing job ${JOB_ID}`), 'the outcome paragraph is still printed');
    assert.ok(!fs.existsSync(rw.lockPathFor(armedRoot, JOB_ID, SESSION)), 'the lock is released');

    const unarmed = await runMain({
      stdinText: JSON.stringify(bashPayload('land submit', { stdout: 'land: something went sideways', stderr: '' })),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => { throw new Error('readJob must not be called'); },
      landingRootFor: () => unarmedRoot,
    });
    assert.strictEqual(unarmed.code, 0, 'the silent miss stays silent');
  } finally {
    cleanup(armedRoot);
    cleanup(unarmedRoot);
  }
});

// ─── the fleet resolver's own verb: `land resolve <syncJobId> --worktree <dir> [--wait] [--json]` ──
// lib/landing/resolve-cli.js cmdResolve. A resolver session (CTM-started, or a `/fleet-sync` run in
// the user's own session) commits its resolution and ends with that command; the verb validates the
// commit and queues a NEW job `kind:"resolve"`, so the receipt names the new job while the command
// line names the sync job the session was opened for. Reconciling only `land submit` meant the
// resolver's own job could land with nobody left to continue the work — its session was armed for
// nothing. Everything below runs through the existing classifier and `main`: no second watcher, no
// new poller, no change to the lock, the deadline or the outcome paragraph.

// The project directory comes from the layout module, never a literal: tools/layout-literal-lint.js
// ratchets per-file `packages/ctm/` literals in the test tree (this file's two pre-existing
// ones are the baselined `land submit` command lines above).
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;
const SYNC_JOB = '01m6xa1b2c3d4e5f';
const RESOLVE_JOB = '01m7zz00kk99wwqq';
// The brief's step-4 line (lib/fleet-resolver.js briefFor) in shape, run in a session whose
// CTM_SESSION_ID is SESSION — which is also the `submittedBy.session` resolve-cli.js writes.
const RESOLVE_COMMAND = `node ${CTM_DIR}/bin/land.js resolve ${SYNC_JOB} --worktree "$PWD" --wait --json`;
// The `--worktree=<dir>` form, through a bounded wrapper — the same verb.
const RESOLVE_EQUALS_COMMAND = `node tools/bounded.js --deadline-ms 60000 -- node ${CTM_DIR}/bin/land.js resolve ${SYNC_JOB} --worktree=/wt/x --wait --json`;
// What cmdResolve prints under `--json` (resolve-cli.js emitJsonOrLine): the new job, and the sync job
// it resolves.
const RESOLVE_RECEIPT_STDOUT = `{"contract":1,"verdict":"queued","jobId":"${RESOLVE_JOB}","resolves":"${SYNC_JOB}","gateLane":"fast"}`;

/** A job record for the resolve job, in `state`. */
function resolveJobInState(state) {
  return jobInState(state, { id: RESOLVE_JOB });
}

/** The three `tool_response` shapes Claude Code can hand a PostToolUse hook, for one printed stdout. */
function resolveResponses(stdout) {
  return {
    'structured object': { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
    'plain string': stdout,
    'text blocks': [{ type: 'text', text: stdout }],
  };
}

test('resolver: a Bash land resolve --worktree arms on the receipt job in every response shape', () => {
  for (const [shape, tool_response] of Object.entries(resolveResponses(RESOLVE_RECEIPT_STDOUT))) {
    assert.deepStrictEqual(
      rw.landingSubmitFromHook(bashPayload(RESOLVE_COMMAND, tool_response)),
      { jobId: RESOLVE_JOB, cwd: '/repo' },
      `${shape}: the receipt's job id is the authority`,
    );
    assert.deepStrictEqual(
      rw.submitArmVerdict(bashPayload(RESOLVE_COMMAND, tool_response)),
      { kind: 'armed', jobId: RESOLVE_JOB, cwd: '/repo', tool: 'bash' },
      `${shape}: a resolve is a scripted landing verb like any other`,
    );
  }
  assert.notStrictEqual(RESOLVE_JOB, SYNC_JOB, 'precondition: the resolved job is NOT the sync job in the command');
});

test('resolver: --worktree=, the bare CLI name and a bounded wrapper arm on the same receipt', () => {
  assert.deepStrictEqual(
    rw.landingSubmitFromHook(bashPayload(RESOLVE_EQUALS_COMMAND, { stdout: RESOLVE_RECEIPT_STDOUT })),
    { jobId: RESOLVE_JOB, cwd: '/repo' },
    'the equals form of --worktree, through a bounded wrapper',
  );
  assert.deepStrictEqual(
    rw.landingSubmitFromHook(bashPayload(`land resolve ${SYNC_JOB} --worktree . --json`, { stdout: RESOLVE_RECEIPT_STDOUT })),
    { jobId: RESOLVE_JOB, cwd: '/repo' },
    'the bare CLI name works too',
  );
  // The run without `--json`: the progress line on stderr, then the receipt line.
  const human = `land: resolve: submitting ${RESOLVE_JOB} for ${SYNC_JOB} (sync/origin-bbbbbbbbbbbb@bbbbbbbbbbbb, gate lane fast)\n`
    + `resolve: job ${RESOLVE_JOB} queued for ${SYNC_JOB} on sync/origin-bbbbbbbbbbbb [fast gate] (runner: self)`;
  assert.deepStrictEqual(
    rw.landingSubmitFromHook(bashPayload(`node ${CTM_DIR}/bin/land.js resolve ${SYNC_JOB} --worktree "$PWD"`, { stdout: human })),
    { jobId: RESOLVE_JOB, cwd: '/repo' },
    'the human receipt names the new job, not the sync job the command and progress line mention',
  );
});

test('resolver: a wait timeout still names the queued job, so the watcher can hold it to terminal', () => {
  // A timeout-shaped receipt still identifies pending work. The current CLI can also return
  // queued/in_progress at its wait deadline; neither shape proves that the job completed.
  const timedOut = `{"contract":1,"verdict":"timeout","jobId":"${RESOLVE_JOB}","resolves":"${SYNC_JOB}","gateLane":"fast"}`;
  assert.deepStrictEqual(
    rw.submitArmVerdict(bashPayload(RESOLVE_COMMAND, { stdout: timedOut })),
    { kind: 'armed', jobId: RESOLVE_JOB, cwd: '/repo', tool: 'bash' },
    'a timed-out wait is an arm on the still-pending job',
  );
});

test('resolver: --claim, a missing --worktree, other verbs and every refusal arm nothing', () => {
  const nul = (label, command, tool_response) => assert.strictEqual(
    rw.landingSubmitFromHook(bashPayload(command, tool_response)), null, label,
  );
  const receipt = { stdout: RESOLVE_RECEIPT_STDOUT };
  nul('resolve --claim marks the key and submits nothing', `node ${CTM_DIR}/bin/land.js resolve ${SYNC_JOB} --claim --json`, { stdout: `{"ok":true,"key":"a..b","owner":"session:${SESSION}"}` });
  nul('a claim carrying a --worktree on the same line still submits nothing', `node ${CTM_DIR}/bin/land.js resolve ${SYNC_JOB} --claim --worktree "$PWD" --json`, receipt);
  nul('resolve without --worktree is a usage refusal', `node ${CTM_DIR}/bin/land.js resolve ${SYNC_JOB} --wait --json`, { stdout: '', stderr: 'land: land resolve <jobId> requires --worktree <dir>' });
  nul('land status --json', `node ${CTM_DIR}/bin/land.js status --json`, receipt);
  nul('land wait', `node ${CTM_DIR}/bin/land.js wait ${SYNC_JOB} --timeout-s 60`, receipt);
  nul('land sync --wait', 'land sync --wait --json', receipt);
  nul('a JSON refusal that also names the sync job', RESOLVE_COMMAND, { stdout: `{"contract":1,"ok":false,"error":{"code":"job_not_resolvable","jobId":"${SYNC_JOB}","message":"nope"}}` });
  nul('a structural refusal that also names the sync job', RESOLVE_COMMAND, { ok: false, jobId: SYNC_JOB });
  nul('a non-JSON refusal, whose own line names the job it refused', `node ${CTM_DIR}/bin/land.js resolve ${SYNC_JOB} --worktree "$PWD" --wait`, { stdout: '', stderr: `land: error: job_not_resolvable: job ${SYNC_JOB} is not a resolvable sync job (kind sync, state landed); only a kind:"sync" job in blocked or failed can be resolved` });
  nul('a backgrounded resolve', RESOLVE_COMMAND, { stdout: 'Command running in background with ID: b1. Output is being written to: /tmp/x' });
  nul('a resolve whose response names no job id', `node ${CTM_DIR}/bin/land.js resolve ${SYNC_JOB} --worktree "$PWD" --wait`, { stdout: 'land: something went sideways', stderr: '' });

  // The refusal and miss shapes classify as themselves — counted, never armed on the sync job id the
  // command line carries (which is never an input to any of this).
  assert.deepStrictEqual(
    rw.submitArmVerdict(bashPayload(RESOLVE_COMMAND, { stdout: `{"ok":false,"error":{"jobId":"${SYNC_JOB}"}}` })),
    { kind: 'refused', tool: 'bash' },
    'a refusal is a refusal, even when it names the sync job',
  );
  assert.deepStrictEqual(
    rw.submitArmVerdict(bashPayload(RESOLVE_COMMAND, { stdout: 'land: something went sideways', stderr: '' })),
    { kind: 'no_job_id', tool: 'bash' },
    'a resolve that printed no receipt is a countable miss',
  );
  // The same non-JSON failure line on the verb that already existed: the id it names is the job the
  // command refused to touch, so it must not become the receipt on `land submit` either.
  assert.strictEqual(
    rw.landingSubmitFromHook(bashPayload('land submit', { stdout: '', stderr: `land: error: job_terminal: job ${SYNC_JOB} is already landed` })),
    null,
    'a non-JSON refusal is never read as a receipt',
  );
});

test('resolver: main holds the resolve job through queued/in_progress and wakes on the same paragraph', async () => {
  const root = tempRoot();
  try {
    const walk = ['queued', 'in_progress', 'landed'];
    const watched = [];
    let reads = 0;
    const { code, stderr } = await runMain({
      stdinText: JSON.stringify(bashPayload(RESOLVE_COMMAND, { stdout: RESOLVE_RECEIPT_STDOUT })),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: (_root, id) => { watched.push(id); return resolveJobInState(walk[Math.min(reads++, walk.length - 1)]); },
      landingRootFor: () => root,
    });
    assert.deepStrictEqual([...new Set(watched)], [RESOLVE_JOB], 'only the receipt job is ever read — never the sync job id in the command');
    assert.ok(reads >= 3, `the pending states are polled through before the terminal one (reads=${reads})`);
    assert.strictEqual(code, 2, 'the terminal resolve job wakes the resolver session');
    assert.strictEqual(
      stderr,
      `${rw.outcomeText(resolveJobInState('landed'), { target: 'main' })}\n`,
      'the wake is the existing paragraph, unchanged',
    );
    assert.deepStrictEqual(
      readMetricRows(root).filter((row) => row.event === 'rewake-armed'),
      [{
        contract: rw.REWAKE_EVENT_CONTRACT, event: 'rewake-armed', jobId: RESOLVE_JOB, tool: 'bash', session: SESSION, at: new Date(0).toISOString(),
      }],
      'the resolve arm is counted on the job it will follow',
    );
    assert.ok(!fs.existsSync(rw.lockPathFor(root, RESOLVE_JOB, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('resolver: a resolve job another session submitted is never watched', async () => {
  const root = tempRoot();
  try {
    const { code, stderr } = await runMain({
      stdinText: JSON.stringify(bashPayload(RESOLVE_COMMAND, { stdout: RESOLVE_RECEIPT_STDOUT })),
      env: { CTM_SESSION_ID: 'ctm-other' },
      now: () => 0,
      sleep: async () => {},
      readJob: () => resolveJobInState('landed'),
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0, 'ownership still decides whether a watcher is warranted');
    assert.strictEqual(stderr, '');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, RESOLVE_JOB, SESSION)), 'the owning session\'s lock was never taken');
    assert.deepStrictEqual(readMetricRows(root), [], 'a foreign job is not even counted as an arm');
  } finally {
    cleanup(root);
  }
});

// ─── the terminal fast path ──
// The watcher keeps only its terminal fast path. A HELD job is not terminal — the queue holds it in
// place with `state: 'queued'` (lib/landing/queue-holds.js) — but the hold already carries an
// attention telling its submitter exactly what to do, and CTM's drain delivers that
// (lib/program/attention-sweeps.js). A wake here would say the same thing a second time, and a job
// held for hours would keep this process polling for up to 12 h, so the watcher defers to the
// attention: one `rewake-deferred-to-attention` row, no stderr, exit 0. A watch that reaches its own
// deadline instead counts `rewake-lapsed` (with the last state it read), because that is the case
// the `outcome` attention has to take over.
//
// ─── The target_dirty HOLD notice ──────────────────────────────────────────

/** A held job: pending, in place, and carrying the hold's own instruction. */
function attentionHeldJob(reason = 'conflict') {
  return jobInState('queued', {
    hold: {
      reason, attention_id: 'att-01examplejob0002', since: '2026-11-11T09:00:00.000Z', by: 'preview', paths: ['lib/landing/rewake-watch.js'], base: TIP, failing: [], log: null,
    },
    attention: { id: 'att-01examplejob0002', reason, next_step: 'merge main into the branch, resolve, commit through the gate, then run land submit.' },
  });
}

/** The job record of a PASSed job the runner held on a dirty target checkout. */
function heldJob(extra = {}) {
  return jobInState('queued', {
    reason: null,
    verdict: 'PASS',
    retryAfterTargetClean: true,
    holdReason: 'target_dirty',
    holdPaths: ['src/a.js', 'src/b.js'],
    heldSince: '2026-11-10T12:00:00.000Z',
    ...extra,
  });
}

test('the held notice is pure — it names the paths and says HELD, never that the landing failed', () => {
  const notice = rw.heldNotice(heldJob());
  assert.ok(notice, 'a held job is announced');
  assert.match(notice.text, new RegExp(`^Landing job ${JOB_ID} \\(design/landing-followup-wake@${'a'.repeat(12)}\\) is held, not failed, at 2026-11-10T12:00:00.000Z: `));
  assert.ok(notice.text.includes('the target checkout has local changes in src/a.js, src/b.js'), 'the overlapping paths are named');
  assert.ok(notice.text.includes('Nothing is wrong with the gate (it PASSed)'), 'the PASS is stated, so the submitter does not chase the gate');
  assert.ok(notice.text.includes('with no new gate run'), 'the re-attempt costs no gate');
  assert.ok(notice.text.includes('do not resubmit it.'), 'the one action the hold exists to prevent is named');
  // The words "failed"/"blocked" appear only inside "is held, not failed" — never as this job's state
  // (the same `<state> at <time>` shape `outcomeText` uses), and never as a reason to resubmit.
  assert.ok(!/\b(failed|blocked|canceled) at /.test(notice.text), 'no terminal state is claimed for this job');
  assert.ok(!notice.text.includes('Inspect: land inspect'), 'sending the submitter to `land inspect` would say the job is over');

  // A job that is not held has nothing to say; a hold with no paths still says what it waits for.
  assert.strictEqual(rw.heldNotice(jobInState('queued')), null);
  assert.strictEqual(rw.heldNotice(jobInState('landed')), null);
  assert.strictEqual(rw.heldNotice(null), null);
  assert.strictEqual(rw.heldNotice(jobInState('queued', { retryAfterTargetClean: true, holdReason: 'other' })), null, 'only the target_dirty hold is announced');
  assert.ok(rw.heldNotice(heldJob({ holdPaths: [] })).text.includes('local changes in the target checkout'));

  // One line per HOLD, not one per poll: the same hold is not announced twice, a LATER hold is.
  const again = rw.heldNotice(heldJob(), notice.key);
  assert.strictEqual(again, null, 'the same hold is printed once');
  const reheld = rw.heldNotice(heldJob({ heldSince: '2026-11-10T13:00:00.000Z' }), notice.key);
  assert.ok(reheld && reheld.key !== notice.key, 'a re-attempt that is held again is its own notice');
});

test('the watcher prints the held line once and KEEPS WATCHING until the job lands', async () => {
  const root = tempRoot();
  try {
    // Two polls of the same hold, then the job lands on its own — the point of the hold: no resubmit.
    const walk = [heldJob(), heldJob(), jobInState('landed')];
    let reads = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => walk[Math.min(reads++, walk.length - 1)],
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 2, 'the watcher keeps watching the held job and wakes on the landing');
    assert.strictEqual(reads, 3, 'it polled through the hold rather than exiting');
    const lines = stderr.split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 2, 'exactly two lines: the one hold notice and the outcome');
    assert.strictEqual(lines[0], rw.heldNotice(heldJob()).text, 'the held line is the module’s own text');
    assert.strictEqual(lines[1], rw.outcomeText(jobInState('landed'), { target: 'main' }), 'and the wake is the usual outcome paragraph');
    assert.ok(!lines[1].includes('held'), 'the wake is not a second hold notice');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('a job that gains a hold defers to its attention — exit 0, no stderr, one row', async () => {
  const root = tempRoot();
  try {
    let reads = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      // The hold arrives while the watcher is already polling: the first read is an ordinary queued
      // job, every later one is held and still queued.
      readJob: () => (reads++ === 0 ? jobInState('queued') : attentionHeldJob()),
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0, 'a held job is not terminal: the session is not woken');
    assert.strictEqual(stderr, '', 'the hold\'s attention is the message; the watcher prints nothing');
    assert.ok(reads >= 2, `the hold was observed on a later poll (reads=${reads})`);
    assert.deepStrictEqual(readMetricRows(root), [
      {
        contract: rw.REWAKE_EVENT_CONTRACT, event: 'rewake-armed', jobId: JOB_ID, tool: 'bash', session: SESSION, at: new Date(0).toISOString(),
      },
      {
        contract: rw.REWAKE_EVENT_CONTRACT, event: 'rewake-deferred-to-attention', jobId: JOB_ID, session: SESSION, reason: 'conflict', at: new Date(0).toISOString(),
      },
    ], 'exactly one deferred row (after the arm), and never an outcome row');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released by the existing finally');
  } finally {
    cleanup(root);
  }
});

test('a job already held on the first read exits after one poll', async () => {
  const root = tempRoot();
  try {
    let reads = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => { reads += 1; return attentionHeldJob('gate_failed'); },
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
    // Two reads: main's pre-lock ownership read, then the first loop read that sees the hold. Nothing
    // polls again — a deferred job is not waited on.
    assert.strictEqual(reads, 2, 'the watcher never polls past the hold it has deferred to');
    const rows = readMetricRows(root).filter((row) => row.event === 'rewake-deferred-to-attention');
    assert.strictEqual(rows.length, 1, 'exactly one deferred row');
    assert.strictEqual(rows[0].reason, 'gate_failed', 'the hold reason is carried verbatim');
    assert.deepStrictEqual(readMetricRows(root).filter((row) => row.event === 'rewake'), [], 'no outcome row is written');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('the deadline appends exactly one rewake-lapsed row naming the last state read', async () => {
  const root = tempRoot();
  try {
    let clock = 0;
    let reads = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => clock,
      sleep: async () => { clock += 60_000; },
      deadlineMs: 1000,
      readJob: () => { reads += 1; return jobInState('queued'); },
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0, 'a lapsed watch says nothing');
    assert.strictEqual(stderr, '');
    assert.ok(reads >= 2, `the job was polled more than once (reads=${reads})`);
    const rows = readMetricRows(root);
    const lapsed = rows.filter((row) => row.event === 'rewake-lapsed');
    assert.strictEqual(lapsed.length, 1, 'exactly one lapsed row');
    assert.strictEqual(lapsed[0].contract, rw.REWAKE_EVENT_CONTRACT);
    assert.strictEqual(lapsed[0].jobId, JOB_ID);
    assert.strictEqual(lapsed[0].session, SESSION);
    assert.strictEqual(lapsed[0].state, 'queued', 'the last state the watcher read is reported');
    assert.strictEqual(lapsed[0].at, new Date(clock).toISOString(), 'the row carries the injected clock');
    assert.deepStrictEqual(rows.filter((row) => row.event === 'rewake'), [], 'a lapsed watch is not an outcome');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('a lapsed watch whose only loop read failed reports a null state', async () => {
  const root = tempRoot();
  try {
    let clock = 0;
    let calls = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      // Start past nothing: the first loop read throws, the sleep carries the clock past the deadline,
      // and the last read the watcher managed is `null` (it never got a state to report).
      now: () => clock,
      sleep: async () => { clock += 60_000; },
      deadlineMs: 1000,
      readJob: () => {
        calls += 1;
        // Call 1 is main's pre-loop ownership read; every loop read is torn.
        if (calls === 1) return jobInState('queued');
        throw new Error('torn read');
      },
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0, 'two read errors are still below the silent-abandon threshold');
    assert.strictEqual(stderr, '');
    const lapsed = readMetricRows(root).filter((row) => row.event === 'rewake-lapsed');
    assert.strictEqual(lapsed.length, 1, 'exactly one lapsed row');
    assert.strictEqual(lapsed[0].state, null, 'no state was ever read, so the row says so');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('a hold that outlives the deadline still exits silent — a hold is not a wake', async () => {
  const root = tempRoot();
  try {
    let clock = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => clock,
      sleep: async () => { clock += 600_000; },
      deadlineMs: 1_000_000,
      readJob: () => heldJob(),
      landingRootFor: () => root,
    });
    assert.strictEqual(code, 0, 'the hold never wakes a session on its own — exit 0');
    assert.strictEqual(stderr.split('\n').filter(Boolean).length, 1, 'one held line for the whole watch, not one per poll');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

// ─── The lock names a process by pid AND start time; the poll read counts real errors ──────
// A watcher killed by a signal leaves its lock behind, and this box's pid counter (pid_max
// 4,194,304) wraps in under 3 h — so a recycled pid made a dead watcher's lock look live and CTM's
// `hasLiveWatcher` suppressed the submitter's outcome for good. The lock body now carries
// /proc/<pid>/stat field 22 (`starttime`) as well, and a reader compares it.
//
// The second half is the poll read: `queue.readJob` wraps `readJsonSafe`, which turns ANY read error
// into null, so the loop's three-strike counter never counted anything (a torn file read as "the job
// vanished"). The loop's default reader is the strict `state.readJson` now: null is ENOENT only.

/** A `/proc/<pid>/stat` line whose comm field (2) is exactly `comm` — spaces and parens included. */
function procStatLine(pid, comm, startTime) {
  // Fields 3..22 as the kernel prints them after `") "`: index 0 is field 3 (state) and index 19 is
  // field 22 (starttime), which is the index readProcStartTime must land on.
  const after = ['R', ...Array.from({ length: 18 }, (_, i) => String(i + 1)), String(startTime)];
  return `${pid} (${comm}) ${after.join(' ')}`;
}

test('readProcStartTime reads field 22 after the LAST ")", so a comm containing ")" and " " still parses', async () => {
  const stat = procStatLine(1234, 'a) (b c', 4242);
  assert.ok(stat.startsWith('1234 (a) (b c) R '), `the fixture is the adversarial comm shape: ${stat}`);
  assert.strictEqual(await rw.readProcStartTime(1234, { readFile: async () => stat }), '4242', 'field 22 is found past the comm');
  assert.strictEqual(
    await rw.readProcStartTime(1234, { readFile: async () => { throw new Error('ENOENT'); } }),
    null,
    'a pid with no /proc entry has no start time',
  );
  // The read is async by design (main-thread-lint: never a blocking read on CTM's tick), so a sync
  // injected reader is awaited rather than called for its return value.
  assert.strictEqual(await rw.readProcStartTime(1234, { readFile: () => stat }), '4242', 'a sync injected reader still works');
  assert.strictEqual(await rw.readProcStartTime(1234, { readFile: () => 'no parens here' }), null, 'a line without the comm field parses to null');
});

test('lockBody writes the start time when it can be read, and the bare pid when it cannot', async () => {
  assert.strictEqual(await rw.lockBody(123, { readStartTime: async () => '456' }), '123 456\n');
  assert.strictEqual(await rw.lockBody(123, { readStartTime: () => '457' }), '123 457\n', 'a sync injected reader is awaited too');
  assert.strictEqual(await rw.lockBody(123, { readStartTime: () => null }), '123\n', 'no start time -> the legacy pid-only body');
});

test('parseLockBody reads both bodies and treats garbage as no holder', () => {
  assert.deepStrictEqual(rw.parseLockBody('123\n'), { pid: 123, startTime: null }, 'the legacy shape');
  assert.deepStrictEqual(rw.parseLockBody('123 456\n'), { pid: 123, startTime: '456' }, 'the lock-body shape');
  assert.deepStrictEqual(rw.parseLockBody('  123 456  '), { pid: 123, startTime: '456' }, 'surrounding whitespace is not a holder');
  assert.deepStrictEqual(rw.parseLockBody('garbage\n'), { pid: null, startTime: null });
  assert.deepStrictEqual(rw.parseLockBody(''), { pid: null, startTime: null });
  assert.deepStrictEqual(rw.parseLockBody(null), { pid: null, startTime: null });
  assert.deepStrictEqual(rw.parseLockBody('0 456\n'), { pid: null, startTime: null }, 'pid 0 is never a holder');
  assert.deepStrictEqual(rw.parseLockBody('123 abc\n'), { pid: null, startTime: null }, 'a non-numeric start time is not a lock');
});

test('lockHolderAlive is the pid AND start-time rule', async () => {
  const readStartTime = () => '777';
  const at = (holder, alive, read = readStartTime) => rw.lockHolderAlive(holder, { isPidAlive: () => alive, readStartTime: read });
  assert.strictEqual(await at({ pid: 42, startTime: '777' }, true), true, 'same live process');
  assert.strictEqual(await at({ pid: 42, startTime: '999' }, true), false, 'a RECYCLED pid — alive, different start time');
  assert.strictEqual(await at({ pid: 42, startTime: '777' }, false), false, 'a dead pid is stale');
  assert.strictEqual(await at({ pid: 42, startTime: null }, true), true, 'a legacy pid-only lock behaves exactly as today');
  assert.strictEqual(await at({ pid: 42, startTime: '777' }, true, async () => null), true, 'a host that cannot read /proc falls back to the pid');
  assert.strictEqual(await at({ pid: 42, startTime: '777' }, true, () => null), true, 'and a sync injected reader is awaited too');
  assert.strictEqual(await at(rw.parseLockBody('garbage'), true), false, 'no pid, no holder');
  assert.strictEqual(await at({ pid: 0, startTime: '777' }, true), false, 'pid 0 is never alive');
});

test('a lock whose live pid has a DIFFERENT start time is stale and is taken over', async (t) => {
  const liveStart = await rw.readProcStartTime(process.pid);
  if (liveStart === null) {
    t.skip('/proc is not readable on this host, so there is no start time to compare');
    return;
  }
  const root = tempRoot();
  try {
    const lockPath = rw.lockPathFor(root, JOB_ID, SESSION);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const wrongStart = String(Number(liveStart) + 1);
    fs.writeFileSync(lockPath, `${process.pid} ${wrongStart}\n`);
    assert.strictEqual(
      await rw.lockHolderAlive(rw.parseLockBody(`${process.pid} ${wrongStart}\n`)),
      false,
      'precondition: this process is alive but the lock names a different start time',
    );
    assert.strictEqual(await rw.acquireLock(lockPath), true, 'the recycled-pid lock is taken over');
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), await rw.lockBody(process.pid), 'and the replacement names this process');

    // The same lock with the REAL start time is still held — the takeover above is about the pid
    // being recycled, never about a live watcher being evicted.
    fs.writeFileSync(lockPath, `${process.pid} ${liveStart}\n`);
    assert.strictEqual(await rw.acquireLock(lockPath), false, 'a live holder with a matching start time keeps its lock');
  } finally {
    cleanup(root);
  }
});

test('two injected read throws and then a terminal read still exit 2', async () => {
  const root = tempRoot();
  try {
    let reads = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      // Call 1 is main's pre-lock ownership read; calls 2 and 3 are torn loop reads — two strikes,
      // one below MAX_CONSECUTIVE_READ_ERRORS, then the job is terminal.
      readJob: () => {
        reads += 1;
        if (reads === 1) return jobInState('queued');
        if (reads <= 3) throw new Error('torn read');
        return jobInState('landed');
      },
      landingRootFor: () => root,
    });
    assert.strictEqual(reads, 4, 'the watcher polled through both failed reads');
    assert.strictEqual(code, 2, 'two read errors are below the threshold: the terminal job is still reported');
    assert.ok(stderr.includes(`Landing job ${JOB_ID}`), `stderr names the job: ${JSON.stringify(stderr)}`);
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('three consecutive read throws abandon the watch silently', async () => {
  const root = tempRoot();
  try {
    let reads = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => {
        reads += 1;
        if (reads === 1) return jobInState('queued');
        throw new Error('torn read');
      },
      landingRootFor: () => root,
    });
    assert.strictEqual(reads, 4, `exactly MAX_CONSECUTIVE_READ_ERRORS (${rw.MAX_CONSECUTIVE_READ_ERRORS}) loop reads failed`);
    assert.strictEqual(code, 0, 'an unreadable queue is never a wake');
    assert.strictEqual(stderr, '');
    assert.ok(!fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), 'the lock is released');
  } finally {
    cleanup(root);
  }
});

test('a job file that vanished (null) exits 0 on the spot', async () => {
  const root = tempRoot();
  try {
    let reads = 0;
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {},
      readJob: () => {
        reads += 1;
        return reads === 1 ? jobInState('queued') : null;
      },
      landingRootFor: () => root,
    });
    assert.strictEqual(reads, 2, 'ENOENT ends the watch at once — it is not a strike');
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
  } finally {
    cleanup(root);
  }
});

test('with the REAL reader a torn job file is a strike, not "the job vanished"', async () => {
  // The earlier default was `queue.readJob` (readJsonSafe), which answers null for a torn file — so
  // this watch exited 0 on the first torn read and the strike counter was dead code. With the strict
  // reader the torn read is a strike, the watcher survives it, and the landing is still reported.
  const root = tempRoot();
  try {
    const jobsDir = path.join(root, 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    const jobFile = path.join(jobsDir, `${JOB_ID}.json`);
    // Jobs written by the queue carry the state contract (lib/landing/state.js#assertContract).
    const writeJob = (job) => fs.writeFileSync(jobFile, JSON.stringify({ contract: 1, ...job }));
    writeJob(jobInState('queued'));

    let sleeps = 0;
    const { code } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => 0,
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 1) fs.writeFileSync(jobFile, 'not json at all'); // a torn read: a strike now, null before
        if (sleeps === 2) writeJob(jobInState('queued'));
        if (sleeps === 3) writeJob(jobInState('landed'));
      },
      landingRootFor: () => root,
    });
    assert.strictEqual(sleeps, 3, 'the watch kept polling past the torn read');
    assert.strictEqual(code, 2, 'the torn read counted as a strike, so the landing was still delivered');
  } finally {
    cleanup(root);
  }
});
