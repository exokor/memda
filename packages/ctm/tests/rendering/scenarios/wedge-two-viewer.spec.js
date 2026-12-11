'use strict';

// The failure this guards: the second viewer's attach triggered a recovery navigation that
// destroyed its execution context before the alternating-input probe could begin, and both
// viewers settled as 'primary' instead of one primary and one secondary.

const { test, expect } = require('@playwright/test');
const {
  createSession,
  getTerminalText,
  getBaseURL,
  installRenderIsolation,
  openCTM,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function diagnostics(page, sessionId) {
  const response = await page.request.get(
    `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
  );
  expect(response.ok()).toBeTruthy();
  return (await response.json()).diagnostics || [];
}

async function contentState(page, sessionId) {
  return page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    return {
      // `role` below is `session?._viewerRole || session?._sessionRole || 'primary'`, so a page
      // with NO session object at all also reports 'primary'. Carry session presence explicitly so the
      // role poll can tell "this page is the primary viewer" apart from "this page has not attached".
      hasSession: !!session,
      seq: Number(session?._contentAppliedSeq || 0),
      snapshotAt: Number(session?._snapshotRestoreLastAppliedAt || 0),
      paintAt: Number(session?._contentPaintAt || 0),
      role: session?._viewerRole || session?._sessionRole || 'primary',
      // The runtime reset deleted activation V2 (`_terminalActivationV2State`);
      // this asserts the resume-state reducer's `.state`/`.generation` instead.
      // The legacy 'ready'
      // phase maps to the reducer's `live` state (this session never goes through the
      // schemaVersion-2 resume protocol, so it settles straight to `live`, not `awaiting_user`/
      // `degraded`/`error`).
      activationPhase: (typeof _resumeStateForSession === 'function' && _resumeStateForSession(session)?.state) || '',
      activationEpoch: Number((typeof _resumeStateForSession === 'function' && _resumeStateForSession(session)?.generation) || 0),
      // `_terminalGeometryAccess` was never a live field; the geometry runtime snapshot is (runtime-04.js).
      geometryAccess: (typeof _sessionGeometrySnapshot === 'function' ? _sessionGeometrySnapshot(session)?.access : '') || '',
      claimDisposition: session?._geometryClaimDispositionV2 || '',
      claimReason: session?._geometryClaimReasonV2 || '',
      inputDisabled: session?.term?.options?.disableStdin === true,
      termCols: Number(session?.term?.cols || 0),
      termRows: Number(session?.term?.rows || 0),
      // `_geometryOwnerGenerationV2` / `_terminalMeasurementV2` were never live fields after the runtime
      // reset (0 definitions in public/); the geometry runtime snapshot is the source
      // (runtime-04.js). With the dead read, clientOwnerGeneration was always 0 and
      // waitForOwnerReadyAtCommittedGrid could never settle.
      ownerGeneration: Number((typeof _sessionGeometrySnapshot === 'function' ? _sessionGeometrySnapshot(session)?.ownerGeneration : 0) || 0),
      measurementId: Number((typeof _sessionGeometrySnapshot === 'function' ? _sessionGeometrySnapshot(session)?.measurement?.measurementId : 0) || 0),
      inputTrace: Array.isArray(session?._wedgeInputTrace) ? session._wedgeInputTrace.slice(-20) : [],
    };
  }, sessionId);
}

async function geometryState(page, sessionId) {
  const response = await page.request.get(
    `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
  );
  expect(response.ok()).toBeTruthy();
  return (await response.json()).geometry || null;
}

// Two animation frames run after every task and microtask the preceding action queued, so the
// client has handled the keystroke — on either ownership path (it forwards it, or it refuses it
// and asks for the lease) — by the time this resolves. That is the state the fixed 50 ms delay
// stood in for: a span the client cannot be relied on to outlive under load.
// Same barrier openCTM applies (helpers/terminal-helpers.js:71).
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function focusTerminalAndType(page, sessionId, text) {
  await page.bringToFront();
  await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    if (!session?.term?.textarea) throw new Error('terminal input is unavailable');
    if (!Array.isArray(session._wedgeInputTrace)) {
      session._wedgeInputTrace = [];
      const note = (kind, value) => {
        session._wedgeInputTrace.push({ kind, value: String(value || ''), at: Date.now() });
        if (session._wedgeInputTrace.length > 40) session._wedgeInputTrace.shift();
      };
      session.term.textarea.addEventListener('keydown', event => note('keydown', event.key), true);
      session.term.textarea.addEventListener('beforeinput', event => note('beforeinput', event.data), true);
      session.term.textarea.addEventListener('input', event => note('input', event.data), true);
      session.term.onData(data => note('onData', data));
      window._ctmState.ws?.addEventListener?.('message', event => {
        try {
          const message = JSON.parse(String(event.data || ''));
          if (message?.id === id && message?.type === 'input-dropped') {
            note('input-dropped', message.reason || '');
          }
        } catch (_) {
          // Diagnostic-only listener: non-JSON frames are irrelevant to this assertion.
        }
      });
    }
    session.term.textarea.focus();
  }, sessionId);
  await page.keyboard.type(text);
  await waitForPaint(page);
}

async function waitForExactInputMarker(page, sessionId, marker) {
  let text = '';
  try {
    // Poll the terminal text the assertion below reads; the retired 2.5 s deadline was a
    // verdict on how fast the PTY echo comes back, and the per-test hang guard already
    // bounds this wait.
    await expect.poll(async () => {
      text = await getTerminalText(page, sessionId);
      return text.includes(marker);
    }).toBe(true);
  } catch (waitError) {
    const observed = Array.from(text.matchAll(/TWO_VIEWER_INPUT_\d+_[0-9a-f]+/g), match => match[0]).slice(-12);
    throw new Error(JSON.stringify({
      expected: marker,
      observed,
      waitError: String(waitError?.message || waitError),
      client: await contentState(page, sessionId),
      geometry: await geometryState(page, sessionId),
      diagnostics: (await diagnostics(page, sessionId)).slice(-80),
    }));
  }
}

async function waitForReadOnlyReady(page, sessionId) {
  await expect.poll(() => contentState(page, sessionId), {
    intervals: [100, 250, 500, 1_000],
  }).toMatchObject({
    role: 'secondary',
    // The runtime reset deleted activation V2; legacy 'ready' phase → live resume-state
    // reducer's 'live' state.
    activationPhase: 'live',
    geometryAccess: 'read-only',
    inputDisabled: true,
  });
}

async function waitForOwnerReadyAtCommittedGrid(page, sessionId) {
  let last = null;
  const readOwnership = async () => {
    const client = await contentState(page, sessionId);
    const geometry = await geometryState(page, sessionId);
    last = {
      role: client.role,
      phase: client.activationPhase,
      access: client.geometryAccess,
      inputDisabled: client.inputDisabled,
      claimDisposition: client.claimDisposition,
      claimReason: client.claimReason,
      clientOwnerGeneration: client.ownerGeneration,
      serverOwnerGeneration: Number(geometry?.lease?.ownerGeneration || 0),
      clientGrid: `${client.termCols}x${client.termRows}`,
      ptyGrid: `${Number(geometry?.pty?.cols || 0)}x${Number(geometry?.pty?.rows || 0)}`,
      leaseGrid: `${Number(geometry?.lease?.cols || 0)}x${Number(geometry?.lease?.rows || 0)}`,
    };
    // The runtime reset deleted activation V2; legacy 'ready' phase → live resume-state
    // reducer's 'live' state.
    return last.role === 'primary'
      && last.phase === 'live'
      && last.access === 'owner'
      && last.inputDisabled === false
      && last.clientOwnerGeneration > 0
      && last.clientOwnerGeneration === last.serverOwnerGeneration
      && last.ptyGrid === last.leaseGrid
      && last.clientGrid === last.ptyGrid;
  };
  try {
    // The settled ownership state IS the verdict; the retired 30 s deadline only decided how
    // long a loaded host may take to reach it. The per-test hang guard bounds it now.
    await expect.poll(readOwnership, { intervals: [100, 250, 500, 1_000] }).toBe(true);
  } catch (waitError) {
    throw new Error(JSON.stringify({
      last,
      waitError: String(waitError?.message || waitError),
      diagnostics: (await diagnostics(page, sessionId)).slice(-80),
    }));
  }
  return last;
}

test('READY secondary terminal-dirty settles from a correlated secondary snapshot', async ({ page, browser }) => {
  test.setTimeout(90_000);
  await openCTM(page);
  const sessionId = await createSession(page, 'node', [
    '-e',
    'process.stdin.setEncoding("utf8"); console.log("SECONDARY_RECOVERY_READY"); ' +
      'process.stdin.on("data",()=>console.log("SECONDARY_RECOVERY_OUTPUT")); ' +
      'setInterval(()=>{},60000);',
  ], { cols: 150, rows: 38 });
  await waitForTerminalOutput(page, 'SECONDARY_RECOVERY_READY', { sessionId });

  const peerContext = await browser.newContext({ viewport: { width: 720, height: 520 } });
  const peer = await peerContext.newPage();
  try {
    await openCTM(peer, { hash: `session=${sessionId}` });
    // `{ timeout }` is gone: page.waitForFunction falls back to the context default, which this
    // config leaves unset (actionTimeout = 0 = the test lifetime), so the per-test hang guard is
    // the only bound and it is no shorter than the 15 s it replaces.
    await peer.waitForFunction((id) => !!window._ctmState?.sessions?.get(id)?.term, sessionId);
    // The runtime reset deleted activation V2 (`_terminalActivationV2State`,
    // `_terminalActivationServerReadyEpoch`, `_terminalActivationV2RequestSent`). Mapped to the
    // live resume-state reducer:
    //   epoch/phase        -> reducer .generation/.state
    //   reason             -> .blockerCode (lossy: not the same taxonomy as the old V2 reason)
    //   terminalInputReadyConfirmed -> the transport-only ownership decision's
    //     rawTerminalInputEnabled (the resume-attempt lease this used to read,
    //     .terminalInputEnabled, is retired)
    //   liveFrameSeq, historyDecision, serverReadyEpoch, requestSent -> NO equivalent, the
    //     concept was deleted outright (liveFrameSeq's `.terminalInput.frameSeq` source was the
    //     same retired lease); kept as always-empty/zero/false so callers that only log them via
    //     JSON.stringify(settledActivation) still get a stable shape. Nothing in this test
    //     asserts these four directly (only phase/epoch/claimDisposition/claimReason/
    //     readOnlyGrant/role are).
    const activationState = (target) => target.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const resume = typeof _resumeStateForSession === 'function' ? _resumeStateForSession(s) : null;
      const ownership = typeof _terminalInputOwnershipForSession === 'function'
        ? _terminalInputOwnershipForSession(s, resume)
        : null;
      return {
        epoch: Number(resume?.generation || 0),
        phase: resume?.state || '',
        reason: String(s?._terminalInputOwnership?.blockerCode || resume?.blockerCode || ''),
        historyDecision: '',
        liveFrameSeq: 0,
        terminalInputReadyConfirmed: ownership?.rawTerminalInputEnabled === true,
        serverReadyEpoch: 0,
        requestSent: false,
        claimDisposition: s?._geometryClaimDispositionV2 || '',
        claimReason: s?._geometryClaimReasonV2 || '',
        readOnlyGrant: s?._terminalReadOnlyActivationGrantV2 || null,
        geometry: typeof _sessionGeometrySnapshot === 'function' ? _sessionGeometrySnapshot(s) : null,
        inputDisabled: s?.term?.options?.disableStdin === true,
        role: s?._viewerRole || 'primary',
      };
    }, sessionId);
    // Hardening: `role` alone cannot tell a genuine primary apart from a page that has not
    // attached yet (both read 'primary'; see contentState). Require both pages to actually hold the
    // session, so the settlement this poll proves is real. Same roles, same order — strictly stronger.
    await expect.poll(async () => {
      const states = [await contentState(page, sessionId), await contentState(peer, sessionId)];
      return {
        roles: states.map((s) => s.role).sort(),
        bothHoldSession: states.every((s) => s.hasSession),
      };
    }).toEqual({ roles: ['primary', 'secondary'], bothHoldSession: true });
    const pageRole = (await contentState(page, sessionId)).role;
    const secondary = pageRole === 'secondary' ? page : peer;
    const primary = secondary === page ? peer : page;
    // The runtime reset deleted activation V2; legacy 'ready'/'degraded' phases map to
    // the reducer's 'live'/'degraded' states.
    await expect.poll(async () => (await activationState(secondary)).phase)
      .toMatch(/^(live|degraded)$/);
    const settledActivation = await activationState(secondary);
    const activationDiagnostics = (await diagnostics(secondary, sessionId)).slice(-40);
    // `epoch` (resume-state .generation) stays 0 by design for this scenario: this session
    // never goes through the schemaVersion-2 resume protocol (it is a live two-viewer session,
    // not a resume), so .generation has no server-issued value to reflect. Assert the settled
    // `state` instead, per the deleted-activation-V2 mapping above.
    expect(settledActivation.phase, JSON.stringify(settledActivation)).toMatch(/^(live|degraded)$/);
    expect(
      settledActivation.phase,
      JSON.stringify({ settledActivation, activationDiagnostics }),
    ).toBe('live');
    // A secondary can record a newer local measurement after its read-only grant;
    // `pending` / `measurement-awaiting-claim` then describes that local claim, not a loss
    // of server ownership. The geometry runtime snapshot and the read-only grant are the
    // canonical authority record. Do not pin a diagnostic reason from a prior measurement.
    await expect.poll(async () => {
      const current = await activationState(secondary);
      const grant = current.readOnlyGrant;
      const geometry = current.geometry;
      return current.role === 'secondary'
        && current.phase === 'live'
        && current.inputDisabled === true
        && geometry?.access === 'read-only'
        && Number(geometry?.ownerGeneration || 0) > 0
        && Number(geometry?.committedGrid?.cols || 0) > 0
        && Number(geometry?.committedGrid?.rows || 0) > 0
        && Number(grant?.ownerGeneration || 0) === Number(geometry?.ownerGeneration || 0)
        && Number(grant?.cols || 0) === Number(geometry?.committedGrid?.cols || 0)
        && Number(grant?.rows || 0) === Number(geometry?.committedGrid?.rows || 0);
    }).toBe(true);
    await secondary.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    const readOnlyProjection = await secondary.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      return {
        grant: s?._terminalReadOnlyActivationGrantV2 || null,
        grid: { cols: Number(s?.term?.cols || 0), rows: Number(s?.term?.rows || 0) },
        correctionEpoch: Number(s?._terminalGeometryCorrectionFence || 0),
        correctionQueued: s?._terminalGeometryCorrectionQueued === true,
      };
    }, sessionId);
    expect(readOnlyProjection.grant, JSON.stringify(readOnlyProjection)).toMatchObject({
      cols: readOnlyProjection.grid.cols,
      rows: readOnlyProjection.grid.rows,
    });
    expect(readOnlyProjection.correctionEpoch).toBe(0);
    expect(readOnlyProjection.correctionQueued).toBe(false);
    const before = await contentState(secondary, sessionId);
    // Snapshot capture for the secondary's correlated `secondary-push` snapshot. Installed once,
    // unchanged from the earlier version; `window.onSnapshot` is index.html's global function
    // declaration (public/index.html:22184) that applies every snapshot frame.
    await secondary.evaluate((id) => {
      window.__secondaryRecoverySnapshots = [];
      const original = window.onSnapshot;
      window.onSnapshot = (msg) => {
        if (msg?.id === id) {
          window.__secondaryRecoverySnapshots.push({
            restoreSource: msg.restoreSource || '',
            dirtyGeneration: Number(msg.dirtyGeneration || 0),
            ptyCols: Number(msg.ptyCols || 0),
            ptyRows: Number(msg.ptyRows || 0),
            hasData: !!msg.data,
          });
        }
        return original(msg);
      };
    }, sessionId);
    const secondaryRecoveryState = () => secondary.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      return {
        pending: !!s._secondarySnapshotRecovery,
        dropped: s._serverDroppedOutput === true,
        authoritative: s._needsAuthoritativeSnapshot === true,
        truncated: s.writer?._queueTruncated === true,
        snapshotAt: Number(s._snapshotRestoreLastAppliedAt || 0),
        snapshots: (window.__secondaryRecoverySnapshots || []).slice(-10),
        localGrid: { cols: Number(s.term?.cols || 0), rows: Number(s.term?.rows || 0) },
        inPlaceSkip: s._inPlaceSnapshotSkippedReason || '',
        controllerSkipAt: Number(s._snapshotSkippedByRenderControllerAt || 0),
        staleSkipAt: Number(s._snapshotSkippedStaleDataAt || 0),
        routineSkip: s._snapshotSkippedRoutineCleanReason || '',
        healthSkip: s._snapshotSkippedRenderHealthReason || '',
        dimFixPending: s._dimFixPending === true,
      };
    }, sessionId);

    // Precondition -- fail LOUDLY here, not on the effect 60 s later.
    // `onTerminalDirty` early-returns unless this page holds the session AND has completed a
    // server hello:
    //   runtime-19.js:573-574  `const s = state.sessions.get(msg.id); if (!s) return;`
    //   runtime-19.js:575-577  `if (!(socketGeneration > 0) || socketGeneration !== Number(state._socketGeneration || 0)) return;`
    // `state._socketGeneration` is written by exactly ONE site, `handleServerHello`
    // (public/index.html:4108, from the hello's `socketGeneration`, which is seeded > 0 per
    // connection: lib/socket-generation.js, server/init/08.js:517). The injection below sends
    // `socketGeneration: Number(window._ctmState._socketGeneration || 0)` -- the SAME synchronous
    // expression :576-577 compares against -- so the mismatch clause is unsatisfiable and a guard
    // failure can only mean `_socketGeneration` was 0: this page had not processed its hello yet.
    // `dropped` (:579), `truncated` (:586) and `pending` (:589-590, needs `_viewerRole==='secondary'`)
    // are all set synchronously inside that one call, so a page that is not ready can never arm
    // them, and nothing re-injects: the earlier fire-and-forget call burned the full 60 s
    // expect.timeout on the *effect* of an accepted-looking call that silently no-opped. A poll
    // here -- deadline left at `waitFor`'s default, the per-test hang guard -- reports the unmet
    // precondition by name instead.
    await expect.poll(() => secondary.evaluate((id) => {
      const socketGeneration = Number(window._ctmState?._socketGeneration || 0);
      return {
        hasSession: !!window._ctmState?.sessions?.get(id),
        helloComplete: socketGeneration > 0,
        socketGeneration,
      };
    }, sessionId), {
      message: 'secondary page must hold the session and have completed a server hello '
        + '(_ctmState._socketGeneration > 0) before the terminal-dirty injection',
    }).toMatchObject({ hasSession: true, helloComplete: true });

    // Injection: a SINGLE call after the readiness barrier above. Once
    // `helloComplete` holds, the guard at runtime-19.js:576-577 cannot reject it: the mismatch
    // clause compares against `Number(state._socketGeneration || 0)` -- the exact synchronous
    // expression this call sends -- so it is unsatisfiable, and `_socketGeneration` is written
    // by exactly one site, `handleServerHello` (public/index.html:4108), and never reset to 0.
    // `dropped` (:579), `truncated` (:586) and `pending` (:589-590) are all set synchronously
    // inside that one call, so the first evaluation of the effect poll below already reads the
    // armed triple. A re-inject loop could never iterate (nothing to re-inject) and would only
    // risk masking a reload between the barrier and the injection. The assertion is the
    // earlier one, unchanged.
    await secondary.evaluate((id) => {
      onTerminalDirty({
        id,
        reason: 'output-budget',
        dirtyGeneration: 0,
        socketGeneration: Number(window._ctmState._socketGeneration || 0),
      });
    }, sessionId);
    await expect.poll(secondaryRecoveryState).toMatchObject({
      pending: true,
      dropped: true,
      truncated: true,
    });

    await primary.bringToFront();
    await primary.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s?.term?.textarea) throw new Error('primary terminal input is unavailable');
      s.term.textarea.focus();
    }, sessionId);
    await primary.keyboard.type('x');
    await primary.keyboard.press('Enter');
    await waitForTerminalOutput(secondary, 'SECONDARY_RECOVERY_OUTPUT', { sessionId });
    // The recovery clears its `pending` flag once the correlated snapshot has been applied:
    // wait on that state (bounded only by the per-test hang guard) instead of polling it until
    // a 15 s span runs out.
    await expect.poll(async () => (await secondaryRecoveryState()).pending, { intervals: [100, 250, 500, 1_000] })
      .toBe(false);
    const settledRecovery = await secondaryRecoveryState();
    const recoveryDiagnostics = (await diagnostics(secondary, sessionId)).slice(-60);
    expect(settledRecovery, JSON.stringify({ settledRecovery, recoveryDiagnostics })).toEqual({
      pending: false,
      dropped: false,
      authoritative: false,
      truncated: false,
      snapshotAt: expect.any(Number),
      snapshots: expect.any(Array),
      localGrid: expect.any(Object),
      inPlaceSkip: expect.any(String),
      controllerSkipAt: expect.any(Number),
      staleSkipAt: expect.any(Number),
      routineSkip: expect.any(String),
      healthSkip: expect.any(String),
      dimFixPending: expect.any(Boolean),
    });
    expect((await contentState(secondary, sessionId)).snapshotAt).toBeGreaterThan(before.snapshotAt);
  } finally {
    await peerContext.close();
  }
});

test('two differently sized viewers transfer through real input without unlocking a stale grid', async ({ page, browser }) => {
  test.setTimeout(120_000);
  await openCTM(page);
  test.skip(await page.evaluate(() => window.CTM_STATE_SYNC !== true), 'state-sync is disabled');
  const sessionId = await createSession(page, 'node', [
    '-e',
    'process.stdin.setRawMode?.(true); process.stdin.resume(); let input=0; let tail=0; ' +
      'console.log("TWO_VIEWER_READY"); ' +
      'process.stdin.on("data",chunk=>console.log("TWO_VIEWER_INPUT_"+(++input)+"_"+chunk.toString("hex"))); ' +
      'setInterval(()=>console.log("TWO_VIEWER_TAIL_"+(++tail)),100);',
  ], { cols: 150, rows: 38 });
  await waitForTerminalOutput(page, 'TWO_VIEWER_READY', { sessionId });
  // The first viewer must own a committed grid before a second one attaches: that state is what
  // the retired 1 s settle delay stood in for, so wait for it rather than for a span.
  await waitForOwnerReadyAtCommittedGrid(page, sessionId);

  const peerContext = await browser.newContext({ viewport: { width: 760, height: 560 } });
  const peer = await peerContext.newPage();
  try {
    await openCTM(peer, { hash: `session=${sessionId}` });
    // `{ timeout }` is gone: page.waitForFunction falls back to the context default, which this
    // config leaves unset (actionTimeout = 0 = the test lifetime), so the per-test hang guard is
    // the only bound and it is no shorter than the 15 s it replaces.
    await peer.waitForFunction((id) => !!window._ctmState?.sessions?.get(id)?.term, sessionId);
    let initialStates = [await contentState(page, sessionId), await contentState(peer, sessionId)];
    const readRoles = async () => {
      initialStates = [await contentState(page, sessionId), await contentState(peer, sessionId)];
      return initialStates.map(item => item.role).sort();
    };
    // The second viewer's viewer-role settles asynchronously: wait on the sorted roles the
    // assertion below reads (the pair the whole scenario depends on), not on a 30 s span.
    await expect.poll(readRoles, { intervals: [100, 250, 500, 1_000] }).toEqual(['primary', 'secondary']);
    const initialDiagnostics = (await diagnostics(page, sessionId)).slice(-80);
    expect(initialStates.map(item => item.role).sort(), JSON.stringify({
      initialStates,
      geometry: await geometryState(page, sessionId),
      initialDiagnostics,
    })).toEqual(['primary', 'secondary']);
    const initialOwnerGeneration = Number((await geometryState(page, sessionId))?.lease?.ownerGeneration || 0);
    expect(initialOwnerGeneration).toBeGreaterThan(0);
    const pageIsSecondary = initialStates[0].role === 'secondary';
    const firstTarget = pageIsSecondary ? page : peer;
    const firstIncumbent = pageIsSecondary ? peer : page;

    await waitForReadOnlyReady(firstTarget, sessionId);
    await focusTerminalAndType(firstTarget, sessionId, 'a');
    await waitForOwnerReadyAtCommittedGrid(firstTarget, sessionId);
    expect(await getTerminalText(firstTarget, sessionId)).not.toContain('TWO_VIEWER_INPUT_1_61');
    await focusTerminalAndType(firstTarget, sessionId, 'b');
    await waitForExactInputMarker(firstTarget, sessionId, 'TWO_VIEWER_INPUT_1_62');

    await waitForReadOnlyReady(firstIncumbent, sessionId);
    await focusTerminalAndType(firstIncumbent, sessionId, 'c');
    await waitForOwnerReadyAtCommittedGrid(firstIncumbent, sessionId);
    expect(await getTerminalText(firstIncumbent, sessionId)).not.toContain('TWO_VIEWER_INPUT_2_63');
    await focusTerminalAndType(firstIncumbent, sessionId, 'd');
    await waitForExactInputMarker(firstIncumbent, sessionId, 'TWO_VIEWER_INPUT_2_64');

    const finalOwnerGeneration = Number((await geometryState(page, sessionId))?.lease?.ownerGeneration || 0);
    expect(finalOwnerGeneration).toBeGreaterThanOrEqual(initialOwnerGeneration + 2);
    await waitForTerminalOutput(page, 'TWO_VIEWER_TAIL_', { sessionId });
    await waitForTerminalOutput(peer, 'TWO_VIEWER_TAIL_', { sessionId });
  } finally {
    await peerContext.close();
  }
});
