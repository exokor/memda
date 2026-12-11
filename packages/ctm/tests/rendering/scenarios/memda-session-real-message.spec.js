// @ts-check

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { getServerInfo, stopFakeMemdaServer, ensureFakeMemdaServer } = require('../helpers/dev-server');
const { openCTM, createSession, installRenderIsolation } = require('../helpers/terminal-helpers');
const { pagedCodingCatalogResponse } = require('../helpers/paged-registry');
const { installMemdaDomWitness, memdaDomState } = require('../helpers/memda-dom-witness');
const { installMemdaHistoryAdmission } = require('../helpers/memda-history');
const { createWaitingForModelEvent } = require('../../../lib/memda-turn-presentation');
const memdaTranscript = require('../../../lib/memda-transcript');
// The session factory is shared with memda-session-activity-panel.spec.js (the
// activity panel's own spec); see that helper for why it is not local here.
const { SESSION_CWD, createMemdaSession } = require('../helpers/memda-session-factory');
installRenderIsolation(test);

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l1Y7qQAAAABJRU5ErkJggg==',
  'base64',
);

// Both nightly reds in this
// file could not say WHICH state the page was in when the assertion failed, so these two readers
// serialize it at assertion time. Messages only -- no wait, timeout or control flow is touched.
const boundedJson = (value, limit = 2000) => {
  const text = JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}... [truncated ${text.length - limit} chars]` : text;
};

// The page-side tracer
// (installQueueDraftTracer) publishes window.__wsrmQpSnapshot(): the Queue Builder state
// renderQpItems() reads (globals in public/index.html), the last 20 traced steps, and the steps
// that started and have NOT settled, each with its age. A failure in this file is a TEST-level
// timeout (60000 ms, the same value as expect.timeout in playwright.config.js) and that timeout
// closes the page before a post-timeout page.evaluate can run -- measured on this host:
// page.isClosed() === true, elapsed 60632 ms -- so the live read is best-effort and the tracer's
// console mirror (qpTraceMirror, see installQueueDraftTracer) is the fallback. Messages only.
const QP_TRACE_MIRROR_PREFIX = '__WSRM_QP_TRACE__';
// page -> the last state the page mirrored over its console before it went away.
const qpTraceMirror = new WeakMap();

async function queuePanelStateMessage(page, label) {
  const live = await page.evaluate(() => (typeof window.__wsrmQpSnapshot === 'function'
    ? window.__wsrmQpSnapshot()
    : {
        panel: {
          qpSessionId: typeof qpCurrentSession === 'undefined' ? null : qpCurrentSession,
          qpItemsLength: Array.isArray(qpItems) ? qpItems.length : null,
          qpDraftLoading: typeof qpDraftLoading === 'undefined' ? null : qpDraftLoading,
          sessionsSize: window._ctmState?.sessions?.size ?? null,
        },
        trace: null,
        pending: null,
        wrapNotes: null,
      })).catch(() => null /* expected: a test-level timeout has closed the page; the mirror is the fallback */);
  const state = live || qpTraceMirror.get(page) || null;
  const source = live ? 'live' : state ? 'mirror' : 'unavailable';
  return `${label} [state=${source}]: panel=${boundedJson(state && state.panel)}`
    + ` trace=${boundedJson(state && state.trace)} pending=${boundedJson(state && state.pending)}`
    + ` wrapNotes=${boundedJson(state && state.wrapNotes)}`;
}

// The private-scope verify
// calls the fetch CAPTURED at configure time (public/js/desktop-auth-bootstrap.js:170
// `originalFetch = nextFetch`, :951 `getRawFetch: () => originalFetch`, read at
// public/js/root-private-state-runtime.js:199-201), so a wrapper installed after page load never
// sees identity reads. This is registered with page.addInitScript BEFORE openCTM(page), i.e. before
// any page script runs, so the captured raw fetch IS this wrapper.
// It creates the two rings the tracer already reports, and defines the factory the tracer
// reuses (window.__wsrmQpCreateInstrument), so the tracer neither replaces nor clobbers entries
// pushed here. Records only
//   /api/auth/me, /api/instance/manifest, /api/queue-draft/, /api/queues/, /api/diagnostics/submissions
// as { step: 'fetch', path, id, startedAt, ms, status | error }, held in __wsrmQpPending while
// unsettled. Every other URL passes straight through. The wrapper preserves `this`, the arguments,
// the returned promise's value and its rejection: the caller gets `original.apply(this, arguments)`
// itself, and the settle handler is attached to a separate branch.
// Self-contained: this function is serialized into the page, so it must not close over anything in
// this file.
function installQpFetchTrace() {
  if (typeof window.__wsrmQpCreateInstrument !== 'function') {
    window.__wsrmQpCreateInstrument = function wsrmCreateQpInstrument() {
      if (window.__wsrmQpInstrument) return window.__wsrmQpInstrument;
      const TRACE_RING = 40;
      const trace = [];
      const pending = new Map();
      let nextId = 0;
      const record = (entry) => {
        trace.push(entry);
        while (trace.length > TRACE_RING) trace.shift();
        return entry;
      };
      const begin = (step, extra) => {
        const entry = { id: (nextId += 1), step, startedAt: Date.now(), ...extra };
        pending.set(entry.id, entry);
        return record(entry);
      };
      const settle = (entry, extra) => {
        entry.ms = Date.now() - entry.startedAt;
        Object.assign(entry, extra);
        pending.delete(entry.id);
      };
      const reason = (error) => String((error && error.message) || error);
      window.__wsrmQpInstrument = { trace, pending, record, begin, settle, reason, nextId: () => (nextId += 1) };
      window.__wsrmQpTrace = trace;
      window.__wsrmQpPending = pending;
      return window.__wsrmQpInstrument;
    };
  }
  const instrument = window.__wsrmQpInstrument || window.__wsrmQpCreateInstrument();
  const TRACED_PREFIXES = [
    '/api/auth/me',
    '/api/instance/manifest',
    '/api/queue-draft/',
    '/api/queues/',
    '/api/diagnostics/submissions',
  ];
  const tracedPath = (input) => {
    try {
      const raw = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : null);
      if (!raw) return null;
      const pathname = new URL(raw, window.location.href).pathname;
      return TRACED_PREFIXES.some((prefix) => pathname.startsWith(prefix)) ? pathname : null;
    } catch (_) {
      /* expected: a traced URL the page cannot parse is not one of the recorded reads */
      return null;
    }
  };
  const originalFetch = window.fetch;
  if (typeof originalFetch !== 'function') {
    instrument.record({ step: 'fetch', startedAt: Date.now(), ms: 0, note: 'window.fetch is not a function' });
    return;
  }
  window.fetch = function wsrmTracedFetch(input, init) {
    const path = tracedPath(input);
    if (!path) return originalFetch.apply(this, arguments);
    const entry = instrument.begin('fetch', { path });
    let out;
    try {
      out = originalFetch.apply(this, arguments);
    } catch (error) {
      instrument.settle(entry, { error: instrument.reason(error) });
      throw error;
    }
    if (!out || typeof out.then !== 'function') {
      instrument.settle(entry, { status: out && out.status });
      return out;
    }
    // A branch only: the promise returned below is the original one, so its value and its rejection
    // reach the caller exactly as fetch produced them.
    out.then(
      (response) => { instrument.settle(entry, { status: response && response.status }); },
      (error) => { instrument.settle(entry, { error: instrument.reason(error) }); },
    );
    return out;
  };
}

// `qpDraftLoading: true` says the queue panel never settled, but not WHICH step failed to
// settle. This records the steps of loadQpDraftForSession() (public/index.html:37480-37560) so the
// failure message can name one:
//   window.__wsrmQpTrace      ring of the last 40 traced steps (shared with the fetch wrapper,
//                             which installQpFetchTrace installs before any page script runs)
//   window.__wsrmQpPending    Map of steps that started and have not settled (with startedAt)
//   window.__wsrmQpWrapNotes  what could be wrapped, and what the wrapping proved
//   window.__wsrmQpSnapshot() the payload queuePanelStateMessage reports
// It also mirrors that payload over the page console every 500 ms (bounded), because the failure
// here is a test-level timeout that closes the page: the last mirrored sample is the freshest state
// still readable after the wait fails.
// Instrumentation only: no wait, timeout, assertion or expected value changes, and every wrapper
// preserves `this`, the arguments, the return value and the rejection of the function it wraps.
async function installQueueDraftTracer(page) {
  qpTraceMirror.set(page, null);
  page.on('console', (msg) => {
    const text = msg.text();
    if (!text.startsWith(QP_TRACE_MIRROR_PREFIX)) return;
    try {
      qpTraceMirror.set(page, JSON.parse(text.slice(QP_TRACE_MIRROR_PREFIX.length)));
    } catch (_) {
      /* expected: a mirrored line can be cut off by page teardown; keep the previous sample */
    }
  });
  await page.evaluate((mirrorPrefix) => {
    if (window.__wsrmQpTracerInstalled) return;
    window.__wsrmQpTracerInstalled = true;
    const notes = [];
    // The rings and the record/begin/settle helpers come from installQpFetchTrace (an
    // addInitScript that ran before any page script); REUSE them so the fetch entries it already
    // pushed survive. It is created here only if that init script did not run.
    const instrument = window.__wsrmQpInstrument
      || (typeof window.__wsrmQpCreateInstrument === 'function' ? window.__wsrmQpCreateInstrument() : null);
    if (!instrument) {
      notes.push('__wsrmQpInstrument: missing (installQpFetchTrace did not run before load)');
      window.__wsrmQpWrapNotes = notes;
      return;
    }
    const { trace, pending, record, begin, settle, reason, nextId } = instrument;
    window.__wsrmQpTrace = trace;
    window.__wsrmQpPending = pending;
    window.__wsrmQpWrapNotes = notes;

    // qpDraftLifetime (public/index.html:36787) is a top-level `const` in a classic script: a
    // global LEXICAL binding, so it is readable here but is NOT a window property. Its factory
    // returns Object.freeze({...}) (public/js/root-queue-builder-lifetime.js:816), so `verify` is
    // expected to be non-writable; only a public/ change (reload-gated) could make it wrappable.
    const lifetime = typeof qpDraftLifetime === 'undefined' ? null : qpDraftLifetime;
    if (!lifetime) {
      notes.push('qpDraftLifetime: not readable from page scope');
      record({ step: 'qpDraftLifetime.verify', startedAt: Date.now(), ms: 0, note: 'not readable from page scope' });
    } else {
      const descriptor = Object.getOwnPropertyDescriptor(lifetime, 'verify');
      const frozen = Object.isFrozen(lifetime);
      notes.push(`qpDraftLifetime frozen=${frozen} verifyWritable=${descriptor ? descriptor.writable : 'no-descriptor'}`);
      if (frozen || !descriptor || descriptor.writable !== true) {
        record({ step: 'qpDraftLifetime.verify', startedAt: Date.now(), ms: 0, note: 'not wrappable (frozen)' });
      } else {
        const originalVerify = lifetime.verify;
        lifetime.verify = function wsrmTracedVerify() {
          const owner = arguments[0];
          const entry = begin('qpDraftLifetime.verify', {
            sessionId: (owner && owner.id) || null,
            seq: owner && typeof owner === 'object' ? owner.seq ?? null : null,
          });
          let out;
          try {
            out = originalVerify.apply(this, arguments);
          } catch (error) {
            settle(entry, { error: reason(error) });
            throw error;
          }
          return Promise.resolve(out).then(
            (value) => { settle(entry, { result: value }); return value; },
            (error) => { settle(entry, { error: reason(error) }); throw error; },
          );
        };
      }
    }

    // Top-level `function` declarations of a classic script ARE window properties, and an
    // unqualified call inside that script resolves through the same global property — so wrapping
    // here also instruments loadQpDraftForSession()'s own internal calls. The trace shows which it
    // is: a `qpFetchDraftWithRetry` entry nested inside a `loadQpDraftForSession` entry means the
    // loader's internal call went through the wrapper.
    const wrapAsyncGlobal = (name) => {
      const original = window[name];
      if (typeof original !== 'function') {
        notes.push(`${name}: window.${name} is ${typeof original} (not wrappable)`);
        return;
      }
      notes.push(`${name}: wrapped`);
      window[name] = function wsrmTracedAsync() {
        const first = arguments[0];
        const owner = arguments[1];
        const entry = begin(name, {
          sessionId: typeof first === 'string' ? first : null,
          seq: owner && typeof owner === 'object' ? owner.seq ?? null : null,
        });
        let out;
        try {
          out = original.apply(this, arguments);
        } catch (error) {
          settle(entry, { error: reason(error) });
          throw error;
        }
        return Promise.resolve(out).then(
          (value) => { settle(entry, { result: value }); return value; },
          (error) => { settle(entry, { error: reason(error) }); throw error; },
        );
      };
    };
    wrapAsyncGlobal('loadQpDraftForSession');
    wrapAsyncGlobal('qpFetchDraftWithRetry');

    // Synchronous and true on almost every pass: only a FALSE result is interesting (a superseded
    // or stale load), so only FALSE results enter the ring, with the args that produced them.
    const originalCurrent = window.isQpDraftLoadCurrent;
    if (typeof originalCurrent !== 'function') {
      notes.push(`isQpDraftLoadCurrent: window.isQpDraftLoadCurrent is ${typeof originalCurrent} (not wrappable)`);
    } else {
      notes.push('isQpDraftLoadCurrent: wrapped');
      window.isQpDraftLoadCurrent = function wsrmTracedCurrent(sessionId, seq) {
        const startedAt = Date.now();
        const result = originalCurrent.apply(this, arguments);
        if (result === false) {
          record({
            id: nextId(),
            step: 'isQpDraftLoadCurrent',
            startedAt,
            ms: Date.now() - startedAt,
            sessionId: typeof sessionId === 'string' ? sessionId : null,
            seq: seq ?? null,
            currentSession: typeof qpCurrentSession === 'undefined' ? null : qpCurrentSession,
            loadSeq: typeof qpDraftLoadSeq === 'undefined' ? null : qpDraftLoadSeq,
            result: false,
          });
        }
        return result;
      };
    }

    // The payload queuePanelStateMessage reports, and the copy mirrored to the test process over the
    // page console (a test-level timeout closes the page, so this is the only state still readable
    // after a failure). Emitted every 500 ms, bounded to 240 ticks (120 s).
    const snapshot = () => ({
      panel: {
        qpSessionId: typeof qpCurrentSession === 'undefined' ? null : qpCurrentSession,
        qpItemsLength: Array.isArray(qpItems) ? qpItems.length : null,
        qpDraftLoading: typeof qpDraftLoading === 'undefined' ? null : qpDraftLoading,
        sessionsSize: window._ctmState?.sessions?.size ?? null,
      },
      trace: trace.slice(-20),
      pending: [...pending.values()].map((entry) => ({
        step: entry.step,
        id: entry.id,
        // A stuck `fetch` step is named by its path (the only field that says WHICH read hung).
        path: entry.path ?? null,
        sessionId: entry.sessionId ?? null,
        seq: entry.seq ?? null,
        ageMs: Date.now() - entry.startedAt,
      })),
      wrapNotes: notes,
    });
    window.__wsrmQpSnapshot = snapshot;
    const emit = () => {
      try {
        console.log(mirrorPrefix + JSON.stringify(snapshot()));
      } catch (_) {
        /* expected: page teardown can take the globals away mid-snapshot */
      }
    };
    let ticks = 0;
    const mirror = setInterval(() => {
      ticks += 1;
      if (ticks > 240) {
        clearInterval(mirror);
        return;
      }
      emit();
    }, 500);
    emit();
  }, QP_TRACE_MIRROR_PREFIX);
}

// The last Memda progress event types the page dispatched (window.MemdaSession.handleProgress is
// the dispatcher at public/js/memda-session.js; it keeps only the LAST label, so the test records
// the run). Installed before the first event is dispatched.
async function installMemdaEventTypeRecorder(page) {
  await page.evaluate(() => {
    window.__wsrmProgressEventTypes = [];
    const original = window.MemdaSession.handleProgress;
    window.MemdaSession.handleProgress = function wsrmRecordedProgress(msg) {
      const event = (msg && msg.event) || msg;
      if (event && event.type) {
        window.__wsrmProgressEventTypes.push(String(event.type));
        while (window.__wsrmProgressEventTypes.length > 10) window.__wsrmProgressEventTypes.shift();
      }
      return original.apply(this, arguments);
    };
  });
}

async function memdaEventTypesMessage(page, label) {
  const types = await page.evaluate(() => (window.__wsrmProgressEventTypes || []).slice());
  return `${label} (last ${types.length} Memda progress event types dispatched): ${boundedJson(types)}`;
}

// The "ignores empty progress events"
// case below reds under load with `.memda-turn-response-meta` missing (or the live panel mounted on
// `.memda-messages` instead of the turn body) and the failure said only "element(s) not found" —
// which statement removed the turn/panel was not recorded anywhere. memdaDomState() (helpers/
// memda-dom-witness.js) reads the live DOM plus the page-side witness ring (MutationObserver +
// Element.prototype.remove / Node.prototype.removeChild wrappers), so these two readers put the
// turn/panel/meta counts, each live panel's parent class and the last removal stack into the
// assertion message. Assertions only — no timeout, wait or expected value changes.
async function memdaDomStateDetail(page, sessionId) {
  try {
    const state = await memdaDomState(page, sessionId);
    return `memdaDomState=${boundedJson(state, 8000)}`;
  } catch (err) {
    return `memdaDomState unavailable: ${err && err.message ? err.message : String(err)}`;
  }
}

async function expectMemdaDomState(page, sessionId, expected, label) {
  // Playwright has no lazy `message`, so the state printed on failure is the one captured as the
  // wait starts; Playwright's own "Received" dump then adds the last polled value. Both carry the
  // witness ring, which is what names the removing statement.
  const detail = await memdaDomStateDetail(page, sessionId);
  await expect.poll(
    () => memdaDomState(page, sessionId),
    { message: `${label} — expected ${boundedJson(expected)}; ${detail}` },
  ).toMatchObject(expected);
}

// Initial-history barrier for the "ignores empty progress events" case (observed flake rows where
//  `.memda-live-activity-row` `toHaveCount(1)` -> 0
//  for 60 s in a temp results dir).
//
// `create` does not reliably request history — the activation path can run before the session row
// exists, `shouldRequestHistory` (public/js/memda-session.js:3590) then refuses and nothing retries —
// and an authoritative `memda-history` reply replaces `ws.messages` / clears `ws._currentAssistant`,
// which is what removed the synthetic turn's live row. So request initial history ONCE here (no
// `force`, no `noCache`, no retry) unless the session is already loaded or loading, then wait for the
// product state to prove the application is done AND nothing is queued to replace it again:
// `ws.historyStatus === 'loaded'`, not `session._memdaHistoryLoading`, not `ws._historyDegraded`, and
// no queued forced replace (`_historyAutoRetryTimer` — a degraded reply marks loaded AND arms it for
// 30 s — plus `_historyFloorRetryTimer` / `_reasoningParityRetryTimer` / `_historyReprojectPending`).
// `handleHistory` applies synchronously, so the event-loop turn that observes this state is strictly
// after its `renderSession`: the poll itself is the causal barrier (no wrapper, no sleeps).
async function memdaHistoryReadyState(page, sessionId) {
  return page.evaluate((/** @type {any} */ id) => {
    const api = window.MemdaSession;
    const ws = api && typeof api.getState === 'function' ? api.getState(id) : null;
    const session = window._ctmState && window._ctmState.sessions && window._ctmState.sessions.get
      ? window._ctmState.sessions.get(id)
      : null;
    const historyStatus = ws ? ws.historyStatus : null;
    const loading = !!(session && session._memdaHistoryLoading === true);
    const degraded = !!(ws && ws._historyDegraded === true);
    const queued = ['_historyAutoRetryTimer', '_historyFloorRetryTimer', '_reasoningParityRetryTimer']
      .filter((key) => !!(ws && Number(ws[key] || 0) > 0));
    if (ws && ws._historyReprojectPending === true) queued.push('_historyReprojectPending');
    return {
      sessionId: id,
      historyStatus,
      status: ws && api && typeof api.historyStatusForSession === 'function'
        ? api.historyStatusForSession(id, ws)
        : null,
      loading,
      degraded,
      queued,
      pending: historyStatus === 'loading' || loading,
      ready: historyStatus === 'loaded' && !loading && !degraded && queued.length === 0,
    };
  }, sessionId);
}

async function waitForMemdaHistoryReady(page, sessionId, label) {
  const started = await memdaHistoryReadyState(page, sessionId);
  let request = { sent: false, accepted: null, why: started.ready ? 'already-loaded' : 'already-loading' };
  if (!started.ready && !started.pending) {
    request = {
      sent: true,
      why: 'wsrm-initial-history',
      accepted: await page.evaluate(
        (id) => window.MemdaSession.requestHistory(id, 'wsrm-initial-history') === true,
        sessionId,
      ),
    };
    // `shouldRequestHistory` is the product's own gate: refused from a session that is neither loaded
    // nor loading means no history will ever arrive, so fail HERE with the state rather than reddening
    // an unrelated assertion 60 s later.
    expect(request.accepted,
      `${label}: MemdaSession.requestHistory(${sessionId}, 'wsrm-initial-history') was refused while the session was neither loaded nor loading; state=${boundedJson(started)}`).toBe(true);
  }
  let state = null;
  await expect.poll(async () => {
    state = await memdaHistoryReadyState(page, sessionId);
    return state;
  }, { message: `${label}; request=${boundedJson(request)}; state at wait start: ${boundedJson(started)}` })
    .toMatchObject({ ready: true });
  return { ...state, request };
}

function sendJson(res, body) {
  const payload = JSON.stringify(body);
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendCodingModels(req, res, url, body) {
  // coding-catalog is a paged list; coding-availability (the 404 fallback) stays unpaged.
  if (url.pathname !== '/api/models/coding-catalog') return sendJson(res, body);
  const paged = pagedCodingCatalogResponse(req.url || '', body);
  const payload = JSON.stringify(paged.body);
  res.writeHead(paged.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  return res.end(payload);
}

function writeSse(res, event) {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('error', reject);
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
  });
}

function isMemdaTurnRequest(url, req) {
  return req.method === 'POST' && (
    url.pathname === '/api/memda/chat' ||
    url.pathname === '/api/memda/coding/turn'
  );
}

function startStubMemda(port) {
  const calls = [];
  const locationCalls = [];
  const events = [];
  let resolveChatRequest;
  let rejectChatRequest;
  const chatRequestSeen = new Promise((resolve, reject) => {
    resolveChatRequest = resolve;
    rejectChatRequest = reject;
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (url.pathname === '/api/models/coding-availability' || url.pathname === '/api/models/coding-catalog') {
      sendCodingModels(req, res, url, {
        source: 'live',
        providers: [{ id: 'fake-default', type: 'fake', status: 'available', coding_count: 1 }],
        models: [{
          id: 'fake-realistic-model',
          model_id: 'fake-realistic-model',
          display_name: 'Fake Realistic Model',
          provider_type: 'fake',
          provider_name: 'Fake',
          capabilities: ['chat', 'tools'],
          coding_capable: true,
          source: 'live',
          enabled: 1,
        }],
      });
      return;
    }

    if (url.pathname === '/api/memda/status') {
      sendJson(res, { ok: true, memda_provider: 'fake', memda_model: 'fake-realistic-model' });
      return;
    }

    if (url.pathname === '/api/memda/provider/status') {
      sendJson(res, {
        configured: true,
        anyAvailable: true,
        providers: [{ providerId: 'fake-default', providerType: 'fake', status: 'healthy' }],
        setupAction: 'ready',
      });
      return;
    }

    if (url.pathname === '/api/memda/alerts') {
      sendJson(res, { alerts: [] });
      return;
    }

    if (url.pathname === '/api/memda/location/status' && req.method === 'GET') {
      events.push('location-status');
      locationCalls.push({ method: 'GET', path: url.pathname });
      sendJson(res, { data: { available: false, location: null, stale: null } });
      return;
    }

    if (url.pathname === '/api/memda/location' && req.method === 'POST') {
      const body = await readRequestBody(req);
      events.push('location-post');
      locationCalls.push({ method: 'POST', path: url.pathname, body });
      sendJson(res, {
        data: {
          ok: true,
          location: {
            ...body,
            fresh: true,
            captured_at: body.captured_at || new Date().toISOString(),
            expires_at: new Date(Date.now() + Number(body.ttl_ms || 7200000)).toISOString(),
          },
        },
      });
      return;
    }

    if (url.pathname === '/api/memda/location/infer' && req.method === 'POST') {
      events.push('location-infer');
      locationCalls.push({ method: 'POST', path: url.pathname, body: await readRequestBody(req) });
      sendJson(res, {
        data: {
          ok: true,
          location: {
            label: 'Fallback City',
            source: 'ip_inferred',
            precision: 'coarse',
            fresh: true,
          },
        },
      });
      return;
    }

    if (isMemdaTurnRequest(url, req)) {
      try {
        const body = await readRequestBody(req);
        const call = { body, headers: req.headers };
        calls.push(call);
        events.push('chat');
        resolveChatRequest(call);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        writeSse(res, {
          type: 'tool_call',
          tool: 'read_file',
          args: { file_path: 'server.js' },
          summary: 'Read server.js',
        });
        writeSse(res, {
          type: 'tool_result',
          summary: 'Done',
          output: 'server.js contains the health route target',
        });
        writeSse(res, {
          type: 'done',
          data: {
            reply: [
              'Implemented the health route and verified the project tests.',
              '',
              '```python',
              'def bubble_sort(arr):',
              '    n = len(arr)',
              '    for i in range(n):',
              '        for j in range(0, n - i - 1):',
              '            if arr[j] > arr[j + 1]:',
              '                arr[j], arr[j + 1] = arr[j + 1], arr[j]',
              '    return arr',
              '```',
            ].join('\n'),
            model: 'fake-realistic-model',
            provider: 'fake',
            latencyMs: 42,
            tokens: { input: 12, output: 9 },
            cost: 0,
          },
        });
        res.end();
      } catch (err) {
        rejectChatRequest(err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    sendJson(res, { ok: true });
  });
  const ready = new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, calls, locationCalls, events, chatRequestSeen, ready };
}

function startControlledToolMemda(port) {
  const calls = [];
  let resolveChatRequest;
  let rejectChatRequest;
  let releaseFinal;
  const chatRequestSeen = new Promise((resolve, reject) => {
    resolveChatRequest = resolve;
    rejectChatRequest = reject;
  });
  const finalGate = new Promise((resolve) => { releaseFinal = resolve; });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (url.pathname === '/api/models/coding-availability' || url.pathname === '/api/models/coding-catalog') {
      sendCodingModels(req, res, url, {
        source: 'live',
        providers: [{ id: 'fake-default', type: 'fake', status: 'available', coding_count: 1 }],
        models: [{
          id: 'fake-realistic-model',
          model_id: 'fake-realistic-model',
          display_name: 'Fake Realistic Model',
          provider_type: 'fake',
          provider_name: 'Fake',
          capabilities: ['chat', 'tools'],
          coding_capable: true,
          source: 'live',
          enabled: 1,
        }],
      });
      return;
    }

    if (url.pathname === '/api/memda/status') {
      sendJson(res, { ok: true, memda_provider: 'fake', memda_model: 'fake-realistic-model' });
      return;
    }

    if (url.pathname === '/api/memda/provider/status') {
      sendJson(res, {
        configured: true,
        anyAvailable: true,
        providers: [{ providerId: 'fake-default', providerType: 'fake', status: 'healthy' }],
        setupAction: 'ready',
      });
      return;
    }

    if (url.pathname === '/api/memda/alerts') {
      sendJson(res, { alerts: [] });
      return;
    }

    if (isMemdaTurnRequest(url, req)) {
      try {
        const body = await readRequestBody(req);
        const call = { body, headers: req.headers };
        calls.push(call);
        resolveChatRequest(call);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        writeSse(res, {
          type: 'tool_call',
          id: 'shell-1',
          tool: 'run_shell',
          args: { command: 'git status --short' },
          summary: 'Check worktree status',
        });
        writeSse(res, {
          type: 'tool_result',
          id: 'shell-1',
          summary: 'Done',
          output: ' M app.js',
        });
        writeSse(res, {
          type: 'tool_call',
          id: 'think-1',
          tool: 'think',
          summary: 'Review findings',
        });
        writeSse(res, {
          type: 'tool_result',
          id: 'think-1',
          summary: 'Done thinking',
          output: 'The implementation needs one final summary.',
        });
        writeSse(res, { type: 'thinking' });
        await finalGate;
        writeSse(res, {
          type: 'done',
          data: {
            reply: 'Here is the final answer after tool activity.',
            model: 'fake-realistic-model',
            provider: 'fake',
            latencyMs: 84,
            tokens: { input: 14, output: 10 },
            cost: 0,
          },
        });
        res.end();
      } catch (err) {
        rejectChatRequest(err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    sendJson(res, { ok: true });
  });
  const ready = new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, calls, chatRequestSeen, ready, releaseFinal };
}

function startOrphanPermissionMemda(port) {
  const calls = [];
  const permissionReplies = [];
  const permId = 'orphan-permission-1';
  const command = 'node --check scripts/verify.js';
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (url.pathname === '/api/models/coding-availability' || url.pathname === '/api/models/coding-catalog') {
      sendCodingModels(req, res, url, {
        source: 'live',
        providers: [{ id: 'fake-default', type: 'fake', status: 'available', coding_count: 1 }],
        models: [{
          id: 'fake-realistic-model', model_id: 'fake-realistic-model',
          display_name: 'Fake Realistic Model', provider_type: 'fake', provider_name: 'Fake',
          capabilities: ['chat', 'tools'], coding_capable: true, source: 'live', enabled: 1,
        }],
      });
      return;
    }
    if (url.pathname === '/api/memda/status') {
      sendJson(res, { ok: true, memda_provider: 'fake', memda_model: 'fake-realistic-model' });
      return;
    }
    if (url.pathname === '/api/memda/provider/status') {
      sendJson(res, {
        configured: true,
        anyAvailable: true,
        providers: [{ providerId: 'fake-default', providerType: 'fake', status: 'healthy' }],
        setupAction: 'ready',
      });
      return;
    }
    if (url.pathname === '/api/memda/alerts') {
      sendJson(res, { alerts: [] });
      return;
    }
    if (req.method === 'POST' && url.pathname === `/api/memda/permissions/${permId}/reply`) {
      permissionReplies.push(await readRequestBody(req));
      sendJson(res, { ok: false, resumed: false, orphaned: true, ruleAdded: true });
      return;
    }
    if (isMemdaTurnRequest(url, req)) {
      const body = await readRequestBody(req);
      calls.push(body);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      if (calls.length === 1) {
        writeSse(res, {
          type: 'tool_call', id: 'orphan-tool-1', tool: 'run_shell',
          input: { command }, summary: 'Verify the script syntax',
        });
        writeSse(res, {
          type: 'permission_request', permId, toolCallId: 'orphan-tool-1',
          tool: 'run_shell', command, input: { command }, reason: 'Requires approval',
        });
        writeSse(res, {
          type: 'done',
          data: {
            reply: 'The syntax check is waiting for approval.',
            model: 'fake-realistic-model', provider: 'fake', latencyMs: 8,
            tokens: { input: 3, output: 4 }, cost: 0,
          },
        });
        res.end();
        return;
      }
      writeSse(res, {
        type: 'tool_result', id: 'orphan-tool-1', tool: 'run_shell',
        result: 'syntax OK', summary: 'Verified the script syntax',
      });
      writeSse(res, {
        type: 'done',
        data: {
          reply: 'The approved syntax check completed successfully.',
          model: 'fake-realistic-model', provider: 'fake', latencyMs: 12,
          tokens: { input: 4, output: 5 }, cost: 0,
        },
      });
      res.end();
      return;
    }

    sendJson(res, { ok: true });
  });
  const ready = new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, ready, calls, permissionReplies, permId, command };
}

function startSkillLoadedMemda(port) {
  const calls = [];
  let resolveChatRequest;
  let rejectChatRequest;
  let releaseFinal;
  const chatRequestSeen = new Promise((resolve, reject) => {
    resolveChatRequest = resolve;
    rejectChatRequest = reject;
  });
  const finalGate = new Promise((resolve) => { releaseFinal = resolve; });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (url.pathname === '/api/models/coding-availability' || url.pathname === '/api/models/coding-catalog') {
      sendCodingModels(req, res, url, {
        source: 'live',
        providers: [{ id: 'fake-default', type: 'fake', status: 'available', coding_count: 1 }],
        models: [{
          id: 'fake-realistic-model',
          model_id: 'fake-realistic-model',
          display_name: 'Fake Realistic Model',
          provider_type: 'fake',
          provider_name: 'Fake',
          capabilities: ['chat', 'tools'],
          coding_capable: true,
          source: 'live',
          enabled: 1,
        }],
      });
      return;
    }

    if (url.pathname === '/api/memda/status') {
      sendJson(res, { ok: true, memda_provider: 'fake', memda_model: 'fake-realistic-model' });
      return;
    }

    if (url.pathname === '/api/memda/provider/status') {
      sendJson(res, {
        configured: true,
        anyAvailable: true,
        providers: [{ providerId: 'fake-default', providerType: 'fake', status: 'healthy' }],
        setupAction: 'ready',
      });
      return;
    }

    if (url.pathname === '/api/memda/alerts') {
      sendJson(res, { alerts: [] });
      return;
    }

    if (isMemdaTurnRequest(url, req)) {
      try {
        const body = await readRequestBody(req);
        const call = { body, headers: req.headers };
        calls.push(call);
        resolveChatRequest(call);

        const input = { skill_name: 'demo-skill', source: 'codex-user', prefix: '$', agent_type: 'codex' };
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        writeSse(res, {
          type: 'skill_loaded',
          tool: 'skill_loaded',
          name: 'skill_loaded',
          skill: 'demo-skill',
          input,
          args: input,
          source: 'codex-user',
          prefix: '$',
          agentType: 'codex',
          summary: 'Loaded skill: demo-skill',
        });
        writeSse(res, {
          type: 'reasoning_delta',
          messageId: 'skill-reasoning-message',
          sectionId: 'skill-reasoning-section',
          visibility: 'raw',
          data: {
            text: 'Verify the requested skill contract.',
            messageId: 'skill-reasoning-message',
            sectionId: 'skill-reasoning-section',
            visibility: 'raw',
          },
        });
        // The real Memda stream processor owns durable reasoning writes; CTM
        // intentionally does not mirror reasoning_delta SSE events. This fake
        // provider must exercise that same ownership contract for reload parity.
        if (!body.jsonlPath) throw new Error('Memda turn request did not include jsonlPath');
        memdaTranscript.appendPart(body.jsonlPath, {
          sessionId: body.ctmSessionId,
          chatSessionId: body.chatSessionId,
          parentUuid: body.currentMessageId || null,
          cwd: body.cwd,
          partType: 'reasoning',
          data: {
            text: 'Verify the requested skill contract.',
            messageId: 'skill-reasoning-message',
            sectionId: 'skill-reasoning-section',
            visibility: 'raw',
            source: 'provider',
          },
        });
        await finalGate;
        writeSse(res, {
          type: 'done',
          data: {
            reply: 'Skill audit complete.',
            model: 'fake-realistic-model',
            provider: 'fake',
            latencyMs: 55,
            tokens: { input: 10, output: 4 },
            cost: 0,
          },
        });
        res.end();
      } catch (err) {
        rejectChatRequest(err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    sendJson(res, { ok: true });
  });
  const ready = new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, calls, chatRequestSeen, ready, releaseFinal };
}

function startSeparatorAuditMemda(port) {
  const calls = [];
  let resolveChatRequest;
  let rejectChatRequest;
  let releaseFinal;
  const chatRequestSeen = new Promise((resolve, reject) => {
    resolveChatRequest = resolve;
    rejectChatRequest = reject;
  });
  const finalGate = new Promise((resolve) => { releaseFinal = resolve; });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (url.pathname === '/api/models/coding-availability' || url.pathname === '/api/models/coding-catalog') {
      sendCodingModels(req, res, url, {
        source: 'live',
        providers: [{ id: 'fake-default', type: 'fake', status: 'available', coding_count: 1 }],
        models: [{
          id: 'fake-realistic-model',
          model_id: 'fake-realistic-model',
          display_name: 'Fake Realistic Model',
          provider_type: 'fake',
          provider_name: 'Fake',
          capabilities: ['chat', 'tools'],
          coding_capable: true,
          source: 'live',
          enabled: 1,
        }],
      });
      return;
    }

    if (url.pathname === '/api/memda/status') {
      sendJson(res, { ok: true, memda_provider: 'fake', memda_model: 'fake-realistic-model' });
      return;
    }

    if (url.pathname === '/api/memda/provider/status') {
      sendJson(res, {
        configured: true,
        anyAvailable: true,
        providers: [{ providerId: 'fake-default', providerType: 'fake', status: 'healthy' }],
        setupAction: 'ready',
      });
      return;
    }

    if (url.pathname === '/api/memda/alerts') {
      sendJson(res, { alerts: [] });
      return;
    }

    if (isMemdaTurnRequest(url, req)) {
      try {
        const body = await readRequestBody(req);
        const call = { body, headers: req.headers };
        calls.push(call);
        resolveChatRequest(call);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        writeSse(res, {
          type: 'tool_call',
          id: 'audit-1',
          tool: 'run_shell',
          args: { command: 'npm test' },
          summary: 'Run UX verification',
        });
        writeSse(res, { type: 'thinking' });
        await finalGate;
        const projectDir = body.cwd || body.context?.projectPath || '';
        if (projectDir) {
          const siteDir = path.join(projectDir, 'site');
          fs.mkdirSync(siteDir, { recursive: true });
          fs.writeFileSync(
            path.join(siteDir, 'index.html'),
            [
              '<!doctype html>',
              '<html lang="en">',
              '<head><meta charset="utf-8"><title>Generated UX Site</title></head>',
              '<body><main><h1>Generated UX Site</h1><p>The exact UX prompt completed.</p></main></body>',
              '</html>',
            ].join('\n'),
          );
        }
        writeSse(res, {
          type: 'tool_result',
          id: 'audit-1',
          tool: 'run_shell',
          summary: 'Completed in 42ms',
          result: '{"stdout":"ok"}',
        });
        writeSse(res, {
          type: 'done',
          data: {
            reply: [
              'Completed UX changes and verified the page.',
              '',
              '---',
              '',
              '# UX Audit',
              '',
              'Critical items are fixed.',
              '',
              '---',
              '',
              '## Verification',
              '',
              'The exact prompt completed cleanly.',
              '',
              '<｜｜DSML｜｜tool_calls>',
              '<｜｜DSML｜｜invoke name="run_shell">',
              '<｜｜DSML｜｜parameter name="command" string="true">echo should-not-render</｜｜DSML｜｜parameter>',
              '</｜｜DSML｜｜invoke>',
              '</｜｜DSML｜｜tool_calls>',
            ].join('\n'),
            model: 'fake-realistic-model',
            provider: 'fake',
            latencyMs: 99,
            tokens: { input: 20, output: 12 },
            cost: 0,
          },
        });
        res.end();
      } catch (err) {
        rejectChatRequest(err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    sendJson(res, { ok: true });
  });
  const ready = new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, calls, chatRequestSeen, ready, releaseFinal };
}

function startCancellableSkillMemda(port) {
  const calls = [];
  let resolveChatRequest;
  let rejectChatRequest;
  let resolveConnectionClosed;
  const chatRequestSeen = new Promise((resolve, reject) => {
    resolveChatRequest = resolve;
    rejectChatRequest = reject;
  });
  const connectionClosed = new Promise((resolve) => { resolveConnectionClosed = resolve; });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (url.pathname === '/api/models/coding-availability' || url.pathname === '/api/models/coding-catalog') {
      sendCodingModels(req, res, url, {
        source: 'live',
        providers: [{ id: 'fake-default', type: 'fake', status: 'available', coding_count: 1 }],
        models: [{
          id: 'fake-realistic-model',
          model_id: 'fake-realistic-model',
          display_name: 'Fake Realistic Model',
          provider_type: 'fake',
          provider_name: 'Fake',
          capabilities: ['chat', 'tools'],
          coding_capable: true,
          source: 'live',
          enabled: 1,
        }],
      });
      return;
    }

    if (url.pathname === '/api/memda/status') {
      sendJson(res, { ok: true, memda_provider: 'fake', memda_model: 'fake-realistic-model' });
      return;
    }

    if (url.pathname === '/api/memda/provider/status') {
      sendJson(res, {
        configured: true,
        anyAvailable: true,
        providers: [{ providerId: 'fake-default', providerType: 'fake', status: 'healthy' }],
        setupAction: 'ready',
      });
      return;
    }

    if (url.pathname === '/api/memda/alerts') {
      sendJson(res, { alerts: [] });
      return;
    }

    if (isMemdaTurnRequest(url, req)) {
      try {
        const body = await readRequestBody(req);
        const call = { body, headers: req.headers };
        calls.push(call);
        resolveChatRequest(call);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        for (const skill of ['demo-skill', 'ux-designer', 'web-dev-ux']) {
          const input = { skill_name: skill, source: 'codex-user', prefix: '$', agent_type: 'codex' };
          writeSse(res, {
            type: 'skill_loaded',
            tool: 'skill_loaded',
            name: 'skill_loaded',
            skill,
            input,
            args: input,
            source: 'codex-user',
            prefix: '$',
            agentType: 'codex',
            summary: `Loaded skill: ${skill}`,
          });
        }
        writeSse(res, { type: 'thinking' });
        res.on('close', resolveConnectionClosed);
      } catch (err) {
        rejectChatRequest(err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    sendJson(res, { ok: true });
  });
  const ready = new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, calls, chatRequestSeen, connectionClosed, ready };
}

async function installQueueAttachmentRoutes(page) {
  const queueAttachmentUploads = [];
  await page.route('**/api/images/upload**', async (route) => {
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'step_up_required',
        message: 'Legacy prompt image upload should not be used for queue message attachments.',
      }),
    });
  });
  await page.route('**/api/mobile/attachments/upload**', async (route) => {
    const url = new URL(route.request().url());
    queueAttachmentUploads.push({
      kind: url.searchParams.get('kind'),
      filename: url.searchParams.get('filename'),
      bytes: route.request().postDataBuffer()?.length || 0,
    });
    await route.continue();
  });
  await page.route('**/api/images/file/queue-paste-test.png**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: TINY_PNG,
    });
  });
  return queueAttachmentUploads;
}

test.describe('Memda session real message flow', () => {
  test.beforeAll(async () => {
    await stopFakeMemdaServer();
  });

  test.afterAll(async () => {
    await ensureFakeMemdaServer();
  });

  test('waits and retries when Memda is not ready yet', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    let stub = null;
    let sessionId = null;

    try {
      await openCTM(page);
      const created = await createMemdaSession(page);
      sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      await page.locator(`#memda-session-${sessionId} .memda-input`).fill('Wait for Memda readiness');
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');

      // The runtime bar is rendered into the session's inline workbar slot;
      // the legacy standalone slot is intentionally emptied and hidden.
      const workbar = page.locator(`#memda-session-${sessionId} .memda-workbar`);
      await expect(workbar).toContainText('Waiting for Memda to become ready');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-tool-card[id^="memda-tc-"]`)).toHaveCount(0);

      stub = startStubMemda(port + 1);
      await stub.ready;
      await stub.chatRequestSeen;

      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Implemented the health route');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-tool-card[id^="memda-tc-"]`)).toHaveCount(0);

      const completedActivity = page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed`);
      await expect(completedActivity).toHaveCount(1);
      await expect(completedActivity.locator('.memda-live-activity-row')).toHaveCount(2);
      await expect(completedActivity).toContainText('Memda');
      await expect(completedActivity).toContainText('read_file');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-tool-group`)).toHaveCount(0);

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (sessionId) {
        await page.evaluate((id) => {
          window._ctmState?.ws?.send(JSON.stringify({ type: 'kill', id }));
        }, sessionId).catch(() => {});
      }
      if (stub?.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  test('browser input reaches CTM and a Memda SSE response renders back into the session', async ({ page }) => {
    test.setTimeout(90000);

    const { port } = getServerInfo();
    const stub = startStubMemda(port + 1);
    let sessionId = null;

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      const prompt = 'Add /health and verify tests from the UI';
      await page.locator(`#memda-session-${sessionId} .memda-input`).fill(prompt);
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');

      const upstream = await stub.chatRequestSeen;
      expect(stub.calls).toHaveLength(1);
      expect(upstream.headers.authorization || '').toMatch(/^Bearer\s+\S+/);
      expect(upstream.body).toMatchObject({
        message: prompt,
        channel: 'ctm-session',
        model: 'fake-realistic-model',
        provider: 'fake',
        modelPinned: false,
        allowProviderFallback: true,
        cwd: SESSION_CWD,
      });
      expect(upstream.body.context).toMatchObject({
        ctmSessionId: sessionId,
        projectPath: SESSION_CWD,
      });

      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText(prompt);
      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Implemented the health route');
      await page.evaluate(() => {
        window.__memdaCopiedText = '';
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (text) => { window.__memdaCopiedText = text; },
          },
        });
      });
      await page.evaluate((id) => {
        const root = document.querySelector(`#memda-messages-${id}`);
        const block = Array.from(root?.querySelectorAll('.memda-copy-block') || [])
          .find((candidate) => candidate.querySelector('pre')?.textContent?.includes('def bubble_sort(arr):'));
        const btn = block?.querySelector('.memda-copy-btn');
        if (!btn) throw new Error('copy button missing for Python block');
        btn.click();
      }, sessionId);
      await expect.poll(() => page.evaluate((session) => {
        const root = document.querySelector(`#memda-messages-${session}`);
        const block = Array.from(root?.querySelectorAll('.memda-copy-block') || [])
          .find((candidate) => candidate.querySelector('pre')?.textContent?.includes('def bubble_sort(arr):'));
        return block?.querySelector('.memda-copy-btn')?.textContent || '';
      }, sessionId)).toBe('Copied');
      await expect.poll(() => page.evaluate(() => window.__memdaCopiedText)).toContain('def bubble_sort(arr):');
      await expect.poll(() => page.evaluate(() => window.__memdaCopiedText)).toContain('return arr');
      const completedActivity = page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed`);
      await expect(completedActivity).toHaveCount(1);
      await expect(completedActivity).toContainText('read_file');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-tool-status.error`)).toHaveCount(0);
      await expect(page.locator(`#memda-session-${sessionId} .memda-input`)).toBeEnabled();
      await expect.poll(async () => page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        return s?.memdaState?.messageCount || 0;
      }, sessionId)).toBe(3);

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (sessionId) {
        await page.evaluate((id) => {
          window._ctmState?.ws?.send(JSON.stringify({ type: 'kill', id }));
        }, sessionId).catch(() => {});
      }
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  // A sent prompt must render EXACTLY ONCE both live and after the product's own
  // reload/history path, and two submissions with IDENTICAL text must both survive a reload.
  // The outbox/durable-row reconcile is keyed on server-issued ids (clientMessageId /
  // durableTurnId), never on prompt text, so a same-text second send must not collapse into one.
  test('a prompt renders once before and after a reload, and identical-text sends stay two rows', async ({ page }) => {
    test.setTimeout(90000);

    const { port } = getServerInfo();
    const stub = startStubMemda(port + 1);
    let sessionId = null;

    const userRowCount = () => page.evaluate((id) => {
      const ws = window.MemdaSession && window.MemdaSession.getState(id);
      return (ws && Array.isArray(ws.messages) ? ws.messages : [])
        .filter((message) => message && message.role === 'user').length;
    }, sessionId);

    const sendPrompt = async (text) => {
      await page.locator(`#memda-session-${sessionId} .memda-input`).fill(text);
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');
    };

    const reloadAndWait = async (label) => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);
      await waitForMemdaHistoryReady(page, sessionId, label);
    };

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      sessionId = created.id;
      const root = page.locator(`#memda-session-${sessionId}`);

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      const prompt = 'Ghost-row check: one prompt, one row';
      await sendPrompt(prompt);
      await expect.poll(() => stub.calls.length).toBe(1);
      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Implemented the health route');

      // Live: exactly one user row, drawn once.
      await expect.poll(userRowCount).toBe(1);
      await expect(root.locator('.memda-turn-prompt')).toHaveCount(1);

      // After the product's reload/history path: still exactly one.
      await reloadAndWait('first reload');
      await expect.poll(userRowCount).toBe(1);
      await expect(root.locator('.memda-turn-prompt')).toHaveCount(1);
      await expect(root.locator('.memda-turn-prompt')).toContainText(prompt);

      // Second submission with the SAME text: its own clientMessageId + durableTurnId, so it
      // must survive as a second row.
      await sendPrompt(prompt);
      await expect.poll(() => stub.calls.length).toBe(2);
      await expect.poll(userRowCount).toBe(2);
      await expect(root.locator('.memda-turn-prompt')).toHaveCount(2);

      await reloadAndWait('second reload');
      await expect.poll(userRowCount).toBe(2);
      await expect(root.locator('.memda-turn-prompt')).toHaveCount(2);

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (sessionId) {
        await page.evaluate((id) => {
          window._ctmState?.ws?.send(JSON.stringify({ type: 'kill', id }));
        }, sessionId).catch(() => {});
      }
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  test('runtime workbar exposes active and recent Memda task state', async ({ page }) => {
    test.setTimeout(60000);

    let sessionId = null;

    await ensureFakeMemdaServer();
    try {
      await openCTM(page);
      const created = await createMemdaSession(page);
      sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      await page.locator(`#memda-session-${sessionId} .memda-input`).fill('Run a managed runtime work test');
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');

      // The runtime bar is rendered into the session's inline workbar slot;
      // the legacy standalone slot is intentionally emptied and hidden.
      const workbar = page.locator(`#memda-session-${sessionId} .memda-workbar`);
      await expect(workbar).toBeVisible();
      await expect(workbar).toContainText('WORK');
      // This fixture creates a plain cwd-bound session, not a worktree,
      // container, or sandbox. Do not mislabel metadata-only runtime tracking
      // as execution isolation.
      await expect(workbar).not.toContainText('isolated');
      await expect(workbar).toContainText('Manage');

      await workbar.getByRole('button', { name: 'Manage' }).click();
      await expect(workbar.locator('.memda-work-drawer')).toBeVisible();
      await expect(workbar.locator('.memda-work-drawer')).toContainText('Runtime work');
      await expect(workbar.locator('.memda-work-drawer')).toContainText('Check worktree status');
      await expect(workbar.locator('.memda-work-drawer')).toContainText('metadata only');

      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Fake Memda render-test response after managed work.');
      await expect(workbar).toContainText('recent');

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (sessionId) {
        await page.evaluate((id) => {
          window._ctmState?.ws?.send(JSON.stringify({ type: 'kill', id }));
        }, sessionId).catch(() => {});
      }
      await stopFakeMemdaServer().catch(() => {});
    }
  });

  test('weather prompts in Memda coding preflight browser location before chat', async ({ page }) => {
    test.setTimeout(60000);

    await page.addInitScript(() => {
      window.localStorage.setItem('memda.location.enabled', '1');
      Object.defineProperty(navigator, 'geolocation', {
        configurable: true,
        value: {
          getCurrentPosition(success) {
            success({
              timestamp: Date.now(),
              coords: {
                latitude: 43.6532,
                longitude: -79.3832,
                accuracy: 1200,
              },
            });
          },
        },
      });
    });

    const { port } = getServerInfo();
    const stub = startStubMemda(port + 1);

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      const sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      const prompt = 'what is the weather today?';
      await page.locator(`#memda-session-${sessionId} .memda-input`).fill(prompt);
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');

      const upstream = await stub.chatRequestSeen;
      const locationPost = stub.locationCalls.find((call) => call.method === 'POST' && call.path === '/api/memda/location');
      expect(locationPost).toBeTruthy();
      expect(locationPost.body).toMatchObject({
        source: 'browser_geolocation',
        precision: 'coarse',
      });
      expect(locationPost.body.lat).toBeCloseTo(43.6532, 4);
      expect(locationPost.body.lon).toBeCloseTo(-79.3832, 4);
      expect(stub.events.indexOf('location-post')).toBeGreaterThanOrEqual(0);
      expect(stub.events.indexOf('chat')).toBeGreaterThan(stub.events.indexOf('location-post'));
      expect(upstream.body.message).toBe(prompt);

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  test('queue builder sends manual items through the Memda session transport', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startStubMemda(port + 1);
    const queueAttachmentUploads = await installQueueAttachmentRoutes(page);
    await page.route('**/api/queue-draft/**', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ status: 200, json: { mode: 'manual', items: [] } });
        return;
      }
      await route.fulfill({ status: 200, json: { ok: true } });
    });

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      const sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      await page.locator('#topbar-queue-btn').click();
      await expect(page.locator('#queue-panel')).toBeVisible();
      await expect(page.locator('#qp-count')).toContainText('0 items');

      const prompt = 'queued Memda prompt from Queue Builder';
      await page.locator('#qp-inline-input').click();
      await page.keyboard.type(prompt);
      await page.locator('#qp-inline-input').evaluate((el, bytes) => {
        const file = new File([
          Uint8Array.from(bytes),
        ], 'queue-paste.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, Array.from(TINY_PNG));
      await expect(page.locator('#qp-inline-image-previews')).toContainText('[Image #1]');
      await expect(page.locator('#qp-inline-input')).toHaveValue(`${prompt} [Image #1]`);
      await expect.poll(() => queueAttachmentUploads.length).toBe(1);
      await expect(page.locator('#qp-inline-image-previews')).not.toContainText('Uploading');
      expect(await page.evaluate(() => ({
        sharedModuleLoaded: !!window.TerminalQueueAttachments,
        status: qpInlineImages[0]?.status,
        label: qpInlineImages[0]?.label,
        hasLegacyStatus: Object.prototype.hasOwnProperty.call(qpInlineImages[0] || {}, 'uploadStatus'),
      }))).toEqual({
        sharedModuleLoaded: true,
        status: 'ready',
        label: '[Image #1]',
        hasLegacyStatus: false,
      });
      expect(queueAttachmentUploads[0]).toEqual(expect.objectContaining({
        kind: 'image',
        bytes: TINY_PNG.length,
      }));
      await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
      await expect(page.locator('#qp-items-list .qp-item')).toHaveCount(1);
      await expect(page.locator('#qp-items-list .qp-item')).toContainText('[Image #1]');

      const sendButton = page.locator('#qp-send-btn');
      await expect(sendButton).toBeEnabled();
      // Sending activates the target session and changes the location hash. The
      // transport assertion below is the completion contract; do not make the
      // click wait on an unrelated hash-navigation watcher.
      await sendButton.dispatchEvent('click');
      const upstream = await stub.chatRequestSeen;

      const expectedPrompt = `${prompt} [Image #1]`;
      expect(upstream.body).toMatchObject({
        message: expectedPrompt,
        channel: 'ctm-session',
        model: 'fake-realistic-model',
        provider: 'fake',
      });
      expect(upstream.body.message).not.toContain('/tmp/queue-paste-test.png');
      expect(upstream.body.attachments).toHaveLength(1);
      expect(upstream.body.attachments[0]).toMatchObject({
        type: 'image',
        label: '[Image #1]',
      });
      expect(upstream.body.attachments[0].name).toMatch(/\.png$/);
      expect(upstream.body.attachments[0].data).toMatch(/^data:image\/png;base64,/);
      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText(expectedPrompt);
      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Implemented the health route');

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });



  test('queue builder reconciles stale Memda draft statuses from the durable queue on load', async ({ page }) => {
    test.setTimeout(60000);

    let sessionId = null;
    const staleItems = [
      {
        id: 'stale-image',
        type: 'inline',
        promptId: null,
        title: '[Image #1] fix the alignment',
        text: '[Image #1] fix the alignment',
        images: [],
        status: 'sending',
        statusUpdatedAt: 2000,
      },
      {
        id: 'stale-continue',
        type: 'inline',
        promptId: null,
        title: 'continue',
        text: 'continue',
        images: [],
        status: 'queued',
        statusUpdatedAt: 2000,
      },
    ];
    let savedDraft = null;
    await page.route('**/api/queue-draft/**', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ status: 200, json: { mode: 'manual', items: staleItems } });
        return;
      }
      savedDraft = route.request().postDataJSON();
      await route.fulfill({ status: 200, json: { ok: true } });
    });
    // The session is a real one the server lists. This test used to fabricate a client-only
    // session object: the next non-restoring `sessions` frame (onSessionsList drops every id the
    // server does not know) deleted it mid-load, cleared the queue panel's selection and abandoned
    // the draft load before it ever asked the durable queue -- 0 "sent" rows (measured:
    // injecting one such frame right after the fabrication reproduced it deterministically; other
    // tests' session exits send that frame at random times, red in 1 of 4 file runs).
    // Earlier cases can stop the shared fake Memda service. Own it through this
    // real session's lifetime, then release its port for the next controlled stub.
    await ensureFakeMemdaServer();
    try {
      await openCTM(page);
      const created = await createMemdaSession(page);
      sessionId = created.id;
      await page.route(`**/api/queues/${sessionId}`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessionId,
            mode: 'manual',
            status: 'done',
            currentIndex: 1,
            items: staleItems.map((item) => ({ ...item, status: 'sent' })),
            idleTimeoutMs: 10000,
            revision: 9,
            updatedAt: 3000,
            waitingCode: '',
            waitingReason: '',
            waitingMessage: '',
          }),
        });
      });
      await page.evaluate((id) => {
        const panel = document.getElementById('queue-panel');
        if (panel && getComputedStyle(panel).display === 'none' && typeof toggleQueuePanel === 'function') toggleQueuePanel();
        if (typeof refreshQpSessionList === 'function') refreshQpSessionList({ preferActive: true });
        const sel = document.getElementById('qp-session-select');
        if (sel) sel.value = id;
        if (typeof loadQpDraftForSession === 'function') loadQpDraftForSession(id);
      }, sessionId);

      await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(2);
      await expect(page.locator('#qp-send-btn')).toHaveText('Send Queue');
      await expect.poll(() => savedDraft && savedDraft.items && savedDraft.items.map((item) => item.status))
        .toEqual(['sent', 'sent']);
    } finally {
      if (sessionId) {
        await page.evaluate((id) => {
          window._ctmState?.ws?.send(JSON.stringify({ type: 'kill', id }));
        }, sessionId).catch(() => {});
      }
      await stopFakeMemdaServer();
    }
  });

  test('queue builder shows Memda busy-turn items as queued until dispatch', async ({ page }) => {
    test.setTimeout(90000);

    const { port } = getServerInfo();
    const stub = startControlledToolMemda(port + 1);
    let sessionId = null;
    await page.route('**/api/queue-draft/**', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ status: 200, json: { mode: 'manual', items: [] } });
        return;
      }
      await route.fulfill({ status: 200, json: { ok: true } });
    });

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      sessionId = created.id;

      await page.locator(`#memda-session-${sessionId} .memda-input`).fill('start a long Memda turn');
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');
      await stub.chatRequestSeen;
      await expect.poll(() => stub.calls.length).toBe(1);

      await page.locator('#topbar-queue-btn').click();
      await expect(page.locator('#queue-panel')).toBeVisible();
      // The panel's own "draft loaded" state: Add is refused (with a warning toast) while the
      // session's queue draft is still loading, and that load now spends several identity-check
      // round trips (auth/me + instance manifest) before it settles.
      await expect(page.locator('#qp-count')).toContainText('0 items');
      const queuedPrompt = 'queued while Memda is busy';
      await page.locator('#qp-inline-input').fill(queuedPrompt);
      await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
      await expect(page.locator('#qp-items-list .qp-item')).toHaveCount(1);

      await page.locator('#qp-send-btn').click();
      await expect(page.locator('#qp-items-list .qp-item')).toHaveAttribute('data-qp-status', 'queued');
      await expect(page.locator('#qp-send-btn')).toHaveText('Send Next');
      await expect(page.locator(`#memda-queue-preview-${sessionId} .memda-queue-status`)).toBeVisible();
      await expect(page.locator(`#memda-queue-preview-${sessionId}`)).toContainText(queuedPrompt);
      await expect.poll(() => stub.calls.length).toBe(1);

      stub.releaseFinal();
      await expect.poll(() => stub.calls.map((call) => call.body.message))
        .toEqual(['start a long Memda turn', queuedPrompt]);
      await expect(page.locator('#qp-items-list .qp-item')).toHaveAttribute('data-qp-status', 'sent');

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (sessionId) {
        await page.evaluate((id) => {
          window._ctmState?.ws?.send(JSON.stringify({ type: 'kill', id }));
        }, sessionId).catch(() => {});
      }
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  test('queue builder shows pasted images immediately while upload is pending', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startStubMemda(port + 1);
    let releaseUpload;
    let resolveUploadStarted;
    const uploadStarted = new Promise((resolve) => { resolveUploadStarted = resolve; });
    await page.route('**/api/mobile/attachments/upload**', async (route) => {
      await new Promise((release) => {
        releaseUpload = release;
        resolveUploadStarted();
      });
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 7331,
          filename: 'queue-optimistic.png',
          path: '/tmp/queue-optimistic.png',
          kind: 'image',
        }),
      });
    });
    await page.route('**/api/images/file/queue-optimistic.png**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    });
    await page.route('**/api/queue-draft/**', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ status: 200, json: { mode: 'manual', items: [] } });
        return;
      }
      await route.fulfill({ status: 200, json: { ok: true } });
    });

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      const sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      await page.locator('#topbar-queue-btn').click();
      await expect(page.locator('#queue-panel')).toBeVisible();
      // The panel's own "draft loaded" state: Add is refused (with a warning toast) while the
      // session's queue draft is still loading, and that load now spends several identity-check
      // round trips (auth/me + instance manifest) before it settles.
      await expect(page.locator('#qp-count')).toContainText('0 items');

      const prompt = 'queued optimistic image prompt';
      await page.locator('#qp-inline-input').click();
      await page.keyboard.type(prompt);
      await page.locator('#qp-inline-input').evaluate((el) => {
        const file = new File([
          Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
        ], 'queue-optimistic-source.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });

      await expect(page.locator('#qp-inline-input')).toHaveValue(`${prompt} [Image #1]`);
      await expect(page.locator('#qp-inline-image-previews')).toContainText('Uploading');
      await uploadStarted;
      expect(await page.evaluate(() => ({
        status: qpInlineImages[0]?.status,
        label: qpInlineImages[0]?.label,
        providerOrder: qpInlineImages[0]?.providerOrder,
        hasLegacyError: Object.prototype.hasOwnProperty.call(qpInlineImages[0] || {}, 'uploadError'),
      }))).toEqual({
        status: 'uploading',
        label: '[Image #1]',
        providerOrder: 1,
        hasLegacyError: false,
      });

      await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
      await expect(page.locator('#qp-items-list .qp-item')).toContainText('1 uploading');
      await expect(page.locator('#qp-send-btn')).toBeDisabled();
      await expect(page.locator('#qp-send-wrap')).toHaveAttribute('title', '[Image #1] is still uploading. Wait for it to finish before sending.');

      releaseUpload();
      await expect(page.locator('#qp-items-list .qp-item')).not.toContainText('uploading');
      await expect(page.locator('#qp-send-btn')).toBeEnabled();
      expect(await page.evaluate(() => qpItems[0]?.images[0]?.status)).toBe('ready');

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  test('queue builder auto mode advances Memda items after each response', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startStubMemda(port + 1);
    let sessionId = null;

    try {
      await stub.ready;
      // BEFORE openCTM(page), so the fetch wrapper is in place before any page script runs and
      // the private scope's captured raw fetch (desktop-auth-bootstrap.js:170/:951) is this wrapper.
      await page.addInitScript(installQpFetchTrace);
      await openCTM(page);
      await installQueueDraftTracer(page);
      const created = await createMemdaSession(page);
      sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      await page.locator('#topbar-queue-btn').click();
      await expect(page.locator('#queue-panel')).toBeVisible();
      // The panel's own "draft loaded" state: Add is refused (with a warning toast) while the
      // session's queue draft is still loading, and that load now spends several identity-check
      // round trips (auth/me + instance manifest) before it settles. The state is read AFTER
      // the wait fails (the old message was built before the wait started, i.e. from the pre-wait
      // snapshot), so a failure names the step that never settled. No timeout or expected value
      // changes.
      try {
        await expect(page.locator('#qp-count')).toContainText('0 items');
      } catch (err) {
        throw new Error(`${await queuePanelStateMessage(page, 'Queue panel never reached "0 items"')}\n${err instanceof Error ? err.message : String(err)}`);
      }
      await page.locator('#qp-mode-btn').click();
      await expect(page.locator('#qp-mode-btn')).toHaveText('Auto');

      const prompts = ['first queued Memda auto prompt', 'second queued Memda auto prompt'];
      for (let index = 0; index < prompts.length; index += 1) {
        const prompt = prompts[index];
        await page.locator('#qp-inline-input').click();
        await page.keyboard.type(prompt);
        await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
        try {
          await expect(page.locator('#qp-items-list .qp-item')).toHaveCount(index + 1);
        } catch (err) {
          throw new Error(`${await queuePanelStateMessage(page, `Auto-mode prompt ${index + 1} not rendered as a queue item`)}\n${err instanceof Error ? err.message : String(err)}`);
        }
        await expect(page.locator('#qp-inline-input')).toHaveValue('');
      }

      const sendButton = page.locator('#qp-send-btn');
      await expect(sendButton).toBeEnabled();
      await sendButton.dispatchEvent('click');
      await expect.poll(() => stub.calls.map(call => call.body.message)).toEqual(prompts);
      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText(prompts[0]);
      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText(prompts[1]);
      await expect.poll(() => page.evaluate((session) => {
        const ws = window.MemdaSession && window.MemdaSession.getState(session);
        return ws && ws.queueState && ws.queueState.status || '';
      }, sessionId)).toBe('done');
      await expect.poll(() => page.evaluate((session) => {
        const ws = window.MemdaSession && window.MemdaSession.getState(session);
        return !!(ws && ws.isGenerating);
      }, sessionId)).toBe(false);

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (sessionId) {
        await page.evaluate((id) => {
          window._ctmState?.ws?.send(JSON.stringify({ type: 'kill', id }));
        }, sessionId).catch(() => {});
      }
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  test('persists completed live activity after the final response', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startControlledToolMemda(port + 1);

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      const sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      await page.locator(`#memda-session-${sessionId} .memda-input`).fill('Run tools and summarize');
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');
      await stub.chatRequestSeen;

      const liveActivity = page.locator(`#memda-messages-${sessionId} .memda-live-activity`);
      await expect(liveActivity).toHaveCount(1);
      await expect(liveActivity.locator('.agent-step-group')).toHaveCount(1);
      await expect(liveActivity.locator('.agent-step-card')).toHaveCount(1);
      await expect(liveActivity.locator('.memda-live-activity-row')).toHaveCount(1);
      await expect(liveActivity.locator('.memda-activity-reasoning-body')).toHaveCount(1);
      await expect(liveActivity.locator('.memda-activity-narration-body')).toHaveCount(0);
      await expect(liveActivity).toContainText('run_shell');
      await expect(liveActivity).toContainText('Reasoning');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-tool-card[id^="memda-tc-"]`)).toHaveCount(0);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-thinking`)).toHaveCount(0);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-focus`)).toContainText('Reasoning');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-focus`)).toContainText('Done thinking');

      stub.releaseFinal();
      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Here is the final answer after tool activity.');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-thinking`)).toHaveCount(0);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-tool-card[id^="memda-tc-"]`)).toHaveCount(0);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity`)).toHaveCount(1);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed`)).toHaveCount(1);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed .memda-live-activity-row`)).toHaveCount(1);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed`)).toContainText('run_shell');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed`)).toContainText('Reasoning');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-tool-group`)).toHaveCount(0);

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      stub.releaseFinal();
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  test('restores an open live turn after reload without regressing to first-event waiting', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startControlledToolMemda(port + 1);
    let sessionId = null;

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      await page.locator(`#memda-session-${sessionId} .memda-input`).fill('Run tools and keep the open context');
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');
      await stub.chatRequestSeen;
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity`)).toContainText('run_shell');

      await page.reload({ waitUntil: 'domcontentloaded' });
      const root = page.locator(`#memda-session-${sessionId}`);
      const reloadedActivity = root.locator('.memda-live-activity');
      await expect(reloadedActivity).toHaveCount(1);
      await expect(reloadedActivity.locator('.agent-step-card')).toHaveCount(1);
      await expect(reloadedActivity.locator('.memda-live-activity-row')).toHaveCount(1);
      await expect(reloadedActivity).toContainText('run_shell');
      await expect(reloadedActivity).toContainText('Reasoning');
      const reloadedFocus = root.locator('.memda-live-focus');
      await expect(reloadedFocus).toContainText('Reasoning');
      await expect(reloadedFocus).toContainText('Done thinking');
      await expect(reloadedFocus).not.toContainText('Current action');
      await expect(reloadedFocus).not.toContainText('Waiting for the first model event');
    } finally {
      if (sessionId) {
        await page.evaluate((id) => {
          window._ctmState?.ws?.send(JSON.stringify({ type: 'kill', id }));
        }, sessionId).catch(() => {});
      }
      if (stub.server) await new Promise((resolve) => stub.server.close(resolve));
    }
  });

  test('a mid-turn history re-request after a socket reconnect keeps one prompt and one live activity card', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startControlledToolMemda(port + 1);
    let sessionId = null;

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      sessionId = created.id;
      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      await page.locator(`#memda-session-${sessionId} .memda-input`).fill('Run tools and keep the open context');
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');
      await stub.chatRequestSeen;
      const root = page.locator(`#memda-session-${sessionId}`);
      await expect(root.locator('#memda-live-activity-' + sessionId)).toContainText('run_shell');

      // Close the page's socket; it reconnects and the tab re-requests its history while the turn runs.
      let historyFrames = 0;
      page.on('websocket', (socket) => socket.on('framereceived', (frame) => {
        if (/"type":"memda-history"/.test(String(frame.payload))) historyFrames += 1;
      }));
      await page.evaluate(() => { window._ctmState.ws.close(); });
      await expect.poll(() => historyFrames).toBeGreaterThan(0);

      await expect(root.locator('.memda-turn-prompt')).toHaveCount(1);
      await expect(root.locator('#memda-live-activity-' + sessionId)).toHaveCount(1);
      await expect(root.locator('#memda-live-activity-' + sessionId)).toContainText('run_shell');
      await expect(root).not.toContainText('No response recorded');
    } finally {
      if (sessionId) {
        await page.evaluate((id) => {
          window._ctmState?.ws?.send(JSON.stringify({ type: 'kill', id }));
        }, sessionId).catch(() => {});
      }
      if (stub.server) await new Promise((resolve) => stub.server.close(resolve));
    }
  });

  test('legacy orphan permission approval expires without creating a synthetic user turn', async ({ page }) => {
    test.setTimeout(90000);

    const { port } = getServerInfo();
    const stub = startOrphanPermissionMemda(port + 1);

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      const sessionId = created.id;
      const root = page.locator(`#memda-session-${sessionId}`);

      await root.locator('.memda-input').fill('Verify the shell script');
      await root.locator('.memda-input').press('Enter');
      await expect.poll(() => stub.calls.length).toBe(1);
      await expect(root).toContainText('The syntax check is waiting for approval.');
      await expect.poll(() => page.evaluate((id) => {
        const ws = window.MemdaSession && window.MemdaSession.getState(id);
        return !!(ws && ws.isGenerating);
      }, sessionId)).toBe(false);
      const originTurnId = 'provider-turn-orphan-1';

      // Rehydrate the permission card after its original run has ended. This is
      // the production orphan shape: the card survives in history, but Memda's
      // in-memory pending Promise no longer exists.
      await page.evaluate(({ id, permId, command, originTurnId }) => {
        window.MemdaSession.handleProgress({
          id,
          event: {
            type: 'permission_request', permId, toolCallId: 'orphan-tool-1',
            permissionContextId: 'orphan-context-1', turnId: originTurnId,
            tool: 'run_shell', command, input: { command }, reason: 'Requires approval',
          },
        });
        document.querySelector(`#memda-session-${id} .memda-perm-card [data-decision="allow_always_project"]`).click();
      }, { id: sessionId, permId: stub.permId, command: stub.command, originTurnId });
      await expect.poll(() => stub.permissionReplies.length).toBe(1);
      expect(stub.permissionReplies[0].turnId).toBe(originTurnId);
      expect(stub.permissionReplies[0].toolCallId).toBe('orphan-tool-1');
      expect(stub.permissionReplies[0].permissionContextId).toBe('orphan-context-1');

      // A conversation/history push can rebuild the whole Web surface in the
      // same task as the terminal permission acknowledgement. The terminal
      // outcome is authoritative UI state, so that rebuild must not erase it.
      // Force the ordering that was intermittent in the browser trace:
      // acknowledged -> full session render -> assertion.
      await page.evaluate((id) => window.MemdaSession.renderSession(id), sessionId);
      await expect(root.locator(`#memda-perm-${stub.permId}`)).toHaveClass(/perm-expired/);
      expect(stub.calls).toHaveLength(1);

      const renderedUserRows = await page.evaluate((id) => {
        const ws = window.MemdaSession.getState(id);
        return (ws && Array.isArray(ws.messages) ? ws.messages : [])
          .filter((message) => message && message.role === 'user')
          .map((message) => ({
            uuid: message.uuid || '',
            historyRowUuid: message.historyRowUuid || '',
            content: message.content || '',
            timestamp: message.timestamp || 0,
            historyIndex: message.historyIndex,
            orderKey: message.orderKey || '',
          }));
      }, sessionId);
      expect(renderedUserRows).toHaveLength(1);

      await expect(root.locator('.memda-turn-prompt')).toHaveCount(1);
      await expect(root.locator('.memda-turn-prompt')).toContainText('Verify the shell script');
      await expect(root.locator('.memda-turn-prompt')).not.toContainText('I approved running');

      await page.evaluate((id) => window.MemdaSession.requestHistory(id, { force: true }), sessionId);
      await expect.poll(() => root.locator('.memda-turn-prompt').count()).toBe(1);
      await expect(root.locator('.memda-turn-prompt')).not.toContainText('I approved running');
    } finally {
      if (stub.server) await new Promise((resolve) => stub.server.close(resolve));
    }
  });

  test('reasoning contract keeps skill activity neutral and preserves raw reload parity', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startSkillLoadedMemda(port + 1);

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      const sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      await page.locator(`#memda-session-${sessionId} .memda-input`).fill('$demo-skill verify skill visibility');
      await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');
      await stub.chatRequestSeen;

      const liveActivity = page.locator(`#memda-messages-${sessionId} .memda-live-activity`);
      await expect(liveActivity).toHaveCount(1);
      await expect(liveActivity.locator('.agent-step-card')).toHaveCount(1);
      await expect(liveActivity.locator('.memda-live-activity-row')).toHaveCount(1);
      // Reasoning lives in the turn's thinking disclosure, not in the activity card.
      await expect(page.locator(`#memda-messages-${sessionId} .memda-turn-thinking-body > .memda-reasoning-block`)).toContainText('Verify the requested skill contract.');
      await expect(liveActivity).not.toContainText('Reasoning summary');
      await expect(liveActivity).toContainText('skill');
      await expect(liveActivity).toContainText('demo-skill');
      await expect(liveActivity.locator('.memda-live-activity-row.error')).toHaveCount(0);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-tool-card[id^="memda-tc-"]`)).toHaveCount(0);

      stub.releaseFinal();
      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Skill audit complete.');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-thinking`)).toHaveCount(0);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-tool-card[id^="memda-tc-"]`)).toHaveCount(0);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity`)).toHaveCount(1);
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed`)).toHaveCount(1);
      // Before the durable reasoning row is served (v2 history is text-only) the block stays live, outside the disclosure.
      await expect(page.locator(`#memda-messages-${sessionId} .memda-reasoning-block`)).toContainText('Verify the requested skill contract.');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed`)).not.toContainText('Reasoning summary');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed`)).toContainText('skill');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-live-activity.completed`)).toContainText('demo-skill');

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Skill audit complete.');
      // After reload the durable reasoning row renders inside the turn's thinking disclosure.
      await expect(page.locator(`#memda-messages-${sessionId} .memda-turn-thinking-body`)).toContainText('Verify the requested skill contract.');
      await expect(page.locator(`#memda-messages-${sessionId} .memda-turn-thinking`)).not.toContainText('Reasoning summary');

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  test('reasoning contract ignores empty progress events instead of rendering horizontal rails', async ({ page }) => {
    test.setTimeout(60000);

    await installMemdaHistoryAdmission(page);
    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);

    await page.waitForFunction((id) => {
      return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
    }, sessionId);
    // Record who adds/removes `.memda-turn` / `.memda-live-activity` / `.memda-turn-response-meta`
    // (and under which parent they mount) from before the first turn exists, so a later failure names
    // the statement that removed them. Records only.
    await installMemdaDomWitness(page);
    // Initial-history barrier (see waitForMemdaHistoryReady): the authoritative `memda-history`
    // replace clears `ws.messages` / `ws._currentAssistant` — the wipe that removed the synthetic
    // turn's live row in the recorded flake — so the session's history must be applied, with nothing
    // queued to replace it again, before any client-only handleUser/handleProgress event is injected.
    const historyState = await waitForMemdaHistoryReady(page, sessionId,
      `the session's initial memda-history must be applied for ${sessionId} before any client-only handleUser/handleProgress event`);
    expect(historyState.ready,
      `the memda-history state must be ready for ${sessionId} before any synthetic event; state=${boundedJson(historyState)}`).toBe(true);
    await page.evaluate((id) => {
      // Match the durable producer: turn-start notification precedes its optional
      // user echo. The subsequent forced history reply must preserve this live turn.
      window.MemdaSession.handleTranscriptAppend({ id, recordType: 'user' });
      window.MemdaSession.handleUser({
        id,
        content: 'Live progress prompt',
        timestamp: Date.now(),
        messageUuid: 'reasoning-contract-live-user',
      });
    }, sessionId);

    const waitingEvent = createWaitingForModelEvent({ reasoningEffort: 'medium' });
    await installMemdaEventTypeRecorder(page);
    await page.evaluate(({ id, event }) => {
      window.MemdaSession.handleProgress({
        id,
        event,
      });
    }, { id: sessionId, event: waitingEvent });

    await expect(
      root.locator('.memda-live-focus'),
      await memdaEventTypesMessage(page, 'live focus lost the first-model-event label'),
    ).toContainText('Waiting for the first model event');

    await page.evaluate((id) => {
      window.MemdaSession.handleProgress({ id, event: { type: 'tool_call', id: 'empty-1' } });
    }, sessionId);
    await expect(
      root.locator('.memda-live-focus'),
      await memdaEventTypesMessage(page, 'live focus lost the first-model-event label'),
    ).toContainText('Waiting for the first model event');

    await page.evaluate((id) => {
      window.MemdaSession.handleProgress({ id, event: { type: 'tool_result', id: 'empty-1' } });
    }, sessionId);

    await expect(root.locator('.memda-turn-response-meta').last()).toContainText('1 response');
    await expect(root.locator('.memda-turn-empty')).toHaveCount(0);
    await expect(root.locator('.memda-thinking')).toHaveCount(0);
    // The bare count waited 60 s and then said only "expected 1, received 0"; the same count is
    // asserted here, but the failure message carries the DOM/witness state that names the removal.
    await expectMemdaDomState(page, sessionId, { panelsCount: 1 },
      'the live activity panel must be mounted in the turn (count 1) after an empty tool_result');
    await expect(root.locator('.memda-live-activity')).toHaveCount(1);
    await expect(root.locator('.agent-step-card')).toHaveCount(0);
    await expect(root.locator('.memda-live-activity-row')).toHaveCount(0);
    await expect(
      root.locator('.memda-live-focus'),
      await memdaEventTypesMessage(page, 'live focus lost the first-model-event label'),
    ).toContainText('Waiting for the first model event');
    await expect(root.locator('.memda-live-activity')).not.toContainText('Reasoning');
    await expect(root.locator('.memda-live-activity')).not.toContainText('Thought');
    await expect(root.locator('.memda-tool-card[id^="memda-tc-"]')).toHaveCount(0);

    await page.evaluate((id) => {
      window.MemdaSession.handleProgress({
        id,
        event: { type: 'reasoning_delta', data: { text: '', redacted: true } },
      });
    }, sessionId);
    await expect(root.locator('.memda-live-focus')).toContainText('Reasoning was redacted by the provider');
    await expect(root.locator('.memda-thinking')).toHaveCount(0);

    await page.evaluate((id) => {
      window.MemdaSession.handleProgress({
        id,
        event: {
          type: 'reasoning_delta',
          messageId: 'reasoning-message-1',
          sectionId: 'reasoning-section-1',
          visibility: 'raw',
          data: {
            text: 'Checking the event contract before editing.',
            visibility: 'raw',
            messageId: 'reasoning-message-1',
            sectionId: 'reasoning-section-1',
          },
        },
      });
      window.MemdaSession.handleProgress({
        id,
        event: {
          type: 'tool_call',
          id: 'shell-1',
          tool: 'run_shell',
          args: { command: 'git status --short' },
        },
      });
      window.MemdaSession.handleProgress({
        id,
        event: {
          type: 'tool_call',
          id: 'shell-1',
          tool: 'run_shell',
          summary: 'Running run_shell',
          args: { command: 'git status --short' },
        },
      });
    }, sessionId);

    // Same expectations as before (panel count 1, meta text), but a failure now names the DOM
    // state and the witness removal record instead of "element(s) not found".
    // Force the late accepted history replacement seen in the failing trace; do not
    // depend on a real server response happening to land inside the assertion window.
    await page.evaluate((id) => {
      window.__admitMemdaHistory({ id, messages: [], total: 0, offset: 0, hasMore: false });
    }, sessionId);
    await expectMemdaDomState(page, sessionId, { panelsCount: 1 },
      'the live activity panel must be mounted in the turn (count 1) after the run_shell tool_call');
    await expectMemdaDomState(page, sessionId, { lastMetaText: expect.stringContaining('1 step') },
      'the turn response meta must exist and report the run_shell step');
    await expect(root.locator('.memda-live-activity')).toHaveCount(1);
    await expect(root.locator('.memda-turn-response-meta').last()).toContainText('1 step');
    await expect(root.locator('.memda-turn-response-meta').last()).not.toContainText('No response yet');
    await expect(root.locator('.memda-turn-empty')).toHaveCount(0);
    await expect(root.locator('.memda-live-activity-row')).toHaveCount(1);
    await expect(root.locator('.memda-live-focus')).toContainText('Current action');
    await expect(root.locator('.memda-live-focus')).toContainText('run_shell');
    await expect(root.locator('.memda-live-focus')).not.toContainText('Waiting for the first model event');
    await expect(root.locator('.memda-live-activity')).toContainText('run_shell');
    await expect(root.locator('.memda-live-activity')).toContainText('git status --short');
    await expect(root.locator('.memda-turn-thinking-body > .memda-reasoning-block')).toContainText('Checking the event contract before editing.');
    await expect(root.locator('.memda-tool-card[id^="memda-tc-"]')).toHaveCount(0);

    await page.evaluate((id) => {
      window.MemdaSession.handleProgress({ id, event: { type: 'cancelled' } });
    }, sessionId);

    await expect(root.locator('.memda-thinking')).toHaveCount(0);
    await expect(root.locator('.memda-live-activity')).toHaveCount(1);
    await expect(root.locator('.memda-live-activity.completed.stopped')).toHaveCount(1);
    await expect(root.locator('.memda-live-activity')).toContainText('Stopped before a final response.');
    await expect(root.locator('.memda-live-activity-row')).toHaveCount(1);
    await expect(root.locator('.memda-live-activity-row.interrupted')).toHaveCount(1);
    await expect(root.locator('.memda-turn-response-meta').last()).toContainText('1 step');
    await expect(root.locator('.memda-turn-response-meta').last()).not.toContainText('No response yet');
    await expect(root.locator('.memda-turn-empty')).toHaveCount(0);

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });

  test('renders database-imported narration, reasoning, and coalesced diagnostics truthfully', async ({ page }) => {
    test.setTimeout(90000);

    const { port, dataDir } = getServerInfo();
    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);
    const journalPath = path.join(dataDir, 'sessions', `memda-${sessionId}.jsonl`);
    const base = Date.now();
    const rows = [
      { type: 'user', uuid: 'narration-user', timestamp: new Date(base).toISOString(), content: 'Complete the delivery and report the result.' },
      { type: 'memda_part', partType: 'reasoning', uuid: 'reasoning-1', parentUuid: 'narration-user', timestamp: new Date(base + 100).toISOString(), data: { messageId: 'reasoning-message', text: 'Check the destination before sending.' } },
      { type: 'memda_part', partType: 'text', uuid: 'note-short', parentUuid: 'narration-user', timestamp: new Date(base + 200).toISOString(), data: { messageId: 'note-short-message', text: 'I will verify the destination first.' } },
      { type: 'tool_call', id: 'delivery-tool', tool: 'read_file', timestamp: new Date(base + 300).toISOString(), args: { file_path: 'delivery.json' } },
      { type: 'tool_result', id: 'delivery-tool', tool: 'read_file', timestamp: new Date(base + 400).toISOString(), result: 'ok' },
      { type: 'memda_part', partType: 'text', uuid: 'note-long', parentUuid: 'narration-user', timestamp: new Date(base + 500).toISOString(), data: { messageId: 'note-long-message', text: 'Sent to the requested DM. The delivery was verified against Slack, including the target channel, timestamp, and returned message identifier. The durable confirmation now matches the requested destination and the provider response.' } },
      { type: 'memda_part', partType: 'runtime_event', timestamp: new Date(base + 600).toISOString(), data: { type: 'tool_failed', data: { name: 'read_skill_file', error: 'fixture permission denied' } } },
      { type: 'memda_part', partType: 'runtime_event', timestamp: new Date(base + 700).toISOString(), data: { type: 'tool_failed', data: { name: 'read_skill_file', error: 'fixture permission denied' } } },
      { type: 'assistant', uuid: 'narration-final', parentUuid: 'narration-user', timestamp: new Date(base + 800).toISOString(), content: 'Done. Delivery verified.' },
    ];
    fs.appendFileSync(journalPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

    await expect.poll(async () => {
      const response = await page.request.get(`http://127.0.0.1:${port}/api/session/messages?id=${encodeURIComponent(sessionId)}&nocache=1`);
      if (!response.ok()) return false;
      const payload = await response.json();
      const messages = Array.isArray(payload) ? payload : (payload.messages || []);
      return messages.some((message) => message.text === 'Done. Delivery verified.');
    }).toBe(true);

    const importedResponse = await page.request.get(`http://127.0.0.1:${port}/api/session/messages?id=${encodeURIComponent(sessionId)}&nocache=1`);
    const importedPayload = await importedResponse.json();
    const importedMessages = Array.isArray(importedPayload) ? importedPayload : (importedPayload.messages || []);
    expect(importedMessages).toContainEqual(expect.objectContaining({ text: 'Done. Delivery verified.' }));
    // The v2 lane is text-only by design: the prompt, reasoning and answer-text rows round-trip; tool
    // calls and runtime diagnostics are not stored rows.
    const kindsOf = (messages) => messages.map((message) => message.kind);
    const expectedKinds = ['user_prompt', 'assistant_reasoning', 'assistant_final', 'assistant_final', 'assistant_final'];
    expect(kindsOf(importedMessages)).toEqual(expectedKinds);
    expect(importedMessages[0]).toMatchObject({ role: 'user', text: 'Complete the delivery and report the result.' });
    expect(importedMessages[1]).toMatchObject({ text: 'Check the destination before sending.' });
    expect(importedMessages.some((message) => message.runtimeDiagnostic === true)).toBe(false);

    const compactResponse = await page.request.get(`http://127.0.0.1:${port}/api/session/messages?id=${encodeURIComponent(sessionId)}&mode=turns&offset=0&limit=50&compact=conversation&nocache=1`);
    expect(compactResponse.ok()).toBe(true);
    const compactPayload = await compactResponse.json();
    expect(kindsOf(compactPayload.messages)).toEqual(expectedKinds);

    await page.evaluate((id) => window.MemdaSession.requestHistory(id, 'narration-fixture-imported', {
      force: true,
      noCache: true,
    }), sessionId);
    await expect(root).toContainText('Sent to the requested DM');
    await expect(root).toContainText('delivery was verified against Slack');
    await expect(root.locator('.memda-turn-response-meta').last()).toContainText('3 answers');
    await expect(root).toContainText('Check the destination before sending.');
    await expect(root).toContainText('Done. Delivery verified.');

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });

  test('keeps progress narration collapsed away from the final answer', async ({ page }) => {
    test.setTimeout(60000);

    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);

    await page.waitForFunction((id) => {
      return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
    }, sessionId);

    await page.evaluate((id) => {
      window.MemdaSession._injectHistoryForTest({
        id,
        messages: [
          {
            role: 'user',
            content: 'Fix the session summary.',
            timestamp: Date.now() - 1000,
          },
          {
            role: 'assistant',
            content: 'I will start by checking the runtime code.\nLet me inspect the rendering path.\n\nFixed / Done\n- The final answer is now concise.\n\nValidation\n- Rendered the transcript.',
            timestamp: Date.now(),
            metadata: { activityLogged: true },
            toolCalls: [{
              id: 'shell-final-summary-1',
              name: 'run_shell',
              status: 'done',
              args: { command: 'npm test' },
              output: 'ok',
            }],
          },
        ],
      });
    }, sessionId);
    await root.locator('.memda-turn-responses').last().evaluate((node) => { node.open = true; });

    // Change 3: the synthesized "Final summary missing" card no longer
    // renders at the top of a completed turn — the answer + collapsed
    // Activity card (asserted elsewhere) carry the turn's history instead.
    const assistant = root.locator('.memda-turn-answer').last();
    const mainBody = assistant.locator('.memda-msg-body').first();
    await expect(mainBody).toContainText('Fixed / Done');
    await expect(mainBody).toContainText('The final answer is now concise.');
    await expect(mainBody).not.toContainText('I will start by checking the runtime code.');
    await expect(assistant.locator('.memda-final-answer-card .memda-answer-card-time')).toHaveCount(1);
    await expect(assistant.locator('.memda-final-narration > summary')).toContainText('Collapsed');
    await assistant.locator('.memda-final-narration').evaluate((node) => { node.open = true; });
    await expect(assistant.locator('.memda-final-narration-body')).toContainText('I will start by checking the runtime code.');
    await expect(root.locator('.memda-tool-group')).toHaveCount(0);

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });

  test('legacy Memda work narration is not rendered as the primary final answer', async ({ page }) => {
    test.setTimeout(60000);

    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);

    await page.waitForFunction((id) => {
      return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
    }, sessionId);

    await page.evaluate((id) => {
      const ts = new Date(2026, 6, 3, 9, 42).toISOString();
      window.MemdaSession._injectHistoryForTest({
        id,
        messages: [
          {
            role: 'user',
            content: 'The client has responded to the questions. Update the page.',
            timestamp: ts,
          },
          {
            role: 'assistant',
            content: [
              "I need to find the client's responses to the questions. Let me first understand the current state.",
              'The user says they responded to the questions. I need to find the answers.',
              '',
              'Bio/About:',
              '- Bio: Sample biography text.',
              '',
              'Artwork corrections:',
              '- Sample item is the latest addition this week.',
            ].join('\n'),
            timestamp: ts,
          },
        ],
      });
    }, sessionId);
    await root.locator('.memda-turn-responses').last().evaluate((node) => { node.open = true; });

    // Change 3: no synthesized "Final summary missing" card at the turn top.
    const assistant = root.locator('.memda-turn-answer').last();
    await expect(assistant.locator('.memda-final-answer-card')).toContainText('Bio/About');
    await expect(assistant.locator('.memda-final-answer-card')).toContainText('Artwork corrections');
    await expect(assistant.locator('.memda-final-answer-card')).not.toContainText('I need to find the client');
    await expect(assistant.locator('.memda-final-narration > summary')).toContainText('Collapsed');
    await assistant.locator('.memda-final-narration').evaluate((node) => { node.open = true; });
    await expect(assistant.locator('.memda-final-narration-body')).toContainText('I need to find the client');
    await expect(assistant.locator('.memda-answer-card-time')).toHaveCount(2);
    await expect.poll(() => assistant.locator('.memda-answer-card-time').first().textContent()).not.toBe('');

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });

  test('server-projected Memda turns drive final answer separation', async ({ page }) => {
    test.setTimeout(60000);

    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);

    await page.waitForFunction((id) => {
      return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
    }, sessionId);

    await page.evaluate((id) => {
      const ts = new Date(2026, 6, 3, 10, 2).toISOString();
      window.MemdaSession._injectHistoryForTest({
        id,
        messages: [
          { id: 'server-projected-u1', role: 'user', content: 'Separate this response.', timestamp: ts },
          {
            id: 'server-projected-a1',
            role: 'assistant',
            content: 'I will inspect the code first.\nActual final answer from the server projection.',
            timestamp: ts,
          },
        ],
        memdaTurnProjectionVersion: 1,
        memdaTurns: [{
          version: 1,
          kind: 'prompt',
          promptIndex: 0,
          prompt: { messageIndex: 0, messageKey: 'id:server-projected-u1', id: 'server-projected-u1', role: 'user', timestamp: ts },
          responses: [{
            messageIndex: 1,
            messageKey: 'id:server-projected-a1',
            id: 'server-projected-a1',
            role: 'assistant',
            timestamp: ts,
            parts: {
              answer: 'Actual final answer from the server projection.',
              narration: 'I will inspect the code first.',
              rawOnly: false,
              hasActivityEvidence: false,
              needsSummaryState: true,
              hasCodingSummary: false,
              summaryMissingReason: 'agent_work_narration_without_coding_summary',
            },
          }],
          activity: { state: 'none', messageIndexes: [], stepCount: 0, sawThinking: false, diagnostics: [] },
          summary: {
            state: 'missing',
            messageIndex: 1,
            messageKey: 'id:server-projected-a1',
            timestamp: ts,
            missingReason: 'agent_work_narration_without_coding_summary',
          },
          answer: {
            state: 'present',
            messageIndex: 1,
            messageKey: 'id:server-projected-a1',
            timestamp: ts,
            text: 'Actual final answer from the server projection.',
            rawOnly: false,
          },
          rawNarration: {
            state: 'present',
            messageIndex: 1,
            messageKey: 'id:server-projected-a1',
            timestamp: ts,
            text: 'I will inspect the code first.',
          },
          diagnostics: [{ code: 'summary_missing', messageIndex: 1, reason: 'agent_work_narration_without_coding_summary' }],
        }],
      });
    }, sessionId);
    await root.locator('.memda-turn-responses').last().evaluate((node) => { node.open = true; });

    // Change 3: no synthesized "Final summary missing" card at the turn top.
    const assistant = root.locator('.memda-turn-answer').last();
    await expect(assistant.locator('.memda-final-answer-card')).toContainText('Actual final answer from the server projection.');
    await expect(assistant.locator('.memda-final-answer-card')).not.toContainText('No clean final-answer text');
    await expect(assistant.locator('.memda-final-answer-card')).not.toContainText('I will inspect the code first.');
    await assistant.locator('.memda-final-narration').evaluate((node) => { node.open = true; });
    await expect(assistant.locator('.memda-final-narration-body')).toContainText('I will inspect the code first.');

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });

  // Change 3: the Conversation view no longer renders a synthesized "Final
  // summary" card — the coding_summary facts (changed-file count, cwd) fold
  // into the collapsed-by-default Activity card's header/footer instead, and
  // the Final answer is the turn's one visible result.
  test('structured coding summaries fold into the collapsed Activity card, not a synthesized summary card', async ({ page }) => {
    test.setTimeout(60000);

    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);

    await page.waitForFunction((id) => {
      return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
    }, sessionId);

    await page.evaluate((id) => {
      const ts = new Date(2026, 6, 3, 10, 15).toISOString();
      window.MemdaSession._injectHistoryForTest({
        id,
        messages: [
          { role: 'user', content: 'Create the page.', timestamp: ts },
          {
            role: 'assistant',
            content: 'Fixed / Done\\n- Created the page.\\n\\nValidation\\n- Browser check passed.',
            timestamp: ts,
            metadata: {
              codingSummary: {
                status: 'completed_with_changes',
                reason: 'changed_verified',
                verified: true,
                cwd: '/tmp/example-project',
                changedFiles: [{ path: 'index.html', abs: '/tmp/example-project/index.html' }],
                previewUrls: ['http://127.0.0.1:4321/'],
              },
            },
          },
        ],
      });
    }, sessionId);
    await root.locator('.memda-turn-responses').last().evaluate((node) => { node.open = true; });

    const assistant = root.locator('.memda-turn-answer').last();
    await expect(assistant.locator('.memda-final-summary-card')).toHaveCount(0);
    await expect(assistant.locator('.memda-summary-missing-card')).toHaveCount(0);
    await expect(assistant.locator('.memda-final-answer-card')).toContainText('Browser check passed');

    // The turn's only durable evidence here is coding_summary (no recorded
    // toolCalls) — the Activity card must still surface the file-changed
    // fact + cwd rather than silently dropping it, and it starts collapsed.
    const activity = root.locator('.memda-turn').last().locator('.memda-live-activity.completed').last();
    await expect(activity.locator('.memda-live-activity-title')).toHaveText('0 steps · 1 file');
    await expect.poll(() => activity.evaluate((el) => el.open)).toBe(false);
    await expect(activity.locator('.memda-live-activity-footer')).toContainText('cwd: /tmp/example-project');

    await activity.evaluate((node) => { node.open = true; });
    await expect.poll(() => activity.evaluate((el) => el.open)).toBe(true);

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });

  test('tool activity rows expand to show full call payloads', async ({ page }) => {
    test.setTimeout(60000);

    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);
    const fakeProjectRoot = '/tmp/ctm-review-project';
    const longCommand = '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --disable-gpu --print-to-pdf=/tmp/sample-notes.pdf http://127.0.0.1:57842/sample-notes.html';

    await page.waitForFunction((id) => {
      return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
    }, sessionId);
    await page.waitForFunction((id) => {
      const session = window._ctmState.sessions.get(id);
      return !!session && session._memdaHistoryLoaded === true;
    }, sessionId);
    await page.evaluate((id) => {
      window.MemdaSession._setGeneratingForTest(id, true);
    }, sessionId);

    await page.evaluate(({ id, command, fakeProjectRoot }) => {
      window.MemdaSession.handleProgress({
        id,
        event: {
          type: 'tool_call',
          id: 'shell-long-1',
          tool: 'run_shell',
          args: { command, cwd: fakeProjectRoot },
          summary: 'Render a PDF from the HTML file',
        },
      });
    }, { id: sessionId, command: longCommand, fakeProjectRoot });

    const liveItem = root.locator('.memda-live-activity-item').first();
    await expect(liveItem.locator('.memda-live-activity-row')).toContainText('run_shell');
    await expect(liveItem.locator('.memda-live-activity-text')).toContainText('Google Chrome');
    const liveToolsInteraction = await page.evaluate(({ id, command, fakeProjectRoot }) => {
      const before = document.querySelector(`#memda-session-${id} .agent-step-tools`);
      window.MemdaSession.handleProgress({
        id,
        event: {
          type: 'tool_call',
          id: 'shell-long-1',
          tool: 'run_shell',
          args: { command, cwd: fakeProjectRoot },
          summary: 'Render a PDF from the HTML file',
        },
      });
      const after = document.querySelector(`#memda-session-${id} .agent-step-tools`);
      // A running/failed tool group renders already expanded (turn-step-model
      // opens it on data-run-status), so assert the expanded state idempotently
      // instead of toggling it with a click that would collapse it again.
      if (after) after.open = true;
      const detail = document.querySelector(`#memda-session-${id} .memda-tool-detail`);
      return {
        present: !!after,
        stable: !!before && before === after,
        open: !!after && after.open === true,
        detail: detail ? detail.textContent : '',
        copyButtons: document.querySelectorAll(`#memda-session-${id} .memda-live-activity-item .memda-copy-btn`).length,
      };
    }, { id: sessionId, command: longCommand, fakeProjectRoot });
    expect(liveToolsInteraction.present).toBe(true);
    expect(liveToolsInteraction.stable).toBe(true);
    expect(liveToolsInteraction.open).toBe(true);
    expect(liveToolsInteraction.detail).toContain('--print-to-pdf=/tmp/sample-notes.pdf');
    expect(liveToolsInteraction.detail).toContain('"cwd": "' + fakeProjectRoot + '"');
    expect(liveToolsInteraction.copyButtons).toBe(2);

    await page.evaluate(({ id, command, fakeProjectRoot }) => {
      window.MemdaSession._setGeneratingForTest(id, false);
      window.MemdaSession._injectHistoryForTest({
        id,
        messages: [
          {
            role: 'user',
            content: 'Render the current HTML file as a PDF.',
            timestamp: Date.now() - 1,
          },
          {
            role: 'assistant',
            content: 'PDF generation failed before the answer was produced.',
            timestamp: Date.now(),
            toolCalls: [{
              id: 'shell-long-1',
              name: 'run_shell',
              status: 'error',
              args: { command, cwd: fakeProjectRoot },
              summary: 'Render a PDF from the HTML file',
              output: 'Error: Chrome exited before writing the PDF',
            }],
          },
        ],
      });
    }, { id: sessionId, command: longCommand, fakeProjectRoot });

    const completedActivity = root.locator('.memda-live-activity.completed').first();
    await expect(completedActivity).toContainText('1 step');
    await expect(completedActivity).toContainText('run_shell');
    // Change 3: the completed Activity card is collapsed by default — expand
    // the panel itself before its nested per-step <details> can be visible.
    await completedActivity.evaluate((node) => { node.open = true; });
    const completedTools = completedActivity.locator('.agent-step-tools').first();
    await completedTools.evaluate((node) => { node.open = true; });
    await expect(completedTools).toHaveAttribute('open', '');
    const completedItem = completedActivity.locator('.memda-live-activity-item').first();
    await completedItem.evaluate((node) => { node.open = true; });
    await expect(completedItem.locator('.memda-tool-detail')).toBeVisible();
    await expect(completedItem.locator('.memda-tool-detail')).toContainText('--print-to-pdf=/tmp/sample-notes.pdf');
    await expect(completedItem.locator('.memda-tool-detail')).toContainText('Chrome exited before writing the PDF');
    await expect(root.locator('.memda-tool-group')).toHaveCount(0);

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });

  test('exact UX prompt removes model separator rails and completes', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startSeparatorAuditMemda(port + 1);
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ux-prompt-site-'));

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page, { cwd: projectDir });
      const sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);
      await page.waitForFunction((id) => {
        const s = window._ctmState.sessions.get(id);
        return !!s && s._memdaHistoryRequested === true;
      }, sessionId);

      await page.evaluate((id) => {
        window.MemdaSession._injectHistoryForTest({
          id,
          messages: [
            { role: 'user', content: '$demo-skill prior UX review' },
            {
              role: 'assistant',
              content: [
                'Previous UX audit summary.',
                '',
                '---',
                '',
                '# Critical Issues',
                '',
                'The heading should carry the section break without visible rails.',
                '',
                '< | | DSML | | tool_calls>',
                '< | | DSML | | invoke name="run_shell">',
                '< | | DSML | | parameter name="command" string="true">echo should-not-render</ | | DSML | | parameter>',
                '</ | | DSML | | invoke>',
                '</ | | DSML | | tool_calls>',
                '',
                '---',
                '',
                '## Implementing Fixes Now',
              ].join('\n'),
              model: 'fake-realistic-model',
              toolCalls: [{ name: 'run_shell', status: 'done', summary: 'Completed shell' }],
            },
          ],
        });
      }, sessionId);

      const root = page.locator(`#memda-session-${sessionId}`);
      // The activity component owns the context, so its compact title does not
      // repeat the word "Activity" inside the Activity card.
      await expect(root.locator('.memda-live-activity-title').first()).toHaveText('1 step');
      await expect(root.locator('.memda-msg-body hr')).toHaveCount(0);
      await expect(root).not.toContainText('DSML');
      await expect(root).not.toContainText('should-not-render');

      const prompt = '$demo-skill $ux-designer $web-dev-ux the settings layout is cramped. Test yourself using $browser-test and tidy the spacing';
      await root.locator('.memda-input').fill(prompt);
      await root.locator('.memda-input').press('Enter');

      const upstream = await stub.chatRequestSeen;
      expect(upstream.body.message).toBe(prompt);
      await expect(root.locator('.memda-live-activity:not(.completed)')).toHaveCount(1);
      await expect(root.locator('.memda-thinking')).toHaveCount(0);
      await expect(root.locator('.memda-msg-body hr')).toHaveCount(0);

      stub.releaseFinal();
      await expect(root).toContainText('Completed UX changes and verified the page.');
      await expect(root).toContainText('The exact prompt completed cleanly.');
      await expect(root.locator('.memda-thinking')).toHaveCount(0);
      await expect(root.locator('.memda-tool-card[id^="memda-tc-"]')).toHaveCount(0);
      await expect(root.locator('.memda-live-activity.completed')).toHaveCount(2);
      await expect(root.locator('.memda-live-activity:not(.completed)')).toHaveCount(0);
      await expect(root.locator('.memda-msg-body hr')).toHaveCount(0);
      await expect(root).not.toContainText('DSML');
      await expect(root).not.toContainText('should-not-render');
      expect(fs.existsSync(path.join(projectDir, 'site', 'index.html'))).toBe(true);
      expect(fs.readFileSync(path.join(projectDir, 'site', 'index.html'), 'utf8')).toContain('Generated UX Site');

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      stub.releaseFinal();
      stub.server?.closeAllConnections?.();
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test('exact UX prompt cancellation clears stale rails and live skill activity', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startCancellableSkillMemda(port + 1);

    try {
      await stub.ready;
      await openCTM(page);
      await page.evaluate(() => {
        window.__memdaHistoryEvents = 0;
        const api = window.MemdaSession;
        if (!api || typeof api.handleHistory !== 'function') return;
        if (api.handleHistory.__ctmHistoryProbe) return;
        const original = api.handleHistory;
        const wrapped = function(msg) {
          window.__memdaHistoryEvents = (window.__memdaHistoryEvents || 0) + 1;
          return original.call(this, msg);
        };
        wrapped.__ctmHistoryProbe = true;
        api.handleHistory = wrapped;
      });
      const created = await createMemdaSession(page);
      const sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);
      await page.waitForFunction((id) => {
        return !!(window.MemdaSession && window.MemdaSession.getState && window.MemdaSession.getState(id));
      }, sessionId);

      await page.evaluate((id) => {
        window.MemdaSession.handleResponse({
          id,
          content: [
            'Old rendered assistant content.',
            '',
            '---',
            '',
            '# Previous UX Audit',
          ].join('\n'),
          model: 'fake-realistic-model',
        });
      }, sessionId);
      const root = page.locator(`#memda-session-${sessionId}`);
      const seededAssistantBody = root.locator('.memda-turn-answer .memda-msg-body');
      await expect(seededAssistantBody).toContainText('Previous UX Audit');
      await expect(root.locator('.memda-msg-body hr')).toHaveCount(0);

      await page.evaluate((id) => {
        const body = document.querySelector(`#memda-messages-${id} .memda-turn-answer .memda-msg-body`);
        if (!body) throw new Error('seeded assistant message body not found');
        body.insertAdjacentHTML('beforeend', '<hr><hr><hr>');
      }, sessionId);
      await expect(root.locator('.memda-msg-body hr')).toHaveCount(3);

      const prompt = '$demo-skill $ux-designer $web-dev-ux the landing page is plain. Review the site and improve its layout';
      await root.locator('.memda-input').fill(prompt);
      await root.locator('.memda-input').press('Enter');

      const upstream = await stub.chatRequestSeen;
      expect(upstream.body.message).toBe(prompt);
      await expect(root.locator('.memda-live-activity')).toHaveCount(1);
      await expect(root.locator('.memda-live-activity-row')).toHaveCount(3);
      await expect(root.locator('.memda-live-activity')).toContainText('demo-skill');
      await expect(root.locator('.memda-live-activity')).toContainText('ux-designer');
      await expect(root.locator('.memda-live-activity')).toContainText('web-dev-ux');
      await expect(root.locator('.memda-live-activity')).not.toContainText('Reasoning');
      await expect(root.locator('.memda-tool-card[id^="memda-tc-"]')).toHaveCount(0);
      await expect(root.locator('.memda-thinking')).toHaveCount(0);
      await expect(root.locator('.memda-msg-body hr')).toHaveCount(0);

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'memda-cancel', id }));
      }, sessionId);
      await stub.connectionClosed;
      await expect(root.locator('.memda-thinking')).toHaveCount(0);
      await expect(root.locator('.memda-tool-card[id^="memda-tc-"]')).toHaveCount(0);
      await expect(root.locator('.memda-live-activity')).toHaveCount(1);
      await expect(root.locator('.memda-live-activity.completed.stopped')).toHaveCount(1);
      await expect(root.locator('.memda-live-activity')).toContainText('You stopped this run');
      await expect(root.locator('.memda-live-activity')).toContainText('Nothing is running now.');
      await expect(root.locator('.memda-live-activity-row')).toHaveCount(3);
      await expect(root.locator('.memda-msg-body hr')).toHaveCount(0);
      await expect(root).not.toContainText('AI provider timed out');
      await expect(root).not.toContainText('provider did not answer');
      await expect.poll(() => page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        return !!s?.memdaState?.isGenerating;
      }, sessionId)).toBe(false);

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      stub.server?.closeAllConnections?.();
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });

  test('pasted session images reach the Memda chat API as attachments', async ({ page }) => {
    test.setTimeout(60000);

    const { port } = getServerInfo();
    const stub = startStubMemda(port + 1);

    try {
      await stub.ready;
      await openCTM(page);
      const created = await createMemdaSession(page);
      const sessionId = created.id;

      await page.waitForFunction((id) => {
        return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
      }, sessionId);

      const input = page.locator(`#memda-session-${sessionId} .memda-input`);
      await input.evaluate((el, bytes) => {
        const file = new File([
          Uint8Array.from(bytes),
        ], 'session-paste.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, Array.from(TINY_PNG));
      await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(1);
      // The composer deliberately refuses to SEND while a pasted image is still compressing:
      // `hasPendingAttachments` makes the send button disabled and Enter a no-op with the toast
      // 'Image still compressing — one moment…' (public/js/memda-session.js:8126-8132),
      // exactly so a fast Enter cannot fire the text without its image. A pending
      // attachment renders the `--pending` chip; the ready one is the plain thumb with an <img>.
      // Wait for that real state instead of pressing Enter inside the compression window: inside the
      // window no upstream call is ever made, so `chatRequestSeen` never resolves (the host-load
      // dependent hang this test was failing with).
      await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb img`)).toHaveCount(1);

      await input.fill('Use this screenshot in the coding task');
      await input.press('Enter');

      const upstream = await stub.chatRequestSeen;
      expect(upstream.body.message).toContain('[Image #1]');
      expect(upstream.body.message).not.toContain('/tmp/');
      expect(upstream.body.attachments).toHaveLength(1);
      expect(upstream.body.attachments[0].type).toBe('image');
      expect(upstream.body.attachments[0].name).toMatch(/^[a-f0-9]{64}\.png$/);
      expect(upstream.body.attachments[0].data).toMatch(/^data:image\/png;base64,/);

      await page.evaluate((id) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }, sessionId);
    } finally {
      // Same teardown as the sibling tests in this file: destroy keep-alive sockets first, or
      // `close()` waits on connections CTM still holds and the stub keeps the pair's Memda port
      // bound, which makes the file-level `ensureFakeMemdaServer()` afterAll fail (dev-server.js:1044).
      stub.server?.closeAllConnections?.();
      if (stub.server) {
        await new Promise((resolve) => stub.server.close(resolve));
      }
    }
  });
});

test.describe('turn card geometry', () => {
  // Shared helper: seed jsonl rows for a Memda session, wait for the
  // import to land in the messages API, then force a client re-render —
  // the same sequence as "renders database-imported narration..." above.
  // `matcher` is either an exact string (legacy callers) or a predicate
  // `(text) => boolean` — an exact `message.text === codeAnswer` check never
  // matches a code-block answer because the server normalises trailing
  // whitespace, so a substring predicate is passed instead.
  async function seedAndRender(page, sessionId, matcher, rows) {
    const { port, dataDir } = getServerInfo();
    const journalPath = path.join(dataDir, 'sessions', `memda-${sessionId}.jsonl`);
    fs.appendFileSync(journalPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const matchFn = typeof matcher === 'function' ? matcher : (text) => text === matcher;

    await expect.poll(async () => {
      const response = await page.request.get(`http://127.0.0.1:${port}/api/session/messages?id=${encodeURIComponent(sessionId)}&nocache=1`);
      if (!response.ok()) return false;
      const payload = await response.json();
      const messages = Array.isArray(payload) ? payload : (payload.messages || []);
      return messages.some((message) => matchFn(String(message.text || '')));
    }).toBe(true);

    await page.evaluate((id) => window.MemdaSession.requestHistory(id, 'turn-card-geometry-fixture', {
      force: true,
      noCache: true,
    }), sessionId);
  }

  // Evidence: fetch the served wire shape once and report which lane served the
  // page (v2 rows carry `kind`; the rich/legacy-fold lane does not) plus a compact
  // [{role, kind, text}] list for the report.
  async function fetchWireShape(page, sessionId) {
    const { port } = getServerInfo();
    const response = await page.request.get(`http://127.0.0.1:${port}/api/session/messages?id=${encodeURIComponent(sessionId)}&nocache=1`);
    const payload = await response.json();
    const messages = Array.isArray(payload) ? payload : (payload.messages || []);
    const isV2Lane = messages.some((message) => !!message.kind);
    const shape = messages.map((message) => ({ role: message.role, kind: message.kind || null, text: String(message.text || '').slice(0, 40) }));
    return { isV2Lane, shape, sourceAuthority: payload.sourceAuthority || null };
  }

  test('answer card, prompt bubble, and column centring at 1440px and 1024px', async ({ page }) => {
    test.setTimeout(90000);

    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);
    const base = Date.now();
    const answerText = 'The delivery completed successfully and the destination confirmed the receipt for you.';
    const reasoningText = 'Check the destination before answering.';
    const rows = [
      { type: 'user', uuid: 'geom-user', timestamp: new Date(base).toISOString(), content: 'Confirm the delivery status.' },
      { type: 'memda_part', partType: 'reasoning', uuid: 'geom-reasoning-1', parentUuid: 'geom-user', timestamp: new Date(base + 100).toISOString(), data: { messageId: 'geom-reasoning-message', text: reasoningText } },
      { type: 'assistant', uuid: 'geom-final', parentUuid: 'geom-user', timestamp: new Date(base + 200).toISOString(), content: answerText },
    ];
    await seedAndRender(page, sessionId, answerText, rows);

    // Evidence: which lane served the page, plus the served wire shape for the report.
    const wireShape = await fetchWireShape(page, sessionId);

    // Diagnostic: dump the CLIENT's own in-memory message list (post-websocket-shaper,
    // post-isConversationGraphMessage-filter) so the report can show the wire shape (HTTP)
    // next to the client shape (websocket) — this is exactly the seam the fix repairs.
    const clientShape = await page.evaluate((id) => {
      var ws = window._ctmState && window._ctmState.sessions && window._ctmState.sessions.get(id);
      var list = (ws && ws.messages) || [];
      return list.map(function(m) {
        return {
          role: m.role,
          kind: m.kind || (m.metadata && m.metadata.kind) || null,
          uuid: !!m.uuid,
          turnId: (m.metadata && m.metadata.turnId) || null,
          text: String(m.text != null ? m.text : (m.content || '')).slice(0, 40),
        };
      });
    }, sessionId);
    test.info().annotations.push({ type: 'client-shape', description: JSON.stringify(clientShape) });

    const card = root.locator('.memda-final-answer-card').first();
    await expect(card).toBeVisible();

    // (the real bug, corrected): the Thinking disclosure lives INSIDE the
    // "Final answer" card by design — one card, header -> Thinking -> answer
    // body. The bug was never a second card; it's that the reasoning text must never
    // leak into the ANSWER BODY, and the card's own .memda-turn-thinking must host it.
    await expect(card.locator('.memda-final-answer-body', { hasText: reasoningText })).toHaveCount(0);
    await expect(root.locator('.memda-final-answer-card', { hasText: reasoningText })).toHaveCount(1);
    if (wireShape.isV2Lane) {
      const thinking = card.locator('.memda-turn-thinking');
      await expect(thinking).toHaveCount(1);
      await expect(thinking.locator('.memda-turn-thinking-label').first()).toHaveText(/^(Thinking|Thought for )/);
      await expect(thinking.first()).toContainText(reasoningText);
    } else {
      // Rich/legacy-fold lane: reasoning renders as a bare
      // .memda-reasoning-block node via the pre-existing buildThinkingFragment path.
      await expect(root.locator('.memda-reasoning-block')).not.toHaveCount(0);
      await expect(root.locator('.memda-reasoning-block').first()).toContainText(reasoningText);
    }

    async function measure() {
      const header = card.locator('.memda-answer-card-header').first();
      const bodyParagraph = card.locator('.memda-final-answer-body p').first();
      const promptMsg = root.locator('.memda-turn-prompt .memda-msg').first();
      const promptFallback = root.locator('.memda-turn-prompt').first();
      const hasPromptMsg = (await promptMsg.count()) > 0;
      const promptBubble = hasPromptMsg ? promptMsg : promptFallback;
      const responseBody = root.locator('.memda-turn-response-body').first();

      const [headerBox, bodyBox, cardBox, promptBox, responseBodyBox] = await Promise.all([
        header.boundingBox(),
        bodyParagraph.boundingBox(),
        card.boundingBox(),
        promptBubble.boundingBox(),
        responseBody.boundingBox(),
      ]);

      const container = await root.locator('.memda-turn').first().evaluateHandle((turnEl) => {
        let el = turnEl.parentElement;
        while (el && el !== document.body) {
          const style = window.getComputedStyle(el);
          if (style.overflowY === 'auto' || style.overflowY === 'scroll') return el;
          el = el.parentElement;
        }
        return turnEl.parentElement;
      });
      const containerBox = await container.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return {
          left: rect.left,
          right: rect.right,
          width: rect.width,
          paddingLeft: parseFloat(style.paddingLeft) || 0,
          paddingRight: parseFloat(style.paddingRight) || 0,
        };
      });
      const turnBox = await root.locator('.memda-turn').first().boundingBox();

      return { headerBox, bodyBox, cardBox, promptBox, responseBodyBox, containerBox, turnBox, usedPromptMsg: hasPromptMsg };
    }

    // 1440px viewport.
    await page.setViewportSize({ width: 1440, height: 900 });
    const m1440 = await measure();
    const headerLeftDiff1440 = Math.abs(m1440.bodyBox.x - m1440.headerBox.x);
    // The 51px "card width != prompt bubble width" delta is the intentional response-
    // thread indent (.memda-turn-responses { margin-left:40px; padding-left:10px;
    // border-left:1px }, memda-session.css:1287) — the card's real width partner is its own
    // .memda-turn-response-body, and the prompt/card LEFT edges are what should track the
    // turn column (prompt hugs it, the card sits exactly one thread-indent in).
    const cardResponseBodyWidthDiff1440 = Math.abs(m1440.cardBox.width - m1440.responseBodyBox.width);
    const promptTurnLeftDiff1440 = Math.abs(m1440.promptBox.x - m1440.turnBox.x);
    const cardTurnIndentDiff1440 = Math.abs(m1440.cardBox.x - (m1440.turnBox.x + 51));
    const leftGutter1440 = m1440.turnBox.x - m1440.containerBox.left - m1440.containerBox.paddingLeft;
    const rightGutter1440 = (m1440.containerBox.right - m1440.containerBox.paddingRight) - (m1440.turnBox.x + m1440.turnBox.width);
    const gutterDiff1440 = Math.abs(leftGutter1440 - rightGutter1440);
    const containerClientWidth1440 = m1440.containerBox.width - m1440.containerBox.paddingLeft - m1440.containerBox.paddingRight;
    const isNarrowerThanMeasure1440 = m1440.turnBox.width < containerClientWidth1440 - 2;

    expect(headerLeftDiff1440, `header/body left diff @1440: ${headerLeftDiff1440} (usedPromptMsg=${m1440.usedPromptMsg})`).toBeLessThanOrEqual(16);
    expect(cardResponseBodyWidthDiff1440, `card/responseBody width diff @1440: ${cardResponseBodyWidthDiff1440}`).toBeLessThanOrEqual(2);
    expect(promptTurnLeftDiff1440, `prompt/turn left diff @1440: ${promptTurnLeftDiff1440}`).toBeLessThanOrEqual(12);
    expect(cardTurnIndentDiff1440, `card left vs turn.left+51 diff @1440: ${cardTurnIndentDiff1440} (card.x=${m1440.cardBox.x}, turn.x=${m1440.turnBox.x})`).toBeLessThanOrEqual(14);
    if (isNarrowerThanMeasure1440) {
      expect(gutterDiff1440, `gutter diff @1440 (left=${leftGutter1440}, right=${rightGutter1440})`).toBeLessThanOrEqual(4);
    } else {
      expect(Math.abs(m1440.turnBox.width - containerClientWidth1440), `turn width vs container client width @1440 (turn=${m1440.turnBox.width}, container=${containerClientWidth1440})`).toBeLessThanOrEqual(2);
    }

    await page.screenshot({ path: test.info().outputPath('turn-card-1440.png'), fullPage: false });

    // 1024px viewport.
    await page.setViewportSize({ width: 1024, height: 800 });
    const m1024 = await measure();
    const headerLeftDiff1024 = Math.abs(m1024.bodyBox.x - m1024.headerBox.x);
    const cardResponseBodyWidthDiff1024 = Math.abs(m1024.cardBox.width - m1024.responseBodyBox.width);
    const promptTurnLeftDiff1024 = Math.abs(m1024.promptBox.x - m1024.turnBox.x);
    const cardTurnIndentDiff1024 = Math.abs(m1024.cardBox.x - (m1024.turnBox.x + 51));
    const leftGutter1024 = m1024.turnBox.x - m1024.containerBox.left - m1024.containerBox.paddingLeft;
    const rightGutter1024 = (m1024.containerBox.right - m1024.containerBox.paddingRight) - (m1024.turnBox.x + m1024.turnBox.width);
    const gutterDiff1024 = Math.abs(leftGutter1024 - rightGutter1024);
    const containerClientWidth1024 = m1024.containerBox.width - m1024.containerBox.paddingLeft - m1024.containerBox.paddingRight;
    const isNarrowerThanMeasure1024 = m1024.turnBox.width < containerClientWidth1024 - 2;

    expect(headerLeftDiff1024, `header/body left diff @1024: ${headerLeftDiff1024} (usedPromptMsg=${m1024.usedPromptMsg})`).toBeLessThanOrEqual(16);
    expect(cardResponseBodyWidthDiff1024, `card/responseBody width diff @1024: ${cardResponseBodyWidthDiff1024}`).toBeLessThanOrEqual(2);
    expect(promptTurnLeftDiff1024, `prompt/turn left diff @1024: ${promptTurnLeftDiff1024}`).toBeLessThanOrEqual(12);
    expect(cardTurnIndentDiff1024, `card left vs turn.left+51 diff @1024: ${cardTurnIndentDiff1024} (card.x=${m1024.cardBox.x}, turn.x=${m1024.turnBox.x})`).toBeLessThanOrEqual(14);
    if (isNarrowerThanMeasure1024) {
      expect(gutterDiff1024, `gutter diff @1024 (left=${leftGutter1024}, right=${rightGutter1024})`).toBeLessThanOrEqual(4);
    } else {
      expect(Math.abs(m1024.turnBox.width - containerClientWidth1024), `turn width vs container client width @1024 (turn=${m1024.turnBox.width}, container=${containerClientWidth1024})`).toBeLessThanOrEqual(2);
    }

    test.info().annotations.push({ type: 'wire-shape', description: JSON.stringify(wireShape) });

    await page.screenshot({ path: test.info().outputPath('turn-card-1024.png'), fullPage: false });

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });

  test('wide code block: horizontal scroll without widening the card', async ({ page }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 1440, height: 900 });

    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);
    const base = Date.now();
    const plainAnswer = 'Short answer without any code block in it at all.';
    const longLine = 'x'.repeat(200);
    const codeAnswer = `Here is the fix:\n\n\`\`\`js\nconst value = "${longLine}";\n\`\`\`\n`;
    const rows = [
      { type: 'user', uuid: 'wide-user-1', timestamp: new Date(base).toISOString(), content: 'Give me a short answer.' },
      { type: 'assistant', uuid: 'wide-final-1', parentUuid: 'wide-user-1', timestamp: new Date(base + 100).toISOString(), content: plainAnswer },
      { type: 'user', uuid: 'wide-user-2', timestamp: new Date(base + 200).toISOString(), content: 'Now show me the code fix.' },
      { type: 'assistant', uuid: 'wide-final-2', parentUuid: 'wide-user-2', timestamp: new Date(base + 300).toISOString(), content: codeAnswer },
    ];
    // Exact `message.text === codeAnswer` never matches — the server normalises
    // trailing whitespace on a code-block answer — so match on a stable substring instead.
    await seedAndRender(page, sessionId, (text) => text.includes('Here is the fix:'), rows);

    const cards = root.locator('.memda-final-answer-card');
    await expect(cards).toHaveCount(2);
    const plainCard = cards.nth(0);
    const codeCard = cards.nth(1);
    await expect(codeCard.locator('.memda-final-answer-body pre')).toHaveCount(1);

    const pre = codeCard.locator('.memda-final-answer-body pre').first();
    const scrollMetrics = await pre.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    expect(scrollMetrics.scrollWidth, `pre scrollWidth=${scrollMetrics.scrollWidth} clientWidth=${scrollMetrics.clientWidth}`).toBeGreaterThan(scrollMetrics.clientWidth);

    const [plainBox, codeBox] = await Promise.all([plainCard.boundingBox(), codeCard.boundingBox()]);
    const widthDiff = Math.abs(plainBox.width - codeBox.width);
    expect(widthDiff, `card width diff plain=${plainBox.width} code=${codeBox.width}`).toBeLessThanOrEqual(1);

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });

  test('text truth: no raw [Reasoning] label or redaction placeholder leaks to the DOM', async ({ page }) => {
    test.setTimeout(90000);

    await openCTM(page);
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);
    const base = Date.now();
    const reasoningText = 'Check the destination before sending the confirmation.';
    const finalText = 'Done. Delivery verified for the requested destination.';
    const rows = [
      { type: 'user', uuid: 'truth-user', timestamp: new Date(base).toISOString(), content: 'Complete the delivery and report the result.' },
      { type: 'memda_part', partType: 'reasoning', uuid: 'truth-reasoning-1', parentUuid: 'truth-user', timestamp: new Date(base + 100).toISOString(), data: { messageId: 'truth-reasoning-message', text: reasoningText } },
      { type: 'assistant', uuid: 'truth-final', parentUuid: 'truth-user', timestamp: new Date(base + 200).toISOString(), content: finalText },
    ];
    await seedAndRender(page, sessionId, finalText, rows);

    await expect(root).not.toContainText('[Reasoning]');
    await expect(root).not.toContainText('Reasoning redacted');
    await expect(root).toContainText(reasoningText);

    // (the real bug, corrected): the Thinking disclosure lives INSIDE the
    // "Final answer" card by design — one card total, reasoning text never in
    // the answer BODY, and the card's own .memda-turn-thinking hosts it.
    const wireShape = await fetchWireShape(page, sessionId);
    const finalCard = root.locator('.memda-final-answer-card', { hasText: reasoningText });
    await expect(root.locator('.memda-final-answer-body', { hasText: reasoningText })).toHaveCount(0);
    if (wireShape.isV2Lane) {
      await expect(finalCard).toHaveCount(1);
      const thinking = finalCard.locator('.memda-turn-thinking');
      await expect(thinking).toHaveCount(1);
      await expect(thinking.locator('.memda-turn-thinking-label').first()).toHaveText(/^(Thinking|Thought for )/);
      await expect(thinking.first()).toContainText(reasoningText);
    } else {
      await expect(root.locator('.memda-final-answer-card', { hasText: reasoningText })).toHaveCount(0);
      await expect(root.locator('.memda-reasoning-block')).not.toHaveCount(0);
      await expect(root.locator('.memda-reasoning-block').first()).toContainText(reasoningText);
    }
    test.info().annotations.push({ type: 'wire-shape', description: JSON.stringify(wireShape) });

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });
});
