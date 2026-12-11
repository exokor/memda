'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  installRenderIsolation,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function clickSessionTab(page, sessionId) {
  // Session status chips can update while a background shell is producing output,
  // which re-renders and replaces the tab node. Resolve the element and dispatch its
  // normal click handler in one browser task; this scenario validates activation
  // rendering, not pointer hit-testing or tab-strip scrolling.
  // No inner deadline on either wait: the file's own per-test timeout is the hang guard.
  await page.waitForFunction(
    (sid) => !!document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`),
    sessionId,
  );
  await page.evaluate((sid) => {
    document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`)?.click();
  }, sessionId);
  await page.waitForFunction(
    (sid) => window._ctmState && window._ctmState.activeTab === sid,
    sessionId,
  );
}

async function installResetWriteProbe(page, sessionId) {
  await page.evaluate((sid) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    if (!s || !s.term || s.__resetWriteProbeInstalled) return;
    s.__resetWriteProbeInstalled = true;
    s.__resetWriteProbe = {
      resetWrites: 0,
      writes: [],
      applyCountAtInstall: Number(s._snapshotRestoreApplyCount || 0),
    };
    const origWrite = s.term.write.bind(s.term);
    s.term.write = function(data, cb) {
      if (typeof data === 'string' && data.startsWith('\x1bc')) {
        s.__resetWriteProbe.resetWrites += 1;
        s.__resetWriteProbe.writes.push({
          at: Date.now(),
          len: data.length,
          active: window._ctmState.activeTab === sid,
        });
      }
      return origWrite(data, cb);
    };
  }, sessionId);
}

async function installWsProbe(page) {
  await page.evaluate(() => {
    const ws = window._ctmState && window._ctmState.ws;
    if (!ws || window.__tabSwitchWsProbeInstalled) return;
    window.__tabSwitchWsProbeInstalled = true;
    window.__tabSwitchWsMessages = [];
    window.__tabSwitchWsOriginalSend = ws.send.bind(ws);
    ws.send = function(payload) {
      try { window.__tabSwitchWsMessages.push(JSON.parse(payload)); } catch {}
      return window.__tabSwitchWsOriginalSend(payload);
    };
  });
}

async function resetWsProbe(page) {
  await page.evaluate(() => { window.__tabSwitchWsMessages = []; });
}

async function installHotRouteDiagnosticProbe(page) {
  await page.evaluate(() => {
    const ws = window._ctmState?.ws;
    if (!ws || window.__hotRouteDiagnostic) return;
    const metadata = (raw, direction) => {
      try {
        const msg = JSON.parse(raw);
        window.__hotRouteDiagnostic.frames.push({ direction, type: msg.type, id: msg.id,
          requestId: msg.requestId, reason: msg.reason || msg.details?.reason, seq: msg.seq,
          processGeneration: msg.processGeneration, event: msg.event });
        if (window.__hotRouteDiagnostic.frames.length > 200) window.__hotRouteDiagnostic.frames.shift();
      } catch { /* expected: non-JSON websocket control frame */ }
    };
    window.__hotRouteDiagnostic = { frames: [] };
    const send = ws.send.bind(ws);
    ws.send = (raw) => { metadata(raw, 'out'); return send(raw); };
    ws.addEventListener('message', (event) => metadata(event.data, 'in'));
  });
}

async function hotRouteDiagnostic(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState?.sessions?.get(sid); const view = window._ctmGetSessionViewState?.(sid);
    const resume = typeof _resumeStateForSession === 'function' && s ? _resumeStateForSession(s) : null;
    return {
      session: s && { routeBootstrapGeneration: s._terminalRouteBootstrapSocketGeneration,
        stateSyncGeneration: s._stateSyncSequenceSocketGeneration, receivedSeq: s._stateSyncLastReceivedSeq,
        bootstrapPending: s._terminalBootstrapPending, bootstrapReason: s._terminalBootstrapFailureReason,
        bootstrapWriteResult: s._terminalBootstrapLastWriteResult,
        bootstrapRetry: s._terminalBootstrapRetryCount,
        activationRestore: typeof _terminalActivationRestoreScheduled === 'function' ? _terminalActivationRestoreScheduled(s, sid) : null,
        fitTimer: !!s._activationSettleFitTimer },
      view: view && { ready: view.ready, phase: view.phase, blockers: view.blockers,
        fullyRendered: view.render?.fullyRendered, paintSettledAt: view.render?.paintSettledAt },
      resume: resume && { state: resume.state, dismissBlocked: resume.dismissBlocked, chipVisible: resume.chipVisible },
      socket: { generation: window._ctmState?._socketGeneration, hello: window._ctmState?.ws?._ctmHelloReceived },
      frames: (window.__hotRouteDiagnostic?.frames || []).filter((f) => f.id === sid || f.type === 'client-diag').slice(-30),
    };
  }, sessionId);
}

async function readWsMessagesFor(page, sessionId, types) {
  return page.evaluate(({ sid, types }) => {
    const allow = new Set(types || []);
    return (window.__tabSwitchWsMessages || [])
      .filter((m) => m && m.id === sid && (!allow.size || allow.has(m.type)))
      .map((m) => ({
        type: m.type,
        cols: m.cols || m.grid?.cols || 0,
        rows: m.rows || m.grid?.rows || 0,
        scrollback: m.scrollback,
        scrollbackRows: m.scrollbackRows,
      }));
  }, { sid: sessionId, types });
}

async function readResetWriteProbe(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    return s && s.__resetWriteProbe ? {
      resetWrites: s.__resetWriteProbe.resetWrites,
      writes: s.__resetWriteProbe.writes.slice(),
      skipCount: Number(s._snapshotRestoreSkipCount || 0),
      applyCount: Number(s._snapshotRestoreApplyCount || 0) - Number(s.__resetWriteProbe.applyCountAtInstall || 0),
      hotReuseCandidate: s._hotActivationReuseCandidateLast || null,
    } : null;
  }, sessionId);
}

test.describe('terminal tab-switch idempotency', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('unchanged tab activation does not replay the same snapshot into xterm', async ({ page }) => {
    test.setTimeout(60000);

    const sidA = await createSession(page, 'node', [
      '-e',
      [
        'process.stdout.write("IDEMPOTENT_A_START\\n");',
        'for (let i = 0; i < 30; i++) process.stdout.write(`A stable line ${i}\\n`);',
        'process.stdout.write("IDEMPOTENT_A_DONE\\n");',
        'setInterval(()=>{},60000);',
      ].join(' '),
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'IDEMPOTENT_A_DONE', { sessionId: sidA });

    const sidB = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("IDEMPOTENT_B_READY\\n"); setInterval(()=>{},60000);',
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'IDEMPOTENT_B_READY', { sessionId: sidB });

    // Warm both tabs once so A has an up-to-date cached snapshot and matching
    // dimensions. The next A activation is the idempotency check.
    // Each fixed "let the switch land" sleep below is replaced by the activation's own settled
    // signal (helpers/terminal-helpers.js:225: restore no longer scheduled, no activation fit
    // timer, resume-state reducer resolved, two frames painted) -- the state the reads after the
    // storm sample, and an event the probe's zero counts are asserted against.
    await clickSessionTab(page, sidA);
    await waitForTerminalActivationSettled(page, sidA);
    const before = await getTerminalText(page, sidA);
    expect(before).toContain('IDEMPOTENT_A_DONE');

    await clickSessionTab(page, sidB);
    await waitForTerminalActivationSettled(page, sidB);
    await installResetWriteProbe(page, sidA);

    for (let i = 0; i < 3; i++) {
      await clickSessionTab(page, sidA);
      await waitForTerminalActivationSettled(page, sidA);
      await clickSessionTab(page, sidB);
      await waitForTerminalActivationSettled(page, sidB);
    }
    await clickSessionTab(page, sidA);
    await waitForTerminalActivationSettled(page, sidA);

    const after = await getTerminalText(page, sidA);
    const probe = await readResetWriteProbe(page, sidA);

    expect(after).toContain('IDEMPOTENT_A_DONE');
    expect(after).toContain('A stable line 29');
    expect(probe.resetWrites, JSON.stringify(probe)).toBe(0);
    expect(probe.applyCount, JSON.stringify(probe)).toBe(0);
  });

  // Rewritten for the hidden-tab rule. A hidden tab is never in the
  // declared view any more (no hot-background subscription), so the hot-reuse candidate is
  // legitimately rejected on switch-back and the reservation is taken; the invariant that
  // survives is the one this test exists for -- an unchanged switch-back sends no attach/snapshot/
  // reflow and no terminal-bootstrap, and the reservation is RELEASED (never left refusing frames).
  test('an unchanged warm switch-back requests no restore or bootstrap and releases its reservation', async ({ page }, testInfo) => {
    test.setTimeout(60000);
    const waitForReady = async (id) => {
      await waitForTerminalActivationSettled(page, id);
      await expect.poll(() => page.evaluate(sid => window._ctmGetSessionViewState?.(sid)?.ready === true, id)).toBe(true);
    };

    await installHotRouteDiagnosticProbe(page);
    const sidA = await createSession(page, 'node', [
      '-e',
      [
        'process.stdout.write("HOT_SUB_A_READY\\n");',
        'for (let i = 0; i < 12; i++) process.stdout.write(`hot stable ${i}\\n`);',
        'setInterval(()=>{},60000);',
      ].join(' '),
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'HOT_SUB_A_READY', { sessionId: sidA });

    const sidB = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("HOT_SUB_B_READY\\n"); setInterval(()=>{},60000);',
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'HOT_SUB_B_READY', { sessionId: sidB });

    const switchReady = async (id) => {
      await clickSessionTab(page, id);
      try { await waitForReady(id); } catch (error) {
        const diagnostic = await hotRouteDiagnostic(page, id);
        await testInfo.attach('hot-route-diagnostic.json', { body: JSON.stringify(diagnostic, null, 2), contentType: 'application/json' });
        console.error('hot-route-diagnostic', JSON.stringify(diagnostic));
        throw error;
      }
    };
    await switchReady(sidA);
    await switchReady(sidB);
    await switchReady(sidA);
    await installWsProbe(page);
    await resetWsProbe(page);

    await switchReady(sidB);
    await switchReady(sidA);

    const text = await getTerminalText(page, sidA);
    const messages = await readWsMessagesFor(page, sidA, ['attach', 'snapshot', 'reflow', 'terminal-bootstrap']);
    let hot;
    await expect.poll(async () => {
      hot = await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        const view = window._ctmGetSessionViewState?.(sid);
        const sample = {
        subscribed: window._ctmState?._lastDeclaredView?.ids?.has?.(sid) ?? false,
        reuseAt: Number(s?._hotActivationReuseAt || 0),
        hotRealtimeEligible: !!s?._hotRealtimeEligible,
        hotReuse: s?._hotActivationReuseCandidateLast || null,
        viewReady: !!view?.ready,
        phase: view?.phase || '',
        blockers: view?.blockers || [],
        render: view?.render || null,
        readyTupleCurrent: !!view?.readyTupleCurrent,
        bootstrapPhase: window._terminalBootstrapClient?.snapshot?.(sid) || null,
        };
        return sample.viewReady && sample.phase === 'ready' && sample.readyTupleCurrent ? sample : null;
      }, sidA);
      return hot;
    }).toEqual(expect.objectContaining({ viewReady: true, phase: 'ready', readyTupleCurrent: true }));

    expect(text).toContain('hot stable 11');
    expect(messages, JSON.stringify({ messages, hot })).toEqual([]);
    expect(hot.subscribed, JSON.stringify(hot)).toBe(true);
    expect(hot.bootstrapPhase, JSON.stringify(hot)).toBe(null);
    expect(hot.viewReady, JSON.stringify(hot)).toBe(true);
    expect(hot.phase, JSON.stringify(hot)).toBe('ready');
    expect(hot.readyTupleCurrent, JSON.stringify(hot)).toBe(true);
  });

  test('pruned idle tab keeps retained buffer and does not replay snapshot', async ({ page }) => {
    test.setTimeout(120000);

    const ids = [];
    for (let i = 0; i < 5; i++) {
      const sid = await createSession(page, 'node', [
        '-e',
        [
          `process.stdout.write("PRUNED_BUFFER_${i}_READY\\n");`,
          `for (let j = 0; j < 8; j++) process.stdout.write("pruned ${i} line " + j + "\\n");`,
          'setInterval(()=>{},60000);',
        ].join(' '),
      ], { cols: 120, rows: 30 });
      await waitForTerminalOutput(page, `PRUNED_BUFFER_${i}_READY`, { sessionId: sid });
      ids.push(sid);
    }

    const target = ids[0];
    const filler = ids[4];
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) return;
      const old = Date.now() - 12000;
      s._serverLiveStatus = 'idle';
      s._serverLiveStatusAt = Date.now();
      s._streamStatus = 'idle';
      s._streamStatusAt = Date.now();
      s._lastOutputAt = old;
      if (s.meta) s.meta.lastPtyActivity = old;
      s._waitingForInput = false;
      s._working = false;
    }, target);

    await page.evaluate((sid) => {
      window.__retainedIdleTerm = window._ctmState.sessions.get(sid)?.term || null;
    }, target);
    await clickSessionTab(page, filler);
    await waitForTerminalActivationSettled(page, filler);
    const retained = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        hasTerm: !!s?.term,
        needsTerminal: !!s?.needsTerminal,
        needsAttach: !!s?.needsAttach,
        restorePlaceholderActive: !!s?._restorePlaceholderActive,
        meaningful: !!(s && typeof _terminalBufferHasMeaningfulContent === 'function' && _terminalBufferHasMeaningfulContent(s, 120)),
        subscribed: window._ctmState?._lastDeclaredView?.ids?.has?.(sid) ?? false,
        webglAddonNull: s?._webglAddon === null,
        hotRealtimeEligible: !!s?._hotRealtimeEligible,
        lastHiddenAt: Number(s?._lastHiddenAt || 0),
        terminalMutationSeq: Number(s?._terminalMutationSeq || 0),
        hotHiddenMutationSeq: Number(s?._hotHiddenMutationSeq || 0),
        status: s && typeof getSessionStatus === 'function' ? getSessionStatus(s).cls : '',
        lastOutputAt: Number(s?._lastOutputAt || 0),
        metaLastPtyActivity: Number(s?.meta?.lastPtyActivity || 0),
      };
    }, target);
    expect(retained, JSON.stringify(retained)).toMatchObject({
      hasTerm: true,
      needsTerminal: false,
    });
    expect(retained.meaningful, JSON.stringify(retained)).toBe(true);

    await installWsProbe(page);
    await resetWsProbe(page);
    await installResetWriteProbe(page, target);
    await clickSessionTab(page, target);
    // Barrier for the `messages`/probe negatives below: the switch-back activation has resolved
    // (no restore scheduled, no fit timer, reducer settled, two frames painted), so an activation
    // attach/snapshot/reflow would already be on the wire, and a restore write already counted.
    await waitForTerminalActivationSettled(page, target);

    const text = await getTerminalText(page, target);
    const messages = await readWsMessagesFor(page, target, ['attach', 'snapshot', 'reflow']);
    const probe = await readResetWriteProbe(page, target);
    const reuse = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        sameTerminal: s?.term === window.__retainedIdleTerm,
        snapshotPending: !!s?._snapshotPending,
        hotReuseCandidate: s?._hotActivationReuseCandidateLast || null,
      };
    }, target);

    expect(text).toContain('PRUNED_BUFFER_0_READY');
    expect(text).toContain('pruned 0 line 7');
    expect(messages, JSON.stringify({ messages, retained, reuse })).toEqual([]);
    expect(probe.resetWrites, JSON.stringify({ probe, retained, reuse })).toBe(0);
    expect(reuse.sameTerminal, JSON.stringify(reuse)).toBe(true);
    expect(reuse.snapshotPending, JSON.stringify(reuse)).toBe(false);
  });

  // Repurposed for the hidden-tab rule. A hidden tab is never in the declared view any more (the
  // hot-background tier and the hidden-apply path are deleted), so its late output cannot flush
  // locally while hidden; it arrives with the keyframe the tab gets on regaining view -- still
  // with no activation attach/snapshot/reflow on the wire.
  test('hidden tab output arrives with the regained-view keyframe, without an activation snapshot', async ({ page }) => {
    test.setTimeout(90000);

    const triggerPath = `/tmp/ctm-hidden-output-${process.pid}-${Date.now()}`;
    fs.rmSync(triggerPath, { force: true });
    const sidA = await createSession(page, 'node', [
      '-e',
      [
        'process.stdout.write("HOT_LATE_A_START\\n");',
        `const fs=require("fs"), trigger=${JSON.stringify(triggerPath)};`,
        'const timer=setInterval(() => { if (!fs.existsSync(trigger)) return; clearInterval(timer); fs.rmSync(trigger,{force:true}); process.stdout.write("HOT_LATE_A_OUTPUT\\n", () => fs.writeFileSync(trigger+".done","1")); }, 25);',
        'setInterval(()=>{},60000);',
      ].join(' '),
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'HOT_LATE_A_START', { sessionId: sidA });

    const sidB = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("HOT_LATE_B_READY\\n"); setInterval(()=>{},60000);',
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'HOT_LATE_B_READY', { sessionId: sidB });

    // Warm each tab's activation the way the fixed sleeps used to: the activation's own settled
    // signal (restore no longer scheduled, no fit timer, reducer resolved, two frames painted).
    await clickSessionTab(page, sidA);
    await waitForTerminalActivationSettled(page, sidA);
    await clickSessionTab(page, sidB);
    await waitForTerminalActivationSettled(page, sidB);
    await clickSessionTab(page, sidA);
    await waitForTerminalActivationSettled(page, sidA);
    await clickSessionTab(page, sidB);
    await waitForTerminalActivationSettled(page, sidB);
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return s && !s._snapshotPending && !s._dimFixPending;
    }, sidA);
    await installWsProbe(page);
    await resetWsProbe(page);
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (s?.writer) s.writer.queue = '';
    }, sidA);
    fs.writeFileSync(triggerPath, 'go');
    // The removed 500 ms here was "the child has written HOT_LATE_A_OUTPUT while sidA is hidden".
    // The hidden client cannot observe that write (a hidden tab holds no subscription), so the
    // child marks its own PTY write: process.stdout.write's callback fires once the bytes have left
    // the child for the pty -- a file marker, not a clock (an arbitrarily slow host only makes the
    // poll longer, the verdict is unchanged).
    await expect.poll(() => fs.existsSync(`${triggerPath}.done`), {
      message: 'the child must have written HOT_LATE_A_OUTPUT to its pty while sidA is hidden',
    }).toBe(true);
    fs.rmSync(`${triggerPath}.done`, { force: true });

    const hiddenState = await page.evaluate((sid) => ({
      active: window._ctmState.activeTab === sid,
      declared: window._ctmState?._lastDeclaredView?.ids?.has?.(sid) ?? false,
    }), sidA);
    expect(hiddenState, JSON.stringify(hiddenState)).toEqual({ active: false, declared: false });

    await clickSessionTab(page, sidA);
    await waitForTerminalOutput(page, 'HOT_LATE_A_OUTPUT', { sessionId: sidA });
    // Barrier for the `messages` negative below: the regained-view activation has resolved, so an
    // activation attach/snapshot/reflow would already have been sent by the time we read the probe.
    await waitForTerminalActivationSettled(page, sidA);

    const text = await getTerminalText(page, sidA);
    const messages = await readWsMessagesFor(page, sidA, ['attach', 'snapshot', 'reflow']);
    expect(text).toContain('HOT_LATE_A_OUTPUT');
    expect(messages, JSON.stringify(messages)).toEqual([]);
  });

  // Rewritten for the hidden-tab rule. A hidden tab is not viewed, so the
  // burst no longer streams to it while hidden (the hot-background subscription is gone); the
  // invariant that survives is the regained-view keyframe: switching back paints the burst's final
  // screen on the SAME xterm, with no reset write, no resize, no truncation.
  test('one MiB hidden burst converges on switch-back without reset, cover, or truncation', async ({ page }) => {
    test.setTimeout(150000);

    const triggerPath = `/tmp/ctm-hidden-megabyte-${process.pid}-${Date.now()}`;
    fs.rmSync(triggerPath, { force: true });
    const sidA = await createSession(page, 'node', [
      '-e',
      [
        'process.stdout.write("HIDDEN_MEGABYTE_READY\\n");',
        `const fs=require("fs"), trigger=${JSON.stringify(triggerPath)};`,
        'function emitBurst(){',
        '  let i=0;',
        '  function emit(){',
        '    while(i<64){',
        '      const prefix="BURST_"+String(i).padStart(2,"0")+" ";',
        '      const chunk=prefix+"x".repeat(16384-prefix.length-1)+"\\n";',
        '      i+=1;',
        '      if(!process.stdout.write(chunk)){process.stdout.once("drain",emit);return;}',
        '    }',
        '    process.stdout.write("HIDDEN_MEGABYTE_DONE\\n",()=>fs.writeFileSync(trigger+".done","1"));',
        '  }',
        '  emit();',
        '}',
        'const timer=setInterval(()=>{if(!fs.existsSync(trigger))return;clearInterval(timer);fs.rmSync(trigger,{force:true});emitBurst();},25);',
        'setInterval(()=>{},60000);',
      ].join(' '),
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'HIDDEN_MEGABYTE_READY', { sessionId: sidA });

    const sidB = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("HIDDEN_MEGABYTE_CONTROL_READY\\n"); setInterval(()=>{},60000);',
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'HIDDEN_MEGABYTE_CONTROL_READY', { sessionId: sidB });

    // Warm both tabs so A is a retained (warm) surface before the burst: each switch waits on its
    // own activation-settled signal (restore no longer scheduled, no fit timer, reducer resolved,
    // two frames painted) instead of a fixed "give it time" sleep.
    await clickSessionTab(page, sidA);
    await waitForTerminalActivationSettled(page, sidA);
    await clickSessionTab(page, sidB);
    await waitForTerminalActivationSettled(page, sidB);
    await installResetWriteProbe(page, sidA);
    await installWsProbe(page);
    await resetWsProbe(page);
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      window.__hiddenMegabyteTermBefore = s?.term || null;
      const originalFetch = window.fetch.bind(window);
      window.fetch = function(input, init) {
        try {
          const url = typeof input === 'string' ? input : input?.url || '';
          if (url.includes('/api/diagnostics/client-health') && init?.body) {
            const body = JSON.parse(String(init.body));
            if (body.metric === 'ctm_switch_time_to_paint' && body.sessionId === sid) {
              window.__hiddenMegabyteMetrics.push(body);
            }
          }
        } catch (_) {}
        return originalFetch(input, init);
      };
    }, sidA);

    fs.writeFileSync(triggerPath, 'go');
    // The child marks the burst written to its PTY (the hidden client receives nothing).
    await expect.poll(() => fs.existsSync(`${triggerPath}.done`)).toBe(true);
    fs.rmSync(`${triggerPath}.done`, { force: true });

    const gridBefore = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buffer = s.term.buffer.active;
      const rows = [];
      for (let row = buffer.viewportY; row < buffer.viewportY + s.term.rows; row++) {
        rows.push(buffer.getLine(row)?.translateToString(false) || '');
      }
      return {
        text: rows.join('\n'),
        termCols: Number(s.term.cols || 0),
        termRows: Number(s.term.rows || 0),
        mirrorGrid: s._stateSyncMirrorGrid ? { ...s._stateSyncMirrorGrid } : null,
        lastResizeSentCols: Number(s._lastResizeSentCols || 0),
        lastResizeSentRows: Number(s._lastResizeSentRows || 0),
        hotHiddenCols: Number(s._hotHiddenCols || 0),
        hotHiddenRows: Number(s._hotHiddenRows || 0),
        proposedGrid: (() => {
          try {
            const proposed = s.fitAddon?.proposeDimensions?.();
            return proposed ? { cols: Number(proposed.cols || 0), rows: Number(proposed.rows || 0) } : null;
          } catch { return null; }
        })(),
        cursorX: buffer.cursorX,
        cursorY: buffer.cursorY,
        queueTruncated: !!s.writer?._queueTruncated,
        stateSyncLastSeq: Number(s._stateSyncLastSeq || 0),
        stateSyncLastRenderedSeq: Number(s._stateSyncLastRenderedSeq || 0),
        stateSyncFrameApplyPending: !!s._stateSyncFrameApplyPending,
        visiblePaneCols: Number(window._ctmState.sessions.get(window._ctmState.activeTab)?.term?.cols || 0),
      };
    }, sidA);
    expect(gridBefore.queueTruncated).toBe(false);

    await clickSessionTab(page, sidA);
    // The regained-view keyframe carries the final screen.
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buffer = s?.term?.buffer?.active;
      if (!buffer) return false;
      for (let row = buffer.viewportY; row < buffer.viewportY + s.term.rows; row++) {
        if ((buffer.getLine(row)?.translateToString(true) || '').includes('HIDDEN_MEGABYTE_DONE')) {
          return !s._stateSyncFrameApplyPending && !s.writer?.queue && !s.writer?.scheduled;
        }
      }
      return false;
    }, sidA);

    const result = await page.evaluate((sid) => {
      window.__hiddenMegabyteCoverObserver?.disconnect();
      const s = window._ctmState.sessions.get(sid);
      const buffer = s.term.buffer.active;
      const rows = [];
      for (let row = buffer.viewportY; row < buffer.viewportY + s.term.rows; row++) {
        rows.push(buffer.getLine(row)?.translateToString(false) || '');
      }
      return {
        text: rows.join('\n'),
        termCols: Number(s.term.cols || 0),
        termRows: Number(s.term.rows || 0),
        mirrorGrid: s._stateSyncMirrorGrid ? { ...s._stateSyncMirrorGrid } : null,
        lastResizeSentCols: Number(s._lastResizeSentCols || 0),
        lastResizeSentRows: Number(s._lastResizeSentRows || 0),
        hotHiddenCols: Number(s._hotHiddenCols || 0),
        hotHiddenRows: Number(s._hotHiddenRows || 0),
        proposedGrid: (() => {
          try {
            const proposed = s.fitAddon?.proposeDimensions?.();
            return proposed ? { cols: Number(proposed.cols || 0), rows: Number(proposed.rows || 0) } : null;
          } catch { return null; }
        })(),
        cursorX: buffer.cursorX,
        cursorY: buffer.cursorY,
        sameTerminal: s.term === window.__hiddenMegabyteTermBefore,
        queueTruncated: !!s.writer?._queueTruncated,
        hotCandidate: s._hotActivationReuseCandidateLast || null,
        needsAuthoritativeSnapshot: !!s._needsAuthoritativeSnapshot,
        serverDroppedOutput: !!s._serverDroppedOutput,
        stateSyncLastSeq: Number(s._stateSyncLastSeq || 0),
        stateSyncLastRenderedSeq: Number(s._stateSyncLastRenderedSeq || 0),
        stateSyncFrameApplyPending: !!s._stateSyncFrameApplyPending,
        sentResizes: (window.__tabSwitchWsMessages || [])
          .filter((message) => message?.id === sid && message.type === 'resize')
          .map((message) => ({
            cols: Number(message.cols || 0),
            rows: Number(message.rows || 0),
            emitSite: String(message.emitSite || ''),
          })),
      };
    }, sidA);
    const resetProbe = await readResetWriteProbe(page, sidA);

    const activationDiag = {
      hotCandidate: result.hotCandidate,
      needsAuthoritativeSnapshot: result.needsAuthoritativeSnapshot,
      serverDroppedOutput: result.serverDroppedOutput,
      beforeSeq: gridBefore.stateSyncLastSeq,
      beforeRenderedSeq: gridBefore.stateSyncLastRenderedSeq,
      beforeApplyPending: gridBefore.stateSyncFrameApplyPending,
      beforeGrid: {
        term: { cols: gridBefore.termCols, rows: gridBefore.termRows },
        mirror: gridBefore.mirrorGrid,
        lastResizeSent: { cols: gridBefore.lastResizeSentCols, rows: gridBefore.lastResizeSentRows },
        hidden: { cols: gridBefore.hotHiddenCols, rows: gridBefore.hotHiddenRows },
        proposed: gridBefore.proposedGrid,
      },
      afterSeq: result.stateSyncLastSeq,
      afterRenderedSeq: result.stateSyncLastRenderedSeq,
      afterApplyPending: result.stateSyncFrameApplyPending,
      afterGrid: {
        term: { cols: result.termCols, rows: result.termRows },
        mirror: result.mirrorGrid,
        lastResizeSent: { cols: result.lastResizeSentCols, rows: result.lastResizeSentRows },
        hidden: { cols: result.hotHiddenCols, rows: result.hotHiddenRows },
        proposed: result.proposedGrid,
      },
      sentResizes: result.sentResizes,
      resetProbe,
    };
    expect(result.sameTerminal, JSON.stringify(activationDiag)).toBe(true);
    expect(result.text, JSON.stringify(activationDiag)).toContain('HIDDEN_MEGABYTE_DONE');
    expect(result.termCols, JSON.stringify(activationDiag)).toBe(gridBefore.termCols);
    expect(result.termRows, JSON.stringify(activationDiag)).toBe(gridBefore.termRows);
    expect(result.sentResizes, JSON.stringify(activationDiag)).toEqual([]);
    expect(result.queueTruncated, JSON.stringify(result)).toBe(false);
    expect(resetProbe.resetWrites, JSON.stringify(resetProbe)).toBe(0);
  });

  test('interim frames cannot rewrite history before an authoritative styled spinner update', async ({ page }) => {
    test.setTimeout(120000);

    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("\\x1b[38;2;200;100;50mFIDELITY_BASE_READY ⠙\\x1b[0m\\n"); setInterval(()=>{},60000);',
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'FIDELITY_BASE_READY', { sessionId: sid });
    await waitForTerminalActivationSettled(page, sid);

    const result = await page.evaluate(async (sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      const readMarker = (marker) => {
        const buf = s.term.buffer.active;
        for (let row = 0; row < buf.length; row += 1) {
          const line = buf.getLine(row);
          const text = line ? line.translateToString(true) : '';
          const col = text.indexOf(marker);
          if (col < 0) continue;
          const cell = line.getCell(col);
          return { text, fg: cell && cell.getFgColor ? cell.getFgColor() : null };
        }
        return null;
      };
      const bufferText = () => {
        const buf = s.term.buffer.active;
        return Array.from({ length: buf.length }, (_value, row) => buf.getLine(row)?.translateToString(true) || '').join('\n');
      };
      // These are the exact stable PTY bytes above: a fresh reconcile carrying
      // them is an authority-preserving replacement for legacy interim damage.
      const authoritativeSnapshot = '\x1b[38;2;200;100;50mFIDELITY_BASE_READY ⠙\x1b[0m\r\n';
      const beforeRaw = bufferText();
      const raw = 'RAW_INTERIM_MUST_NOT_REWRITE\r\n';
      onSnapshot({
        type: 'snapshot', id: sessionId, data: raw, interim: true,
        formattedSnapshot: false, ptyCols: s.term.cols, ptyRows: s.term.rows,
      });
      await new Promise(resolve => s.term.write('', resolve));
      const afterRaw = bufferText();
      const interim = '\x1b[?2026h\x1bc\x1b[38;2;12;34;56mFIDELITY_SAME_PLAIN ⠋\x1b[0m\r\n\x1b[?2026l';
      onSnapshot({
        type: 'snapshot', id: sessionId, data: interim, interim: true,
        formattedSnapshot: true, ptyCols: s.term.cols, ptyRows: s.term.rows,
      });
      await new Promise(resolve => s.term.write('', resolve));
      const afterFormattedInterim = bufferText();
      await new Promise((resolve) => s.term.write('LEGACY_INTERIM_CORRUPTION\r\n', resolve));
      s._snapshotRestoreLastAppliedSource = 'interim-snapshot';
      // A longer local plain copy must not displace the shorter, styled authority.
      s._savedScrollbackText = 'OLD_PLAIN_HISTORY_MUST_NOT_REPLACE_ANSI '.repeat(2).concat('\r\n').repeat(40);
      s._savedScrollbackStats = null;
      const applyCountBeforeFull = Number(s._snapshotRestoreApplyCount || 0);
      const skipCountBeforeFull = Number(s._snapshotRestoreSkipCount || 0);
      const ansiFull = authoritativeSnapshot;
      onSnapshot({
        type: 'snapshot', id: sessionId, data: ansiFull,
        ptyCols: s.term.cols, ptyRows: s.term.rows, restoreSource: 'reconcile',
      });
      return {
        beforeRaw,
        afterRaw,
        afterFormattedInterim,
        lastAppliedSource: s._snapshotRestoreLastAppliedSource || '',
        lastSkippedSource: s._snapshotRestoreLastSkippedSource || '',
        inPlaceSkippedReason: s._inPlaceSnapshotSkippedReason || '',
        applyCountBeforeFull,
        applyCountAfterFull: Number(s._snapshotRestoreApplyCount || 0),
        skipCountBeforeFull,
        skipCountAfterFull: Number(s._snapshotRestoreSkipCount || 0),
        lastSkippedSource: s._snapshotRestoreLastSkippedSource || '',
      };
    }, sid);

    await expect.poll(() => page.evaluate(({ id, before }) => {
      const s = window._ctmState.sessions.get(id);
      if (s._snapshotRestoreLastAppliedSource !== 'reconcile' || Number(s._snapshotRestoreApplyCount || 0) <= before) return null;
      const buf = s.term.buffer.active;
      for (let row = 0; row < buf.length; row += 1) {
        if (/LEGACY_INTERIM_CORRUPTION|OLD_PLAIN_HISTORY_MUST_NOT_REPLACE_ANSI/.test(buf.getLine(row)?.translateToString(true) || '')) return null;
      }
      for (let row = 0; row < buf.length; row += 1) {
        const line = buf.getLine(row);
        const text = line ? line.translateToString(true) : '';
        if (!text.includes('FIDELITY_BASE_READY')) continue;
        const col = text.indexOf('FIDELITY_BASE_READY');
        return { text, fg: line.getCell(col)?.getFgColor?.() ?? null };
      }
      return null;
    }, { id: sid, before: result.applyCountBeforeFull })).toEqual(expect.objectContaining({ text: expect.stringContaining('⠙'), fg: 0xc86432 }));

    expect(result.afterRaw, JSON.stringify(result)).toBe(result.beforeRaw);
    expect(result.afterFormattedInterim, JSON.stringify(result)).toBe(result.beforeRaw);
    expect(result.skipCountAfterFull, JSON.stringify(result)).toBe(result.skipCountBeforeFull);
  });

  test('terminal restore requests use per-session scrollback limits', async ({ page }) => {
    test.setTimeout(120000);

    const sidA = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("SCROLLBACK_SETTING_A_READY\\n"); setInterval(()=>{},60000);',
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'SCROLLBACK_SETTING_A_READY', { sessionId: sidA });

    const sidB = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("SCROLLBACK_SETTING_B_READY\\n"); setInterval(()=>{},60000);',
    ], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'SCROLLBACK_SETTING_B_READY', { sessionId: sidB });

    await clickSessionTab(page, sidA);
    const toolbarA = page.locator(`.session-toolbar[data-session-id="${sidA}"]`);
    await toolbarA.locator('.stream-export-trigger').click();
    await toolbarA.locator('.stream-export-item', { hasText: '10000 rows' }).click();
    await page.evaluate((sid) => setSessionSnapshotScrollbackRows(sid, 300), sidB);

    const settings = await page.evaluate(({ a, b }) => {
      return {
        a: getSessionSnapshotScrollbackRows(a),
        b: getSessionSnapshotScrollbackRows(b),
      };
    }, { a: sidA, b: sidB });
    expect(settings).toEqual({ a: 10000, b: 300 });

    await installWsProbe(page);
    await resetWsProbe(page);

    const protocolType = 'snapshot';
    const expectedRowsA = 10000;
    const expectedRowsB = 300;
    await page.evaluate(({ sid }) => {
      const s = window._ctmState.sessions.get(sid);
      window._ctmSendTerminalRestoreRequest(sid, 'snapshot', { cols: s.term.cols, rows: s.term.rows });
    }, { sid: sidA });
    await page.waitForFunction(({ sid, type }) => (
      window.__tabSwitchWsMessages || []
    ).some((message) => message.id === sid && message.type === type), { sid: sidA, type: protocolType });
    const aMessages = await readWsMessagesFor(page, sidA, [protocolType]);
    expect(aMessages.some((m) => m.scrollback === expectedRowsA), JSON.stringify(aMessages)).toBe(true);

    await resetWsProbe(page);
    await clickSessionTab(page, sidB);
    await page.evaluate(({ sid }) => {
      const s = window._ctmState.sessions.get(sid);
      window._ctmSendTerminalRestoreRequest(sid, 'snapshot', { cols: s.term.cols, rows: s.term.rows });
    }, { sid: sidB });
    await page.waitForFunction(({ sid, type }) => (
      window.__tabSwitchWsMessages || []
    ).some((message) => message.id === sid && message.type === type), { sid: sidB, type: protocolType });
    const bMessages = await readWsMessagesFor(page, sidB, [protocolType]);
    expect(bMessages.some((m) => m.scrollback === expectedRowsB), JSON.stringify(bMessages)).toBe(true);
  });
});
