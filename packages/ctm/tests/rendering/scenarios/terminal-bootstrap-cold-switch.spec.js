'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function terminalCommand(ready) {
  return ['-e', [
    `process.stdout.write('${ready}\\n');`,
    "process.stdin.setEncoding('utf8');",
    'process.stdin.resume();',
    "process.stdin.on('data', data => process.stdout.write('ECHO:' + data.trim() + '\\n'));",
  ].join('')];
}

test.describe('cold terminal bootstrap switch', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('real cold recovery switch uses exactly one bootstrap base/ACK before its first ordered delta', async ({ page }) => {
    test.setTimeout(90_000);
    const targetReady = `BOOTSTRAP_TARGET_READY_${Date.now()}`;
    const otherReady = `BOOTSTRAP_OTHER_READY_${Date.now()}`;
    const targetId = await createSession(page, 'node', terminalCommand(targetReady), { readyText: targetReady });
    const otherId = await createSession(page, 'node', terminalCommand(otherReady), { readyText: otherReady });

    await page.locator(`#tabbar-scroll > .tab[data-session-id="${otherId}"]`).click();
    await expect.poll(() => page.evaluate(() => window._ctmState.activeTab)).toBe(otherId);
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      s.needsAttach = true;
      s._needsAuthoritativeSnapshot = true;
      s._terminalBootstrapPending = false;
      // A transport route is not visual projection evidence. This is the production
      // reconnect shape: session inventory has installed the input route, while this
      // browser surface has not accepted or rendered a frame for the current projection.
      s._contentAppliedSeq = 0;
      s._stateSyncLastRenderedSeq = 0;
      window.__bootstrapColdProbe = {
        phase: 'before-base', wire: [], mutators: [], allMutators: [], base: null,
      };
      const probe = window.__bootstrapColdProbe;
      const priorSuppressResize = s._suppressResize === true;
      s._suppressResize = true;
      try {
        // Deliberately diverge only the browser projection. The server PTY/base remains intact.
        s.term.resize(Math.max(1, Number(s.term.cols || 2) - 1), Math.max(1, Number(s.term.rows || 2) - 1));
      } finally {
        s._suppressResize = priorSuppressResize;
      }
      const priorResize = s.term.resize.bind(s.term);
      s.term.resize = (cols, rows) => {
        if (s._terminalBootstrapApplyingGrid === true) {
          probe.bootstrapGridCalls = probe.bootstrapGridCalls || [];
          probe.bootstrapGridCalls.push({ cols: Number(cols), rows: Number(rows) });
        }
        return priorResize(cols, rows);
      };
      const bootstrapClient = window._terminalBootstrapClient;
      for (const method of ['acceptResult', 'ackBase', 'validateDelta', 'commitDelta']) {
        const original = bootstrapClient?.[method]?.bind(bootstrapClient);
        if (!original) continue;
        bootstrapClient[method] = (...args) => {
          const value = original(...args);
          if (method === 'ackBase' && value) {
            // The non-null ACK is created only after the tracked base parser write and seed.
            // It is the product boundary, unlike a later Playwright text observation.
            probe.phase = 'after-base';
            probe.ackSentAt = performance.now();
            probe.base = { seq: Number(value.baseSeq), text: '' };
          }
          probe.bootstrapCalls = probe.bootstrapCalls || [];
          probe.bootstrapCalls.push({ method, value: value || null, args: args.map((arg) => (
            arg && typeof arg === 'object' ? {
              type: arg.type, id: arg.id, baseSeq: arg.baseSeq, seq: arg.seq,
            } : arg
          )) });
          return value;
        };
      }
      const ws = window._ctmState.ws;
      const originalSend = ws.send.bind(ws);
      ws.send = (payload) => {
        try {
          const message = JSON.parse(String(payload));
          probe.wire.push({
            direction: 'send', type: message.type, id: message.id || '',
            reason: message.reason || '', clientMessageId: message.clientMessageId || '',
            dataLength: typeof message.data === 'string' ? message.data.length : 0,
            ids: Array.isArray(message.ids) ? message.ids.length : undefined,
            activeId: message.activeId || '', cols: message.cols, rows: message.rows,
            at: performance.now(),
          });
        } catch {}
        return originalSend(payload);
      };
      ws.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(event.data);
          probe.wire.push({
            direction: 'receive', type: message.type, id: message.id || '', seq: message.seq,
            baseSeq: message.baseSeq, reason: message.reason || '', clientMessageId: message.clientMessageId || '',
            cols: message.cols, rows: message.rows,
            keyframe: message.keyframe === true, displayStable: message.displayStable === true,
            gridRevision: message.gridRevision, baseGridRevision: message.baseGridRevision,
            requestToken: message.requestToken || '',
            at: performance.now(),
          });
        } catch {}
      });
      for (const name of [
        '_subscribeVisibleSessions', '_beginTerminalActivationV2', '_reserveTerminalActivationBeforeSubscription',
        '_sendTerminalRestoreRequest', '_requestStateSyncKeyframe', '_fitTerminalPreservingViewport',
        '_repaintTerminalViewport', '_showLoadingOverlay', '_markTerminalActivationRestoreScheduled',
      ]) {
        const original = window[name];
        if (typeof original !== 'function' || original.__bootstrapProbe) continue;
        const wrapped = function (...args) {
          probe.allMutators.push({ name, phase: probe.phase, at: performance.now() });
          if (probe.phase === 'before-base') probe.mutators.push(name);
          return original.apply(this, args);
        };
        Object.defineProperty(wrapped, '__bootstrapProbe', { value: true });
        try { window[name] = wrapped; } catch {}
      }
      probe.identity = { term: s.term, provider: s._providerId || '', session: s };
    }, targetId);

    await page.locator(`#tabbar-scroll > .tab[data-session-id="${targetId}"]`).click();
    await expect.poll(() => page.evaluate(() => window._ctmState.activeTab)).toBe(targetId);
    await page.waitForFunction(({ id, marker }) => {
      const s = window._ctmState.sessions.get(id);
      const text = Array.from({ length: Number(s?.term?.buffer?.active?.length || 0) }, (_, row) =>
        s.term.buffer.active.getLine(row)?.translateToString(true) || '').join('\n');
      if (!text.includes(marker)) return false;
      const result = window.__bootstrapColdProbe.wire.find((row) => row.direction === 'receive'
        && row.type === 'terminal-bootstrap-result' && row.id === id);
      const baseSeq = Number(result?.baseSeq);
      if (!Number.isSafeInteger(baseSeq) || baseSeq < 0) return false;
      if (Number(window.__bootstrapColdProbe.base?.seq) !== baseSeq) return false;
      window.__bootstrapColdProbe.base.text = text;
      return true;
    }, { id: targetId, marker: targetReady });
    await expect.poll(() => page.evaluate((id) => window.__bootstrapColdProbe.wire
      .filter((row) => row.direction === 'send' && row.type === 'terminal-bootstrap-ack' && row.id === id).length,
    targetId)).toBe(1);

    const beforeInput = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const probe = window.__bootstrapColdProbe;
      return {
        base: probe.base,
        wire: probe.wire,
        mutators: probe.mutators,
        allMutators: probe.allMutators,
        sameTerm: s.term === probe.identity.term,
        sameSession: s === probe.identity.session,
        sameProvider: String(s._providerId || '') === probe.identity.provider,
        pending: s._terminalBootstrapPending === true,
        bootstrapCalls: probe.bootstrapCalls || [],
        bootstrapGridCalls: probe.bootstrapGridCalls || [],
        terminalGrid: { cols: Number(s.term?.cols || 0), rows: Number(s.term?.rows || 0) },
        gridLease: s._terminalBootstrapGridLease || null,
        input: {
          exited: s._exited === true,
          viewerRole: s._viewerRole || 'primary',
          disableStdin: s.term?.options?.disableStdin === true,
          ownership: JSON.parse(JSON.stringify(s._terminalInputOwnership || null)),
          socketGeneration: Number(window._ctmState._socketGeneration || 0),
          bootstrapSocketGeneration: Number(s._terminalBootstrapSocketGeneration || 0),
          routeBootstrapSocketGeneration: Number(s._terminalRouteBootstrapSocketGeneration || 0),
          sequenceSocketGeneration: Number(s._stateSyncSequenceSocketGeneration || 0),
          processGeneration: Number(s._terminalProcessGeneration || 0),
          resumeInputReadyGeneration: Number(s._resumeInputReadyGeneration || 0),
          resumeGeneration: Number(s._resumeAttemptState?.generation || s._resumeGeneration || 0),
        },
      };
    }, targetId);
    const relevantWire = beforeInput.wire.filter((row) => row.id === targetId);
    expect(relevantWire.filter((row) => row.direction === 'send' && row.type === 'terminal-bootstrap')).toHaveLength(1);
    expect(relevantWire.filter((row) => row.direction === 'receive' && row.type === 'terminal-bootstrap-result')).toHaveLength(1);
    expect(relevantWire.filter((row) => row.direction === 'send' && row.type === 'terminal-bootstrap-ack'), JSON.stringify(beforeInput)).toHaveLength(1);
    expect(beforeInput.base.seq).toBeGreaterThanOrEqual(0);
    expect(beforeInput.base.text).toContain(targetReady);
    expect(beforeInput.sameTerm).toBe(true);
    expect(beforeInput.sameSession).toBe(true);
    expect(beforeInput.sameProvider).toBe(true);
    expect(beforeInput.pending).toBe(false);
    expect(beforeInput.gridLease, JSON.stringify(beforeInput)).toBeNull();
    expect(beforeInput.mutators).toEqual([]);
    const baseResult = relevantWire.find((row) => row.direction === 'receive' && row.type === 'terminal-bootstrap-result');
    expect(beforeInput.bootstrapGridCalls, JSON.stringify(beforeInput)).toEqual([
      { cols: Number(baseResult.cols), rows: Number(baseResult.rows) },
    ]);
    expect(beforeInput.terminalGrid.cols, JSON.stringify(beforeInput)).toBeGreaterThan(0);
    expect(beforeInput.terminalGrid.rows, JSON.stringify(beforeInput)).toBeGreaterThan(0);
    expect(relevantWire.filter((row) => row.direction === 'send' && row.type === 'nack'),
      JSON.stringify(beforeInput)).toEqual([]);
    const firstAuthoritativeFrame = relevantWire.find((row) => row.direction === 'receive'
      && /^(frame|frame-v2)$/.test(row.type));
    const firstPostBaseFit = beforeInput.allMutators.find((row) =>
      row.name === '_fitTerminalPreservingViewport' && row.phase === 'after-base');
    if (firstPostBaseFit) {
      expect(firstAuthoritativeFrame, JSON.stringify(beforeInput)).toBeTruthy();
      expect(firstAuthoritativeFrame.at, JSON.stringify(beforeInput))
        .toBeLessThan(firstPostBaseFit.at);
    }
    expect(relevantWire.filter((row) => row.direction === 'send' && /^(attach|snapshot|keyframe-req|terminal-activate)/.test(row.type))).toEqual([]);

    const marker = `BOOTSTRAP_ECHO_${Date.now()}`;
    const input = page.locator(`#term-${targetId} .xterm-helper-textarea`);
    await input.focus();
    await page.keyboard.type(marker);
    await page.keyboard.press('Enter');
    try {
      await waitForTerminalOutput(page, `ECHO:${marker}`, { sessionId: targetId });
    } catch (error) {
      const diagnostic = await page.evaluate((id) => {
        const probe = window.__bootstrapColdProbe || {};
        const s = window._ctmState.sessions.get(id) || {};
        return {
          targetWireSinceAck: (probe.wire || []).filter((row) => row.id === id
            && row.at >= (probe.ackSentAt || 0) - 50),
          framesAfterBase: (probe.wire || []).filter((row) => row.direction === 'receive'
            && row.id === id && /^(frame|frame-v2)$/.test(row.type)
            && Number(row.seq || 0) > Number((probe.base || {}).seq || 0)).map((row) => ({
            seq: row.seq, baseSeq: row.baseSeq, keyframe: row.keyframe, cols: row.cols, rows: row.rows, at: row.at,
          })),
          bootstrapCalls: probe.bootstrapCalls || [],
          input: {
            exited: s._exited === true,
            viewerRole: s._viewerRole || 'primary',
            disableStdin: s.term?.options?.disableStdin === true,
            ownership: s._terminalInputOwnership || null,
            socketGeneration: Number(window._ctmState._socketGeneration || 0),
            bootstrapSocketGeneration: Number(s._terminalBootstrapSocketGeneration || 0),
            routeBootstrapSocketGeneration: Number(s._terminalRouteBootstrapSocketGeneration || 0),
            sequenceSocketGeneration: Number(s._stateSyncSequenceSocketGeneration || 0),
            processGeneration: Number(s._terminalProcessGeneration || 0),
            resumeInputReadyGeneration: Number(s._resumeInputReadyGeneration || 0),
            resumeGeneration: Number(s._resumeAttemptState?.generation || s._resumeGeneration || 0),
          },
        };
      }, targetId);
      throw new Error(`${error.message}\nbootstrap input diagnostic: ${JSON.stringify(diagnostic)}`);
    }
    expect(beforeInput.input.exited, JSON.stringify(beforeInput)).toBe(false);
    expect(beforeInput.input.viewerRole, JSON.stringify(beforeInput)).not.toBe('secondary');
    expect(beforeInput.input.disableStdin, JSON.stringify(beforeInput)).toBe(false);
    expect(beforeInput.input.ownership?.rawTerminalInputEnabled, JSON.stringify(beforeInput)).toBe(true);
    try {
      await expect.poll(() => page.evaluate((id) => {
        const probe = window.__bootstrapColdProbe;
        return probe.wire.find((row) => row.direction === 'receive' && /^(frame|frame-v2)$/.test(row.type)
          && row.id === id && Number(row.seq || 0) === Number(probe.base.seq || 0) + 1
          && Number(row.baseSeq || 0) === Number(probe.base.seq || 0)) || null;
      }, targetId)).not.toBeNull();
    } catch (error) {
      const diagnostic = await page.evaluate((id) => {
        const probe = window.__bootstrapColdProbe || {};
        const s = window._ctmState.sessions.get(id) || {};
        return {
          base: probe.base || null,
          targetWireSinceAck: (probe.wire || []).filter((row) => row.id === id
            && row.at >= (probe.ackSentAt || 0) - 50),
          framesAfterBase: (probe.wire || []).filter((row) => row.direction === 'receive'
            && row.id === id && /^(frame|frame-v2)$/.test(row.type)
            && Number(row.seq || 0) > Number((probe.base || {}).seq || 0)).map((row) => ({
            seq: row.seq, baseSeq: row.baseSeq, keyframe: row.keyframe, cols: row.cols, rows: row.rows, at: row.at,
          })),
          allMutators: probe.allMutators || [],
          mutators: probe.mutators || [],
          bootstrapCalls: probe.bootstrapCalls || [],
          cursor: {
            lastSeq: s._stateSyncLastSeq,
            lastSourceSeq: s._stateSyncLastSourceSeq,
            lastReceivedSeq: s._stateSyncLastReceivedSeq,
            lastRenderedSeq: s._stateSyncLastRenderedSeq,
            contentAppliedSeq: s._contentAppliedSeq,
            pending: s._terminalBootstrapPending,
          },
        };
      }, targetId);
      throw new Error(`${error.message}\nbootstrap delta diagnostic: ${JSON.stringify(diagnostic)}`);
    }
    const echoCount = await page.evaluate(({ id, marker: expected }) => {
      const s = window._ctmState.sessions.get(id);
      const text = Array.from({ length: Number(s?.term?.buffer?.active?.length || 0) }, (_, row) =>
        s.term.buffer.active.getLine(row)?.translateToString(true) || '').join('\n');
      return text.split(`ECHO:${expected}`).length - 1;
    }, { id: targetId, marker });
    expect(echoCount).toBe(1);

    await page.locator(`#tabbar-scroll > .tab[data-session-id="${otherId}"]`).click();
    await expect.poll(() => page.evaluate(() => window._ctmState.activeTab)).toBe(otherId);
    const preRepeat = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const runtime = window.CtmSessionSurfaceRuntime ? _getSessionSurfaceRuntime() : null;
      const subscribed = window._ctmState._lastDeclaredView?.ids?.has?.(id) === true;
      const reusable = _canReuseHotTerminalOnActivation(s, id, { wasSubscribedBeforeActivation: subscribed });
      const conversationDeferred = _shouldDeferTerminalRestoreForConversation(id);
      return {
        bootstrapRequired: _terminalBootstrapRequired(s, { hasReusableHotTerminal: reusable, conversationDeferred }),
        warmSwitchEligible: _warmSessionSwitchEligible(id),
        runtimeHasWarm: runtime?.hasWarm?.(id) === true,
        subscribed,
        reusable,
        reuseCandidate: s._hotActivationReuseCandidateLast || null,
        needsTerminal: s.needsTerminal === true,
        needsAttach: s.needsAttach === true,
        snapshotPending: !!s._snapshotPending,
        snapshotInterimPending: !!s._snapshotInterimPendingAt,
        snapshotRestoreInProgress: s._snapshotRestoreInProgress === true,
        restorePlaceholder: s._restorePlaceholderActive === true,
        restoreDeferred: s._restoreDeferred === true,
        restoreStarting: s._restoreStarting === true,
        restoreResuming: s._restoreResuming === true,
        restoreDeferredStarting: s._restoreDeferredStarting === true,
        needsAuthoritativeSnapshot: s._needsAuthoritativeSnapshot === true,
        serverDroppedOutput: s._serverDroppedOutput === true,
        needsLifecycleSnapshot: s._needsLifecycleSnapshot === true,
        needsDeltaCatchup: s._needsDeltaCatchup === true,
        switchKeyframePending: s._switchKeyframePending === true,
        deltaReattachPending: Number(s._deltaReattachPendingReqId || 0),
        viewerRole: s._viewerRole || 'primary',
      };
    }, targetId);
    expect(preRepeat.bootstrapRequired, JSON.stringify(preRepeat)).toBe(false);
    expect(preRepeat.warmSwitchEligible, JSON.stringify(preRepeat)).toBe(true);
    await page.locator(`#tabbar-scroll > .tab[data-session-id="${targetId}"]`).click();
    await expect.poll(() => page.evaluate(() => window._ctmState.activeTab)).toBe(targetId);
    await waitForTerminalOutput(page, `ECHO:${marker}`, { sessionId: targetId });
    const repeat = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const probe = window.__bootstrapColdProbe;
      return {
        bootstrapRequests: probe.wire.filter((row) => row.direction === 'send'
          && row.type === 'terminal-bootstrap' && row.id === id).length,
        needsAttach: s.needsAttach === true,
        needsAuthoritativeSnapshot: s._needsAuthoritativeSnapshot === true,
        serverDroppedOutput: s._serverDroppedOutput === true,
        needsLifecycleSnapshot: s._needsLifecycleSnapshot === true,
        needsDeltaCatchup: s._needsDeltaCatchup === true,
        switchKeyframePending: s._switchKeyframePending === true,
        deltaReattachPending: Number(s._deltaReattachPendingReqId || 0),
      };
    }, targetId);
    expect(repeat).toEqual({
      bootstrapRequests: 1,
      needsAttach: false,
      needsAuthoritativeSnapshot: false,
      serverDroppedOutput: false,
      needsLifecycleSnapshot: false,
      needsDeltaCatchup: false,
      switchKeyframePending: false,
      deltaReattachPending: 0,
    });
  });

  // Deleted (delivery-path reset):
  // this test's whole subject was the pre-reset race where a frame got admitted into
  // `_terminalApplySupervisor`'s offer()/defer() queue (marking it `running` synchronously,
  // applying later) and the bootstrap gate could flip to `await-result` in that window,
  // refusing an already-admitted frame. The current design replaced the client frame path with a
  // single synchronous call (onStateSyncFrame -> _dispatchStateSyncFrame ->
  // StateSyncClient.handleFrame, no offer/defer/queue in between), and bootstrap-gate
  // refusal (_refuseStateSyncFrameForBootstrapGate) now happens before that dispatch, so
  // there is no "admitted then refused" state to wedge. Confirmed live: sessions no longer
  // populate `s._terminalApplySupervisor` on this path at all (it stays undefined; the
  // lazy `_stateSyncApplySupervisorFor` getter is only reached from the (also mostly
  // deleted) detached-projection-recovery path, never from a normal delta/keyframe frame),
  // so `sup.queueSnapshot()` throws TypeError: Cannot read properties of undefined
  // ('queueSnapshot') 3/3 runs on HEAD. Nothing here asserts a kept behaviour to re-express.
});
