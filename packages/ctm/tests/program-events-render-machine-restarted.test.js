'use strict';

// @test-inputs: ../lib/program/events-render.js ../lib/program/progress-ledger.js ../lib/program/watchdog-wiring-steps.js

// The one-shot `machine_restarted` boot row is NOT a needs-EM report.
//
// The gap this file pins: lib/program/events-render.js#eventLineBody's `case 'program.ledger'` used to
// fall through to the `!needs.length` sentence for this row — "program ledger: no lane needs you" — which
// is a flat lie about a restart that resumed, adopted or lost lanes. Rendered truthfully, the ONE line
// names the boot's own cause (`started_because.kind`, lib/program/progress-ledger.js#machineRestartedPayload)
// and every lane's own state word (`resumed | adopted | gone`, BOOT_LANE_STATES), clipped to the same
// LINE_BODY_MAX budget as every sibling ledger line.
//
// Adds the BOX's display name: `machineRestartedPayload` accepts `machine` and the line
// reads `CTM on <box> restarted`, falling back to "this machine" when the producer resolved none. The
// producer wiring (lib/program/watchdog-wiring-steps.js#machineRestartedRowFor) is a separate one-line
// change; the producer-integration case below is written to pass either way.
//
// Tier: unit, PURE — `eventLine` over plain payload objects. No store, no port, no clock.

const assert = require('node:assert/strict');
const test = require('node:test');

const { eventLine, LINE_BODY_MAX } = require('../lib/program/events-render');
const { machineRestartedPayload } = require('../lib/program/progress-ledger');
const { machineRestartedRowFor } = require('../lib/program/watchdog-wiring-steps');

test('a machine_restarted row names the boot cause and every lane\'s own state, never "no lane needs you"', () => {
  const payload = machineRestartedPayload({
    startedBecause: { kind: 'crash', restartId: 'r_9' },
    at: '2026-12-05T12:00:00.000Z',
    lanes: [
      { ticket_id: 'lane_1', slug: 'lane-one', state: 'resumed' },
      { ticket_id: 'lane_2', slug: 'lane-two', state: 'adopted' },
      { ticket_id: 'lane_3', slug: 'lane-three', state: 'gone' },
    ],
  });
  assert.equal(payload.reason, 'machine_restarted', 'the producer really writes the reason this branch keys on');

  const line = eventLine({ kind: 'program.ledger', payload });
  assert.equal(line,
    'program ledger: CTM on this machine restarted (crash): lane-one resumed, lane-two adopted, lane-three gone');
  assert.ok(!line.includes('no lane needs you'), 'never the empty-ledger sentence');
  assert.ok(line.length <= LINE_BODY_MAX, 'the line fits the one-line budget');
});

// The row gains the BOX's display name, so the EM reads WHICH machine came back instead
// of the anonymous "this machine". Absent (`machine` not passed) is the fallback the existing cases
// above already pin. A fake name, never a real host name.
test('a payload carrying `machine` renders the box name; an absent one stays "this machine"', () => {
  const named = machineRestartedPayload({
    startedBecause: { kind: 'crash' },
    at: '2026-12-05T12:00:00.000Z',
    machine: 'box-a',
    lanes: [{ ticket_id: 'lane_1', slug: 'lane-one', state: 'resumed' }],
  });
  assert.equal(named.machine, 'box-a', 'the payload carries the box name');
  assert.equal(eventLine({ kind: 'program.ledger', payload: named }),
    'program ledger: CTM on box-a restarted (crash): lane-one resumed');

  // Absent and empty both fall back — an unnamed box is never rendered as a blank name.
  const absent = machineRestartedPayload({ startedBecause: { kind: 'crash' }, at: '2026-12-05T12:00:00.000Z', lanes: [] });
  assert.equal('machine' in absent, false, 'an unknown box omits the field (payload stays byte-compatible)');
  assert.equal(eventLine({ kind: 'program.ledger', payload: absent }), 'program ledger: CTM on this machine restarted (crash)');
  assert.equal(eventLine({ kind: 'program.ledger', payload: { ...named, machine: '' } }),
    'program ledger: CTM on this machine restarted (crash): lane-one resumed', 'a blank name falls back too');
});

test('a missing/foreign cause reads `unknown` — the payload\'s own default, never an empty paren', () => {
  const bare = machineRestartedPayload({
    at: '2026-12-05T12:00:00.000Z', lanes: [{ ticket_id: 'lane_1', slug: 'lane-one', state: 'resumed' }],
  });
  assert.equal(bare.started_because.kind, 'unknown', 'no startedBecause -> `unknown`');
  const line = eventLine({ kind: 'program.ledger', payload: bare });
  assert.equal(line, 'program ledger: CTM on this machine restarted (unknown): lane-one resumed');
  assert.ok(!line.includes('()'), 'never an empty cause parenthetical');
});

test('a restart with no lanes still names the cause (never a dangling colon)', () => {
  const payload = machineRestartedPayload({ startedBecause: { kind: 'planned' }, at: '2026-12-05T12:00:00.000Z' });
  assert.equal(payload.lanes.length, 0, 'the producer wrote no lanes');
  assert.equal(eventLine({ kind: 'program.ledger', payload }),
    'program ledger: CTM on this machine restarted (planned)');
});

test('a long restart is clipped to LINE_BODY_MAX, keeping the cause and the first lanes', () => {
  const payload = machineRestartedPayload({
    startedBecause: { kind: 'manager_restart' },
    at: '2026-12-05T12:00:00.000Z',
    lanes: Array.from({ length: 60 }, (_, index) => ({
      ticket_id: `lane_${index}`, slug: `lane-with-a-rather-long-name-${index}`, state: 'resumed',
    })),
  });
  const line = eventLine({ kind: 'program.ledger', payload });
  assert.ok(line.length <= LINE_BODY_MAX, `clipped to ${LINE_BODY_MAX}, got ${line.length}`);
  assert.match(line, /^program ledger: CTM on this machine restarted \(manager_restart\): lane-with-a-rather-long-name-0 resumed/,
    'the cause and the first lanes survive the clip');
});

test('the renderer reads the PRODUCER\'s exact field names (row -> enqueue -> render)', async () => {
  let enqueued = null;
  const id = await machineRestartedRowFor(
    { id: 'prg-1', em_ctm_session_id: 'sess-em' },
    {
      listLanes: () => [
        { ticketId: 'lane_1', slug: 'lane-one', ended: null, machineId: '' },
        { ticketId: 'lane_2', slug: 'lane-two', ended: null, machineId: '' },
      ],
      machineId: () => 'box-a',
      bootCause: () => ({ kind: 'manager_restart' }),
      cappedLanes: () => ['lane_2'],
      router: { enqueue: async (event) => { enqueued = event; return 5; } },
      at: 1_766_000_000_000,
    },
  );
  assert.equal(id, 5, 'the row was enqueued');
  assert.equal(enqueued.kind, 'program.ledger');
  // The lane past the cap is `gone`; the other is `resumed`. The renderer names both, off the
  // payload the producer actually wrote (its `started_because`/`lanes[].slug`/`lanes[].state`).
  // The box token is tolerant of the producer's one-line wiring — a producer that passes
  // `machine` renders that name, and one that does not renders "this machine"; both must not disturb
  // the cause/lane fields asserted here. The exact box-name rendering is pinned in the box-name test above.
  assert.match(eventLine(enqueued),
    /^program ledger: CTM on .+ restarted \(manager_restart\): lane-one resumed, lane-two gone$/);
});
