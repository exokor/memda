'use strict';

// The BOX side of the second vantage and the pool lease: the peer client the watchdog
// calls on the policy's `ask_peer` / `ask_lease` actions.
//
// Why the request travels box → hub rather than hub → box: at EMFILE a NEW socket fails but an
// ALREADY-OPEN one round-trips (measured). So the box asks its hub over the hub-bridge
// CONTROL websocket it already holds — the same link, no new transport and no new frame type.
// Every ask goes out with `machine: <hubInstanceId>` from `listHubs()`, which is what makes
// lib/hub-bridge-box.js `_matchHub` select that hub and take the plain `_send` lane (the relay and
// local-origin lanes, and therefore lib/hub-bridge.js RELAYABLE_OPS / MACHINE_SCOPED_RELAY_OPS, are
// not involved). The caller session is intentionally empty: the four ops are machine-scoped, and the
// hub's own identity for the request is the control link's attested machine id, never
// anything this module sends.
//
// Dependencies are injected so the peer is testable without a hub process: `call` / `listHubs` are
// lib/hub-bridge-box.js's own, `localLease` / `localAgentLease` are
// lib/hub-bridge-self-restart-op.js's in-process pair (the SAME pool ledger the machine's own
// restarts write), and `deadlineMs` defaults to the policy's VANTAGE_DEADLINE_MS.

const { DEFAULTS } = require('./self-restart-policy');

// One fixed label, never caller-supplied: the hub's audit/diagnostics can attribute the
// request to the watchdog without trusting anything the box says about itself.
const SOURCE = 'self-restart';

const VANTAGE_OP = 'selfRestart.vantage';
const LEASE_OP = 'selfRestart.lease';
const INCIDENT_OP = 'selfRestart.incident';
const AGENT_LEASE_OP = 'selfRestart.agentLease';

function noop() {}

function errText(err) {
  return (err && err.message) || String(err);
}

/** The hub identity a call is addressed to (`machine`), tolerating either spelling. */
function hubIdOf(hub) {
  if (!hub || typeof hub !== 'object') return '';
  return String(hub.hubInstanceId || hub.instanceId || hub.hubDisplayName || hub.displayName || '');
}

/**
 * Bound one promise with an unref'd timer. The watchdog already bounds each ask; this is the peer's
 * own backstop so a `call()` implementation that never settles cannot hang the tick.
 */
function bounded(promise, ms, onTimeout) {
  return new Promise((resolve) => {
    let done = false;
    /* deadline-exempt: the per-ask bound (VANTAGE_DEADLINE_MS), one per in-flight ask, unref'd and cleared the instant that ask settles; not a recovery or resume wait */
    const timerRef = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(onTimeout());
    }, ms);
    if (timerRef && typeof timerRef.unref === 'function') timerRef.unref();
    Promise.resolve(promise).then((value) => {
      if (done) return;
      done = true;
      clearTimeout(timerRef);
      resolve(value);
    }, (err) => {
      if (done) return;
      done = true;
      clearTimeout(timerRef);
      resolve(onTimeout(err));
    });
  });
}

/**
 * @param {object} deps
 *   call             `(req) => Promise<{ ok, result?, error? }>` — lib/hub-bridge-box.js `call`
 *   listHubs         `() => Array<{ hubInstanceId, hubDisplayName }>` — lib/hub-bridge-box.js `listHubs`
 *   localLease       `({ cause, restartId }) => Promise<{ verdict }>` — the in-process pool lease
 *   localAgentLease  `({ key }) => Promise<{ verdict }>` — the in-process agent lease
 *   now              clock, default Date.now
 *   log              `(event, meta)` sink, default noop
 *   deadlineMs       per-ask bound, default the policy's VANTAGE_DEADLINE_MS (10 s)
 */
function createSelfRestartPeer(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const call = typeof d.call === 'function' ? d.call : null;
  const listHubsFn = typeof d.listHubs === 'function' ? d.listHubs : null;
  const localLeaseFn = typeof d.localLease === 'function' ? d.localLease : null;
  const localAgentLeaseFn = typeof d.localAgentLease === 'function' ? d.localAgentLease : null;
  const now = typeof d.now === 'function' ? d.now : Date.now;
  const log = typeof d.log === 'function' ? d.log : noop;
  const deadlineMs = Number.isFinite(d.deadlineMs) && d.deadlineMs > 0 ? d.deadlineMs : DEFAULTS.VANTAGE_DEADLINE_MS;

  const NO_PEER = () => ({ verdict: 'no_peer', at: now(), hubs: [] });
  const LOCAL_FALLBACK = () => ({ verdict: 'local_fallback', at: now(), hubs: [] });

  /** The live hubs, never throwing: a broken lister is simply "no hub link". */
  function liveHubs() {
    if (!listHubsFn) return [];
    try {
      const listed = listHubsFn();
      return Array.isArray(listed) ? listed.filter((hub) => hub && typeof hub === 'object') : [];
    } catch (err) {
      log('self-restart.peer-list-hubs-failed', { error: errText(err) });
      return []; // expected: a machine with no hub link is exactly the no_peer / local_fallback case
    }
  }

  /** Fan one op out to every live hub, bounded, never rejecting. `[]` when there is no hub link. */
  async function askEveryHub(op, args) {
    const hubs = liveHubs();
    if (!hubs.length || !call) return [];
    const asks = hubs.map((hub) => bounded(
      (async () => {
        const hubInstanceId = hubIdOf(hub);
        try {
          const res = await call({ callerSessionId: '', op, args, machine: hubInstanceId, deadlineMs, source: SOURCE });
          if (res && res.ok === true) return { hubInstanceId, ok: true, result: res.result, at: now() };
          return { hubInstanceId, ok: false, error: (res && res.error) || { code: 'hub_unreachable' }, at: now() };
        } catch (err) {
          // REPORT: an unreachable hub is a named non-answer, never a thrown ask.
          log('self-restart.peer-hub-ask-failed', { op, hubInstanceId, error: errText(err) });
          return { hubInstanceId, ok: false, error: { code: 'hub_unreachable', message: errText(err) }, at: now() };
        }
      })(),
      deadlineMs,
      (err) => ({ hubInstanceId: hubIdOf(hub), ok: false, error: { code: err ? 'hub_unreachable' : 'hub_deadline' }, at: now() }),
    ));
    return Promise.all(asks);
  }

  /** A hub answer's payload, or null when the hub did not run the op (old hub `op_unknown`, timeout). */
  function payloadOf(answer) {
    return answer && answer.ok === true && answer.result && typeof answer.result === 'object' ? answer.result : null;
  }

  function codeOf(answer, payload) {
    if (payload && typeof payload.code === 'string' && payload.code) return payload.code;
    return String((answer && answer.error && answer.error.code) || 'hub_unreachable');
  }

  /**
   * Ask every live hub whether ITS row for this machine is reachable.
   * `confirmed` when every hub that answered says reached:false; `peer_disagrees` as soon as one
   * says reached:true; `no_peer` when no hub link exists, none answered inside the deadline, or the
   * only answers came from a hub too old to know the op (lib/hub-bridge.js answers `op_unknown`).
   */
  async function askVantage({ cause } = {}) {
    const answers = await askEveryHub(VANTAGE_OP, { cause });
    if (!answers.length) return NO_PEER();
    const hubs = answers.map((answer) => {
      const payload = payloadOf(answer);
      const reached = payload && typeof payload.reached === 'boolean' ? payload.reached : null;
      return {
        hubInstanceId: answer.hubInstanceId,
        reached,
        code: reached === null ? codeOf(answer, null) : codeOf(answer, payload),
        latencyMs: payload && Number.isFinite(payload.latencyMs) ? payload.latencyMs : null,
        url: String((payload && payload.url) || ''),
        at: payload && Number.isFinite(payload.at) ? payload.at : answer.at,
      };
    });
    if (hubs.some((hub) => hub.reached === true)) return { verdict: 'peer_disagrees', at: now(), hubs };
    if (hubs.some((hub) => hub.reached === false)) return { verdict: 'confirmed', at: now(), hubs };
    return { verdict: 'no_peer', at: now(), hubs };
  }

  /** The local half: an absent or throwing in-process lease is simply no opinion. */
  async function localLeaseVerdict(args) {
    if (!localLeaseFn) return null;
    try {
      const out = await localLeaseFn(args);
      return out && typeof out.verdict === 'string' ? out.verdict : null;
    } catch (err) {
      // REPORT: the in-process lease is best-effort; a failure must not block the hub answer.
      log('self-restart.peer-local-lease-failed', { error: errText(err) });
      return null;
    }
  }

  /**
   * The pool lease. Every hub that answers must grant; `pool_cap` outranks `pool_spacing`
   * outranks a grant. With no hub — or no usable answer — the verdict is `local_fallback`, and the
   * policy's own local budget decides. The machine's own in-process lease is ALWAYS consulted, so a
   * machine that is itself a hub is spaced against the boxes it granted (its ledger is the same
   * file), and its own denial is never overridden by a hub's grant.
   */
  async function askLease({ cause, restartId } = {}) {
    const localVerdict = await localLeaseVerdict({ cause, restartId });
    const answers = await askEveryHub(LEASE_OP, { cause, restartId: restartId == null ? null : String(restartId) });
    const hubs = answers.map((answer) => {
      const payload = payloadOf(answer);
      return {
        hubInstanceId: answer.hubInstanceId,
        verdict: payload && typeof payload.verdict === 'string' ? payload.verdict : null,
        code: payload ? '' : codeOf(answer, null),
        at: payload && Number.isFinite(payload.at) ? payload.at : answer.at,
      };
    });
    const remote = hubs.map((hub) => hub.verdict).filter((v) => typeof v === 'string');
    let verdict;
    if (!remote.length) verdict = 'local_fallback';
    else if (remote.includes('pool_cap')) verdict = 'pool_cap';
    else if (remote.includes('pool_spacing')) verdict = 'pool_spacing';
    else if (remote.every((v) => v === 'granted')) verdict = 'granted';
    else verdict = 'local_fallback';
    // Downgrade only: this machine's own ledger can refuse a lease the hub allowed, never the reverse.
    verdict = stricterLease(verdict, localVerdict);
    return { verdict, at: now(), hubs, local: localVerdict };
  }

  /**
   * Ask for one escalation launch. `per_key` outranks `pool_cap`; no hub (or no usable
   * answer) is `local_fallback`, where the local ledger applies AGENT_LOCAL_DAILY_CAP instead.
   */
  async function askAgentLease({ key } = {}) {
    const answers = await askEveryHub(AGENT_LEASE_OP, { key });
    const hubs = answers.map((answer) => {
      const payload = payloadOf(answer);
      return {
        hubInstanceId: answer.hubInstanceId,
        verdict: payload && typeof payload.verdict === 'string' ? payload.verdict : null,
        code: payload ? '' : codeOf(answer, null),
        at: payload && Number.isFinite(payload.at) ? payload.at : answer.at,
      };
    });
    const remote = hubs.map((hub) => hub.verdict).filter((v) => typeof v === 'string');
    let verdict;
    if (!remote.length) verdict = 'local_fallback';
    else if (remote.includes('per_key')) verdict = 'per_key';
    else if (remote.includes('pool_cap')) verdict = 'pool_cap';
    else if (remote.every((v) => v === 'granted')) verdict = 'granted';
    else verdict = 'local_fallback';
    return { verdict, at: now(), hubs };
  }

  /**
   * Hand the incident to the hub's launcher. Resolves `{ acked: false }` when no hub took it —
   * the caller (the watchdog's incident state) keeps `reported:false` and RESENDS on its next tick
   * until a hub acks; a resend is idempotent, the hub keys the stored incident by machine id.
   */
  async function reportIncident(incident) {
    const answers = await askEveryHub(INCIDENT_OP, incident);
    const acked = answers.find((answer) => {
      const payload = payloadOf(answer);
      return Boolean(payload && payload.acked === true);
    });
    if (!acked) {
      if (answers.length) log('self-restart.peer-incident-unacked', { hubs: answers.length });
      return { acked: false, hubInstanceId: '', at: now() };
    }
    return { acked: true, hubInstanceId: acked.hubInstanceId, at: now() };
  }

  return { askVantage, askLease, reportIncident, askAgentLease };
}

/** Ordering: pool_cap > pool_spacing > granted > local_fallback(no opinion). */
const LEASE_SEVERITY = Object.freeze({ pool_cap: 3, pool_spacing: 2, granted: 1, local_fallback: 0 });

/** The stricter of two verdicts, ignoring the no-opinion `local_fallback` from the local side. */
function stricterLease(remote, local) {
  if (typeof local !== 'string' || local === 'local_fallback') return remote;
  const a = LEASE_SEVERITY[remote] === undefined ? 0 : LEASE_SEVERITY[remote];
  const b = LEASE_SEVERITY[local] === undefined ? 0 : LEASE_SEVERITY[local];
  return b > a ? local : remote;
}

module.exports = {
  createSelfRestartPeer,
  SOURCE,
  VANTAGE_OP,
  LEASE_OP,
  INCIDENT_OP,
  AGENT_LEASE_OP,
};
