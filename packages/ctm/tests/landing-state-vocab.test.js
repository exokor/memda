'use strict';
// ONE CANONICAL LANDING-STATE VOCABULARY.
//
// THE DEFECT THIS PINS. A landing job's state vocabulary was declared in many places that disagreed:
// some omitted `parked_conflict`, others did not know the handed-off pair `forwarded`/`forwarding`, and
// `JOB_STATES` itself had no reader at all — so nothing could notice the drift. The fix moved the
// vocabulary to ONE owner (`lib/landing/queue/init/01.js`), made every other site import it, and added
// `bin/landing-state-vocab-lint.js` to keep it that way. This file is the behavioural half of the pin:
// the gate catches a re-spelled ARRAY, these assertions catch a re-spelled MEANING (an exit code, a
// cell, a read-model window) and catch the two shims drifting from the canonical set.
//
// PURE-ish UNIT TEST: no repository, no runner, no gate, no child process. The corpus is written to a
// scratch landing store under os.tmpdir() (NEVER the live `.git/landing`).
//
// @test-inputs: ../lib/landing/queue/init/01.js ../lib/landing/queue/parts/02-main-red.js ../lib/landing/queue/parts/03-held-cell.js ../lib/landing/queue-read-models.js ../lib/landing/ctm-view.js ../lib/landing/forward.js ../lib/landing/queue.js ../bin/land.js ../../agent/lib/landing-mcp-tools.js ../bin/landing-state-vocab-lint.js ../lint/landing-state-vocab.config.json

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// The agent project's directory is named by the layout resolver (`NAME_TO_PROJECT`), never spelled out
// here: `tools/lib-repo-layout.js` is the one place that knows which directory a project lives in on this
// tree, and `../../tools/layout-literal-lint.js` fails a test that hard-codes it.
const { REPO_ROOT, NAME_TO_PROJECT, projectDirs } = require('../../../tools/lib-repo-layout');

const CTM_DIR = projectDirs().ctm;
const MEMDA_DIR = projectDirs()[NAME_TO_PROJECT.get('memda')];

const ctmView = require('../lib/landing/ctm-view');
const forward = require('../lib/landing/forward');
const readModels = require('../lib/landing/queue-read-models');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const unaccountedAlarm = require('../lib/landing/unaccounted-alarm');

// Shim 2 of 2 (package boundary), read as SOURCE rather than required. Memda must never require a
// CTM module, and a CTM test cannot require the memda module by a static
// literal path either: `../../tools/layout-literal-lint.js` fails the spelled-out project directory and
// `../../tools/dynamic-require-lint.js` fails the computed one, both with an empty baseline. Reading the file
// needs neither, and it is enough for the promise the gate's allowlist entry makes — the copy must equal
// the canonical set — which is exactly what the assertion below checks. The shim's own behaviour is
// covered where it lives (memda's landing-status-projection / landing-mcp-submit-args / mcp-contract
// tests).
const MEMDA_TOOLS_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, MEMDA_DIR, 'lib/landing-mcp-tools.js'), 'utf8');

// Every `const NAME = Object.freeze(['a', 'b'])` in a source, as `NAME -> [strings]`. Flat literals
// only, which is all this file needs to pin.
function frozenArrayLiterals(source) {
  const found = new Map();
  const pattern = /const\s+([A-Z][A-Z0-9_]*)\s*=\s*Object\.freeze\(\[([^\]]*)\]\)/g;
  let match = pattern.exec(source);
  while (match) {
    found.set(match[1], [...match[2].matchAll(/'([^']*)'/g)].map((item) => item[1]));
    match = pattern.exec(source);
  }
  return found;
}

// --- a scratch landing store ---------------------------------------------------------------------

const roots = [];
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function store(prefix = 'landing-vocab-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  state.ensureDirs(root);
  return root;
}

// One job record on disk, exactly the contract every reader (`listJobs`, `statusJobs`, `jobSummary`,
// `stateCell`) expects — written through the queue's own writer, never a hand-rolled JSON blob.
function seed(root, job) {
  queue.writeJob(root, { contract: state.CONTRACT, reason: null, timestamps: {}, ...job });
  return queue.readJob(root, job.id);
}

// --- the canonical sets --------------------------------------------------------------

test('JOB_STATES is the nine-name vocabulary, including the handed-off pair and parked_conflict', () => {
  assert.deepEqual(
    [...queue.JOB_STATES],
    ['queued', 'in_progress', 'forwarded', 'forwarding', 'landed', 'failed', 'blocked', 'canceled', 'parked_conflict'],
  );
  // The three states the earlier declarations disagreed about, named explicitly: `forwarded` and
  // `forwarding` were in NO declaration anywhere before, and some sites had never
  // heard of `parked_conflict`.
  for (const name of ['forwarded', 'forwarding', 'parked_conflict']) {
    assert.ok(queue.JOB_STATES.includes(name), `${name} must be a canonical state`);
  }
  assert.equal(queue.PARKED_STATE, 'parked_conflict', 'PARKED_STATE is the one parked-state spelling');
});

test('every canonical state is classified exactly once — active, handed-off, or terminal', () => {
  const partition = [
    ...queue.ACTIVE_STATES,
    ...queue.HANDED_OFF_STATES,
    ...queue.TERMINAL_STATES,
  ];
  // No state is in two buckets, and none is missing: a tenth state added to JOB_STATES without a
  // classification fails HERE rather than silently falling through every `isTerminal`/`isActive` test
  // in the codebase, which is the shape of the defect this module closes.
  assert.equal(new Set(partition).size, partition.length, 'the three buckets must be disjoint');
  assert.deepEqual([...partition].sort(), [...queue.JOB_STATES].sort());
  assert.deepEqual([...queue.ACTIVE_STATES], ['queued', 'in_progress']);
  assert.deepEqual([...queue.HANDED_OFF_STATES], ['forwarded', 'forwarding']);
});

test('parked_conflict is TERMINAL; the handed-off pair is NOT (a hand-off is not an outcome)', () => {
  assert.ok(queue.TERMINAL_STATES.includes('parked_conflict'),
    'a park left the queue — it must be terminal, or the runner re-picks it and `land status` lists it forever');
  for (const name of queue.HANDED_OFF_STATES) {
    assert.ok(!queue.TERMINAL_STATES.includes(name),
      `${name} is not terminal: the integrator holds the outcome, not this box`);
    assert.ok(!queue.ACTIVE_STATES.includes(name),
      `${name} is not live queue work on this box either — that is the whole point of the handed-off bucket`);
  }
  // The one retirable state is terminal, and it is the only one.
  assert.deepEqual([...queue.RETIRABLE_STATES], ['blocked']);
  for (const name of queue.RETIRABLE_STATES) assert.ok(queue.TERMINAL_STATES.includes(name));
});

test('isHandedOff is the one predicate over the handed-off half', () => {
  for (const jobState of queue.JOB_STATES) {
    assert.equal(
      queue.isHandedOff({ state: jobState }),
      queue.HANDED_OFF_STATES.includes(jobState),
      `isHandedOff must agree with HANDED_OFF_STATES for ${jobState}`,
    );
  }
  assert.equal(queue.isHandedOff(null), false);
  assert.equal(queue.isHandedOff({}), false);
});

// --- the exit code, in BOTH copies ----------------------------------------------------

// The frozen CLI (`bin/land.js`) and the forwarded-wait helper (`lib/landing/forward.js`) each carry a
// copy of this function; `bin/land.js` is size-frozen, so the copy stays and this test is what keeps
// it honest. Compared as whitespace-normalized source: a behavioural comparison of the frozen copy
// would require SPAWNING the CLI, which a unit-tier file may not do.
function exitCodeSourceOf(relative) {
  const source = fs.readFileSync(path.join(__dirname, relative), 'utf8');
  const match = /function exitCodeForState\(jobState\) \{[\s\S]*?\n\}/.exec(source);
  assert.ok(match, `exitCodeForState not found in ${relative}`);
  return match[0].replace(/\s+/g, ' ').trim();
}

test('exitCodeForState — 0 landed, 1 failed/blocked/canceled, 3 parked, 2 everything else', () => {
  const cases = [
    ['landed', 0],
    ['failed', 1],
    ['blocked', 1],
    ['canceled', 1],
    ['parked_conflict', 3],
    // Never an outcome: a job still in the queue, or handed off to an integrator whose answer has not
    // been read back. 2 is the "the wait did not resolve" code — a handed-off job must not exit as if
    // it had landed.
    ['queued', 2],
    ['in_progress', 2],
    ['forwarded', 2],
    ['forwarding', 2],
    ['', 2],
    [null, 2],
    [undefined, 2],
  ];
  for (const [jobState, expected] of cases) {
    assert.equal(forward.exitCodeForState(jobState), expected, `exitCodeForState(${JSON.stringify(jobState)})`);
  }
  // The four codes exhausted: nothing maps to 4+ (an unmapped code would be read as a crash by shell
  // callers, which is the failure mode a run of `case` statements invites).
  const codes = new Set(queue.JOB_STATES.map((jobState) => forward.exitCodeForState(jobState)));
  assert.deepEqual([...codes].sort((left, right) => left - right), [0, 1, 2, 3]);
});

test('the frozen CLI copy of exitCodeForState is identical to the helper copy', () => {
  assert.equal(exitCodeSourceOf('../bin/land.js'), exitCodeSourceOf('../lib/landing/forward.js'));
});

// --- the corpus ----------------------------------------------------------------------------

test('every job in the fixture corpus carries a state from JOB_STATES', () => {
  const root = store();
  const corpusStates = [...queue.ACTIVE_STATES, ...queue.HANDED_OFF_STATES, ...queue.TERMINAL_STATES];
  // COVERAGE, the sticky half: the corpus must name every canonical state, so adding a tenth to
  // JOB_STATES fails here until the corpus (and therefore the assertion below) covers it.
  assert.deepEqual([...new Set(corpusStates)].sort(), [...queue.JOB_STATES].sort());

  const extras = {
    parked_conflict: { parked: { at: new Date().toISOString(), reason: 'conflict' } },
    forwarded: { forwarded: { integrator: 'box-a', integratorJobId: 'job-1', observedAt: new Date().toISOString() } },
    forwarding: { forwardPending: { attempts: 2, firstAttemptAt: new Date().toISOString() } },
  };
  corpusStates.forEach((jobState, index) => {
    seed(root, {
      id: `vocab-${index}-${jobState}`,
      branch: `lane/${jobState}`,
      tip: '0'.repeat(40),
      title: `${jobState} fixture`,
      state: jobState,
      ...(extras[jobState] || {}),
    });
  });

  const jobs = queue.listJobs(root);
  assert.equal(jobs.length, corpusStates.length, 'every fixture job must read back');
  for (const job of jobs) {
    assert.ok(queue.JOB_STATES.includes(job.state), `${job.id} has state ${JSON.stringify(job.state)}`);
  }
  assert.deepEqual([...new Set(jobs.map((job) => job.state))].sort(), [...queue.JOB_STATES].sort());
});

test('the corpus check has teeth — a re-spelled state is not in JOB_STATES', () => {
  const root = store();
  // Two invented near-misses: `parked` (the short form a reader
  // might guess) and `conflict` (the hold's reason mistaken for the state).
  const RESPELLED = ['parked', 'conflict', 'in-progress', 'inProgress', 'InProgress'];
  // The id is the job's file name; two of these spellings differ only by case, and a
  // case-insensitive disk (macOS APFS default) folds such names onto one file.
  const ids = RESPELLED.map((_, index) => `wrong-${index}`);
  assert.equal(new Set(ids.map((id) => id.toLowerCase())).size, ids.length,
    'fixture ids must differ by more than case: they are file names on a possibly case-insensitive disk');
  RESPELLED.forEach((wrong, index) => {
    seed(root, {
      id: ids[index],
      branch: `lane/${ids[index]}`,
      tip: '0'.repeat(40),
      title: 're-spelled fixture',
      state: wrong,
    });
  });
  const jobs = queue.listJobs(root);
  assert.equal(jobs.length, 5);
  for (const job of jobs) {
    assert.equal(queue.JOB_STATES.includes(job.state), false, `${job.state} must NOT be canonical`);
  }
  // The read-back states are exactly the five re-spellings (sorted), so no spelling was folded away.
  assert.deepEqual([...jobs.map((job) => job.state)].sort(), [...RESPELLED].sort());
});

// --- the read models ----------------------------------------------------------------------

test('jobSummary carries the hand-off record and the pending-forward record', () => {
  const now = Date.now();
  const { jobSummary } = readModels.createReadModels({
    priorityOf: () => 'normal',
    priorityRank: () => 0,
    listJobs: () => [],
  });
  const forwardedAt = new Date(now - 60000).toISOString();

  const handedOff = jobSummary({
    id: 'j1',
    branch: 'lane/a',
    state: 'forwarded',
    forwarded: { integrator: 'box-a', integratorJobId: 'job-9', observedAt: forwardedAt },
    forwardPending: null,
  });
  assert.equal(handedOff.state, 'forwarded');
  assert.deepEqual(handedOff.forwarded, { integrator: 'box-a', integratorJobId: 'job-9', observedAt: forwardedAt });

  const pending = jobSummary({ id: 'j2', state: 'forwarding', forwardPending: { attempts: 3 } });
  assert.deepEqual(pending.forwardPending, { attempts: 3 });
  assert.equal(pending.forwarded, null);

  // An explicit `null`, never `undefined`: `land status --json` must show the key on every row, or a
  // reader cannot tell "never forwarded" from "this build does not know about forwards".
  const plain = jobSummary({ id: 'j3', state: 'queued' });
  assert.equal(plain.forwarded, null);
  assert.equal(plain.forwardPending, null);
});

test('statusJobs treats parked_conflict as terminal and a hand-off as not', () => {
  const now = Date.parse('2026-11-17T12:00:00Z');
  const long = (minutes) => new Date(now - minutes * 60000).toISOString();
  const jobs = [
    // Parked seconds ago after a long queue: dated by `parked.at`, so it is news and shows.
    { id: 'fresh-park', state: 'parked_conflict', parked: { at: long(1) }, timestamps: { queued: long(60 * 24 * 7), started: long(60 * 24 * 5) } },
    // Parked days ago: terminal and outside the window, so it does not.
    { id: 'old-park', state: 'parked_conflict', parked: { at: long(60 * 24 * 3) }, timestamps: { queued: long(60 * 24 * 9) } },
    // A handed-off job is NOT terminal: its own last transition is `started` days ago, and it must
    // still show — the session has to be able to see where its work went.
    { id: 'forwarded', state: 'forwarded', timestamps: { queued: long(60 * 24 * 9), started: long(60 * 24 * 4) } },
    { id: 'forwarding', state: 'forwarding', timestamps: { queued: long(60 * 24 * 8), started: long(60 * 24 * 4) } },
    { id: 'active', state: 'in_progress', timestamps: { queued: long(60 * 24 * 2), started: long(60 * 24 * 2) } },
  ];
  const shown = readModels.statusJobs(jobs, { now }).map((job) => job.id);
  assert.deepEqual(shown, ['fresh-park', 'forwarded', 'forwarding', 'active']);
});

test('stateCell names the integrator that holds a forwarded job’s outcome', () => {
  const now = Date.parse('2026-11-17T12:00:00Z');
  const cell = queue.stateCell(
    { state: 'forwarded', forwarded: { integrator: 'box-a', integratorJobId: 'job-9', observedAt: new Date(now - 15 * 60000).toISOString() } },
    now,
  );
  assert.equal(cell, 'forwarded -> box-a #job-9 (15m)');
  // A remote hold rides the same cell — a handed-off job whose forward is itself blocked must say so,
  // or the hand-off reads as progress.
  assert.equal(
    queue.stateCell({ state: 'forwarded', forwarded: { integrator: 'box-a', integratorJobId: 'job-9', observedAt: new Date(now).toISOString(), remoteHold: { reason: 'conflict' } } }, now),
    'forwarded -> box-a #job-9 (0m), HELD (remote: conflict)',
  );
  // A record with no hand-off detail still names its state rather than printing nothing.
  assert.equal(queue.stateCell({ state: 'forwarded' }, now), 'forwarded');
});

// A MIRROR job whose work the INTEGRATOR has HELD — `forwarded.remoteHold` — reports the
// top-level `state` as held (never `forwarded`, which reads as progress) with the reason, the conflict
// paths, the failing names, the log path and the integrator job id, and DERIVES all of it: the stored
// file is not rewritten, so a cleared hold reads as `forwarded` again and a terminal remote stops
// reporting a hold.
test('a mirror job HELD on the integrator reports state held with reason, paths and job id — and clears back', () => {
  const { jobSummary } = readModels.createReadModels({
    priorityOf: () => 'normal',
    priorityRank: () => 0,
    listJobs: () => [],
  });
  const job = {
    id: 'm1', state: 'forwarded', tip: 'tip-m', branch: 'lane/m',
    forwarded: {
      integrator: 'bx-example02', integratorJobId: '01m0000000000000', remoteState: 'queued',
      observedAt: '2026-11-18T00:00:00.000Z',
      integratorRev: 'queued@2026-11-18T00:00:00.000Z',
      remoteHold: {
        reason: 'conflict', paths: ['.gitignore', 'docs/README.md'], base: '6d80354b'.repeat(5),
        targetRef: 'refs/heads/main', failing: ['docs/readme.test.js'], log: '/home/example/.git/landing/gate-logs/01m0000000000000.log',
      },
    },
  };
  const summary = jobSummary(job);
  assert.equal(summary.state, 'held', 'the top-level state says HELD, not forwarded');
  assert.equal(summary.remoteHold.reason, 'conflict');
  assert.deepEqual(summary.remoteHold.paths, ['.gitignore', 'docs/README.md']);
  assert.deepEqual(summary.remoteHold.failing, ['docs/readme.test.js']);
  assert.equal(summary.remoteHold.log, '/home/example/.git/landing/gate-logs/01m0000000000000.log');
  assert.equal(summary.remoteHold.integrator, 'bx-example02');
  assert.equal(summary.remoteHold.integratorJobId, '01m0000000000000');
  assert.equal(summary.remoteHold.remote, true, 'a remote hold is marked so a reader never treats it as releasable here');
  assert.equal(summary.forwarded.remoteHold.reason, 'conflict', 'the raw record is untouched (derivation, not a rewrite)');

  // The text renders WHAT the integrator held on, from the record alone.
  assert.equal(
    queue.stateCell(job, Date.parse('2026-11-18T00:00:00.000Z')),
    'forwarded -> bx-example02 #01m0000000000000 (0m), HELD (remote: conflict on .gitignore, docs/README.md; failing: docs/readme.test.js; log: /home/example/.git/landing/gate-logs/01m0000000000000.log)',
  );
  // A remote hold is already named in the cell, so the local `HELD:<reason>` tag is suppressed, never doubled.
  assert.equal(queue.holdTag({ state: 'held', hold: summary.remoteHold }), '');

  // Cleared (the integrator released it): back to the plain `forwarded` row, nothing held.
  const cleared = jobSummary({ ...job, forwarded: { ...job.forwarded, remoteHold: null } });
  assert.equal(cleared.state, 'forwarded');
  assert.equal(cleared.remoteHold, null);

  // Terminal on the far side (the remote landed/canceled): no hold to report either.
  const terminal = jobSummary({ ...job, forwarded: { ...job.forwarded, remoteState: 'landed' } });
  assert.equal(terminal.state, 'forwarded');
  assert.equal(terminal.remoteHold, null);

  // A bare older hold (`{reason}` only) still says HELD, exactly as before this change.
  const bare = jobSummary({ ...job, forwarded: { ...job.forwarded, remoteHold: { reason: 'conflict' } } });
  assert.equal(queue.stateCell({ ...bare, forwarded: { ...job.forwarded, remoteHold: { reason: 'conflict' } } }, Date.parse('2026-11-18T00:00:00.000Z')), 'forwarded -> bx-example02 #01m0000000000000 (0m), HELD (remote: conflict)');
});

// --- the two shims, pinned -----------------------------------------------------------------

test('every converted site re-exports the SAME canonical object, not an equal copy', () => {
  // Identity, not deep-equality: an imported set IS the canonical one, so re-spelling it anywhere on
  // these paths fails here at once. These four are the exported constants the consumers read
  // (watchdog.js:1028 / watchdog-wiring.js:555 read `landing-job-of`'s; events.js:1009 reads
  // `events-render`'s) — the rows that say "import the canonical set".
  assert.equal(require('../lib/program/attention-sweeps').TERMINAL_STATES, queue.TERMINAL_STATES);
  assert.equal(require('../lib/program/attention-sweeps').PARKED_STATE, queue.PARKED_STATE);
  assert.equal(require('../lib/program/landing-job-of').WAIT_RESOLVED_STATES, queue.TERMINAL_STATES);
  assert.equal(require('../lib/program/events-render').LANDING_TERMINAL_STATES, queue.TERMINAL_STATES);
  assert.equal(require('../lib/oneoff/progress').LANDING_TERMINAL_STATES, queue.TERMINAL_STATES);
  // `lib/landing/train-async.js`'s `SETTLED_STATES` is private, so it is pinned by the gate instead
  // (zero declarations in that file) and by tests/landing-train-async.test.js.
});

test('the two legacy shims equal the canonical sets they copy', () => {
  // Shim 2 (package boundary). Shim 1 (`lib/landing/queue-read-models.js#TERMINAL_STATES`) is not
  // exported — it is loaded inside the queue module's own load, so it cannot require the facade — and
  // is pinned behaviourally by the `statusJobs` case above instead.
  const shim = frozenArrayLiterals(MEMDA_TOOLS_SOURCE);
  assert.deepEqual(shim.get('TERMINAL_LANDING_STATES'), [...queue.TERMINAL_STATES]);
  assert.deepEqual(shim.get('HANDED_OFF_LANDING_STATES'), [...queue.HANDED_OFF_STATES]);
  // A parse that silently matched nothing would make the two assertions above vacuous.
  assert.ok(shim.size >= 2, 'the shim source must declare both frozen sets');
  // ctm-view re-exports the canonical set rather than declaring its own.
  assert.deepEqual([...ctmView.TERMINAL_STATES], [...queue.TERMINAL_STATES]);
});

// --- the census's reason vocabulary -----------------------------------------------------------------
//
// The SAME pin for the accounting pass's REASON list (`lib/landing/accounting.js#REASONS`): its
// `SEVERITY_OF_REASON` map's own comment promises "the test asserts every reason the classifier can
// return is listed here", so an UNACCOUNTED reason the map omits — `forward-failed-stranded`, added for
// the mirror-never-loses-a-commit fix — would otherwise pass silently. The map is read as SOURCE (the
// module's public surface is intentionally exactly the three entry points, so the vocabularies are
// not exported); behaviour alone cannot prove totality, because a reason missing from the map falls
// back to `structural` (accounting.js:221) and would look identical to a listed one.

const ACCOUNTING_SOURCE = fs.readFileSync(path.join(__dirname, '../lib/landing/accounting.js'), 'utf8');

// Every `KEY: 'value'` inside `const NAME = Object.freeze({ ... })`, as a Map(KEY → 'value'). Flat
// string literals only, single- or multi-line, which is all this file pins.
function frozenStringMap(source, name) {
  const block = new RegExp(`const\\s+${name}\\s*=\\s*Object\\.freeze\\(\\{([\\s\\S]*?)\\}\\);`).exec(source);
  assert.ok(block, `const ${name} not found in accounting.js`);
  const found = new Map();
  const entry = /([A-Z][A-Z0-9_]*):\s*'([^']*)'/g;
  let match = entry.exec(block[1]);
  while (match) {
    found.set(match[1], match[2]);
    match = entry.exec(block[1]);
  }
  return found;
}

// `SEVERITY_OF_REASON`'s entries, resolved through `SEVERITIES`: Map(REASON_KEY → severity string).
function severityOfReasonFromSource(source) {
  const severities = frozenStringMap(source, 'SEVERITIES');
  const block = /const\s+SEVERITY_OF_REASON\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\);/.exec(source);
  assert.ok(block, 'const SEVERITY_OF_REASON not found in accounting.js');
  const found = new Map();
  const entry = /\[REASONS\.([A-Z][A-Z0-9_]*)\]:\s*SEVERITIES\.([A-Z][A-Z0-9_]*)/g;
  let match = entry.exec(block[1]);
  while (match) {
    found.set(match[1], severities.get(match[2]));
    match = entry.exec(block[1]);
  }
  return found;
}

test('SEVERITY_OF_REASON is total over every UNACCOUNTED reason the classifier can emit', () => {
  const reasons = frozenStringMap(ACCOUNTING_SOURCE, 'REASONS');
  const severityOf = severityOfReasonFromSource(ACCOUNTING_SOURCE);
  // Spelled out by NAME and resolved through REASONS — not derived from the map under test: a reason
  // added to the classifier without a severity shows up as a missing key, and the deepEqual pins the set.
  const UNACCOUNTED_NAMES = [
    'MIRROR_CANNOT_DRAIN', 'ACTIVE_NOT_IN_ORDER', 'BLOCKED_UNFINISHED', 'PARKED_UNFINISHED',
    'CANCELED_NO_DESTINATION', 'FAILED_NO_DESTINATION', 'FORWARD_FAILED_STRANDED', 'UNCLASSIFIABLE',
  ];
  const expected = UNACCOUNTED_NAMES.map((name) => {
    assert.ok(reasons.has(name), `REASONS.${name} is missing`);
    return reasons.get(name);
  });
  for (const name of UNACCOUNTED_NAMES) {
    assert.ok(severityOf.has(name), `SEVERITY_OF_REASON is missing REASONS.${name} (${reasons.get(name)})`);
  }
  assert.deepEqual([...severityOf.keys()].map((name) => reasons.get(name)).sort(), [...expected].sort());
  // `forward-failed-stranded` is STRUCTURAL — a mirror's commits that never left the box alarm — and the
  // ordinary dead-with-no-destination reasons stay RESIDUAL (an ordinary dead trajectory never alarms).
  assert.equal(severityOf.get('FORWARD_FAILED_STRANDED'), 'structural');
  assert.equal(severityOf.get('FAILED_NO_DESTINATION'), 'residual');
  assert.equal(severityOf.get('CANCELED_NO_DESTINATION'), 'residual');
  // The ALARM's own reason id and the census reason are the SAME token. `unaccounted-alarm.js` selects a
  // structural row by `ALARM_REASONS.FORWARD_FAILED_STRANDED` — it cannot import the census vocabulary
  // (accounting.js exports exactly its three entry points) — so the two spellings must agree, or the
  // alarm silently stops naming the condition it was added for.
  assert.equal(unaccountedAlarm.ALARM_REASONS.FORWARD_FAILED_STRANDED, reasons.get('FORWARD_FAILED_STRANDED'));
});

// --- the gate itself -----------------------------------------------------------------------------

test('the vocab lint flags a re-spelled array and ignores words this vocabulary merely shares', () => {
  const lint = require('../bin/landing-state-vocab-lint');
  const vocabulary = [...queue.JOB_STATES];
  const flagged = (source) => lint.findDeclarations(source, vocabulary, 3).map((hit) => hit.names.join(','));

  // A re-spelling IS flagged, at three names and up, in both literal styles and through comments.
  assert.deepEqual(flagged("const S = ['landed', 'failed', 'blocked'];"), ['blocked,failed,landed']);
  assert.deepEqual(flagged('const S = Object.freeze([\n  "queued", // waiting\n  "in_progress",\n  "forwarded",\n]);'), ['forwarded,in_progress,queued']);
  // Fewer than three is ordinary code, not a declaration.
  assert.deepEqual(flagged("const S = ['landed', 'failed'];"), []);
  // A DERIVED array composes the canonical set; it is not a copy.
  assert.deepEqual(flagged("const S = ['open', ...queue.TERMINAL_STATES.filter((s) => s !== 'blocked')];"), []);
  // A list that merely SHARES three words is not this vocabulary: these are `job.timestamps` keys and
  // Memda turn statuses, the false positives the filter exists for.
  assert.deepEqual(flagged("const KEYS = ['landed', 'completed', 'started', 'queued', 'failed'];"), []);
  assert.deepEqual(flagged("const STATUSES = new Set(['committed', 'blocked', 'failed', 'canceled']);"), []);
  // Prose is not code: a state list inside a comment or a string is invisible to the (masked) scan.
  assert.deepEqual(flagged("// states: 'landed', 'failed', 'blocked'\nconst s = 1;"), []);
  assert.deepEqual(flagged("const help = \"landed, failed, blocked\";"), []);

  // The shipped config pins exactly three allowlisted files, each with a reason (an entry without one
  // is rejected by `loadConfig`).
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '../lint/landing-state-vocab.config.json'), 'utf8'));
  assert.deepEqual(config.allow.map((entry) => entry.path).sort(), [
    `${CTM_DIR}/lib/landing/queue-read-models.js`,
    `${CTM_DIR}/lib/landing/queue/init/01.js`,
    `${MEMDA_DIR}/lib/landing-mcp-tools.js`,
  ].sort());
  for (const entry of config.allow) assert.ok(entry.reason.trim().length > 0, `${entry.path} needs a reason`);
  assert.equal(config.minNames, 3);
});

test('the vocab lint flags a SINGLE-STRING state write — the hole the array rule cannot see', () => {
  const lint = require('../bin/landing-state-vocab-lint');
  const vocabulary = [...queue.JOB_STATES];
  const flagged = (source) => lint.findSingleStringWrites(source, vocabulary).map((hit) => hit.literal);
  // (ii) The lexical scope: the write site imports the queue facade. This is the shape every landing
  // write has — `writeJob` is reached THROUGH the facade — and it is what keeps the rule out of the
  // many `state:` properties in unrelated domains across the tree.
  const IMPORTS = "const queue = require('../lib/landing/queue');\n";

  // THE HOLE. The array case above catches the way nobody writes this vocabulary. This is the
  // way EVERY write site writes it: one string in an object property. Before this widening the lint saw
  // nothing here — `findDeclarations` has no opinion about a single string — so a tenth state could be
  // added silently and no test, no alarm and no recovery pass would notice.
  assert.deepEqual(flagged(`${IMPORTS}writeJob(root, { ...job, state: 'cancelled' });`), ['cancelled']);
  // A case/separator re-spelling normalizes straight onto the canonical name.
  assert.deepEqual(flagged(`${IMPORTS}const j = { id, branch, state: 'in-progress' };`), ['in-progress']);
  assert.deepEqual(flagged(`${IMPORTS}const j = { id, state: 'inProgress' };`), ['inProgress']);
  // A truncation of a longer canonical name is another near-miss (`parked`).
  assert.deepEqual(flagged(`${IMPORTS}const j = { id, state: 'parked' };`), ['parked']);
  // The line is named, not just the literal: the gate prints file:line.
  assert.deepEqual(
    lint.findSingleStringWrites(`${IMPORTS}\nconst j = { id, state: 'cancelled' };`, vocabulary).map((hit) => hit.line),
    [3],
  );

  // NOT a violation: the canonical spelling, however it is written.
  assert.deepEqual(flagged(`${IMPORTS}writeJob(root, { ...job, state: 'canceled' });`), []);
  assert.deepEqual(flagged(`${IMPORTS}writeJob(root, { ...job, state: 'landed' });`), []);
  // NOT a violation, and the reason the scope exists: an unrelated `state:` literal in a file that DOES
  // import the queue (`gate.state:'error'`, `owner-merge`'s reconcile `'refused'`) is not this vocabulary.
  assert.deepEqual(flagged(`${IMPORTS}const receipt = { check: { state: 'error' } };`), []);
  // NOT a violation: the same near-miss in a file that does NOT import the queue — the honest caveat
  // of the lexical scope, shown so it cannot be mistaken for coverage (the report names it too).
  assert.deepEqual(flagged("writeJob(root, { ...job, state: 'cancelled' });"), []);
  // NOT a violation, and the rule's named escape: a genuinely NOVEL state name is not a near-miss.
  assert.deepEqual(flagged(`${IMPORTS}const j = { id, state: 'withdrawn' };`), []);
  // A ternary is not an object property: `cond ? state : 'cancelled'` must not be read as a write.
  assert.deepEqual(flagged(`${IMPORTS}const t = cond ? state : 'cancelled';`), []);
});
