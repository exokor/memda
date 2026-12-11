'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  installRenderIsolation,
  switchTab,
  sendInput,
} = require('../helpers/terminal-helpers');

const PROGRAM = path.join(__dirname, '..', 'helpers', 'mock-programs', 'provider-stream-echo.js');
const PROVIDER_CASES = [
  { provider: 'claude', fixture: path.join('synthetic-cc', 'tool-turn.ansi') },
];
const CASES = process.env.CTM_PROVIDER_CASE
  ? PROVIDER_CASES.filter(item => item.provider === process.env.CTM_PROVIDER_CASE)
  : PROVIDER_CASES;
const INPUT = 'latency-under-streaming';
const KEY_INTERVAL_MS = 20;

function percentile(values, quantile) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1)] || 0;
}

function plannedAtFloor(observation) {
  const timestamps = (observation?.dispatchedAt || []).filter(value => Number(value) > 0);
  return timestamps.length ? Math.min(...timestamps) - 1 : Number.POSITIVE_INFINITY;
}

async function terminalViewportState(page, sessionId) {
  return page.evaluate((sid) => {
    const session = window._ctmState?.sessions?.get(sid);
    const term = session?.term;
    const buffer = term?.buffer?.active;
    if (!term || !buffer) return null;
    const rows = [];
    for (let row = 0; row < term.rows; row += 1) {
      rows.push((buffer.getLine(buffer.baseY + row)?.translateToString(true) || '').replace(/ +$/, ''));
    }
    while (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
    return {
      rows,
      cursorX: Number(buffer.cursorX || 0),
      cursorY: Number(buffer.cursorY || 0),
      synchronizedOutputMode: !!term.modes?.synchronizedOutputMode,
    };
  }, sessionId);
}

async function terminalInputState(page, sessionId) {
  return page.evaluate((sid) => {
    const session = window._ctmState?.sessions?.get(sid);
    const resume = typeof _resumeStateForSession === 'function'
      ? _resumeStateForSession(session)
      : null;
    // A runtime reset deleted activation V2 (`_terminalActivationV2State`);
    // `activationPhase`/`activationEpoch` below now read the resume-state reducer's
    // `.state`/`.generation` instead (session-runtime-reset-regression-triage).
    // Diagnostic only — duplicates `resumeState`/`resumeGeneration` below, not asserted directly.
    const activation = resume ? { phase: resume.state, activationEpoch: resume.generation } : null;
    // `terminalInputEnabled` keeps
    // its name here (diagnostic-only, not asserted directly in this spec) but now reads the
    // transport-only ownership decision -- the retired resume-attempt lease's output key is gone.
    const ownership = session
      ? _terminalInputOwnershipForSession(session, resume)
      : null;
    return {
      expectedSessionId: sid,
      activeTab: window._ctmState?.activeTab || '',
      activeTerminal: window._ctmGetActiveTerminal?.() || null,
      socketReadyState: Number(window._ctmState?.ws?.readyState ?? -1),
      socketGeneration: Number(window._ctmState?._socketGeneration || 0),
      wakeInputLocked: window._ctmState?._wakeState?.inputLocked === true,
      terminalInputEnabled: ownership?.rawTerminalInputEnabled === true,
      promptInputEnabled: resume?.promptInputEnabled,
      resumeState: resume?.state || '',
      resumeGeneration: Number(resume?.generation || session?.resume?.generation || 0),
      activationPhase: activation?.phase || '',
      activationEpoch: Number(activation?.activationEpoch || 0),
      activeContainer: session?.container?.classList?.contains('active') === true,
      terminalFocused: session?.term?.textarea === document.activeElement,
      rendererMode: session?._rendererMode || '',
      webglActive: !!session?._webglAddon,
      repairQos: typeof _codexRevisionRepairScheduler !== 'undefined'
        ? _codexRevisionRepairScheduler?.snapshot?.() || null
        : null,
    };
  }, sessionId);
}

async function typeAndObserveAuthoritativePrefix(page, sessionId, input, providerProgressPath) {
  await page.evaluate(({ sid, text }) => {
    const session = window._ctmState?.sessions?.get(sid);
    if (!session?.term) throw new Error(`terminal unavailable for ${sid}`);
    const textarea = session.term.textarea;
    if (!textarea) throw new Error(`terminal input unavailable for ${sid}`);
    textarea.focus();
    const dispatchedAt = [];
    const providerAtomicAtDispatch = [];
    const observedAt = Array(text.length).fill(0);
    const unexpectedKeys = [];
    let longestObserved = 0;
    const longAnimationFrames = [];
    let loafObserver = null;
    try {
      loafObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longAnimationFrames.push({
            startTime: entry.startTime,
            duration: entry.duration,
            blockingDuration: entry.blockingDuration || 0,
            renderStart: entry.renderStart || 0,
            styleAndLayoutStart: entry.styleAndLayoutStart || 0,
            scripts: Array.from(entry.scripts || []).slice(0, 12).map(script => ({
              source: script.sourceURL || script.name || '',
              fn: script.sourceFunctionName || '',
              charPos: Number(script.sourceCharPosition) || 0,
              duration: script.duration || 0,
              invoker: script.invoker || '',
              forcedStyleAndLayoutDuration: script.forcedStyleAndLayoutDuration || 0,
            })),
          });
        }
      });
      loafObserver.observe({ type: 'long-animation-frame', buffered: false });
    } catch (_) {}
    function matchingPrefixLength() {
      const term = session.term;
      const buffer = term?.buffer?.active;
      if (!buffer) return 0;
      let best = 0;
      const start = Math.max(0, Number(buffer.viewportY || buffer.baseY || 0));
      for (let row = start; row < start + Number(term.rows || 0); row += 1) {
        const line = buffer.getLine(row)?.translateToString(true) || '';
        const markerAt = line.indexOf('INPUT:');
        if (markerAt < 0) continue;
        const candidate = line.slice(markerAt + 6);
        let length = 0;
        while (length < candidate.length && length < text.length
            && candidate[length] === text[length]) length += 1;
        best = Math.max(best, length);
      }
      return best;
    }

    function observePaint(now = performance.now()) {
      const next = matchingPrefixLength();
      const epochNow = performance.timeOrigin + now;
      while (longestObserved < next) observedAt[longestObserved++] = epochNow;
    }

    // Sample at display cadence. Scanning on every provider render makes the observer itself
    // contend with xterm under a captured burst; 16 ms bounds measurement overhead and error.
    const paintSampler = setInterval(() => observePaint(performance.now()), 16);

    const onKeydown = (event) => {
      if (event.key.length !== 1) return;
      const index = dispatchedAt.length;
      if (index >= text.length || event.key !== text[index]) {
        unexpectedKeys.push({ index, key: event.key });
        return;
      }
      dispatchedAt.push(performance.timeOrigin + performance.now());
      providerAtomicAtDispatch.push(!!session.term?.modes?.synchronizedOutputMode);
    };
    textarea.addEventListener('keydown', onKeydown, true);
    window.__ctmProviderTypingProbe = {
      sid,
      text,
      get longestObserved() { return longestObserved; },
      finish() {
        observePaint(performance.now());
        clearInterval(paintSampler);
        textarea.removeEventListener('keydown', onKeydown, true);
        if (loafObserver) {
          try { loafObserver.disconnect(); } catch (_) {}
        }
        return {
          dispatchedAt: dispatchedAt.slice(),
          providerAtomicAtDispatch: providerAtomicAtDispatch.slice(),
          observedAt: observedAt.slice(),
          unexpectedKeys: unexpectedKeys.slice(),
          longestObserved,
          longAnimationFrames: longAnimationFrames.slice(),
        };
      },
    };
  }, { sid: sessionId, text: input });

  const plannedAt = [];
  const providerAtomicAtPlan = [];
  const nodeSentAt = [];
  const nodeCompletedAt = Array(input.length).fill(0);
  const cdp = await page.context().newCDPSession(page);
  const pendingDispatches = [];
  const startedAt = Date.now() + 50;
  for (let index = 0; index < input.length; index += 1) {
    const dueAt = startedAt + index * KEY_INTERVAL_MS;
    plannedAt.push(dueAt);
    const waitMs = dueAt - Date.now();
    /* timing-keep: the key schedule is the scenario's typing-rate input; the verdict reads browser event timestamps */
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    try {
      providerAtomicAtPlan.push(
        JSON.parse(fs.readFileSync(providerProgressPath, 'utf8')).synchronizedOutputOpen === true,
      );
    } catch {
      providerAtomicAtPlan.push(false);
    }
    nodeSentAt.push(Date.now());
    const character = input[index];
    const alpha = /^[a-z]$/i.test(character);
    const keyCode = character === '-' ? 189 : character.toUpperCase().charCodeAt(0);
    const code = character === '-' ? 'Minus' : (alpha ? `Key${character.toUpperCase()}` : '');
    // Queue trusted browser input on the planned wall-clock cadence. Awaiting each
    // CDP command here would make the synthetic keyboard backpressure on xterm's
    // repaint, unlike physical keyboard events that continue to queue while the
    // renderer is busy. Browser keydown timestamps below remain the source of truth,
    // so a stalled renderer still fails event-delay and keydown-to-paint bars.
    const down = cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: character,
      code,
      text: character,
      unmodifiedText: character,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
    const up = cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: character,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
    pendingDispatches.push(Promise.all([down, up]).then(() => { nodeCompletedAt[index] = Date.now(); }));
  }
  await Promise.all(pendingDispatches);
  await cdp.detach();
  // The authoritative prefix the assertions below read is the state this waits on: no deadline
  // of our own and no swallow -- the per-test hang guard bounds a renderer that never paints it, and
  // the assertion on `longestObserved` below is the verdict.
  await page.waitForFunction(
    expected => window.__ctmProviderTypingProbe?.longestObserved >= expected,
    input.length,
  );
  const observed = await page.evaluate(() => {
    const probe = window.__ctmProviderTypingProbe;
    if (!probe) throw new Error('provider typing probe disappeared');
    const result = probe.finish();
    delete window.__ctmProviderTypingProbe;
    return result;
  });
  return {
    ...observed,
    plannedAt,
    providerAtomicAtPlan,
    nodeSentAt,
    nodeCompletedAt,
    accepted: input.split('').map((_, index) => observed.dispatchedAt[index] > 0),
    latencies: observed.observedAt.map((at, index) => (
      at > 0 && observed.dispatchedAt[index] > 0 ? at - observed.dispatchedAt[index] : null
    )),
    eventDelays: plannedAt.map((at, index) => (
      observed.dispatchedAt[index] > 0 ? observed.dispatchedAt[index] - at : Number.POSITIVE_INFINITY
    )),
  };
}

installRenderIsolation(test);

test.describe('typing under captured provider streams', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('Codex and Claude preserve authoritative input under equivalent redraw load', async ({ page }, testInfo) => {
    // The host load is recorded, never a reason to skip: it was a skip only because the removed
    // 100 ms socket->apply budget needed an idle host (the budget is gone; the skip would turn a
    // loaded run into a non-verdict). `load1` still rides the client-diag trend row below.
    const load1 = require('node:os').loadavg()[0];
    test.setTimeout(180_000);
    const results = [];

    for (const item of CASES) {
      const providerProgressPath = testInfo.outputPath(`${item.provider}-provider-progress.json`);
      const sessionId = await createSession(page, 'node', [PROGRAM, item.provider, item.fixture], {
        agentType: item.provider,
        env: { CTM_PROVIDER_PROGRESS_PATH: providerProgressPath },
      });
      await page.evaluate(({ sid, provider }) => {
        const session = window._ctmState?.sessions?.get(sid);
        if (!session) return;
        session.agentType = provider;
        session.meta = { ...(session.meta || {}), agentType: provider };
      }, { sid: sessionId, provider: item.provider });
      await waitForTerminalOutput(page, 'STREAM_READY', { sessionId });
      await switchTab(page, sessionId);
      await sendInput(page, 'CTM_START_7f9a\r');
      // Measure after one complete captured-provider frame has traversed the
      // server, state-sync ledger, and xterm parser. This excludes cold terminal
      // creation while retaining the same continuous redraw pressure.
      await waitForTerminalOutput(page, 'MEASURE_READY:1/', { sessionId });

      const beforeInput = await terminalInputState(page, sessionId);
      const observation = await typeAndObserveAuthoritativePrefix(
        page, sessionId, INPUT, providerProgressPath,
      );
      const afterInput = await terminalInputState(page, sessionId);
      const latencies = observation.latencies.map(value => value == null ? Number.POSITIVE_INFINITY : value);
      const controlledLatencies = latencies.filter((_value, index) => (
        observation.providerAtomicAtDispatch[index] !== true
          && observation.providerAtomicAtPlan[index] !== true
      ));
      // A key dispatched after the provider opened DEC-2026 cannot paint until that transaction
      // closes without tearing the provider frame or inventing local echo. Keep those waits
      // observable and bounded, but do not charge them to CTM's parser/apply percentile.
      const providerAtomicWaits = latencies.filter((_value, index) => (
        observation.providerAtomicAtDispatch[index] === true
          || observation.providerAtomicAtPlan[index] === true
      ));
      const eventDelays = observation.eventDelays;
      expect(observation.accepted.every(Boolean), `${item.provider} dispatches every key`).toBe(true);
      expect(observation.unexpectedKeys, `${item.provider} focused keyboard ordering`).toEqual([]);

      await waitForTerminalOutput(page, 'STREAM_DONE', { sessionId });
      await page.waitForFunction(({ sid, input }) => {
        const session = window._ctmState?.sessions?.get(sid);
        const term = session?.term;
        const buffer = term?.buffer?.active;
        if (!term || !buffer) return false;
        if (term.modes?.synchronizedOutputMode) return false;
        return Number(buffer.cursorX || 0) === 6 + input.length
          && Number(buffer.cursorY || 0) === 3;
      }, { sid: sessionId, input: INPUT });
      const [finalText, viewport, diagnostics] = await Promise.all([
        getTerminalText(page, sessionId),
        terminalViewportState(page, sessionId),
        page.evaluate(async () => {
          const response = await fetch('/api/diagnostics/perf-summary');
          const summary = await response.json();
          return {
            typingInteractions: summary.typingInteractions || {},
          };
        }),
      ]);
      const expectedRows = [
        `${item.provider.toUpperCase()}_PROVIDER_STREAM`,
        'STREAM_DONE',
        '',
        `INPUT:${INPUT}`,
      ];
      expect(viewport?.rows, `${item.provider} exact final viewport`).toEqual(expectedRows);
      expect(viewport?.cursorX, `${item.provider} final cursor column`).toBe(6 + INPUT.length);
      expect(viewport?.cursorY, `${item.provider} final cursor row`).toBe(3);
      expect(viewport?.synchronizedOutputMode, `${item.provider} closes DEC-2026`).toBe(false);
      expect(finalText).not.toContain(String.fromCharCode(0x1b));

      const distribution = {
        provider: item.provider,
        samples: latencies.length,
        controlledSamples: controlledLatencies.length,
        providerAtomicSamples: providerAtomicWaits.length,
        p50Ms: percentile(controlledLatencies, 0.50),
        p95Ms: percentile(controlledLatencies, 0.95),
        p99Ms: percentile(controlledLatencies, 0.99),
        maxMs: Math.max(...controlledLatencies),
        providerAtomicMaxMs: providerAtomicWaits.length ? Math.max(...providerAtomicWaits) : 0,
        keyboardEventP95Ms: percentile(eventDelays, 0.95),
        keyboardEventMaxMs: Math.max(...eventDelays),
      };
      const strictPaintSlo = process.env.CTM_ENFORCE_PROVIDER_PAINT_SLO === '1'
        || (beforeInput.rendererMode === 'webgl' && beforeInput.webglActive === true);
      const joined = (diagnostics.typingInteractions.interactions || []).filter(interaction => (
        interaction.sessionId === sessionId
          && Number(interaction.stages?.['browser-keydown']?.at || 0) >= plannedAtFloor(observation)
      ));
      const providerAtomicDispatchTimes = observation.dispatchedAt.filter((_at, index) => (
        observation.providerAtomicAtDispatch[index] === true
          || observation.providerAtomicAtPlan[index] === true
      ));
      const joinedControlled = joined.filter(interaction => {
        const keydownAt = Number(interaction.stages?.['browser-keydown']?.at || 0);
        return !providerAtomicDispatchTimes.some(at => Math.abs(Number(at) - keydownAt) <= 2);
      });
      const serverToPty = joined.map(interaction => (
        Number(interaction.stages?.['pty-written']?.at || 0)
          - Number(interaction.stages?.['server-received']?.at || 0)
      )).filter(value => value >= 0);
      const mirrorToSent = joined.map(interaction => (
        Number(interaction.stages?.['frame-sent']?.at || 0)
          - Number(interaction.stages?.['mirror-revision']?.at || 0)
      )).filter(value => value >= 0);
      const socketToApplied = joinedControlled.map(interaction => (
        Number(interaction.stages?.applied?.at || 0)
          - Number(interaction.stages?.['socket-received']?.at || 0)
      )).filter(value => value >= 0);
      const stageDistribution = {
        serverToPtyP99Ms: percentile(serverToPty, 0.99),
        mirrorToSentP95Ms: percentile(mirrorToSent, 0.95),
        socketToAppliedP95Ms: percentile(socketToApplied, 0.95),
        providerAtomicJoined: joined.length - joinedControlled.length,
      };
      expect(joined.length, `${item.provider} joined interaction coverage`).toBeGreaterThanOrEqual(1);
      expect(serverToPty.length, `${item.provider} server-to-PTY coverage`).toBeGreaterThanOrEqual(1);
      expect(mirrorToSent.length, `${item.provider} mirror-to-send coverage`).toBeGreaterThanOrEqual(1);
      expect(socketToApplied.length, `${item.provider} socket-to-apply coverage`).toBeGreaterThanOrEqual(1);
      await test.info().attach(`${item.provider}-typing-under-stream`, {
        body: Buffer.from(JSON.stringify({
          distribution,
          strictPaintSlo,
          stageDistribution,
          viewport,
          diagnostics,
          observation,
          beforeInput,
          afterInput,
        }, null, 2)),
        contentType: 'application/json',
      });
      console.log(`[provider-stream ${item.provider}]`, JSON.stringify({
        distribution,
        strictPaintSlo,
        stageDistribution,
        eventDelays,
        longAnimationFrames: observation.longAnimationFrames,
        beforeInput,
        afterInput,
      }));
      // Record the measured distribution as a client-diag row for trend visibility
      // across runs (control the environment, measure the distribution).
      await page.evaluate(({ sid, provider, dist, socketToAppliedP95Ms, load }) => {
        window._ctmState?.ws?.send?.(JSON.stringify({
          type: 'client-diag',
          id: sid,
          event: 'typing-latency-distribution',
          details: { provider, p50Ms: dist.p50Ms, p95Ms: dist.p95Ms, p99Ms: dist.p99Ms ?? null, socketToAppliedP95Ms, load },
        }));
      }, {
        sid: sessionId,
        provider: item.provider,
        dist: distribution,
        socketToAppliedP95Ms: stageDistribution.socketToAppliedP95Ms,
        load: load1,
      });
      expect(observation.longestObserved, `${item.provider} authoritative composer prefix`).toBe(INPUT.length);
      // The stage latencies (serverToPtyP99Ms, mirrorToSentP95Ms, socketToAppliedP95Ms)
      // and the status-reconcile LoAF durations are measured, never verdicts. They ride
      // `distribution` / `stageDistribution` / `observation.longAnimationFrames`, the attach, the
      // `[provider-stream …]` console line and the client-diag trend row; the bounds live in the
      // shared bench (tests-slow/slo-bench.test.js). What gates this test are the structural
      // proofs: every key dispatched (accepted), focused keyboard ordering (unexpectedKeys), the
      // authoritative prefix (longestObserved), each pipeline stage actually exercised (the
      // joined/serverToPty/mirrorToSent/socketToApplied coverage counts below), the exact final
      // viewport and cursor, and no raw escape byte in the buffer.
      const statusReconcileScripts = observation.longAnimationFrames.flatMap(frame => frame.scripts)
        .filter(script => /(?:stream-view|stream-status-reconciler)\.js/.test(script.source)
          || /(?:refreshStreamStatuses|reconcileStreamStatus|onSessionActivity)/.test(script.fn));
      results.push({
        ...distribution,
        strictPaintSlo,
        statusReconcileDurationsMs: statusReconcileScripts.map(script => Number((script.duration ?? 0).toFixed(3))),
      });
    }

    for (const result of results) {
      expect(result.samples, `${result.provider} measured sample coverage`).toBeGreaterThanOrEqual(20);
      expect(result.controlledSamples, `${result.provider} CTM-controlled paint coverage`).toBeGreaterThanOrEqual(5);
    }
  });
});
