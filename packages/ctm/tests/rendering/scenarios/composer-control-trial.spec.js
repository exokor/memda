'use strict';

const fs = require('node:fs');
const os = require('node:os');
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function percentile(sorted, quantile) {
  if (!sorted.length) return 0;
  return sorted[Math.ceil((sorted.length - 1) * quantile)];
}

function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 0.50),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted[sorted.length - 1] || 0,
  };
}

// The trial's keystroke script, shared by the browser-side driver and the structural assertion.
const WARM_TEXT = 'warmup0123456789abcdefghijklmnop';
const TRIAL_TEXT = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN'.repeat(4);

async function waitForComparableTerminal(page, sessionId) {
  await page.evaluate(id => new Promise((resolve, reject) => {
    const deadline = Date.now() + 15_000;
    let stableTerm = null;
    let stableSince = 0;
    const check = () => {
      const session = window._ctmState?.sessions?.get(id);
      const readiness = session && typeof _resumeStateForSession === 'function'
        ? _resumeStateForSession(session)
        : null;
      // The retired resume-attempt
      // lease's `terminalInputEnabled` output key is gone -- this used to read `== null` as
      // vacuously-true once absent (the "vacuous pass" pattern), silently defeating the
      // check. Read the live transport-only ownership decision instead.
      const ownership = session
        ? _terminalInputOwnershipForSession(session, readiness)
        : null;
      const ready = !!session?.term
        && window._ctmState.activeTab === id
        && session.term.options.disableStdin !== true
        && window._ctmState.ws?.readyState === 1
        && ownership?.rawTerminalInputEnabled === true;
      if (ready && stableTerm === session.term) {
        if (Date.now() - stableSince >= 750) return resolve();
      } else if (ready) {
        stableTerm = session.term;
        stableSince = Date.now();
      } else {
        stableTerm = null;
        stableSince = 0;
      }
      if (Date.now() >= deadline) return reject(new Error('stable terminal input readiness timeout'));
      setTimeout(check, 50);
    };
    check();
  }), sessionId);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test('published-control terminal composer trial', async ({ page }) => {
  test.skip(!process.env.CTM_COMPOSER_TRIAL_OUTPUT, 'opt-in control lane: set CTM_COMPOSER_TRIAL_OUTPUT (bin/compare-published-composer.js)');
  test.setTimeout(90_000);
  const outputPath = process.env.CTM_COMPOSER_TRIAL_OUTPUT;
  expect(outputPath, 'CTM_COMPOSER_TRIAL_OUTPUT').toBeTruthy();
  await openCTM(page);
  const sessionId = await createSession(page, 'sh', ['-c', 'cat'], { cols: 120, rows: 30 });
  await waitForComparableTerminal(page, sessionId);

  const result = await page.evaluate(async ({ id, warmText, text }) => {
    const session = window._ctmState.sessions.get(id);
    const dispatch = [];
    const longFrames = [];
    let observer = null;
    try {
      observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) longFrames.push({
          duration: entry.duration,
          blockingDuration: entry.blockingDuration || 0,
          scripts: Array.from(entry.scripts || []).slice(0, 4).map(script => ({
            source: String(script.sourceURL || script.name || '').split('/').slice(-2).join('/'),
            fn: String(script.sourceFunctionName || ''),
            duration: script.duration || 0,
          })),
        });
      });
      observer.observe({ type: 'long-animation-frame', buffered: false });
    } catch {}
    const bufferText = () => {
      const buffer = session.term.buffer.active;
      let value = '';
      for (let row = 0; row < buffer.length; row += 1) {
        value += buffer.getLine(row)?.translateToString(true) || '';
      }
      return value;
    };
    const waitForText = expected => new Promise(resolve => {
      const startedAt = performance.now();
      const check = () => {
        if (bufferText().includes(expected)) return resolve(performance.now() - startedAt);
        if (performance.now() - startedAt >= 3000) return resolve(-1);
        requestAnimationFrame(check);
      };
      check();
    });

    let warmPrefix = '';
    for (const character of warmText) {
      session.term.input(character, true);
      warmPrefix += character;
      // The buffer showing this character IS the barrier — no pacing sleep on top of it.
      await waitForText(warmPrefix);
    }
    // Clear the long-frame collector at a paint boundary (two animation frames), so the
    // warm-up frames have been reported before the measured run starts. An event, not a delay.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    longFrames.length = 0;

    const presentation = [];
    const slowSamples = [];
    let prefix = warmText;
    for (let index = 0; index < text.length; index += 1) {
      const character = text[index];
      const startedAt = performance.now();
      session.term.input(character, true);
      dispatch.push(performance.now() - startedAt);
      prefix += character;
      const latency = await waitForText(prefix);
      presentation.push(latency);
      if (latency < 0 || latency > 200) {
        slowSamples.push({
          index,
          character,
          latency,
          cols: session.term.cols,
          cursorX: session.term.buffer.active.cursorX,
          cursorY: session.term.buffer.active.cursorY,
          visibleText: bufferText().slice(-256),
        });
      }
      // Match a 10 cps sustained-composition load instead of creating
      // an artificial producer flood that a human keyboard cannot generate.
      /* timing-keep: the trial's offered load (10 cps) is the measured workload, compared across builds by bin/compare-published-composer.js; it orders nothing */
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    observer?.disconnect();
    // `finalText` is the structural evidence: the visible buffer after the whole trial.
    return { dispatch, presentation, slowSamples, finalText: bufferText(), longFrames: longFrames.slice(-20) };
  }, { id: sessionId, warmText: WARM_TEXT, text: TRIAL_TEXT });

  const presentationTimeouts = result.presentation.filter(value => value < 0).length;
  const row = {
    label: String(process.env.CTM_COMPOSER_CONTROL_LABEL || ''),
    trialIndex: Number(process.env.CTM_COMPOSER_CONTROL_TRIAL_INDEX || -1),
    dispatch: distribution(result.dispatch),
    // Xterm's buffer is the user-visible contract available in both builds.
    terminalBufferPresentation: {
      ...distribution(result.presentation.filter(value => value >= 0)),
      timeouts: presentationTimeouts,
    },
    hostLoad: os.loadavg()[0] / Math.max(1, os.cpus().length),
    longFrames: result.longFrames,
    slowSamples: result.slowSamples,
  };
  fs.writeFileSync(outputPath, JSON.stringify(row, null, 2) + '\n');
  console.log('[composer-control-trial]', JSON.stringify(row));
  expect(result.dispatch.length).toBe(200);
  expect(result.presentation.length).toBe(200);
  const quiet = row.hostLoad <= Number(process.env.CTM_CONTROL_QUIET_LOAD_MAX || 0.5);
  if (!quiet) {
    test.info().annotations.push({ type: 'NOT-MEASURED', description: `hostLoad=${row.hostLoad.toFixed(3)}` });
    test.skip(true, `NOT-MEASURED: host load ${row.hostLoad.toFixed(3)} is not quiet`);
  }
  // Structural proof of the property the deleted latency bounds stood for: every keystroke the
  // trial dispatched reached the visible terminal buffer, in order, with no character dropped.
  // This is a verdict on the state, not on elapsed time. The p50/p95/p99/max distributions are
  // written to outputPath above and printed; their limits (presentation p95 100 ms / p99 200 ms /
  // max 3000 ms / 0 deadline misses, handler p95 1 ms / p99 2 ms) are enforced over the same rows
  // by lib/published-composer-control.js:123-157 — the comparison tool that consumes this file.
  expect(result.finalText).toContain(WARM_TEXT + TRIAL_TEXT);
});
