'use strict';

// @test-inputs: ../lib/program/events-render.js ../lib/program/delivery-class.js ../lib/program/ledger-repeat.js ../lib/program/events.js ../lib/storage/program-store.js

// The ledger line and
// the batch footer. A tick whose needs-EM facts were already pushed writes `needs_em_known`, and the
// line has to say the fact is unchanged ("already told") while still naming WHO and WHY — otherwise
// the EM cannot tell a ride from a fresh wake. The footer stops sending the EM to the board on every
// batch: the sentence names the action.

// The
// rendered `lane_ready_open` alert. The watchdog's nudge is useless if the EM cannot read it, so
// the sentence the EM gets names the lane, the time its newest report landed, and BOTH choices —
// end it (`memda_program_lane_end`, which closes the session) or give it its next task.
//
// Tier: unit. Mostly PURE — `eventLine` over a plain payload object. The drain legs at the
// foot of the file add ONE in-memory `better-sqlite3` world (no port, no child process) so the drain's
// own settle path is exercised, not just the renderer.
//
// The sibling `idle_done` sentence is pinned in tests/program-watchdog-lane-close.test.js,
// beside the step that sends it; this file covers the render itself, which is where the text is.

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const Database = require('better-sqlite3');

const { eventLine, footerFor, buildPrompt, renderableRows, NEXT_ACTION, LINE_BODY_MAX, EVENT_KINDS, NEXT_ACTION_KINDS, wrapCodexContextFragment, CODEX_NOTICE_SOURCE } = require('../lib/program/events-render');
const { quietRepeat } = require('../lib/program/ledger-repeat');
const { createEventRouter } = require('../lib/program/events');
const { createProgramStore } = require('../lib/storage/program-store');
const { verdictFor } = require('../lib/program/delivery-class');

/** The ready-open sentence the renderer must emit, in one line. */
const READY_OPEN_SENTENCE = 'lane lane-one reported ready at 12:34Z and has had no new task since. '
  + 'End it with memda_program_lane_end (closes its session; lane_resume reopens it with full history) '
  + 'or give it its next task.';

test('a lane_ready_open alert renders the sentence, verbatim, in one line', () => {
  const line = eventLine({
    kind: 'watchdog.alert',
    payload: { type: 'lane_ready_open', lane: 'lane-one', ticket_id: 'tk-1', report_at: '2020-01-01T12:34:56.000Z' },
  });

  assert.equal(line, `watchdog: ${READY_OPEN_SENTENCE}`, 'the rendered line is the doc\'s sentence, nothing more');
  assert.match(line, /lane lane-one/, 'names the lane');
  assert.match(line, /at 12:34Z/, 'names the report time as HH:MMZ');
  assert.match(line, /memda_program_lane_end/, 'names the door that ends the lane');
  assert.match(line, /closes its session/, 'says the end closes the session');
  assert.match(line, /lane_resume reopens it with full history/, 'says the resume brings the history back');
  assert.match(line, /or give it its next task/, 'names the other choice');
  assert.ok(line.length <= LINE_BODY_MAX, 'the sentence fits the one-line budget');
});

test('an unparsable report_at drops the time rather than rendering an empty one', () => {
  const line = eventLine({
    kind: 'watchdog.alert',
    payload: { type: 'lane_ready_open', lane: 'lane-one', ticket_id: 'tk-1' },
  });

  assert.equal(line, `watchdog: ${READY_OPEN_SENTENCE.replace(' at 12:34Z', '')}`);
  assert.ok(!line.includes('at Z'), 'never a bare "at Z"');
});

// --- The needs_em ledger line -------------------------------------------

const LEDGER_LANES = [
  { ticket_id: 'lane_1', slug: 'lane-one', needs_em: true, reason: 'unverified_ready' },
  { ticket_id: 'lane_2', slug: 'lane-two', needs_em: true, reason: 'silent' },
  { ticket_id: 'lane_3', slug: 'lane-three', needs_em: false, reason: null },
];

test('a needs_em ledger payload reads "N lane(s) need you", one part per lane, quiet lanes omitted', () => {
  const line = eventLine({
    kind: 'program.ledger',
    payload: { reason: 'needs_em', lanes: LEDGER_LANES },
  });

  assert.equal(line, 'program ledger: 2 lane(s) need you — lane-one — unverified_ready; lane-two — silent');
  assert.ok(!line.includes('lane-three'), 'a lane that does not need the EM is not named');
  assert.ok(line.length <= LINE_BODY_MAX, 'still one line');
});

test('a needs_em_known payload says "already told" and still names who and why', () => {
  const line = eventLine({
    kind: 'program.ledger',
    payload: { reason: 'needs_em_known', lanes: LEDGER_LANES },
  });

  assert.equal(line,
    'program ledger: 2 lane(s) still need you (already told) — lane-one — unverified_ready; lane-two — silent');
  assert.match(line, /\(already told\)/, 'the ride is legible as one');
  assert.match(line, /lane-one — unverified_ready/, 'the reader is never made to open the board for the detail');
  assert.ok(line.length <= LINE_BODY_MAX);
  // The quiet tick is unchanged: the (already told) wording belongs to needs_em_known only.
  assert.equal(eventLine({ kind: 'program.ledger', payload: { reason: 'quiet', lanes: [{ ticket_id: 'lane_3', slug: 'lane-three', needs_em: false }] } }),
    'program ledger: no lane needs you (1 open lane(s) checked, none waiting on you)');
  assert.equal(eventLine({ kind: 'program.ledger', payload: { reason: 'quiet', lanes: [] } }),
    'program ledger: no lane needs you (0 open lane(s) checked, none waiting on you)');
});

test('the lane-batch footer names the action, not a board read', () => {
  assert.equal(NEXT_ACTION, 'Next: act on the lane(s) above; open program_board only if a line does not say enough.');
  const batch = [
    { kind: 'lane.message', payload: { slug: 'lane-one', text: 'run the gate' } },
    { kind: 'program.ledger', payload: { reason: 'needs_em_known', lanes: LEDGER_LANES } },
  ];
  assert.deepEqual(footerFor(batch), [NEXT_ACTION], 'ONE sentence, and it is the next-action sentence');
  assert.ok(NEXT_ACTION.includes('act on the lane(s) above'), 'names the action');
  assert.ok(!NEXT_ACTION.includes('for detail'), 'the earlier sentence sent the EM to the board for detail');
  // The neighbouring footer rules are untouched (NEXT_ACTION_KINDS gained nothing).
  assert.deepEqual(footerFor([{ kind: 'program.notice', payload: {} }]), [], 'a notice batch still adds no footer');
});

// ── The lead-policy cell move the routing fold posts ────────────────────────
// The lead-policy CELL MOVE the routing fold posts. INFORMATION ONLY — nothing waits on it — so its one
// line states the move and its arithmetic and closes by saying there is nothing to do, and the kind is
// classed `ride` (never action-required) so it never wakes the EM for a turn it does not have.

// The pair key, built by hashing names — never a hex literal beside a `*Key` name.
const CELL_PAIR = `p_${createHash('sha256').update('bugfix\u0000recipe').digest('hex').slice(0, 12)}`;
const CELL_MOVE = Object.freeze({
  cell: 'bugfix/recipe/ordinary', pair_key: CELL_PAIR, n: 17, bad: 0, bound: 0.19, b: 0.2, from: 'probation', to: 'calibrated',
});

test('a lead_policy.cell_move renders one info line and is classed info-only, never a wake', () => {
  const line = eventLine({ kind: 'lead_policy.cell_move', payload: CELL_MOVE });

  assert.equal(line,
    `Lead policy: bugfix/recipe/ordinary on pair ${CELL_PAIR} moved probation → calibrated `
    + '(n=17, bad=0, bound=0.19 vs break-even 0.2). Info only; nothing to do.');
  assert.ok(line.length <= LINE_BODY_MAX, 'one line, inside the budget');

  // The kind is a real EVENT_KIND and is INFO-ONLY: it is not an action-required kind, so a batch of
  // them adds no board footer.
  assert.ok(EVENT_KINDS.includes('lead_policy.cell_move'), 'named as a real event kind');
  assert.ok(!NEXT_ACTION_KINDS.includes('lead_policy.cell_move'), 'never an action-required kind');
  assert.deepEqual(footerFor([{ kind: 'lead_policy.cell_move', payload: CELL_MOVE }]), [], 'adds no footer');

  // The delivery class says RIDE, so the notice is read on the EM's next program call, never a turn.
  assert.equal(verdictFor('lead_policy.cell_move', CELL_MOVE), 'ride');
});

// ── The EM message carries the ROI numbers ──────────────────
// The fold now rides its cost math on the move payload; the renderer appends ONE ROI sentence (and only
// when the numbers are present), and a demotion the ROI bar drove says "demoted on cost".

test('a cell move carrying the fold’s ROI fields renders the ROI sentence', () => {
  const payload = {
    ...CELL_MOVE, econ_mean: 1.4, strong_baseline: 2.54, baseline_source: 'estimate',
    savings_per_lane: 1.14, b: 0.3293, b_source: 'estimate', reasons: ['promote'],
  };
  const line = eventLine({ kind: 'lead_policy.cell_move', payload });

  // The exact rendered sentence (a promotion is never "on cost").
  assert.match(line, /ROI: economy \$1\.40\/lane vs strong \$2\.54 \(estimate\), saves \$1\.14\/lane\./);
  assert.ok(!line.includes('on cost'), 'a promotion is not a cost move');
  assert.ok(line.length <= LINE_BODY_MAX, 'still one line, inside the budget');
});

test('a demotion the ROI bar drove says "demoted on cost"', () => {
  const payload = {
    ...CELL_MOVE, from: 'calibrated', to: 'demoted', n: 5, bad: 0, bound: 0, b: 0,
    econ_mean: 3.0, strong_baseline: 2.54, baseline_source: 'estimate', savings_per_lane: -0.46, reasons: ['roi'],
  };
  const line = eventLine({ kind: 'lead_policy.cell_move', payload });

  assert.match(line, /moved calibrated → demoted on cost/);
  // A negative saving is stated as a cost, never as "saves $-0.46".
  assert.match(line, /, costs \$0\.46\/lane more\./);
});

test('a move with no ROI fields renders exactly as before (no ROI sentence)', () => {
  const line = eventLine({ kind: 'lead_policy.cell_move', payload: CELL_MOVE });
  assert.ok(!line.includes('ROI:'), 'an older producer (or a manual post) appends nothing');
  assert.ok(!line.includes('on cost'), 'no reasons ⇒ no cost wording');
  // A partial payload (a mean but no baseline) also renders nothing — the sentence needs both numbers.
  const partial = eventLine({ kind: 'lead_policy.cell_move', payload: { ...CELL_MOVE, econ_mean: 1.4 } });
  assert.ok(!partial.includes('ROI:'), 'half a reading is not printed');
});


// ── The EM's one `lane.landing` line ───────────────────
// The EM's ONE `lane.landing` line: what landed, what it brought, and whether the TL has reported since
// it submitted. PURE — `eventLine` over the payload the producer builds.

test('a landed lane renders "lane <slug> landed job <id>", the commit, docs, code count and last report', () => {
  const line = eventLine({
    kind: 'lane.landing',
    payload: {
      ticket_id: 'tk-1', slug: 'example-lane', job_id: 'job-example-1', state: 'landed',
      commit: 'examplecommit1', reason: null,
      what: { docs: ['pkg/docs/x.html'], code_count: 3 },
      last_report: { state: 'ready', at: '2020-01-01T00:06:00.000Z', summary: 'design doc committed' },
      reported_since_submit: true, source: 'landing_view',
    },
  }, { nowMs: Date.parse('2020-01-01T00:10:00.000Z') });

  assert.match(line, /^lane example-lane landed job job-example-1/, 'the opening line');
  assert.match(line, /\(commit examplecommit1\)/, 'names the commit');
  assert.match(line, /doc pkg\/docs\/x\.html/, 'names the doc path');
  assert.match(line, /3 code files/, 'names the code count');
  assert.match(line, /last report ready 4 min ago/, 'names the report state and its age');
  assert.match(line, /"design doc committed"/, 'quotes the report summary');
  assert.ok(!line.includes('no report from the TL'), 'a report since the submit means no complaint');
  assert.ok(line.length <= LINE_BODY_MAX, 'one line, inside the budget');
  assert.ok(EVENT_KINDS.includes('lane.landing'), 'the kind is a real EVENT_KIND');
});

test('a failed job renders "landing job <id> failed: <reason>" and names the inspection door', () => {
  const line = eventLine({
    kind: 'lane.landing',
    payload: {
      slug: 'lane-one', job_id: 'job-7', state: 'failed', commit: null, reason: 'gate-failed: 2 red',
      what: null, last_report: null, reported_since_submit: false, source: 'landing_view',
    },
  });

  assert.match(line, /^lane lane-one landing job job-7 failed: gate-failed: 2 red/, 'the failed form');
  assert.match(line, /— next: land inspect job-7/, 'the one action');
  assert.match(line, /no report from the TL since it submitted/, 'and the report complaint');
});

test('no report since submit appends exactly "; no report from the TL since it submitted"', () => {
  const line = eventLine({
    kind: 'lane.landing',
    payload: {
      slug: 'lane-one', ticket_id: 'tk-1', job_id: 'job-1', state: 'landed', commit: null,
      what: null, last_report: null, reported_since_submit: false, source: 'landing_view',
    },
  });
  assert.equal(line, 'lane lane-one landed job job-1; no report from the TL since it submitted');
});

test('a report with no parsable age still prints, just without an age', () => {
  const line = eventLine({
    kind: 'lane.landing',
    payload: {
      slug: 'lane-one', job_id: 'job-1', state: 'landed', commit: null, what: null,
      last_report: { state: 'blocked', at: null, summary: 'waiting on the owner' },
      reported_since_submit: true, source: 'landing_view',
    },
  });
  assert.match(line, /last report blocked — "waiting on the owner"/);
  assert.ok(!line.includes('NaN'), 'never a NaN age');
});
// ── stop re-sending an unchanged "no lane needs you" ledger line ─────
// The producer writes ONE `program.ledger` row per program per 15-min tick, and a `quiet` row is a RIDE
// that renders on the target's NEXT delivery — so the IDENTICAL line
// `- program ledger: no lane needs you (N open lane(s) checked, none waiting on you)` was re-sent again
// and again on the target's next delivery. The
// producer labels a quiet row that repeats its own previous tick `changed:false` (quietRepeat), and the
// renderer/drain drop such a row (renderableRows) — while still settling every claimed row `delivered`.

test('quietRepeat — a quiet tick repeating its own previous row is the ONLY repeat', () => {
  const prev = { reason: 'quiet', lanes: [{ ticket_id: 'lane_2' }, { ticket_id: 'lane_1' }] };
  const next = { reason: 'quiet', lanes: [{ ticket_id: 'lane_1' }, { ticket_id: 'lane_2' }] };
  assert.equal(quietRepeat(prev, next), true, 'the same open-lane set, in any order');
  assert.equal(quietRepeat(prev, { reason: 'quiet', lanes: [{ ticket_id: 'lane_2' }] }), false, 'a lane left the program');
  assert.equal(quietRepeat(prev, { reason: 'quiet', lanes: [...prev.lanes, { ticket_id: 'lane_3' }] }), false, 'a lane joined');
  assert.equal(quietRepeat({ reason: 'needs_em', lanes: prev.lanes }, next), false, 'the previous row was a wake');
  assert.equal(quietRepeat({ reason: 'needs_em_known', lanes: prev.lanes }, next), false, '…or a known-wake ride');
  assert.equal(quietRepeat(null, next), false, 'no previous row at all');
  assert.equal(quietRepeat(undefined, next), false, 'no previous row at all (undefined)');
  assert.equal(quietRepeat('nonsense', next), false, 'an unparsable previous row is not a repeat');
});

test('quietRepeat — a moved usage-limit part is NOT a repeat', () => {
  const withLimit = (resets) => ({
    reason: 'quiet',
    lanes: [
      { ticket_id: 'lane_1' },
      { ticket_id: 'lane_9', reason: 'lane_usage_limit', provider_id: 'anthropic', limit_kind: 'weekly', resets_at: resets },
    ],
  });
  assert.equal(quietRepeat(withLimit('2020-01-01T00:00:00.000Z'), withLimit('2020-01-01T00:00:00.000Z')), true, 'same open lanes + same limit part');
  assert.equal(quietRepeat(withLimit('2020-01-01T00:00:00.000Z'), withLimit('2020-01-03T00:00:00.000Z')), false, 'the reset moved');
  assert.equal(quietRepeat({ reason: 'quiet', lanes: [{ ticket_id: 'lane_1' }] }, withLimit('2020-01-01T00:00:00.000Z')), false, 'a limit lane appeared beside the same lanes');
});

test('renderableRows suppresses ONLY a quiet ledger row', () => {
  const ledger = (id, programId, payload) => ({ id, programId, kind: 'program.ledger', payload });
  const rows = [
    ledger(1, 'p', { reason: 'quiet', changed: false, lanes: [] }), // (b) an unchanged repeat
    ledger(2, 'p', { reason: 'quiet', changed: true, lanes: [] }), // p's newest ledger row
    ledger(3, 'q', { reason: 'quiet', changed: true, lanes: [] }), // superseded by id 4
    ledger(4, 'q', { reason: 'needs_em', lanes: [{ ticket_id: 't1', needs_em: true }] }),
    ledger(5, 'r', { reason: 'needs_em_known', lanes: [] }),
    { id: 6, programId: 'r', kind: 'lane.stage', payload: { slug: 'lane-one', stage: 'person' } },
    { id: 7, programId: 'r', kind: 'lead_policy.cell_move', payload: CELL_MOVE },
  ];
  assert.deepEqual(renderableRows(rows).map((row) => row.id), [2, 4, 5, 6, 7],
    'the newest quiet row per program; needs_em / needs_em_known / every other kind kept');
  // Two programs keep two rows: supersession is PER PROGRAM, never across the batch.
  assert.deepEqual(renderableRows([ledger(8, 'p', { reason: 'quiet', changed: true, lanes: [] }), ledger(9, 'z', { reason: 'quiet', changed: true, lanes: [] })]).map((r) => r.id), [8, 9]);
  // A quiet row the producer marked changed:false is dropped even when it is the program's newest.
  assert.deepEqual(renderableRows([ledger(10, 'p', { reason: 'quiet', changed: false, lanes: [] })]).map((r) => r.id), []);
  // A changed:false row never supersedes: the batch's only changed copy of the line still renders.
  assert.deepEqual(renderableRows([ledger(11, 'p', { reason: 'quiet', changed: true, lanes: [] }), ledger(12, 'p', { reason: 'quiet', changed: false, lanes: [] })]).map((r) => r.id), [11]);
});

test('buildPrompt — a suppressed ledger row is not a line, and the header counts rendered lines', () => {
  const text = buildPrompt({
    programLabel: 'prog-one',
    events: [
      { id: 1, programId: 'prog-one', kind: 'program.ledger', payload: { reason: 'quiet', changed: false, lanes: [{ ticket_id: 't1', needs_em: false }] } },
      { id: 2, programId: 'prog-one', kind: 'lane.stage', payload: { slug: 'lane-one', stage: 'person' } },
    ],
  });
  assert.equal(text.split('\n')[0], '[program prog-one] 1 update', 'the header counts the ONE rendered line');
  assert.ok(!text.includes('no lane needs you'), 'the unchanged quiet line is not re-sent');
  assert.ok(text.includes('lane lane-one: person'), 'the lane line is byte-for-byte what it was');
});

test('buildPrompt — three quiet ledger rows render only the newest', () => {
  const quiet = (id, tickets) => ({
    id, programId: 'prog-one', kind: 'program.ledger',
    payload: { reason: 'quiet', changed: true, lanes: tickets.map((t) => ({ ticket_id: t, needs_em: false })) },
  });
  const text = buildPrompt({ programLabel: 'prog-one', events: [quiet(10, ['t1']), quiet(11, ['t1', 't2']), quiet(12, ['t1', 't2', 't3'])] });
  assert.equal(text.split('\n')[0], '[program prog-one] 1 update');
  assert.equal((text.match(/no lane needs you/g) || []).length, 1, 'the line appears exactly once');
  assert.ok(text.includes('(3 open lane(s) checked'), 'and it is the NEWEST snapshot (3 lanes, not 1)');
});

test('buildPrompt — a needs_em ledger row is never suppressed, and supersedes an older quiet row', () => {
  const text = buildPrompt({
    programLabel: 'prog-one',
    events: [
      { id: 1, programId: 'prog-one', kind: 'program.ledger', payload: { reason: 'quiet', changed: true, lanes: [] } },
      { id: 2, programId: 'prog-one', kind: 'program.ledger', payload: { reason: 'needs_em', lanes: LEDGER_LANES } },
    ],
  });
  assert.equal(text.split('\n')[0], '[program prog-one] 1 update');
  assert.ok(text.includes('2 lane(s) need you'), 'the wake is rendered');
  assert.ok(!text.includes('no lane needs you'), 'the older quiet snapshot is superseded by the newer ledger row');
  // A needs_em_known row renders too (a ride the EM still has to read).
  const known = buildPrompt({ programLabel: 'prog-one', events: [{ id: 3, programId: 'prog-one', kind: 'program.ledger', payload: { reason: 'needs_em_known', lanes: LEDGER_LANES } }] });
  assert.ok(known.includes('still need you (already told)'), 'the known-wake line is unchanged');
});

test('buildPrompt — a delivery of only suppressed rows yields NO text', () => {
  const text = buildPrompt({
    programLabel: 'prog-one',
    events: [{ id: 1, programId: 'prog-one', kind: 'program.ledger', payload: { reason: 'quiet', changed: false, lanes: [] } }],
  });
  assert.equal(text, '', 'no "[program prog-one] 0 updates" and no line at all');
});

// ── the DRAIN still settles a suppressed row `delivered` ─────────────

/** One program whose EM is `sess-em`, plus a recording `submit` — the drain harness in miniature. */
function quietDrainWorld() {
  const db = new Database(':memory:');
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
    createdAt: '2020-01-01T00:00:00.000Z',
  }).id;
  const calls = [];
  const router = createEventRouter({
    store: mutate, db, now: () => 1_000_000, sessionAlive: () => true, isIdle: () => true,
    env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' },
    submit: async (args) => { calls.push(args); return { ok: true }; },
  });
  return { db, mutate, programId, router, calls };
}

test('the drain: an all-suppressed delivery types NOTHING and still settles delivered', async () => {
  const w = quietDrainWorld();
  try {
    const { id } = w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: 'sess-em', kind: 'program.ledger',
      payloadJson: JSON.stringify({ reason: 'quiet', changed: false, lanes: [{ ticket_id: 't1', needs_em: false, slug: 'lane-one' }] }),
      nextRetryAtMs: 0, createdAtMs: 1_000_000,
    });
    const summary = await w.router.drainOnce({ owner: 'a' });
    assert.equal(w.calls.length, 0, 'no prompt is typed into the EM');
    assert.equal(summary.delivered, 1, 'the row is counted delivered');
    assert.equal(w.db.prepare('SELECT state FROM program_events WHERE id = ?').get(id).state, 'delivered',
      'settled delivered, never left pending — so it is never redelivered');
  } finally {
    w.db.close();
  }
});

test('the drain: a quiet row that CHANGED still renders exactly one line', async () => {
  const w = quietDrainWorld();
  try {
    w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: 'sess-em', kind: 'program.ledger',
      payloadJson: JSON.stringify({ reason: 'quiet', changed: true, lanes: [{ ticket_id: 't1', needs_em: false, slug: 'lane-one' }] }),
      nextRetryAtMs: 0, createdAtMs: 1_000_000,
    });
    const summary = await w.router.drainOnce({ owner: 'a' });
    assert.equal(w.calls.length, 1, 'one prompt');
    assert.equal(w.calls[0].text, [
      '[program Program One] 1 update',
      '- program ledger: no lane needs you (1 open lane(s) checked, none waiting on you)',
      NEXT_ACTION,
    ].join('\n'), 'the unchanged quiet line is byte-for-byte what it was');
    assert.equal(summary.delivered, 1);
  } finally {
    w.db.close();
  }
});


// ── The promotion notice ─────────────────
// The promotion notice: the session's own record that the owner's standing consent made it an EM
// (`program.promoted`), or that it adopted the lane it drove (`program.auto_adopted`). INFORMATION
// ONLY — one line naming the ruling and every adopted lane — so the EM reads it on its next program
// call, never as a wake. PURE render, then the general drain rendering it without choking.

test('program.promoted renders the ruling line and names every adopted lane', () => {
  const line = eventLine({
    kind: 'program.promoted',
    payload: { program_label: 'prog-one', ruling: { id: 'rul_test01' }, adopted_lanes: ['lane-a', 'lane-b'] },
  });
  assert.equal(line, 'prog-one: this session was made the EM (owner ruling rul_test01); adopted: lane-a, lane-b');
  assert.ok(line.length <= LINE_BODY_MAX, 'one line, inside the budget');
  assert.ok(EVENT_KINDS.includes('program.promoted'), 'named as a real event kind');
  assert.ok(!NEXT_ACTION_KINDS.includes('program.promoted'), 'never an action-required kind');
  assert.deepEqual(footerFor([{ kind: 'program.promoted', payload: {} }]), [], 'a promotion batch adds no footer');
});

test('no lanes renders "none", the ruling id falls back to the owner-ruling module, and a title stands in for a label', () => {
  // The bare fallbacks: no label/title/program_id ⇒ the literal 'program'; no payload.ruling ⇒ the ONE
  // module that owns the ruling id (session-promotion.js#RULING), never a second literal.
  assert.equal(eventLine({ kind: 'program.auto_adopted', payload: {} }),
    'program: this session was made the EM (owner ruling promotion_default); adopted: none');
  assert.match(eventLine({ kind: 'program.promoted', payload: { program_title: 'Program One' } }), /^Program One: /);
  assert.match(eventLine({ kind: 'program.auto_adopted', payload: { program_id: 'prg_abc' } }), /^prg_abc: /);
  assert.ok(EVENT_KINDS.includes('program.auto_adopted'), 'the adopted kind is a real event kind too');
});

test('the general drain renders a program.promoted row and settles it delivered', async () => {
  const w = quietDrainWorld();
  try {
    w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: 'sess-em', kind: 'program.promoted',
      payloadJson: JSON.stringify({ program_label: 'Program One', ruling: { id: 'rul_test01' }, adopted_lanes: ['lane-a'] }),
      nextRetryAtMs: 0, createdAtMs: 1_000_000,
    });
    const summary = await w.router.drainOnce({ owner: 'a' });
    assert.equal(w.calls.length, 1, 'one prompt');
    assert.equal(w.calls[0].text, [
      '[program Program One] 1 update',
      '- Program One: this session was made the EM (owner ruling rul_test01); adopted: lane-a',
    ].join('\n'), 'the general drain renders the promotion line without choking');
    assert.equal(summary.delivered, 1);
  } finally {
    w.db.close();
  }
});

// The wrapped
// notice is the Codex contextual fragment `<codex_internal_context source="ctm_program">…</codex_internal_context>`
// — the exact bytes Codex's `InternalModelContextFragment::body` renders (` source="{source}">\n{body}\n`
// under the `<codex_internal_context` start marker, context/internal_model_context.rs:10-14,118-121)
// and the shape `matches_text` classifies as hidden runtime context (so remote compaction drops it).
test('wrapCodexContextFragment wraps a notice whole, in the exact Codex marker shape', () => {
  const base = buildPrompt({
    programLabel: 'prog-one',
    events: [{ id: 1, kind: 'lane.message', payload: { message: 'run the gate' } }],
    nowMs: 1_000_000_000_000,
  });
  const open = `<codex_internal_context source="${CODEX_NOTICE_SOURCE}">`;
  const wrapped = wrapCodexContextFragment(base);
  assert.equal(wrapped, `${open}\n${base.trim()}\n</codex_internal_context>`, 'exactly the fragment bytes');
  assert.ok(wrapped.trim().startsWith(open), 'trims to the open marker first');
  assert.ok(wrapped.trim().endsWith('</codex_internal_context>'), 'trims to the close marker last');
  assert.equal(CODEX_NOTICE_SOURCE, 'ctm_program', 'the source Codex\'s is_valid_source accepts ([a-z][a-z0-9_]*)');
});
