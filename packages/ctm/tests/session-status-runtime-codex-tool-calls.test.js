'use strict';

// scanCodexRollout already reads each Codex rollout incrementally for background-exec records; it now runs the
// tool-call scanner over the SAME `body` text (no second read) and records its ops as AGENT_TOOL_CALL
// evidence, so an in-flight call reads running/tool:<name>. composerState answers 'no' while a call is in flight
// and nothing interrupted it, so the idle-notify path neither closes the turn nor re-arms the age retry.
//
// The runtime is driven the way tests/session-status-ledger-background.test.js does: createBindings with a
// real temp file, an injected readRange reader, observeCodexRollout(session, file, prevSize, size, at), then a
// condition wait for that session's own scan state. Timestamps come from Date.now() captured once, so the
// baseline 2 h window applies; nothing sleeps.

const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { EVIDENCE } = require('../lib/session-status-ledger');
const { createBindings } = require('../lib/session-status-runtime');
const { waitFor } = require('../../../tools/wait-for');

const NOW0 = Date.now();
const iso = (ms) => new Date(ms).toISOString();

// A small real reader over a temp file with readTranscriptRange's contract: clamps to the file size, throws on a missing file.
const reader = async (p, start, end) => {
  const handle = await fs.promises.open(p, 'r');
  try {
    const len = Math.max(0, Math.min(end, (await handle.stat()).size) - start);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await handle.read(buf, 0, len, start);
    return buf.subarray(0, bytesRead);
  } finally { await handle.close(); }
};

function world() {
  const diag = [];
  const dirty = { n: 0 };
  const b = createBindings({
    providerIdForSession: () => 'codex', recordDiagnostic: (id, kind, payload) => diag.push({ kind, payload }), markHeartbeatDirty: () => { dirty.n += 1; },
    wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {},
    broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {}, stallDefaultMs: () => 600000,
    restoreStarting: () => false, isLiveTerminal: () => true, hasPendingWake: () => false, fsp: null, readTranscriptRange: reader,
  });
  return { b, diag, dirty };
}

describe('runtime wiring: codex rollout tool calls', () => {
  let root;
  let seq = 0;
  before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tool-call-rt-')); });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const fileForRun = () => path.join(root, `rollout-${++seq}.jsonl`);
  const line = (o) => `${JSON.stringify(o)}\n`;
  const sizeOf = (f) => fs.statSync(f).size;

  // The exact record envelopes Codex writes.
  const callOpen = (callId, name, at) => ({ timestamp: iso(at), type: 'response_item', payload: { type: 'function_call', call_id: callId, name, arguments: '{}' } });
  const callClose = (callId, at) => ({ timestamp: iso(at), type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output: 'ok' } });
  const taskStarted = (at) => ({ timestamp: iso(at), type: 'event_msg', payload: { type: 'task_started' } });

  const session = (extra = {}) => ({ id: 'cx1', type: 'pty', cmd: 'codex', pid: 5151, ptyProcess: { _adopted: true }, ...extra });

  // A rollout scan is settled when the runtime says it is -- no read in flight, no restore gate, no queued request left.
  const settle = (s) => waitFor(
    () => !s._codexBgReading && !s._statusBgRestoring && !s._codexBgPending,
    { label: 'codex rollout read settled (in-flight flag, restore gate and pending request all clear)' },
  );
  const observe = async (w, s, f, prev) => { w.b.observeCodexRollout(s, f, prev, sizeOf(f), Date.now()); await settle(s); return sizeOf(f); };

  it('increment: an appended function_call reads tool:<name>; its own output ends it', async () => {
    const f = fileForRun();
    // Baseline file: one matched pair, so the baseline applies no open.
    fs.writeFileSync(f, line(callOpen('c0', 'exec_command', NOW0 - 3000)) + line(callClose('c0', NOW0 - 2500)));
    const w = world();
    const s = session();
    let prev = await observe(w, s, f, undefined);
    assert.equal(w.b.verdictFor(s, NOW0).reason.startsWith('tool:'), false, 'a matched baseline pair is not in flight');

    fs.appendFileSync(f, line(callOpen('c1', 'memda_landing_wait', NOW0 - 2000)));
    prev = await observe(w, s, f, prev);
    assert.equal(w.b.verdictFor(s, NOW0).reason, 'tool:memda_landing_wait');

    fs.appendFileSync(f, line(callClose('c1', NOW0 - 1000)));
    await observe(w, s, f, prev);
    assert.equal(w.b.verdictFor(s, NOW0).reason.startsWith('tool:'), false, 'the call_id output ends the call');
  });

  it('baseline: an unmatched recent open is in flight; a later task_started excludes it', async () => {
    const f1 = fileForRun();
    fs.writeFileSync(f1, line(callOpen('c1', 'memda_landing_wait', NOW0 - 2000)) + line({ timestamp: iso(NOW0 - 2500), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } }));
    const w1 = world();
    const s1 = session();
    await observe(w1, s1, f1, undefined);
    assert.equal(w1.b.verdictFor(s1, NOW0).reason, 'tool:memda_landing_wait');

    const f2 = fileForRun();
    fs.writeFileSync(f2, line(callOpen('c1', 'memda_landing_wait', NOW0 - 2000)) + line(taskStarted(NOW0 - 1000)));
    const w2 = world();
    const s2 = session();
    await observe(w2, s2, f2, undefined);
    assert.equal(w2.b.verdictFor(s2, NOW0).reason.startsWith('tool:'), false, 'a turn boundary after the open excludes it');
  });

  it('with a call open and a turn open, a composer sighting cannot close or re-arm', async () => {
    const f = fileForRun();
    fs.writeFileSync(f, line(callOpen('c1', 'memda_landing_wait', NOW0 - 2000)));
    const w = world();
    const s = session();
    await observe(w, s, f, undefined);
    w.b.recordEvidence(s, EVIDENCE.AGENT_TURN_START, NOW0 - 1500, 'hook-start');
    const now = NOW0;
    assert.ok(s._statusLedger.toolCalls.size > 0, 'the call is in flight');
    assert.ok(s._statusLedger.turn, 'the turn is open');
    assert.equal(w.b.composerMayClose(s, now, false), false);
    assert.equal(w.b.composerRetryMs(s, now, false), 0, 'the age retry is not re-armed mid-call');
  });
});
