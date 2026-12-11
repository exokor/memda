'use strict';

// The installer's service-switch door asks the RUNNING CTM's restart gate before it
// stops/starts the service, so a `create-memda service` (or the Memda.app switch it drives) cannot cut
// a session's gate mid-run.
//
// Standalone BY CONSTRUCTION: the installer is a separate npm package, so this module requires NOTHING
// from packages/ctm. It copies only the FIELD NAMES the running CTM's `GET /api/instance/update-gate`
// answers with (packages/ctm/server/parts/52-restart-guard.js#apiInstanceUpdateGate) -- the same
// allowed/blocked fields the idle helper reads (packages/ctm/lib/fleet-idle-restart.js#gateBlockingCount):
//   * `ok === true` or `gate === 'clear'` -> nothing blocks (reason `allowed`);
//   * `active_sessions`                    -> how many sessions would be interrupted;
//   * `blocking_sessions: [{ id, label }]` -> those sessions; each `label` names one.
//
// A loopback `GET` is authorized by CTM's own auth wall (packages/ctm/lib/auth-context.js: an
// `isLoopback` request is `authenticated: true` with all scopes), so this module sends no bearer. It
// never restarts anything and never sends `force=true`: the gate is READ-ONLY here.

// The default wait: two hours. Long enough that an operator who runs the switch mid-session is not
// the one who has to watch it, short enough that a stuck gate does not hang a script forever.
const DEFAULT_WAIT_MS = 2 * 60 * 60 * 1000;
// The idle helper's own tick (packages/ctm/lib/fleet-idle-restart.js DEFAULTS.idlePollMs), kept in
// step so both doors read the same gate on the same cadence.
const DEFAULT_POLL_MS = 15000;

/** The real sleep, used only when a caller injects none (production always injects its own). */
function defaultSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** The one route this module reads. Loopback: no bearer, no query. */
function gateUrl(port) {
  return `http://127.0.0.1:${port}/api/instance/update-gate`;
}

/**
 * The transport failures that mean "this process has no CTM to ask": the connect(2) errnos of a dead
 * or absent loopback listener, plus the network guard's own pre-wire refusal. The guard
 * (packages/shared/network/external-network-guard.js) raises `CTM_PRIMARY_PORT_FROM_TEST` when a TEST
 * process dials a primary port at all; `packages/ctm/lib/dial-outcome.js` lists that code in
 * PRE_WIRE_CODES beside ECONNREFUSED, i.e. no byte reached a handler -- the same "there is no CTM
 * here" this reader needs. Anything else (a timeout, a reset, a 5xx, an unparsable body) is NOT in
 * this set and stays blocked (fail closed).
 */
const NO_CTM_CODES = Object.freeze(new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN',
  'EADDRNOTAVAIL', 'CTM_PRIMARY_PORT_FROM_TEST',
]));

/**
 * True when `error` (or its `cause`, or an `AggregateError.errors` entry) reports one of
 * {@link NO_CTM_CODES} -- "nothing answered on that port". Node's `fetch` wraps the socket error: the
 * top-level `TypeError` carries no code, and the code sits on `error.cause`.
 */
function isNoCtm(error) {
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return false;
    seen.add(node);
    if (typeof node.code === 'string' && NO_CTM_CODES.has(node.code)) return true;
    if (Array.isArray(node.errors) && node.errors.some(walk)) return true;
    return walk(node.cause);
  };
  return walk(error);
}

/** One human sentence for a fetch/HTTP fault, never a secret. */
function describeError(error) {
  const cause = error && error.cause;
  const code = (cause && cause.code) || (error && error.code);
  const message = String((error && error.message) || error);
  return code ? `${code} (${message})` : message;
}

/**
 * The sessions a blocked gate names, and the count. `active_sessions` is the gate's own count (the
 * same field the idle helper reads); `blocking_sessions` provides the labels. A blocked gate with no
 * countable sessions (a create / boot restore / in-flight backup) still counts as one, and falls back
 * to the gate's `reason` as its name so the line is never empty.
 */
function blockerInfo(json) {
  const sessions = Array.isArray(json.blocking_sessions) ? json.blocking_sessions.filter(Boolean) : [];
  const labels = sessions.map((session) => String((session && (session.label || session.id)) || '').trim()).filter(Boolean);
  const count = Number(json.active_sessions);
  if (labels.length === 0 && json.reason) labels.push(String(json.reason));
  // The running CTM always names its refusal (a reason, or session rows with a label); a gate that
  // names nothing still gets one line, so the operator-facing message is never "(  )".
  if (labels.length === 0) labels.push('unknown blocker');
  return { count: Number.isFinite(count) && count > 0 ? count : labels.length, labels };
}

/**
 * Read the gate once. NEVER throws and never rejects:
 *   { kind: 'no_ctm' }                        nothing answered on the port (NO_CTM_CODES) -- nothing
 *                                             to interrupt
 *   { kind: 'clear' }                         ok:true / gate:'clear'
 *   { kind: 'blocked', count, labels }        a 409 refusal (the normal blocked answer)
 *   { kind: 'error', message }                a 5xx, a non-JSON body, an unparsable one, a timeout
 * A 200 whose body is not the clear shape is also `error` (fail closed, never "clear").
 */
async function readGate(fetchImpl, port) {
  let res;
  try {
    res = await fetchImpl(gateUrl(port), { method: 'GET', headers: { accept: 'application/json' } });
  } catch (error) {
    if (isNoCtm(error)) return { kind: 'no_ctm' };
    return { kind: 'error', message: describeError(error) };
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* expected: a non-JSON body (a 5xx page, a proxy) is unreadable -> blocked, never "clear" */
    json = null;
  }
  const status = Number(res.status);
  if (status !== 200 && status !== 409) return { kind: 'error', message: `HTTP ${status}` };
  if (!json || typeof json !== 'object') return { kind: 'error', message: `HTTP ${status} (unparsable body)` };
  if (json.ok === true || json.gate === 'clear') return { kind: 'clear' };
  return { kind: 'blocked', ...blockerInfo(json) };
}

/**
 * Ask the running CTM's restart gate and wait for it to allow the service switch.
 *
 * @param {object}   o
 * @param {number|string} o.port      the running CTM's port (the SAME `port` planServiceInstall uses)
 * @param {Function} [o.fetchImpl]    fetch seam (tests inject one)
 * @param {Function} [o.sleep]        sleep seam, ms -> Promise (tests inject one)
 * @param {Function} [o.now]          clock seam, ms
 * @param {number}   [o.waitMs]       how long `wait` mode may block (default 2 h)
 * @param {number}   [o.pollMs]       `wait` mode's poll cadence (default 15 s)
 * @param {'wait'|'no_wait'|'restart_anyway'} [o.mode]
 * @param {Function} [o.log]          one line per progress/fault (default console.error)
 * @returns {Promise<{ proceed: boolean, reason: 'no_ctm'|'allowed'|'restart_anyway'|'no_wait'|'deadline', blockers: string[] }>}
 *
 * `mode`:
 *   'wait'          poll until allowed or `waitMs` passes; NEVER forces (`deadline` -> proceed:false)
 *   'no_wait'       read once; a blocked gate returns `{proceed:false, reason:'no_wait'}`
 *   'restart_anyway' read once, log the blockers it overrides, and proceed (`restart_anyway`)
 * No running CTM -> `{proceed:true, reason:'no_ctm'}` in every mode (nothing to interrupt).
 */
async function waitForServiceGate({
  port,
  fetchImpl = fetch,
  sleep = defaultSleep,
  now = Date.now,
  waitMs = DEFAULT_WAIT_MS,
  pollMs = DEFAULT_POLL_MS,
  mode = 'wait',
  log = console.error,
} = {}) {
  const deadline = now() + waitMs;
  let lastKey = null;
  let loggedError = false;
  for (;;) {
    const read = await readGate(fetchImpl, port);
    if (read.kind === 'no_ctm') return { proceed: true, reason: 'no_ctm', blockers: [] };
    if (read.kind === 'clear') return { proceed: true, reason: 'allowed', blockers: [] };
    const labels = read.kind === 'blocked' ? read.labels : [];
    if (read.kind === 'error' && !loggedError) {
      loggedError = true;
      log(`cannot read the CTM restart gate on port ${port} (${read.message}) — treating the service switch as blocked`);
    }
    // restart_anyway is the operator's explicit override: it skips the wait, but still READS the gate
    // and names what it overrides (the ledger is the running CTM's, not this module's).
    if (mode === 'restart_anyway') {
      log(`--restart-anyway: switching the service over ${labels.length} blocker(s): ${labels.join(', ')}`);
      return { proceed: true, reason: 'restart_anyway', blockers: labels };
    }
    if (mode === 'no_wait') return { proceed: false, reason: 'no_wait', blockers: labels };
    // mode 'wait': one progress line per CHANGED blocker set (a steady set writes one line, not one per tick).
    if (read.kind === 'blocked') {
      const key = labels.join('\u0000');
      if (key !== lastKey) {
        lastKey = key;
        log(`Waiting for ${read.count} session(s) to go idle before switching the service: ${labels.join(', ')}`);
      }
    }
    if (now() >= deadline) return { proceed: false, reason: 'deadline', blockers: labels };
    await sleep(pollMs);
  }
}

module.exports = { DEFAULT_WAIT_MS, DEFAULT_POLL_MS, waitForServiceGate };
