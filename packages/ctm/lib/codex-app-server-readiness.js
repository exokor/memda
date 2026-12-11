'use strict';

// Codex app-server readiness adapter.
//
// CTM currently decides a resumed codex session is "ready for input" by screen-scraping the
// PTY with regexes and issuing 1-column SIGWINCH "nudges" to force a repaint. Codex also
// exposes a machine-readable alternative: `codex app-server` (JSON-RPC 2.0 over stdio), whose
// `thread/resume` method returns a `Thread` object carrying a `status` field
// (`idle` | `active` | `notLoaded` | `systemError`) and a `canAcceptDirectInput` flag.
//
// SPIKE FINDING (verified against an installed codex-cli binary and its source):
// The earlier assumption that a `thread/started` NOTIFICATION signals resume-readiness
// is WRONG for `thread/resume`. `thread/started` is emitted only by `thread/start` (creating a
// brand-new thread). Across real `thread/resume` calls against a large rollout, `thread/started`
// fired ZERO times. Readiness is instead carried
// synchronously in the JSON-RPC RESPONSE to the `thread/resume` REQUEST itself: by the time
// that response arrives, `thread.status` is already `{type:"idle"}` and
// `thread.canAcceptDirectInput` is already `true` — there is no further "loading" phase to
// wait out. A `thread/status/changed` notification with `status:{type:"idle"}` was also
// observed arriving slightly BEFORE the resume response in every run; it is accepted here
// too, as a (usually irrelevant, occasionally earlier) alternate ready source.
//
// Because this contradicts the doc's premise, this module reports the SOURCE it actually saw
// (`thread/resume` or `thread/status/changed`) rather than hardcoding `'thread/started'` as
// the doc's sketch implied — callers should not assume the string `'thread/started'` appears
// in practice.
//
// Timing: the `thread/resume` round trip reports readiness in the JSON-RPC response, far below
//   the bare-PTY baseline for an identical rollout. With `excludeTurns:true` (this module's
// default — see below) the response is also much smaller. This is not just a reliability win:
//   the wait users observe is TUI-rendering / ratatui-replay cost, not a fundamental
//   rollout-parsing cost — the app-server path pays a dramatically lower cost to know the same thing.
//
//   Caveat: `thread/resume.excludeTurns` requires opting into the `experimentalApi`
//   initialize capability (verified: without it, the server rejects the param with JSON-RPC
//   -32600 "requires experimentalApi capability"). This module requests that capability
//   whenever `excludeTurns` is enabled (the default).
//
// Flag: CTM_CODEX_APPSERVER_READINESS — shares ONE parser with server.js's
// approval-proxy gating via lib/codex-readiness-flag.js. Readiness probing runs for
// every mode except 'off' ('readiness', 'proxy-shadow', 'proxy-canary' all keep it on —
// the proxy modes are additive, not a replacement for readiness probing).
const { codexReadinessMode } = require('./codex-readiness-flag');
const APPSERVER_READINESS_ENABLED = codexReadinessMode(process.env) !== 'off';

const { spawn } = require('child_process');

const DEFAULT_TIMEOUT_MS = 180000;
// Small grace window to let a spawn-level failure (e.g. ENOENT because `codex` isn't on PATH,
// or an old CLI that doesn't understand `app-server`) surface before we commit to a real wait.
const SPAWN_FAILURE_GRACE_MS = 2000;

/**
 * @param {string} sessionId  the codex thread id (== rollout provider session id)
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]
 * @param {Function} [opts.spawnFn]      injectable for tests; defaults to child_process.spawn
 * @param {object}   [opts.env]          env for the spawned process; defaults to process.env
 * @param {boolean}  [opts.excludeTurns] when true, skip the (potentially huge) turns payload —
 *                                       we only need status/canAcceptDirectInput. Default true.
 * @returns {Promise<{ready:boolean, source:string, elapsedMs:number, detail?:string}>}
 */
async function awaitCodexThreadReady(sessionId, opts = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    spawnFn = spawn,
    env = process.env,
    excludeTurns = true,
  } = opts;

  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;

  if (!APPSERVER_READINESS_ENABLED) {
    return { ready: false, source: 'unsupported', elapsedMs: elapsed(), detail: 'CTM_CODEX_APPSERVER_READINESS=0' };
  }
  if (!sessionId || typeof sessionId !== 'string') {
    return { ready: false, source: 'error', elapsedMs: elapsed(), detail: 'sessionId required' };
  }

  return new Promise((resolve) => {
    let settled = false;
    let child;
    let timeoutTimer;
    let spawnGraceTimer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(spawnGraceTimer);
      try { child && child.kill('SIGTERM'); } catch { /* expected: the child already exited, so kill() throws ESRCH on a dead pid; nothing left to clean up */ }
      resolve(result);
    };

    let child_;
    try {
      child_ = spawnFn('codex', ['app-server', '--stdio'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      // e.g. codex not installed / not on PATH — degrade to fallback immediately.
      finish({ ready: false, source: 'unsupported', elapsedMs: elapsed(), detail: String(err && err.message || err) });
      return;
    }
    child = child_;

    // A spawn ENOENT surfaces asynchronously via 'error', not via the try/catch above.
    child.on('error', (err) => {
      finish({ ready: false, source: 'unsupported', elapsedMs: elapsed(), detail: String(err && err.message || err) });
    });

    // If the process exits before we ever got a usable response, that's not "ready" — but
    // distinguish "never spoke JSON-RPC at all" (unsupported) from "spoke but then died"
    // (error), using whether we've received anything parseable yet.
    let sawAnyMessage = false;
    child.on('exit', (code, signal) => {
      if (settled) return;
      finish({
        ready: false,
        source: sawAnyMessage ? 'error' : 'unsupported',
        elapsedMs: elapsed(),
        detail: `codex app-server exited early (code=${code}, signal=${signal})`,
      });
    });

    timeoutTimer = setTimeout(() => {
      finish({ ready: false, source: 'timeout', elapsedMs: elapsed(), detail: `no readiness signal within ${timeoutMs}ms` });
    }, timeoutMs);

    // If nothing at all comes back from the child within a short grace window, treat it as
    // unsupported rather than burning the full timeout — most "codex is too old / broken" cases
    // fail fast (immediate exit or garbage on stdout), and we want callers to fall back quickly.
    spawnGraceTimer = setTimeout(() => {
      if (!sawAnyMessage) {
        finish({ ready: false, source: 'unsupported', elapsedMs: elapsed(), detail: 'no JSON-RPC traffic from codex app-server' });
      }
    }, Math.min(SPAWN_FAILURE_GRACE_MS, timeoutMs));

    let nextId = 1;
    const send = (msg) => { try { child.stdin.write(JSON.stringify(msg) + '\n'); } catch { /* expected: stdin is closed once the app-server exits; the 'exit' handler settles the promise with source:'error', so swallowing here cannot hide a failure */ } };

    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; /* non-JSON-RPC noise; ignore */ }
        sawAnyMessage = true;
        handleMessage(msg);
      }
    });

    const initId = nextId++;
    let resumeId = null;

    function handleMessage(msg) {
      if (settled) return;

      // thread/status/changed notification can arrive slightly before the resume response.
      if (msg.method === 'thread/status/changed'
          && msg.params && msg.params.threadId === sessionId
          && msg.params.status && (msg.params.status.type === 'idle' || msg.params.status.type === 'active')) {
        finish({ ready: true, source: 'thread/status/changed', elapsedMs: elapsed() });
        return;
      }

      // thread/started: per the doc's original premise. Empirically this does NOT fire for
      // thread/resume on the installed 0.146.0 binary (only for thread/start), but a future or
      // differently-configured server might emit it — accept it defensively.
      if (msg.method === 'thread/started' && msg.params && msg.params.thread && msg.params.thread.id === sessionId) {
        finish({ ready: true, source: 'thread/started', elapsedMs: elapsed() });
        return;
      }

      if (typeof msg.id !== 'number') return;

      if (msg.id === initId) {
        if (msg.error) {
          finish({ ready: false, source: 'error', elapsedMs: elapsed(), detail: JSON.stringify(msg.error) });
          return;
        }
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        resumeId = nextId++;
        send({
          jsonrpc: '2.0',
          id: resumeId,
          method: 'thread/resume',
          params: { threadId: sessionId, excludeTurns },
        });
        return;
      }

      if (msg.id === resumeId) {
        if (msg.error) {
          const code = msg.error && msg.error.code;
          // -32601 = method not found → this codex build has no app-server / no thread/resume.
          const source = code === -32601 ? 'unsupported' : 'error';
          finish({ ready: false, source, elapsedMs: elapsed(), detail: JSON.stringify(msg.error) });
          return;
        }
        const thread = msg.result && msg.result.thread;
        const status = thread && thread.status && thread.status.type;
        if (thread && (status === 'idle' || status === 'active' || thread.canAcceptDirectInput === true)) {
          finish({ ready: true, source: 'thread/resume', elapsedMs: elapsed() });
        } else {
          // Responded but not actually ready (e.g. notLoaded/systemError) — not a protocol
          // failure, just not ready yet. Report as error with detail so the caller can decide.
          finish({ ready: false, source: 'error', elapsedMs: elapsed(), detail: `thread.status=${status}` });
        }
      }
    }

    send({
      jsonrpc: '2.0',
      id: initId,
      method: 'initialize',
      params: {
        clientInfo: { name: 'ctm-codex-app-server-readiness', title: 'CTM readiness probe', version: '0.0.1' },
        // `thread/resume.excludeTurns` requires the `experimentalApi` capability (verified
        // empirically against 0.146.0: without it the server rejects the request with
        // -32600 "requires experimentalApi capability"). We want excludeTurns whenever the
        // caller asked for it, to avoid shipping a multi-MB turns payload over stdio just to
        // learn readiness.
        capabilities: { experimentalApi: excludeTurns, requestAttestation: false },
      },
    });
  });
}

module.exports = { awaitCodexThreadReady, APPSERVER_READINESS_ENABLED };
