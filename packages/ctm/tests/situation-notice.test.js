'use strict';

// The live "Situation" notice. Every line is read at render time from CTM's own systems of
// record; it rides the existing Claude hook notice array (bin/claude-hook.js joins `notices[].text`) beside the ruling
// notice, and its watermark moves on the response's `finish` only.
//
// Tier: unit. The composer is driven through its real entry point (lib/api/ingress.js#handleClaudeHook)
// with injected readers — no server, no port, no real DB, no network, no wall-clock decision.
//
// Covered: the scenario world -> notice; delivery triggers; commit on finish; the digest ignores
// last_seen/owner state; a meta invariant under load; fail-open; plus size bounds and the tool-use route.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const ingressApi = require('../lib/api/ingress');
const situation = require('../lib/situation-notice');
const { uniqueMachineLabels } = require('../lib/machine-labels');
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

// --- fixtures -------------------------------------------------------------------------------------

// The clock — fixed so `since` renders deterministically.
const SCENARIO_NOW = Date.UTC(2026, 10, 29, 22, 45, 0);
const LAPTOP_A_SEEN = Date.UTC(2026, 10, 29, 22, 9, 14); // the same UTC day as the clock
const DESK_BOX_SEEN = Date.UTC(2026, 10, 22, 3, 28, 0);

// A mutable "world" the readers close over: tests flip health / move the clock without touching globals.
function scenarioWorld({ now = SCENARIO_NOW } = {}) {
  const world = {
    now,
    self: { instanceId: 'ctm-linux-box-3456', displayName: 'linux-box' },
    coordinatorIds: ['ctm-linux-box-3456'],
    alias: { host: 'mac.relay.example' },
    machines: [
      { instanceId: 'ctm-linux-box-3456', displayName: 'linux-box', health: 'reachable', lastSeenAtMs: now },
      { instanceId: 'ctm-laptop-a-3456', displayName: 'Laptop-A', health: 'unreachable', lastSeenAtMs: LAPTOP_A_SEEN },
      { instanceId: 'ctm-desk-box-3456', displayName: 'Desk Box', health: 'unreachable', lastSeenAtMs: DESK_BOX_SEEN },
      { instanceId: 'ctm-spare-box-3456', displayName: 'Spare-Box', health: 'unknown', lastSeenAtMs: 0 },
    ],
    owner: { machineId: 'ctm-linux-box-3456', machineName: 'linux-box', kind: 'phone', atMs: now },
  };
  return world;
}

function readersFor(world) {
  return {
    self: () => world.self,
    coordinatorIds: () => world.coordinatorIds,
    phoneAlias: () => world.alias,
    machines: () => world.machines,
    ownerActive: () => world.owner,
    now: () => world.now,
  };
}

// A recorded response: `writeHead`/`end`, an explicit `finish` (the commit signal), and a `done`
// event so a test can await the response — the hook path is async (the ride carrier) even when every
// other source is empty.
function hookResponse({ emitFinish = true } = {}) {
  const res = new EventEmitter();
  res.status = 0;
  res.body = '';
  res.writeHead = function writeHead(status) { this.status = status; return this; };
  res.end = function end(body) {
    this.body = String(body || '');
    if (emitFinish) this.emit('finish');
    this.emit('done');
    return this;
  };
  return res;
}

function sendHook(route, payload, res) {
  const done = new Promise((resolve) => res.once('done', () => resolve(res)));
  const req = new EventEmitter();
  req.method = 'POST';
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
  req.emit('data', Buffer.from(JSON.stringify(payload)));
  req.emit('end');
  return done;
}

// The minimal dbModule the hook path needs for its unrelated notice sources (worker notices, rulings,
// rides). A store outage reads as "no delta" there and never reaches the Situation path under test.
function hookDbModule() {
  return {
    dbFor: () => null,
    getDomainDb: () => null,
    programStoreMutate: () => { throw Object.assign(new Error('no program store in this test'), { code: 'store_unavailable' }); },
    listTerminalWorkerSessionsSince: () => [],
    getWorkerSession: () => null,
    updateWorkerSession: () => true,
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}

function configureIngress(situationNotices) {
  ingressApi.configure({
    isLocalhost: () => true,
    dbModule: hookDbModule(),
    situationNotices,
    telemetryReceiver: {
      hookClaude: () => undefined,
      hookCodexStop: () => {}, hookGemini: () => {},
      hookOpencode: () => {}, hookCursor: () => {}, handleLogs: () => {},
    },
    observeHookCwd: () => {},
  });
}

function noticeTexts(res) {
  const parsed = JSON.parse(res.body || '{}');
  return Array.isArray(parsed.notices) ? parsed.notices.map((n) => String(n.text || '')) : [];
}
function situationText(res) {
  return noticeTexts(res).find((t) => t.startsWith('Situation (')) || '';
}

// A response the notices instance can commit against (one `once('finish')` handler fired immediately).
function finishNow() {
  const handlers = [];
  return { once: (event, cb) => { if (event === 'finish') handlers.push(cb); }, _finish: () => handlers.forEach((cb) => cb()) };
}

// --- the scenario world through the REAL hook path ----------------------------------------------

test('the scenario world rides the UserPromptSubmit hook as one Situation notice', async () => {
  const world = scenarioWorld();
  configureIngress(situation.createSituationNotices(readersFor(world)));

  const res = await sendHook('start', { hook_event_name: 'UserPromptSubmit', ctm_id: 'sess-linux-box' }, hookResponse());
  const texts = noticeTexts(res);
  const notice = texts.find((t) => t.startsWith('Situation ('));
  assert.ok(notice, `expected a Situation notice, got ${JSON.stringify(texts)}`);
  assert.match(notice, /mac\.relay\.example -> linux-box/);
  assert.match(notice, /Laptop-A unreachable/);
  assert.match(notice, /Desk Box unreachable/);
  assert.match(notice, /as of 22:45Z/);
  assert.ok(notice.length <= situation.MAX_CHARS, `text ${notice.length} chars`);
  const parsed = JSON.parse(res.body);
  assert.ok(parsed.notices.every((n) => 'receipt_id' in n && 'text' in n), 'notice shape {receipt_id, text}');
});

// --- first / unchanged / changed / compacted ------------------------------------------

test('first, then quiet, then changed, then compacted', () => {
  const world = scenarioWorld();
  const notices = situation.createSituationNotices(readersFor(world));

  const first = finishNow();
  assert.ok(notices.noticeFor('s1', 'UserPromptSubmit', first), 'first prompt delivers');
  first._finish();

  const quiet = finishNow();
  assert.equal(notices.noticeFor('s1', 'UserPromptSubmit', quiet), null, 'unchanged state delivers nothing');

  // Past the compose memo's TTL, then a health flip (inside the TTL the memo would hide the flip;
  // see the TTL test below).
  world.now = SCENARIO_NOW + 60_000;
  world.machines = world.machines.map((m) => (m.displayName === 'Laptop-A' ? { ...m, health: 'reachable' } : m));
  const changed = finishNow();
  const changedNotice = notices.noticeFor('s1', 'UserPromptSubmit', changed);
  assert.ok(changedNotice && /Laptop-A up/.test(changedNotice.text), 'a health flip re-delivers');
  changed._finish();

  // A compact boundary AFTER the commit: next prompt re-delivers even with an unchanged digest.
  world.now = SCENARIO_NOW + 120_000;
  notices.noteCompaction('s1', world.now - 1);
  const compacted = finishNow();
  assert.ok(notices.noticeFor('s1', 'UserPromptSubmit', compacted), 'a compact boundary re-delivers');
  compacted._finish();

  const after = finishNow();
  assert.equal(notices.noticeFor('s1', 'UserPromptSubmit', after), null, 'no repeat after the compaction notice');

  const stats = notices.stats();
  assert.deepEqual(stats.deliveries, { first: 1, changed: 1, compacted: 1 });
  assert.equal(stats.renderErrors, 0);
  assert.equal(stats.sessions, 1);
  assert.match(stats.lastDigest, /^[0-9a-f]{64}$/);
});

// --- the tool-use route only ever delivers on changed / compacted ----------------------

test('PostToolUse never delivers the first notice, only on change or compaction', () => {
  const world = scenarioWorld();
  const notices = situation.createSituationNotices(readersFor(world));

  const toolFirst = finishNow();
  assert.equal(notices.noticeFor('s2', 'PostToolUse', toolFirst), null, 'no watermark -> no tool-use notice');

  const prompt = finishNow();
  assert.ok(notices.noticeFor('s2', 'UserPromptSubmit', prompt), 'the prompt seeds the watermark');
  prompt._finish();

  world.now = SCENARIO_NOW + 60_000; // past the compose memo TTL so the flip is composed
  world.machines = world.machines.map((m) => (m.displayName === 'Desk Box' ? { ...m, health: 'reachable' } : m));
  assert.ok(notices.noticeFor('s2', 'PostToolUse', finishNow()), 'a change does reach a tool-use hook');

  notices.noteCompaction('s2', world.now + 10_000);
  assert.ok(notices.noticeFor('s2', 'PostToolUse', finishNow()), 'a compaction does reach a tool-use hook');
});

// --- the hot-path memo — repeated notices inside the TTL compose the world ONCE -----------------
//
// `noticeFor` runs on every PostToolUse of every session; the production `machines` reader is the full
// /api/machines read. One world per process is memoised for COMPOSE_TTL_MS, so N sessions on one tick
// pay for ONE read.

test('two noticeFor calls inside the TTL call each reader once', () => {
  const world = scenarioWorld();
  const counts = { self: 0, coordinatorIds: 0, phoneAlias: 0, machines: 0, ownerActive: 0 };
  const counting = (name, fn) => () => { counts[name] += 1; return fn(); };
  const deps = {
    self: counting('self', () => world.self),
    coordinatorIds: counting('coordinatorIds', () => world.coordinatorIds),
    phoneAlias: counting('phoneAlias', () => world.alias),
    machines: counting('machines', () => world.machines),
    ownerActive: counting('ownerActive', () => world.owner),
    now: () => world.now,
  };
  const notices = situation.createSituationNotices(deps);

  const first = finishNow();
  assert.ok(notices.noticeFor('s-memo-1', 'UserPromptSubmit', first), 'the first session delivers');
  first._finish();

  // A SECOND session, inside the TTL — it must reuse the memo, not re-read the world.
  world.now = SCENARIO_NOW + 1_000; // < COMPOSE_TTL_MS
  const second = finishNow();
  assert.ok(notices.noticeFor('s-memo-2', 'UserPromptSubmit', second), 'the second session also delivers (its own first)');
  second._finish();

  assert.deepEqual(counts, { self: 1, coordinatorIds: 1, phoneAlias: 1, machines: 1, ownerActive: 1 },
    'each reader ran exactly once across two sessions inside the TTL');
});

// --- past the TTL the world is re-read and a health flip is delivered as `changed` -------------

test('inside the TTL the memo hides a flip; past it, the flip is delivered as changed', () => {
  const world = scenarioWorld();
  const notices = situation.createSituationNotices(readersFor(world));

  const first = finishNow();
  assert.ok(notices.noticeFor('s-ttl', 'UserPromptSubmit', first), 'first delivers');
  first._finish();

  world.machines = world.machines.map((m) => (m.displayName === 'Laptop-A' ? { ...m, health: 'reachable' } : m));
  const cached = finishNow();
  assert.equal(notices.noticeFor('s-ttl', 'UserPromptSubmit', cached), null, 'the memo hides the flip inside the TTL');

  world.now = SCENARIO_NOW + situation.COMPOSE_TTL_MS + 1;
  const fresh = finishNow();
  const notice = notices.noticeFor('s-ttl', 'UserPromptSubmit', fresh);
  assert.ok(notice && /Laptop-A up/.test(notice.text), 'the flip is composed once the memo expires');
  fresh._finish();
  assert.equal(notices.stats().deliveries.changed, 1, 'delivered as changed');
});

// --- a response that closes before `finish` does not move the watermark ---------------

test('a response that closes before finish re-sends on the next hook', async () => {
  const world = scenarioWorld();
  configureIngress(situation.createSituationNotices(readersFor(world)));

  const closed = await sendHook('start', { hook_event_name: 'UserPromptSubmit', ctm_id: 'sess-close' }, hookResponse({ emitFinish: false }));
  assert.ok(situationText(closed), 'the notice rode the response that closed early');

  const again = await sendHook('start', { hook_event_name: 'UserPromptSubmit', ctm_id: 'sess-close' }, hookResponse());
  assert.ok(situationText(again), 'the watermark never moved, so the notice comes back');

  const third = await sendHook('start', { hook_event_name: 'UserPromptSubmit', ctm_id: 'sess-close' }, hookResponse());
  assert.equal(situationText(third), '', 'now committed, the next prompt is quiet');
});

// --- the digest ignores last_seen churn and owner idle/active ---------------------------

test('the digest is stable across last_seen and owner-state changes, and moves on real state', () => {
  const world = scenarioWorld();
  const deps = readersFor(world);

  const a = situation.composeSituation(deps);
  world.machines = world.machines.map((m) => (m.displayName === 'Laptop-A' ? { ...m, lastSeenAtMs: m.lastSeenAtMs + 5_000 } : m));
  world.owner = { ...world.owner, state: 'idle' };
  const b = situation.composeSituation(deps);
  assert.equal(a.digest, b.digest, 'last_seen and owner state never churn the digest');

  world.machines = world.machines.map((m) => (m.displayName === 'Laptop-A' ? { ...m, health: 'reachable' } : m));
  const c = situation.composeSituation(deps);
  assert.notEqual(a.digest, c.digest, 'a health flip moves the digest');
});

// --- meta: 200 sessions x 50 prompts with random health flips ---------------------------------

test('meta: deliveries never exceed first + observed digest flips + compactions; text <= MAX_CHARS', () => {
  const world = scenarioWorld();
  const deps = readersFor(world);
  const notices = situation.createSituationNotices(deps);
  const SESSIONS = 200;
  const PROMPTS = 50;
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

  let expectedFirst = 0;
  let expectedFlips = 0;
  let expectedCompactions = 0;
  let maxLen = 0;

  for (let s = 0; s < SESSIONS; s += 1) {
    const sid = `sess-${s}`;
    let prevDigest = null;
    for (let p = 0; p < PROMPTS; p += 1) {
      // Outrun the compose memo (COMPOSE_TTL_MS) so every prompt reads the live world; the expected
      // count below is then the true first+flip+compaction total, with the memo never hiding a flip.
      world.now += situation.COMPOSE_TTL_MS + 1_000;
      // A random health flip on one of the other machines, plus an occasional compaction.
      if (rand() < 0.1) {
        const idx = 1 + Math.floor(rand() * (world.machines.length - 1));
        const flip = rand() < 0.5 ? 'reachable' : 'unreachable';
        world.machines = world.machines.map((m, i) => (i === idx ? { ...m, health: flip } : m));
      }
      const composed = situation.composeSituation(deps);
      let compacted = false;
      if (rand() < 0.05) { world.now += 1_000; notices.noteCompaction(sid, world.now - 1); compacted = true; }

      const digest = composed.digest;
      if (prevDigest === null) expectedFirst += 1;
      else if (digest !== prevDigest) expectedFlips += 1;
      else if (compacted) expectedCompactions += 1;
      prevDigest = digest;

      const res = finishNow();
      const notice = notices.noticeFor(sid, 'UserPromptSubmit', res);
      if (notice) {
        maxLen = Math.max(maxLen, notice.text.length);
        assert.ok(notice.text.length <= situation.MAX_CHARS, `text ${notice.text.length} > ${situation.MAX_CHARS}`);
      }
      res._finish();
    }
  }

  const stats = notices.stats();
  const delivered = stats.deliveries.first + stats.deliveries.changed + stats.deliveries.compacted;
  assert.equal(stats.renderErrors, 0);
  assert.equal(stats.sessions, SESSIONS);
  assert.equal(delivered, expectedFirst + expectedFlips + expectedCompactions,
    `deliveries ${delivered} != first ${expectedFirst} + flips ${expectedFlips} + compacted ${expectedCompactions}`);
  assert.ok(maxLen <= situation.MAX_CHARS);
});

// --- fail-open ------------------------------------------------------------------------

test('a throwing reader renders its line unknown; a throwing composer yields no notice', () => {
  const world = scenarioWorld();
  const deps = readersFor(world);
  deps.machines = () => { throw new Error('registry down'); };
  const composed = situation.composeSituation(deps);
  assert.ok(composed, 'a throwing machine reader still yields a notice');
  assert.match(composed.text, /- Other machines: unknown\./);

  deps.self = () => { throw new Error('identity down'); };
  const composed2 = situation.composeSituation(deps);
  assert.match(composed2.text, /live from CTM on unknown/);

  // A composer fault (not a reader) yields NO notice and one reason-coded report.
  const notices = situation.createSituationNotices({ ...readersFor(world), now: () => { throw new Error('clock exploded'); } });
  const errors = [];
  const original = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    assert.equal(notices.noticeFor('s-err', 'UserPromptSubmit', finishNow()), null);
  } finally {
    console.error = original;
  }
  assert.equal(notices.stats().renderErrors, 1);
  assert.ok(errors.some((line) => line.startsWith('[situation]')), `expected a [situation] report, got ${JSON.stringify(errors)}`);
});

test('a throwing reader on the hook path never fails the hook', async () => {
  const world = scenarioWorld();
  const deps = readersFor(world);
  deps.machines = () => { throw new Error('registry down'); };
  configureIngress(situation.createSituationNotices(deps));
  const res = await sendHook('start', { hook_event_name: 'UserPromptSubmit', ctm_id: 'sess-failopen' }, hookResponse());
  assert.equal(res.status, 200, 'the hook still answers 200');
  const notice = situationText(res);
  assert.match(notice, /- Other machines: unknown\./);
});

// --- bounds — single machine, no alias => no notice; 12 machines => <= 700 -------------------

test('a single-machine CTM with no alias gets no notice', () => {
  const world = scenarioWorld();
  world.alias = null;
  world.machines = [world.machines[0]];
  assert.equal(situation.composeSituation(readersFor(world)), null);
});

test('an alias alone (no other machines) still yields a notice', () => {
  const world = scenarioWorld();
  world.machines = [world.machines[0]];
  const composed = situation.composeSituation(readersFor(world));
  assert.ok(composed);
  assert.match(composed.text, /mac\.relay\.example -> linux-box/);
  assert.doesNotMatch(composed.text, /Other machines/);
});

test('12 other machines collapse into "+N more" and stay <= MAX_CHARS', () => {
  const world = scenarioWorld();
  world.machines = [world.machines[0]];
  for (let i = 0; i < 12; i += 1) {
    world.machines.push({ instanceId: `ctm-node-${i}-3456`, displayName: `Node With A Long Name ${i}`, health: i % 2 ? 'reachable' : 'unreachable', lastSeenAtMs: SCENARIO_NOW - i * 1000 });
  }
  const composed = situation.composeSituation(readersFor(world));
  assert.ok(composed.text.length <= situation.MAX_CHARS, `text ${composed.text.length}`);
  assert.match(composed.text, /\+\d+ more/);
});

// --- the compaction subscription is wired to the one compact-boundary signal -------------

test('the production notices subscribe to runtime-context-truth#onCompactBoundary', () => {
  const runtimeTruth = require('../lib/runtime-context-truth');
  assert.equal(typeof runtimeTruth.onCompactBoundary, 'function');
  // The subscription is installed lazily; resolving the production instance must not throw.
  assert.ok(situation.noticesFor({ dbModule: null }));
});

// ── A restarting peer reads "restarting", an unhealthy one "degraded" — never "unknown". The
//    notice must name the registry's own state, so `restarting` never renders as `unknown`. ──────

// The hold's `at`; `lastSeenAtMs` is a DIFFERENT minute so a clause that silently fell back to
// last_seen would render the earlier minute and be caught.
const RESTART_AT = Date.UTC(2026, 10, 29, 21, 20, 13);
const RESTART_LAST_SEEN = Date.UTC(2026, 10, 29, 21, 19, 13);

test('restarting renders "restarting since <hold.at> (planned CTM restart)"', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    { instanceId: 'ctm-desk-box-3456', displayName: 'Peer Box', health: 'restarting', restartingSinceMs: RESTART_AT, lastSeenAtMs: RESTART_LAST_SEEN },
  ];
  const composed = situation.composeSituation(readersFor(world));
  assert.match(composed.text, /Peer Box restarting since 21:20Z \(planned CTM restart\)/, composed.text);
  assert.doesNotMatch(composed.text, /21:19Z/, 'the hold at — not lastSeenAtMs — is the stamp');
  assert.equal(composed.state.machines.find((m) => m.id === 'ctm-desk-box-3456').healthBucket, 'restarting');
});

test('a restarting machine with no hold stamp falls back to lastSeenAtMs; with neither, no since', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    { instanceId: 'ctm-held-seen-3456', displayName: 'Held-Seen', health: 'restarting', restartingSinceMs: 0, lastSeenAtMs: LAPTOP_A_SEEN },
    { instanceId: 'ctm-held-bare-3456', displayName: 'Held-Bare', health: 'restarting', restartingSinceMs: 0, lastSeenAtMs: 0 },
  ];
  const composed = situation.composeSituation(readersFor(world));
  assert.match(composed.text, /Held-Seen restarting since 22:09Z \(planned CTM restart\)/, composed.text);
  assert.match(composed.text, /Held-Bare restarting \(planned CTM restart\)/, composed.text);
});

test('unhealthy renders "degraded since"; unknown/unreachable and the up/down aliases are unchanged', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    { instanceId: 'ctm-degraded-3456', displayName: 'Degraded-Box', health: 'unhealthy', lastSeenAtMs: LAPTOP_A_SEEN },
    { instanceId: 'ctm-down-3456', displayName: 'Down-Box', health: 'unreachable', lastSeenAtMs: LAPTOP_A_SEEN },
    { instanceId: 'ctm-unknown-3456', displayName: 'Unknown-Box', health: 'unknown', lastSeenAtMs: LAPTOP_A_SEEN },
    { instanceId: 'ctm-up-alias-3456', displayName: 'Up-Alias', health: 'up', lastSeenAtMs: SCENARIO_NOW },
    { instanceId: 'ctm-down-alias-3456', displayName: 'Down-Alias', health: 'down', lastSeenAtMs: LAPTOP_A_SEEN },
  ];
  const composed = situation.composeSituation(readersFor(world));
  assert.match(composed.text, /Degraded-Box degraded since 22:09Z/, composed.text);
  assert.match(composed.text, /Down-Box unreachable since 22:09Z/, composed.text);
  assert.match(composed.text, /Unknown-Box unknown since 22:09Z/, composed.text);
  assert.match(composed.text, /Up-Alias up;/, composed.text);
  assert.match(composed.text, /Down-Alias unreachable since 22:09Z/, composed.text);
  const bucket = new Map(composed.state.machines.map((m) => [m.id, m.healthBucket]));
  assert.equal(bucket.get('ctm-degraded-3456'), 'degraded');
  assert.equal(bucket.get('ctm-down-3456'), 'unreachable');
  assert.equal(bucket.get('ctm-unknown-3456'), 'unknown');
  assert.equal(bucket.get('ctm-up-alias-3456'), 'up');
  assert.equal(bucket.get('ctm-down-alias-3456'), 'unreachable');
});

test('a machine whose url now answers a different id reads "<name> changed identity" — never the id', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    // The rotated peer: health is `unreachable` (no new health value), but the clause names the
    // move — the plain "unreachable since …" would hide WHY it is gone. The sentence names
    // the row by LABEL; the successor id stays on the row (`observedInstanceId`) and never prints.
    { instanceId: 'ctm-rotated-3456', displayName: 'Rotated-Box', health: 'unreachable', healthDetail: 'identity_changed', observedInstanceId: 'ctm-new-3456', lastSeenAtMs: LAPTOP_A_SEEN },
    // A detail-less unreachable row is unchanged (no false "changed identity").
    { instanceId: 'ctm-down-3456', displayName: 'Down-Box', health: 'unreachable', lastSeenAtMs: LAPTOP_A_SEEN },
  ];
  const composed = situation.composeSituation(readersFor(world));
  assert.match(composed.text, /Rotated-Box changed identity/, composed.text);
  assert.equal(looksLikeMachineId(otherMachinesLine(composed.text).clauses[0]), false, 'the clause is not an id');
  assert.equal(composed.text.includes('ctm-new-3456'), false, 'the successor id is never printed');
  assert.match(composed.text, /Down-Box unreachable since 22:09Z/, composed.text);
  assert.doesNotMatch(composed.text, /Down-Box changed identity/, 'no detail ⇒ no move claim');
  // The ids stay in data fields — the rotated row keeps its own id in the composed state.
  assert.equal(composed.state.machines.find((m) => m.id === 'ctm-rotated-3456').healthBucket, 'unreachable');
});

test('restarting and degraded rows are never collapsed into "+N more"', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    { instanceId: 'ctm-restarting-3456', displayName: 'Restarting-Box', health: 'restarting', restartingSinceMs: RESTART_AT, lastSeenAtMs: RESTART_AT },
    { instanceId: 'ctm-degraded-3456', displayName: 'Degraded-Box', health: 'unhealthy', lastSeenAtMs: LAPTOP_A_SEEN },
  ];
  for (let i = 0; i < 12; i += 1) {
    world.machines.push({ instanceId: `ctm-up-${i}-3456`, displayName: `Up-${i}`, health: 'reachable', lastSeenAtMs: SCENARIO_NOW });
  }
  const composed = situation.composeSituation(readersFor(world));
  assert.match(composed.text, /\+\d+ more/, composed.text);
  assert.match(composed.text, /Restarting-Box restarting since 21:20Z \(planned CTM restart\)/, composed.text);
  assert.match(composed.text, /Degraded-Box degraded since 22:09Z/, composed.text);
  assert.ok(composed.text.length <= situation.MAX_CHARS, `text ${composed.text.length}`);
});

test('restarting -> up moves the digest and re-delivers the notice', () => {
  const world = scenarioWorld();
  const deps = readersFor(world);
  world.machines = world.machines.map((m) => (m.displayName === 'Desk Box'
    ? { ...m, health: 'restarting', restartingSinceMs: RESTART_AT, lastSeenAtMs: RESTART_AT }
    : m));
  const restartingState = situation.composeSituation(deps);
  const notices = situation.createSituationNotices(deps);

  const first = finishNow();
  const firstNotice = notices.noticeFor('s-restart-up', 'UserPromptSubmit', first);
  assert.ok(firstNotice && /Desk Box restarting since 21:20Z \(planned CTM restart\)/.test(firstNotice.text), firstNotice && firstNotice.text);
  first._finish();

  // Past the compose memo, the box's hello ended the hold: `up`.
  world.now = SCENARIO_NOW + situation.COMPOSE_TTL_MS + 1;
  world.machines = world.machines.map((m) => (m.displayName === 'Desk Box'
    ? { ...m, health: 'reachable', restartingSinceMs: 0, lastSeenAtMs: world.now }
    : m));
  const upState = situation.composeSituation(deps);
  assert.notEqual(restartingState.digest, upState.digest, 'restarting -> up moves the digest');

  const next = finishNow();
  const changedNotice = notices.noticeFor('s-restart-up', 'UserPromptSubmit', next);
  assert.ok(changedNotice && /Desk Box up/.test(changedNotice.text), changedNotice && changedNotice.text);
  next._finish();

  assert.deepEqual(notices.stats().deliveries, { first: 1, changed: 1, compacted: 0 });
});

test('the production reader: machines() carries the hold at, 0 with no hold, 0 on a hold fault', () => {
  const REGISTRY = require.resolve('../lib/machine-registry');
  const PLANNED = require.resolve('../lib/machine-planned-restart');
  // The same reader now also carries `recentRestart`; stub the watch so this test reads no real
  // data dir and the row's shape is pinned (the recentRestart production-reader test below owns
  // that field).
  const WATCH = require.resolve('../lib/machine-incarnation-watch');
  const saved = new Map();
  const stub = (p, exports) => { saved.set(p, require.cache[p]); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
  const row = { instanceId: 'ctm-x-3456', displayName: 'X', health: 'restarting', lastSeenAt: RESTART_LAST_SEEN };
  try {
    stub(REGISTRY, { listMachines: () => ({ machines: [row] }) });
    stub(WATCH, { recentRestart: () => null });
    // (a) an open hold carries its own `at`.
    stub(PLANNED, { holdFor: (id) => (id === 'ctm-x-3456' ? { at: RESTART_AT, source: 'frame' } : null) });
    // The reader also carries `healthDetail` and the observed identity-change id (both
    // undefined on a row with no such state) so `_machineClause` can name a moved machine.
    assert.deepEqual(situation.productionDeps({}).machines(), [{
      instanceId: 'ctm-x-3456', displayName: 'X', health: 'restarting', lastSeenAtMs: RESTART_LAST_SEEN,
      restartingSinceMs: RESTART_AT, recentRestart: null, labelRole: undefined,
      healthDetail: undefined, observedInstanceId: undefined,
    }]);
    // (b) no hold -> 0.
    stub(PLANNED, { holdFor: () => null });
    assert.equal(situation.productionDeps({}).machines()[0].restartingSinceMs, 0);
    // (c) a throwing hold read -> 0, never a throw: the machine still renders.
    stub(PLANNED, { holdFor: () => { throw new Error('hold store exploded'); } });
    assert.equal(situation.productionDeps({}).machines()[0].restartingSinceMs, 0);
  } finally {
    for (const [p, prev] of saved) { if (prev) require.cache[p] = prev; else delete require.cache[p]; }
  }
});

// ── An `up` machine that just came back from a LATER HOST BOOT or an unannounced CTM restart is
//    NAMED as such — `up (rebooted HH:MMZ)` / `up (restarted HH:MMZ)` — for lib/machine-incarnation-watch.js's 1 h
//    window. The default `up` line is unchanged, and an old reader that omits `recentRestart` renders
//    exactly as before.

const REBOOT_AT = Date.UTC(2026, 11, 2, 9, 9, 0); // 2026-12-02T09:09:00Z
const RESTART_AT_5 = Date.UTC(2026, 11, 2, 10, 30, 0); // 2026-12-02T10:30:00Z

test('an up machine that just rebooted/restarted reads up (rebooted|restarted HH:MMZ)', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    { instanceId: 'ctm-rebooted-3456', displayName: 'Peer Box', health: 'reachable', lastSeenAtMs: world.now, recentRestart: { cause: 'host-reboot', at: REBOOT_AT } },
    { instanceId: 'ctm-restarted-3456', displayName: 'Other Box', health: 'reachable', lastSeenAtMs: world.now, recentRestart: { cause: 'process-restart', at: RESTART_AT_5 } },
  ];
  const composed = situation.composeSituation(readersFor(world));
  assert.match(composed.text, /Peer Box up \(rebooted 09:09Z\)/, composed.text);
  assert.match(composed.text, /Other Box up \(restarted 10:30Z\)/, composed.text);
});

test('no event, a null event, an unknown cause or a missing stamp all render a plain up', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    { instanceId: 'ctm-plain-3456', displayName: 'Plain-Box', health: 'reachable', lastSeenAtMs: world.now },
    { instanceId: 'ctm-null-3456', displayName: 'Null-Box', health: 'reachable', lastSeenAtMs: world.now, recentRestart: null },
    { instanceId: 'ctm-cause-3456', displayName: 'Cause-Box', health: 'reachable', lastSeenAtMs: world.now, recentRestart: { cause: 'something-else', at: REBOOT_AT } },
    { instanceId: 'ctm-stamp-3456', displayName: 'NoStamp-Box', health: 'reachable', lastSeenAtMs: world.now, recentRestart: { cause: 'host-reboot', at: 0 } },
  ];
  const composed = situation.composeSituation(readersFor(world));
  for (const name of ['Plain-Box', 'Null-Box', 'Cause-Box', 'NoStamp-Box']) {
    assert.match(composed.text, new RegExp(`${name} up(?! \\()`), composed.text);
  }
  for (const m of composed.state.machines) {
    if (m.id !== 'ctm-linux-box-3456') assert.equal(m.restart, '', `${m.id} has no restart key`);
  }
});

test('the suffix is digest STATE — it moves the digest once and is stable per event', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    { instanceId: 'ctm-desk-box-3456', displayName: 'Desk Box', health: 'reachable', lastSeenAtMs: world.now },
  ];
  const before = situation.composeSituation(readersFor(world));
  assert.equal(before.state.machines.find((m) => m.id === 'ctm-desk-box-3456').restart, '');

  // The watch classifies a host reboot; the next compose (a minute later, nothing else changed) moves it.
  world.now += 60_000;
  world.machines = [
    world.machines[0],
    { instanceId: 'ctm-desk-box-3456', displayName: 'Desk Box', health: 'reachable', lastSeenAtMs: world.now, recentRestart: { cause: 'host-reboot', at: REBOOT_AT } },
  ];
  const after = situation.composeSituation(readersFor(world));
  assert.notEqual(before.digest, after.digest, 'the suffix appearing moves the digest');
  assert.equal(after.state.machines.find((m) => m.id === 'ctm-desk-box-3456').restart, `host-reboot@${REBOOT_AT}`);

  // The SAME event, one minute later, is the SAME digest (state, not time) — so it is not re-delivered.
  world.now += 60_000;
  const again = situation.composeSituation(readersFor(world));
  assert.equal(again.digest, after.digest, 'stable per event — the line does not change every minute');
  assert.equal(again.state.machines.find((m) => m.id === 'ctm-desk-box-3456').restart, `host-reboot@${REBOOT_AT}`);
});

test('the production reader: machines() carries recentRestart; a store fault is null, never a throw', () => {
  const REGISTRY = require.resolve('../lib/machine-registry');
  const PLANNED = require.resolve('../lib/machine-planned-restart');
  const WATCH = require.resolve('../lib/machine-incarnation-watch');
  const saved = new Map();
  const stub = (p, exports) => { saved.set(p, require.cache[p]); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
  const row = { instanceId: 'ctm-x-3456', displayName: 'X', health: 'reachable', lastSeenAt: RESTART_AT_5 };
  try {
    stub(REGISTRY, { listMachines: () => ({ machines: [row] }) });
    stub(PLANNED, { holdFor: () => null });
    // (a) the watch answers an event -> the row carries it.
    stub(WATCH, { recentRestart: (id) => (id === 'ctm-x-3456' ? { cause: 'process-restart', at: RESTART_AT_5 } : null) });
    const withEvent = situation.productionDeps({}).machines();
    assert.deepEqual(withEvent[0].recentRestart, { cause: 'process-restart', at: RESTART_AT_5 });
    // (b) no event -> null, and the row is otherwise unchanged.
    stub(WATCH, { recentRestart: () => null });
    const noEvent = situation.productionDeps({}).machines();
    assert.equal(noEvent[0].recentRestart, null);
    assert.equal(noEvent[0].restartingSinceMs, 0);
    // (c) a throwing read -> null, never a throw: the machine still renders.
    stub(WATCH, { recentRestart: () => { throw new Error('watch store exploded'); } });
    assert.equal(situation.productionDeps({}).machines()[0].recentRestart, null);
  } finally {
    for (const [p, prev] of saved) { if (prev) require.cache[p] = prev; else delete require.cache[p]; }
  }
});

// ── The "Other machines" list names each machine from the ONE label policy and hides the stale
//    rows, so a clause names a machine (`Box Beta up; …`) and never an id.

// The six rows, in the registry's own order. Two pairs share a name (a live box and its
// re-minted/dead sibling), which is the case that used to render the id alongside the name.
const BOX_ROWS = [
  { instanceId: 'ctm-hub-alpha-3456', displayName: 'Box Beta', health: 'reachable', lastSeenAtMs: SCENARIO_NOW },
  { instanceId: 'ctm-hub-alpha-3456-1a2c9c', displayName: 'Box Beta', health: 'unreachable', lastSeenAtMs: Date.UTC(2026, 11, 4, 16, 45, 0) },
  { instanceId: 'ctm-example-host-3456', displayName: 'example-host', health: 'unknown', lastSeenAtMs: 0 },
  { instanceId: 'ctm-home-laptop-3456', displayName: 'Home-laptop', health: 'reachable', lastSeenAtMs: SCENARIO_NOW },
  { instanceId: 'ctm-laptop-a.local-3456', displayName: 'Home-laptop', health: 'unreachable', lastSeenAtMs: Date.UTC(2026, 11, 4, 16, 45, 0) },
  { instanceId: 'ctm-laptop-dev-3456', displayName: 'Laptop dev', health: 'unreachable', lastSeenAtMs: Date.UTC(2026, 10, 26, 11, 38, 0) },
];

/** The rendered "Other machines" line, and its clauses (`; `-separated, trailing `.` dropped). */
function otherMachinesLine(text) {
  const line = String(text).split('\n').find((l) => l.startsWith('- Other machines:')) || '';
  const clauses = line.replace('- Other machines: ', '').replace(/\.$/, '').split('; ');
  return { line, clauses };
}

test('the six box-a rows render names only — old rows hidden, "2 old entries hidden" appended', () => {
  // The REAL producer: `uniqueMachineLabels` writes ownerLabel / labelRole / baseDisplayName on the rows.
  const rows = uniqueMachineLabels(BOX_ROWS.map((row) => ({ ...row })), {});
  const world = scenarioWorld();
  world.machines = rows.map((row) => ({
    instanceId: row.instanceId,
    displayName: row.displayName,
    health: row.health,
    lastSeenAtMs: row.lastSeenAtMs,
    labelRole: row.labelRole,
  }));
  const composed = situation.composeSituation(readersFor(world));
  const { line, clauses } = otherMachinesLine(composed.text);
  assert.equal(line, '- Other machines: Box Beta up; example-host never seen; Home-laptop up; Laptop dev unreachable since 11-26 11:38Z; 2 old entries hidden.');
  // No clause is, or carries, an instance id / member key.
  for (const clause of clauses) {
    assert.equal(looksLikeMachineId(clause), false, `clause is not an id: ${clause}`);
    assert.equal(/ctm-|MCowBQYD/.test(clause), false, `clause carries no id: ${clause}`);
  }
  // The two hidden rows are exactly the policy's `old` ones: Box Beta -1a2c9c and Home-laptop ctm-laptop-a-….
  assert.equal(rows.filter((row) => row.labelRole === 'old').length, 2);
  assert.equal(clauses.at(-1), '2 old entries hidden');
});

test('one hidden row reads "1 old entry hidden" (singular)', () => {
  const world = scenarioWorld();
  world.machines = [
    { instanceId: 'ctm-desk-box-3456', displayName: 'Box Beta', health: 'reachable', lastSeenAtMs: world.now },
    { instanceId: 'ctm-hub-alpha-3456-1a2c9c', displayName: 'Box Beta', health: 'unreachable', lastSeenAtMs: Date.UTC(2026, 11, 4, 16, 45, 0) },
  ];
  const rows = uniqueMachineLabels(world.machines, {});
  world.machines = rows;
  const { line } = otherMachinesLine(situation.composeSituation(readersFor(world)).text);
  assert.equal(line, '- Other machines: Box Beta up; 1 old entry hidden.');
});

test('an identity-changed row reads "<name> changed identity", never the successor id', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    {
      instanceId: 'ctm-hub-alpha-3456',
      displayName: 'Box Beta',
      health: 'reachable',
      lastSeenAtMs: world.now,
      healthDetail: 'identity_changed',
      // The successor id stays in the row's machine-readable field and is NEVER printed.
      observedInstanceId: 'ctm-hub-alpha-3456-1a2c9c',
    },
  ];
  const composed = situation.composeSituation(readersFor(world));
  assert.match(composed.text, /Box Beta changed identity/, composed.text);
  assert.equal(composed.text.includes('ctm-'), false, 'the notice carries no instance id');
  assert.equal(otherMachinesLine(composed.text).line, '- Other machines: Box Beta changed identity.');
  assert.equal(looksLikeMachineId(otherMachinesLine(composed.text).clauses[0]), false);
});

// The Codex/Gemini/Cursor/OpenCode memory bridge POSTs /api/agent-memory/context and prints the reply's
// memory notice as `hookSpecificOutput.additionalContext`. The live Situation notice rides on the
// SAME response (`situation: { text }`) for a NON-Claude client, composed from the SAME process
// singleton/watermark the Claude hook path uses and delivered INDEPENDENTLY of memory.

const agentMemoryApi = require('../lib/api/agent-memory');
const hookClient = require('../lib/agent-memory-hook-client');
const bridge = require('../bin/agent-memory-hook');
const { renderMemoryNotice } = require('../lib/agent-memory-broker');

const CODEX_SESSION = Object.freeze({ id: 'sess-codex-sit', cmd: 'codex', sessionToken: 'prov-codex-sit', _modelProcessGeneration: 7 });
const CLAUDE_SESSION = Object.freeze({ id: 'sess-claude-sit', cmd: 'claude', sessionToken: 'prov-claude-sit', _modelProcessGeneration: 7 });

// A response the REAL context route writes to. Its own `finish` fires from `end()`, exactly as the
// production socket would, so the situation watermark commits on the delivered answer.
function memoryContextResponse() {
  const res = new EventEmitter();
  res.status = 0;
  res.body = '';
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = function writeHead(status) { this.status = status; this.headersSent = true; return this; };
  res.end = function end(body) {
    this.body = String(body || '');
    this.writableEnded = true;
    this.emit('finish');
    this.emit('done');
    return this;
  };
  return res;
}

// A codex-shaped native-hook request body.
function codexBody(extra = {}) {
  return {
    client: 'codex',
    ctm_session_id: CODEX_SESSION.id,
    provider_session_id: CODEX_SESSION.sessionToken,
    process_generation: 7,
    prompt: 'which machines are up?',
    origin: 'native-hook',
    ...extra,
  };
}

// One authenticated POST through the REAL /api/agent-memory/context route, returning the parsed body.
async function postMemoryContext(body, { situationNotices, recall, session = CODEX_SESSION } = {}) {
  agentMemoryApi.configure({
    getSession: (id) => (id === session.id ? session : null),
    captureMemoryHookIdentity: () => ({ matched: true }),
    recordSessionDiagnostic: () => {},
    recordDelivery: () => {},
    recordAttempt: () => {},
    turnRoutes: {},
    recall: recall || (async () => ({ status: 'ok', prompt_context: 'remembered pool note', included_ids: ['note-1'] })),
    ...(situationNotices ? { situationNotices } : {}),
  });
  const saved = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = 'tok-situation';
  try {
    const res = memoryContextResponse();
    const done = new Promise((resolve) => res.once('done', resolve));
    const req = new EventEmitter();
    req.method = 'POST';
    req.headers = { authorization: 'Bearer tok-situation' };
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    agentMemoryApi.handleContext(req, res);
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
    await done;
    return { status: res.status, body: JSON.parse(res.body || '{}'), raw: res.body };
  } finally {
    if (saved === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = saved;
    agentMemoryApi._resetForTest();
  }
}

// Feed one response BODY through the real bridge client (collectMemoryNotice) — no server, no socket.
// The injected `request` is the same shape tests-integration/status-hooks-integration.test.js uses.
async function bridgeNotice(bodyJsonText) {
  const calls = [];
  const impl = (options) => {
    const req = new EventEmitter();
    req.options = options;
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = () => {};
    calls.push(req);
    return req;
  };
  const env = { CTM_TOKEN: 'tok-situation', CTM_SESSION_ID: CODEX_SESSION.id, CTM_MODEL_PROCESS_GENERATION: '7' };
  const stdinText = JSON.stringify({ session_id: CODEX_SESSION.sessionToken, prompt: 'which machines are up?' });
  const pending = hookClient.collectMemoryNotice({ port: 4000, client: 'codex', stdinText, env, request: impl });
  const res = new EventEmitter();
  res.statusCode = 200;
  res.destroyed = false;
  res.destroy = () => { res.destroyed = true; };
  res.resume = () => {};
  calls[0].emit('response', res);
  res.emit('data', Buffer.from(bodyJsonText));
  res.emit('end');
  return pending;
}

test('a codex-shaped context request carries the Situation notice, and the bridge prints both', async () => {
  const world = scenarioWorld();
  const notices = situation.createSituationNotices(readersFor(world));
  const { status, body } = await postMemoryContext(codexBody(), { situationNotices: notices });
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body.situation && typeof body.situation.text === 'string', `expected situation.text, got ${JSON.stringify(body.situation)}`);
  assert.match(body.situation.text, /mac\.relay\.example -> linux-box/);
  assert.match(body.situation.text, /Laptop-A unreachable/);
  assert.ok(body.situation.text.length <= situation.MAX_CHARS);

  const memoryText = renderMemoryNotice(body.context);
  const built = await bridgeNotice(JSON.stringify(body));
  assert.equal(built, `${memoryText}\n\n${body.situation.text}`, 'memory notice first, then the situation text, blank-line joined');
  const printed = JSON.parse(bridge.formatHookOutput(built));
  assert.equal(printed.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.ok(printed.hookSpecificOutput.additionalContext.includes(memoryText), 'the memory text is present');
  assert.ok(printed.hookSpecificOutput.additionalContext.includes(body.situation.text), 'the situation text is present');
});

test('the bridge prints only the situation text when memory returns nothing or is withheld', async () => {
  const world = scenarioWorld();
  const notices = situation.createSituationNotices(readersFor(world));

  // (a) memory returns nothing (broker status `empty`).
  const empty = await postMemoryContext(codexBody(), { situationNotices: notices, recall: async () => ({ status: 'empty' }) });
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.equal(empty.body.context, '', 'memory returned no context');
  assert.ok(empty.body.situation && empty.body.situation.text, 'the situation rides an empty memory turn');
  const builtEmpty = await bridgeNotice(JSON.stringify(empty.body));
  assert.equal(builtEmpty, empty.body.situation.text, 'only the situation text is printed');
  assert.equal(JSON.parse(bridge.formatHookOutput(builtEmpty)).hookSpecificOutput.additionalContext, empty.body.situation.text);

  // (b) memory is withheld at the bridge: `ok` with a context, but the rendered notice is over budget,
  // so the bridge renders no memory text — the situation still reaches the provider.
  const withheld = JSON.stringify({
    ok: true, status: 'ok', context: 'x'.repeat(2000), included_ids: ['note-1'], notice_budget: 1800,
    situation: { text: 'Situation (live from CTM).' },
  });
  assert.equal(await bridgeNotice(withheld), 'Situation (live from CTM).');
});

test('a second request for the same session with unchanged state carries no situation field', async () => {
  const world = scenarioWorld();
  const notices = situation.createSituationNotices(readersFor(world));
  const first = await postMemoryContext(codexBody(), { situationNotices: notices });
  assert.ok(first.body.situation, 'the first prompt delivers');
  const second = await postMemoryContext(codexBody(), { situationNotices: notices });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.ok(!('situation' in second.body), `unchanged state must add no field, got ${JSON.stringify(second.body.situation)}`);
});

test('a Claude caller (and an unnamed client) never receives the situation field', async () => {
  const world = scenarioWorld();
  const notices = situation.createSituationNotices(readersFor(world));

  // A fully resolvable Claude session: the broker answers 200, so only the client gate withholds it.
  const claude = await postMemoryContext({
    client: 'claude',
    ctm_session_id: CLAUDE_SESSION.id,
    provider_session_id: CLAUDE_SESSION.sessionToken,
    process_generation: 7,
    prompt: 'which machines are up?',
    origin: 'native-hook',
  }, { situationNotices: notices, session: CLAUDE_SESSION });
  assert.equal(claude.status, 200, JSON.stringify(claude.body));
  assert.ok(!('situation' in claude.body), 'a Claude session already gets the notice on its own hook path');

  // A request that names no client is refused by the broker and is never gated in.
  const unnamed = await postMemoryContext(codexBody({ client: undefined }), { situationNotices: notices });
  assert.ok(!('situation' in unnamed.body), 'no client -> no situation');
});

test('a single-machine world adds no field and the bridge output is byte-identical to today', async () => {
  const world = scenarioWorld();
  world.alias = null; // no phone alias
  world.machines = [world.machines[0]]; // self only
  const notices = situation.createSituationNotices(readersFor(world));
  const { status, body } = await postMemoryContext(codexBody(), { situationNotices: notices });
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(!('situation' in body), 'a single-machine CTM with no alias has nothing to say');

  const memoryText = renderMemoryNotice(body.context);
  const built = await bridgeNotice(JSON.stringify(body));
  assert.equal(built, memoryText, "the bridge output is exactly today's memory notice, byte-for-byte");
  assert.equal(bridge.formatHookOutput(built), bridge.formatHookOutput(memoryText));
});

test('the ingress (Claude) path and this route resolve ONE singleton, through the injected getter', async () => {
  // (a) lib/situation-notice.js#noticesFor keys the PROCESS singleton on the dbModule OBJECT
  // (`_singletonDb !== dbModule`), so every carrier that passes the same S.dbModule shares one instance
  // and therefore ONE per-session watermark. lib/api/ingress.js:54 requires this module and calls
  // situation.noticesFor(_deps) at :1239 (its deps carry `dbModule: S.dbModule`, server/init/14.js); the
  // native route receives the same object through the getter wired in server/init/14.js.
  const dbModule = { name: 'one-db-module' };
  const fromIngress = situation.noticesFor({ dbModule });
  const fromRoute = situation.noticesFor({ dbModule });
  assert.equal(fromRoute, fromIngress, 'the same dbModule object resolves ONE instance');
  assert.notEqual(situation.noticesFor({ dbModule: { name: 'another-db-module' } }), fromIngress, 'a different dbModule is a different instance');
  situation._resetForTest();

  // (b) The route reads `_deps.situationNotices` and calls it when it is a getter, so the watermark it
  // commits lives on the injected instance: the second prompt of the same session adds no field, exactly
  // as the Claude path's session would see. Resolution is per request, never captured once at configure.
  const world = scenarioWorld();
  const notices = situation.createSituationNotices(readersFor(world));
  let resolutions = 0;
  const getter = () => { resolutions += 1; return notices; };
  const first = await postMemoryContext(codexBody(), { situationNotices: getter });
  assert.ok(first.body.situation && first.body.situation.text, 'the getter is honoured on the first prompt');
  const second = await postMemoryContext(codexBody(), { situationNotices: getter });
  assert.ok(!('situation' in second.body), 'the watermark committed by the first answer suppresses the second');
  assert.equal(resolutions, 2, 'the accessor is resolved per request, never captured once');

  // (c) No accessor (an unconfigured deployment) is no notice, never an error.
  const bare = await postMemoryContext(codexBody());
  assert.equal(bare.status, 200, JSON.stringify(bare.body));
  assert.ok(!('situation' in bare.body), 'absent accessor -> fail open to no notice');
});

// ---------------------------------------------------------------------------------------------
// The Situation notice's machine column. A member the hub holds a CONNECTED control link to is
// `up` — the reader's own `health`/`lastSeenAtMs` no longer decides — so a box whose row has never carried a probe answer
// stops drawing "never seen". And a row whose probe saw a DIFFERENT id answer (either the registry's
// `identity_changed` detail or the probe's own `machine_identity_mismatch` code) reads
// "<name> changed identity" — never the id.
//
// Tier: unit — the hub map is stubbed through the require cache (the idiom tests/approval-*.test.js
// uses); no socket is opened and the composer runs through its real entry point on injected readers.
// ---------------------------------------------------------------------------------------------
test('a never-seen row with a connected hub link reads "up", never "never seen"', () => {
  const boxPath = require.resolve('../lib/hub-bridge-box');
  const saved = require.cache[boxPath];
  const stubBox = (liveHubMembers) => {
    require.cache[boxPath] = { id: boxPath, filename: boxPath, loaded: true, exports: { liveHubMembers, call: () => {} } };
  };
  const restore = () => { if (saved) require.cache[boxPath] = saved; else delete require.cache[boxPath]; };
  try {
    const world = scenarioWorld();
    world.machines = [
      world.machines[0],
      { instanceId: 'ctm-link-3456', displayName: 'Link-Box', health: 'unknown', lastSeenAtMs: 0 },
    ];
    // No link => today's line: the box has never answered.
    stubBox(() => []);
    const bare = situation.composeSituation(readersFor(world));
    assert.match(bare.text, /Link-Box never seen/, bare.text);
    // A connected control link => the box is reached; the row's `unknown` health does not hide it.
    stubBox(() => [{ instanceId: 'ctm-link-3456', displayName: 'Link-Box' }]);
    const linked = situation.composeSituation(readersFor(world));
    assert.match(linked.text, /Link-Box up/, linked.text);
    assert.doesNotMatch(linked.text, /Link-Box never seen/, linked.text);
    // The digest moves too: the same link flips the bucket the trigger compares on.
    const bucket = new Map(linked.state.machines.map((m) => [m.id, m.healthBucket]));
    assert.equal(bucket.get('ctm-link-3456'), 'up');
  } finally {
    restore();
  }
});

test('machine_identity_mismatch with an observed id reads "<name> changed identity" — never the id', () => {
  const world = scenarioWorld();
  world.machines = [
    world.machines[0],
    // The probe's own spelling (a row written straight from the `machine_identity_mismatch` code, not
    // the registry's `identity_changed`): both are accepted so the move is named either way.
    { instanceId: 'ctm-mismatch-3456', displayName: 'Mismatch-Box', health: 'unreachable', healthDetail: 'machine_identity_mismatch', observedInstanceId: 'ctm-other-3456', lastSeenAtMs: LAPTOP_A_SEEN },
    // The detail with no observed id is NOT a move claim: it falls through to the plain line.
    { instanceId: 'ctm-mismatch-noid-3456', displayName: 'Noid-Box', health: 'unreachable', healthDetail: 'machine_identity_mismatch', lastSeenAtMs: LAPTOP_A_SEEN },
  ];
  const composed = situation.composeSituation(readersFor(world));
  // The move is named by LABEL; the successor id stays on the row (`observedInstanceId`) and
  // is NEVER printed.
  assert.match(composed.text, /Mismatch-Box changed identity/, composed.text);
  assert.equal(composed.text.includes('ctm-other-3456'), false, 'the successor id is never printed');
  assert.match(composed.text, /Noid-Box unreachable since 22:09Z/, composed.text);
  assert.doesNotMatch(composed.text, /Noid-Box changed identity/, 'no observed id ⇒ no move claim');
});

// ---------------------------------------------------------------------------------------------
// A machine that re-minted its id is listed ONCE, under its live id, never as a second unreachable
// row in "Other machines". With no alias recorded the list is exactly as before.
// ---------------------------------------------------------------------------------------------

const continuity = require('../lib/machine-identity-continuity');

/** An in-memory alias store the continuity walk reads, plus one recorded prior -> successor edge. */
async function withAlias(priorId, successorId, fn) {
  const rows = new Map();
  const owner = {
    hubRoleStoreMutate: async (op, args = {}) => {
      if (op === 'aliasRecord') { rows.set(args.priorId, { priorId: args.priorId, successorId: args.successorId, proof: args.proof, provenAt: args.at }); return { alias: rows.get(args.priorId), replayed: false }; }
      if (op === 'aliasList') return { aliases: [...rows.values()] };
      return {};
    },
  };
  continuity._resetForTests();
  await continuity.recordAlias({ priorId, successorId, proof: 'probe', at: 1, db: owner });
  try {
    return await fn();
  } finally {
    continuity._resetForTests();
  }
}

test('a re-minted machine folds to ONE "Other machines" row under its live id', async () => {
  await withAlias('ctm-desk-box-3456', 'ctm-desk-box-9999', () => {
    const world = scenarioWorld();
    // The registry still carries the dead row AND the live row (a stale duplicate after the re-mint).
    world.machines.push({ instanceId: 'ctm-desk-box-9999', displayName: 'Desk Box', health: 'reachable', lastSeenAtMs: world.now });
    const composed = situation.composeSituation(readersFor(world));
    const ids = composed.state.machines.map((m) => m.id);
    assert.equal(ids.filter((id) => id === 'ctm-desk-box-9999').length, 1, 'the live id is listed exactly once');
    assert.ok(!ids.includes('ctm-desk-box-3456'), 'the dead id is folded away');
    assert.match(composed.text, /Desk Box up/, 'the live row is the one rendered');
  });
});

test('with NO alias the machine list is unchanged (no fold, no false state)', () => {
  continuity._resetForTests();
  const world = scenarioWorld();
  world.machines.push({ instanceId: 'ctm-desk-box-9999', displayName: 'Desk Box 2', health: 'reachable', lastSeenAtMs: world.now });
  const composed = situation.composeSituation(readersFor(world));
  const ids = composed.state.machines.map((m) => m.id);
  assert.ok(ids.includes('ctm-desk-box-3456') && ids.includes('ctm-desk-box-9999'), 'two distinct ids stay two rows');
});
