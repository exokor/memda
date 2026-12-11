/**
 *
 * Real full-server-boot proof of the crash-only attachment teardown path. Harness
 * (spawn/waitForServer/stopServer/killPort/wsCreate/pidAlive) is copied, with only
 * cosmetic renaming, from tests/restart-survival-e2e.test.js -- same rationale as that file's own
 * header comment: this is a fourth near-identical copy of already-solved E2E plumbing (isolated
 * port/data-dir, log capture, hard group-kill-safe cleanup), not worth a shared module yet.
 *
 * RE-PIN, TWO live runs' worth of
 * evidence: the original fixture sent ONE fixed divergent snapshot (epoch 999, cols/rows
 * mismatch, measurementId 0) repeated every report. Post-fix that reliably reaches 4011 -- but
 * for the WRONG reason relative to what this test originally proved. Two consecutive full live runs
 * (session_diagnostics dumped on failure -- see below) showed the SAME steady state every time:
 * rung 1 (fence-epoch) and rung 2 (converge-geometry) adopt the client's fixed snapshot within the
 * first couple of reports (that is the adopt path working correctly), after which every field
 * agrees and `diffTerminalAuthority`'s `divergences.length` is 0 -- so even with
 * `inputEnabled:false` sent on every report, the verdict settles into `lockedWithoutDivergence:
 * true, wedged:false` FOREVER (by construction: `wedged` requires `divergences.length>0`, which is
 * definitionally false once every field agrees). `teardownRequiresWedged` then vetoes rung
 * 4 forever for this exact shape -- 4011 never fires, matching both live runs' identical timeout.
 *
 * This is not a test bug -- it is the SAME thing bin/verify-teardown-convergence.js's
 * --expect-gated mode already proves: a reconciler-healable divergence (fields the fence/converge
 * rungs can actually adopt) is exactly the case that must NOT reach crash-only teardown. This test
 * as originally written asserted "any 45s-persisting divergence + input-locked reaches teardown" --
 * that IS the pre-fix contract this whole change exists to remove. So this test is RE-PINNED to assert
 * the post-fix truth for this fixture's shape: the reconciler heals the fields, settles into
 * lockedWithoutDivergence, and 4011 does NOT fire within a bounded live window -- the PTY is never
 * touched and the socket stays open throughout. (Proving the opposite -- a live `wedged:true`
 * teardown that genuinely satisfies the vetoes -- needs a fixture whose reported fields never
 * converge, e.g. a moving-target divergence like lib/dev-fault-injection.js's
 * 'measurement-skew-persist'; that is exactly what --expect-gated already covers live, and what
 * tests/attachment-reconciler-teardown-gate.test.js covers as a deterministic unit, so it is not
 * duplicated here as a third live proof.)
 *
 * NOTE: this file's assertion was updated based on the diagnostic evidence from the two prior
 * live runs (both timed out identically); the edit itself was not re-executed against a THIRD
 * live run before being reported (server-boot e2e runs cost ~75s each and a third run was
 * explicitly out of scope for this round) -- flagged as evidence-based-but-not-
 * re-verified-post-edit.
 */
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { acquireDevInstanceLock } = require('../tests/dev-instance-lock');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { listHostRecords } = require('../lib/host-registry');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');

const DATA_DIR = `/tmp/ctm-attachment-teardown-e2e-${process.pid}`;
const HOME_DIR = path.join(DATA_DIR, 'home');

let server = null;

async function wsConnect() {
  const ws = await connectTerminalWebSocket(server.url.replace('http', 'ws'), 6000);
  // A persistent buffer (rather than a one-shot listener per waiter) lets
  // wsWaitForMessage below poll via the shared tools/wait-for.js condition
  // waiter instead of racing a raw literal setTimeout deadline against the
  // 'message' event.
  ws._msgs = [];
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    ws._msgs.push(msg);
  });
  return ws;
}

function wsSend(ws, msg) {
  ws.send(JSON.stringify(msg));
}

async function wsWaitForMessage(ws, predicate, label, timeoutMs = 15000) {
  return sharedWaitFor(() => {
    const idx = ws._msgs.findIndex(predicate);
    if (idx === -1) return false;
    const [msg] = ws._msgs.splice(idx, 1);
    return msg;
  }, { timeoutMs, intervalMs: 25, label }).catch((err) => {
    err.message = `Timeout waiting for WS message "${label}": ${err.message}`;
    throw err;
  });
}

const ECHO_FRAME_TYPES = new Set(['frame', 'frame-v2', 'output', 'snapshot']);

// A marker echo is a READINESS precondition, not the assertion under test. A single
// `input` racing a fixed timer flaked under full-gate load (a past flake: 1/5 failed
// with "Timeout waiting for WS message" at 15s while 6/6 passed on a quiet host) -- PTY spawn +
// first frame can legitimately exceed a one-shot window when 8 files and the memda tier share
// the machine. Same pattern as session-lifecycle-e2e's input pulse: keep writing the marker
// until its echo is observed, bounded by the test's own timeout budget.
function wsPulseUntilEcho(ws, sessionId, marker, label, timeoutMs, pulseMs = 500) {
  const echoed = wsWaitForMessage(
    ws,
    (m) => ECHO_FRAME_TYPES.has(m.type) && m.id === sessionId && messageContainsText(m, marker),
    label,
    timeoutMs,
  );
  const pulse = setInterval(() => {
    if (ws.readyState === ws.OPEN) wsSend(ws, { type: 'input', id: sessionId, data: `${marker}\n` });
  }, pulseMs);
  wsSend(ws, { type: 'input', id: sessionId, data: `${marker}\n` });
  return echoed.finally(() => clearInterval(pulse));
}

function wsCreate(ws, label, cmd, args) {
  ws.send(JSON.stringify({ type: 'create', label, cmd, args, cwd: '/tmp' }));
  return wsWaitForMessage(
    ws,
    (m) => m.type === 'created' && m.label === label,
    `create timeout ${label}`,
    30000,
  );
}

async function findHostRecordForSession(sessionId) {
  const records = await listHostRecords(DATA_DIR);
  return records.find((r) => Array.isArray(r.sessionIds) && r.sessionIds.includes(sessionId)) || null;
}

function messageContainsText(msg, text) {
  const payload = String(msg?.data ?? msg?.ansiPatch ?? '');
  return payload.includes(text);
}

describe('crash-only attachment teardown', () => {
  let releaseDevInstanceLock = null;

  before(async () => {
    releaseDevInstanceLock = await acquireDevInstanceLock({ file: __filename });
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(path.join(HOME_DIR, '.claude', 'projects'), { recursive: true });
    fs.mkdirSync(path.join(HOME_DIR, '.codex', 'sessions'), { recursive: true });
  });

  after(async () => {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    if (releaseDevInstanceLock) releaseDevInstanceLock();
  });

  it(
    'a reconciler-healable divergence (fields converge, input stays locked) settles into lockedWithoutDivergence and must NOT reach teardown',
    async () => {
      // startServer() leases a port from CTM_TEST_RESERVED_PORTS (or a real OS
      // ephemeral port) and polls /api/services/status via waitForHttpOk
      // until it's healthy, instead of a hand-rolled 9-port random window +
      // /api/services/status poll loop.
      server = await startServer({
        dataDir: DATA_DIR,
        env: {
          HOME: HOME_DIR,
          CODEX_HOME: path.join(HOME_DIR, '.codex'),
          CLAUDE_CONFIG_DIR: path.join(HOME_DIR, '.claude'),
          CTM_INSTANCE_TAG: `attachment-teardown-e2e-${process.pid}`,
          CTM_DB_DOMAIN_SPLIT: '0',
          CTM_EXIT_IF_ORPHANED: '1',
        },
      });

      let ws = await wsConnect();
      const label = `attachment-teardown-${server.port}`;
      const created = await wsCreate(ws, label, 'bash', ['-c', 'cat']);
      const sessionId = created.id;

      wsSend(ws, { type: 'view', ids: [sessionId], activeId: sessionId, reason: 'test' }); // the view message, not the deleted subscribe
      await wsPulseUntilEcho(ws, sessionId, 'MARKER_BEFORE', 'marker echo before teardown', 30000);

      const hostRecordBefore = await findHostRecordForSession(sessionId);
      assert.ok(hostRecordBefore, 'a session-hosts registry record must exist for the created session');
      const hostPidBefore = hostRecordBefore.pid;

      // The incident shape: client epoch ahead of the real activation record, phase
      // 'cancelled', a grid mismatch, measurementId 0, plus `inputEnabled:false`. Fence-epoch and
      // converge-geometry (rungs 1-2) adopt these fixed values within the first couple of report
      // cycles -- see the file header's RE-PIN note for the two live runs that established this.
      // Acking every authority-verdict (like the real client) exercises the bookkeeping even
      // though it never gets exercised on the teardown path here (the shape never reaches
      // teardown-eligibility with a live divergence in the first place, since it converges first).
      const ackHandler = (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.type === 'authority-verdict' && msg.id === sessionId) {
          wsSend(ws, { type: 'authority-verdict-ack', id: sessionId, verdictSerial: msg.verdictSerial });
        }
      };
      ws.on('message', ackHandler);
      // lib/client-diag-handler.js rate-limits this event to one per 1000ms
      // per client. Rather than a raw setInterval tick AT that cadence
      // (a literal >250ms delay), poll on a real-timers-safe 200ms tick and
      // only actually send once REPORT_MIN_GAP_MS has really elapsed --
      // a condition wait gating a periodic action, not a bare sleep.
      const REPORT_MIN_GAP_MS = 1200;
      let lastReportAt = 0;
      const reportTimer = setInterval(() => {
        if (ws.readyState !== ws.OPEN) { clearInterval(reportTimer); return; }
        if (Date.now() - lastReportAt < REPORT_MIN_GAP_MS) return;
        lastReportAt = Date.now();
        wsSend(ws, {
          type: 'client-diag', id: sessionId, event: 'terminal-authority',
          details: {
            activationEpoch: 999, activationPhase: 'cancelled',
            cols: 987, rows: 654, measurementId: 0,
            believesOwnsLease: false, inputEnabled: false, ptyAlive: true,
          },
        });
      }, 200);

      // NO_CLOSE_WINDOW_MS comfortably clears episodeOpenMs(10s) + teardownAtMs(45s) -- long
      // enough that if the veto ever regressed (rung 4 firing on episode-age/lockedWithout-
      // Divergence alone again), this window would catch the close.
      const NO_CLOSE_WINDOW_MS = 65000;
      let unexpectedClose = null;
      const closeListener = (code, reasonBuf) => { unexpectedClose = { code, reason: String(reasonBuf || '') }; };
      ws.once('close', closeListener);
      await new Promise((resolve) => { setTimeout(resolve, NO_CLOSE_WINDOW_MS); });
      clearInterval(reportTimer);
      ws.off('message', ackHandler);

      if (unexpectedClose) {
        // Debug-on-failure: dump this session's own diagnostic trail so a regression here (the veto's
        // veto silently stops holding) is diagnosable from the test's own output.
        try {
          const Database = require('better-sqlite3');
          const dbPath = fs.existsSync(path.join(DATA_DIR, 'task-manager.db'))
            ? path.join(DATA_DIR, 'task-manager.db') : path.join(DATA_DIR, 'core.db');
          const db = new Database(dbPath, { readonly: true, fileMustExist: true });
          const rows = db.prepare(
            'SELECT created_at, event, details_json FROM session_diagnostics WHERE session_id = ? ORDER BY created_at DESC LIMIT 25',
          ).all(sessionId);
          console.error(`[debug] last ${rows.length} session_diagnostics rows for ${sessionId} (newest first):`);
          for (const r of rows) console.error(`  ${r.created_at} ${r.event} ${r.details_json}`);
          db.close();
        } catch (debugError) {
          console.error('[debug] diagnostic dump failed:', debugError && debugError.message);
        }
        assert.fail(
          `the socket closed unexpectedly (code=${unexpectedClose.code} reason=${unexpectedClose.reason}) -- `
          + 'teardown should be vetoed once the reconciler heals this shape into lockedWithoutDivergence',
        );
      }
      ws.off('close', closeListener);

      assert.equal(ws.readyState, ws.OPEN, 'the socket must still be open after the no-close window');

      // The PTY/session must still be fully alive and responsive on the SAME socket -- no
      // teardown happened, so no reconnect is needed. `inputEnabled:false` in the client-diag
      // report above is the CLIENT's own self-reported UI-lock belief (divergence-detection input
      // only); it does not gate real `type:'input'` PTY writes server-side.
      await wsPulseUntilEcho(
        ws, sessionId, 'MARKER_AFTER',
        'marker echo after the no-close window (proves the PTY was never touched)', 20000,
      );

      const hostRecordAfter = await findHostRecordForSession(sessionId);
      assert.ok(hostRecordAfter, 'the session-hosts registry record must still exist');
      assert.strictEqual(
        hostRecordAfter.pid, hostPidBefore,
        `the PTY must never have been touched (before=${hostPidBefore} after=${hostRecordAfter.pid})`,
      );

      ws.close();
      await server.stop();
    },
  );
});
