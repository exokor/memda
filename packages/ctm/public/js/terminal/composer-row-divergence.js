'use strict';

// Report-only Codex composer-row divergence diagnostics: a tab can render a composer row
// that differs from the server mirror (an extra quote, a misplaced dash).
// Telemetry alone cannot tell whether the
// xterm BUFFER diverged from the frame or whether the buffer was right and the WebGL
// RENDERER never repainted the row, so this observer answers exactly that question on
// every Codex composer delta:
//
//  * `composer-row-divergence` -- verifyFrameContent over the narrowed cursor-row frame
//    says the xterm buffer disagrees with the server row digest (content_mismatch) or
//    the cursor (cursor_mismatch). The buffer is wrong / has the extra quote.
//  * `composer-row-no-repaint` -- the buffer agreed with the digest, but no xterm
//    onRender range covering the cursor row's VIEWPORT index arrived within
//    repaintWaitMs after the frame: the buffer is right and the renderer never painted
//    the row (the user still sees the stale row).
//
// Both are client-diag rows only (`send({ type: 'client-diag', id, event, details })`,
// persisted server-side as `client-composer-row-divergence` /
// `client-composer-row-no-repaint`). No healing, no repaint, no clearTextureAtlas, no
// keyframe request, no NACK, no change to any existing gate -- report-only.
//
// Preconditions per frame (all must hold, else no work, no timer): Codex session,
// msg.kind === 'delta', msg.cursor.row is listed in msg.changedRows, document not
// hidden, session is the active tab, session.term exists, and the cursor row has a
// non-empty digest in msg.rowDigests.values.
//
// UMD (same shape as public/js/terminal-paste-classify.js): module.exports in node so
// tests can require() it, window.ComposerRowDivergence in the browser. The module-level
// default observer is created lazily on the first observeFrame call so requiring the
// module in node never touches window/document.
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.ComposerRowDivergence = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT_REPAINT_WAIT_MS = 300;
  const DEFAULT_RATE_LIMIT_MS = 2000;
  const REPORTED_REASONS = ['content_mismatch', 'cursor_mismatch'];

  function globalScope() {
    return typeof window !== 'undefined' ? window
      : (typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : null));
  }

  function browserVerify(term, frame, options) {
    const scope = globalScope();
    const client = scope && scope.StateSyncClient;
    if (!client || typeof client.verifyFrameContent !== 'function') {
      return Promise.resolve({ ok: false, reason: 'codec_unavailable', row: 0 });
    }
    return client.verifyFrameContent(term, frame, options);
  }

  function browserSend(payload) {
    const scope = globalScope();
    if (scope && typeof scope.send === 'function') return scope.send(payload);
    return false;
  }

  function browserIsHidden() {
    return typeof document !== 'undefined' && !!document.hidden;
  }

  function browserActiveTab() {
    const scope = globalScope();
    return (scope && scope.state && scope.state.activeTab) || null;
  }

  function browserIsCodexSession() {
    return false; // index.html supplies _isClientCodexSession per call (wiring line below)
  }

  function mergeDeps(overrides) {
    const scope = globalScope();
    const setTimeoutFn = scope && typeof scope.setTimeout === 'function' ? scope.setTimeout : setTimeout;
    const clearTimeoutFn = scope && typeof scope.clearTimeout === 'function' ? scope.clearTimeout : clearTimeout;
    return Object.assign({
      isCodexSession: browserIsCodexSession,
      verify: browserVerify,
      send: browserSend,
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeoutFn(fn, ms),
      clearTimeout: (handle) => clearTimeoutFn(handle),
      isHidden: browserIsHidden,
      activeTab: browserActiveTab,
      repaintWaitMs: DEFAULT_REPAINT_WAIT_MS,
      rateLimitMs: DEFAULT_RATE_LIMIT_MS,
    }, overrides || {});
  }

  function cursorRowText(term, absoluteRow) {
    const buffer = term && term.buffer && term.buffer.active;
    if (!buffer || typeof buffer.getLine !== 'function') return '';
    const line = buffer.getLine(absoluteRow);
    if (!line || typeof line.translateToString !== 'function') return '';
    const text = String(line.translateToString(true) || '');
    return text.length > 240 ? `${text.slice(0, 240)}…` : text;
  }

  function createObserver(deps) {
    const defaults = mergeDeps(deps);
    const state = {
      observed: 0,
      emitted: 0,
      errors: 0,
      skipped: {},
      suppressed: {},
      armed: {},
      lastEmitAt: {},
    };

    function configFor(perCallDeps) {
      if (!perCallDeps) return defaults;
      return Object.assign(Object.assign({}, defaults), perCallDeps);
    }

    function emit(session, sessionId, event, details) {
      const key = `${sessionId}\u0000${event}`;
      const at = Number(defaults.now()) || 0;
      const last = Number(state.lastEmitAt[key]) || 0;
      if (last && at - last < Number(defaults.rateLimitMs)) {
        state.suppressed[key] = (Number(state.suppressed[key]) || 0) + 1;
        return false;
      }
      const suppressedSinceLast = Number(state.suppressed[key]) || 0;
      state.suppressed[key] = 0;
      state.lastEmitAt[key] = at;
      state.emitted += 1;
      const payload = {
        type: 'client-diag',
        id: sessionId,
        event,
        details: suppressedSinceLast > 0 ? Object.assign({}, details, { suppressedSinceLast }) : details,
      };
      if (typeof defaults.send === 'function') defaults.send(payload);
      return true;
    }

    function rendererName(session) {
      return session && session._webglAddon ? 'webgl' : 'dom';
    }

    function ensureRenderSubscription(session, onRendered) {
      const term = session && session.term;
      if (!term || typeof term.onRender !== 'function') return null;
      if (session._composerRowDivergenceRenderSub) return session._composerRowDivergenceRenderSub;
      const disposable = term.onRender((renderEvent) => {
        try {
          const record = {
            start: Number(renderEvent && renderEvent.start) || 0,
            end: Number(renderEvent && renderEvent.end) || 0,
            at: Number(defaults.now()) || 0,
          };
          session._composerRowDivergenceLastRender = record;
          onRendered(record);
        } catch (_) {
          /* expected: report-only render probe -- a throw inside the observer must
             never break xterm's own onRender dispatch chain */
        }
      });
      session._composerRowDivergenceRenderSub = disposable;
      return disposable;
    }

    function reportNoRepaint(session, sessionId, armed) {
      const at = Number(defaults.now()) || 0;
      const last = session._composerRowDivergenceLastRender || null;
      emit(session, sessionId, 'composer-row-no-repaint', {
        seq: Number(armed.seq || 0),
        row: Number(armed.row || 0),
        waitedMs: Math.max(0, at - Number(armed.armedAt)),
        renderer: armed.renderer || 'dom',
        lastRenderAgeMs: last ? Math.max(0, at - Number(last.at)) : -1,
        lastRenderRange: last ? [Number(last.start) || 0, Number(last.end) || 0] : null,
      });
    }

    function armRepaintProbe(session, sessionId, msg, cursorRow, renderer) {
      const armedAt = Number(defaults.now()) || 0;
      const viewportRow = (Number(cursorRow) || 0) - 1 + (Number(msg.surface && msg.surface.top) || 1) - 1;
      if (session._composerRowDivergenceProbeTimer) {
        defaults.clearTimeout(session._composerRowDivergenceProbeTimer);
        session._composerRowDivergenceProbeTimer = null;
      }
      const covers = (render) => {
        const start = Number(render && render.start);
        const end = Number(render && render.end);
        const at = Number(render && render.at);
        return Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(at)
          && at > armedAt && start <= viewportRow && viewportRow <= end;
      };
      // Only one probe may be armed per session; a new frame replaces the old one.
      const armed = {
        seq: Number(msg.seq || 0),
        row: Number(cursorRow || 0),
        armedAt,
        renderer,
        viewportRow,
        covers,
      };
      session._composerRowDivergenceArmed = armed;
      state.armed[sessionId] = (Number(state.armed[sessionId]) || 0) + 1;
      session._composerRowDivergenceProbeTimer = defaults.setTimeout(() => {
        session._composerRowDivergenceProbeTimer = null;
        const pending = session._composerRowDivergenceArmed;
        session._composerRowDivergenceArmed = null;
        if (pending) reportNoRepaint(session, sessionId, pending);
      }, Number(defaults.repaintWaitMs));
    }

    function observeVerified(session, msg, sessionId, cursorRow, config, outcome) {
      if (!outcome || outcome.ok !== false) {
        if (outcome && outcome.ok === true && outcome.inconclusive !== true) {
          const term = session.term;
          const renderer = rendererName(session);
          ensureRenderSubscription(session, (render) => {
            const pending = session._composerRowDivergenceArmed;
            if (pending && pending.covers(render)) session._composerRowDivergenceArmed = null;
          });
          armRepaintProbe(session, sessionId, msg, cursorRow, renderer);
        }
        return;
      }
      const reason = String(outcome.reason || '');
      if (!REPORTED_REASONS.includes(reason)) {
        state.skipped[reason] = (Number(state.skipped[reason]) || 0) + 1;
        return;
      }
      const term = session.term;
      const buffer = term.buffer && term.buffer.active;
      const baseY = Number(buffer && buffer.baseY) || 0;
      const absoluteRow = baseY + (Number(msg.surface && msg.surface.top) || 1) + cursorRow - 2;
      emit(session, sessionId, 'composer-row-divergence', {
        seq: Number(msg.seq || 0),
        row: Number(outcome.row || cursorRow),
        reason,
        expectedDigestPrefix: String(outcome.expectedDigestPrefix || ''),
        actualDigestPrefix: String(outcome.actualDigestPrefix || ''),
        rowText: cursorRowText(term, absoluteRow),
        cursorCol: Number(msg.cursor && msg.cursor.col) || 0,
        termCols: Number(term.cols) || 0,
        termRows: Number(term.rows) || 0,
        frameCols: Number(msg.surface && msg.surface.cols) || 0,
        frameRows: Number(msg.surface && msg.surface.rows) || 0,
        renderer: rendererName(session),
      });
    }

    function observeFrame(session, msg, perCallDeps) {
      try {
        if (!session || !msg || !session.term) return;
        const config = configFor(perCallDeps);
        if (typeof config.isCodexSession === 'function' && !config.isCodexSession(session)) return;
        if (String(msg.kind || '') !== 'delta') return;
        const changedRows = Array.isArray(msg.changedRows) ? msg.changedRows : [];
        const cursorRow = Number(msg.cursor && msg.cursor.row) || 0;
        const index = changedRows.indexOf(cursorRow);
        if (!cursorRow || index < 0) return;
        if (typeof config.isHidden === 'function' && config.isHidden()) return;
        if (typeof config.activeTab === 'function' && config.activeTab() !== String(msg.id || '')) return;
        const values = Array.isArray(msg.rowDigests && msg.rowDigests.values) ? msg.rowDigests.values : [];
        const cursorDigest = String(values[index] || '');
        if (!cursorDigest) return;

        state.observed += 1;
        const sessionId = String(msg.id || '');
        const narrowed = Object.assign({}, msg, {
          changedRows: [cursorRow],
          rowDigests: { algorithm: String(msg.rowDigests.algorithm || ''), values: [cursorDigest] },
        });
        Promise.resolve()
          .then(() => config.verify(session.term, narrowed, { noBudget: true }))
          .then(
            (outcome) => {
              try {
                observeVerified(session, msg, sessionId, cursorRow, config, outcome);
              } catch (error) {
                state.errors += 1;
              }
            },
            () => { state.errors += 1; },
          );
      } catch (error) {
        state.errors += 1;
      }
    }

    return { observeFrame, _state: state };
  }

  let shared = null;

  function sharedObserver() {
    if (!shared) shared = createObserver();
    return shared;
  }

  function observeFrame(session, msg, perCallDeps) {
    // The wiring call in terminal-presentation-integration.js passes
    // { isCodexSession: _isClientCodexSession } per call; it shares the module-level
    // observer so rate limits, skipped counts and error counts stay global.
    return sharedObserver().observeFrame(session, msg, perCallDeps);
  }

  return {
    createObserver,
    observeFrame,
    DEFAULT_REPAINT_WAIT_MS,
    DEFAULT_RATE_LIMIT_MS,
  };
});
