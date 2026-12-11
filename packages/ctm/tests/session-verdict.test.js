'use strict';

// @test-inputs: ../lib/session-verdict.js ../lib/program/events-wiring.js ../lib/program/lane-silence.js

// Test plan "Verdict table": `verdictIsTurnless` is the ONE "no turn is running" predicate,
// moved verbatim out of lib/stop-compact.js. The table below is the whole verdict surface the drain's
// busy gate must answer; the composite `createLocalIdle` adds the CTM_LANE_SILENCE `waiting:interrupted`
// exception (the delivery-side reader), which `stop-compact` never had.
//
// Tier: unit — a fake server state, no port, no PTY, no child process, no db. The flag is read per call
// and set/restored inside the test body (never at module scope; env-mutation-lint).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { verdictIsTurnless } = require('../lib/session-verdict');
const { createLocalIdle } = require('../lib/program/events-wiring');

const SESSION_ID = 'sess-invented';

/** A fake server state: one session whose fixed verdict `_statusLedgerVerdict` answers. */
function SWith(verdict, { hasSession = true } = {}) {
  const session = { id: SESSION_ID, type: 'claude' };
  return {
    getSession: (id) => (hasSession && String(id) === SESSION_ID ? session : null),
    _statusLedgerVerdict: () => verdict,
  };
}

test('verdictIsTurnless — idle passes; running passes ONLY for declared background work', () => {
  const turnless = [
    { status: 'idle', reason: 'idle:hook-stop' },
    { status: 'idle', reason: 'idle:lease-expired' },
    { status: 'running', reason: 'background:monitor' },
    { status: 'running', reason: 'background:shell' },
    { status: 'running', reason: 'background:mixed' },
  ];
  for (const v of turnless) assert.equal(verdictIsTurnless(v), true, `turnless: ${v.status}/${v.reason}`);
});

test('every turn-shaped verdict refuses (turn/tool/probable/stalled/needs_you/unknown/exited)', () => {
  const busy = [
    { status: 'running', reason: 'turn:hook-start' },
    { status: 'running', reason: 'tool:Bash' },
    { status: 'running', reason: 'probable:transcript' },
    { status: 'stalled', reason: 'stalled:no-agent-evidence' },
    { status: 'needs_you', reason: 'waiting:approval' },
    { status: 'needs_you', reason: 'waiting:interrupted' },
    { status: 'unknown', reason: 'unknown:no-close-evidence' },
    { status: 'exited', reason: 'exited:process-exit' },
  ];
  for (const v of busy) assert.equal(verdictIsTurnless(v), false, `busy: ${v.status}/${v.reason}`);
});

test('an unreadable verdict is never "idle"; only a LEADING background: counts', () => {
  assert.equal(verdictIsTurnless(null), false);
  assert.equal(verdictIsTurnless(undefined), false);
  assert.equal(verdictIsTurnless('idle'), false, 'a bare string is not a verdict object');
  assert.equal(verdictIsTurnless({}), false, 'a missing status is never idle');
  assert.equal(verdictIsTurnless({ status: 'running', reason: 'turn:background:x' }), false, 'the prefix is anchored');
  assert.equal(verdictIsTurnless({ status: 'running' }), false, 'a running verdict with no declared reason is busy');
});

test('the drain gate (createLocalIdle) is turnless — a background-only turn-closed session is idle', () => {
  const isLocalIdle = createLocalIdle(SWith({ status: 'running', reason: 'background:monitor', turnOpen: false }));
  assert.equal(isLocalIdle(SESSION_ID), true, 'a closed turn with a passive monitor is deliverable');
  // Missing session / unreadable verdict are the safe "busy" direction, never a lost-wake risk.
  assert.equal(createLocalIdle(SWith({ status: 'idle' }, { hasSession: false }))(SESSION_ID), false);
  assert.equal(createLocalIdle(SWith(null))(SESSION_ID), false);
  // An open authoritative turn is busy, exactly as before.
  assert.equal(createLocalIdle(SWith({ status: 'running', reason: 'turn:hook-start', turnOpen: true }))(SESSION_ID), false);
});

test('waiting:interrupted is idle only with CTM_LANE_SILENCE on; a blocking wait is always busy', () => {
  const prev = process.env.CTM_LANE_SILENCE;
  try {
    const interrupted = SWith({ status: 'needs_you', reason: 'waiting:interrupted', turnOpen: false });
    process.env.CTM_LANE_SILENCE = '1';
    assert.equal(createLocalIdle(interrupted)(SESSION_ID), true, 'the restart-cut wait sits at the prompt');
    process.env.CTM_LANE_SILENCE = '0';
    assert.equal(createLocalIdle(interrupted)(SESSION_ID), false, 'flag off == the pre-change idle-only gate');
    process.env.CTM_LANE_SILENCE = '1';
    assert.equal(
      createLocalIdle(SWith({ status: 'needs_you', reason: 'waiting:approval' }))(SESSION_ID),
      false,
      'a blocking wait is never the interrupted case',
    );
  } finally {
    if (prev === undefined) delete process.env.CTM_LANE_SILENCE; else process.env.CTM_LANE_SILENCE = prev;
  }
});

test('exactly one definition of verdictIsTurnless lives under lib/ (single-definition check)', () => {
  const libDir = path.join(__dirname, '..', 'lib');
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') && /function\s+verdictIsTurnless\b/.test(fs.readFileSync(full, 'utf8'))) {
        hits.push(path.relative(path.join(__dirname, '..'), full).split(path.sep).join('/'));
      }
    }
  };
  walk(libDir);
  assert.deepEqual(hits, ['lib/session-verdict.js'], 'stop-compact re-defines nothing; there is one copy');
});

test('stop-compact imports the shared predicate (its source names the one module)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'stop-compact.js'), 'utf8');
  assert.match(src, /require\(['"]\.\/session-verdict['"]\)/);
  assert.equal(/function\s+verdictIsTurnless\b/.test(src), false, 'the local copy is gone');
});
