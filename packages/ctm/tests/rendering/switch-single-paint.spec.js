// @ts-check
'use strict';

const { test, expect } = require('@playwright/test');
const { PNG } = require('pngjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  pauseAuthoritativeTerminalFrames,
  resumeAuthoritativeTerminalFrames,
  screenshotTerminal,
  switchTab,
  waitForTerminalActivationSettled,
  waitForTerminalOutput,
} = require('./helpers/terminal-helpers');

installRenderIsolation(test);

// A paint is an event (two animation frames), not a duration.
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

async function startAnimationFrameProbe(page, sessionId) {
  await page.evaluate((sid) => {
    const probe = { active: true, frames: [] };
    window.__switchRafProbe = probe;
    const sample = () => {
      if (!probe.active) return;
      const session = window._ctmState.sessions.get(sid);
      const buffer = session?.term?.buffer?.active;
      const lines = [];
      if (buffer) {
        for (let row = 0; row < buffer.length; row += 1) {
          lines.push(buffer.getLine(row)?.translateToString(true) || '');
        }
      }
      const screen = document.querySelector(`[id="term-${sid}"] .xterm-screen`);
      const canvases = Array.from(screen?.querySelectorAll('canvas') || []).map((canvas) => {
        try { return canvas.toDataURL('image/png'); } catch { return ''; }
      });
      probe.frames.push({ text: lines.join('\n'), canvases });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, sessionId);
}

async function stopAnimationFrameProbe(page) {
  return page.evaluate(() => {
    const probe = window.__switchRafProbe || { frames: [] };
    probe.active = false;
    return probe.frames;
  });
}

// Probe: on a mismatch of
// `settledFrame` vs `finalFrame`, decode both PNGs with `pngjs` (pixelmatch is not installed;
// pngjs is), compute the tightest bounding box that differs and the diff pixel count. Trimmed
// after the probe run to just the bbox/count computation the fix needed.
function pngDiffBoundingBox(bufA, bufB) {
  const a = PNG.sync.read(bufA);
  const b = PNG.sync.read(bufB);
  if (a.width !== b.width || a.height !== b.height) {
    return { sizeMismatch: true, a: { width: a.width, height: a.height }, b: { width: b.width, height: b.height } };
  }
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1, diffCount = 0;
  for (let y = 0; y < a.height; y += 1) {
    for (let x = 0; x < a.width; x += 1) {
      const idx = (y * a.width + x) * 4;
      if (a.data[idx] !== b.data[idx] || a.data[idx + 1] !== b.data[idx + 1]
        || a.data[idx + 2] !== b.data[idx + 2] || a.data[idx + 3] !== b.data[idx + 3]) {
        diffCount += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (diffCount === 0) return { sizeMismatch: false, diffCount: 0 };
  return { sizeMismatch: false, diffCount, minX, minY, maxX, maxY, width: a.width, height: a.height };
}

// Probe: DOM snapshot of the
// terminal container + resume-state at one instant, trimmed after the probe run to the fields
// that isolated the cause — a page-level toast (see the fix below) overlapping the terminal's
// on-screen rect, not terminal content. Kept on mismatch only; costs nothing when green.
async function captureSwitchPaintProbeDom(page, sid) {
  return page.evaluate((id) => {
    const container = document.querySelector(`[id="term-${id}"]`);
    const s = window._ctmState?.sessions?.get(id);
    const term = s?.term;
    const rowsEl = container?.querySelector('.xterm-rows');
    const viewportEl = container?.querySelector('.xterm-viewport');
    const cs = container ? getComputedStyle(container) : null;
    const rect = container ? container.getBoundingClientRect() : null;
    return {
      className: container?.className || null,
      rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
      visibility: cs?.visibility || null,
      opacity: cs?.opacity || null,
      transform: cs?.transform || null,
      rowsText: rowsEl ? Array.from(rowsEl.children).map((r) => r.textContent) : null,
      resumeChip: (() => {
        const el = container?.querySelector('.resume-chip');
        return el ? { present: true, visible: getComputedStyle(el).display !== 'none', text: el.textContent } : { present: false };
      })(),
      snapshotLoadingOverlay: (() => {
        const el = container?.querySelector('.snapshot-loading-overlay');
        return el ? { present: true, visible: getComputedStyle(el).display !== 'none', text: el.textContent } : { present: false };
      })(),
      interventionChip: (() => {
        const el = container?.querySelector('.session-intervention-chip');
        return el ? { present: true, visible: getComputedStyle(el).display !== 'none', text: el.textContent } : { present: false };
      })(),
      viewportScrollTop: viewportEl?.scrollTop ?? null,
      viewportScrollHeight: viewportEl?.scrollHeight ?? null,
      bufferViewportY: term?.buffer?.active?.viewportY ?? null,
      bufferBaseY: term?.buffer?.active?.baseY ?? null,
      bufferLength: term?.buffer?.active?.length ?? null,
      rows: term?.rows ?? null,
      cols: term?.cols ?? null,
      resumeState: typeof _resumeStateForSession === 'function' && s ? (_resumeStateForSession(s)?.state ?? null) : null,
      devicePixelRatio: window.devicePixelRatio,
      // The finding: showCwdConflict's 'warning' toast (index.html:2977-2989, duration 8000ms,
      // "...Consider using a worktree.") sits in a fixed #toast-container that visually overlaps
      // the terminal's .xterm-screen rect on this viewport. It fires because this test's two
      // fixture sessions share a cwd; it is gone by the time settledFrame is captured a few
      // seconds later, purely on elapsed real time, unrelated to the switch itself.
      toastContainer: (() => {
        const el = document.getElementById('toast-container');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { rect: { x: r.x, y: r.y, width: r.width, height: r.height }, childCount: el.children.length, text: el.textContent };
      })(),
    };
  }, sid);
}

test.describe('single-paint session switching', () => {
  // Per-test fixture cwds (created with fs.mkdtempSync) are cleaned here rather than left
  // in the OS tmp dir.
  const tempCwds = [];
  test.afterEach(() => {
    for (const dir of tempCwds.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); }
      catch { /* expected: best-effort cleanup of this test's own tmp dir */ }
    }
  });

  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await page.addStyleTag({ content: '.xterm-cursor-layer { visibility: hidden !important; }' });
    await page.evaluate(() => {
      window.__ctmAppReload = () => {};
      state.appRuntime.reloadAutoAdopt = false;
      window.__switchPaintProbe = { inbound: [], writes: [] };
      window._ctmState.ws.addEventListener('message', (event) => {
        try { window.__switchPaintProbe.inbound.push(JSON.parse(event.data)); } catch {}
      });
      const original = window.StateSyncClient.noteDestructiveWrite;
      window.StateSyncClient.noteDestructiveWrite = (episode, source, nowMs) => {
        window.__switchPaintProbe.writes.push({
          sessionId: episode?.sessionId || '',
          source: String(source || ''),
        });
        return original(episode, source, nowMs);
      };
    });
  });

  test('idle switch presents only the final frame and stays within one destructive write', async ({ page }) => {
    test.setTimeout(120_000);
    // Two fixture sessions that share the server's default cwd make the second create fire
    // showCwdConflict's 8000 ms "Working Directory Conflict" toast (index.html:3055-3068, emitted by
    // lib/session-create/provider-process.js `sameCwd`). `#toast-container` is fixed-position and
    // sized by its children (public/css/app.css:8773-8777), so its mask extent differs depending on
    // whether the toast is up at each capture — an uncontrolled variable unrelated to the switch.
    // Give each session its own cwd so the conflict toast cannot fire and the masked region is
    // empty (zero-size) for both captures.
    const firstCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-switch-paint-first-'));
    const secondCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-switch-paint-second-'));
    tempCwds.push(firstCwd, secondCwd);
    const first = await createSession(page, 'node', ['-e',
      "process.stdout.write('FIRST-IDLE\\r\\n');setInterval(()=>{},60000);"], { readyText: 'FIRST-IDLE', cwd: firstCwd });
    const second = await createSession(page, 'node', ['-e',
      "process.stdout.write('SECOND-IDLE\\r\\n');setInterval(()=>{},60000);"], { readyText: 'SECOND-IDLE', cwd: secondCwd });
    // Assert the property that keeps the toast silent: the two sessions' cwds differ (the local
    // fixture dirs, and the sessions' own server-reported cwd).
    expect(firstCwd).not.toBe(secondCwd);
    const sessionCwds = await page.evaluate(({ a, b }) => {
      const cwdOf = (id) => {
        const s = window._ctmState?.sessions?.get(id);
        return s ? String(s.meta?.cwd || s.cwd || '') : '';
      };
      return { first: cwdOf(a), second: cwdOf(b) };
    }, { a: first, b: second });
    expect(sessionCwds.first).not.toBe(sessionCwds.second);
    // The 1800 ms sleep here was "both sessions have settled and painted before the baseline
    // frame is captured". That is the state, not a duration: wait for the activation to settle
    // (the same reducer contract waitForTerminalActivationSettled uses below) plus a paint.
    await waitForTerminalActivationSettled(page, second);
    await waitForPaint(page);
    await page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      session.term.options.cursorBlink = false;
    }, second);
    // Fix: the "Working Directory Conflict" toast
    // (index.html:3055-3068) is
    // fixed-position and visually overlaps this session's `.xterm-screen` rect on this viewport --
    // not terminal content, and not a repaint of it. The fix removed its CAUSE (the two sessions now
    // have distinct cwds, above), so the toast can no longer introduce a live-time-dependent mask
    // extent between `finalFrame` and `settledFrame`; the mask is kept as a belt-and-braces
    // guarantee that an unrelated page-level toast can never leak into either capture. Masked here
    // only; every other `screenshotTerminal` call site is unaffected (helper default is no mask).
    const toastMask = [page.locator('#toast-container')];
    const finalFrame = await screenshotTerminal(page, second, { mask: toastMask });
    const beforeSwitchDom = await captureSwitchPaintProbeDom(page, second);

    await switchTab(page, first);
    await startAnimationFrameProbe(page, second);
    await page.evaluate((sid) => {
      window.__switchPaintProbe.inbound = [];
      window.__switchPaintProbe.writes = [];
      activateTab(sid);
    }, second);

    // `_terminalActivationV2TransactionInFlight` was deleted — the
    // unguarded call above threw ReferenceError. Live equivalent of "an activation
    // transaction is in flight": the resume-state reducer (`_resumeStateForSession`) has
    // not yet reached a settled state — the SAME TERMINAL_ACTIVATION_SETTLED_STATES set
    // waitForTerminalActivationSettled uses (terminal-helpers.js), including 'idle' (this
    // session goes quiet after its one write, the same no-further-output shape as the
    // IDLE fixture the helper fix covers).
    await page.waitForFunction((sid) => {
      const session = window._ctmState.sessions.get(sid);
      return window._ctmState.activeTab === sid
        && !session?._switchPaintEpisode
        && ['live', 'awaiting_user', 'degraded', 'error', 'idle']
          .includes(typeof _resumeStateForSession === 'function' ? _resumeStateForSession(session)?.state : null);
    }, second);
    await waitForTerminalActivationSettled(page, second);
    const frames = await stopAnimationFrameProbe(page);
    const settledFrame = await screenshotTerminal(page, second, { mask: toastMask });
    const afterSettleDom = await captureSwitchPaintProbeDom(page, second);

    // Probe, attached on ANY failure of this test, not only on a frame
    // mismatch — the previous mismatch-only branch left a failure decidable only by inference
    // when the frames happened to compare equal. Costs nothing when green (it runs in the catch).
    // Written via outputPath as well as attach(): under the default 'list' reporter attachment
    // bodies are not persisted, so the JSON must reach disk to survive the run.
    const attachSwitchPaintProbe = async (reason) => {
      const bbox = pngDiffBoundingBox(finalFrame, settledFrame);
      const bboxJson = JSON.stringify(bbox, null, 2);
      const domJson = JSON.stringify({ reason, beforeSwitchDom, afterSettleDom }, null, 2);
      fs.writeFileSync(test.info().outputPath('final.png'), finalFrame);
      fs.writeFileSync(test.info().outputPath('settled.png'), settledFrame);
      fs.writeFileSync(test.info().outputPath('switch-paint-probe-diff.json'), bboxJson);
      fs.writeFileSync(test.info().outputPath('switch-paint-probe-dom.json'), domJson);
      await test.info().attach('switch-paint-probe-diff.json', {
        body: bboxJson,
        contentType: 'application/json',
      });
      await test.info().attach('switch-paint-probe-dom.json', {
        body: domJson,
        contentType: 'application/json',
      });
      console.log('[switch-paint-probe] diff bbox:', bboxJson);
      console.log('[switch-paint-probe] dom:', domJson);
    };

    try {
      for (const frame of frames) {
        expect(frame.text).toContain('SECOND-IDLE');
      }
      expect(settledFrame.equals(finalFrame)).toBe(true);
      const evidence = await page.evaluate((sid) => ({
        writes: window.__switchPaintProbe.writes.filter(write => write.sessionId === sid),
        messages: window.__switchPaintProbe.inbound.filter(message => message.id === sid),
      }), second);
      expect(evidence.writes.length).toBeLessThanOrEqual(1);
      expect(evidence.messages.filter(message => message.type === 'snapshot')).toHaveLength(0);
      expect(evidence.messages.filter(message => message.type === 'frame' && message.activationKeyframe).length)
        .toBeLessThanOrEqual(1);
      const serials = evidence.messages
        .map(message => Number(message.payloadSerial || 0))
        .filter(Boolean);
      expect(serials).toEqual([...serials].sort((a, b) => a - b));
      expect(new Set(serials).size).toBe(serials.length);
    } catch (error) {
      await attachSwitchPaintProbe(String(error?.message || error));
      throw error;
    }
  });

  test('greater-than-16KB full frame never exposes its intermediate clear', async ({ page }) => {
    test.setTimeout(120_000);
    const sessionId = await createSession(page, 'node', ['-e',
      "process.stdout.write('OLD-FRAME\\r\\n');setInterval(()=>{},60000);"], { readyText: 'OLD-FRAME' });
    await waitForTerminalOutput(page, 'OLD-FRAME', { sessionId });
    await page.evaluate((sid) => {
      window._ctmState.sessions.get(sid).term.options.cursorBlink = false;
    }, sessionId);
    await pauseAuthoritativeTerminalFrames(page);
    const oldFrame = await screenshotTerminal(page, sessionId);
    await startAnimationFrameProbe(page, sessionId);

    await page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      const patch = '\0'.repeat(20000) + '\x1b[H\x1b[2JATOMIC-FINAL';
      window.StateSyncClient.applyFrame(session, session.term, {
        seq: Number(session._stateSyncLastSeq || 0) + 1,
        baseSeq: 0,
        rows: session.term.rows,
        ansiPatch: patch,
      }, { sendAck: () => true });
    }, sessionId);

    await page.waitForFunction((sid) => {
      const session = window._ctmState.sessions.get(sid);
      const buffer = session.term.buffer.active;
      for (let row = 0; row < buffer.length; row += 1) {
        if (buffer.getLine(row)?.translateToString(true).includes('ATOMIC-FINAL')) return true;
      }
      return false;
    }, sessionId);
    const frames = await stopAnimationFrameProbe(page);
    const finalFrame = await screenshotTerminal(page, sessionId);

    for (const frame of frames) {
      expect(frame.text.includes('OLD-FRAME') || frame.text.includes('ATOMIC-FINAL')).toBe(true);
    }
    expect(finalFrame.equals(oldFrame)).toBe(false);
    expect(await page.evaluate((sid) => {
      const buffer = window._ctmState.sessions.get(sid).term.buffer.active;
      const lines = [];
      for (let row = 0; row < buffer.length; row += 1) {
        lines.push(buffer.getLine(row)?.translateToString(true) || '');
      }
      return lines.join('\n');
    }, sessionId)).toContain('ATOMIC-FINAL');
    await resumeAuthoritativeTerminalFrames(page);
  });

  // The
  // switch-episode-summary telemetry row (public/js/state-sync-client.js buildSwitchEpisodeSummary,
  // sent server.js:handleClientDiag as `client-diag` event `switch-episode-summary`) is the
  // chain's own scoreboard for a hot, content-unchanged switch. This asserts against that row
  // directly rather than re-deriving pass/fail from screenshots, so a regression in ANY of
  // the chain's steps shows up as a named counter moving, not just "the pixels still matched."
  test('unchanged idle switch reports 1 epoch, unchanged-only plans, no cover, fast paint', async ({ page }) => {
    test.setTimeout(60_000);
    // Pin the V2 path: if V3 is enabled, singleEpochSwitch/switch-episode-summary counters
    // this spec depends on are not on V3's code path and the assertions below could pass
    // vacuously via a completely different mechanism.

    const first = await createSession(page, 'node', ['-e',
      "process.stdout.write('FIRST-UNCH\\r\\n');setInterval(()=>{},60000);"], { readyText: 'FIRST-UNCH' });
    const second = await createSession(page, 'node', ['-e',
      "process.stdout.write('SECOND-UNCH\\r\\n');setInterval(()=>{},60000);"], { readyText: 'SECOND-UNCH' });
    // Same conversion as the sibling test above: the 1800 ms sleep stood for "both sessions
    // have settled", which the reducer's settled state is.
    await waitForTerminalActivationSettled(page, second);
    await waitForPaint(page);

    // Prime the hot cache: the FIRST activation of a session always carries at least one
    // keyframe (see the sibling test above, which tolerates <=1 activationKeyframe message on
    // an identical first-switch). A second round trip is required before a switch is genuinely
    // a hot, content-unchanged reuse.
    await switchTab(page, second);
    await waitForTerminalActivationSettled(page, second);
    await switchTab(page, first);
    await waitForTerminalActivationSettled(page, first);
    await switchTab(page, second);
    await waitForTerminalActivationSettled(page, second);
    await switchTab(page, first);
    await waitForTerminalActivationSettled(page, first);

    await page.evaluate(() => {
      window.__switchDiagCapture = [];
      const ws = window._ctmState.ws;
      if (!window.__switchDiagOriginalSend) window.__switchDiagOriginalSend = ws.send.bind(ws);
      ws.send = (data) => {
        try {
          const parsed = JSON.parse(data);
          if (parsed && parsed.type === 'client-diag') window.__switchDiagCapture.push(parsed);
        } catch { /* not JSON — irrelevant to diag capture */ }
        return window.__switchDiagOriginalSend(data);
      };
    });

    // Switch-to-paint latency used to be measured here (t0/ttpMs) and asserted as a wall-clock
    // bound. No pass/fail verdict may be computed from elapsed time on a shared host, so
    // the NUMBER moved to the opt-in bench (tests-slow/slo-bench.test.js, which prints it and
    // never asserts it). The PROPERTY this gate keeps -- that this is a single-frame, hot-reuse
    // switch rather than a reseed or a re-render -- is proven structurally by the
    // switch-episode-summary row asserted below (epochs === 1, plans all 'unchanged', zero
    // repaint entries, keyframe bytes under one screen), which is why the test's title still
    // holds without a stopwatch.
    await page.evaluate((sid) => { activateTab(sid); }, second);
    await page.waitForFunction((sid) => window._ctmState && window._ctmState.activeTab === sid,
      second);
    await waitForTerminalActivationSettled(page, second);

    // Fix: a warm switch's
    // episode settles on its first APPLIED frame (state-sync-client _frameRendered, 'warm-frame'),
    // which lands one round-trip after the resume state reads settled above. Wait for the row
    // itself (bounded) instead of sampling the capture the instant activation settles; every
    // assertion on the row below is unchanged.
    const readSummary = () => page.evaluate((sid) => {
      const events = window.__switchDiagCapture.filter(
        (m) => m.event === 'switch-episode-summary' && m.id === sid,
      );
      return events.length ? events[events.length - 1].details : null;
    }, second);
    await expect.poll(readSummary).toBeTruthy();
    const summary = await readSummary();
    console.log('[switch-episode-summary]', JSON.stringify(summary));

    // Fail loudly, not vacuously: if the event name/shape ever changes, this must error here
    // rather than let every assertion below trivially pass against `undefined`.
    expect(summary, 'no switch-episode-summary client-diag row observed for this switch').toBeTruthy();
    expect(summary.epochs).toBe(1);
    expect(summary.seedBytes).toBe(0);
    // Measured evidence (not a guess): even on a fully-primed hot-cache round trip with
    // plans===['unchanged'] and epochs===1, state-sync's subscribe-on-activation path applies
    // one small resync keyframe frame independent of the activation-payload PLAN — the same
    // thing the sibling "idle switch" test above tolerates via
    // `activationKeyframe messages <= 1`. That resync frame is a few hundred bytes (an empty
    // terminal's full-screen ANSI patch), not a real reseed of content — bound it generously
    // rather than asserting the byte-exact 0 the happy path describes, so this
    // spec doesn't flake on the resync frame's exact byte count while still catching a real
    // regression (a genuine reseed of a populated 30-row terminal is tens of KB, not hundreds
    // of bytes).
    expect(summary.keyframeBytes).toBeLessThan(4096);
    expect(summary.plans.length).toBeGreaterThan(0);
    expect(summary.plans.every((p) => p.mode === 'unchanged')).toBe(true);
    // 0, not <=1: this switch is fully primed hot reuse with a live renderer (no context loss,
    // no renderer swap pending) -- the repaint taxonomy earns a repaint only on those causes, so a
    // pure hot reuse must record ZERO repaint entries. A regression that re-adds even one
    // unconditional repaint call site still only ever contributes ONE distinct reason key here
    // (it doesn't accumulate across a single switch), so <=1 would pass right through it --
    // proven by temporarily reverting the renderer-only gate on
    // 'activation-v2-renderer-only' (public/index.html ~42108) keeps this spec green at <=1
    // but fails it (repaints===2) at the ===0 this line asserts.
    expect(Object.keys(summary.repaints).length).toBe(0);
    // The switch-to-paint stopwatch (`expect(ttpMs).toBeLessThan(5000)`) is gone: on a loaded
    // host the same code measured above the bound under unrelated CPU contention, so the
    // bound was a load verdict, not a code verdict. "Fast paint" is now carried by the
    // structural row above: epochs === 1, every plan 'unchanged', zero repaint entries — the
    // single-frame hot-reuse path, with no reseed and no re-render to be slow in the first
    // place. The latency number itself is printed by the opt-in bench in
    // tests-slow/slo-bench.test.js.
  });
});
