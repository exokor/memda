'use strict';

// The dev-CTM Driver — the ONE place
// the harness talks to a throwaway dev CTM + its Memda. It implements interfaces.md's Driver.
//
// WHAT THE PUBLIC WS `create` CAN AND CANNOT DO (the finding interfaces.md asks for; file:line):
//
//   * The create frame is `{type:'create', id, cwd, label, cols, rows, cmd, args, env, ...}`
//     (public/js/core/session-commands.js:617-660 sends exactly this; the server side is
//     lib/ws/terminal-attach.js:327 → lib/create/resolve-launch-params.js:132).
//   * `msg.cmd` selects the AGENT (`'claude'`); `msg.args` is the CLI argv verbatim
//     (resolve-launch-params.js:179-180) and `msg.env` is spread over the launch env
//     (resolve-launch-params.js:449). CTM deliberately does NOT inject `--model` for claude
//     (resolve-launch-params.js:198-215), so a NATIVE model is selected by putting `--model <id>`
//     in `msg.args` (Claude Code's own flag) — that is the supported native path.
//   * A ROUTED (proxy-backed) lead CANNOT be launched through this door at all. Its launch env is
//     CTM's own `_claudeEnv` (lib/session-create/lead-route-launch.js around line 336) built from a
//     per-launch token that lives in the RUNNING oauth-proxy's memory-only lead registry; CTM fills
//     that registry over the proxy's admin door, whose `X-CTM-Proxy-Admin` secret is minted per spawn
//     and handed to the proxy CHILD on stdin, never to env/argv
//     (lib/oauth-proxy-supervisor.js:594-600, oauth-proxy.js:276-287). The two doors that would mint
//     it for a client are both closed: `_launchLeadRoute` on the WS create is REFUSED on the public
//     boundary (lib/ws/terminal-attach.js:236-244, code `create_internal_control_refused`), and
//     `POST /api/sessions/:id/lead-model` is `admin` + step-up (lib/auth-rules/init/02.js:927). The
//     driver therefore does NOT fabricate a token: it takes the routed env IN (deps.leadRouteEnv, or
//     a per-call `routeEnv`) and raises a typed `routed_lead_unlaunchable` refusal otherwise — see
//     `routedClaudeEnv` below for the two CTM-internal mechanisms that DO produce one.
//     (Finding for the report: `msg.env` IS spread onto the launch env, resolve-launch-params.js:449,
//     so a caller that already holds the routed env just passes it through.)
//
// THE INITIAL PROMPT: the create frame has no prompt field — a claude session is an interactive TUI.
// The driver therefore delivers `prompt` with `sendInput()` once the session is alive and idle, and
// says so here and in the report.
//
// THE DELEGATE PICK: set on the dev instance through CTM's own proxied admin route
// (`PUT /api/models/delegate-prefs`, scope `session:<ctmSessionId>`); CTM proxies it to its Memda
// (lib/api/memda-bridge.js:100-113) and the per-launch fold reads it
// (lib/storage/delegate-pref-mirror-store.js; lib/session-create/subagent-pick.js). `setDelegatePick`
// waits until a read of the SAME route reports it, so "set" and "observable" are the same fact.

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

/** The primary workbench's listeners — refused before any socket is opened. */
const PRIMARY_PORTS = new Set([3456, 3457, 3458, 3459]);

/** The built-in native route aliases: a native lead carries no proxy env. */
const NATIVE_ROUTES = new Set(['', 'native', 'anthropic', 'anthropic-oauth']);

/** worker-status values that mean the worker is done (bin/worker-context-ab.js:64). */
const WORKER_TERMINAL_STATUSES = new Set(['report_ready', 'exited', 'failed']);

const CREATE_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 120_000;
const READY_POLL_MS = 1000;
const WORKER_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const WORKER_POLL_MS = 10_000;
const HTTP_TIMEOUT_MS = 60_000;
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function sleepMs(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/* ------------------------------------------------------------------ *
 * fix-up 14: transient-read retry
 * ------------------------------------------------------------------ */

// The incident: the EM's board poll died on ONE transient 500 and ended the whole replay run.
// Observed once: `GET /api/programs/:id/board` reached a schema-ensure write
// (packages/ctm/lib/program/board.js#buildBoard → ensureProgramStore, memoised per DB handle, so
// it runs only on a handle not seen before) and was refused 500 `internal_error` because another
// dev-CTM writer held the SQLite write lock
// (`sqlite-write-lock.js`: `SQLite write lock busy … core.db.write-lock`) or the dev CTM restarts
// under it. That is a CTM-server-side condition the harness cannot fix — so the harness RETRIES every
// idempotent READ it polls, and never ends a run on a single transient failure.
//
// A transient failure is exactly three things: an HTTP 5xx, a lock-busy body, or a thrown transport
// error (a reset / abort). A 4xx is a real refusal and is never retried. A WRITE is NEVER retried
// (createLane / setStaffing / startProgram / endProgram / messages): a retried write can duplicate a
// lane or a program, so those doors are attempted exactly once and their failure stays fatal.
//
// The backoff is bounded and uses the INJECTED sleep/clock (never a bare setTimeout, so a test drives
// it with a no-op/fake sleeper): one attempt plus five backoffs, ~2 min of wall clock in total.
const READ_RETRY_ATTEMPTS = 6;
/** The five backoffs between the six attempts: ~120 s in total. */
const READ_RETRY_DELAYS_MS = Object.freeze([4000, 8000, 16000, 32000, 60000]);
/** What CTM writes into a body when its SQLite write lock is held (the transient 500 body). */
const LOCK_BUSY_RE = /write lock busy|database is locked|sqlite_busy|lock is busy/i;

/**
 * Is this READ response a TRANSIENT failure? An HTTP 5xx, or a non-2xx body naming a held SQLite write
 * lock. Any other 4xx (a refusal the caller owns) and every 2xx are not transient.
 *
 * @param {{status?:number, text?:string}|null} res an `httpJson` result (or null)
 */
function isTransientRead(res) {
  if (!res) return true;
  const status = Number(res.status);
  if (status >= 500) return true;
  // A 2xx is a served answer even when its body quotes lock text (a board carries lane prose).
  if (status >= 200 && status < 300) return false;
  return LOCK_BUSY_RE.test(text(res.text));
}

/** Refuse a primary port, or a port abutting one (its Memda / OAuth proxy). */
function assertSafePort(port, label = 'ctmPort') {
  const numeric = Number(port);
  if (!Number.isInteger(numeric) || numeric <= 0) throw new Error(`${label} ${port} is not a port number`);
  if (PRIMARY_PORTS.has(numeric) || PRIMARY_PORTS.has(numeric + 1) || PRIMARY_PORTS.has(numeric + 2)) {
    throw new Error(`${label} ${port} is (or abuts) a primary port -- refusing`);
  }
}

/** A non-2xx HTTP response, carrying its status and (bounded) body for the report. */
class DriverHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'DriverHttpError';
    this.status = status;
    this.code = code;
  }
}

/** A capability CTM's public doors do not expose — never worked around, always reported. */
class DriverUnsupportedError extends Error {
  constructor(code, message, whatWouldFixIt) {
    super(message);
    this.name = 'DriverUnsupportedError';
    this.code = code;
    this.whatWouldFixIt = whatWouldFixIt || '';
  }
}

/**
 * Build a Driver bound to one dev CTM.
 *
 * @param {object} opts
 *   ctmPort   the dev CTM port (the driver refuses the primary range)
 *   memdaport the dev Memda port (defaults to ctmPort + 1)
 *   fetch     global fetch or a fake
 *   WebSocket the `ws` constructor or a fake (must accept a `ws://` URL string)
 *   token     the dev CTM runtime bearer (required by delegate/worker-stop/worker-resume)
 *   log       optional line sink
 *   deps      extra injection seams: {sleep, now, readFile, claudeCliVersion, leadRouteEnv}
 *             (claudeCliVersion is REQUIRED by claudeVersion(): this module never requires CTM's
 *             launch module itself — see claudeVersion() — so the EM injects it in production)
 * @returns {object} the Driver of interfaces.md
 */
function createDevDriver({ ctmPort, memdaport, memdaPort, fetch: fetchImpl, WebSocket, token = '', log = () => {}, deps = {} } = {}) {
  assertSafePort(ctmPort, 'ctmPort');
  const port = Number(ctmPort);
  const memdaPortResolved = Number(memdaport || memdaPort || port + 1);
  const doFetch = fetchImpl || fetch;
  const Socket = WebSocket || require('ws');
  const sleep = deps.sleep || sleepMs;
  const now = deps.now || Date.now;
  const readFile = deps.readFile || ((file, enc) => fsp.readFile(file, enc));
  const bearer = text(token);

  /** Open sockets, keyed by the session they created — kept open for later input. */
  const sockets = new Map();
  /** The latest `session-status` frame seen per session id (phase + activeFlags). */
  const statusById = new Map();
  /** workerId -> the parent session that delegated it (the resume door's caller identity). */
  const workerParents = new Map();

  function base(portNumber) {
    return `http://127.0.0.1:${portNumber}`;
  }

  function authHeaders(extra) {
    const headers = { ...(extra || {}) };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    return headers;
  }

  async function httpJson(url, { method = 'GET', body = null, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
    const headers = authHeaders(body !== null ? { 'content-type': 'application/json' } : {});
    const res = await doFetch(url, {
      method,
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch { json = null; /* expected: an error body may be empty or non-JSON */ }
    return { status: res.status, ok: res.status >= 200 && res.status < 300, json, text: raw };
  }

  /** Ingest a `session-status` frame ({sessionId, phase, activeFlags}). */
  function ingestMessage(msg) {
    if (!msg || msg.type !== 'session-status') return;
    const id = text(msg.sessionId);
    if (!id) return;
    statusById.set(id, {
      phase: text(msg.phase || 'detached'),
      activeFlags: Array.isArray(msg.activeFlags) ? msg.activeFlags.map(String) : [],
      changedAt: Number(msg.changedAt) || now(),
    });
  }

  /**
   * The env a ROUTED claude lead needs, from the caller — because this driver CANNOT mint one.
   *
   * A routed lead's env is CTM's own `_claudeEnv` (lib/session-create/lead-route-launch.js around
   * line 336): ANTHROPIC_BASE_URL `http://127.0.0.1:<proxyPort>/r/<alias>` + an
   * `ANTHROPIC_AUTH_TOKEN` that must already exist in the running oauth-proxy's lead registry. That
   * registry is filled by CTM's supervisor over the proxy's ADMIN door, authenticated by
   * `X-CTM-Proxy-Admin: <secret>` — a secret this CTM mints per spawn and writes to the proxy CHILD
   * over stdin, keeping it in parent memory only (lib/oauth-proxy-supervisor.js:594-600;
   * oauth-proxy.js:276-287). No external client can therefore register a lead token, and the two
   * public doors that WOULD do it for us are closed: the WS `create` internal control
   * `_launchLeadRoute` is refused on the public boundary
   * (lib/ws/terminal-attach.js:236-244, code `create_internal_control_refused`), and the
   * `POST /api/sessions/:id/lead-model` switch is `admin` + step-up
   * (lib/auth-rules/init/02.js:927), i.e. an owner-in-the-UI confirmation.
   *
   * So the driver takes the routed env IN (`deps.leadRouteEnv(route, model)` or a per-call
   * `routeEnv`) and refuses with a typed error when it has none — it never fabricates a token.
   * `what_would_fix_it` names the two CTM-internal mechanisms that DO produce this env
   * (lib/program/lane-launch.js / server/parts/34-api-resume.js#resumeLaneRuntime, and the
   * lead-model switch behind an owner step-up).
   */
  async function routedClaudeEnv(alias, model, supplied) {
    const env = supplied || (typeof deps.leadRouteEnv === 'function' ? await deps.leadRouteEnv({ route: String(alias), model: String(model), proxyPort: port + 2 }) : null);
    if (!env) {
      throw new DriverUnsupportedError('routed_lead_unlaunchable',
        `a routed lead (route "${alias}") cannot be launched through the public WS create: CTM keeps the lead token in the running oauth-proxy's memory-only registry (its admin door needs an X-CTM-Proxy-Admin secret known only to CTM), and \`_launchLeadRoute\` is refused on the public boundary`,
        'supply the env from CTM itself (deps.leadRouteEnv / createSession routeEnv, as lib/program/lane-launch.js#buildLaneArgv + server/parts/34-api-resume.js#resumeLaneRuntime produce it), or run the arm through CTM\'s own program-lane launch, or have the owner perform the admin + step-up lead-model switch');
    }
    return env;
  }

  /** The argv a native claude lead is launched with (Claude Code's own --model/--effort). */
  function nativeArgs(model, effort) {
    const args = [];
    if (model) args.push('--model', String(model));
    if (effort) args.push('--effort', String(effort));
    return args;
  }

  /**
   * Create one claude session over the dev CTM's WS create handshake (client-info, then create —
   * a bare create is refused `client-epoch-missing`; bin/worker-context-ab.js#openShellSession).
   * The socket is KEPT OPEN (an unattached session is a reaping candidate) for later sendInput.
   */
  async function createSession({ role = 'lead', cwd, model = '', route = '', effort = '', prompt = '', label = '', routeEnv = null } = {}) {
    if (!cwd) throw new Error('createSession: cwd is required');
    const sessionId = crypto.randomUUID();
    const isNative = NATIVE_ROUTES.has(String(route || ''));
    const args = isNative ? nativeArgs(model, effort) : [];
    const env = isNative ? null : await routedClaudeEnv(route, model, routeEnv);

    const frame = {
      type: 'create',
      id: sessionId,
      cwd: String(cwd),
      label: label || (role === 'parent' ? `fair-compare ${role}` : `fair-compare ${role} ${model || route || ''}`).trim(),
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      cmd: 'claude',
      args,
    };
    if (env) frame.env = env;

    await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new Socket(`ws://127.0.0.1:${port}/`);
      const timer = setTimeout(() => finish(reject, new Error(`create on :${port} did not answer within ${CREATE_TIMEOUT_MS} ms`)), CREATE_TIMEOUT_MS);
      function finish(fn, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      }
      ws.on('message', (raw) => {
        let msg = null;
        try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON frame is not the create reply */ }
        if (!msg || typeof msg !== 'object') return;
        ingestMessage(msg);
        if (msg.type === 'hello') {
          ws.send(JSON.stringify({
            type: 'client-info',
            terminalProtocol: Number(msg.terminalProtocol || 0),
            assetEpoch: String((msg.appVersion && msg.appVersion.assetEpoch) || ''),
            surface: 'fair-compare',
          }));
          ws.send(JSON.stringify(frame));
          return;
        }
        if (msg.type === 'created' && msg.id === sessionId) {
          sockets.set(sessionId, ws);
          finish(resolve, { ctmSessionId: sessionId });
          return;
        }
        if (msg.type === 'error') {
          try { ws.terminate(); } catch { /* expected: already closing */ }
          finish(reject, new DriverHttpError(0, text(msg.code || 'create_refused'), `create refused: ${JSON.stringify(msg).slice(0, 200)}`));
        }
      });
      ws.on('error', (error) => finish(reject, error));
    });

    if (prompt) {
      await waitForReady(sessionId, { timeoutMs: READY_TIMEOUT_MS });
      await sendInput(sessionId, prompt);
    }
    return { ctmSessionId: sessionId };
  }

  /** Poll until the session is alive and not busy (the closest observable "ready for input"). */
  async function waitForReady(ctmSessionId, { timeoutMs = READY_TIMEOUT_MS, pollMs = READY_POLL_MS } = {}) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const state = await sessionState(ctmSessionId);
      if (state.alive && !state.busy) return state;
      if (now() >= deadline) return state;
      await sleep(pollMs);
    }
  }

  /** The session's recent-sessions row, or null when the dev CTM does not list it (dead/removed). */
  async function findRecent(ctmSessionId) {
    const res = await httpJson(`${base(port)}/api/recent-sessions`);
    if (!res.ok) return null;
    const rows = res.json && Array.isArray(res.json.sessions) ? res.json.sessions : [];
    // The catalog row keys its id `sessionId` (or `id`; lib/fleet-session-list-routes.js#listRowId).
    return rows.find((row) => row && String(row.sessionId || row.id || '') === String(ctmSessionId)) || null;
  }

  async function sessionState(ctmSessionId) {
    const id = text(ctmSessionId);
    const status = statusById.get(id) || null;
    let row = null;
    try { row = await findRecent(id); } catch { /* expected: a dev CTM that is gone reports no state */ }
    const phase = (status && status.phase) || text(row && row.phase) || (row ? 'live' : 'detached');
    const flags = (status && status.activeFlags) || (row && Array.isArray(row.activeFlags) ? row.activeFlags.map(String) : []);
    return {
      alive: Boolean(row) && phase !== 'exited',
      busy: Boolean(row && (row.busy === true || row.generating === true || row.status === 'busy')) || flags.includes('generating'),
      waitingForInput: flags.includes('waiting-input') || Boolean(row && (row.waitingForInput === true || row.waitingForApproval === true)),
    };
  }

  /** Type `text` into the session's PTY (WS `input`; a trailing CR submits the line). */
  async function sendInput(ctmSessionId, value) {
    const id = text(ctmSessionId);
    const data = String(value).endsWith('\r') ? String(value) : `${String(value)}\r`;
    const ws = sockets.get(id);
    if (!ws || ws.readyState !== 1) {
      throw new Error(`sendInput: no open socket for session ${id.slice(0, 8)}`);
    }
    ws.send(JSON.stringify({ type: 'input', id, data, inputChannel: 'terminal' }));
    return true;
  }

  /** Delete the CTM session through its API (never a bare process kill) and drop its socket. */
  async function stopSession(ctmSessionId) {
    const id = text(ctmSessionId);
    let ok = false;
    try {
      const res = await httpJson(`${base(port)}/api/session?id=${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 15_000 });
      ok = res.ok;
    } catch {
      ok = false; // expected: a dev instance already stopped by teardown
    }
    const ws = sockets.get(id);
    if (ws) { try { ws.terminate(); } catch { /* expected: already gone */ } sockets.delete(id); }
    return ok;
  }

  /**
   * Set a SESSION-scoped delegate pick on the dev instance and wait until a read of the same route
   * reports it. Written through CTM's proxiued admin route so CTM's own mirror sees the write.
   */
  async function setDelegatePick({ ctmSessionId, model, route = '', lane = '', display = '', effort = '', agent = 'claude', timeoutMs = 15_000, pollMs = 500 } = {}) {
    const id = text(ctmSessionId);
    if (!id) throw new Error('setDelegatePick: ctmSessionId is required');
    const effectiveLane = lane || (NATIVE_ROUTES.has(String(route || '')) ? 'native' : 'routed');
    const putBody = {
      scope_key: `session:${id}`,
      lane: effectiveLane,
      model: String(model || ''),
      route_id: String(route || ''),
      identity_id: null,
      display: display || String(model || ''),
      effort: effort || null,
    };
    const put = await httpJson(`${base(port)}/api/models/delegate-prefs`, { method: 'PUT', body: putBody });
    if (!put.ok) {
      throw new DriverHttpError(put.status, 'delegate_pick_refused',
        `delegate pick refused (${put.status}): ${text((put.json && (put.json.error || put.json.message)) || put.text).slice(0, 200)}`);
    }
    const deadline = now() + timeoutMs;
    for (;;) {
      const read = await httpJson(`${base(port)}/api/models/delegate-prefs?ctm_session_id=${encodeURIComponent(id)}&agent=${encodeURIComponent(agent)}`);
      const effective = read.ok && read.json ? read.json.effective : null;
      const visible = Boolean(effective)
        && String(effective.model || '') === String(model || '')
        && (effectiveLane !== 'routed' || String(effective.route_id || '') === String(route || ''));
      if (visible) return { visible: true, effective };
      if (now() >= deadline) return { visible: false, effective };
      await sleep(pollMs);
    }
  }

  /**
   * Delegate a worker under `parentCtmSessionId` — the model rides the parent session's delegate pick,
   * never this body (lib/api/sessions/parts/01-functions.js#handleDelegateSession → 201 +
   * `ctm_session_id`). The parent is remembered so `resumeWorker` can prove the same caller identity.
   */
  async function delegate({ parentCtmSessionId, cwd, briefPath, workerProfile = 'implementation', title = '', agent = 'claude' } = {}) {
    const body = {
      brief_path: text(briefPath),
      cwd: text(cwd),
      agent,
      model: '',
      worker_profile: workerProfile,
      parent_agent_session_id: text(parentCtmSessionId),
    };
    if (title) body.title = String(title);
    const res = await httpJson(`${base(port)}/api/sessions/delegate`, { method: 'POST', body, timeoutMs: 120_000 });
    if (res.status !== 201 || !res.json || !res.json.ctm_session_id) {
      throw new DriverHttpError(res.status, text(res.json && (res.json.error || res.json.code)) || 'delegate_refused',
        `delegate refused (${res.status}): ${text((res.json && (res.json.error || res.json.detail)) || res.text).slice(0, 200)}`);
    }
    const workerId = String(res.json.ctm_session_id);
    if (parentCtmSessionId) workerParents.set(workerId, text(parentCtmSessionId));
    return { workerId, reportPath: text(res.json.report_path) };
  }

  /**
   * Resume a worker with `text` (or the brief file's contents) as the correction message. The resume
   * door needs the CALLER's identity (`parent_agent_session_id`) or it refuses 403 caller_unresolved
   * (part/01-functions.js#handleWorkerResume, caller door); the parent recorded at `delegate`
   * time supplies it, and `parentCtmSessionId` overrides.
   */
  async function resumeWorker({ workerId, briefPath = '', parentCtmSessionId = '', text: message = '', clientMessageId = '' } = {}) {
    const id = text(workerId);
    let content = message;
    if (!content && briefPath) content = await readFile(briefPath, 'utf8');
    const caller = text(parentCtmSessionId || workerParents.get(id) || '');
    const body = {
      text: String(content || ''),
      clientMessageId: clientMessageId || crypto.randomUUID(),
    };
    if (caller) body.parent_agent_session_id = caller;
    const res = await httpJson(`${base(port)}/api/sessions/${encodeURIComponent(id)}/worker-resume`, { method: 'POST', body, timeoutMs: 120_000 });
    if (res.status !== 202 || !res.json) {
      throw new DriverHttpError(res.status, text(res.json && (res.json.error || res.json.code)) || 'resume_refused',
        `worker-resume refused (${res.status}): ${text((res.json && (res.json.error || res.json.detail)) || res.text).slice(0, 200)}`);
    }
    const result = res.json.worker || res.json;
    const resolvedId = text(result.ctm_session_id || id);
    if (caller) workerParents.set(resolvedId, caller);
    return { workerId: resolvedId, reportPath: text(result.report_path) };
  }

  /** Poll `/api/sessions/:id/worker-status` to a terminal state. */
  async function waitWorker(workerId, { timeoutMs = WORKER_TIMEOUT_MS, pollMs = WORKER_POLL_MS } = {}) {
    const id = text(workerId);
    const deadline = now() + timeoutMs;
    let last = null;
    for (;;) {
      let res = null;
      try {
        res = await httpJson(`${base(port)}/api/sessions/${encodeURIComponent(id)}/worker-status`, { timeoutMs: 60_000 });
      } catch {
        res = null; // expected: a slow read is retried on the next tick
      }
      if (res && res.ok && res.json) {
        last = res.json;
        if (WORKER_TERMINAL_STATUSES.has(text(last.status))) {
          return { state: text(last.status), reportPath: text(last.report_path), payload: last };
        }
      }
      if (now() >= deadline) {
        return { state: last ? text(last.status) : 'timeout', reportPath: text(last && last.report_path), timedOut: true, payload: last };
      }
      await sleep(pollMs);
    }
  }

  /**
   * The `claude --version` of the binary CTM launches — REUSED from the one place CTM already
   * resolves and caches it (lib/create/resolve-launch-params.js#claudeCliVersion, which discovers
   * the CLI through lib/agent-cli-cache). That resolver is INJECTED (`deps.claudeCliVersion`) and
   * never required from here: one static require of the launch module would pull its whole
   * launch/session/github/db closure into every module — and so every test — that imports this
   * driver, which is exactly the hub the reach ratchet counts (tools/test-reach-lint.js, "cut an
   * import edge: leaf module / caller-injected value"). The EM (`cmd-run-em.js`, the only production
   * `runTask` caller) wires it; a test injects its own. Returned as a `MAJOR.MINOR.PATCH` string, or
   * null when no claude CLI is discoverable (report the null; never guess a version).
   */
  async function claudeVersion() {
    if (typeof deps.claudeCliVersion !== 'function') {
      throw new Error('dev-driver: claudeVersion() requires deps.claudeCliVersion (inject lib/create/resolve-launch-params#claudeCliVersion, as cmd-run-em.js does)');
    }
    const found = await deps.claudeCliVersion();
    return found == null ? null : String(found);
  }

  /** Close every open socket (the caller stops the sessions first, or the dev instance stops). */
  function close() {
    for (const [id, ws] of sockets) {
      try { ws.terminate(); } catch { /* expected: already closed */ }
      sockets.delete(id);
    }
  }

  return {
    createSession, setDelegatePick, sessionState, sendInput, stopSession,
    delegate, resumeWorker, waitWorker, claudeVersion, close,
    // exposed for tests / callers
    ctmPort: port, memdaPort: memdaPortResolved,
  };
}

/* ------------------------------------------------------------------ *
 * The LANE driver — the harness as the dev program's EM
 * ------------------------------------------------------------------ */

/**
 * The board lane row -> the lane snapshot the runner reads, using ONLY what the board GET carries.
 * `finalReviews` starts empty here because the board exposes the final review as a SUMMARY
 * (`final_review:{rounds,last_verdict,escalated_trigger}`), not the per-round rows — `readLaneCore`
 * fills the detailed arrays from the dev instance's core.db, which `laneSnapshot` merges on top.
 *
 * @param {object} board the parsed `GET /api/programs/:id/board` body
 * @param {string} ticketId
 * @returns {object|null} null when the board has no such lane
 */
function snapshotFromBoard(board, ticketId) {
  const lanes = board && Array.isArray(board.lanes) ? board.lanes : [];
  const lane = lanes.find((row) => row && String(row.ticket_id) === String(ticketId)) || null;
  if (!lane) return null;
  return {
    leadSessionId: text(lane.ctm_session_id),
    reports: Array.isArray(lane.reports)
      ? lane.reports.map((r) => ({ state: text(r.state), at: r.at == null ? null : String(r.at) }))
      : [],
    finalReviews: [],
    finalReviewSummary: lane.final_review && typeof lane.final_review === 'object' ? lane.final_review : null,
    modelChoice: lane.model_choice && typeof lane.model_choice === 'object' ? lane.model_choice : null,
    questions: {
      open: Array.isArray(lane.open_questions)
        ? lane.open_questions.map((q) => ({ id: text(q.id), question: text(q.question), default: q.default == null ? null : String(q.default), blocking: q.blocking === true }))
        : [],
      defaulted: [],
    },
    ended: lane.ended || null,
    // The board's OWN stage verdict. A lane parked on a vendor dialog reads
    // `{stage:'blocked', block_code:'dialog', dialog_id, dialog}` here (lib/program/stage.js), which
    // `runner.js` types as an infra defect instead of nudging into it. A non-object (or absent) stage
    // reads as null, so a caller can always test `snap.stage` without a shape check.
    stage: lane.stage && typeof lane.stage === 'object' ? lane.stage : null,
  };
}

/** A `program_lanes` SELECT-list that tolerates a column the table does not carry. */
function readColumns(db, table, wanted) {
  let have = new Set();
  try { have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name))); } catch { return null; /* expected: missing table */ }
  const cols = wanted.map((name) => (have.has(name) ? name : `NULL AS ${name}`)).join(', ');
  return { cols, table };
}

/**
 * Read the DETAILED lane facts the board GET does not carry: every `program_reports` row, every
 * `lane_final_reviews` row, and the lane's `program_questions` split into open / defaulted. Opens the
 * dev instance's core.db READ-ONLY (`{readOnly:true, fileMustExist:true}`); a missing table reads as an
 * empty list, never an error — a dev instance that has not yet written a row simply has none.
 *
 * @param {string} coreDbPath `<dataDir>/core.db`
 * @param {string} ticketId
 * @param {{openDb?:Function}} [opts] `openDb` is the injectable opener (default `node:sqlite`)
 * @returns {{reports:Array, finalReviews:Array, questions:{open:Array, defaulted:Array}}}
 */
function readLaneCore(coreDbPath, ticketId, opts = {}) {
  const empty = { reports: [], finalReviews: [], questions: { open: [], defaulted: [] } };
  if (!coreDbPath) return empty;
  const open = opts.openDb || ((file) => new (require('node:sqlite').DatabaseSync)(file, { readOnly: true, fileMustExist: true }));
  let db = null;
  try { db = open(coreDbPath); } catch { return empty; /* expected: no core.db yet */ }
  try {
    const reports = [];
    try {
      const r = readColumns(db, 'program_reports', ['ticket_id', 'state', 'summary', 'at']);
      if (r) {
        for (const row of db.prepare(`SELECT ${r.cols} FROM program_reports WHERE ticket_id = ? ORDER BY id ASC`).all(String(ticketId))) {
          reports.push({ state: text(row.state), summary: text(row.summary), at: row.at == null ? null : String(row.at) });
        }
      }
    } catch { /* expected: a core.db without program_reports contributes no reports */ }
    const finalReviews = [];
    try {
      const r = readColumns(db, 'lane_final_reviews', ['round', 'head', 'verdict', 'state', 'escalated_trigger', 'requested_at', 'settled_at', 'worker_ctm_session_id']);
      if (r) {
        for (const row of db.prepare(`SELECT ${r.cols} FROM lane_final_reviews WHERE ticket_id = ? ORDER BY round ASC`).all(String(ticketId))) {
          finalReviews.push({
            round: row.round == null ? null : Number(row.round),
            head: text(row.head),
            verdict: row.verdict == null ? null : String(row.verdict),
            state: text(row.state),
            escalatedTrigger: row.escalated_trigger == null ? null : String(row.escalated_trigger),
            requestedAt: row.requested_at == null ? null : String(row.requested_at),
            settledAt: row.settled_at == null ? null : String(row.settled_at),
            // The reviewer worker's CTM session id: the final reviewer is NOT delegated under the
            // lane lead (lib/lane-review/final-review.js launches it under its own parent), so the
            // runner needs this id to read the reviewer's cost (cost.js `reviewerRootIds`).
            workerCtmSessionId: row.worker_ctm_session_id == null ? null : String(row.worker_ctm_session_id),
          });
        }
      }
    } catch { /* expected: a core.db without lane_final_reviews contributes no reviews */ }
    const openQuestions = { open: [], defaulted: [] };
    // program_questions.state is one of the lane schema's five states (open, answered, defaulted,
    // escalated, withdrawn); only the first two are worth reporting on the board, so the two buckets
    // are keyed by state name and read from one lookup (unknown states fall through, as before).
    const questionBuckets = { defaulted: openQuestions.defaulted, open: openQuestions.open };
    try {
      const r = readColumns(db, 'program_questions', ['id', 'ticket_id', 'question', 'default_choice', 'blocking', 'state']);
      if (r) {
        for (const row of db.prepare(`SELECT ${r.cols} FROM program_questions WHERE ticket_id = ? ORDER BY id ASC`).all(String(ticketId))) {
          const entry = { id: text(row.id), question: text(row.question), default: row.default_choice == null ? null : String(row.default_choice), blocking: row.blocking === 1 || row.blocking === true };
          const bucket = questionBuckets[String(row.state)];
          if (Array.isArray(bucket)) bucket.push(entry);
        }
      }
    } catch { /* expected: a core.db without program_questions contributes no questions */ }
    return { reports, finalReviews, questions: openQuestions };
  } finally {
    try { db.close(); } catch { /* expected: the read-only handle was already closed */ }
  }
}

/**
 * Build the LANE driver: the harness acting as the EM of ONE dev program. Every request carries
 * `Authorization: Bearer <token>` + `X-CTM-Session-Id: <emSessionId>` — the two headers CTM's program
 * doors read (lib/api/programs/parts/02-handle-post.js:76-91 requireRuntimeBearer + :436-440
 * callerSessionIdOf). The driver refuses a primary port before any request (assertSafePort).
 *
 * WHY LANES, NOT A PLAIN WS create: a routed (deepseek) lead cannot be launched by the public WS
 * `create` (its proxy lead token lives only in CTM's memory — see createDevDriver's header). CTM's
 * program-lane launch is the ONE routed-lead launcher, so every arm runs as a real lane here.
 *
 * @param {{ctmPort:number, token:string, emSessionId:string, dataDir?:string, fetch?:Function,
 *          log?:Function, deps?:object}} opts
 * @returns {object} the lane Driver the runner consumes
 */
function createLaneDriver({ ctmPort, token = '', emSessionId = '', dataDir = '', fetch: fetchImpl, WebSocket, log = () => {}, deps = {} } = {}) {
  assertSafePort(ctmPort, 'ctmPort');
  const port = Number(ctmPort);
  const doFetch = fetchImpl || fetch;
  const Socket = WebSocket || deps.WebSocket || require('ws');
  const bearer = text(token);
  const emId = text(emSessionId);
  const sleep = deps.sleep || sleepMs;
  const now = deps.now || Date.now;
  const corePath = dataDir ? `${dataDir}/core.db` : '';
  const workerParents = new Map();
  /** fix-up 14: how many transient-read retries this driver has made (the record's `emRetries`). */
  let readRetries = 0;

  function base() { return `http://127.0.0.1:${port}`; }

  function authHeaders(extra) {
    const headers = { ...(extra || {}) };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (emId) headers['x-ctm-session-id'] = emId;
    return headers;
  }

  async function httpJson(url, { method = 'GET', body = null, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
    const res = await doFetch(url, {
      method,
      headers: authHeaders(body !== null ? { 'content-type': 'application/json' } : {}),
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch { json = null; /* expected: an error body may be empty or non-JSON */ }
    return { status: res.status, ok: res.status >= 200 && res.status < 300, json, text: raw };
  }

  /**
   * fix-up 14: a GET the EM POLLS, retried on a TRANSIENT failure (see `isTransientRead`) with the
   * injected sleep, up to READ_RETRY_ATTEMPTS over ~2 min. On exhaustion the LAST response is returned
   * (the caller's own `!res.ok` branch then raises exactly today's `… refused (500)` error, so the
   * failure mode is unchanged) or the last transport error is rethrown. NEVER used for a write.
   *
   * @param {string} url
   * @param {{timeoutMs?:number}} [opts]
   * @returns {Promise<{status:number, ok:boolean, json:object|null, text:string}>}
   */
  async function getJsonRetrying(url, opts = {}) {
    let lastRes = null;
    let lastError = null;
    for (let attempt = 1; attempt <= READ_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const res = await httpJson(url, opts);
        if (!isTransientRead(res)) return res;
        lastRes = res;
        lastError = null;
      } catch (error) {
        // A thrown fetch failure (a reset / abort / refused connection) is transient too; remember it so
        // that, if every attempt fails, the LAST error is the one the caller sees.
        lastError = error;
        lastRes = null;
      }
      if (attempt >= READ_RETRY_ATTEMPTS) break;
      readRetries += 1;
      await sleep(READ_RETRY_DELAYS_MS[Math.min(attempt - 1, READ_RETRY_DELAYS_MS.length - 1)]);
    }
    if (lastRes) return lastRes;
    throw lastError || new DriverHttpError(0, 'read_unavailable', `read failed: ${url}`);
  }

  /** Program doors answer `{ok, ...}`; a non-2xx raises a typed DriverHttpError naming the code. */
  async function postJson(url, body, label) {
    const res = await httpJson(url, { method: 'POST', body });
    if (!res.ok) {
      throw new DriverHttpError(res.status, text(res.json && (res.json.code || res.json.error)) || `${label}_refused`,
        `${label} refused (${res.status}): ${text((res.json && (res.json.message || res.json.error)) || res.text).slice(0, 300)}`);
    }
    return res.json || {};
  }

  /** Start the program whose EM this session is; CTM mints its id. */
  async function startProgram({ title = '' } = {}) {
    const json = await postJson(`${base()}/api/programs`, title ? { title } : {}, 'program_start');
    return { programId: text(json.program_id), raw: json };
  }

  /** Set the TL staffing default (role tl, harness claude-code). `said` is the staffing directive text. */
  async function setStaffing({ role = 'tl', harness = 'claude-code', model = '', route = '', effort = null, said = '' } = {}) {
    const res = await httpJson(`${base()}/api/programs/staffing`, {
      method: 'PUT',
      body: { role, harness, model, effort: effort === undefined ? null : effort, route: route === undefined ? null : route, said },
    });
    if (!res.ok) {
      throw new DriverHttpError(res.status, text(res.json && (res.json.code || res.json.error)) || 'staffing_refused',
        `staffing refused (${res.status}): ${text((res.json && (res.json.message || res.json.error)) || res.text).slice(0, 300)}`);
    }
    return res.json || {};
  }

  /** Read the program staffing default back (GET /api/programs/staffing) — the write/read-back pair. */
  async function readStaffing() {
    // fix-up 14: the staffing READ-BACK is an idempotent poll → retried on a transient failure.
    const res = await getJsonRetrying(`${base()}/api/programs/staffing`);
    if (!res.ok) {
      throw new DriverHttpError(res.status, text(res.json && (res.json.code || res.json.error)) || 'staffing_read_refused',
        `staffing read refused (${res.status}): ${text((res.json && (res.json.message || res.json.error)) || res.text).slice(0, 300)}`);
    }
    return res.json || {};
  }

  /**
   * fix-up 9 (D1): read the dev CTM's OWN coding catalog for one harness — the SAME options the staffing
   * door resolves against (`GET /api/programs/staffing?harness=<h>&all=1`, `?all=1` = every healthy
   * option, lib/api/programs/parts/01-super-agent.js#listOptionsFor). Each option carries `model` + the
   * catalog `route` (one enabled provider id). An unreadable/absent list degrades to `[]` so a caller's
   * own refusal (never a silent pass-through) owns the outcome.
   *
   * @returns {Promise<object[]>} the harness's options (`{model, health, route?, identityId?, displayName?}`)
   */
  async function listStaffingOptions({ harness = 'claude-code' } = {}) {
    // fix-up 14 scope: this is a ONE-SHOT setup read (the catalog), not a read the EM polls, so it is
    // attempted once — a refusal here is a real setup failure and stays fatal (never a 2-min retry).
    const res = await httpJson(`${base()}/api/programs/staffing?harness=${encodeURIComponent(harness)}&all=1`);
    if (!res.ok) {
      throw new DriverHttpError(res.status, text(res.json && (res.json.code || res.json.error)) || 'staffing_options_refused',
        `staffing options refused (${res.status}): ${text((res.json && (res.json.message || res.json.error)) || res.text).slice(0, 300)}`);
    }
    const options = res.json && res.json.options;
    const list = options && options[harness];
    return Array.isArray(list) ? list : [];
  }

  /**
   * Read the delegate pick that resolves for `ctmSessionId`+`agent` (GET /api/models/delegate-prefs).
   * Without a session-scoped pick this is the stored `default:<agent>` rung — exactly what a
   * `model_tier:'economy'` lane resolves through. Returns `{visible, effective, status}`.
   */
  async function readDelegatePick({ ctmSessionId, agent = 'claude' } = {}) {
    const id = text(ctmSessionId);
    // fix-up 14: an idempotent read-back the run-em preflight polls → retried on a transient failure.
    const res = await getJsonRetrying(`${base()}/api/models/delegate-prefs?ctm_session_id=${encodeURIComponent(id)}&agent=${encodeURIComponent(agent)}`);
    const effective = res.ok && res.json ? res.json.effective : null;
    return { visible: Boolean(effective), effective: effective || null, status: res.status };
  }

  /**
   * Create one lane in `repoRoot`'s clone and return the launched lead's identity + workspace.
   *
   * `workType` (+ `scopePaths`, and the `overrideReason` required when a lane's own
   * policy sits below the level's floor) ride the create body as the door's own snake_case fields
   * (`lib/program/lane-create.js:148` reads `scope_paths`; `lib/program/lane-review-level.js:151` reads
   * `work_type`). CTM refuses an economy-led create with no `work_type` 400
   * `invalid_request`, so the harness must send one on every lane.
   */
  async function createLane({
    programId, slug, repoRoot, modelTier = 'default', reviewPolicy = 'none',
    overrideReason = '', workType = '', scopePaths = [],
    scopeMd = '', sourceMd = '', doneCriteria = [], laneClass = 'implementation', whySession = 'multi_wp', harness = 'claude-code',
  } = {}) {
    const json = await postJson(`${base()}/api/programs/${encodeURIComponent(programId)}/lanes`, {
      slug, lane_class: laneClass, why_session: whySession, scope_md: scopeMd, source_md: sourceMd,
      repo_root: repoRoot, model_tier: modelTier, review_policy: reviewPolicy, done_criteria: doneCriteria, harness,
      // Sent only when the caller declared one, so an ordinary create's body is byte-identical to what
      // it was before this fix-up (the same "never invent a value" rule the other optional fields follow).
      ...(workType ? { work_type: workType } : {}),
      ...(Array.isArray(scopePaths) && scopePaths.length ? { scope_paths: scopePaths.map((p) => String(p)) } : {}),
      ...(overrideReason ? { override_reason: String(overrideReason) } : {}),
    }, 'lane_create');
    const workspace = json.workspace && typeof json.workspace === 'object' ? json.workspace : {};
    return {
      ticketId: text(json.ticket_id),
      leadSessionId: text(json.ctm_session_id),
      workspacePath: text(workspace.path),
      branch: workspace.branch == null ? null : String(workspace.branch),
      modelChoice: json.model_choice || null,
      raw: json,
    };
  }

  /**
   * The lane snapshot: the board GET, merged with the core.db detail the board does not carry. The
   * board is the primary read (it is the EM's own door); a missing lane answers null.
   */
  async function laneSnapshot({ programId, ticketId }) {
    // fix-up 14: THE read the EM polls; a single transient 500 here (a lock-busy schema ensure on a
    // fresh handle) must never end the run.
    const res = await getJsonRetrying(`${base()}/api/programs/${encodeURIComponent(programId)}/board`);
    if (!res.ok) {
      throw new DriverHttpError(res.status, text(res.json && (res.json.code || res.json.error)) || 'board_refused',
        `board refused (${res.status}): ${text((res.json && (res.json.message || res.json.error)) || res.text).slice(0, 300)}`);
    }
    const snapshot = snapshotFromBoard(res.json, ticketId);
    if (!snapshot) return null;
    const core = deps.coreReader ? await deps.coreReader({ coreDbPath: corePath, ticketId }) : readLaneCore(corePath, ticketId, { openDb: deps.openDb });
    return {
      ...snapshot,
      reports: core.reports.length ? core.reports : snapshot.reports,
      finalReviews: core.finalReviews.length ? core.finalReviews : snapshot.finalReviews,
      questions: {
        open: core.questions.open.length ? core.questions.open : snapshot.questions.open,
        defaulted: core.questions.defaulted,
      },
    };
  }

  /** The EM's lane message door (POST /api/programs/lanes/:ticket/message). */
  async function messageLane({ ticketId, text: body = '', kind = '' } = {}) {
    const payload = { text: body };
    if (kind) payload.kind = kind;
    return postJson(`${base()}/api/programs/lanes/${encodeURIComponent(ticketId)}/message`, payload, 'lane_message');
  }

  /** The EM's lane end door (POST /api/programs/lanes/:ticket/end). */
  async function endLane({ ticketId, reason = '', outcome = '', acceptUnverifiedReason = '', keepSession = false } = {}) {
    const body = {};
    if (reason) body.reason = reason;
    if (outcome) body.outcome = outcome;
    // `accept_unverified_reason` — the EM's own answer to the lane-end gate
    // (`lib/api/programs/parts/02-handle-post.js:1314` forwards it to `program-ops.js#laneEnd`). A
    // replayed lane never lands, so without it a `completed` end is refused `completed_unverified` and
    // the lane stays open. Sent only when the caller named one (never invented here).
    if (acceptUnverifiedReason) body.accept_unverified_reason = acceptUnverifiedReason;
    if (keepSession) body.keep_session = true;
    return postJson(`${base()}/api/programs/lanes/${encodeURIComponent(ticketId)}/end`, body, 'lane_end');
  }

  /** The EM's program end door (POST /api/programs/mine/end). */
  async function endProgram({ reason = '', outcome = '' } = {}) {
    const body = {};
    if (reason) body.reason = reason;
    if (outcome) body.outcome = outcome;
    return postJson(`${base()}/api/programs/mine/end`, body, 'program_end');
  }

  /**
   * Set a SESSION-scoped delegate pick (the same door createDevDriver uses, PUT /api/models/delegate-prefs).
   * A native route (`anthropic-oauth` style) maps to the `native` lane; anything else is `routed`.
   */
  async function setDelegatePick({ ctmSessionId, model, route = '', lane = '', display = '', effort = '', agent = 'claude', timeoutMs = 15_000, pollMs = 500 } = {}) {
    const id = text(ctmSessionId);
    if (!id) throw new Error('setDelegatePick: ctmSessionId is required');
    const effectiveLane = lane || (NATIVE_ROUTES.has(String(route || '')) ? 'native' : 'routed');
    const put = await httpJson(`${base()}/api/models/delegate-prefs`, {
      method: 'PUT',
      body: { scope_key: `session:${id}`, lane: effectiveLane, model: String(model || ''), route_id: String(route || ''), identity_id: null, display: display || String(model || ''), effort: effort || null },
    });
    if (!put.ok) {
      throw new DriverHttpError(put.status, 'delegate_pick_refused',
        `delegate pick refused (${put.status}): ${text((put.json && (put.json.error || put.json.message)) || put.text).slice(0, 200)}`);
    }
    const deadline = now() + timeoutMs;
    for (;;) {
      // fix-up 14: the read-back poll is idempotent → retried (the PUT above is NOT).
      const read = await getJsonRetrying(`${base()}/api/models/delegate-prefs?ctm_session_id=${encodeURIComponent(id)}&agent=${encodeURIComponent(agent)}`);
      const effective = read.ok && read.json ? read.json.effective : null;
      const visible = Boolean(effective)
        && String(effective.model || '') === String(model || '')
        && (effectiveLane !== 'routed' || String(effective.route_id || '') === String(route || ''));
      if (visible) return { visible: true, effective };
      if (now() >= deadline) return { visible: false, effective };
      await sleep(pollMs);
    }
  }

  /** Delegate a worker under `parentCtmSessionId` (judges are delegated by the EM itself). */
  async function delegate({ parentCtmSessionId, cwd, briefPath, workerProfile = 'implementation', title = '', agent = 'claude' } = {}) {
    const body = { brief_path: text(briefPath), cwd: text(cwd), agent, model: '', worker_profile: workerProfile, parent_agent_session_id: text(parentCtmSessionId) };
    if (title) body.title = String(title);
    const res = await httpJson(`${base()}/api/sessions/delegate`, { method: 'POST', body, timeoutMs: 120_000 });
    if (res.status !== 201 || !res.json || !res.json.ctm_session_id) {
      throw new DriverHttpError(res.status, text(res.json && (res.json.error || res.json.code)) || 'delegate_refused',
        `delegate refused (${res.status}): ${text((res.json && (res.json.error || res.json.detail)) || res.text).slice(0, 200)}`);
    }
    const workerId = String(res.json.ctm_session_id);
    if (parentCtmSessionId) workerParents.set(workerId, text(parentCtmSessionId));
    return { workerId, reportPath: text(res.json.report_path) };
  }

  /** Poll `/api/sessions/:id/worker-status` to a terminal state. */
  async function waitWorker(workerId, { timeoutMs = WORKER_TIMEOUT_MS, pollMs = WORKER_POLL_MS } = {}) {
    const id = text(workerId);
    const deadline = now() + timeoutMs;
    let last = null;
    for (;;) {
      let res = null;
      // fix-up 14: each probe is an idempotent GET → a transient failure is retried inside getJsonRetrying
      // (a persistent one still falls through to the next tick, so the poll's own deadline is unchanged).
      try { res = await getJsonRetrying(`${base()}/api/sessions/${encodeURIComponent(id)}/worker-status`, { timeoutMs: 60_000 }); } catch { res = null; /* expected: a dev CTM that is gone reports no status */ }
      if (res && res.ok && res.json) {
        last = res.json;
        if (WORKER_TERMINAL_STATUSES.has(text(last.status))) return { state: text(last.status), reportPath: text(last.report_path), payload: last };
      }
      if (now() >= deadline) return { state: last ? text(last.status) : 'timeout', reportPath: text(last && last.report_path), timedOut: true, payload: last };
      await sleep(pollMs);
    }
  }

  /**
   * The `claude --version` of the binary CTM launches — see createDevDriver: the resolver is
   * INJECTED (`deps.claudeCliVersion`, wired by the EM in cmd-run-em.js), never required from this
   * module, so importing the driver does not drag CTM's launch/session closure in behind it
   * (tools/test-reach-lint.js).
   */
  async function claudeVersion() {
    if (typeof deps.claudeCliVersion !== 'function') {
      throw new Error('dev-driver: claudeVersion() requires deps.claudeCliVersion (inject lib/create/resolve-launch-params#claudeCliVersion, as cmd-run-em.js does)');
    }
    const found = await deps.claudeCliVersion();
    return found == null ? null : String(found);
  }

  /**
   * Open the EM session: a raw WS `create` with an ARBITRARY `cmd`/`args` (the harness launches its own
   * `node tools/fair-compare.js run-em …` as the dev program's EM). A process the dev CTM launches this
   * way inherits `MEMDA_CTM_TOKEN` + `CTM_SESSION_ID` (server/init/04.js:680;
   * lib/create/resolve-launch-params.js:449,482,493), which is exactly what `run-em` reads. The socket
   * is KEPT OPEN so the session is not a reaping candidate.
   */
  async function openSession({ cwd, cmd = 'claude', args = [], label = 'fair-compare em', env = null } = {}) {
    const cwdStr = text(cwd);
    if (!cwdStr) throw new Error('openSession: cwd is required');
    const sessionId = require('node:crypto').randomUUID();
    const frame = {
      type: 'create', id: sessionId, cwd: cwdStr, label: text(label) || 'fair-compare em',
      cols: DEFAULT_COLS, rows: DEFAULT_ROWS, cmd: text(cmd) || 'claude', args: Array.isArray(args) ? args.map(String) : [],
    };
    if (env && typeof env === 'object') frame.env = env;
    await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new Socket(`ws://127.0.0.1:${port}/`);
      const timer = setTimeout(() => finish(reject, new Error(`openSession on :${port} did not answer within ${CREATE_TIMEOUT_MS} ms`)), CREATE_TIMEOUT_MS);
      function finish(fn, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      }
      ws.on('message', (raw) => {
        let msg = null;
        try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON frame is not the create reply */ }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'hello') {
          ws.send(JSON.stringify({
            type: 'client-info', terminalProtocol: Number(msg.terminalProtocol || 0),
            assetEpoch: String((msg.appVersion && msg.appVersion.assetEpoch) || ''), surface: 'fair-compare',
          }));
          ws.send(JSON.stringify(frame));
          return;
        }
        if (msg.type === 'created' && msg.id === sessionId) { finish(resolve, { ctmSessionId: sessionId }); return; }
        if (msg.type === 'error') {
          try { ws.terminate(); } catch { /* expected: already closing */ }
          finish(reject, new DriverHttpError(0, text(msg.code || 'create_refused'), `openSession refused: ${JSON.stringify(msg).slice(0, 200)}`));
        }
      });
      ws.on('error', (error) => finish(reject, error));
    });
    return { ctmSessionId: sessionId };
  }

  /**
   * Set the stored delegate DEFAULT rung (`default:<agent>`) — the row `model_tier:'economy'` resolves
   * through (lib/program/lane-model.js:245-252) AND the rung a lead's subagent pick falls back to when
   * the session-scoped row does not exist yet (`lib/session-create/subagent-pick.js#_readEffective`).
   * Same door as `setDelegatePick`, scope `default:claude`.
   *
   * fix-up 18 (A): the write is read BACK through the same route, so a caller can tell "written" from
   * "visible" — the runner refuses to launch an arm whose worker rung never became readable, instead of
   * running the arm on whatever rung happened to be stored.
   *
   * The read-back asks for the DEFAULT ROW ITSELF (`agent` with NO `ctm_session_id`), never a session
   * ladder read: `effectiveDelegatePref` folds a `session:<id>` row ABOVE the default
   * (`../agent/brain/delegate-model-prefs-store.js:132`), and the run-em preflight writes exactly such
   * a session row on the EM (the Opus worker pick), which would shadow every later default-rung read and
   * report a foreign model as "not visible". No session id means no session rung, i.e. the row a lead
   * launched from scratch resolves through.
   *
   * `visible:false` is returned, never thrown: the caller owns the verdict (the read-back is a poll and
   * the write itself already succeeded).
   *
   * @returns {Promise<{ok:true, visible:boolean, effective:object|null, row:object|null}>}
   */
  async function setDefaultRung({ model, route = '', agent = 'claude', display = '', timeoutMs = 15_000, pollMs = 500 } = {}) {
    const effectiveLane = NATIVE_ROUTES.has(String(route || '')) ? 'native' : 'routed';
    const put = await httpJson(`${base()}/api/models/delegate-prefs`, {
      method: 'PUT',
      body: { scope_key: `default:${agent}`, lane: effectiveLane, model: String(model || ''), route_id: String(route || ''), identity_id: null, display: display || String(model || ''), effort: null },
    });
    if (!put.ok) {
      throw new DriverHttpError(put.status, 'delegate_rung_refused',
        `default rung refused (${put.status}): ${text((put.json && (put.json.error || put.json.message)) || put.text).slice(0, 200)}`);
    }
    const row = (put.json && put.json.row) || put.json || null;
    const deadline = now() + timeoutMs;
    let effective = null;
    for (;;) {
      const read = await getJsonRetrying(`${base()}/api/models/delegate-prefs?agent=${encodeURIComponent(agent)}`);
      effective = read.ok && read.json ? read.json.effective : null;
      const visible = Boolean(effective)
        && String(effective.model || '') === String(model || '')
        && (effectiveLane !== 'routed' || String(effective.route_id || '') === String(route || ''));
      if (visible) return { ok: true, visible: true, effective, row };
      if (now() >= deadline) return { ok: true, visible: false, effective, row };
      await sleep(pollMs);
    }
  }

  /**
   * The provider
   * transcripts this LANE's sessions left behind, resolved from the arm dev instance's `core.db`
   * READ-ONLY. The resolution is the SAME one `lib/program/lane-outcome.js#defaultTranscriptPaths`
   * uses (the lane lead AND its workers): the lane's lead `ctm_session_id` (program_lanes), every
   * `worker_sessions` row whose `parent_ctm_session_id` is that lead, and every reviewer session
   * (lane_final_reviews.worker_ctm_session_id); each id's transcript path is `agent_sessions.jsonl_path`.
   * A missing table/row simply yields no path — never an error (the arm keeps going; the runner records
   * a `missing` reason in transcripts/index.json).
   *
   * ONE session may own SEVERAL transcripts (a resumed session appends a new `agent_sessions` row), so
   * — exactly like `lane-outcome.js#defaultTranscriptPaths` — the DISTINCT non-empty paths are all kept:
   * one entry per distinct path, repeating the session id and role; a session with no row (or only blank
   * paths) is a single entry with `path: ''`.
   *
   * @returns {Promise<Array<{sessionId:string, role:'lead'|'worker'|'reviewer', path:string}>>}
   */
  async function listArmTranscripts({ ticketId, leadSessionId = '' } = {}) {
    if (!corePath) return [];
    const open = deps.openDb || ((file) => new (require('node:sqlite').DatabaseSync)(file, { readOnly: true, fileMustExist: true }));
    let db = null;
    try { db = open(corePath); } catch { return []; /* expected: no core.db yet — the lane retained nothing */ }
    try {
      const wanted = new Map(); // session id -> role (first role wins)
      const add = (id, role) => { const v = text(id); if (v && !wanted.has(v)) wanted.set(v, role); };
      let lead = text(leadSessionId);
      try {
        const row = db.prepare('SELECT ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(String(ticketId));
        if (row && row.ctm_session_id) lead = text(row.ctm_session_id);
      } catch { /* expected: no program_lanes table — fall back to the caller's lead id */ }
      add(lead, 'lead');
      // The lane's WORKERS are the sessions whose lead is the lane's own session.
      try {
        if (lead) {
          for (const row of db.prepare('SELECT ctm_session_id FROM worker_sessions WHERE parent_ctm_session_id = ?').all(lead)) {
            add(row.ctm_session_id, 'worker');
          }
        }
      } catch { /* expected: no worker_sessions table — the lane has no worker transcripts */ }
      // The lane's REVIEWERS (the final-review worker sessions), by ticket.
      try {
        for (const row of db.prepare('SELECT worker_ctm_session_id FROM lane_final_reviews WHERE ticket_id = ?').all(String(ticketId))) {
          add(row.worker_ctm_session_id, 'reviewer');
        }
      } catch { /* expected: no lane_final_reviews table — the lane has no reviewer transcripts */ }
      const ids = [...wanted.keys()];
      const pathsById = new Map(); // id -> distinct non-empty paths, in row order
      if (ids.length) {
        try {
          const placeholders = ids.map(() => '?').join(',');
          for (const row of db.prepare(`SELECT ctm_session_id, jsonl_path FROM agent_sessions WHERE ctm_session_id IN (${placeholders})`).all(...ids)) {
            const id = String(row.ctm_session_id);
            const p = text(row.jsonl_path).trim();
            if (!p) continue; // a blank path is not a transcript (matches lane-outcome.js#defaultTranscriptPaths)
            if (!pathsById.has(id)) pathsById.set(id, []);
            const list = pathsById.get(id);
            if (!list.includes(p)) list.push(p);
          }
        } catch { /* expected: no agent_sessions table — no transcript is readable for this lane */ }
      }
      // One entry per distinct path (a resumed session has several); a session with none is one '' entry.
      const entries = [];
      for (const id of ids) {
        const list = pathsById.get(id) || [];
        if (!list.length) entries.push({ sessionId: id, role: wanted.get(id), path: '' });
        else for (const p of list) entries.push({ sessionId: id, role: wanted.get(id), path: p });
      }
      return entries;
    } finally {
      try { db.close(); } catch { /* expected: the read-only handle was already closed */ }
    }
  }

  return {
    startProgram, setStaffing, readStaffing, listStaffingOptions, createLane, laneSnapshot, messageLane, endLane, endProgram,
    setDelegatePick, readDelegatePick, setDefaultRung, openSession, delegate, waitWorker, claudeVersion, listArmTranscripts,
    // fix-up 14: the transient-read retry counter the runner records as the RunRecord's `emRetries`.
    retryCount: () => readRetries,
    ctmPort: port, memdaPort: port + 1, emSessionId: emId, dataDir, coreDbPath: corePath,
    usageDbPath: dataDir ? `${dataDir}/usage.db` : '',
  };
}

module.exports = {
  createDevDriver,
  createLaneDriver,
  snapshotFromBoard,
  readLaneCore,
  assertSafePort,
  isTransientRead,
  PRIMARY_PORTS,
  NATIVE_ROUTES,
  WORKER_TERMINAL_STATUSES,
  READ_RETRY_ATTEMPTS,
  READ_RETRY_DELAYS_MS,
  DriverHttpError,
  DriverUnsupportedError,
};
