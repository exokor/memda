// @ts-check
// Regression: when a TUI agent (Claude Code / Codex) finishes its turn and goes
// idle, the browser Term view could stick on a stale mid-repaint frame until a
// manual refresh. The server now pushes an authoritative clean-snapshot on
// turn-finish (server.js _forceCleanFinalRenderOnIdle); on the client side the
// idle-render detector _maybeRecoverIdleTerminalRender is provider-agnostic but REPORT-ONLY:
// it writes one terminal-render-divergence client-diag row per episode and sends no
// reflow / keyframe request. The server-dropped-output obligation (onTerminalDirty) is the
// one that still requests a token-correlated keyframe. This spec drives the client
// dispatcher directly and asserts the guards, mirroring post-restart-claude-stale-frame.spec.js.
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  getBaseURL,
  waitForTerminalOutput,
  waitForTerminalActivationSettled,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Idle stale-frame heal (provider-agnostic)', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('READY session reports an idle stale viewport as one divergence row, with no request and no snapshot debt', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', [
      'process.stdin.setRawMode(true);',
      'process.stdin.resume();',
      'process.stdout.write("IDLE_V2_READY\\n");',
      'process.stdin.on("data", (chunk) => {',
      '  if (chunk.toString("utf8") === "i") process.stdout.write("IDLE_V2_INPUT_OK\\n");',
      '});',
      'setInterval(() => {}, 60000);',
    ].join(' ')]);
    await waitForTerminalOutput(page, 'IDLE_V2_READY', { sessionId: id });
    const otherId = await createSession(page, 'node', [
      '-e', 'process.stdout.write("IDLE_V2_OTHER\\n"); setInterval(() => {}, 60000);',
    ]);
    await waitForTerminalOutput(page, 'IDLE_V2_OTHER', { sessionId: otherId });
    await page.locator(`#tabbar .tab[data-session-id="${id}"]`).first().click();

    // Recovery may reconcile a client fit that is ahead of the server grid.
    // Require a usable live route, not convergence that recovery itself supplies.
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState?.sessions?.get(sid);
      return {
        active: window._ctmState?.activeTab === sid,
        phase: window._ctmGetSessionViewState?.(sid)?.phase || '',
        inputDisabled: s?.term?.options?.disableStdin === true,
        routeOwned: _stateSyncRouteOwnsRecovery(s),
        writerIdle: !s?.writer?.scheduled && !s?.writer?._chunking && !s?.writer?.queue,
        bootstrapPending: !!s?._terminalBootstrapPending,
      };
    }, id)).toEqual({
      active: true, phase: 'ready', inputDisabled: false,
      routeOwned: true, writerIdle: true, bootstrapPending: false,
    });
    // The tab activation itself owns a double-rAF hot/transaction decision. Wait
    // for that existing lifecycle boundary before measuring whether the later
    // idle-recovery operation creates a new activation/bootstrap; otherwise the
    // tab callback can legitimately settle between the reset below and the
    // first assertion.
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    await expect.poll(() => page.evaluate((sid) => (
      window._ctmGetSessionViewState?.(sid)?.phase || ''
    ), id)).toBe('ready');

    const requested = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      s.meta = { ...(s.meta || {}), agentType: 'claude' };
      s._claudeIdleRenderRecoveryRequestedAt = 0;
      s._needsLifecycleSnapshot = false;
      s._needsAuthoritativeSnapshot = false;
      s._cachedSnapshotDirty = false;
      s._serverDroppedOutput = false;
      s._snapshotPending = null;
      if (s.writer) s.writer._queueTruncated = false;
      _clearStateSyncKeyframeRequest(s);
      _clearTerminalRenderDivergenceEpisodes(s);
      const sent = [];
      const originalSend = window.send;
      window.send = (message) => {
        sent.push(message);
        return originalSend(message);
      };
      try {
        const first = window._maybeRecoverIdleTerminalRender(sid, 'authoritative-idle');
        const second = window._maybeRecoverIdleTerminalRender(sid, 'authoritative-idle');
        return {
          first,
          second,
          sent: sent.map((message) => ({
            type: message?.type || '',
            id: message?.id || '',
            cols: Number(message?.cols || 0),
            rows: Number(message?.rows || 0),
            requestToken: String(message?.requestToken || ''),
            event: String(message?.event || ''),
            site: String(message?.details?.site || ''),
          })),
          bootstrapPending: !!s._terminalBootstrapPending,
          flags: {
            snapshotPending: !!s._snapshotPending,
            needsAuthoritativeSnapshot: !!s._needsAuthoritativeSnapshot,
            needsLifecycleSnapshot: !!s._needsLifecycleSnapshot,
            cachedSnapshotDirty: !!s._cachedSnapshotDirty,
          },
        };
      } finally {
        window.send = originalSend;
      }
    }, id);

    expect(requested.first).toBe(true);
    expect(requested.second).toBe(false);
    expect(requested.flags).toEqual({
      snapshotPending: false,
      needsAuthoritativeSnapshot: false,
      needsLifecycleSnapshot: false,
      cachedSnapshotDirty: false,
    });
    // No new activation/bootstrap was created by the recovery: no
    // terminal-bootstrap/snapshot/attach request for this id, and the
    // bootstrap-pending latch never armed.
    expect(requested.bootstrapPending).toBe(false);
    expect(requested.sent.some((message) => (
      ['terminal-bootstrap', 'snapshot', 'attach'].includes(message.type) && message.id === id
    ))).toBe(false);
    // The idle heal is report-only -- one divergence row, no keyframe/reflow send.
    expect(requested.sent.some((message) => ['keyframe-req', 'reflow', 'reconcile'].includes(message.type))).toBe(false);
    expect(requested.sent.filter((message) => message.type === 'client-diag')).toEqual([
      expect.objectContaining({ id, event: 'terminal-render-divergence', site: 'claude-idle-stale-viewport' }),
    ]);

    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState?.sessions?.get(sid);
      return {
        phase: window._ctmGetSessionViewState?.(sid)?.phase || '',
        recoveryPending: !!s?._stateSyncAuthoritativeRecovery,
        snapshotPending: !!s?._snapshotPending,
        needsAuthoritativeSnapshot: !!s?._needsAuthoritativeSnapshot,
        needsLifecycleSnapshot: !!s?._needsLifecycleSnapshot,
        fullyRendered: s?._renderLedger?.fullyRendered === true,
        inputDisabled: s?.term?.options?.disableStdin === true,
        bootstrapPending: !!s?._terminalBootstrapPending,
      };
    }, id)).toEqual({
      phase: 'ready',
      recoveryPending: false,
      snapshotPending: false,
      needsAuthoritativeSnapshot: false,
      needsLifecycleSnapshot: false,
      fullyRendered: true,
      inputDisabled: false,
      bootstrapPending: false,
    });

    await page.locator(`#tabbar .tab[data-session-id="${otherId}"]`).first().click();
    await page.locator(`#tabbar .tab[data-session-id="${id}"]`).first().click();
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState?.sessions?.get(sid);
      return {
        phase: window._ctmGetSessionViewState?.(sid)?.phase || '',
        inputDisabled: s?.term?.options?.disableStdin === true,
        serverRequestPending: !!s?._terminalBootstrapPending,
      };
    }, id)).toEqual({
      phase: 'ready',
      inputDisabled: false,
      serverRequestPending: false,
    });
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      s._idleHealInputTrace = [];
      const note = (kind, value) => s._idleHealInputTrace.push({
        kind,
        value: String(value || ''),
        at: Date.now(),
      });
      s.term?.onData?.((data) => note('onData', data));
      window._ctmState.ws?.addEventListener?.('message', event => {
        try {
          const message = JSON.parse(String(event.data || ''));
          if (message?.id === sid && message?.type === 'input-dropped') {
            note('input-dropped', message.reason || '');
          }
        } catch (_) {
          // Diagnostic-only listener; binary/non-JSON frames are unrelated.
        }
      });
      s.term?.focus();
    }, id);
    await page.keyboard.type('i');
    // The echo IS the verdict, so this wait ends on the echo or on the test's own hang guard
    // (playwright.config.js expect/test timeout 60000): the retired 2500 ms deadline decided this
    // case on host speed. The catch below still appends the client trace and the server
    // diagnostics to whatever ended the wait.
    try {
      await waitForTerminalOutput(page, 'IDLE_V2_INPUT_OK', { sessionId: id });
    } catch (error) {
      const client = await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        return {
          phase: window._ctmGetSessionViewState?.(sid)?.phase || '',
          inputDisabled: s?.term?.options?.disableStdin === true,
          access: (_sessionGeometrySnapshot(s) || {}).access || '',
          claimDisposition: s?._geometryClaimDispositionV2 || '',
          claimReason: s?._geometryClaimReasonV2 || '',
          claimAwaiting: !!s?._terminalGeometryClaimAwaitingV2,
          trace: s?._idleHealInputTrace || [],
        };
      }, id);
      const response = await page.request.get(
        `${getBaseURL()}/api/sessions/${encodeURIComponent(id)}/diagnostics`,
      );
      const body = response.ok() ? await response.json() : {};
      throw new Error(`${error.message}\nClient: ${JSON.stringify(client)}\nDiagnostics: ${JSON.stringify((body.diagnostics || []).slice(-80))}`);
    }
  });

  test('a sent recovery request is not re-asked when the session is hidden and shown again', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', [
      'process.stdin.setRawMode(true);',
      'process.stdin.resume();',
      'process.stdout.write("IDLE_V2_HIDE_READY\\n");',
      'process.stdin.on("data", (chunk) => {',
      '  if (chunk.toString("utf8") === "h") process.stdout.write("IDLE_V2_HIDE_INPUT_OK\\n");',
      '});',
      'setInterval(() => {}, 60000);',
    ].join(' ')]);
    await waitForTerminalOutput(page, 'IDLE_V2_HIDE_READY', { sessionId: id });
    const otherId = await createSession(page, 'node', [
      '-e', 'process.stdout.write("IDLE_V2_HIDE_OTHER\\n"); setInterval(() => {}, 60000);',
    ]);
    await waitForTerminalOutput(page, 'IDLE_V2_HIDE_OTHER', { sessionId: otherId });
    await page.locator(`#tabbar .tab[data-session-id="${id}"]`).first().click();
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState?.sessions?.get(sid);
      return window._ctmGetSessionViewState?.(sid)?.phase === 'ready'
        && s?.term?.options?.disableStdin !== true;
    }, id)).toBe(true);

    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const originalSend = window.send;
      const captured = [];
      window.__idleRecoveryOriginalSend = originalSend;
      window.__idleRecoveryCaptured = captured;
      window.send = (message) => {
        if (message?.type === 'keyframe-req'
            && String(message?.requestToken || '').startsWith('authoritative-v2:')) {
          captured.push({ ...message, at: Date.now() });
          return true;
        }
        return originalSend(message);
      };
      onTerminalDirty({
        id: sid,
        reason: 'output-budget',
        socketGeneration: Number(window._ctmState._socketGeneration || 0),
      });
    }, id);
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        token: String(s._stateSyncAuthoritativeRecovery?.requestToken || ''),
        attempts: window.__idleRecoveryCaptured.length,
        serverDroppedOutput: s._serverDroppedOutput === true,
        needsAuthoritativeSnapshot: s._needsAuthoritativeSnapshot === true,
        queueTruncated: s.writer?._queueTruncated === true,
      };
    }, id)).toEqual({
      token: expect.stringMatching(/^authoritative-v2:/),
      attempts: 1,
      serverDroppedOutput: true,
      needsAuthoritativeSnapshot: true,
      queueTruncated: true,
    });

    await page.locator(`#tabbar .tab[data-session-id="${otherId}"]`).first().click();
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        captured: window.__idleRecoveryCaptured.length,
        pending: !!s._stateSyncAuthoritativeRecovery,
        retryTimer: !!s._stateSyncKeyframeRequestTimer,
      };
    }, id)).toEqual({ captured: 1, pending: true, retryTimer: false });

    // A recovery request that
    // was SENT is never re-asked when the tab returns -- "a request on a live socket is not
    // lost". Keep the capture wrapper in place (it swallows the token request, standing in for
    // a lost frame) and prove that re-activating the session sends no second token request and
    // leaves the one obligation pending, instead of the retired visibility-return re-ask.
    await page.locator(`#tabbar .tab[data-session-id="${id}"]`).first().click();
    await waitForTerminalActivationSettled(page, id);
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState?.sessions?.get(sid);
      return {
        phase: window._ctmGetSessionViewState?.(sid)?.phase || '',
        inputDisabled: s?.term?.options?.disableStdin === true,
        captured: window.__idleRecoveryCaptured.length,
        pending: !!s?._stateSyncAuthoritativeRecovery,
      };
    }, id)).toEqual({ phase: 'ready', inputDisabled: false, captured: 1, pending: true });

    await page.evaluate((sid) => {
      window.send = window.__idleRecoveryOriginalSend;
      delete window.__idleRecoveryOriginalSend;
      delete window.__idleRecoveryCaptured;
      _clearStateSyncAuthoritativeRecovery(window._ctmState.sessions.get(sid));
    }, id);
    await page.evaluate((sid) => window._ctmState.sessions.get(sid)?.term?.focus(), id);
    await page.keyboard.type('h');
    await waitForTerminalOutput(page, 'IDLE_V2_HIDE_INPUT_OK', { sessionId: id });
  });

  test('an unrelated keyframe cannot complete the authoritative recovery token', async ({ page }) => {
    const id = await createSession(page, 'node', [
      '-e', 'process.stdout.write("IDLE_V2_CORRELATION_READY\\n"); setInterval(() => {}, 60000);',
    ]);
    await waitForTerminalOutput(page, 'IDLE_V2_CORRELATION_READY', { sessionId: id });
    await expect.poll(() => page.evaluate((sid) => (
      window._ctmGetSessionViewState?.(sid)?.phase || ''
    ), id)).toBe('ready');

    const armed = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const originalSend = window.send;
      const captured = [];
      window.__idleCorrelationOriginalSend = originalSend;
      window.__idleCorrelationCaptured = captured;
      window.send = (message) => {
        if (message?.type === 'keyframe-req'
            && String(message?.requestToken || '').startsWith('authoritative-v2:')) {
          captured.push({ ...message, at: Date.now() });
          return true;
        }
        return originalSend(message);
      };
      const beforeSeq = Number(s._stateSyncLastRenderedSeq || 0);
      // The idle detector no longer arms a token; the server-dropped-output fact
      // (onTerminalDirty) is the remaining requester of an authoritative-v2 keyframe.
      onTerminalDirty({
        id: sid,
        reason: 'output-budget',
        socketGeneration: Number(window._ctmState._socketGeneration || 0),
      });
      const requested = captured.length === 1;
      originalSend({
        type: 'keyframe-req',
        id: sid,
        claimVisible: true,
        requestToken: 'unrelated-keyframe-test',
      });
      return {
        requested,
        beforeSeq,
        token: String(s._stateSyncAuthoritativeRecovery?.requestToken || ''),
      };
    }, id);
    expect(armed.requested).toBe(true);
    expect(armed.token).toMatch(/^authoritative-v2:/);

    await expect.poll(() => page.evaluate(({ sid, beforeSeq }) => {
      const s = window._ctmState.sessions.get(sid);
      return Number(s._stateSyncLastRenderedSeq || 0) > beforeSeq;
    }, { sid: id, beforeSeq: armed.beforeSeq })).toBe(true);
    // The unrelated keyframe rendered (seq advanced above) and must NOT have completed the
    // token-correlated recovery. The client keeps no retry timer or attempt budget any more
    // (a keyframe request is one send and is always served), so the
    // only thing left to assert is the correlation itself.
    const after = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        requestedOnce: window.__idleCorrelationCaptured.length === 1,
        pending: !!s._stateSyncAuthoritativeRecovery,
        sameToken: String(s._stateSyncAuthoritativeRecovery?.requestToken || ''),
      };
    }, id);
    expect(after).toEqual({ requestedOnce: true, pending: true, sameToken: armed.token });

    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      window.send = window.__idleCorrelationOriginalSend;
      delete window.__idleCorrelationOriginalSend;
      delete window.__idleCorrelationCaptured;
      _clearStateSyncAuthoritativeRecovery(s);
    }, id);
  });

  test('terminal-dirty received while hidden transfers into the next full activation', async ({ page }) => {
    const id = await createSession(page, 'node', [
      '-e', 'process.stdout.write("IDLE_V2_HIDDEN_DIRTY_READY\\n"); setInterval(() => {}, 60000);',
    ]);
    await waitForTerminalOutput(page, 'IDLE_V2_HIDDEN_DIRTY_READY', { sessionId: id });
    const otherId = await createSession(page, 'node', [
      '-e', 'process.stdout.write("IDLE_V2_HIDDEN_DIRTY_OTHER\\n"); setInterval(() => {}, 60000);',
    ]);
    await waitForTerminalOutput(page, 'IDLE_V2_HIDDEN_DIRTY_OTHER', { sessionId: otherId });
    await page.evaluate((sid) => onTerminalDirty({
      id: sid,
      reason: 'output-budget',
      dirtyGeneration: 1,
      socketGeneration: Number(window._ctmState._socketGeneration || 0),
    }), id);
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        active: window._ctmState.activeTab === sid,
        pending: !!s._stateSyncAuthoritativeRecovery,
        waiting: s._stateSyncAuthoritativeRecovery?.waitingForVisibility === true,
        retryTimer: !!s._stateSyncKeyframeRequestTimer,
        dropped: s._serverDroppedOutput === true,
      };
    }, id)).toEqual({
      active: false,
      pending: true,
      waiting: true,
      retryTimer: false,
      dropped: true,
    });

    // The re-ask of a SENT token was deleted; this record was never sent, so the
    // activation sends it exactly once (pass-through counter, the server answers it).
    await page.evaluate(() => {
      const originalSend = window.send;
      window.__hiddenDirtyRequests = 0;
      window.send = (message) => {
        if (message?.type === 'keyframe-req'
            && String(message?.requestToken || '').startsWith('authoritative-v2:')) {
          window.__hiddenDirtyRequests += 1;
        }
        return originalSend(message);
      };
    });
    await page.locator(`#tabbar .tab[data-session-id="${id}"]`).first().click();
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        phase: window._ctmGetSessionViewState?.(sid)?.phase || '',
        pending: !!s._stateSyncAuthoritativeRecovery,
        inputDisabled: s.term?.options?.disableStdin === true,
        dropped: s._serverDroppedOutput === true,
        authoritative: s._needsAuthoritativeSnapshot === true,
        truncated: s.writer?._queueTruncated === true,
      };
    }, id)).toEqual({
      phase: 'ready',
      pending: false,
      inputDisabled: false,
      dropped: false,
      authoritative: false,
      truncated: false,
    });
    expect(await page.evaluate(() => window.__hiddenDirtyRequests)).toBe(1);
  });

  test('Claude idle reports one divergence row with guards and sends no recovery request; Codex routing unchanged', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', 'console.log("IDLE_CORRELATED_ROUTE_READY"); setInterval(()=>{},1e9)']);
    await waitForTerminalOutput(page, 'IDLE_CORRELATED_ROUTE_READY', { sessionId: id });
    await waitForTerminalActivationSettled(page, id);
    await page.waitForFunction(sid => _stateSyncRouteOwnsRecovery(window._ctmState.sessions.get(sid)), id);

    const result = await page.evaluate((sid) => {
      const state = window._ctmState;
      const s = state.sessions.get(sid);
      const originalSend = window.send;
      const originalNow = Date.now;
      const originalAgent = s.meta?.agentType;
      const originalRole = s._viewerRole;
      const now = originalNow();
      const sent = [];
      // report-only -- the observable is the divergence row, never a keyframe/reflow.
      const rows = () => sent.filter(message => message.type === 'client-diag'
        && message.event === 'terminal-render-divergence' && message.details?.site === 'claude-idle-stale-viewport').length;
      const recoverySends = () => sent.filter(message => ['keyframe-req', 'reflow', 'reconcile'].includes(message.type)).length;
      const reset = (agentType) => {
        s.meta.agentType = agentType;
        s._viewerRole = 'primary';
        s._claudeIdleRenderRecoveryRequestedAt = 0;
        s._codexIdleRenderRecoveryRequestedAt = 0;
        _clearStateSyncAuthoritativeRecovery(s);
        _clearTerminalRenderDivergenceEpisodes(s);
        if (s.writer) Object.assign(s.writer, { scheduled: false, _chunking: false, queue: '', _userScrollLocked: false });
        sent.length = 0;
      };
      try {
        // All guard calls are synchronous on the established live route. Freeze
        // only Date during this JS turn; no background fitting can interleave.
        Date.now = () => now;
        window.send = message => { sent.push(message); return true; };
        reset('claude');
        const firstAccepted = window._maybeRecoverIdleTerminalRender(sid, 'authoritative-idle');
        const secondAccepted = window._maybeRecoverIdleTerminalRender(sid, 'authoritative-idle');
        const afterClaude = rows();
        const claudeRecoverySends = recoverySends();
        const noRecoveryDebt = !s._stateSyncAuthoritativeRecovery;

        reset('claude');
        s.writer.queue = 'pending-bytes';
        window._maybeRecoverIdleTerminalRender(sid, 'authoritative-idle');
        const afterBusy = sent.length;
        reset('claude');
        s._viewerRole = 'secondary';
        window._maybeRecoverIdleTerminalRender(sid, 'authoritative-idle');
        const afterSecondary = sent.length;
        reset('codex');
        window._maybeRecoverIdleTerminalRender(sid, 'authoritative-idle');
        const afterCodexNoBusy = sent.length;
        reset('shell');
        window._maybeRecoverIdleTerminalRender(sid, 'authoritative-idle');
        const afterShell = sent.length;
        return { firstAccepted, secondAccepted, afterClaude, claudeRecoverySends, noRecoveryDebt, afterBusy, afterSecondary, afterCodexNoBusy, afterShell };
      } finally {
        Date.now = originalNow;
        window.send = originalSend;
        s.meta.agentType = originalAgent;
        s._viewerRole = originalRole;
        _clearStateSyncAuthoritativeRecovery(s);
      }
    }, id);
    expect(result).toEqual({ firstAccepted: true, secondAccepted: false, afterClaude: 1, claudeRecoverySends: 0, noRecoveryDebt: true, afterBusy: 0, afterSecondary: 0, afterCodexNoBusy: 0, afterShell: 0 });
  });
});
