// @ts-check
// @test-inputs: ../../../server.js ../../../lib/session-jobs.js ../../../lib/session-metadata-read.js ../../../lib/read-pool-client.js ../../../lib/bulk-read-service-client.js ../../../lib/transcript-archive-codec.js ../../../lib/transcript-source.js ../../../workers/read-pool-worker.js ../../../workers/bulk-read-service-process.js ../../../server/ ../../../workers/read-pool-worker/
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, waitForTerminalOutput, sendInput, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');
const fs = require('node:fs');
const net = require('node:net');
const zlib = require('node:zlib');
const { getServerInfo, restartServer } = require('../helpers/dev-server');
const { startMetadataBarrier, readMessages, writeMessage } = require('../helpers/metadata-barrier-controller');
const { zstdContentSize } = require('../../../lib/transcript-source');

installRenderIsolation(test);

test.describe('Input freeze recovery', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('metadata decode barrier release reaches a late decoder and close settles pending signals', async () => {
    const barrier = await startMetadataBarrier(getServerInfo().dataDir);
    let decoder = null;
    let closed = false;
    try {
      barrier.release(); // No decoder exists yet: the release must survive this ordering.
      decoder = net.createConnection(barrier.config.socketPath);
      const received = new Promise((resolve, reject) => {
        readMessages(decoder, resolve, reject);
        decoder.once('connect', () => writeMessage(decoder, {
          nonce: barrier.config.nonce, type: 'hello', role: 'decoder',
        }));
      });
      expect(await received).toEqual({ nonce: barrier.config.nonce, type: 'release' });
      expect(barrier.trace.map(event => event.phase)).toEqual(['release-command', 'decoder-connected']);
      const pending = expect(barrier.wait('unreported-signal')).rejects.toThrow('Metadata fixture closed');
      await barrier.close();
      closed = true;
      await pending;
      expect(fs.existsSync(barrier.directory)).toBe(false);
    } finally {
      decoder?.destroy();
      if (!closed) await barrier.close();
    }
  });

  test('real keyboard and reconnect remain live while metadata decode is held', async ({ page }, testInfo) => {
    test.setTimeout(180000); // Hang guard, never an input latency assertion.
    const info = getServerInfo();
    expect([3456, 3457]).not.toContain(info.port);
    expect([3456, 3457]).not.toContain(info.memdaPort);
    const barrier = await startMetadataBarrier(info.dataDir);
    let overrideAttempted = false;
    let jobStarted = false;
    let failure = null;
    const cleanupErrors = [];
    try {
      const records = [
        { type: 'user', sessionId: barrier.config.agentId, cwd: barrier.config.nonceHomeDir,
          message: { role: 'user', content: 'Synthetic metadata barrier fixture' } },
        ...Array.from({ length: 512 }, (_, index) => ({ type: 'progress', index, padding: 'x'.repeat(1024) })),
      ];
      const body = Buffer.from(records.map(record => JSON.stringify(record)).join('\n') + '\n');
      const compressed = zlib.zstdCompressSync(body, {
        params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 },
      });
      expect(zstdContentSize(compressed)).toBeNull();
      fs.writeFileSync(barrier.config.archivePath, compressed, { flag: 'wx' });
      expect(fs.existsSync(barrier.config.logicalPath)).toBe(false);
      const preload = require.resolve('../helpers/metadata-barrier-preload');
      overrideAttempted = true;
      await restartServer({ env: {
        NODE_OPTIONS: [process.env.NODE_OPTIONS || '', `--require=${preload}`].filter(Boolean).join(' '),
        CTM_TEST_METADATA_BARRIER_CONFIG: barrier.configPath,
        CTM_DISABLE_SCHEDULER: '0', CTM_METADATA_SYNC_COLD_SWEEP_TICKS: '1',
        CTM_METADATA_SYNC_READPOOL_TIMEOUT_MS: '600000', CTM_STARTUP_MAINTENANCE_GRACE_MS: '600000',
        CTM_LOAD_SHED: '0', } }); // the barrier force-runs the batch job, so host-load shedding must not pause its admission
      await barrier.wait('registered');
      await openCTM(page);
      const ready = '===METADATA_BARRIER_ECHO_READY===';
      const sessionId = await createSession(page, 'node', ['-e',
        `process.stdout.write('${ready}\\n'); process.stdin.on('data', chunk => process.stdout.write('ECHO:' + chunk));`,
      ], { readyText: ready });
      expect(await barrier.seed()).toEqual({ rowExists: true, fileSize: 0 });
      const started = await barrier.startJob();
      jobStarted = started.started === true;
      expect(started).toEqual({ started: true, shouldRun: false });
      await barrier.held();
      const mainRequest = await barrier.wait('main-request-observed');
      const workerEntry = await barrier.wait('worker-entered');
      expect(mainRequest.bulkServiceEnabled).toBe(true);
      expect(workerEntry.processId).not.toBe(mainRequest.processId);
      expect(await barrier.inspect()).toMatchObject({ pending: true, completed: false, rowExists: true, fileSize: 0 });

      const recordCurrentSocket = async () => page.evaluate(() => {
        window.__metadataBarrierInputs ||= [];
        const socket = window._ctmState.ws;
        const nativeSend = socket.send.bind(socket);
        socket.send = (payload) => {
          try {
            const message = JSON.parse(String(payload));
            if (message.type === 'input') window.__metadataBarrierInputs.push(message);
          } catch { /* expected: binary/non-JSON frames are not raw input messages */ }
          return nativeSend(payload);
        };
      });
      const typeAndEcho = async (token) => {
        const textarea = page.locator(`[id="term-${sessionId}"] .xterm-helper-textarea`);
        await textarea.focus();
        await page.keyboard.type(token);
        await page.keyboard.press('Enter');
        await waitForTerminalOutput(page, `ECHO:${token}`, { sessionId });
        const rawInput = await page.evaluate((sid) => (window.__metadataBarrierInputs || [])
          .filter(message => message.id === sid).map(message => message.data || '').join(''), sessionId);
        expect(rawInput).toContain(token);
        expect(await barrier.inspect()).toMatchObject({ pending: true, completed: false, fileSize: 0 });
        barrier.mark('keyboard-echo', { sequence: barrier.trace.filter(event => event.phase === 'keyboard-echo').length + 1 });
      };
      await recordCurrentSocket();
      await typeAndEcho('metadata-held-typing');
      await page.evaluate(() => window._ctmState.ws.close());
      await page.waitForFunction(() => window._ctmState.ws?.readyState === 1
        && window._ctmState._transportState === 'READY');
      await page.waitForFunction((sid) => {
        const state = window._ctmState;
        const session = state.sessions.get(sid);
        return state.activeTab === sid && session?.term && session._terminalBootstrapPending === false
          && Number(session._terminalRouteBootstrapSocketGeneration || 0) === Number(state._socketGeneration || 0)
          && Number(session._stateSyncSequenceSocketGeneration || 0) === Number(state._socketGeneration || 0);
      }, sessionId);
      await recordCurrentSocket(); // New socket: record and forward its actual native send.
      await typeAndEcho('metadata-held-reconnected');
      // Informational capture only (its failure is annotated, never a verdict). Guarded by a
      // direct, non-waiting state check -- is the screen element actually there? -- so removing the
      // old 5s private deadline cannot turn this into an unbounded wait; the capture itself is
      // bounded by the test's own hang guard (playwright.config.js:24).
      const metadataScreen = page.locator(`[id="term-${sessionId}"] .xterm-screen`);
      try {
        if (await metadataScreen.isVisible()) {
          await metadataScreen.screenshot({ path: testInfo.outputPath('metadata-held-keyboard.png') });
        }
      } catch (error) {
        testInfo.annotations.push({ type: 'informational-screenshot', description: String(error?.message || error) });
      }
      barrier.release();
      const result = await barrier.completed();
      await barrier.wait('decoder-released');
      expect(result.updated).toBeGreaterThanOrEqual(1);
      expect(await barrier.inspect()).toMatchObject({ pending: false, completed: true, rowExists: true, fileSize: body.length });
      expect(fs.existsSync(barrier.config.logicalPath)).toBe(false);
      const releaseOrder = barrier.trace.find(event => event.phase === 'release-command').order;
      const completionOrder = barrier.trace.find(event => event.phase === 'job-completed').order;
      const echoes = barrier.trace.filter(event => event.phase === 'keyboard-echo');
      expect(echoes).toHaveLength(2);
      expect(echoes.every(event => event.order < releaseOrder)).toBe(true);
      expect(completionOrder).toBeGreaterThan(releaseOrder);
    } catch (error) {
      failure = error;
      barrier.mark('qualification-failed');
    } finally {
      try {
        await testInfo.attach('metadata-barrier-order', {
          body: JSON.stringify(barrier.diagnosticTrace(), null, 2), contentType: 'application/json',
        });
      } catch (error) { cleanupErrors.push(error); }
      try { barrier.release(); } catch (error) { cleanupErrors.push(error); }
      if (jobStarted) {
        try { await barrier.completed(); } catch (error) { cleanupErrors.push(error); }
      }
      if (overrideAttempted) {
        try { await restartServer({ env: {} }); } catch (error) { cleanupErrors.push(error); }
      }
      try { await barrier.close(); } catch (error) { cleanupErrors.push(error); }
    }
    if (failure || cleanupErrors.length) throw new AggregateError([failure, ...cleanupErrors].filter(Boolean), 'Metadata browser barrier qualification failed');
  });

  test('input still works after WebSocket reconnect', async ({ page }) => {
    test.setTimeout(120000);

    // Create a shell session
    const readyMarker = '===INPUT_RECONNECT_READY===';
    const sessionId = await createSession(page, 'node', ['-e',
      `process.stdout.write('${readyMarker}\\n'); process.stdin.on('data', chunk => process.stdout.write('ECHO:' + chunk)); setInterval(() => {}, 60000);`,
    ], { readyText: readyMarker });

    // Verify input works before reconnect
    await sendInput(page, 'hello\r');
    await waitForTerminalOutput(page, 'ECHO:hello');

    await page.evaluate((sid) => {
      window.__ctmReconnectSends = [];
      window.__ctmReconnectInbound = [];
      window.__ctmReconnectErrors = [];
      const NativeWebSocket = window.WebSocket;
      function WrappedWebSocket(...args) {
        const socket = new NativeWebSocket(...args);
        const nativeSend = socket.send.bind(socket);
        socket.send = (payload) => {
          try {
            const msg = JSON.parse(String(payload));
            window.__ctmReconnectSends.push({
              type: msg.type,
              id: msg.id || '',
              cols: Number(msg.cols || 0),
              rows: Number(msg.rows || 0),
            });
          } catch {}
          return nativeSend(payload);
        };
        socket.addEventListener('message', (event) => {
          try {
            const msg = JSON.parse(String(event.data));
            if (msg.id === sid || msg.sessionId === sid || msg.type === 'viewer-role'
                || msg.type === 'input-dropped' || msg.type === 'error') {
              window.__ctmReconnectInbound.push(msg);
            }
          } catch {}
        });
        return socket;
      }
      Object.setPrototypeOf(WrappedWebSocket, NativeWebSocket);
      WrappedWebSocket.prototype = NativeWebSocket.prototype;
      WrappedWebSocket.CONNECTING = NativeWebSocket.CONNECTING;
      WrappedWebSocket.OPEN = NativeWebSocket.OPEN;
      WrappedWebSocket.CLOSING = NativeWebSocket.CLOSING;
      WrappedWebSocket.CLOSED = NativeWebSocket.CLOSED;
      window.WebSocket = WrappedWebSocket;
    }, sessionId);

    // Simulate WS disconnect + reconnect (like sleep/wake or network blip).
    // Close the WS — the client will auto-reconnect.
    await page.evaluate(() => {
      window._ctmState.ws.close();
    });

    // Wait for reconnect — the exact inventory/bootstrap route, not legacy attach, owns this.
    await page.waitForFunction(() => {
      return window._ctmState.ws && window._ctmState.ws.readyState === 1
        && window._ctmState._transportState === 'READY';
    });

    await page.waitForFunction((sid) => {
      const state = window._ctmState;
      const session = state.sessions.get(sid);
      return state.activeTab === sid && session?.term
        && session._terminalBootstrapPending === false
        && Number(session._terminalRouteBootstrapSocketGeneration || 0) === Number(state._socketGeneration || 0)
        && Number(session._stateSyncSequenceSocketGeneration || 0) === Number(state._socketGeneration || 0);
    }, sessionId);
    const inventoryMessages = await page.evaluate(() => (
      window.__ctmReconnectSends || []).filter(m => m.type === 'session-inventory')
    );
    expect(inventoryMessages).toHaveLength(1);

    const routeBeforeProbe = await page.evaluate((sid) => {
      const state = window._ctmState;
      const session = state.sessions.get(sid);
      return {
        transport: state._transportState,
        socketGeneration: state._socketGeneration,
        clientId: state._clientId,
        exited: session?._exited === true,
        viewerRole: session?._viewerRole || session?.viewerRole || null,
        disableStdin: session?.term?.options?.disableStdin === true,
        bootstrapPending: session?._terminalBootstrapPending === true,
        routeGeneration: session?._terminalRouteBootstrapSocketGeneration || 0,
        sequenceGeneration: session?._stateSyncSequenceSocketGeneration || 0,
        sends: window.__ctmReconnectSends,
        inbound: window.__ctmReconnectInbound,
      };
    }, sessionId);
    expect(routeBeforeProbe, JSON.stringify(routeBeforeProbe)).toMatchObject({
      transport: 'READY', exited: false, disableStdin: false, bootstrapPending: false,
    });

    // Prove the reattached input and state-sync output paths are both live.
    // Under CPU pressure a frame can take several seconds to paint; repeatedly
    // injecting probes on short timeouts creates an artificial input storm.
    // The probe waits on the echo itself; its only deadline is this test's own hang guard
    // (test.setTimeout above), so a wrong verdict can never come from the host's paint latency.
    await sendInput(page, 'probe\r');
    let probeError = null;
    try {
      await waitForTerminalOutput(page, 'ECHO:probe', { sessionId });
    } catch (error) {
      probeError = String(error?.message || error);
    }
    const routeAfterProbe = await page.evaluate((sid) => {
      const state = window._ctmState;
      const session = state.sessions.get(sid);
      return {
        transport: state._transportState,
        socketGeneration: state._socketGeneration,
        clientId: state._clientId,
        exited: session?._exited === true,
        viewerRole: session?._viewerRole || session?.viewerRole || null,
        disableStdin: session?.term?.options?.disableStdin === true,
        bootstrapPending: session?._terminalBootstrapPending === true,
        routeGeneration: session?._terminalRouteBootstrapSocketGeneration || 0,
        sequenceGeneration: session?._stateSyncSequenceSocketGeneration || 0,
        sends: window.__ctmReconnectSends,
        inbound: window.__ctmReconnectInbound,
        errors: window.__ctmReconnectErrors,
      };
    }, sessionId);
    if (probeError) throw new Error(`post-reconnect probe failed: ${probeError}; authority=${JSON.stringify(routeAfterProbe)}`);

    // NOW test real input after reconnect — this is where the freeze bug manifests.
    // Without the fix, _lastDeclaredView still has the session from the old connection, so
    // the view is never re-declared → output never arrives.
    await sendInput(page, 'world\r');
    let worldError = null;
    try {
      await waitForTerminalOutput(page, 'ECHO:world', { sessionId });
    } catch (error) {
      worldError = String(error?.message || error);
    }
    const routeAfterWorld = await page.evaluate((sid) => {
      const state = window._ctmState;
      const session = state.sessions.get(sid);
      return {
        transport: state._transportState,
        socketGeneration: state._socketGeneration,
        clientId: state._clientId,
        exited: session?._exited === true,
        viewerRole: session?._viewerRole || session?.viewerRole || null,
        disableStdin: session?.term?.options?.disableStdin === true,
        bootstrapPending: session?._terminalBootstrapPending === true,
        routeGeneration: session?._terminalRouteBootstrapSocketGeneration || 0,
        sequenceGeneration: session?._stateSyncSequenceSocketGeneration || 0,
        sends: window.__ctmReconnectSends,
        inbound: window.__ctmReconnectInbound,
        errors: window.__ctmReconnectErrors,
      };
    }, sessionId);
    if (worldError) throw new Error(`post-reconnect world failed: ${worldError}; authority=${JSON.stringify(routeAfterWorld)}`);

    const text = await getTerminalText(page, sessionId);
    expect(text).toContain('ECHO:hello');
    expect(text).toContain('ECHO:world');
  });

  test('restore-started notice blocks readiness until provider output arrives', async ({ page }) => {
    test.setTimeout(60000);

    const readyMarker = '===RESTORE_NOTICE_READY===';
    const sessionId = await createSession(page, 'node', ['-e',
      `process.stdout.write('${readyMarker}\\n'); setInterval(() => {}, 60000);`,
    ], { readyText: readyMarker });

    const blocked = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      s._restoreStartupNoticeActive = true;
      window._terminalRenderCheckFullyRendered(s, 'test-restore-started-notice');
      return window._ctmGetSessionViewState(sid);
    }, sessionId);
    expect(blocked.ready).toBe(false);
    expect(blocked.blockers).toContain('restoreStartupNotice');
    expect(blocked.render.restoreStartupNotice).toBe(true);

    const unblocked = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      s._restoreStartupNoticeActive = false;
      window._terminalRenderCheckFullyRendered(s, 'test-provider-output-arrived');
      return window._ctmGetSessionViewState(sid);
    }, sessionId);
    expect(unblocked.blockers).not.toContain('restoreStartupNotice');
    expect(unblocked.render.restoreStartupNotice).toBe(false);
  });

  test('input works after clicking toolbar buttons', async ({ page }) => {
    test.setTimeout(60000);

    const readyMarker = '===TOOLBAR_INPUT_READY===';
    const sessionId = await createSession(page, 'node', ['-e',
      `process.stdout.write('${readyMarker}\\n'); process.stdin.on('data', chunk => process.stdout.write('ECHO:' + chunk)); setInterval(() => {}, 60000);`,
    ], { readyText: readyMarker });

    // Verify input works before clicking toolbar
    await sendInput(page, 'before\r');
    await waitForTerminalOutput(page, 'ECHO:before');

    // The CLI/Conv view button renders only when _sessionSurfaceIds(id).length > 1,
    // and a node shell has one surface. Click the session-actions (⋯) trigger instead: it exists for every
    // session and steals focus from xterm.js the same way. The toolbar is hoisted into the tab strip.
    const termToggle = page.locator(
      `.session-toolbar[data-session-id="${sessionId}"] .stream-export-menu .stream-export-trigger`
    );
    await termToggle.click();
    // The click's own state change is the event: the same handler flips the trigger's
    // aria-expanded to 'true' (public/js/stream-view.js _buildExportMenu's trigger.onclick),
    // so wait on that instead of a fixed delay. What proves input survived the focus move is
    // the ECHO:after wait below, bounded only by this test's own hang guard.
    await expect(termToggle).toHaveAttribute('aria-expanded', 'true');

    // Input should still work after clicking toolbar — focus recovery fires
    await sendInput(page, 'after\r');
    await waitForTerminalOutput(page, 'ECHO:after');

    const text = await getTerminalText(page, sessionId);
    expect(text).toContain('ECHO:before');
    expect(text).toContain('ECHO:after');
  });

  test('visual bootstrap exhaustion cannot revoke a live composer route', async ({ page }) => {
    test.setTimeout(60000);

    const readyMarker = '===BOOTSTRAP_EXHAUSTION_READY===';
    const sessionId = await createSession(page, 'node', ['-e',
      `process.stdout.write('${readyMarker}\\n'); process.stdin.on('data', chunk => process.stdout.write('ECHO:' + chunk)); setInterval(() => {}, 60000);`,
    ], { readyText: readyMarker });

    const exhausted = await page.evaluate((sid) => {
      const state = window._ctmState;
      const session = state.sessions.get(sid);
      const generation = Number(state._socketGeneration || 0);
      session.needsAttach = true;
      session._needsAuthoritativeSnapshot = true;
      session._terminalBootstrapPending = true;
      session._terminalBootstrapSocketGeneration = generation;
      session._terminalBootstrapRequestSocketGeneration = generation;
      session._terminalBootstrapRequestLastAppliedSeq = Number(session._stateSyncBaseline?.seq || 0);
      session._terminalBootstrapRequestProcessGeneration = 0;
      // The give-up fires only once retryCount reaches TERMINAL_BOOTSTRAP_RETRY_BUDGET (5).
      session._terminalBootstrapRetryCount = window.TERMINAL_BOOTSTRAP_RETRY_BUDGET;
      const retried = _retryTerminalBootstrapAfterAckFailure(
        session,
        { id: sid, baseSeq: Number(session._stateSyncBaseline?.seq || 0) },
        'test-visual-apply-failed',
      );
      return {
        retried,
        generation,
        routeGeneration: Number(session._terminalRouteBootstrapSocketGeneration || 0),
        input: _terminalInputOwnershipForSession(session, _resumeStateForSession(session)),
        disableStdin: session.term.options.disableStdin === true,
      };
    }, sessionId);

    expect(exhausted.retried).toBe(false);
    expect(exhausted.routeGeneration).toBe(exhausted.generation);
    expect(exhausted.input.rawTerminalInputEnabled).toBe(true);
    expect(exhausted.disableStdin).toBe(false);

    const textarea = page.locator(`[id="term-${sessionId}"] .xterm-helper-textarea`);
    await textarea.focus();
    await page.keyboard.type('after-bootstrap-failure');
    await page.keyboard.press('Enter');
    await waitForTerminalOutput(page, 'ECHO:after-bootstrap-failure', { sessionId });
  });

  // A same-socket route
  // reset (server.js's `wasAttached` branch) must not leave the client NACKing or requesting more
  // than one recovery keyframe now that the server forwards the host tuple verbatim instead
  // of fencing on its own ledger read.
  test('a same-socket route reset never nacks or floods keyframe-req once the server routes verbatim', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, 'bash', ['--noprofile', '--norc'], { rows: 24, cols: 80 });

    await page.evaluate(() => {
      window.__wp1Sends = [];
      const ws = window._ctmState.ws;
      const nativeSend = ws.send.bind(ws);
      ws.send = (payload) => {
        try {
          const message = JSON.parse(String(payload));
          window.__wp1Sends.push(message);
        } catch { /* expected: non-JSON frames are not protocol traffic */ }
        return nativeSend(payload);
      };
    });

    await sendInput(page, 'echo MARKER_BEFORE_RESET\n');
    await waitForTerminalOutput(page, 'MARKER_BEFORE_RESET', { sessionId });

    // Same-socket route reset, mirroring terminal-scrollback-never-wiped.spec.js: go through
    // the real client's own request() so the pending-result bookkeeping _handleTerminalBootstrapResult
    // needs is in place, then send it on the same socket generation.
    // Start the capture window here: the session-start geometry adoption (PTY 80x24 vs the
    // viewport-fitted xterm) legitimately costs one surface-grid NACK + keyframe before the
    // marker lands. This test is about what the ROUTE RESET costs, so only count from here.
    await page.evaluate((sid) => {
      window.__wp1Sends = [];
      const s = window._ctmState.sessions.get(sid);
      const request = window._terminalBootstrapClient.request(sid, 0, 0, {
        clientBufferLength: s.term.buffer.normal.length,
      });
      const socketGeneration = Number(window._ctmState._socketGeneration || 0);
      s._terminalBootstrapPending = true;
      s._terminalBootstrapSocketGeneration = socketGeneration;
      s._terminalBootstrapRequestSocketGeneration = socketGeneration;
      s._terminalBootstrapRequestProcessGeneration = 0;
      window._ctmState.ws.send(JSON.stringify(request));
    }, sessionId);

    // The delay here stood in for the route reset's own round trip: `_terminalBootstrapClient`
    // leaves phase 'await-result' only when the server's terminal-bootstrap-result has arrived and
    // been applied/accepted (public/js/terminal-bootstrap-client.js acceptResult -> ackBase), and
    // clears the state on confirmReady. Waiting on that transition is the deterministic version of
    // "let the route reset settle" -- the echo burst below must run on the reset route, and host
    // load can no longer decide whether it did. No deadline of its own: this test's guard bounds it.
    await page.waitForFunction((sid) => {
      const phase = window._terminalBootstrapClient?.snapshot?.(sid)?.phase;
      return phase !== 'await-result';
    }, sessionId);

    for (let i = 0; i < 40; i += 1) {
      await sendInput(page, `echo REBOOT_OK_${i}\n`);
    }
    await waitForTerminalOutput(page, 'REBOOT_OK_39', { sessionId });

    const sends = await page.evaluate(() => window.__wp1Sends || []);
    // Geometry NACKs (the browser re-fits its own grid, the host adopts it through the
    // geometry lease -- which keeps that authority untouched) are the resize protocol, not the
    // rendering baseline this scenario proves. Only lineage/sequence NACKs count here.
    const GEOMETRY_NACKS = new Set(['rejected-content-surface-grid', 'dimensions_mismatch', 'rejected-dims']);
    const nacks = sends.filter((message) => message.type === 'nack' && !GEOMETRY_NACKS.has(String(message.disposition || '')));
    const rejectedDesyncReceipts = sends.filter((message) => (
      message.type === 'frame-receipt' && String(message.disposition || '').startsWith('rejected-desync')
    ));
    const keyframeReqs = sends.filter((message) => message.type === 'keyframe-req');

    expect(nacks, JSON.stringify(sends)).toHaveLength(0);
    expect(rejectedDesyncReceipts, JSON.stringify(sends)).toHaveLength(0);
    expect(keyframeReqs.length, JSON.stringify(sends)).toBeLessThanOrEqual(2);

    const text = await getTerminalText(page, sessionId);
    expect(text).toContain('MARKER_BEFORE_RESET');
    expect(text).toContain('REBOOT_OK_39');
  });
});
