'use strict';

// The server's `_waitingForInput` fields and the ledger's wait must move together. Every site that
// RAISES the fields must tell the ledger (a turn-closed call whose source maps to AGENT_WAITING, or a direct AGENT_WAITING
// record); every site that CLEARS them must record AGENT_WAIT_CLEARED. Sites that legitimately do neither are named below.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rt = require('../lib/session-status-runtime');
const wts = require('../lib/worktree-active-sync');
const { EVIDENCE } = require('../lib/session-status-ledger');
const { readLogicalSource } = require('./helpers/source-slice');
const { splitSourceFiles } = require('../lib/split-logical-source');

const root = path.join(__dirname, '..');
const WINDOW = 12;
const SERVER_ENTRY = 'server.js';
// server.js is a loader whose emitted files live under server/. The census scans the
// PRE-SPLIT program once (readLogicalSource) and must not also scan its emitted fragments, which
// would attribute server.js sites to `server/parts/*` and stale every allowlist row below.
const SPLIT_EMITTED = new Set(splitSourceFiles(path.join(root, SERVER_ENTRY))
  .map((abs) => path.relative(root, abs).split(path.sep).join('/')));

function sourceFiles() {
  const out = [SERVER_ENTRY];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith('.js') && !SPLIT_EMITTED.has(rel)) out.push(rel);
    }
  };
  walk('server');
  walk('lib');
  return out;
}

function sites(pattern) {
  const found = [];
  for (const file of sourceFiles()) {
    const text = file === SERVER_ENTRY
      ? readLogicalSource('packages/ctm/server.js')
      : fs.readFileSync(path.join(root, file), 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, index) => {
      if (!pattern.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
      found.push({ file, line: index + 1, lines, index });
    });
  }
  return found;
}

const label = (s) => `${s.file}:${s.line}`;
const after = (s) => s.lines.slice(s.index, s.index + WINDOW + 1).join('\n');
const before = (s) => s.lines.slice(Math.max(0, s.index - WINDOW), s.index + 1).join('\n');

function enclosingFunction(s) {
  for (let i = s.index; i >= 0; i -= 1) {
    const m = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(s.lines[i]);
    if (m) return m[1];
  }
  return '';
}

// A turn-closed call whose literal/template source maps to AGENT_WAITING through closeEventForSource.
function closedWithWaitSource(text) {
  const call = /[mM]arkServerSessionTurnClosed\(\s*[^,()]+,\s*[^,()]+,\s*([`'"])((?:(?!\1).)*)\1/g;
  let match;
  while ((match = call.exec(text))) {
    const source = match[2].replace(/\$\{[^}]*\}/g, 'x');
    const ev = rt.closeEventForSource(source, { isBlockingWait: () => true });
    if (ev && ev.kind === EVIDENCE.AGENT_WAITING) return true;
  }
  return false;
}

// Raise sites that legitimately record nothing on their own line window, with the reason.
const RAISE_ALLOWLIST = [
  {
    file: 'lib/session-status-runtime.js',
    match: (s) => enclosingFunction(s) === 'syncWaitFields',
    reason: 'syncWaitFields runs right AFTER the Notification hook recorded its typed AGENT_WAITING (blocking) evidence in the same server callback; it only mirrors that ledger wait into the server fields',
  },
  {
    file: 'server/approvals.js',
    match: (s) => /escSession\._waitingForInput = true/.test(s.lines[s.index]),
    reason: 'escalation runs inside the SAME _handleApprovalDetection call that already raised the wait at the unconditional `session._waitingForInput = true` + markServerSessionTurnClosed(…, \'approval-detected\') earlier in that function (only early returns precede it), so the ledger already holds the approval wait',
  },
];

// Clear sites that legitimately record nothing: the ledger is told another way, or there is no ledger.
const CLEAR_ALLOWLIST = [
  {
    // _handleInputPrepared was moved VERBATIM out of server.js into
    // lib/terminal-input-prepared.js (the clear-site file locator follows it).
    file: 'lib/terminal-input-prepared.js',
    match: (s) => enclosingFunction(s) === '_handleInputPrepared',
    reason: 'terminal input: USER_INPUT with meta.resolvesWait clears the ledger wait (same _inputMayResolveWaiting gate)',
  },
  {
    file: 'server.js',
    match: (s) => enclosingFunction(s) === '_clearMemdaSessionWaiting',
    reason: 'Memda tabs own no ledger',
  },
];

test('every _waitingForInput = true site tells the ledger (turn-closed wait source or direct AGENT_WAITING) or is allowlisted', () => {
  const raises = sites(/\b_waitingForInput = true\b/);
  assert.ok(raises.length >= 8, `expected the known raise sites, found ${raises.length}`);
  const offenders = [];
  for (const s of raises) {
    const text = after(s);
    if (closedWithWaitSource(text) || /AGENT_WAITING/.test(text)) continue;
    if (RAISE_ALLOWLIST.some((a) => a.file === s.file && a.match(s))) continue;
    offenders.push(label(s));
  }
  assert.deepEqual(offenders, [], `wait raised without a ledger wait: ${offenders.join(', ')}`);
});

test('every _waitingForInput = false site records AGENT_WAIT_CLEARED first or is allowlisted', () => {
  const clears = sites(/\b_waitingForInput = false\b/);
  assert.ok(clears.length >= 8, `expected the known clear sites, found ${clears.length}`);
  const offenders = [];
  for (const s of clears) {
    if (/[rR]ecordWaitCleared\(/.test(before(s))) continue;
    if (CLEAR_ALLOWLIST.some((a) => a.file === s.file && a.match(s))) continue;
    offenders.push(label(s));
  }
  assert.deepEqual(offenders, [], `wait cleared without a ledger clear: ${offenders.join(', ')}`);
});

test('the allowlists are live: every entry still matches a real site (no stale exemptions)', () => {
  const raises = sites(/\b_waitingForInput = true\b/);
  const clears = sites(/\b_waitingForInput = false\b/);
  for (const a of RAISE_ALLOWLIST) assert.ok(raises.some((s) => s.file === a.file && a.match(s)), `stale raise allowlist: ${a.reason}`);
  for (const a of CLEAR_ALLOWLIST) assert.ok(clears.some((s) => s.file === a.file && a.match(s)), `stale clear allowlist: ${a.reason}`);
});

test('the runtime binding a clear site calls is the ledger clear (no kind), gated on the fields being set', () => {
  const calls = [];
  const b = rt.createBindings({
    providerIdForSession: () => 'claude-code', recordDiagnostic: () => {}, markHeartbeatDirty: () => {}, wakeQueue: () => {},
    detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false,
    scheduleBackstop: () => {}, stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: () => true,
    hasPendingWake: () => false, fsp: null,
  });
  const s = { id: 's', type: 'pty', _waitingForInput: false };
  const ledger = b.ledgerFor(s);
  const t0 = Date.now() - 1000;
  ledger.record(EVIDENCE.AGENT_TURN_START, { at: t0, source: 'hook-start' });
  ledger.record(EVIDENCE.AGENT_WAITING, { at: t0 + 1, source: 'approval-hook', meta: { kind: 'approval', blocking: true } });
  // The ledger holding a wait is enough (a hook-raised wait has no fields); with neither there is nothing to clear.
  const none = { id: 'n', type: 'pty', _waitingForInput: false };
  assert.equal(b.recordWaitCleared(none, 'x'), null, 'no fields and no ledger wait: nothing recorded');
  assert.equal(ledger.verdict(t0 + 2).status, 'needs_you');
  s._waitingForInput = true;
  s._waitingForInputReason = 'choice'; // the fields say choice, the ledger wait is an approval: the clear still applies
  b.recordWaitCleared(s, 'reconcile-clear:test');
  assert.equal(ledger.verdict(Date.now()).status, 'running');
  calls.push('ok');
});

// An OPEN owner question re-surfaces the session
// as waiting_input / waiting:owner_question at the WIRE MAPPING only. The ledger verdict object is untouched, an exited verdict
// keeps its own status, and the flag (default) turns the whole overlay off.
function statusBindings(extra = {}) {
  return rt.createBindings({
    providerIdForSession: () => 'claude-code', recordDiagnostic: () => {}, markHeartbeatDirty: () => {}, wakeQueue: () => {},
    detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false,
    scheduleBackstop: () => {}, stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: () => true,
    hasPendingWake: () => false, fsp: null, ...extra,
  });
}

test('an open owner question overlays waiting_input/waiting:owner_question on a running verdict; exited and count 0 are unchanged', () => {
  const open = statusBindings({ ownerQuestionOpenCount: () => 1 });
  const s = { id: 'oq-a', type: 'pty' };
  const running = { status: 'running', reason: 'agent:turn-open' };
  const overlaid = open.liveStatus(s, running, Date.now());
  assert.deepEqual(overlaid, { status: 'waiting_input', reason: 'waiting:owner_question', verdict: running });
  assert.equal(overlaid.verdict, running, 'the ledger verdict object is passed through unchanged');
  assert.equal(running.reason, 'agent:turn-open', 'the overlay mutates nothing on the verdict');
  const exited = { status: 'exited', reason: 'process:exited' };
  assert.deepEqual(open.liveStatus(s, exited, Date.now()), { status: 'exited', reason: 'process:exited', verdict: exited });
  const none = statusBindings({ ownerQuestionOpenCount: () => 0 });
  assert.deepEqual(none.liveStatus(s, running, Date.now()), { status: 'running', reason: 'agent:turn-open', verdict: running });
  assert.equal(statusBindings().liveStatus(s, running, Date.now()).status, 'running', 'no reader injected: today\'s status');
});

// The overlay outranks the "non-live PTY with nothing running has no status row" branch — a parked/deferred EM holding an
// open question must still show Needs You; with no question that session keeps today's empty status row.
test('a non-live session with an open question reports waiting_input; with none it keeps the empty status row', () => {
  const idle = { status: 'idle', reason: 'agent:idle' };
  const s = { id: 'oq-d', type: 'pty' };
  const open = statusBindings({ ownerQuestionOpenCount: () => 1, isLiveTerminal: () => false });
  assert.deepEqual(open.liveStatus(s, idle, Date.now()), { status: 'waiting_input', reason: 'waiting:owner_question', verdict: idle });
  const none = statusBindings({ ownerQuestionOpenCount: () => 0, isLiveTerminal: () => false });
  assert.deepEqual(none.liveStatus(s, idle, Date.now()), { status: '', reason: '' });
  assert.deepEqual(statusBindings({ isLiveTerminal: () => false }).liveStatus(s, idle, Date.now()), { status: '', reason: '' }, 'no reader injected: today\'s empty row');
});

test('CTM_OWNER_QUESTIONS=0 turns the overlay off and never consults the store', () => {
  const prev = process.env.CTM_OWNER_QUESTIONS;
  process.env.CTM_OWNER_QUESTIONS = '0';
  try {
    let asked = 0;
    const b = statusBindings({ ownerQuestionOpenCount: () => { asked += 1; return 1; } });
    const running = { status: 'running', reason: '' };
    assert.equal(b.liveStatus({ id: 'oq-b', type: 'pty' }, running, Date.now()).status, 'running');
    assert.equal(asked, 0, 'flag off: the question store is not even asked');
  } finally {
    if (prev === undefined) delete process.env.CTM_OWNER_QUESTIONS; else process.env.CTM_OWNER_QUESTIONS = prev;
  }
});

test('fail-open: a throwing reader yields today\'s status and one REPORT diagnostic per distinct error', () => {
  const diags = [];
  const b = statusBindings({
    ownerQuestionOpenCount: () => { throw new Error('questions db closed'); },
    recordDiagnostic: (id, kind, detail) => diags.push({ id, kind, detail }),
  });
  const s = { id: 'oq-c', type: 'pty' };
  const running = { status: 'running', reason: 'agent:turn-open' };
  assert.deepEqual(b.liveStatus(s, running, Date.now()), { status: 'running', reason: 'agent:turn-open', verdict: running });
  assert.equal(diags.length, 1);
  assert.deepEqual(diags[0], { id: 'oq-c', kind: 'owner-question-overlay-failed', detail: { error: 'questions db closed' } });
  b.liveStatus(s, running, Date.now());
  assert.equal(diags.length, 1, 'the same error is reported once, not once per status frame');
});

// The restore-overlay rows (session-status-runtime.js liveStatus) and the
// worktree active-sync verdict objects must keep their exact keys AND key order once they are built
// through lib/session-status-ledger.js's sessionVerdict() constructor. deepStrictEqual pins the full
// object; JSON.stringify pins the ORDER an object spread could otherwise silently change.
test('restore:starting and restore:deferred overlay rows keep their keys and order', () => {
  const v = { status: 'running', reason: 'agent:turn-open' };
  const starting = statusBindings({ restoreStarting: () => true }).liveStatus({ id: 'r', type: 'pty' }, v, Date.now());
  const startingExpected = { status: 'resuming', reason: 'restore:starting', verdict: v };
  assert.deepStrictEqual(starting, startingExpected);
  assert.equal(JSON.stringify(starting), JSON.stringify(startingExpected));

  const deferred = statusBindings().liveStatus({ id: 'd', type: 'pty', _restoreDeferred: true }, v, Date.now());
  const deferredExpected = { status: 'idle', reason: 'restore:deferred', verdict: v };
  assert.deepStrictEqual(deferred, deferredExpected);
  assert.equal(JSON.stringify(deferred), JSON.stringify(deferredExpected));
});

test('the worktree active-sync verdict objects keep their keys and order', () => {
  const idle = wts.activeSessionQuiescence('idle');
  const idleExpected = { ok: true, status: 'idle', reason: 'Active session is idle.' };
  assert.deepStrictEqual(idle, idleExpected);
  assert.equal(JSON.stringify(idle), JSON.stringify(idleExpected));

  const blocked = wts.activeSyncWorktreePolicy(
    { branch: 'b', isMain: false },
    wts.activeSessionQuiescence('running'),
    { strategy: 'merge' },
  );
  const blockedExpected = { ok: false, status: 'running', reason: 'Wait for the active session to become idle before syncing from main.' };
  assert.deepStrictEqual(blocked, blockedExpected);
  assert.equal(JSON.stringify(blocked), JSON.stringify(blockedExpected));

  // the dynamic-status passthrough (line 46's ternary): a quiescence with no status reads 'unknown'
  const dyn = wts.activeSyncWorktreePolicy({ branch: 'b', isMain: false }, { ok: false, reason: 'custom' }, {});
  const dynExpected = { ok: false, status: 'unknown', reason: 'custom' };
  assert.deepStrictEqual(dyn, dynExpected);
  assert.equal(JSON.stringify(dyn), JSON.stringify(dynExpected));
});
