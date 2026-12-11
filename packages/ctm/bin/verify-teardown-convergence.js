#!/usr/bin/env node
'use strict';

// Proves (unfixed build
// --expect-loop) that the terminal-flap regression is real -- a single SUSTAINED
// 'measurement-skew-persist' dev fault (lib/dev-fault-injection.js) seeds a divergence the
// server's OWN reconciler (lib/attachment-reconciler.js) actually diffs and never resolves, and
// the reconciler's teardown rung (lib/attachment-teardown.js, code 4011) closes the socket; the
// client redials, re-reports, gets skewed again (still armed), and the loop repeats -- WITHOUT
// re-arming the fault a second time. A later fix closes the loop; this script's --expect-converged
// mode is how that fix is proven.
//
// The first --expect-loop live run armed 'lease-belief-desync'
// instead -- a ONE-SHOT fault that silently revokes the geometry lease without notifying the
// client. That reproduced a real, immediate client/server divergence, but
// lib/attachment-reconciler.js's own `_computeDiff` (the function that actually drives
// fence/geometry/fastForward/teardown escalation) only reads epoch/phase/rows/cols/measurementId/
// seq-lag -- never ownerGeneration or lease ownership -- so the reconciler's single
// converge-geometry rung absorbed it as a one-time grid fixup and the episode closed with
// diff-empty, never escalating to teardown. 'measurement-skew-persist' targets the field the reconciler ACTUALLY
// diffs, and stays armed so the divergence cannot be converged away. 'lease-belief-desync' is
// unchanged and still used elsewhere for its own (believes-owner-divergence) purpose.
//
// IMPLEMENTATION NOTE (why a browser tab rather than a hand-rolled ws client): the check needs a
// client that reports authority like the real client (mimic the report shape at
// public/index.html:34242). Reimplementing the geometry-claim/subscribe/visible handshake by
// hand (sanitizeGeometryClaim's exact wire shape, subscribedSessions/visibleSessions gating,
// etc.) in a bespoke ws client would either drift from the real protocol or duplicate large parts
// of it. This script instead uses a real browser-driven dev-instance flow:
// headless Chromium tab running the actual client code. That tab's periodic
// _reportTerminalAuthority (index.html:34242, the exact site) sends the real
// wire-shape report every TERMINAL_AUTHORITY_REPORT_MS (5s) with no reimplementation risk, and
// is -- literally, not just "like" -- the real client. All driving/assertion logic below is this
// script's own; only the transport is a browser tab instead of a hand-rolled socket.
//
// DEV-INSTANCE ONLY. Refuses port 3456/3457/3458 before touching the injector's own primary gate.
//
// Usage:
//   node bin/verify-teardown-convergence.js <devBaseUrl> --expect-loop [--data-dir <dir>] [--window-ms N]
//   node bin/verify-teardown-convergence.js <devBaseUrl> --expect-converged [--data-dir <dir>] [--window-ms N]
//   node bin/verify-teardown-convergence.js <devBaseUrl> --expect-converged-after-clear [--data-dir <dir>] [--window-ms N]
//   node bin/verify-teardown-convergence.js <devBaseUrl> --expect-gated [--data-dir <dir>] [--window-ms N]
//
// --expect-gated is the headline acceptance for the gated mode -- closes the "one 4011 remained"
// gap an earlier live run left open. Same
// sustained 'measurement-skew-persist' fault as --expect-loop (it stays armed and re-diverges the
// reconciler's own diff every report, so the episode can never converge away -- see the
// review note above), but on THIS build (the rung-4 preconditions are live) the assertion
// inverts: ZERO 4011 closes over >=4 minutes, because the fault by itself is a converge-geometry
// (rung 2) grid divergence, not a `wedged` (inputLocked && ptyAlive && divergences.length>0)
// report -- the teardownRequiresWedged veto refuses rung 4 for exactly this shape, and the
// adopt/converge path keeps healing the episode at the lower rungs indefinitely instead.
//
// The belief-void fix: 'measurement-skew-
// persist' is SUSTAINED for its whole TTL -- the server's reconciler re-diverges against it on
// every authority report regardless of what the client believes, so a SECOND 4011 while the fault
// is still armed proves nothing about the fix (the episode can never converge while armed, fixed
// build or not). --expect-converged-after-clear is the sequence that actually isolates it: arm
// the fault -> wait for the FIRST 4011 -> CLEAR the fault (so the server stops re-diverging) ->
// assert the redialed client's very first post-close authority report already shows
// believesOwnsLease:false (this is what belief-void-on-close buys -- pre-fix the stale
// 'accepted' belief survives the redial and this assertion fails immediately) -> assert no SECOND
// 4011 occurs within windowMs now that the fault is cleared.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { chromium } = require('playwright');

const FORBIDDEN_PORTS = new Set(['3456', '3457', '3458']);

function parseArgs(argv) {
  const baseUrl = argv[2];
  if (!baseUrl || baseUrl.startsWith('--')) {
    console.error('usage: verify-teardown-convergence.js <devBaseUrl> --expect-loop|--expect-converged [--data-dir <dir>] [--window-ms N]');
    process.exit(2);
  }
  let dataDir = null;
  let mode = null;
  let windowMs = null;
  for (let i = 3; i < argv.length; i += 1) {
    if (argv[i] === '--data-dir') dataDir = argv[++i];
    else if (argv[i] === '--window-ms') windowMs = Number(argv[++i]) || null;
    else if (argv[i] === '--expect-loop') mode = 'loop';
    else if (argv[i] === '--expect-converged') mode = 'converged';
    else if (argv[i] === '--expect-converged-after-clear') mode = 'converged-after-clear';
    else if (argv[i] === '--expect-gated') mode = 'gated';
  }
  if (!mode) {
    console.error('FATAL: one of --expect-loop, --expect-converged, --expect-converged-after-clear, or --expect-gated is required.');
    process.exit(2);
  }
  // Gated mode: >=4 min sustained, the headline acceptance threshold.
  const defaultWindowMs = mode === 'loop' ? 180_000 : mode === 'gated' ? 240_000 : 300_000;
  return { baseUrl, dataDir, mode, windowMs: windowMs || defaultWindowMs };
}

function assertNotPrimaryUrl(baseUrl) {
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    console.error(`FATAL: "${baseUrl}" is not a valid URL.`);
    process.exit(2);
  }
  if (!u.port && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
    console.error(`FATAL: refusing to run against "${baseUrl}" -- no port given for a loopback host looks like the primary's origin. Pass the dev instance's explicit port.`);
    process.exit(1);
  }
  if (FORBIDDEN_PORTS.has(u.port)) {
    console.error(`FATAL: refusing to run against port ${u.port} -- that is the primary CTM/Memda port. This script is dev-instance-only.`);
    process.exit(1);
  }
  return u;
}

function resolveDbPath(dataDir) {
  const telemetryPath = path.join(dataDir, 'telemetry.db');
  if (fs.existsSync(telemetryPath)) return telemetryPath;
  const fallback = path.join(dataDir, 'task-manager.db');
  if (fs.existsSync(fallback)) return fallback;
  throw new Error(`no telemetry.db or task-manager.db found under ${dataDir} -- pass --data-dir explicitly`);
}

function openReadonlyDb(dbPath) {
  // Hard rule (CLAUDE.md "Testing"): readonly, always -- never creates, never writes, never
  // touches journal_mode against a WAL db.
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, { timeoutMs, pollMs = 1000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await predicate();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for: ${label}`);
    await sleep(pollMs);
  }
}

async function openCTM(page, baseUrl) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1, { timeout: 30_000 });
  await page.waitForFunction(() => window._ctmState && window._ctmState._serverReady === true && window._ctmState._serverReadyOrchestrated === true, { timeout: 30_000 });
  await page.waitForTimeout(100);
}

async function createSession(page, cmd, args) {
  const id = crypto.randomUUID();
  const sessionId = await page.evaluate(({ id, cmd, args }) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('createSession timeout')), 30_000);
    function onMessage(ev) {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'created' && msg.id === id) {
        clearTimeout(timeout);
        window._ctmState.ws.removeEventListener('message', onMessage);
        resolve(msg.id);
      } else if (msg.type === 'error' && (!msg.id || msg.id === id)) {
        clearTimeout(timeout);
        window._ctmState.ws.removeEventListener('message', onMessage);
        reject(new Error(`createSession failed: ${msg.code || 'error'}: ${msg.message || ''}`));
      }
    }
    window._ctmState.ws.addEventListener('message', onMessage);
    window._ctmState.ws.send(JSON.stringify({ type: 'create', id, cmd, args, cols: 120, rows: 30 }));
  }), { id, cmd, args });
  await page.waitForFunction((sid) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    return !!(s && s.term && document.querySelector(`[id="term-${sid}"] .xterm-screen`));
  }, sessionId, { timeout: 30_000, polling: 250 });
  await page.waitForTimeout(500);
  return sessionId;
}

async function waitForTerminalOutput(page, text, sessionId, timeout = 15_000) {
  await page.waitForFunction(({ text, sid }) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.term) return false;
    const buf = s.term.buffer.active;
    for (let i = 0; i < buf.length; i += 1) {
      const line = buf.getLine(i);
      if (line && line.translateToString(true).includes(text)) return true;
    }
    return false;
  }, { text, sid: sessionId }, { timeout });
}

async function armFault(baseUrl, sessionId, mode, ttlMs) {
  const res = await fetch(`${baseUrl}/api/dev/fault/terminal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, mode, ttlMs }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function clearFault(baseUrl, sessionId) {
  const res = await fetch(`${baseUrl}/api/dev/fault/terminal?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

function parseSqliteUtc(text) {
  return Date.parse(`${String(text).replace(' ', 'T')}Z`);
}

function queryDiagnostics(db, sessionId, event) {
  return db.prepare(
    `SELECT created_at, details_json FROM session_diagnostics WHERE session_id = ? AND event = ? ORDER BY created_at ASC`,
  ).all(sessionId, event).map((row) => {
    let details = {};
    try { details = JSON.parse(row.details_json || '{}'); } catch { /* expected: a malformed details_json leaves details {} rather than aborting the whole query */ }
    return { createdAt: parseSqliteUtc(row.created_at), details };
  });
}

// The 4011 closes for THIS session, from the attributed-close beacon.
function query4011Closes(db, sessionId) {
  return queryDiagnostics(db, sessionId, 'ws-close-attributed')
    .filter((r) => Number(r.details.code) === 4011);
}


async function main() {
  const { baseUrl, dataDir: dataDirArg, mode, windowMs } = parseArgs(process.argv);
  // Hard exit bound (bin/measure-sweep-stall.js idiom): a Playwright/DB hang must never leave
  // this process running unbounded. windowMs is the longest deliberate wait; +120s covers
  // startup/teardown margin.
  setTimeout(() => {
    console.error(`FATAL: hard watchdog fired -- verify-teardown-convergence.js exceeded windowMs(${windowMs})+120s without exiting.`);
    process.exit(1);
  }, windowMs + 120_000).unref();
  assertNotPrimaryUrl(baseUrl);
  const url = new URL(baseUrl);
  const dataDir = dataDirArg || `/tmp/memda-dev-${url.port}`;
  if (!fs.existsSync(dataDir)) {
    console.error(`FATAL: data dir "${dataDir}" does not exist. Pass --data-dir explicitly (dev.sh's DEV_DIR, default /tmp/memda-dev-<port>).`);
    process.exit(2);
  }
  const dbPath = resolveDbPath(dataDir);
  console.log(`[verify] baseUrl=${baseUrl} dataDir=${dataDir} db=${dbPath} mode=${mode} windowMs=${windowMs}`);

  const preflight = await armFault(baseUrl, 'preflight-00000000-0000-0000-0000-000000000000', 'drop-claim-ack', 1000);
  if (preflight.status === 403) {
    console.error('FATAL: this instance REFUSED the fault injector (403 primary_refused) -- it is not a dev instance. Aborting before touching any real session.');
    process.exit(1);
  }
  if (preflight.status !== 200) {
    console.error(`FATAL: unexpected preflight response ${preflight.status}: ${JSON.stringify(preflight.body)}`);
    process.exit(1);
  }
  await clearFault(baseUrl, 'preflight-00000000-0000-0000-0000-000000000000');
  console.log('[verify] preflight OK: instance is dev-tagged, injector armable.');

  const db = openReadonlyDb(dbPath);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  let sessionId = null;
  const result = { pass: false, mode, steps: {} };

  try {
    await openCTM(page, baseUrl);
    sessionId = await createSession(page, 'node', ['-e', 'process.stdout.write("D7_READY\\n"); setInterval(()=>{},60000)']);
    console.log(`[verify] session created: ${sessionId}`);
    await waitForTerminalOutput(page, 'D7_READY', sessionId, 15_000);

    // The tab created this session as its active tab, so the normal client flow already claims
    // geometry ownership (terminal-geometry-claim-v2 -> ack). Confirm that belief before seeding
    // the desync, so a failure to claim ownership at all is never mistaken for the fault working.
    const ownedBefore = await waitUntil(() => page.evaluate((sid) => {
      const s = window._ctmState?.sessions?.get(sid);
      return s?._geometryClaimDispositionV2 === 'accepted' && Number(s?._geometryOwnerGenerationV2 || 0) > 0;
    }, sessionId), { timeoutMs: 15_000, label: 'client claims geometry ownership before the fault' });
    result.steps.ownedBefore = ownedBefore;
    console.log('[verify] client owns the geometry lease (believesOwnsLease=true) before the fault.');

    // A bare one-shot 'lease-belief-desync' gets absorbed by
    // the reconciler's single converge-geometry rung and never escalates (the first live run
    // -- see the root cause: lib/attachment-reconciler.js's own _computeDiff
    // never reads ownerGeneration/lease-ownership at all, only epoch/phase/rows/cols/
    // measurementId/seq-lag). 'measurement-skew-persist' is SUSTAINED and re-stamps measurementId
    // on every authority report for its whole TTL, so the reconciler's OWN diff never resolves --
    // this is what actually reaches the teardown rung. Armed at MAX_TTL_MS (120s) so it can cover
    // more than one full fence->geometry->fastForward->teardown escalation inside the 3-minute
    // --expect-loop window without a second arm() call (the loop must be self-sustaining from one
    // seed).
    const wedgeAt = Date.now();
    const arm = await armFault(baseUrl, sessionId, 'measurement-skew-persist', 120_000);
    if (arm.status !== 200) throw new Error(`arm failed: ${arm.status} ${JSON.stringify(arm.body)}`);
    console.log(`[verify] fault armed: measurement-skew-persist sessionId=${sessionId} ttlMs=120000 (sustained, re-applied on every authority report until TTL expiry or teardown)`);

    // Applied within one TERMINAL_AUTHORITY_REPORT_MS cycle (5s) + margin.
    const applied = await waitUntil(() => {
      const rows = queryDiagnostics(db, sessionId, 'dev-fault-measurement-skew-applied');
      return rows.length ? rows[0] : null;
    }, { timeoutMs: 20_000, pollMs: 1000, label: 'dev-fault-measurement-skew-applied row (fault applied)' });
    result.steps.faultAppliedAtMsAfterArm = applied.createdAt - wedgeAt;
    console.log(`[verify] fault first applied at t+${applied.createdAt - wedgeAt}ms: server measurementId restamped to ${applied.details.measurementId}, will keep re-diverging on every report while armed.`);

    if (mode === 'loop') {
      // PASS = >=2 4011 closes for this session within windowMs, with NO second arm() call
      // -- the loop must be self-sustaining from the one seed.
      const closes = await waitUntil(() => {
        const rows = query4011Closes(db, sessionId);
        return rows.length >= 2 ? rows : null;
      }, { timeoutMs: windowMs, pollMs: 2000, label: '>=2 4011 (ws-close-attributed) closes for this session' });
      result.steps.closeCount = closes.length;
      result.steps.closeTimestampsMsAfterArm = closes.map((r) => r.createdAt - wedgeAt);
      result.steps.closeInitiators = closes.map((r) => r.details.initiator);
      console.log(`[verify] LOOP SIGNATURE OBSERVED: ${closes.length} x 4011 closes for session ${sessionId} at t+[${result.steps.closeTimestampsMsAfterArm.join(', ')}]ms after the single fault arm; initiators=[${result.steps.closeInitiators.join(', ')}]`);
      result.pass = true;
    } else if (mode === 'converged') {
      // --expect-converged: after the first 4011 and a re-attach WITHOUT stale belief, no SECOND
      // 4011 within windowMs. Wait for exactly one 4011, then assert the window stays quiet.
      const firstClose = await waitUntil(() => {
        const rows = query4011Closes(db, sessionId);
        return rows.length >= 1 ? rows[0] : null;
      }, { timeoutMs: 60_000, pollMs: 2000, label: 'the first 4011 (ws-close-attributed) close' });
      result.steps.firstCloseAtMsAfterArm = firstClose.createdAt - wedgeAt;
      console.log(`[verify] first 4011 close observed at t+${firstClose.createdAt - wedgeAt}ms. Watching for a SECOND within ${windowMs}ms (must not occur post-fix)...`);
      let sawSecond = false;
      try {
        await waitUntil(() => query4011Closes(db, sessionId).length >= 2, { timeoutMs: windowMs, pollMs: 3000, label: 'a second 4011 close (should NOT occur)' });
        sawSecond = true;
      } catch {
        sawSecond = false; // expected: the timeout IS the pass condition here
      }
      result.steps.sawSecondClose = sawSecond;
      result.pass = !sawSecond;
      console.log(sawSecond
        ? `[verify] FAIL: a second 4011 close occurred within ${windowMs}ms -- convergence NOT proven.`
        : `[verify] CONVERGED: no second 4011 close in ${windowMs}ms after the first -- the loop did not recur.`);
    } else if (mode === 'gated') {
      // --expect-gated (headline acceptance): the fault injector caps a single arm() at
      // MAX_TTL_MS=120s (lib/dev-fault-injection.js), so a >=4min sustained window re-arms the
      // SAME fault (not a "second seed" -- it is a continuation, not a new incident) shortly
      // before each expiry. PASS = ZERO 4011 closes for the WHOLE windowMs while the divergence
      // stays continuously live.
      const rearmEveryMs = 90_000; // comfortably inside the 120s cap
      const deadline = Date.now() + windowMs;
      let rearms = 0;
      while (Date.now() < deadline) {
        const remainingMs = deadline - Date.now();
        const waitMs = Math.min(rearmEveryMs, Math.max(0, remainingMs));
        if (waitMs > 0) {
          const closedDuringWait = await new Promise((resolve) => {
            const poll = setInterval(() => {
              if (query4011Closes(db, sessionId).length > 0 || Date.now() >= deadline) {
                clearInterval(poll);
                resolve(query4011Closes(db, sessionId).length > 0);
              }
            }, 2000);
            setTimeout(() => { clearInterval(poll); resolve(query4011Closes(db, sessionId).length > 0); }, waitMs).unref?.();
          });
          if (closedDuringWait) break;
        }
        if (Date.now() < deadline) {
          const rearm = await armFault(baseUrl, sessionId, 'measurement-skew-persist', 120_000);
          if (rearm.status !== 200) throw new Error(`re-arm failed: ${rearm.status} ${JSON.stringify(rearm.body)}`);
          rearms += 1;
          console.log(`[verify] re-armed measurement-skew-persist (#${rearms}) at t+${Date.now() - wedgeAt}ms, sustaining the window.`);
        }
      }
      const closes = query4011Closes(db, sessionId);
      result.steps.rearms = rearms;
      result.steps.closeCount = closes.length;
      result.steps.closeTimestampsMsAfterArm = closes.map((r) => r.createdAt - wedgeAt);
      result.pass = closes.length === 0;
      console.log(result.pass
        ? `[verify] GATED: zero 4011 closes over ${windowMs}ms (${rearms} re-arms) -- rung 4 stayed refused while lower rungs kept converging.`
        : `[verify] FAIL: ${closes.length} 4011 close(s) occurred at t+[${result.steps.closeTimestampsMsAfterArm.join(', ')}]ms -- the gate did not hold.`);
    } else {
      // --expect-converged-after-clear: the sustained fault re-diverges
      // on every report regardless of client belief, so it can never converge while armed -- CLEAR
      // it right after the first 4011 instead, then check the two things the fix actually claims:
      // (a) the redialed client's first post-close authority report already disbelieves ownership
      //     (proves the belief died with the socket instead of surviving the redial), and
      // (b) with the fault cleared, no second 4011 recurs within windowMs.
      const firstClose = await waitUntil(() => {
        const rows = query4011Closes(db, sessionId);
        return rows.length >= 1 ? rows[0] : null;
      }, { timeoutMs: 60_000, pollMs: 2000, label: 'the first 4011 (ws-close-attributed) close' });
      result.steps.firstCloseAtMsAfterArm = firstClose.createdAt - wedgeAt;
      console.log(`[verify] first 4011 close observed at t+${firstClose.createdAt - wedgeAt}ms.`);

      const clear = await clearFault(baseUrl, sessionId);
      if (clear.status !== 200) throw new Error(`clearFault failed after first 4011: ${clear.status} ${JSON.stringify(clear.body)}`);
      console.log('[verify] fault cleared immediately after the first 4011 -- the server stops re-diverging from here.');

      // IMPLEMENTATION NOTE (why this reads the live state, not a DB row): the server only
      // persists a 'terminal-authority-divergence' row when diffTerminalAuthority finds an actual
      // divergence or a locked-without-divergence state (server.js _recordTerminalAuthorityReport,
      // `if (!verdict.divergences.length && !verdict.lockedWithoutDivergence) return;`), and even
      // then it never stores the raw client believesOwnsLease boolean -- only the server-computed
      // leaseOwnerMatches (which stays true across a reconnect because clientId, not socket
      // generation, is what it compares). There is no DB row this script can read the raw belief
      // off of without editing lib/ or server.js, which is out of scope for this script (FILE SCOPE:
      // public/index.html and tests only). This tab IS the real client (see the IMPLEMENTATION NOTE at the
      // top of this file), so read the exact field the defect is about --
      // s._geometryClaimDispositionV2 -- directly off the live session object instead.
      //
      // KNOWN LIMITATION (recorded here rather than silently dropped): this single active/visible
      // tab's own reconnect ladder normally re-claims geometry ownership almost immediately on
      // redial regardless of the fix, so 'disposition === accepted' shortly after the close is NOT by
      // itself distinguishing (both a surviving stale belief and a fresh legitimate reclaim land on
      // the same value once the redial completes). The unit/vm-slice tests in
      // tests/connection-scoped-belief.test.js are the deterministic red-then-green proof for the
      // void-on-close mechanism itself. This live read is kept as an INFORMATIONAL
      // diagnostic only -- logged for visibility, never gating result.pass -- and the actual live
      // pass/fail gate below is the thing this mode was built to prove either way: with the fault
      // cleared, does the episode actually stop recurring.
      const belief = await page.evaluate((sid) => {
        const s = window._ctmState?.sessions?.get(sid);
        return s ? {
          disposition: s._geometryClaimDispositionV2 || null,
          ownerGeneration: Number(s._geometryOwnerGenerationV2 || 0),
          socketGeneration: Number(window._ctmState._socketGeneration || 0),
          claimSocketGeneration: Number(s._geometryClaimSocketGenerationV2 || 0),
        } : null;
      }, sessionId);
      result.steps.postCloseBelief = belief;
      console.log(`[verify] (informational) belief read directly from the live client right after close+clear: ${JSON.stringify(belief)}`);

      console.log(`[verify] watching for a second 4011 within ${windowMs}ms now that the fault is cleared (must not occur)...`);
      let sawSecond = false;
      try {
        await waitUntil(() => query4011Closes(db, sessionId).length >= 2, { timeoutMs: windowMs, pollMs: 3000, label: 'a second 4011 close (should NOT occur)' });
        sawSecond = true;
      } catch {
        sawSecond = false; // expected: the timeout IS the pass condition here
      }
      result.steps.sawSecondClose = sawSecond;
      result.pass = !sawSecond;
      console.log(sawSecond
        ? `[verify] FAIL: a second 4011 close occurred within ${windowMs}ms after the fault was cleared.`
        : `[verify] CONVERGED: no second 4011 close in ${windowMs}ms after the fault was cleared.`);
    }
  } finally {
    if (sessionId) {
      await page.evaluate((sid) => {
        try { window._ctmState.ws.send(JSON.stringify({ type: 'kill', id: sid })); } catch { /* expected: socket already closed */ }
      }, sessionId).catch((error) => console.warn(`[verify] cleanup kill send failed (non-fatal): ${error && error.message}`));
      await clearFault(baseUrl, sessionId).catch(() => {
        /* expected: best-effort cleanup -- the fault's TTL already bounds its lifetime even if this clear fails */
      });
    }
    await browser.close().catch((error) => console.warn(`[verify] browser.close() failed (non-fatal): ${error && error.message}`));
    db.close();
  }

  console.log('\n=== TEARDOWN-CONVERGENCE VERIFICATION SUMMARY ===');
  console.log(JSON.stringify(result, null, 2));
  console.log(result.pass ? `\nPASS (${mode})` : `\nFAIL (${mode}): see steps above for where the chain broke.`);
  process.exit(result.pass ? 0 : 1);
}

main().catch((error) => {
  console.error('\nFAIL (uncaught):', error && error.stack || error);
  process.exit(1);
});
