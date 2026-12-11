'use strict';

// @test-inputs: ../lib/program/watchdog-wiring.js ../lib/program/watchdog-lane-steps.js ../lib/program/lane-close.js ../lib/program/watchdog.js ../lib/storage/program-store.js ../server/init/14.js

// This file is the BOOT-ORDER meta-test, plus the wiring-gap report and the static guard below.
// The regression this file exists for:
//
//   `lib/program/watchdog-wiring.js` read `S.closeLaneRuntime` ONCE inside `startProgramWatchdog`
//   (an eager `typeof … === 'function' ? … : null`), and `server/init/14.js:582` reaches that
//   call (`startProgramEvents` → `startProgramWatchdog`, lib/program/events-wiring.js:599) SEVEN
//   LINES BEFORE :589 publishes `S.closeLaneRuntime`. Both close deps were null for the process
//   lifetime, so `closeStep` returned on its first guard every tick and every ended lane whose
//   `lane_end` close was deferred kept its session, never emitting a `[program-watchdog] lane close`
//   line.
//
// Below:
//   * the REAL `startProgramWatchdog(S, router)`, with an `S` that has NO closer at wiring and
//     gets one assigned afterwards (the production order), closes a live ended lane past grace on
//     one tick — the closer called once with the lane's session id. FAILS on the pre-fix code.
//   * a closer that is never assigned reports EXACTLY ONE `console.error` across three ticks,
//     naming the count; a closer that arrives closes; a tick that counted nothing with a closer
//     available opens a new episode, so a later loss reports again.
//   * a parked/deferred ended lane still closes on the FIRST tick — the placeholder path, which
//     never draws on the per-tick budget, was unreachable while the closer was null.
//   * the static guard: no runtime seam that `server/init/14.js` publishes AFTER the watchdog
//     starts is captured at wiring time. The guard is run against the real file and against the
//     pre-fix line (verbatim), so it is not vacuous.
//
// Tier: unit. The watchdog is constructed through its REAL production entry point — the same call
// `server/init/14.js:582` makes — over an in-memory better-sqlite3 handle with the REAL program store;
// only the platform facts are fakes (`S.getSession`, the host sampler). No port, no child process, no
// `require('../db')`, no `parkSession`. The real entry point starts the watchdog's own 60 s loop, the
// progress-ledger loop and the reminder loop, so every started watchdog is stopped in `after()` — no
// interval survives the file.

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgramWatchdog } = require('../lib/program/watchdog-wiring');
const { LANE_CLOSE_GRACE_MS, LANE_CLOSE_MAX_PER_TICK } = require('../lib/program/lane-close');
const { readLogicalSource, maskStringsAndComments } = require('./helpers/source-slice');

const OPEN_DBS = [];
/** Every watchdog this file starts, stopped in `after()`: the real entry point creates three intervals. */
const STOPPERS = [];
const SAVED_ENV = {};

before(() => {
  for (const name of ['CTM_SUPER_AGENT', 'CTM_PROGRAM_POOL']) SAVED_ENV[name] = process.env[name];
  // The programs surface is what the watchdog is for — spelled here rather than
  // inherited from the runner's environment.
  process.env.CTM_SUPER_AGENT = '1';
  // The pool reconciler rides the same tick (lib/program/watchdog.js) and reaches for a peer
  // transport; this file is testing the close path, so it runs the pool-off tick (a flag read at
  // call time). Nothing else about the tick changes.
  process.env.CTM_PROGRAM_POOL = '0';
});

after(() => {
  for (const stop of STOPPERS.splice(0)) stop();
  for (const db of OPEN_DBS.splice(0)) db.close();
  for (const [name, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const EM = 'sess-em';
const MIN = 60_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

// --- fixtures -------------------------------------------------------------------------------------

/** An in-memory handle plus the REAL program store — the watchdog reads exactly what production writes. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  return { db, store, mutate: (op, args) => store.mutate(op, args) };
}

/** One ACTIVE program — `activeProgramIds()` (the tick's own reader) finds every one of them. */
function addProgram(w, programSlug) {
  return w.mutate('programCreate', {
    slug: programSlug, title: programSlug, emCtmSessionId: EM,
    charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(Date.now()),
  }).id;
}

/**
 * One lane, ended `endedAtMs` ago — written with the real store, `ended_json` through the same
 * `programLaneUpdate {endedJson}` writer `program-ops.js#laneEnd` uses, and the membership row beside it.
 */
function addEndedLane(w, programId, { slug, ctmSessionId, endedAtMs }) {
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId,
    createdAt: iso(endedAtMs - MIN),
  }).ticket_id;
  w.mutate('programMemberUpsert', { ctmSessionId, programId, role: 'tl', ticketId, joinedAt: iso(endedAtMs - MIN) });
  w.mutate('programLaneUpdate', {
    ticketId, endedJson: JSON.stringify({ at: iso(endedAtMs), by: 'em', outcome: 'delivered', close: { state: 'deferred', at: iso(endedAtMs), blockers: ['running'] } }),
  });
  return ticketId;
}

/** A session record the shared liveness classifier reads as LIVE (no park fields at all). */
function liveSession(id) {
  return { id };
}

/** The parker's placeholder: `lib/session-park.js` leaves this and `laneLiveness` reads it as `deferred`. */
function deferredSession(id) {
  return { id, _restoreDeferred: true };
}

/**
 * The PRODUCTION call, exactly as `server/init/14.js:582` makes it (`startProgramEvents` →
 * `startProgramWatchdog`), over an in-memory handle and a session map. The returned `S` is the boot
 * scope: at this point in production `closeLaneRuntime` is NOT on it — 14.js assigns it seven lines
 * later — which is precisely the order the boot-order test below is about, so a test assigns it afterwards.
 * @param {{db:object, store:object}} w the world
 * @param {Map<string, object>} sessions `S.getSession`
 * @returns {{S:object, started:object, alerts:Array}}
 */
function startRealWatchdog(w, sessions = new Map()) {
  const S = {
    dbModule: {
      programStoreMutate: (op, args) => w.store.mutate(op, args),
      dbFor: () => w.db,
      getDbPath: () => ':memory:',
    },
    getSession: (id) => (sessions.has(String(id)) ? sessions.get(String(id)) : null),
    _hostStats: null,
  };
  const alerts = [];
  const router = {
    onWatchdogAlert: ({ programId, alert }) => { alerts.push({ programId, alert }); return [alerts.length]; },
  };
  const started = startProgramWatchdog(S, router, {
    broadcastToAll: () => {},
    dispatchMobileNotification: () => {},
    mobileNotifications: { notifyWaitingInput: (input) => input },
  });
  assert.ok(started, 'startProgramWatchdog starts (CTM_SUPER_AGENT is on and programs are enabled)');
  STOPPERS.push(started.stop);
  return { S, started, alerts };
}

/** Run `fn` with `console.error` captured — one line per report, never leaked into the runner's output. */
async function captureErrors(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.map((arg) => (arg && arg.message) || String(arg)).join(' ')); };
  try {
    return { result: await fn(), lines };
  } finally {
    console.error = original;
  }
}

/** The wiring-gap report line, spelled once. */
const GAP_LINE = /\[program-watchdog\] lane close: no runtime closer is wired/;

function gapLines(lines) {
  return lines.filter((line) => GAP_LINE.test(line));
}

// --- the premise: the boot order the next test reproduces --------------------------------------------------

test('the production boot order is the one the next test reproduces: server/init/14.js starts the watchdog before it publishes the closer', () => {
  const source = readLogicalSource(path.join(__dirname, '..', 'server', 'init', '14.js'));
  const lines = source.split('\n');
  const startLine = lines.findIndex((line) => /startProgramEvents\s*\(/.test(line)) + 1;
  const publishLine = lines.findIndex((line) => /S\.closeLaneRuntime\s*=/.test(line)) + 1;
  assert.ok(startLine > 0, 'server/init/14.js still starts the program events (and with them the watchdog)');
  assert.ok(publishLine > startLine,
    `the boot order: :${publishLine} publishes S.closeLaneRuntime after :${startLine} starts the watchdog `
    + '(if this flips, the call-time '
    + 'forwarder stays correct either way, but the test below would stop reproducing production order)');
});

// --- the boot-order meta-test --------------------------------------------------------------

test('S gains closeLaneRuntime AFTER the watchdog is wired, and the ended lane still closes on one tick', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-boot-order');
  const endedAtMs = Date.now() - (LANE_CLOSE_GRACE_MS + MIN);
  addEndedLane(w, programId, { slug: 'lane-boot-one', ctmSessionId: 'sess-boot-one', endedAtMs });
  const sessions = new Map([['sess-boot-one', liveSession('sess-boot-one')]]);
  const { S, started } = startRealWatchdog(w, sessions);

  assert.equal(S.closeLaneRuntime, undefined, 'the boot scope has no closer yet (14.js:589 comes after :582)');

  const calls = [];
  S.closeLaneRuntime = async (id, opts) => { calls.push({ id, opts }); return { state: 'closed' }; };

  await started.watchdog.tickOnce();

  assert.deepEqual(calls.map((call) => call.id), ['sess-boot-one'],
    'the closer is resolved at CALL time and called once with the ended lane\'s session id');
  assert.ok(Number.isFinite(Number(calls[0].opts.now)), 'the primitive still passes its own `now` through');

  // The verdict is the store's, through the ONE writer (lib/program/lane-close.js#recordLaneCloseOutcome).
  const row = w.db.prepare('SELECT ended_json FROM program_lanes WHERE ctm_session_id = ?').get('sess-boot-one');
  assert.equal(JSON.parse(row.ended_json).close.state, 'closed', 'the outcome is recorded on ended_json.close');
});

// --- one line per transition ----------------------------------------------------------

test('a closer that is never assigned reports once across three ticks; one that arrives closes; a later loss reports again', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-gap');
  const endedAtMs = Date.now() - (LANE_CLOSE_GRACE_MS + MIN);
  addEndedLane(w, programId, { slug: 'lane-gap-one', ctmSessionId: 'sess-gap-one', endedAtMs });
  addEndedLane(w, programId, { slug: 'lane-gap-two', ctmSessionId: 'sess-gap-two', endedAtMs });
  const sessions = new Map([
    ['sess-gap-one', liveSession('sess-gap-one')],
    ['sess-gap-two', liveSession('sess-gap-two')],
  ]);
  const { S, started } = startRealWatchdog(w, sessions);

  const first = await captureErrors(async () => {
    await started.watchdog.tickOnce();
    await started.watchdog.tickOnce();
    await started.watchdog.tickOnce();
  });
  const reported = gapLines(first.lines);
  assert.equal(reported.length, 1, `three ticks with no closer report ONCE, not once per lane per tick (got ${JSON.stringify(reported)})`);
  assert.match(reported[0], /2 ended lane\(s\) cannot be closed/, 'the line names the count it could not close');

  const calls = [];
  S.closeLaneRuntime = async (id) => { calls.push(id); return { state: 'closed' }; };
  const closes = await captureErrors(() => started.watchdog.tickOnce());
  assert.deepEqual(calls.slice().sort(), ['sess-gap-one', 'sess-gap-two'],
    'both ended lanes close on the first tick with a closer — the tick re-resolved it');
  assert.deepEqual(gapLines(closes.lines), [], 'the report does not repeat while the episode is open');

  const quiet = await captureErrors(() => started.watchdog.tickOnce());
  assert.deepEqual(gapLines(quiet.lines), [], 'a tick that counted nothing with a closer available opens a NEW episode');

  delete S.closeLaneRuntime;
  const later = await captureErrors(async () => {
    await started.watchdog.tickOnce(); // counts the two lanes
    await started.watchdog.tickOnce(); // reports them
  });
  const laterReported = gapLines(later.lines);
  assert.equal(laterReported.length, 1, 'the closer was lost again — the new episode gets its own line');
  assert.match(laterReported[0], /2 ended lane\(s\) cannot be closed/);
});

// --- the placeholder path is reachable again ------------------------------------------------

test('a parked/deferred ended lane closes on the FIRST tick and never draws on the per-tick budget', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-placeholder');
  const endedAtMs = Date.now() - (LANE_CLOSE_GRACE_MS + MIN);
  const ids = ['sess-ph-one', 'sess-ph-two', 'sess-ph-three'];
  ids.forEach((id, index) => addEndedLane(w, programId, { slug: `lane-ph-${index}`, ctmSessionId: id, endedAtMs }));
  const sessions = new Map(ids.map((id) => [id, deferredSession(id)]));
  const { S, started } = startRealWatchdog(w, sessions);

  const calls = [];
  S.closeLaneRuntime = async (id) => { calls.push(id); return { state: 'closed' }; };

  await started.watchdog.tickOnce();

  assert.deepEqual(calls.slice().sort(), ids.slice().sort(),
    `all three placeholders close on tick 1 — the budget is ${LANE_CLOSE_MAX_PER_TICK} and a session holding `
    + 'no process never draws on it');
});

// --- the static guard ----------------------------------------------------------------------

// The runtime seams `server/init/14.js` publishes AFTER it starts the watchdog (:589/:590 vs :582).
// No program module captures one at wiring time — the call-time forwarder is the only shape
// allowed.
const LATE_PUBLISHED_RUNTIME_SEAMS = ['closeLaneRuntime', 'resumeLaneRuntime', 'resumeEmRuntime'];

/**
 * The lines that read a late-published runtime seam OUTSIDE a function body — the eager-capture shape
 * the original bug shipped. Comments and strings are masked first, and the read must sit on a line that opens a
 * function (`=>` / `function`), which is what "resolved at call time" looks like in this file.
 * @param {string} source
 * @returns {string[]} one entry per offending line
 */
function eagerRuntimeCaptures(source) {
  const pattern = new RegExp(`\\bS\\.(?:${LATE_PUBLISHED_RUNTIME_SEAMS.join('|')})\\b`);
  return maskStringsAndComments(source)
    .split('\n')
    .map((line, index) => ({ line: line.trim(), number: index + 1 }))
    .filter(({ line }) => pattern.test(line) && !/=>|\bfunction\b/.test(line))
    .map(({ line, number }) => `watchdog-wiring.js:${number}: ${line}`);
}

test('no runtime seam published after the watchdog starts is captured at wiring time', () => {
  const wiringPath = path.join(__dirname, '..', 'lib', 'program', 'watchdog-wiring.js');
  const offenders = eagerRuntimeCaptures(readLogicalSource(wiringPath));
  assert.deepEqual(offenders, [],
    `the closer is resolved at CALL time, never captured at wiring time\n${offenders.join('\n')}`);

  // The guard is not vacuous: run it over the pre-fix line, verbatim from the original bug. (The pre-image is
  // held here rather than read back through `git show HEAD:` — HEAD is this fix the moment it lands,
  // so a git-read pre-image would start asserting the opposite of what it is for.)
  const preFix = "  const closeLaneRuntime = typeof S.closeLaneRuntime === 'function' ? S.closeLaneRuntime : null;\n";
  assert.equal(eagerRuntimeCaptures(preFix).length, 1, 'the guard fires on the eager read the original bug shipped');
});
