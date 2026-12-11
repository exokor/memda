'use strict';

// @test-inputs: ../lib/program/events.js ../lib/program/events-wiring.js ../lib/program/lane-wake.js ../lib/session-verdict.js ../lib/session-status-ledger.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/program/events/ ../lib/program/events-render.js ../lib/session-inbox-watch.js ../lib/session-create/worker-terminal-backstop.js ../lib/remote-submission-observer.js ../lib/submission-ack.js ../lib/jsonl-conversation-parser.js ../lib/session-history.js ../lib/remote-relay-store.js ../public/js/core/message-origin.js ../../shared/conversation-provenance.js ../lib/program/program-ops.js ../lib/program/lane-delivery-status.js

// The seam no test crossed — a `lane.question` to an EM whose ledger reads `running/background:monitor` with a CLOSED
// turn, where the EM sits at its prompt while artifact monitors hold every row
// `target_busy`. The drain is driven through its real entry point `createEventRouter` with the
// PRODUCTION idle gate (`createLocalIdle`, the very function `startProgramEvents` wires) over a REAL
// `SessionStatusLedger`, and the program store over an in-memory SQLite handle.
//
// Case A: closed turn + one monitor background task → the row is submitted ONCE and settled `delivered`.
// Case B: open authoritative turn → the same row is held `target_busy` with ZERO submits.
// Fails if anyone re-narrows `isLocalIdle` back to `verdict.status === 'idle'`.
//
// Tier: unit — no port, no PTY, no child process, no wall clock in a decision.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter } = require('../lib/program/events');
// The EM→lane door itself (`lane_message`) — its queued answer is decorated by
// lib/program/lane-delivery-status.js with the same verdict the drain's idle gate refuses on.
const { laneMessage } = require('../lib/program/program-ops');
const { createLocalIdle, createLocalIdleVerdict, createLocalSubmit, createLaneOf } = require('../lib/program/events-wiring');
// The episode bookkeeping the delivery-stuck notices are deduped and cleared by (folded in at the end
// of this file — see the section there).
const { clearLaneGoneEpisode } = require('../lib/program/lane-wake');
const { verdictIsTurnless } = require('../lib/session-verdict');
// Moved here from tests/program-events-relay.test.js: the wrapper under test, the local-submit sink it
// rides, the Claude inbox path it must leave byte-equal, and the worker-terminal backstop's `[CTM]`
// notice — the other caller of that same sink. The delivery-confirmation readers come with it:
// the observer's durable and byte-marker rungs, the real codex rollout parser (and its denylist), the
// relay store's queue-autosend feed.
const { buildPrompt, wrapCodexContextFragment, CODEX_NOTICE_SOURCE } = require('../lib/program/events-render');
const submissionObserver = require('../lib/remote-submission-observer');
const submissionAck = require('../lib/submission-ack');
const jsonlParser = require('../lib/jsonl-conversation-parser');
const sessionHistory = require('../lib/session-history');
const relayStore = require('../lib/remote-relay-store');
const inboxWatch = require('../lib/session-inbox-watch');
const { batchText } = require('../lib/session-create/worker-terminal-backstop');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');

const EM = 'sess-invented-em';
const TL = 'sess-invented-tl';
const T0 = 1_000_000_000_000;
const SEC_MS = 1000;

const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

/**
 * The program store: one program (EM = the target) and one live lane. Every id, slug and time is
 * invented. `slug` names the lane's slug, so two tests in this file can tell their lanes apart.
 */
function world(slug = 'lane-one') {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug, title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL, createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  return { db, mutate, programId, ticketId };
}

/** A real ledger, read through the production `S._statusLedgerVerdict(session, at)` shape. */
function ledgerServer(ledger) {
  const session = { id: EM, type: 'claude', _statusLedger: ledger };
  return {
    getSession: (id) => (String(id) === EM ? session : null),
    _statusLedgerVerdict: (s, at) => (s && s._statusLedger ? s._statusLedger.verdict(at) : null),
  };
}

/** A hook-stop with a monitor in the declared background set (the incident's exact shape). */
function closedTurnWithMonitor() {
  const l = new SessionStatusLedger({ sessionId: EM, providerId: 'claude-code', now: T0 });
  l.record(EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS });
  l.record(EVIDENCE.AGENT_TURN_END, {
    at: T0 + 2 * SEC_MS, source: 'hook-stop',
    meta: { backgroundTasks: [{ id: 'm1', type: 'monitor', description: 'live updates for artifact (auto-armed on publish)' }] },
  });
  return l;
}

/** A live authoritative turn: no Stop, so the turn is open. */
function openTurn() {
  const l = new SessionStatusLedger({ sessionId: EM, providerId: 'claude-code', now: T0 });
  l.record(EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS });
  return l;
}

/** Drive one drain tick against a router wired with the PRODUCTION idle gate over `ledger`. */
async function drainWithLedger(w, ledger) {
  const at = T0 + 3 * SEC_MS;
  const isIdle = createLocalIdle(ledgerServer(ledger), { now: () => at });
  const calls = [];
  const router = createEventRouter({
    store: w.mutate, db: w.db, now: () => at,
    sessionAlive: () => true,
    isIdle,
    env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' },
    submit: async (args) => { calls.push(args); return { ok: true }; },
  });
  const { id } = w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: EM, kind: 'lane.question',
    payloadJson: JSON.stringify({ question_id: 'q_invented', question: 'Which branch?', default: 'stay on main', blocking: false, slug: 'lane-one' }),
    nextRetryAtMs: 0, createdAtMs: 0,
  });
  const summary = await router.drainOnce({ owner: 'a' });
  const row = w.db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);
  return { summary, calls, row, id };
}

test('a lane.question reaches an EM at its prompt with a monitor — submitted ONCE, settled delivered', async () => {
  const w = world();
  const { summary, calls, row } = await drainWithLedger(w, closedTurnWithMonitor());

  assert.equal(summary.delivered, 1, 'the row was delivered, not held');
  assert.equal(summary.pending, 0, 'the busy gate did not hold it');
  assert.equal(calls.length, 1, 'exactly one submit');
  assert.equal(calls[0].sessionId, EM, 'the EM is the target');
  assert.match(calls[0].text, /Which branch\?/, 'the question text reached the EM');
  assert.equal(row.state, 'delivered', 'the row settled delivered');
  assert.notEqual(row.delivered_at_ms, null, 'the delivered stamp is set');
});

test('the SAME question to an EM with an open authoritative turn is held target_busy with NO submit', async () => {
  const w = world();
  const { summary, calls, row } = await drainWithLedger(w, openTurn());

  assert.equal(summary.delivered, 0, 'nothing was delivered');
  assert.equal(summary.pending, 1, 'the row is held');
  assert.equal(calls.length, 0, 'a mid-turn delivery is never attempted');
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'target_busy', 'the hold names the busy gate');
  assert.equal(row.attempt_count, 1);
});

// The verdict reader is the idle gate's SIBLING (createLocalIdleVerdict, built from the same
// `_statusLedgerVerdict`): a caller that has to NAME why a delivery waits reads the verdict the gate
// refused on, and the two can never disagree. The gate's own contract (boolean) is unchanged.
test('createLocalIdleVerdict names the very verdict createLocalIdle judges', () => {
  const at = T0 + 3 * SEC_MS;
  const busy = ledgerServer(openTurn());
  const verdict = createLocalIdleVerdict(busy, { now: () => at })(EM);
  assert.equal(verdictIsTurnless(verdict), false, 'an open turn is not turnless');
  assert.equal(createLocalIdle(busy, { now: () => at })(EM), false, '...which is exactly what the gate answers');
  assert.equal(verdict.status, 'running');
  assert.equal(typeof verdict.reason, 'string');
  assert.equal(createLocalIdleVerdict(busy, { now: () => at })('sess-not-in-map'), null, 'no session -> no verdict');

  const prompt = ledgerServer(closedTurnWithMonitor());
  const idleVerdict = createLocalIdleVerdict(prompt, { now: () => at })(EM);
  assert.equal(verdictIsTurnless(idleVerdict), true, 'the monitor turn is turnless');
  assert.equal(createLocalIdle(prompt, { now: () => at })(EM), true, '...which is exactly what the gate answers');
});

// The over-bound notice is a LANE notice: a busy target that is not a program lane is held exactly as
// before, even on a host that wired the bound. (No lane reader is wired here — the same shape every
// pre-existing harness has — so the notice machinery is present but silent.)
test('a busy NON-lane target is held with no lane.unreachable notice, even with the bound wired', async () => {
  const w = world();
  const at = T0 + 3 * SEC_MS;
  const router = createEventRouter({
    store: w.mutate, db: w.db, now: () => at,
    sessionAlive: () => true,
    isIdle: () => false,
    idleVerdict: () => ({ status: 'unknown', reason: 'unknown:no-close-evidence' }),
    stallIdleMs: 20 * 60_000,
    env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' },
    submit: async () => ({ ok: true }),
  });
  const { id } = w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: EM, kind: 'lane.message',
    payloadJson: JSON.stringify({ text: 'hi' }), nextRetryAtMs: 0, createdAtMs: at - 21 * 60_000,
  });
  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.pending, 1, 'the row is held as before');
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'lane.unreachable'").get().n, 0,
    'a non-lane target earns no lane notice');
  assert.equal(w.db.prepare('SELECT last_error FROM program_events WHERE id = ?').get(id).last_error, 'target_busy');
});

// ── Delivery stuck: a lane held busy past the watchdog's own settle bound
// The other half of the same seam. A lane whose lead session sits in a status the idle gate refuses for
// LONGER than the watchdog's settle bound: every `lane.message` for it is held `pending` with the busy
// code, and before this nothing ever told the EM. The bound is `WATCHDOG.stallIdleMs` (20 min) — the
// same number the stall watchdog uses — and the notice is the EXISTING `lane.unreachable` row with
// reason `delivery_stuck`, deduped once per episode. The drain is driven through its real entry point
// `createEventRouter`, with the production lane lookup (`createLaneOf`) over the real program store in
// the in-memory handle `world()` builds. Every id, slug and time is invented (synthetic fixtures).

const MIN = 60_000;
const STALL_MS = 20 * MIN;
const VERDICT = Object.freeze({ status: 'unknown', reason: 'unknown:no-close-evidence' });

/**
 * A router over `w` whose lane lead (TL) reads busy with `VERDICT`, at the production 20-minute bound.
 * `clock.t` is the drain's `now()`; advance it to make a held row due again.
 */
function drainRouter(w, clock = { t: T0 }, overrides = {}) {
  const calls = [];
  const router = createEventRouter({
    store: w.mutate,
    db: w.db,
    now: () => clock.t,
    sessionAlive: () => true,
    // TL is mid-turn; every other target (the EM) is idle, so a notice queued to it is deliverable.
    isIdle: (id) => String(id) !== TL,
    idleVerdict: (id) => (String(id) === TL ? { ...VERDICT } : null),
    stallIdleMs: STALL_MS,
    laneOf: createLaneOf(() => w.db),
    env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' },
    submit: async (args) => { calls.push(args); return { ok: true }; },
    ...overrides,
  });
  return { router, calls, clock };
}

/** One `lane.message` to the lane, created `createdAtMs` — the row the drain will hold. */
function enqueueLaneMessage(w, createdAtMs) {
  const { id } = w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: TL, kind: 'lane.message',
    payloadJson: JSON.stringify({ text: 'run the gate', from: EM }), nextRetryAtMs: 0, createdAtMs,
  });
  return id;
}

function rowById(db, id) {
  return db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);
}

/** Every `lane.unreachable` row addressed to the EM, oldest first. */
function noticesToEm(db) {
  return db.prepare("SELECT * FROM program_events WHERE kind = 'lane.unreachable' AND target_ctm_session_id = ? ORDER BY id ASC").all(EM);
}

test('a lane.message held past the stall bound stays pending and queues ONE delivery_stuck notice naming the verdict', async () => {
  const w = world('lane-two');
  const { router, clock } = drainRouter(w);
  const id = enqueueLaneMessage(w, T0 - 21 * MIN);

  const summary = await router.drainOnce({ owner: 'a' });

  const row = rowById(w.db, id);
  assert.equal(row.state, 'pending', 'the held row is NOT settled terminal');
  assert.equal(row.last_error, 'target_busy', 'the hold keeps the bare busy code');
  assert.equal(summary.pending, 1, 'the row was counted pending');

  const notices = noticesToEm(w.db);
  assert.equal(notices.length, 1, 'exactly one lane.unreachable notice reaches the EM');
  const payload = JSON.parse(notices[0].payload_json);
  assert.equal(payload.reason, 'delivery_stuck');
  assert.equal(payload.slug, 'lane-two');
  assert.equal(payload.event_ids.length, 1, 'the notice names the held row');
  assert.equal(payload.held_count, 1, 'the held count is the rows held for this target');
  assert.equal(payload.oldest_created_at, new Date(T0 - 21 * MIN).toISOString(), 'the oldest held row’s created time, as ISO');
  assert.deepEqual(payload.verdict, VERDICT, 'the notice carries the verdict the idle gate refused on');

  // A second tick (the row is due again) queues NOTHING more — the episode is open.
  clock.t += 2 * MIN;
  await router.drainOnce({ owner: 'a' });
  assert.equal(noticesToEm(w.db).length, 1, 'the second tick queues no second notice');
});

test('a lane.message only 5 minutes old is below the bound — no notice', async () => {
  const w = world('lane-three');
  const { router } = drainRouter(w);
  enqueueLaneMessage(w, T0 - 5 * MIN);

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.pending, 1, 'the row is held as before');
  assert.equal(noticesToEm(w.db).length, 0, 'nothing is reported to the EM below the bound');
});

test('a held row 21 minutes old reaches its EM through the EXISTING lane.unreachable render, naming the verdict', async () => {
  const w = world('lane-four');
  const { router, clock } = drainRouter(w);
  enqueueLaneMessage(w, T0 - 21 * MIN);
  await router.drainOnce({ owner: 'a' });

  // The notice is an ordinary row now; the next tick delivers it to the idle EM and it renders as a
  // sentence — the EM reads WHY delivery waited, and that the fix is its own tool call.
  clock.t += 2 * MIN;
  const calls = [];
  const reader = createEventRouter({
    store: w.mutate, db: w.db, now: () => clock.t, sessionAlive: () => true,
    isIdle: () => true, env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' },
    submit: async (args) => { calls.push(args); return { ok: true }; },
  });
  await reader.drainOnce({ owner: 'b' });

  const notice = noticesToEm(w.db)[0];
  assert.equal(notice.state, 'delivered', 'the notice reached the idle EM');
  const text = calls.map((call) => call.text).join('\n');
  assert.match(text, /CTM has not been able to deliver 1 message\(s\) to lane lane-four since /);
  assert.match(text, /its lead session reads unknown \(unknown:no-close-evidence\)/);
  assert.match(text, /Check the lead, or resume or end the lane\./);
});

test('the episode really gates the notice: proof the lane is reachable again re-arms it', async () => {
  const w = world('lane-five');
  const { router, clock } = drainRouter(w);
  const id = enqueueLaneMessage(w, T0 - 21 * MIN);

  await router.drainOnce({ owner: 'a' });
  assert.equal(noticesToEm(w.db).length, 1, 'the first over-bound hold tells the EM');

  // The proof of reachability — `memda_program_lane_resume`, or the delivered `lane.message`
  // lib/program/lane-wake.js#isReplyReport observes — ends the episode for BOTH unreachable
  // conditions. The row is still held, so the next over-bound tick must tell the EM again.
  assert.equal(clearLaneGoneEpisode(w.ticketId), true, 'an open episode is closed by the proof');

  clock.t += 2 * MIN;
  await router.drainOnce({ owner: 'a' });
  assert.equal(rowById(w.db, id).state, 'pending', 'the row is still held');
  assert.equal(noticesToEm(w.db).length, 2, 'with the episode closed, the next tick earns a fresh notice');
});

test('a faulty verdict reader still yields the notice, with the verdict unread as unknown/unknown', async () => {
  const w = world('lane-six');
  const { router } = drainRouter(w, undefined, { idleVerdict: () => { throw new Error('reader fault'); } });
  enqueueLaneMessage(w, T0 - 21 * MIN);

  await router.drainOnce({ owner: 'a' });

  const notices = noticesToEm(w.db);
  assert.equal(notices.length, 1, 'an unreadable verdict never suppresses the notice');
  assert.deepEqual(JSON.parse(notices[0].payload_json).verdict, { status: 'unknown', reason: 'unknown' });
});

// ── Codex compaction notice wrapping
// Codex remote compaction keeps role=user messages verbatim up to a 64,000-token budget but DROPS a
// user message that trims to exactly a Codex contextual fragment (CTM `[program …] N updates · you are
// its EM` notices were among the retained items that got trimmed away). A notice typed into a CODEX lead's PTY
// is therefore wrapped whole as that fragment; the model still reads it on the delivered turn. The
// wrapper lives in the ONE local-submit sink (createLocalSubmit), which serves program-event,
// session-ask AND the worker-terminal backstop's `[CTM]` notice (server/init/14.js#submitToLead).
// Claude leads, the Claude inbox-watch path and the `text` handed outside the PTY stay byte-identical
// to base; the flag restores base bytes; owner prompts and `/compact` never reach the sink
// (they type through other routes).

const CODEX_WRAP_TEMP_DIRS = [];
test.after(() => {
  for (const dir of CODEX_WRAP_TEMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});
function codexWrapTempDir() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-wrap-')); CODEX_WRAP_TEMP_DIRS.push(dir); return dir; }
/** A session of the named agent family, and the `S` double `createLocalSubmit` reads. */
function codexWrapSession(agent) { return { ctmSessionId: EM, agentType: agent, cmd: agent }; }
function codexWrapServer(sessions, pty) {
  return {
    getSession: (id) => sessions[String(id)] || null,
    detectAgentType: (cmd) => (/codex/.test(String(cmd || '')) ? 'codex' : (/claude/.test(String(cmd || '')) ? 'claude' : '')),
    normalizeAgentType: (v) => v,
    remoteSessionsApi: {
      _sendRemoteTerminalSubmission(_auth, sessionId, text, opts) { pty.push({ sessionId, text, opts }); return { ok: true }; },
    },
  };
}
/** The base notice text: the real `buildPrompt` output, so the comparison is against production bytes. */
function codexWrapBaseText() {
  return buildPrompt({
    programLabel: 'prog-one',
    events: [{ id: 1, kind: 'lane.message', payload: { message: 'run the gate' } }],
    nowMs: T0,   // the file's own fixed clock (the timestamp never affects the bytes)
  });
}

test('a Codex lead\'s program-event and session-ask PTY bytes are the wrapped notice', async () => {
  const pty = [];
  const submit = createLocalSubmit(codexWrapServer({ [EM]: codexWrapSession('codex') }, pty), { stateDir: codexWrapTempDir() });
  const base = codexWrapBaseText();
  await submit({ sessionId: EM, text: base, clientMessageId: 'codex-wrap-pe', programId: 'program-events' });
  await submit({ sessionId: EM, text: base, clientMessageId: 'codex-wrap-ask', programId: 'session-asks' });
  assert.equal(pty.length, 2, 'both deliveries reached the PTY');
  assert.equal(pty[0].text, wrapCodexContextFragment(base), 'program-event: wrapped, byte for byte');
  assert.equal(pty[0].opts.deliveryPath, 'program-event');
  assert.equal(pty[1].text, wrapCodexContextFragment(base), 'session-ask: wrapped, byte for byte');
  assert.equal(pty[1].opts.deliveryPath, 'session-ask');
});

test('a Claude lead\'s PTY text and the inbox path are byte-identical to base', async () => {
  const dir = codexWrapTempDir();
  const pty = [];
  const submit = createLocalSubmit(codexWrapServer({ [EM]: codexWrapSession('claude') }, pty), { stateDir: dir });
  const base = codexWrapBaseText();
  // No live watcher -> the PTY path, unwrapped.
  await submit({ sessionId: EM, text: base, clientMessageId: 'codex-wrap-cl-pty' });
  assert.equal(pty[0].text, base, 'no wrapper for a Claude recipient');
  assert.ok(!pty[0].text.includes(CODEX_NOTICE_SOURCE), 'the marker never reaches a Claude PTY');
  // A live watcher -> the inbox path, still unwrapped.
  const lock = inboxWatch.lockPathFor(dir, EM);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ v: 1, pid: process.pid, started_at_ms: 0, deadline_at_ms: Date.now() + 60_000 }), { mode: 0o600 });
  const answer = await submit({ sessionId: EM, text: base, clientMessageId: 'codex-wrap-cl-inbox' });
  assert.equal(answer.deliveredVia, 'inbox-watch', 'the live watcher took the delivery');
  const records = fs.readFileSync(inboxWatch.inboxPathFor(dir, EM), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(records[records.length - 1].text, base, 'the inbox record carries the unwrapped notice');
});

test('CTM_CODEX_NOTICE_CONTEXT_FRAGMENT=0 leaves a Codex notice byte-identical to base', async () => {
  const pty = [];
  const submit = createLocalSubmit(codexWrapServer({ [EM]: codexWrapSession('codex') }, pty), { stateDir: codexWrapTempDir() });
  const base = codexWrapBaseText();
  const prev = process.env.CTM_CODEX_NOTICE_CONTEXT_FRAGMENT;
  process.env.CTM_CODEX_NOTICE_CONTEXT_FRAGMENT = '0';
  try {
    await submit({ sessionId: EM, text: base, clientMessageId: 'codex-wrap-off' });
  } finally {
    if (prev === undefined) delete process.env.CTM_CODEX_NOTICE_CONTEXT_FRAGMENT;
    else process.env.CTM_CODEX_NOTICE_CONTEXT_FRAGMENT = prev;
  }
  assert.equal(pty[0].text, base, 'flag 0 restores the base bytes');
});

test('the worker-terminal backstop [CTM] notice is wrapped for a Codex lead and unchanged for Claude', async () => {
  const ctmBase = batchText([{ kind: 'terminal', text: 'Delegated worker w1 stopped (report ready).', title: 'x', line_state: 'report ready', worker_id: 'w1' }]);
  const codexPty = [];
  await createLocalSubmit(codexWrapServer({ [EM]: codexWrapSession('codex') }, codexPty), { stateDir: codexWrapTempDir() })({ sessionId: EM, text: ctmBase, clientMessageId: 'codex-wrap-ctm-codex' });
  assert.equal(codexPty[0].text, wrapCodexContextFragment(ctmBase), 'the [CTM] notice rides the same wrapped sink');
  const claudePty = [];
  await createLocalSubmit(codexWrapServer({ [EM]: codexWrapSession('claude') }, claudePty), { stateDir: codexWrapTempDir() })({ sessionId: EM, text: ctmBase, clientMessageId: 'codex-wrap-ctm-claude' });
  assert.equal(claudePty[0].text, ctmBase, 'a Claude lead gets the [CTM] notice unchanged');
});

// ── Follow-up (the lead's blocking question): HOW a wrapped Codex notice is confirmed ─────────
// Codex renders a contextual fragment with no TUI user bubble and writes NO `event_msg user_message`
// for it (codex-rs core/src/event_mapping.rs:114-117, stream_events_utils.rs:504), so the question was
// whether CTM can still tell that a WRAPPED notice landed. It can, exactly as the UNWRAPPED notice is
// confirmed today — the wrap changes no rung:
//   1. the fragment IS persisted in the rollout as a user-role `response_item`; CTM's codex parser
//      keeps that row verbatim because the provider-context denylist (lib/session-history.js:1231-1244)
//      does not name `codex_internal_context`, and classifies it `peer/ctm_program_delivery` — the SAME
//      bucket the unwrapped `[program …] N updates` row gets (packages/shared/conversation-provenance.js
//      matchCtmDeliveryEnvelope unwraps the exact `ctm_program` fragment). A `peer` row is a
//      `context_note`, so it is NOT a prompt-index row: `i.kind='user_prompt' AND i.provenance IN
//      ('human','')` (lib/session-prompt-index.js:198-201) excludes it, exactly as it excludes the
//      unwrapped notice. Delivery confirmation therefore does not lean on the index rung — and base did
//      not either;
//   2. the byte-marker rung reads only "did the terminal advance after Enter" — text-free
//      (lib/submission-ack.js:228-242);
//   3. the status-bus busy stamp, which is codex-specific (`textHasCodexBusyStatus`,
//      server/parts/03-complete-restore.js:240; the rung is lib/api/remote-sessions/parts/02-functions.js:484).
// The observer's durable matcher is still BYTE-driven, so it matches the wrapped bytes whenever a row
// IS an evidence source (the raw transcript tail — lib/remote-submission-durability.js:55-83). And if
// none fired, the row settles `needs_attention` — never `failed`, never re-typed: the queue-autosend
// feed re-drives ONLY `status='blocked'` rows whose reason is allowed (server/init/06.js:948), and the
// enter-retry writes a bare '\r' (02-functions.js:626).

const CODEX_ROLLOUT_TS = '2026-12-02T12:00:00.000Z';
/** A Codex rollout carrying `text` ONLY as a user-role `response_item` — no `event_msg user_message`
 * (the event Codex does not write for a contextual fragment) and no TUI echo. */
function codexWrapRollout(text) {
  return [
    JSON.stringify({ timestamp: CODEX_ROLLOUT_TS, type: 'session_meta', payload: { id: 'thread-codex-wrap', originator: 'codex-tui', cwd: '/tmp' } }),
    JSON.stringify({ timestamp: CODEX_ROLLOUT_TS, type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
    JSON.stringify({ timestamp: CODEX_ROLLOUT_TS, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }),
    JSON.stringify({ timestamp: CODEX_ROLLOUT_TS, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'on it' }] } }),
  ].join('\n') + '\n';
}

test('a wrapped Codex notice is KEPT as a context note and classifies exactly as its unwrapped form', () => {
  const provenance = require('@memda/shared/conversation-provenance');
  const { isOwnerPrompt } = require('../public/js/core/message-origin');
  const base = codexWrapBaseText();
  const wrapped = wrapCodexContextFragment(base);

  const rows = [];
  jsonlParser._parseJsonlIntoMessages(codexWrapRollout(wrapped), rows, {});
  const userRows = rows.filter((m) => m.role === 'user');
  assert.equal(userRows.length, 1, 'the fragment parses to exactly one role=user row');
  // The PARSER hands over the notice body — the wrapper is Codex's envelope, so
  // lib/session-history.js#codexMessageFromEntry reads it through the classifier's own unwrap, exactly
  // like the browser mirror and the Term/history renderer. The raw rollout line still carries the
  // wrapped bytes, so nothing is lost on disk or to a reader that works from the raw file.
  assert.equal(userRows[0].text, base, 'the row text is the notice body');
  assert.ok(codexWrapRollout(wrapped).includes(JSON.stringify(wrapped).slice(1, -1)), 'the raw rollout line still carries the wrapped bytes (JSON-escaped)');
  assert.ok(!userRows[0].text.includes('<codex_internal_context'), 'never the raw open marker');
  assert.equal(sessionHistory.classifyCodexUserText(wrapped), 'human_prompt', 'the denylist does not claim the fragment');
  assert.equal(sessionHistory.cleanCodexUserText(wrapped), wrapped, 'nothing is stripped from the notice');

  // The wrapped row is CTM's own delivery — `peer`, the SAME classification the unwrapped row
  // gets — so it stays a context note and never becomes the owner's prompt or a prompt-index row.
  assert.equal(userRows[0].provenance, 'peer', 'identical to the unwrapped form, not human/unknown_envelope');
  assert.equal(userRows[0].metadata.provenanceReason, 'ctm_program_delivery');
  const unwrappedRows = [];
  jsonlParser._parseJsonlIntoMessages(codexWrapRollout(base), unwrappedRows, {});
  const unwrappedUser = unwrappedRows.filter((m) => m.role === 'user');
  assert.equal(unwrappedUser.length, 1);
  assert.deepEqual(unwrappedUser.map((m) => [m.provenance, m.metadata.provenanceReason]),
    userRows.map((m) => [m.provenance, m.metadata.provenanceReason]),
    'wrapped and unwrapped parse to the same provenance pair (parity with base)');
  for (const [label, row] of [['wrapped', userRows[0]], ['unwrapped', unwrappedUser[0]]]) {
    const kind = provenance.userRowKind(row.provenance);
    assert.equal(kind, 'context_note', `${label}: not a user_prompt row`);
    assert.equal(kind === 'user_prompt' && (row.provenance === 'human' || row.provenance === ''),
      false, `${label}: never selected by the v2 prompt-index gate`);
    assert.equal(isOwnerPrompt({ kind, provenance: row.provenance, text: row.text }), false, `${label}: not an owner prompt`);
  }

  // The observer's durable matcher is byte-driven against the row the parser hands over — the notice
  // BODY. This is the only durable rung that can see the row, and it answers exactly as it does
  // for the UNWRAPPED rollout: the wrapped comparison matches through the substring rule, and so does a
  // comparison against the plain body (lib/remote-submission-observer.js#submissionTextMatches, the
  // `length >= 80` containment), which is why the wrap changes no confirmation rung.
  const min = Date.parse(CODEX_ROLLOUT_TS) - 60_000;
  const tail = submissionObserver.durablePromptEvidence({ sourceTailMessages: rows, submitted: wrapped, minTimestampMs: min });
  assert.equal(tail.matched, true, 'the raw transcript tail matches the WRAPPED bytes');
  assert.equal(tail.evidenceSource, 'transcript-tail');
  // The rung is byte-driven: a DIFFERENT notice never matches a row it is not in. (The other notice is a
  // whole different program line, so it is neither a substring of the row nor contains it.)
  const other = wrapCodexContextFragment('[program other] 1 update\n- lane 9 idle: waiting on the owner');
  assert.equal(submissionObserver.durablePromptEvidence({ sourceTailMessages: rows, submitted: other, minTimestampMs: min }).matched, false);
  // ...and an UNWRAPPED comparison still matches (the body IS the row now), so a caller comparing the
  // base text does not LOSE a confirmation the wrap makes possible.
  assert.equal(submissionObserver.durablePromptEvidence({ sourceTailMessages: rows, submitted: base, minTimestampMs: min }).matched, true);
});

test('the tail parse of a rollout keeps the multi-line notice — the wrapper on disk, the body in the row (isCodexRollout path)', () => {
  const base = codexWrapBaseText();
  const wrapped = wrapCodexContextFragment(base);
  assert.ok(wrapped.includes('\n'), 'the fragment is multi-line — the PTY path brackets-pastes it');
  const file = path.join(codexWrapTempDir(), 'rollout-codex-wrap.jsonl');
  fs.writeFileSync(file, codexWrapRollout(wrapped));
  const messages = [];
  jsonlParser._parseJsonlTailIntoMessages(file, fs.statSync(file).size, messages, { maxBytes: 2 * 1024 * 1024, isCodexRollout: true });
  const userRows = messages.filter((m) => m.role === 'user');
  assert.equal(userRows.length, 1, 'the tail read yields the wrapped row');
  assert.equal(userRows[0].text, base, 'the tail read hands over the notice body');
  assert.ok(fs.readFileSync(file, 'utf8').includes(JSON.stringify(wrapped).slice(1, -1)), 'the wrapped bytes are still what is on disk (JSON-escaped)');
});

test('the text-free rungs confirm a wrapped Codex notice, and the fallback never re-types it', () => {
  const wrapped = wrapCodexContextFragment(codexWrapBaseText());
  // A Codex post-Enter screen: the fragment is never echoed, so there is no prompt line and no progress line.
  const codexIdle = [{ text: '' }, { text: '› ' }, { text: '' }, { text: '  gpt-5.1-codex · /tmp/ws' }];
  const legacyDetail = submissionObserver.legacyPromptDetail(codexIdle, wrapped);
  assert.equal(legacyDetail.activePromptVisible, false, 'the notice is not "still at the prompt"');
  const markerAcceptance = submissionAck.markerEvidence({ sessionAlive: true, beforeMarker: 'M1', beforeEnterMarker: 'M1', markerNow: 'M2', promptStillVisible: false });
  assert.equal(markerAcceptance.accepted, true, 'the byte marker advanced after Enter — text-free');
  const acceptance = submissionAck.terminalTailAcceptance({ legacyDetail, markerAcceptance, elapsedMs: 2500, attempt: 1, submissionSource: 'program-events' });
  assert.equal(acceptance.status, 'accepted_by_terminal');
  // Worst case: no rung fires -> needs_attention, never `failed`, so nothing re-types the notice.
  assert.equal(submissionObserver.unconfirmedSubmissionResult({ promptStillVisible: false }).reason, 'no_acceptance_signal');

  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  relayStore.ensureRemoteRelaySchema(db);
  const reasons = ['session_input_in_flight', 'provider_not_ready', 'terminal_input_pty_unavailable'];
  relayStore.upsertRemoteSubmission(db, { messageId: 'codex-wrap-obs', sessionId: EM, messageType: 'session.send_message', status: 'observing', text: wrapped, result: { reason: 'waiting_for_confirmation' } });
  relayStore.upsertRemoteSubmission(db, { messageId: 'codex-wrap-needs', sessionId: EM, messageType: 'session.send_message', status: 'needs_attention', text: wrapped, result: { reason: 'no_acceptance_signal' } });
  assert.deepEqual(relayStore.listUndeliveredRetryableSubmissions(db, EM, { reasons }).map((r) => r.message_id), [],
    'neither an observing nor a needs_attention row is ever auto-driven -> no duplicate notice');
});

// --- the EM door's own queued answer -----------------------------------------------------------------
// Moved here from tests/program-ops.test.js (that file is at its line cap): the door is the same EM→lane
// `lane_message`, and the extra field is read through the router's own `idleVerdictOf`
// (lib/program/lane-delivery-status.js#withLeadStatus) — the very verdict this file's drain holds rows on,
// so both readings of one session live in one place. Fixtures are synthetic.

/** `world()` plus the EM's own membership row — the door checks its caller IS this program's EM. */
function emWorld() {
  const w = world();
  w.mutate('programMemberUpsert', { ctmSessionId: EM, programId: w.programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z' });
  return w;
}

/** The door's deps over this file's `world()`: store, a live liveness reader, and a status verdict. */
function messageDeps(w, router) {
  return { db: w.db, mutate: w.mutate, now: () => new Date(T0), laneLiveness: () => ({ state: 'live' }), router };
}

test('lane_message names the lead status when its verdict is readable and its turn is open', async () => {
  const w = emWorld();
  const deps = messageDeps(w, { idleVerdictOf: () => ({ status: 'running', reason: 'running:turn' }) });
  const sent = await laneMessage({ callerSessionId: EM, ticketId: w.ticketId, text: 'hi' }, deps);
  assert.deepEqual(sent.delivery, {
    state: 'queued',
    lead_status: { status: 'running', reason: 'running:turn' },
  }, 'the queued answer names the open turn');
});

test('a turnless verdict, no reader, or a faulty reader keeps the plain queued answer', async () => {
  const cases = [
    { name: 'idle verdict', router: { idleVerdictOf: () => ({ status: 'idle', reason: 'idle:tick' }) } },
    { name: 'background verdict', router: { idleVerdictOf: () => ({ status: 'running', reason: 'background:monitor' }) } },
    { name: 'no reader', router: {} },
    { name: 'faulty reader', router: { idleVerdictOf: () => { throw new Error('reader fault'); } } },
  ];
  for (const testCase of cases) {
    const w = emWorld();
    const sent = await laneMessage({ callerSessionId: EM, ticketId: w.ticketId, text: 'hi' }, messageDeps(w, testCase.router));
    assert.deepEqual(sent.delivery, { state: 'queued' }, `${testCase.name}: today's answer, unchanged`);
  }
});
