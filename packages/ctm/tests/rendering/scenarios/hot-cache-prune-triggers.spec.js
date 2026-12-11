'use strict';

// Hot-cache prune triggers (visibility and timer) and the evicted-record TTL.
//
// Contract: a LIVE
// session (`!s._exited`) that falls past the hot-cache budget is NEVER disposed -- it only
// loses its WebGL renderer via `_releaseWarmTerminalRenderer` (buffer + DOM + xterm core stay
// resident) and does NOT count toward `disposedCount`. Only an EXITED session
// (`s._exited === true`, set by `onExit` in public/index.html ~line 23147, which keeps the
// terminal + container so the user can still read final output) is eligible for a full
// `_scheduleTerminalHotCacheEviction` -> `_disposeTerminalForHotCache` dispose.
//
// The tests below therefore build their eviction CANDIDATE as an exited (cold) session, not
// a plain live one -- an all-live set of 4 has nothing eligible to dispose under this
// contract, no matter which trigger (visibility/timer) runs the pruner. The reader-parking
// describe at the bottom of this file likewise uses real exited sessions as its disposal-eligible ones.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  waitForTerminalActivationSettled,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function countLiveTerminals(page) {
  return page.evaluate(() => {
    let live = 0;
    for (const [, s] of window._ctmState.sessions) {
      if (s && s.term && s.meta?.type !== 'memda') live += 1;
    }
    return live;
  });
}

// Sends 'q\r' through the real input path: the PTY is in cooked mode, so stdin reaches the process only at a line end (ICRNL turns \r into the newline that releases 'q').
async function sendExitByte(page, id) {
  await page.evaluate(({ id }) => window.send({ type: 'input', id, data: 'q\r' }), { id });
}

// No private bound: expect.poll({ timeout: 0 }) is bounded by the test's own timeout.
async function waitForExited(page, sessionId) {
  await expect.poll(() => page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    return !!(s && s._exited === true);
  }, sessionId), {
    message: `session ${sessionId} must reach _exited === true before the prune runs`,
    timeout: 0,
  }).toBe(true);
}

// Real sessions each trigger an activation prune on creation, which would dispose the exited
// one before the test's own trigger runs. Stub the pruner while the set is built, then restore
// it once the activation of the last-created session has landed: `_pruneTerminalHotCache` is
// called synchronously on the activation tick (public/index.html:17678/17680, and once per
// createTerminal at public/index.html:14741), so a prune belonging to a still-resolving
// activation is the only one that could still be in flight here. `sid` is the session created
// last -- the one whose activation createSession() just awaited. The wait is an event (the
// resume-state reducer reaching a settled state, plus the helper's two-frame paint barrier),
// not a fixed delay; the spec's own per-test timeout is the only deadline.
async function stubPrune(page) {
  await page.evaluate(() => {
    window.__origPrune = window._pruneTerminalHotCache;
    window._pruneTerminalHotCache = function () {};
  });
}

async function restorePrune(page, sid) {
  await waitForTerminalActivationSettled(page, sid);
  await page.evaluate(() => {
    window._pruneTerminalHotCache = window.__origPrune;
    delete window.__origPrune;
  });
}

// Real live session (never a planted entry): prints its marker, then idles.
async function createLiveSession(page, marker) {
  const sid = await createSession(page, 'node', [
    '-e', `process.stdout.write(${JSON.stringify(marker + '\\n')}); setInterval(()=>{}, 60000)`,
  ], { cols: 100, rows: 24 });
  await waitForTerminalOutput(page, marker, { sessionId: sid });
  return sid;
}

// Real exited session: prints its marker, exits on the byte the test sends, then waits for _exited.
async function createColdSession(page, marker) {
  const sid = await createSession(page, 'node', [
    '-e', `process.stdout.write(${JSON.stringify(marker + '\\n')}); process.stdin.once('data', () => process.exit(0)); process.stdin.resume();`,
  ], { cols: 100, rows: 24 });
  await waitForTerminalOutput(page, marker, { sessionId: sid });
  await sendExitByte(page, sid);
  await waitForExited(page, sid);
  return sid;
}

// Per-session diagnostic: names which session lost its terminal (or was exited).
async function liveDiag(page) {
  return page.evaluate(() => {
    const order = Array.isArray(window._ctmState.terminalHotOrder) ? window._ctmState.terminalHotOrder : [];
    let live = 0;
    const sessions = [];
    for (const [id, s] of window._ctmState.sessions) {
      if (!s || s.meta?.type === 'memda') continue;
      if (s.term) live += 1;
      sessions.push({
        id: String(id).slice(0, 8),
        term: !!s.term,
        exited: !!s._exited,
        exitCode: s._exitCode ?? null,
        status: s.status ?? null,
        hotOrderIndex: order.indexOf(id),
      });
    }
    return { live, sessions };
  });
}

// Polls until live === expected; the failure message carries the last per-session diagnostic
// (expect.poll's message is static, so the last value is kept and re-asserted afterwards).
async function expectLive(page, expected, message, timeout) {
  let last = null;
  try {
    await expect.poll(async () => { last = await liveDiag(page); return last.live; }, { message, timeout }).toBe(expected);
  } catch (err) {
    expect(last && last.live, `${message} :: ${JSON.stringify(last)}`).toBe(expected);
    throw err;
  }
}

// Intercepts outgoing WS 'client-diag' messages (the same technique
// tests/rendering/scenarios/codex-hot-tab-reuse.spec.js uses) rather than round-tripping
// through the server's batched session_diagnostics write (session-diagnostics-batch.js
// flushes off-thread on its own ~1.5s cadence, which is a real durability property worth
// having but an unnecessarily flaky thing for THIS test to depend on) — this proves what
// the client actually put on the wire.
async function captureClientDiagMessages(page) {
  return page.evaluate(() => {
    const ws = window._ctmState.ws;
    window.__diagMessages = [];
    window.__origSend = ws.send.bind(ws);
    ws.send = function (payload) {
      try {
        const msg = JSON.parse(payload);
        if (msg && msg.type === 'client-diag') window.__diagMessages.push(msg);
      } catch { /* not JSON — ignore */ }
      return window.__origSend(payload);
    };
  });
}

async function restoreClientDiagCapture(page) {
  await page.evaluate(() => {
    if (window.__origSend && window._ctmState?.ws) window._ctmState.ws.send = window.__origSend;
    delete window.__origSend;
    delete window.__diagMessages;
  }).catch(() => {});
}

test.describe('hot-cache prune triggers + evicted-record TTL', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('going hidden with NO tab switch prunes exactly 1 (exited) terminal, diag row trigger=visibility', async ({ page }) => {
    test.setTimeout(60000);

    await stubPrune(page);

    // `cold` is a REAL session whose process exits right after printing (no setInterval) --
    // the only kind of session the landed contract (see header comment) will actually
    // dispose. It is created FIRST so it is the oldest entry in terminalHotOrder: `other` and
    // `target` each get touched again as they're created/activated after it, so `cold` sorts
    // to the front of the hot order and is the first (and only) candidate the prune loop's
    // per-sid budget check needs to walk before it is satisfied.
    const cold = await createSession(page, 'node', [
      // The process exits on ONE stdin byte the test sends after it has observed the
      // marker. This replaces a 500 ms setTimeout guess that lost the marker (and the
      // process with it) on loaded hosts; no marker can be lost and no fixed delay is assumed.
      '-e', 'process.stdout.write("COLD_READY\\n"); process.stdin.once("data", () => process.exit(0)); process.stdin.resume();',
    ], { cols: 100, rows: 24 });
    await waitForTerminalOutput(page, 'COLD_READY', { sessionId: cold });
    await sendExitByte(page, cold);
    await waitForExited(page, cold);

    const other = await createSession(page, 'node', [
      '-e', 'process.stdout.write("OTHER_READY\\n"); setInterval(()=>{}, 60000)',
    ], { cols: 100, rows: 24 });
    await waitForTerminalOutput(page, 'OTHER_READY', { sessionId: other });

    // This test uses REAL sessions only. onSessionsList deletes every client session
    // whose id is not in the server's periodic list, so a planted entry vanishes whenever the
    // next list lands -- under load that is inside the prune window and the counts go wrong.
    // `extra` rounds the live count out to 4; it is live (not exited), so the prune can only
    // release its renderer, never its `term`.
    const extra = await createLiveSession(page, 'EXTRA_READY');

    // target is created last so createSession leaves it as the active tab, PROTECTED from
    // eviction. `cold` is the only session in this set the landed contract will dispose.
    const target = await createSession(page, 'node', [
      '-e', 'process.stdout.write("TARGET_READY\\n"); setInterval(()=>{}, 60000)',
    ], { cols: 100, rows: 24 });
    await waitForTerminalOutput(page, 'TARGET_READY', { sessionId: target });
    await restorePrune(page, target);

    const before = await countLiveTerminals(page);
    expect(before, '1 cold + 3 live real sessions must total 4, none pruned yet').toBe(4);

    await captureClientDiagMessages(page);

    // Simulate the tab going hidden: override the read-only `document.hidden` getter and
    // fire the SAME event our new listener subscribes to — no real OS-level backgrounding
    // is available inside a Playwright-controlled page.
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // The diagnostic names which session lost its terminal (or was exited) when the count is off.
    await expectLive(page, 3, 'exactly 1 (exited) terminal must be disposed by the visibility-triggered prune', 10000);

    const [coldTerm, otherTerm, targetTerm, fakeTerm] = await page.evaluate((ids) => ids.map((id) => {
      const s = window._ctmState.sessions.get(id);
      return !!(s && s.term);
    }), [cold, other, target, extra]);
    expect(coldTerm, 'the exited "cold" session must be the one disposed').toBe(false);
    expect(otherTerm, 'the live "other" session must be kept (renderer-only release, per landed contract)').toBe(true);
    expect(targetTerm, 'the active "target" session is protected and must be kept').toBe(true);
    expect(fakeTerm, 'the extra live session must be kept').toBe(true);

    const result = await page.evaluate(() => {
      const rows = window.__diagMessages || [];
      const visibilityRow = rows.find((m) => m.event === 'hot-cache-prune' && m.details?.trigger === 'visibility');
      return { rows, visibilityRow: visibilityRow || null };
    });
    expect(result.visibilityRow, JSON.stringify(result.rows)).toBeTruthy();
    expect(result.visibilityRow.details.disposedCount).toBe(1);

    // Restore visibility for any subsequent test in this file.
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await restoreClientDiagCapture(page);
  });

  test('the evicted-buffer record is released after its 10-minute TTL; re-promoting the exited tab repaints its saved scrollback on activation', async ({ page }) => {
    test.setTimeout(60000);

    // This test deliberately does NOT install the fake clock any more.
    // `page.clock.install()` + `fastForward(10 * 60_000 + 3_000)` fired every pending virtual
    // timer in the page at once, and one of them is not a pure-timer read: the queue-panel
    // draft revalidator (`qpDraftLifetime.schedule(..., 'revalidate', ..., 2000)` ->
    // `loadQpDraftForSession`, public/index.html:37881/37768) calls
    // `qpDraftLifetime.verify` (public/js/root-queue-builder-lifetime.js:306) ->
    // `verifyCurrent` -> `runVerification` (public/js/private-state-scope.js:382), whose three
    // raw reads carry `AbortSignal.timeout(10000)` (private-state-scope.js:115-125).
    // Playwright's clock fakes that signal too, so the jump aborts a read it passes
    // (measured: a signal created before `fastForward(700000)` fires inside the jump),
    // `readJSON` throws, `runVerification`'s catch calls `rejectFor`
    // (private-state-scope.js:171), the runtime sees a non-ready transient snapshot and
    // retires the WHOLE client private state: `retireRootResources()` clears `state.sessions`
    // (public/js/root-private-state-runtime.js:114) and closes the socket with 4001 "private
    // state paused" (:97). The server's session list never carries an EXITED session, so the
    // cleared `target` can never come back, and the poll below then read `null` (not `false`)
    // for its full 60 s -- the flake this test used to show (measured with this trace installed:
    // 1 of 7 runs of this test, i.e. 1 of 36 tests in a `--repeat-each=10` run (the stack was
    // captured then). That retirement belongs to an unrelated
    // subsystem and is not part of the eviction/TTL contract under test, so the TTL is
    // exercised below by ageing the record instead of jumping the wall clock. None of the
    // assertions in this test changed.
    //
    // `target` must be the EXITED (cold) session -- the landed contract (see header
    // comment) only disposes exited sessions, so this is the only way to reach a state with
    // an `_evictedBufferRecord` to test the TTL against. Print the marker, then let the
    // process exit (no setInterval) and wait for `_exited === true` before forcing it to the
    // front of the hot order and pruning.
    const marker = 'TTL_READY';
    const target = await createSession(page, 'node', [
      // Byte-triggered exit -- see the matching note in the visibility-trigger test above.
      '-e', `process.stdout.write(${JSON.stringify(marker + '\\n')}); process.stdin.once('data', () => process.exit(0)); process.stdin.resume();`,
    ], { cols: 100, rows: 24 });
    await waitForTerminalOutput(page, marker, { sessionId: target });
    await sendExitByte(page, target);
    await waitForExited(page, target);

    const other = await createSession(page, 'node', [
      '-e', 'process.stdout.write("OTHER_READY\\n"); setInterval(()=>{}, 60000)',
    ], { cols: 100, rows: 24 });
    await waitForTerminalOutput(page, 'OTHER_READY', { sessionId: other });

    await createLiveSession(page, 'FILL_A_READY');
    await createLiveSession(page, 'FILL_B_READY');

    // Force target out of the hot cache directly (deterministic — mirrors the technique
    // used elsewhere in this file) rather than racing real session creations to fill the
    // remaining budget. Two real live sessions fill the non-protected budget slots; `target`'s own `_exited: true` (set by the real process
    // exit above) is what makes it the dispose candidate.
    await page.evaluate((sid) => {
      if (Array.isArray(window._ctmState.terminalHotOrder)) {
        window._ctmState.terminalHotOrder = window._ctmState.terminalHotOrder.filter((x) => x !== sid);
        window._ctmState.terminalHotOrder.unshift(sid);
      }
      _pruneTerminalHotCache(window._ctmState.activeTab);
    }, target);

    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return !!s.term;
    }, target), { message: 'target must be disposed (evicted) before the TTL test proceeds' }).toBe(false);

    const hasRecord = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return !!(s && s._evictedBufferRecord);
    }, target);
    expect(hasRecord, 'a fresh eviction must leave an _evictedBufferRecord behind').toBe(true);

    // Advance past the 10-minute TTL plus one sweep tick (2s). The sweep compares
    // `Date.now() - capturedAt >= TERMINAL_EVICTED_RECORD_TTL_MS` (public/index.html:10047) on
    // a real 2 s interval (:10057), so moving the record's capture time 11 minutes into the
    // past is exactly equivalent to 11 minutes of real time for this contract -- without the
    // clock jump that tears the client down (see the comment at the top of this test).
    const agedMs = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s._evictedBufferRecord) return null;
      const now = Date.now();
      s._evictedBufferRecord.capturedAt = now - (11 * 60_000);
      return now - Number(s._evictedBufferRecord.capturedAt);
    }, target);
    expect(agedMs, 'the evicted record must still exist so it can be aged past its TTL').toBe(11 * 60_000);

    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return s ? !!s._evictedBufferRecord : null;
    }, target), { message: 'the evicted-buffer record must be released after its TTL' }).toBe(false);

    // Re-promote: switch back to the target tab. After the TTL the record is gone, and an
    // exited session has no PTY to bootstrap from, so tab activation itself must repaint the
    // recreated terminal from the session's retained saved scrollback -- no manual action.
    await page.locator(`#tabbar .tab[data-session-id="${target}"]`).first().click();
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return !!(s && s.term && !s.needsTerminal);
    }, target), { message: 'target must have a freshly created terminal after the tab switch' }).toBe(true);
    await waitForTerminalOutput(page, marker, { sessionId: target });
  });
});

// Separate describe: NO shared beforeEach navigation. The 60s prune timer is a real
// setInterval registered the moment the boot script runs (page load); page.clock.install()
// only virtualizes timers registered AFTER it takes effect on THIS page's realm — a fake
// clock installed after openCTM() has already navigated leaves that pre-existing interval
// running on the real OS clock, un-advanceable by fastForward (this is exactly what the
// first version of this test got wrong: Date.now() reads got faked but the interval itself
// never re-fired, so an assertion at t+70s(virtual) with only 5s(real) elapsed just found 0
// dispositions). Installing the clock BEFORE navigation makes the very first
// setInterval(...) call the boot script makes a virtual one, so fastForward can fire it.
test.describe('hot-cache prune timer trigger — clock installed pre-navigation', () => {
  test('a 60s+ tick with no tab switch prunes exactly 1 (exited) terminal, diag row trigger=timer', async ({ page }) => {
    test.setTimeout(60000);

    await page.clock.install();
    await openCTM(page);

    await page.evaluate(() => {
      window.__origPrune = window._pruneTerminalHotCache;
      window._pruneTerminalHotCache = function () {};
    });

    // Of the 4 sessions created below (while the pruner is stubbed out), the FIRST one
    // is made to exit immediately (no setInterval) -- under the landed contract
    // (see header comment) an exited session is the only kind the timer-triggered prune can
    // actually dispose, and being first also makes it the oldest entry in the hot order.
    const sids = [];
    const markers = ['ONE', 'TWO', 'THREE', 'FOUR'];
    for (let i = 0; i < markers.length; i += 1) {
      const marker = markers[i];
      // First session exits on a stdin byte instead of a keepalive -- see the
      // matching note in the visibility-trigger test above.
      const keepalive = i === 0 ? " process.stdin.once('data', () => process.exit(0)); process.stdin.resume();" : ' setInterval(()=>{}, 60000);';
      const sid = await createSession(page, 'node', [
        '-e', `process.stdout.write(${JSON.stringify(marker + '_READY\\n')});${keepalive}`,
      ], { cols: 100, rows: 24 });
      await waitForTerminalOutput(page, `${marker}_READY`, { sessionId: sid });
      // Confirm the exit lands right after its own creation (matching the first test's structure)
      // instead of waiting until after all 4 sessions exist -- keeps the exit signal check
      // close to the process that actually sent it.
      if (i === 0) {
        await sendExitByte(page, sid);
        await waitForExited(page, sid);
      }
      sids.push(sid);
    }
    const cold = sids[0];

    // See the matching comment on restorePrune above: wait for the activation of the
    // last-created session (sids[3]) to land -- its activation-triggered prune call is the
    // only one that can still be in flight, and it runs synchronously on the activation tick
    // (public/index.html:17678/17680) -- so the parked call lands as a no-op and cannot race
    // the timer trigger this test is proving. An event, not a fixed delay.
    await waitForTerminalActivationSettled(page, sids[sids.length - 1]);

    await page.evaluate(() => {
      window._pruneTerminalHotCache = window.__origPrune;
      delete window.__origPrune;
    });

    expect(await countLiveTerminals(page)).toBe(4);
    await captureClientDiagMessages(page);

    await page.clock.fastForward(70_000);

    await expectLive(page, 3, 'exactly 1 (exited) terminal must be disposed by the timer-triggered prune', 5000);

    const coldTerm = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      return !!(s && s.term);
    }, cold);
    expect(coldTerm, 'the exited (first-created) session must be the one disposed').toBe(false);

    const result = await page.evaluate(() => {
      const rows = window.__diagMessages || [];
      const timerRow = rows.find((m) => m.event === 'hot-cache-prune' && m.details?.trigger === 'timer');
      return { rows, timerRow: timerRow || null };
    });
    expect(result.timerRow, JSON.stringify(result.rows)).toBeTruthy();
    expect(result.timerRow.details.disposedCount).toBe(1);
    await restoreClientDiagCapture(page);
  });
});

// The pruner parks EVERY
// backgrounded reader before it evaluates any of them for disposal, so
// `_disposeTerminalForHotCache`'s own `TerminalHistoryViewport.isActive()` refusal (the
// "defensive fallback... not the expected steady state" branch, runtime-12.js's own comment)
// is never actually reached any more.
test.describe('hot-cache prune parks every backgrounded reader', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('4 sessions, readers open on the 3 backgrounded ones -- one prune tick parks all 3, resident live buffers stay <= TERMINAL_HOT_CACHE_LIMIT, the isActive refusal path is never taken', async ({ page }) => {
    test.setTimeout(60000);

    await stubPrune(page);

    // Two REAL exited sessions (created first so `target` stays the active tab) are eligible
    // for a full dispose; see the visibility-trigger test above on why no planted entries are used.
    const coldA = await createColdSession(page, 'COLD_A_READY');
    const coldB = await createColdSession(page, 'COLD_B_READY');

    const other = await createSession(page, 'node', [
      '-e', 'process.stdout.write("OTHER_READY\\n"); setInterval(()=>{}, 60000)',
    ], { cols: 100, rows: 24 });
    await waitForTerminalOutput(page, 'OTHER_READY', { sessionId: other });

    const target = await createSession(page, 'node', [
      '-e', 'process.stdout.write("TARGET_READY\\n"); setInterval(()=>{}, 60000)',
    ], { cols: 100, rows: 24 });
    await waitForTerminalOutput(page, 'TARGET_READY', { sessionId: target });
    await restorePrune(page, target);

    // `target` is left active (protected); `other` + the 2 exited sessions are the 3
    // BACKGROUNDED sessions this test opens a reader on. The exited ones are eligible for a
    // full dispose; this test's own claim is about PARKING being taken regardless of
    // eviction budget/exited-state, not about that dispose count.
    const backgrounded = [other, coldA, coldB];

    // Attach a controller and mark it as an OPEN reader (active=true) for each backgrounded
    // session -- this test's own stand-in for "a reader left open on a backgrounded tab" (a
    // real archive/transcript reader mount is exercised end to end by
    // unified-history-scroll.spec.js's own reader-parking test; this one is about the PRUNER's
    // parking discipline, not reader geometry).
    await page.evaluate((ids) => {
      window.__isActiveBefore = {};
      for (const id of ids) {
        const c = window.TerminalHistoryViewport.attach(id, { sendDiag: () => {}, getLive: () => null });
        c.active = true;
        c.term = { rows: 24, dispose() {} };
        c.source = 'archive';
        window.__isActiveBefore[id] = window.TerminalHistoryViewport.isActive(id);
      }
    }, backgrounded);
    const before = await page.evaluate(() => window.__isActiveBefore);
    for (const id of backgrounded) expect(before[id], `${id} reader must be open before the prune`).toBe(true);

    await captureClientDiagMessages(page);

    // Same visibility-trigger technique as the first test above.
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await expect.poll(() => page.evaluate((ids) => ids.every((id) => window.TerminalHistoryViewport.isActive(id) === false), backgrounded),
      { message: 'every backgrounded reader must be parked by the prune' }).toBe(true);

    const after = await page.evaluate((ids) => ({
      bookmarks: ids.map((id) => !!window.TerminalHistoryViewport.get(id)?._bookmark),
      stats: window.TerminalHistoryViewport.residentStats(),
    }), backgrounded);
    expect(after.bookmarks, 'a bookmark is kept for every parked reader').toEqual([true, true, true]);
    expect(after.stats.parked).toBeGreaterThanOrEqual(3);
    // NOTE (re-targeted): the two tests above were a STALE spec asserting the
    // pre-reset "dispose a live terminal" contract, since retired -- the pruner itself was
    // correct; the tests
    // now build their eviction candidate as an exited (cold) session, per the header comment
    // at the top of this file. This test's own claim is READER parking, proven above and by
    // the diag row below, and is unaffected by that retargeting.

    const result = await page.evaluate(() => {
      const rows = window.__diagMessages || [];
      const row = rows.find((m) => m.event === 'hot-cache-prune' && m.details?.trigger === 'visibility');
      return { rows, row: row || null };
    });
    expect(result.row, JSON.stringify(result.rows)).toBeTruthy();
    // The pruner's own rollup gains residentStats()'s four fields.
    expect(result.row.details.parked).toBeGreaterThanOrEqual(3);
    expect(typeof result.row.details.readers).toBe('number');
    expect(typeof result.row.details.residentRows).toBe('number');
    expect(typeof result.row.details.residentPages).toBe('number');

    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await restoreClientDiagCapture(page);
  });
});

// The
// prune pass must protect the tab the user is READING, not only the id its caller hands in.
// `createTerminal` (public/index.html:14908) prunes with the id of the terminal it just built,
// and a sessions-list update builds BACKGROUND terminals through `_ensureTerminalSessionClientShape`
// (public/js/terminal/runtime-20.js), so the id it passes is a background session — not
// `state.activeTab`. Without this guard the on-screen tab's reader was unprotected and got
// parked (view snapped to the bottom) on every background terminal creation.
test.describe('hot-cache prune protects the active tab', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('a prune run carrying a BACKGROUND id never parks the reader of the tab on screen', async ({ page }) => {
    test.setTimeout(60000);

    await stubPrune(page);

    // `other` is created first, so the session created last (`target`) is left as the active
    // tab — the tab "on screen" in this test.
    const other = await createLiveSession(page, 'OTHER_READY');
    const target = await createLiveSession(page, 'TARGET_READY');
    await restorePrune(page, target);

    // A reader left OPEN on the on-screen tab: the exact state the user is in when a
    // background terminal is created (real archive/transcript reader mounts are exercised by
    // unified-history-scroll.spec.js; this test is about the PRUNER's protection set).
    await page.evaluate((id) => {
      const c = window.TerminalHistoryViewport.attach(id, { sendDiag: () => {}, getLive: () => null });
      c.active = true;
      c.term = { rows: 24, dispose() {} };
      c.source = 'archive';
    }, target);
    expect(await page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), target),
      'the on-screen reader must be open before the prune').toBe(true);
    expect(await page.evaluate(() => window._ctmState.activeTab), 'target must be the active tab')
      .toBe(target);

    // Exactly what createTerminal does for a BACKGROUND terminal (public/index.html:14908):
    // the id passed as `activeId` is NOT the tab on screen.
    await page.evaluate((o) => window._pruneTerminalHotCache(o), other);

    expect(await page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), target),
      'the active tab reader must survive a prune whose activeId is a background session').toBe(true);
  });
});
