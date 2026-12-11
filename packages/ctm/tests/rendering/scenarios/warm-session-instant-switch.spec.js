'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function clickSession(page, id) {
  await page.locator(`#tabbar-scroll > .tab[data-session-id="${id}"]`).click();
  await expect.poll(() => page.evaluate((sessionId) => window._ctmState.activeTab, id)).toBe(id);
}

async function installWarmProbe(page, ids) {
  await page.evaluate((sessionIds) => {
    if (window.__warmSelectionProbe) return;

    const probe = window.__warmSelectionProbe = {
      episode: null,
      lastFrame: null,
      wrapped: [],
      knownSessionIds: new Set(sessionIds),
      lastTrafficAt: performance.now(),
      pointerDownCaptureCount: 0,
      rafCallbackCount: 0,
      recentPointerdowns: [],
      arm(targetId) {
        this.armedTargetId = targetId;
        this.lastFrame = null;
      },
      record(kind, details = {}) {
        if ((kind === 'fetch' || kind === 'WebSocket.send') && details.forbidden !== false) {
          this.lastTrafficAt = performance.now();
        }
        if (!this.episode) return;
        const resolvedSessionId = details.sessionId || null;
        // A live terminal can repaint in the same browser turn for unrelated output. Keep
        // target-owned operations and genuinely global/id-less work, but exclude only a
        // session identity we can prove belongs to another fixture terminal.
        const belongsToOtherKnownSession = !!(resolvedSessionId
          && this.knownSessionIds.has(resolvedSessionId)
          && resolvedSessionId !== this.episode.targetId);
        const operation = {
          kind,
          at: performance.now(),
          resolvedSessionId,
          belongsToOtherKnownSession,
          ...details,
        };
        // Keep every outbound transport operation in a distinct diagnostic stream. It only
        // becomes a test failure when it is target/global work and its classification says
        // forbidden; non-wire mutator calls stay in the general operation stream.
        if (kind === 'fetch' || kind === 'WebSocket.send') this.episode.wireDiagnostics.push(operation);
        else this.episode.operations.push(operation);
        const causallyForbidden = details.forbidden !== false && details.selectionStack !== false;
        if (causallyForbidden && !belongsToOtherKnownSession) {
          this.episode.forbiddenOperations.push(operation);
        }
      },
      wrap(object, method, label, resolverOrKnownSessionId) {
        if (!object || typeof object[method] !== 'function') return;
        const original = object[method];
        if (original.__warmSelectionProbeWrapped) return;
        function wrapped(...args) {
          const sessionId = typeof resolverOrKnownSessionId === 'function'
            ? resolverOrKnownSessionId(args, this)
            : resolverOrKnownSessionId || null;
          const stack = new Error().stack || '';
          const selectionStack = /_selectWarmSession|_projectWarmSessionChromeFromCache|activateTab/.test(stack);
          probe.record('forbidden-entrypoint', {
            label, sessionId, stack, selectionStack, forbidden: true,
          });
          return original.apply(this, args);
        }
        Object.defineProperty(wrapped, '__warmSelectionProbeWrapped', { value: true });
        try {
          object[method] = wrapped;
          probe.wrapped.push(label);
        } catch (_) {
          // Some browser-owned methods are read-only. The CTM entrypoints below are plain
          // application functions/prototype methods, while terminal instance methods are writable.
        }
      },
      visibleText(term) {
        const buffer = term?.buffer?.active;
        if (!buffer) return '';
        const start = Number(buffer.viewportY || 0);
        return Array.from({ length: Number(term.rows || 0) }, (_, row) => (
          buffer.getLine(start + row)?.translateToString(true) || ''
        )).join('\n');
      },
      visibleCanvasInk(session) {
        const canvases = Array.from(session?.container?.querySelectorAll?.('.xterm-screen canvas, canvas') || []);
        const canvasesRead = [];
        for (const canvas of canvases) {
          const width = Number(canvas.width || 0);
          const height = Number(canvas.height || 0);
          if (width < 2 || height < 2) continue;
          try {
            // Copy the actual renderer canvas in this rAF. This covers both 2D and
            // WebGL xterm canvases without relying on delayed screenshots.
            const copy = document.createElement('canvas');
            copy.width = width; copy.height = height;
            const context = copy.getContext('2d', { willReadFrequently: true });
            context.drawImage(canvas, 0, 0);
            const pixels = context.getImageData(0, 0, width, height).data;
            const buckets = new Map();
            for (let offset = 0; offset < pixels.length; offset += 16) {
              if (pixels[offset + 3] < 16) continue;
              const key = `${pixels[offset] >> 4},${pixels[offset + 1] >> 4},${pixels[offset + 2] >> 4}`;
              buckets.set(key, (buckets.get(key) || 0) + 1);
            }
            let dominant = null; let dominantCount = 0;
            for (const [key, count] of buckets) {
              if (count > dominantCount) { dominant = key; dominantCount = count; }
            }
            const rgb = dominant ? dominant.split(',').map((part) => (Number(part) << 4) + 8) : [0, 0, 0];
            let inkPixels = 0;
            let opaquePixels = 0;
            for (let offset = 0; offset < pixels.length; offset += 16) {
              const dr = pixels[offset] - rgb[0];
              const dg = pixels[offset + 1] - rgb[1];
              const db = pixels[offset + 2] - rgb[2];
              if (pixels[offset + 3] >= 16) opaquePixels += 4;
              if (pixels[offset + 3] >= 16 && (dr * dr + dg * dg + db * db) > (35 * 35)) inkPixels += 4;
            }
            canvasesRead.push({ width, height, inkPixels, opaquePixels, sampledPixels: Math.ceil(pixels.length / 16) * 4 });
          } catch (error) {
            canvasesRead.push({ width, height, error: String(error?.message || error) });
          }
        }
        const readable = canvasesRead.filter((entry) => !entry.error);
        const inkPixels = readable.reduce((total, entry) => total + entry.inkPixels, 0);
        const sampledPixels = readable.reduce((total, entry) => total + entry.sampledPixels, 0);
        const foregroundCanvasPainted = readable.some((entry) => entry.opaquePixels > 40
          && entry.opaquePixels / Math.max(1, entry.sampledPixels) < 0.5);
        return {
          canvases: canvasesRead,
          readableCanvases: readable.length,
          inkPixels,
          inkRatio: sampledPixels ? inkPixels / sampledPixels : 0,
          // A terminal marker line produces orders of magnitude more ink. Zero is
          // the renderer-blank failure that buffer text alone cannot detect.
          painted: foregroundCanvasPainted || (inkPixels > 40 && inkPixels / Math.max(1, sampledPixels) > 0.0001),
        };
      },
      visibleDomGlyphs(session) {
        const screen = session?.container?.querySelector?.('.xterm-screen');
        const rows = Array.from(screen?.querySelectorAll?.('.xterm-rows > div') || []);
        const visibleRows = rows.filter((row) => {
          const style = getComputedStyle(row);
          const rect = row.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        });
        const nonBlankRows = visibleRows.filter((row) => (row.textContent || '').trim().length > 0);
        const screenRect = screen?.getBoundingClientRect();
        // DOM xterm is also a real renderer: these are its laid-out glyph nodes,
        // separate from the xterm buffer inspected elsewhere in this test.
        return {
          screenVisible: !!(screenRect && screenRect.width > 0 && screenRect.height > 0),
          rowCount: rows.length,
          visibleRows: visibleRows.length,
          nonBlankRows: nonBlankRows.length,
          sample: nonBlankRows.slice(0, 2).map((row) => (row.textContent || '').trim().slice(0, 80)),
          painted: nonBlankRows.length > 0,
        };
      },
      coverState(session) {
        const container = session?.container;
        const selector = '.snapshot-loading-overlay, .session-lifecycle-overlay, .terminal-loading-overlay, .terminal-cover, [data-terminal-cover], [data-session-cover]';
        return {
          connected: !!container?.isConnected,
          covers: Array.from(container?.querySelectorAll?.(selector) || []).map((element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return {
              className: element.className || '', display: style.display,
              visibility: style.visibility, opacity: style.opacity,
              visible: rect.width > 0 && rect.height > 0 && style.display !== 'none'
                && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0,
            };
          }),
        };
      },
    };

    const sessionIdFromObject = (value) => {
      const id = value && typeof value === 'object' ? (value._id || value.id) : null;
      return typeof id === 'string' && id ? id : null;
    };
    const sessionIdFromArgs = (args, thisArg) => {
      // Most CTM lifecycle mutators take the session object first; activation helpers carry
      // a string id second; snapshot handlers carry msg.id. Retain unknown ids as diagnostic
      // data, but only filter identities known to be a different fixture terminal.
      return sessionIdFromObject(args[0])
        || sessionIdFromObject(thisArg)
        || (typeof args[1] === 'string' && args[1] ? args[1] : null)
        || sessionIdFromObject(args.find((arg) => arg && typeof arg === 'object'));
    };
    const sessionIdFromTransportText = (value) => {
      const text = decodeURIComponent(String(value || ''));
      return sessionIds.find((id) => text.includes(id)) || null;
    };

    // Explicitly instrument only state-changing activation paths. A broad name scan makes
    // unrelated observers/readers turn this click-paint contract into a false positive.
    const warmMutators = [
      '_subscribeVisibleSessions',
      '_beginTerminalActivationV2',
      '_sendTerminalRestoreRequest',
      'onSnapshot',
      '_restoreSnapshotData',
      '_fitTerminalPreservingViewport',
      '_fitTerminalWithBaseline',
      '_repaintTerminalViewport',
      '_forceTerminalPaint',
      '_applyTerminalActivationGrid',
      '_showLoadingOverlay',
      '_dismissLoadingOverlay',
      '_ensureResumeLoadingOverlay',
      '_ensureCodexResumeLoadingOverlay',
      '_renderResumeLoadingOverlay',
      '_renderCodexResumeLoadingOverlay',
      '_armWakePaintWatchdog',
      '_scheduleHotTerminalGeometrySettle',
      '_scheduleTerminalActivationSettleFit',
      '_queueTerminalActivationGridCorrection',
    ];
    for (const name of warmMutators) {
      probe.wrap(window, name, `window.${name}`, sessionIdFromArgs);
    }

    for (const id of sessionIds) {
      const session = window._ctmState.sessions.get(id);
      probe.wrap(session?.term, 'resize', `term:${id}.resize`, id);
      probe.wrap(session?.term, 'clearSelection', `term:${id}.clearSelection`, id);
      // Record before the xterm write. Fixture output stays diagnostic (it can
      // happen independently); only a selection-caused write is prohibited.
      if (session?.term && typeof session.term.write === 'function') {
        const originalWrite = session.term.write;
        if (!originalWrite.__warmSelectionProbeWrapped) {
          function wrappedTermWrite(...args) {
            const stack = new Error().stack || '';
            const selectionStack = /_selectWarmSession|_projectWarmSessionChromeFromCache|activateTab/.test(stack);
            probe.record('term.write', {
              label: `term:${id}.write`, sessionId: id,
              byteLength: String(args[0] || '').length, selectionStack,
              forbidden: selectionStack,
            });
            return originalWrite.apply(this, args);
          }
          Object.defineProperty(wrappedTermWrite, '__warmSelectionProbeWrapped', { value: true });
          session.term.write = wrappedTermWrite;
          probe.wrapped.push(`term:${id}.write`);
        }
      }
      probe.wrap(session?.term, 'refresh', `term:${id}.refresh`, id);
      probe.wrap(session?.term, 'clearTextureAtlas', `term:${id}.clearTextureAtlas`, id);
      probe.wrap(session?.fitAddon, 'fit', `fitAddon:${id}.fit`, id);

      // Named writers above make cover ownership explicit. This target-container
      // observer is the backstop for a new writer that mutates an actual cover
      // without going through one of those functions. Other sessions never enter.
      if (session?.container) {
        const observer = new MutationObserver((mutations) => {
          const coverSelector = '.snapshot-loading-overlay, .session-lifecycle-overlay, .terminal-loading-overlay, .terminal-cover, [data-terminal-cover], [data-session-cover]';
          const isCover = (node) => !!node?.closest?.(coverSelector);
          for (const mutation of mutations) {
            const target = mutation.target?.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target?.parentElement;
            const childCover = Array.from(mutation.addedNodes || []).some((node) => isCover(node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement))
              || Array.from(mutation.removedNodes || []).some((node) => isCover(node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement));
            const attributeCover = mutation.type === 'attributes' && isCover(target);
            if (!childCover && !attributeCover) continue;
            probe.record('cover-mutation', {
              label: `cover:${id}:${mutation.type}`, sessionId: id,
              attributeName: mutation.attributeName || null, forbidden: true,
            });
          }
        });
        observer.observe(session.container, {
          subtree: true, childList: true, attributes: true,
          attributeFilter: ['class', 'style', 'aria-busy', 'hidden'],
        });
      }
    }

    const originalFetch = window.fetch.bind(window);
    window.fetch = function(...args) {
      const input = String(args[0]?.url || args[0] || '');
      const sessionId = sessionIdFromTransportText(input);
      const stack = new Error().stack || '';
      const selectionStack = /_selectWarmSession|_projectWarmSessionChromeFromCache|activateTab/.test(stack);
      probe.record('fetch', {
        input,
        sessionId,
        stack,
        selectionStack,
        // Periodic sessionless diagnostics/uploads are wire evidence, not selection work.
        // A fetch is forbidden only when it targets the selected terminal or selection caused it.
        forbidden: sessionId === probe.episode?.targetId || selectionStack,
      });
      return originalFetch(...args);
    };
    const ws = window._ctmState.ws;
    if (ws && typeof ws.send === 'function') {
      const originalSend = ws.send.bind(ws);
      ws.send = function(payload, ...args) {
        let sessionId = null;
        let type = '';
        try {
          const message = JSON.parse(String(payload));
          sessionId = typeof message?.id === 'string' && message.id ? message.id : null;
          type = typeof message?.type === 'string' ? message.type : '';
        } catch (_) {}
        const stack = new Error().stack || '';
        const selectionStack = /_selectWarmSession|_projectWarmSessionChromeFromCache|activateTab/.test(stack);
        // This test is specifically about selection causality, not suppressing arbitrary
        // steady-state traffic. Any selected-session send is forbidden only if its stack came
        // from selection or its protocol type is a selection/control-plane message. ACKs,
        // receipts, diagnostics, and heartbeats remain visible in wireDiagnostics. A
        // client-diag reports the measured episode; it cannot activate, restore, resize,
        // or mutate a terminal even when its report is emitted from the selection stack.
        const selectionControlType = /^(?:subscribe|unsubscribe|set-visible|attach|snapshot|resize|terminal-activate(?:[-:]|$)|terminal-bootstrap(?:[-:]|$)|keyframe(?:-req|[-:]|$)|reflow|wake-resync)$/;
        const reportOnlyDiagnostic = type === 'client-diag';
        // The one `view` declaration is the single message a selection is
        // allowed to send (_selectWarmSession -> _declareView('activate')); it replaced the retired
        // subscribe/set-visible/attach control messages. It stays recorded in wireDiagnostics and is
        // asserted positively (exactly one, naming the target) per click below.
        const viewDeclaration = type === 'view';
        probe.record('WebSocket.send', {
          payload: String(payload),
          sessionId,
          type,
          stack,
          selectionStack,
          forbidden: !reportOnlyDiagnostic && !viewDeclaration && (selectionStack || selectionControlType.test(type)),
        });
        return originalSend(payload, ...args);
      };
    }

    // Capture before the product's tab handler. Warm retained sessions activate during
    // pointerdown (not click), so the first-rAF causal boundary must start here even though
    // Playwright drives the complete real click gesture below.
    document.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const tab = event.target?.closest?.('#tabbar .tab[data-session-id], #session-list .session-item[data-session-id]');
      const targetId = tab?.dataset?.sessionId;
      if (targetId) {
        probe.recentPointerdowns.push({ targetId, armedTargetId: probe.armedTargetId || null, at: performance.now() });
        if (probe.recentPointerdowns.length > 12) probe.recentPointerdowns.shift();
      }
      if (!targetId || targetId !== probe.armedTargetId) return;
      probe.pointerDownCaptureCount += 1;
      const sourceId = window._ctmState.activeTab;
      const beforeTarget = window._ctmState.sessions.get(targetId)?.term;
      const before = {
        viewportY: beforeTarget?.buffer?.active?.viewportY,
        selection: beforeTarget?.getSelection?.() || '',
      };
      probe.episode = {
        targetId,
        sourceId,
        before,
        clickedAt: performance.now(),
        operations: [],
        wireDiagnostics: [],
        forbiddenOperations: [],
      };
      requestAnimationFrame(() => {
        probe.rafCallbackCount += 1;
        const episode = probe.episode;
        if (!episode || episode.targetId !== targetId) return;
        const target = window._ctmState.sessions.get(targetId);
        // On every one of the 50 clicks, exactly one live pane, its active/inert
        // flags agree, and the session-surface runtime's own selection matches the
        // client's activeTab — the three warm-switch invariants introduced here.
        const activeContainers = Array.from(document.querySelectorAll('.term-container.active'));
        const runtime = typeof _getSessionSurfaceRuntime === 'function' ? _getSessionSurfaceRuntime() : null;
        probe.lastFrame = {
          ...episode,
          firstRafAt: performance.now(),
          activeId: window._ctmState.activeTab,
          retainedTerminal: target?.term === window.__warmTerminalRefs?.[targetId],
          text: probe.visibleText(target?.term),
          focused: document.activeElement === target?.term?.textarea,
          viewportY: target?.term?.buffer?.active?.viewportY,
          selection: target?.term?.getSelection?.() || '',
          renderedPixels: probe.visibleCanvasInk(target),
          renderedDom: probe.visibleDomGlyphs(target),
          cover: probe.coverState(target),
          pointerDownCaptureCount: probe.pointerDownCaptureCount,
          activeContainerIds: activeContainers.map((el) => el.dataset?.sessionId || el.id || null),
          sidebarActiveIds: Array.from(document.querySelectorAll('#session-list .session-item.active'))
            .map((el) => el.dataset.sessionId),
          activeInertConsistent: activeContainers.every((el) => !el.inert)
            && Array.from(document.querySelectorAll('.term-container:not(.active)')).every((el) => !!el.inert),
          runtimeSelectedId: runtime ? runtime.selectedId() : undefined,
        };
        probe.episode = null;
        probe.armedTargetId = null;
      });
    }, true);
  }, ids);
}

async function measureRealClick(page, id, { origin = 'tab', seedSelection = false } = {}) {
  const locatorSelector = origin === 'sidebar'
    ? `#session-list .session-item[data-session-id="${id}"]`
    : `#tabbar-scroll > .tab[data-session-id="${id}"]`;
  // Locator.click owns scrolling, stability, hit testing, and detached-node retry.
  await page.evaluate(({ targetId, seedSelection }) => {
    // Fixture preparation precedes the real pointer event and all product handlers.
    // Select actual provider text, never an invented client-only scrollback buffer.
    const term = window._ctmState.sessions.get(targetId)?.term;
    if (seedSelection && term) term.select(0, term.buffer.active.viewportY, 12);
    window.__warmSelectionProbe.arm(targetId);
  }, { targetId: id, seedSelection });
  await page.locator(locatorSelector).click();
  try {
    // Bounded by this test's own timeout (the hang guard), not a shorter deadline: the frame is
    // the contract the assertions below read, so a missing one must fail, not race a fast timer.
    await page.waitForFunction((targetId) => {
      const frame = window.__warmSelectionProbe?.lastFrame;
      return frame?.targetId === targetId && !window.__warmSelectionProbe?.episode;
    }, id);
  } catch (error) {
    const diagnostic = await page.evaluate((targetId) => {
      const probe = window.__warmSelectionProbe || {};
      const tab = document.querySelector(`#tabbar-scroll > .tab[data-session-id="${targetId}"]`);
      const rect = tab?.getBoundingClientRect();
      const style = tab ? getComputedStyle(tab) : null;
      const session = window._ctmState?.sessions?.get(targetId);
      const ws = window._ctmState?.ws;
      return {
        targetId,
        armedTargetId: probe.armedTargetId || null,
        episode: probe.episode || null,
        lastFrame: probe.lastFrame ? {
          targetId: probe.lastFrame.targetId || null,
          activeId: probe.lastFrame.activeId || null,
        } : null,
        currentActiveTab: window._ctmState?.activeTab || null,
        visibilityState: document.visibilityState,
        targetTab: {
          exists: !!tab,
          connected: !!tab?.isConnected,
          visible: !!(rect && rect.width > 0 && rect.height > 0
            && style?.display !== 'none' && style?.visibility !== 'hidden'),
          rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
          classes: tab?.className || '',
        },
        targetSession: {
          exists: !!session,
          term: !!session?.term,
          live: !!(session?.term && !session?._exited),
          needsAttach: !!(session?.needsAttach || session?._needsAttach),
          needsTerminal: !!session?.needsTerminal,
          exited: !!session?._exited,
        },
        socket: {
          readyState: ws?.readyState ?? null,
          hello: window._ctmState?._hello ?? window._ctmState?._helloReceived ?? null,
        },
        navigationUrl: location.href,
        pointerDownCaptureCount: Number(probe.pointerDownCaptureCount || 0),
        rafCallbackCount: Number(probe.rafCallbackCount || 0),
        recentPointerdowns: probe.recentPointerdowns || [],
      };
    }, id);
    throw new Error(`warm click first-rAF timeout: ${JSON.stringify(diagnostic)}`, { cause: error });
  }
  return page.evaluate(() => window.__warmSelectionProbe.lastFrame);
}

async function readLastHiddenTick(page, id) {
  return page.evaluate((sessionId) => {
    const term = window._ctmState.sessions.get(sessionId)?.term;
    const buffer = term?.buffer?.active;
    let latest = -1;
    for (let line = 0; buffer && line < buffer.length; line += 1) {
      const match = buffer.getLine(line)?.translateToString(true).match(/HIDDEN_ADVANCE_(\d+)/);
      if (match) latest = Math.max(latest, Number(match[1]));
    }
    return latest;
  }, id);
}

// Causal barrier for the hidden-advance proof below: an app-level ping/pong round trip is an
// ordered event on the very transport that carries frames, so by the time the pong arrives the
// server has already processed this click's `view` declaration and every frame it had queued for
// the now-hidden terminal is on the wire and applied (WebSocket ordering: the pong is the last
// message the server sent before answering). The double-rAF then lets the renderer paint it (the
// idiom of helpers/terminal-helpers.js:71). No wall clock is read.
async function sessionTransportBarrier(page) {
  await page.evaluate(() => new Promise((resolve) => {
    const ws = window._ctmState.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) { resolve(); return; }
    const nonce = `warm-barrier-${Date.now()}-${Math.random()}`;
    const onMessage = (event) => {
      let msg;
      // expected: non-text/non-JSON transport frames are simply not our pong
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || msg.type !== 'pong' || msg.nonce !== nonce) return;
      ws.removeEventListener('message', onMessage);
      resolve();
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ type: 'ping', nonce }));
  }));
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

function expectOneViewDeclaration(frame, targetId) {
  const views = frame.wireDiagnostics
    .filter((op) => op.type === 'view')
    .map((op) => JSON.parse(op.payload));
  expect(views.length, JSON.stringify(frame)).toBe(1);
  expect(views[0].activeId, JSON.stringify(frame)).toBe(targetId);
  expect(views[0].ids, JSON.stringify(frame)).toEqual([targetId]);
}

test.describe('warm session selection', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('ten retained live sessions survive fifty real clicks without first-frame activation work', async ({ page }) => {
    test.setTimeout(180000);
    const ids = [];
    for (let index = 0; index < 10; index += 1) {
      const initial = Array.from({ length: index === 1 ? 90 : 8 }, (_, line) => (
        `process.stdout.write(${JSON.stringify(`WARM_${index}_LINE_${line}................................\n`)});`
      )).join(' ');
      const tick = index === 0
        ? 'let n=0; setInterval(() => process.stdout.write("HIDDEN_ADVANCE_" + (++n) + "\\n"), 75);'
        : 'setInterval(() => {}, 60000);';
      const marker = index === 1 ? 'WARM_1_LINE_89' : `WARM_${index}_LINE_0`;
      const id = await createSession(page, 'node', ['-e', `${initial} ${tick}`], {
        cols: 120,
        rows: 30,
        readyText: marker,
      });
      ids.push(id);
    }

    // Keep the quiet long-output terminal as the selection-preservation target.
    // History scrolling has dedicated contracts; never invent client-only rows
    // inside a server-owned projection to create a scrollback fixture.
    const seededId = ids[1];

    // This hidden-output proof deliberately happens before a measured click episode. It proves
    // that the retained buffer continues advancing while hidden, rather than conflating that
    // behavior with the activation-frame contract below.
    const streamingId = ids[0];
    await clickSession(page, streamingId);
    await expect.poll(() => readLastHiddenTick(page, streamingId)).toBeGreaterThan(0);
    const beforeHidden = await readLastHiddenTick(page, streamingId);
    await clickSession(page, ids[2]);
    // The worker keys frame delivery on "has viewers" (`_stateSyncFramesSuppressed`), so a
    // hidden retained terminal does NOT advance (the old assertion only passed on frames already in
    // flight at the click). Proof: after in-flight frames land, the tick is frozen while hidden, and
    // regaining the view delivers the unconditional keyframe, so the buffer jumps to the live tick.
    // The ordered transport round trip replaces the fixed waits: the pong is dispatched after every
    // frame the server sent before it, so the read below sees the settled buffer.
    // The client's only visibility input to the server is this declaration: with streamingId
    // absent from it the worker stops framing the hidden terminal, which is the mechanism the
    // frozen tick below observes (public/index.html:6173, the mirror is for render-suite specs).
    expect(await page.evaluate((sessionId) => window._ctmState._lastDeclaredView.ids.has(sessionId), streamingId)).toBe(false);
    await sessionTransportBarrier(page);
    const frozenAt = await readLastHiddenTick(page, streamingId);
    expect(frozenAt).toBeGreaterThanOrEqual(beforeHidden);
    await sessionTransportBarrier(page);
    expect(await readLastHiddenTick(page, streamingId)).toBe(frozenAt);
    await clickSession(page, streamingId);
    await expect.poll(() => readLastHiddenTick(page, streamingId))
      .toBeGreaterThan(frozenAt + 1);
    await clickSession(page, ids[2]);

    await page.evaluate((sessionIds) => {
      window.__warmTerminalRefs = Object.fromEntries(sessionIds.map((id) => [
        id, window._ctmState.sessions.get(id)?.term || null,
      ]));
    }, ids);
    // The sidebar's own "Show N more" row-count collapse (public/index.html:25997-26426,
    // out of scope here) hides sessions past the default visible limit (6) behind
    // a manual expand — unrelated to warm-switch projection. Expand it so all 10 fixture
    // sessions have a `.session-item` row in the DOM and the per-switch sidebar projection
    // assertion below is exercising the sidebar projection, not this orthogonal collapse affordance.
    await page.evaluate(() => {
      if (typeof setActiveListExpanded === 'function') setActiveListExpanded(true, { persist: false });
      if (typeof renderSessionList === 'function') renderSessionList(true);
    });
    await page.waitForFunction((sessionIds) => (
      sessionIds.every((id) => !!document.querySelector(`#session-list .session-item[data-session-id="${id}"]`))
    ), ids);

    await installWarmProbe(page, ids);
    // No deadline of its own (the per-test hang guard bounds it): the condition itself is the
    // barrier -- it resolves the moment the re-render's outbound transport has been quiet for
    // 300 ms, so the 50 measured clicks below start from a settled transport.
    await page.waitForFunction(() => performance.now() - window.__warmSelectionProbe.lastTrafficAt >= 300, null);

    for (let index = 0; index < 50; index += 1) {
      const targetId = ids[(index + 3) % ids.length];
      const frame = await measureRealClick(page, targetId, { seedSelection: targetId === seededId });
      expect(frame.activeId, JSON.stringify(frame)).toBe(targetId);
      expect(frame.sidebarActiveIds, JSON.stringify(frame)).toEqual([targetId]);
      expect(frame.retainedTerminal, JSON.stringify(frame)).toBe(true);
      expect(frame.text.trim(), JSON.stringify(frame)).not.toBe('');
      // First-rAF graphical proof: canvas ink when a canvas/WebGL renderer is
      // active, or laid-out DOM glyphs when xterm selected its DOM renderer.
      expect(frame.renderedPixels.painted || frame.renderedDom.painted, JSON.stringify(frame)).toBe(true);
      expect(frame.cover.connected, JSON.stringify(frame)).toBe(true);
      expect(frame.cover.covers.filter((cover) => cover.visible), JSON.stringify(frame)).toEqual([]);
      expect(frame.focused, JSON.stringify(frame)).toBe(true);
      expect(frame.pointerDownCaptureCount, JSON.stringify(frame)).toBe(index + 1);
      expect(frame.forbiddenOperations, JSON.stringify(frame)).toEqual([]);
      // Exactly one `view` declaration per click, naming only the target.
      expectOneViewDeclaration(frame, targetId);
      // After each of the 50 clicks, exactly one `.term-container.active`
      // for the clicked target, active === !inert holds for every container, and the
      // session-surface runtime's own selectedId() agrees with the client's activeTab.
      expect(frame.activeContainerIds, JSON.stringify(frame)).toEqual([targetId]);
      expect(frame.activeInertConsistent, JSON.stringify(frame)).toBe(true);
      expect(frame.runtimeSelectedId, JSON.stringify(frame)).toBe(frame.activeId);
      if (targetId === seededId) {
        expect(frame.before.selection, JSON.stringify(frame)).not.toBe('');
        expect(frame.viewportY, JSON.stringify(frame)).toBe(frame.before.viewportY);
        expect(frame.selection, JSON.stringify(frame)).toBe(frame.before.selection);
      }
    }

    // One sidebar-originated switch, distinct from the current active session,
    // proves the sidebar row projection also holds for a click that never touches the tab
    // strip — `_projectSessionListSelection` is reachable from every warm-switch entrypoint,
    // not just `_selectWarmSession`'s tab-click caller.
    const sidebarTargetId = ids[(50 + 3) % ids.length];
    const sidebarFrame = await measureRealClick(page, sidebarTargetId, { origin: 'sidebar' });
    expect(sidebarFrame.activeId, JSON.stringify(sidebarFrame)).toBe(sidebarTargetId);
    expect(sidebarFrame.sidebarActiveIds, JSON.stringify(sidebarFrame)).toEqual([sidebarTargetId]);
    expect(sidebarFrame.activeContainerIds, JSON.stringify(sidebarFrame)).toEqual([sidebarTargetId]);
    expect(sidebarFrame.activeInertConsistent, JSON.stringify(sidebarFrame)).toBe(true);
    expect(sidebarFrame.runtimeSelectedId, JSON.stringify(sidebarFrame)).toBe(sidebarFrame.activeId);
    expect(sidebarFrame.forbiddenOperations, JSON.stringify(sidebarFrame)).toEqual([]);
    expectOneViewDeclaration(sidebarFrame, sidebarTargetId);
    expect(sidebarFrame.cover.connected, JSON.stringify(sidebarFrame)).toBe(true);
    expect(sidebarFrame.cover.covers.filter((cover) => cover.visible), JSON.stringify(sidebarFrame)).toEqual([]);
    // Keyboard focus after a sidebar click is deliberately NOT asserted here: an earlier probe run
    // observed document.activeElement on <body> for a sidebar-originated click (tab-strip
    // clicks keep the terminal focused). That is a focus-routing question outside this
    // design's scope and must not
    // be pinned as expected behaviour by a sidebar-highlight test.
    // The pointerdown-capture listener was widened to also arm on `#session-list
    // .session-item[data-session-id]`, so a sidebar click increments the same counter as a
    // tab-strip click: 50 tab-strip clicks precede this one, so the count is 51.
    expect(sidebarFrame.pointerDownCaptureCount, JSON.stringify(sidebarFrame)).toBe(51);
  });
});
