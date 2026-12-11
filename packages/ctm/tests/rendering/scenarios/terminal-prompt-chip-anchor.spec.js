'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const {
  createSession,
  installRenderIsolation,
  makeCodexTmpDir,
  openCTM,
  pauseAuthoritativeTerminalFrames,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const runnerPaths = new Set();

test.afterEach(() => {
  for (const runner of runnerPaths) {
    try { fs.unlinkSync(runner); } catch {}
  }
  runnerPaths.clear();
});

function makeIdleRunner(name, initialBody) {
  const runner = path.join(
    makeCodexTmpDir('prompt-anchor'),
    `${name}-${process.pid}-${Date.now()}.js`,
  );
  const initialFrame = '\x1bc' + initialBody + 'PROMPT_ANCHOR_READY\r\n';
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write(${JSON.stringify(initialFrame)});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  runnerPaths.add(runner);
  return runner;
}

async function waitForTerminalRowsSettled(page, sid) {
  await page.waitForFunction((sessionId) => {
    const s = window._ctmState && window._ctmState.sessions.get(sessionId);
    if (!s || !s.term) return false;
    const rows = s.term.rows;
    const previous = s.__ctmPromptAnchorTestPreviousRows;
    s.__ctmPromptAnchorTestPreviousRows = rows;
    return Number.isFinite(rows) && rows > 0 && previous === rows;
  }, sid, { polling: 100 });
}

async function waitForPromptAnchorRegistry(page, sid, opts = {}) {
  const minGeneration = Number(opts.minGeneration || 0);
  const expectedPrompts = Number(opts.expectedPrompts || 0);
  await page.waitForFunction(
    ({ sessionId, minGeneration, expectedPrompts }) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      const registry = s && s._promptAnchors;
      if (!registry || registry.invalid || !registry.scanComplete) return false;
      if (s._promptAnchorRebuildState) return false;
      if (Number(registry.generation || 0) <= minGeneration) return false;
      if (expectedPrompts > 0 &&
          (!Array.isArray(s.promptLines) || s.promptLines.length !== expectedPrompts)) return false;
      return true;
    },
    { sessionId: sid, minGeneration, expectedPrompts },
    { polling: 25 },
  );
}

function promptBody(prefix, prompts) {
  const rows = Array.from({ length: 18 }, (_, i) => `seed ${String(i + 1).padStart(2, '0')}`);
  for (let promptIdx = 0; promptIdx < prompts.length; promptIdx += 1) {
    rows.push(`${prefix} ${prompts[promptIdx]}`);
    rows.push(`answer ${promptIdx + 1} begins`);
    rows.push(...Array.from(
      { length: 32 },
      (_, i) => `answer ${promptIdx + 1} row ${String(i + 1).padStart(2, '0')}`,
    ));
  }
  rows.push(...Array.from({ length: 36 }, (_, i) => `tail ${String(i + 1).padStart(2, '0')}`));
  return rows.join('\r\n') + '\r\n';
}

function promptFixture(options = {}) {
  const agentType = options.agentType || 'codex';
  const prefix = options.prefix || (agentType === 'claude' ? '❯' : '›');
  const prompts = options.prompts || ['first viewport prompt', 'second viewport prompt', 'latest viewport prompt'];
  const body = options.body || promptBody(prefix, prompts);
  const viewportLine = options.viewportLine == null ? 45 : options.viewportLine;
  // anchorRegistry:false is the legacy kill-switch mode (ctmPromptChipViewportAnchor=0): the chip
  // never asks for viewport anchors there (_terminalCurrentPromptChipSelection returns the
  // latest-prompt selection before _effectivePromptAnchors), so no registry is ever built and
  // waiting for one would time out by design (3/3 red, registry stayed invalid/unscanned).
  const anchorRegistry = options.anchorRegistry !== false;
  return { agentType, prefix, prompts, body, viewportLine, anchorRegistry };
}

async function seedPromptHistory(page, sid, fixture) {
  const { agentType, prompts, viewportLine, anchorRegistry } = fixture;
  await waitForTerminalOutput(page, 'PROMPT_ANCHOR_READY', { sessionId: sid });
  await waitForTerminalRowsSettled(page, sid);
  await page.evaluate(async ({ sessionId, agentType, prompts, viewportLine }) => {
    const s = window._ctmState.sessions.get(sessionId);
    if (!s || !s.term) throw new Error('missing terminal session');
    if (!window.__ctmPromptAnchorOriginalFetch) {
      window.__ctmPromptAnchorOriginalFetch = window.fetch.bind(window);
    }
    const originalFetch = window.__ctmPromptAnchorOriginalFetch;
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname === '/api/session/prompts' && url.searchParams.get('id') === sessionId) {
        return new Response(JSON.stringify({
          prompts: prompts.map((text) => ({ role: 'user', text })),
          count: prompts.length,
          cacheFresh: true,
          promptFingerprint: `prompt-anchor-${prompts.length}`,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.pathname === '/api/session/prompt-version' && url.searchParams.get('id') === sessionId) {
        return new Response(JSON.stringify({
          userPromptCount: prompts.length,
          lastPromptPreview: prompts[prompts.length - 1] || '',
          promptFingerprint: `prompt-anchor-${prompts.length}`,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(input, init);
    };
    s.meta = {
      ...(s.meta || {}),
      agentType,
      cmd: agentType === 'claude' ? '/usr/local/bin/claude' : '/opt/homebrew/bin/codex',
    };
    s.writer.queue = '';
    s.writer.scheduled = false;
    s.writer._chunking = false;
    s.writer.followMode = true;
    s.writer._userScrollLocked = false;
    s.promptPreviews = prompts.slice();
    s.promptLines = prompts.map(() => -1);
    s.promptNavIdx = -1;
    s._promptLinesResolved = false;
    invalidatePromptScanCacheForSession(sessionId);
    promptNavUpdateBadge(sessionId);
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    for (let i = 0; i < 40; i += 1) {
      _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(viewportLine), 'prompt-anchor-test');
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (Math.abs(s.term.buffer.active.viewportY - viewportLine) <= 1) {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (Math.abs(s.term.buffer.active.viewportY - viewportLine) <= 1) break;
      }
      // Retry on the terminal's next painted frame (an event), not on a wall-clock pad: the loop
      // is paced by the renderer's own frames, so a loaded host slows it without changing the verdict.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    promptNavUpdateBadge(sessionId);
  }, { sessionId: sid, agentType, prompts, viewportLine });
  if (anchorRegistry) {
    await waitForPromptAnchorRegistry(page, sid, { expectedPrompts: prompts.length });
  }
  await page.evaluate((sessionId) => promptNavUpdateBadge(sessionId), sid);
}

async function createPromptSession(page, name, options = {}) {
  const fixture = promptFixture(options);
  const runner = makeIdleRunner(
    `${fixture.agentType}-${name}`,
    fixture.body,
  );
  const sid = await createSession(
    page,
    runner,
    [],
    { cols: 100, rows: 28 },
  );
  await seedPromptHistory(page, sid, fixture);
  return { sid, fixture };
}

test('chip labels the prompt governing the viewport and preserves latest navigation', async ({ page }) => {
  await openCTM(page);
  const { sid } = await createPromptSession(page, 'governing');

  const root = page.locator(`#term-${sid}`);
  const chip = root.locator('.terminal-current-prompt-chip');
  await expect(chip).toBeVisible();
  await expect(chip.locator('.terminal-current-prompt-text')).toHaveText('first viewport prompt');
  await expect(chip.locator('.terminal-current-prompt-pos')).toHaveText('Prompt 1/3');
  await expect(chip.locator('.terminal-current-prompt-latest')).toBeVisible();
  await expect(chip.locator('.terminal-current-prompt-latest')).toHaveText('Latest ⇣');
  await expect(chip.locator(':scope > button')).toHaveCount(2);
  await expect(chip.locator('button button, button [role="button"]')).toHaveCount(0);

  await chip.locator('.terminal-current-prompt-primary').click();
  await expect.poll(() => page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    return {
      navIdx: s.promptNavIdx,
      viewportY: s.term.buffer.active.viewportY,
      promptLine: s.promptLines[0],
    };
  }, sid)).toMatchObject({ navIdx: 0 });
  const primaryPosition = await page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    return {
      viewportY: s.term.buffer.active.viewportY,
      target: Math.max(0, s.promptLines[0] - 3),
    };
  }, sid);
  expect(primaryPosition.viewportY).toBe(primaryPosition.target);

  await page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(45), 'prompt-anchor-latest-test');
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    promptNavUpdateBadge(sessionId);
  }, sid);
  await chip.locator('.terminal-current-prompt-latest').click();
  await expect.poll(() => page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    return s.promptNavIdx;
  }, sid)).toBe(2);

  await page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(3), 'prompt-anchor-above-first');
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    promptNavUpdateBadge(sessionId);
  }, sid);
  await expect(chip).toBeHidden();
});

test('Claude live greater-than prompt echoes are viewport anchors', async ({ page }) => {
  await openCTM(page);
  const { sid } = await createPromptSession(page, 'claude-live', {
    agentType: 'claude',
    prefix: '>',
    prompts: ['Claude live prompt'],
    viewportLine: 30,
  });

  const chip = page.locator(`#term-${sid} .terminal-current-prompt-chip`);
  await expect(chip).toBeVisible();
  await expect(chip.locator('.terminal-current-prompt-text')).toHaveText('Claude live prompt');
  await expect(chip.locator('.terminal-current-prompt-pos')).toHaveText('Prompt 1/1');

  await pauseAuthoritativeTerminalFrames(page);
  const preScroll = await page.evaluate(async (sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    const livePrompt = 'Claude prompt recorded before echo';
    window._ctmRecordLivePromptPreview(sessionId, livePrompt);

    // Let the eager badge update perform a full scan before the provider echo
    // arrives. The pending retry must survive that scan.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const wasPending = !!s._promptAnchorLivePending;
    const pendingScanFrom = s._promptAnchorLivePending?.scanFromLine ?? -1;
    s.term.options.scrollback = 80;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const tail = Array.from(
      { length: 42 },
      (_, i) => `live answer row ${String(i + 1).padStart(2, '0')}`,
    ).join('\r\n');
    await new Promise((resolve) => {
      s.term.write(`\r\n> ${livePrompt}\r\n${tail}\r\n`, resolve);
    });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const postAnchorTail = Array.from(
      { length: 36 },
      (_, i) => `post-anchor row ${String(i + 1).padStart(2, '0')}`,
    ).join('\r\n');
    await new Promise((resolve) => {
      s.term.write(`${postAnchorTail}\r\n`, resolve);
    });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { wasPending, pendingScanFrom };
  }, sid);

  // The scroll target must come from a RESOLVED live anchor. Read two rAFs after the echo
  // it was still -1 under load, so target became 11 and the viewport sat above the only surviving
  // anchor (prompt 0's row is trimmed by the scrollback-80 writes) -- a legitimate fallback-mode chip.
  await expect.poll(() => page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    return {
      pending: !!s._promptAnchorLivePending,
      lineResolved: Number.isInteger(s.promptLines[1]) && s.promptLines[1] >= 0,
    };
  }, sid)).toEqual({ pending: false, lineResolved: true });

  const liveResult = await page.evaluate(async (sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    const line = s.promptLines[1];
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    const target = Math.max(0, line + 12);
    for (let i = 0; i < 40; i += 1) {
      _withProgrammaticTerminalScroll(
        s,
        () => s.term.scrollToLine(target),
        'prompt-anchor-live-echo-test',
      );
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (Math.abs(s.term.buffer.active.viewportY - target) <= 1) break;
      // Retry on the terminal's next painted frame (an event), not on a wall-clock pad (see the
      // viewport-settle loop above).
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    promptNavUpdateBadge(sessionId);
    return {
      line,
      target,
      viewportY: s.term.buffer.active.viewportY,
    };
  }, sid);

  expect(
    Math.abs(liveResult.viewportY - liveResult.target),
    JSON.stringify(liveResult),
  ).toBeLessThanOrEqual(1);
  expect(preScroll.wasPending).toBe(true);
  expect(liveResult.line).toBeGreaterThanOrEqual(0);
  expect(liveResult.line).toBeLessThan(preScroll.pendingScanFrom);
  expect(liveResult.viewportY).toBeGreaterThanOrEqual(liveResult.line);
  // The chip reaches viewport mode only after the anchor registry's sliced rebuild completes
  // (live prompt -> scanComplete:false -> _schedulePromptAnchorRebuild; slices run on
  // requestIdleCallback with a 500 ms timeout each); on a loaded host that outlasts a short
  // per-assertion deadline, so these waits take the config's expect.timeout (the per-test guard)
  // instead of a deadline of their own.
  await expect(chip.locator('.terminal-current-prompt-text')).toHaveText('Claude prompt recorded before echo');
  // The position text appears only when the sliced anchor rebuild completes. This poll
  // records which gate (write/sync active, frame apply pending, key churn, wake-idle starvation)
  // held when it does not, so a loaded-host failure names its mechanism.
  // The first loaded-host capture showed a complete rebuild with one registry entry and the chip in
  // fallback mode; the diagnostic now lists every entry's marker state, the effective anchors, the prompt
  // rows actually present in the buffer and the grid, so the missing prompt and its cause are named.
  let lastAnchorDiag = null;
  const anchorPoll = expect.poll(async () => {
    lastAnchorDiag = await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      const st = window._ctmState;
      const pos = document.querySelector(`#term-${sessionId} .terminal-current-prompt-pos`);
      const txt = document.querySelector(`#term-${sessionId} .terminal-current-prompt-text`);
      if (!s) return { pos: pos ? pos.textContent : null, text: txt ? txt.textContent : null, session: null };
      const probe = (fn) => { try { return fn(); } catch (e) { return 'err:' + e.message; } };
      const r = s._promptAnchorRebuildState;
      const a = s._promptAnchors;
      const w = s.writer;
      return {
        pos: pos ? pos.textContent : null,
        text: txt ? txt.textContent : null,
        rebuild: r ? {
          phase: r.phase, line: r.line, totalLines: r.totalLines, cancelled: !!r.cancelled,
          retryTimer: !!r.retryTimer, sliceOwner: !!r.sliceOwner, reason: r.reason, generation: r.generation,
        } : null,
        registry: a ? {
          scanComplete: a.scanComplete, invalid: a.invalid,
          entries: Array.isArray(a.entries) ? a.entries.length : null, rebuildKey: a.rebuildKey ?? null,
        } : null,
        writeOrSyncActive: typeof _terminalWriteOrSyncActive === 'function' ? _terminalWriteOrSyncActive(s) : null,
        writer: { chunking: !!w?._chunking, scheduled: !!w?.scheduled, queue: w?.queue?.length ?? 0 },
        ledger: (() => {
          if (typeof _terminalRenderLedger !== 'function') return null;
          const l = _terminalRenderLedger(s);
          return l ? { pendingWriteCount: l.pendingWriteCount, pendingChars: l.pendingChars } : null;
        })(),
        syncMode: !!s.term?.modes?.synchronizedOutputMode,
        frameApplyPending: !!s._stateSyncFrameApplyPending,
        wakeIdle: {
          queued: st._wakeIdleTasks?.length ?? 0,
          drainScheduled: !!st._wakeIdleDrainScheduled,
          generation: st._wakeIdleGeneration ?? null,
        },
        livePending: !!s._promptAnchorLivePending,
        entries: probe(() => (Array.isArray(a?.entries) ? a.entries.map((e) => ({ previewIdx: e.previewIdx, line: (typeof _promptAnchorEntryLine === 'function' ? _promptAnchorEntryLine(a, e) : null), markerLine: e.marker?.line ?? null, markerDisposed: e.marker?.isDisposed ?? null })) : null)),
        anchors: probe(() => (typeof _effectivePromptAnchors === 'function' ? _effectivePromptAnchors(sessionId, s, { reason: 'prompt-anchor-diag' }) : null)),
        promptLines: probe(() => (Array.isArray(s.promptLines) ? s.promptLines.slice() : null)),
        previews: probe(() => (Array.isArray(s.promptPreviews) ? s.promptPreviews.length : null)),
        buf: probe(() => { const b = s.term.buffer.active; return { length: b.length, baseY: b.baseY, viewportY: b.viewportY, rows: s.term.rows, cols: s.term.cols, scrollback: s.term.options.scrollback }; }),
        mutationSeq: probe(() => s._terminalMutationSeq ?? null),
        promptRows: probe(() => {
          const b = s.term.buffer.active;
          const rows = [];
          for (let i = 0; i < b.length && rows.length < 12; i++) {
            const t = b.getLine(i)?.translateToString(true) ?? '';
            if (t.startsWith('> ')) rows.push({ line: i, text: t.slice(0, 60) });
          }
          return rows;
        }),
        selection: probe(() => {
          if (typeof _terminalCurrentPromptChipSelection !== 'function') return null;
          const sel = _terminalCurrentPromptChipSelection(sessionId, s);
          return sel ? { mode: sel.mode, previewIdx: sel.previewIdx ?? null, total: sel.total ?? null, behind: sel.behind ?? null } : null;
        }),
      };
    }, sid);
    return lastAnchorDiag.pos;
  }, { intervals: [250, 500, 1000] });
  // The poll message is static, so the last diagnostic rides on the final assertion's message.
  try {
    await anchorPoll.toBe('Prompt 2/2');
  } catch (_pollErr) { /* expected: re-asserted below with the last diagnostic in the message */ }
  expect(lastAnchorDiag?.pos, JSON.stringify(lastAnchorDiag)).toBe('Prompt 2/2');
});

test('out-of-order Claude blockquote does not replace the real prompt anchor', async ({ page }) => {
  await openCTM(page);
  const prompts = [
    'first prompt whose real echo was trimmed',
    'second prompt still present',
  ];
  const rows = [
    ...Array.from({ length: 22 }, (_, i) => `seed ${i}`),
    '> second prompt still present',
    ...Array.from({ length: 24 }, (_, i) => `second answer ${i}`),
    '> first prompt whose real echo was trimmed',
    ...Array.from({ length: 45 }, (_, i) => `tail ${i}`),
  ];
  const { sid } = await createPromptSession(page, 'claude-blockquote', {
    agentType: 'claude',
    prompts,
    body: rows.join('\r\n') + '\r\n',
    viewportLine: 40,
  });

  const chip = page.locator(`#term-${sid} .terminal-current-prompt-chip`);
  await expect(chip).toBeVisible();
  await expect(chip.locator('.terminal-current-prompt-text')).toHaveText('second prompt still present');
  await expect(chip.locator('.terminal-current-prompt-pos')).toHaveText('Prompt 2/2');
  const lines = await page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    return s.promptLines.slice();
  }, sid);
  expect(lines[0]).toBe(-1);
  expect(lines[1]).toBeGreaterThanOrEqual(0);
});

// Deleted: 'destructive seed replay disposes stale markers and rebuilds prompt anchors' drove the replay by calling _restoreSnapshotData from the page. Since content-v2 frames are the only terminal writer and _terminalWriteTrackedAsync refuses a synthetic write ('content-v2-authority', runtime-15.js), so the replay never reached the buffer: an instrumented run showed the restore callback fire {skipped:false} while the buffer stayed the ORIGINAL 124-row seed (row 0 'seed 01', prompts still at rows 18/52, never 30/131), the registry rebuilt on those unchanged rows, and the chip at viewportY 75 correctly governed by the second prompt (row 52 < 75). 'first seed prompt' was only reachable if the replay had been applied; the product behaved correctly. Same family as the other deleted synthetic-replay tests.

test('kill switch off preserves the legacy latest-prompt chip', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('ctmPromptChipViewportAnchor', '0');
  });
  await openCTM(page);
  const { sid } = await createPromptSession(page, 'kill-switch', { anchorRegistry: false });

  const chip = page.locator(`#term-${sid} .terminal-current-prompt-chip`);
  await expect(chip).toBeVisible();
  await expect(chip.locator('.terminal-current-prompt-label')).toHaveText(/^(Current|Latest) prompt$/);
  await expect(chip.locator('.terminal-current-prompt-text')).toHaveText('latest viewport prompt');
  await expect(chip.locator('.terminal-current-prompt-pos')).toBeHidden();
  await expect(chip.locator('.terminal-current-prompt-latest')).toBeHidden();
});
