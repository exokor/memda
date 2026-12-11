'use strict';

// The hub-side fleet fseventsd
// watch.
//
// Why it exists: every box already runs the health monitor (lib/host-fsevents-monitor.js)
// and serves its last row at `GET /api/host/fsevents-health` (lib/api/host-stats.js). The monitor's
// only alert is a desktop notification on the BOX, and nobody is looking at that screen: a box
// can sit degraded for a long time and the
// hub never knew. This module reads each box's health on the existing machine sweep and raises the
// HUB's own desktop notification on a transition to degraded.
//
// Rules it obeys:
//   * read-only: it never writes to a box, never signals anything, and only ever GETs
//     `/api/host/fsevents-health` — the remedy is PRINTED for the human to run on the box;
//   * one round per FLEET_FSEVENTS_MIN_INTERVAL_MS and only on the leader — a follower (a box, or a
//     /ctm-dev instance) and a hot tick both return before ANY fetch;
//   * SCOPE: the
//     round is scoped to the CALLER'S LIVE admitted-target selector and its live per-target
//     predicate, both REPLACED on every invocation and re-read on both sides of every awaited window:
//     before each dispatch — including one FINAL SYNCHRONOUS row/admission/URL check in the SAME
//     continuation as the request, placed after the per-peer credential was built, because building
//     that credential runs caller code; after each response — where the response is also BOUND to the
//     requested URL, so a row re-pointed while its response was outstanding cannot publish the old
//     endpoint's health under the new endpoint's identity; and across each local append. An absent/
//     malformed/throwing selector — or a missing/unusable predicate — is NOBODY: this monitor never
//     reads `undefined` as "all", and an explicit id list alone is a sender's intent, not a current
//     admission. A peer that withdraws mid-round is SKIPPED (its remaining peers still get their
//     turn); a lost local authority STOPS the round. "Am I the fleet leader?" is a LOCAL per-machine
//     fact, so it is NOT a population bound on its own: the scope is what keeps k hubs from each
//     dialling all N boxes;
//   * ONE round in flight per watch: a caller arriving while a round runs joins that round's promise
//     rather than starting a second loop, even when a round's own per-box timeouts outlast the cadence;
//   * one page per (machine, box fseventsd pid) per FLEET_NOTIFY_MIN_GAP_MS, so a flapping box
//     cannot page every 10 min;
//   * only a TRANSITION appends a row (degraded->healthy, healthy/unknown->degraded), EXCEPT that a box
//     that STAYS degraded appends one `reminder: true` row and re-pages every FLEET_REMIND_MS, so a
//     silently-worsening box cannot go unnoticed for days; every other steady state appends
//     nothing. An unreachable box (transport error, non-2xx incl. 404 fsevents_monitor_off,
//     non-JSON body, body without `state`) records `{reachable:false}` in memory only — no row, no
//     notification and no state change, so a box that is merely restarting cannot flap the hub;
//   * the hub's memory survives a CTM restart (same shape as the host monitor's): the tail of the hub's
//     own JSONL is replayed once, so a hub restart does not re-page the box it already paged;
//   * sweepOnce NEVER throws: a fault is a missed round, and the next sweep retries.

const fs = require('node:fs');
const path = require('node:path');

const { resolveAmbientTargetIds } = require('./population-runtime');
// The default transport for the per-box health GET (packages/shared/network/egress-proxy.js).
const { meshFetch } = require('@memda/shared/network/egress-proxy');
// The paged name is the ONE policy's
// label for the box — never its instance id.
const { ownerNameOf } = require('./machine-owner-label');

/**
 * The DEFAULT transport a
 * caller gets when it injects no `fetchImpl` SIGNS a pool-bearer dial at the shared signing seam
 * (lib/peer-sign.js `signPeerDialInit` -> `signOutboundPeerHeaders`), so a box that was never wired
 * with a composition-root fetch still sends a provable identity instead of an unsigned pool bearer.
 * `signPeerDialInit` is additive and non-throwing: a dial with no peer credential, one already signed,
 * or one whose body is not yet known comes back byte-for-byte as `meshFetch` would send it. Required
 * lazily so this module stays free of the peer-sign leaf at load time (no import cycle).
 *
 * @param {string} url
 * @param {object} [init]
 */
function defaultPeerFetch(url, init) {
  return meshFetch(url, require('./peer-sign').signPeerDialInit(url, init));
}

const FLEET_FSEVENTS_MIN_INTERVAL_MS = 10 * 60_000;   // at most one round per 10 min
const FLEET_NOTIFY_MIN_GAP_MS = 6 * 60 * 60_000;      // one page per (machine, box fseventsd pid) per 6 h
// A box that STAYS degraded re-pages every 24 h — the
// transition-only design paged once and then went silent for days.
const FLEET_REMIND_MS = 24 * 60 * 60_000;             // repeat the page every 24 h while a box stays degraded
const FLEET_FSEVENTS_TIMEOUT_MS = 10_000;             // per box GET
// Low-connectivity: the per-box health GET follows that box's measured RTO
// (5 RTO, ceiling 30 s); the constant above stays the floor.
const FLEET_FSEVENTS_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });
const lqWiring = require('./link-quality-wiring');
const REHYDRATE_MAX_BYTES = 1024 * 1024;              // tail of the hub's JSONL, read once
const HEALTH_PATH = '/api/host/fsevents-health';      // the box's read-only health route

// The human remedy. CTM never runs it (SIP refuses a tool's kickstart and the root CLAUDE.md forbids
// escalation from tools), so the alert NAMES it instead.
const REMEDY = 'sudo kill -TERM $(pgrep -x fseventsd)';
const MB = 1024 ** 2;

// fleet-hub.js `_joinUrl` (:382) and `_timeoutSignal` (:394), copied rather than imported: fleet-hub
// exports neither, and the join/timeout shapes must not drift apart.
function joinUrl(baseUrl, pathname) {
  const base = String(baseUrl == null ? '' : baseUrl).trim().replace(/\/+$/, '');
  if (!base) return '';
  try {
    return new URL(pathname, base).toString();
  } catch {
    // expected: an unparseable machine url is a dial failure, never a throw out of a sweep
    return '';
  }
}

/** The codebase's sanctioned non-timer deadline (machines.js:157 and friends). */
function timeoutSignal(ms) {
  return (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
    ? AbortSignal.timeout(ms)
    : undefined;
}

// Read semantics, copied from host-fsevents-monitor.js `defaultReadLogTail` (the monitor
// does not export it, and this module must not edit that file): the tail of the JSONL, at most `maxBytes`,
// as a string. A missing or unreadable file is '' (nothing is remembered yet), never a throw — a
// rehydration that cannot read is the previous behaviour, which is the safe fallback. When the read
// started mid-file the first, partial line is dropped.
async function defaultReadLogTail(filePath, maxBytes) {
  try {
    const { size } = await fs.promises.stat(filePath);
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return '';
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      const text = buffer.subarray(0, bytesRead).toString('utf8');
      if (start === 0) return text;
      const newline = text.indexOf('\n');
      return newline === -1 ? '' : text.slice(newline + 1);
    } finally {
      await handle.close();
    }
  } catch {
    /* expected: ENOENT/EACCES/EIO on the hub's own JSONL means "nothing remembered"; a
       rehydration that cannot read is the previous behaviour, which is the safe fallback */
    return '';
  }
}

// One JSON object per line; a line that is not JSON is skipped (a torn final line from an
// interrupted append is the only realistic source).
function parseRows(text) {
  const rows = [];
  for (const line of String(text == null ? '' : text).split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      /* expected: a torn final line from an interrupted append is not a row */
    }
  }
  return rows;
}

function toText(value) {
  return String(value === null || value === undefined ? '' : value);
}

// ---------------------------------------------------------------------------------------------
// The page and reminder module-scope pieces. They live out here so
// `createFleetFsEventsWatch` stays inside its function-size budget; the watch hands them its own
// memory and effects (see the `maybeRemind` binding inside it).
// ---------------------------------------------------------------------------------------------

// The one footprint rendering both the transition and the reminder page use.
function footprintOf(footprintBytes) {
  return Number.isFinite(footprintBytes) ? `${Math.round(footprintBytes / MB)} MB` : '? MB';
}

// One best-effort desktop notification. A throw and a rejected promise are the same class — reported
// host-side, never allowed to break the sweep. The notifier is passed in, so the watch's injected
// `notify` (or the real desktop one) stays the caller's choice.
function sendNotify(notify, title, body) {
  try {
    const result = notify(title, body);
    if (result && typeof result.catch === 'function') {
      // REPORT: an async notify is the same class as a throw — best-effort evidence beside the row.
      result.catch((err) => console.warn(`[fleet-fsevents] notify failed: ${toText(err && err.message) || toText(err)}`));
    }
  } catch (err) {
    // REPORT: a notification failure must never break the sweep — the row and the state stand.
    console.warn(`[fleet-fsevents] notify failed: ${toText(err && err.message) || toText(err)}`);
  }
}

// At most one page per (machine, box fseventsd pid) per FLEET_NOTIFY_MIN_GAP_MS. The mark lands
// BEFORE the call, so a notify that throws cannot turn a thrown page into a re-page loop. `notifiedAt`
// (the watch's page memory) and `notify` are the watch's, passed in so this pure page lives out here.
function maybeNotify(notifiedAt, notify, name, reason, footprintBytes, key, at) {
  if (at - (notifiedAt.get(key) || 0) < FLEET_NOTIFY_MIN_GAP_MS) return;
  notifiedAt.set(key, at);
  sendNotify(notify, `fseventsd degraded on ${name}`, `${reason}; footprint ${footprintOf(footprintBytes)}. On ${name} run: ${REMEDY}`);
}

// The 24 h reminder page's title and body — pure, so the ONE format a human reads (the same
// footprint rendering and remedy tail as the transition page) lives in a single place. The title says
// "still degraded" so a reminder is not mistaken for a fresh transition.
function reminderPage(name, reason, footprintBytes, degradedSince, at) {
  const hours = Math.floor((at - degradedSince) / 3_600_000);
  return {
    title: `fseventsd still degraded on ${name}`,
    body: `${reason}; degraded for ${hours} h; footprint ${footprintOf(footprintBytes)}. On ${name} run: ${REMEDY}`,
  };
}

// Fold ONE rehydrated `remote-health` row into the reminder memory. A `reminder: true` row is
// NOT a transition — it leaves `degradedSince` alone (or restores it from the row's own field when the
// transition row is outside the tail) and records the newest reminder; any other degraded row IS the
// transition, and a healthy row clears both maps. `stretchOldestAt` carries the oldest `at` seen in the
// machine's CURRENT degraded stretch — the fallback for a tail that no longer holds the
// transition row, never 0 and never now.
function foldReminderFacts(degradedFacts, stretchOldestAt, machineId, row, state, at) {
  if (state === 'healthy') {
    degradedFacts.delete(machineId);
    stretchOldestAt.delete(machineId);
    return;
  }
  if (row.reminder === true) {
    const facts = degradedFacts.get(machineId) || { degradedSince: null, lastReminderAt: 0 };
    if (!Number.isFinite(facts.degradedSince)) {
      facts.degradedSince = Number.isFinite(row.degradedSince)
        ? row.degradedSince
        : (stretchOldestAt.has(machineId) ? stretchOldestAt.get(machineId) : at);
    }
    if (at !== null) facts.lastReminderAt = at;
    degradedFacts.set(machineId, facts);
  } else {
    degradedFacts.set(machineId, { degradedSince: at, lastReminderAt: 0 });
  }
  if (at !== null && !stretchOldestAt.has(machineId)) stretchOldestAt.set(machineId, at);
}

// The steady-state reminder, built over the watch's own memory (`degradedFacts`, `notifiedAt`)
// and effects (`appendRow`, `isCurrentEndpoint`, `notify`). Called only when the machine is ALREADY
// remembered degraded with the SAME box fseventsd pid. Returns the reminder row (or null) and the fresh
// fence verdict, exactly as the transition path does.
function makeReminder({ degradedFacts, notifiedAt, appendRow, isCurrentEndpoint, notify }) {
  return async function maybeRemind(instanceId, name, reason, footprintBytes, pid, at, previous, fence, requestedUrl) {
    let facts = degradedFacts.get(instanceId) || null;
    if (!facts || !Number.isFinite(facts.degradedSince)) {
      // No usable `degradedSince` — its transition row fell outside the rehydrated tail — counts
      // from the oldest `at` the memory holds, never 0 and never `at`. PERSIST the fallback NOW: `at` and
      // the round's own `states.set` refresh the remembered `at` on every 10-minute round, so re-deriving
      // it each round would restart the 24 h count and the reminder could never fire.
      facts = {
        degradedSince: Number.isFinite(previous.at) ? previous.at : at,
        lastReminderAt: facts && Number.isFinite(facts.lastReminderAt) ? facts.lastReminderAt : 0,
      };
      degradedFacts.set(instanceId, facts);
    }
    const degradedSince = facts.degradedSince;
    const lastReminderAt = Number.isFinite(facts.lastReminderAt) ? facts.lastReminderAt : 0;
    if (at - Math.max(degradedSince, lastReminderAt) < FLEET_REMIND_MS) return { row: null, verdict: 'ok' };
    // The in-memory mark lands BEFORE the append: a failed write must not let the next 10-minute round
    // page again, and recording `at` in `notifiedAt` keeps a pid flap right after a reminder from paging
    // again inside 6 h.
    degradedFacts.set(instanceId, { degradedSince, lastReminderAt: at });
    notifiedAt.set(`${instanceId}:${pid}`, at);
    const row = {
      kind: 'remote-health', at, machineId: instanceId, machine: name, state: 'degraded', reason, footprintBytes,
      fseventsdPid: pid, reminder: true, degradedSince,
    };
    await appendRow(row);
    // The awaited append window just closed: re-read the fence BEFORE the page, then the same final
    // synchronous check the transition page uses — a revocation or a re-point in the hand-off pages nobody.
    const verdict = await fence();
    if (verdict === 'ok' && isCurrentEndpoint(instanceId, requestedUrl)) {
      const page = reminderPage(name, reason, footprintBytes, degradedSince, at);
      sendNotify(notify, page.title, page.body);
    }
    return { row, verdict };
  };
}

// RemoteHealthRow (appended to the hub's JSONL — the same file the host monitor writes):
//   { kind:'remote-health', at, machineId, machine, state:'degraded'|'healthy', reason,
//     footprintBytes, fseventsdPid }
// A steady-degraded REMINDER row carries `reminder:true` and the `degradedSince` it counts from.
// `fetchImpl`'s default is `defaultPeerFetch` — `meshFetch` (the global `fetch`
// while no env proxy is active, `directFetch` once one is, so a box read is never hairpinned) wrapped
// in the signing seam, so the default path signs a pool-bearer dial.
// An injected `fetchImpl` is untouched.
function createFleetFsEventsWatch({
  fetchImpl = defaultPeerFetch,
  peerHeadersFor = null,
  notify = require('./desktop-notify').notifyDesktop,
  logPath = require('./host-fseventsd-sampler').DEFAULT_LOG_PATH,
  readLogTail = defaultReadLogTail,
  now = Date.now,
  env = process.env,
  dataDir = '',
  isLeader = () => require('./fleet-hub').isFleetLeader({ dataDir, env }),
} = {}) {
  const resolvedLogPath = logPath;

  // `${machineId}:${box fseventsd pid}` -> the `at` of the last page for that box pid.
  const notifiedAt = new Map();
  // machineId -> the snapshot record ({state, reason, footprintBytes, fseventsdPid, at, reachable}).
  const states = new Map();
  const degradedFacts = new Map(); // machineId -> `{degradedSince, lastReminderAt}` — see `makeReminder`
  let lastRoundAt = 0;

  // scope: the LIVE inputs of the current round. The module singleton below is created ONCE (it
  // owns the round stamp and the per-machine memory), so the admitted-target selector and the machine
  // list are held MUTABLY here and refreshed by every `sweepOnce` call — a getter captured at
  // construction would be stale the first time the runtime's admission changed, and the in-flight
  // round's REMAINING dispatches must see the newest scope, not the first caller's closure.
  const live = { machines: [], selfInstanceId: undefined, ambientTargetIds: undefined, isAdmittedTarget: undefined };
  // single-flight: the promise of the ONE round in flight, or null. A caller arriving mid-round
  // joins this promise instead of starting a second loop/`fetch` chain.
  let activeRound = null;

  /**
   * The CURRENT admitted target ids, resolved strictly and FAIL-CLOSED. `resolveAmbientTargetIds`
   * keeps its legacy "an OMITTED selector is the caller's explicit demand" contract for diagnostic
   * callers; THIS automatic monitor must not inherit it, so a `null` answer (absent/null selector) is
   * read as NOBODY — never as "the whole registry". Malformed, non-array and throwing answers are
   * already `[]`.
   *
   * A missing/UNUSABLE predicate is NOBODY too: an explicit list of ids is a SENDER's intent, not a
   * CURRENT admission, so it may only be used through the runtime's live per-target predicate — and a
   * predicate that is ABSENT, `null` or not a function makes the whole scope EMPTY rather than falling
   * back to the raw list (the guard below). Only an explicit `true` from that predicate admits (a
   * throw reads as not admitted).
   */
  function currentScopeIds() {
    if (typeof live.isAdmittedTarget !== 'function') return [];
    const ids = resolveAmbientTargetIds(live.ambientTargetIds, live.isAdmittedTarget);
    return ids === null ? [] : ids;
  }

  /** This box's own instance id, from an injected string/accessor. A throwing accessor reads as ''. */
  function currentSelfId() {
    try {
      const raw = typeof live.selfInstanceId === 'function' ? live.selfInstanceId() : live.selfInstanceId;
      return typeof raw === 'string' ? raw : '';
    } catch {
      return ''; // expected: an identity that will not resolve never widens (or narrows) the scope
    }
  }

  /**
   * The CURRENT registry row for one instance id that is a legitimate AMBIENT target right now
   * (`enabled && transport !== 'reach' && url`, and not this box), or null. Read fresh on EVERY call
   * — never a row captured before an await — so a withdrawal, a disable, a transport change or a
   * re-pointed URL landed while a round was parked is honoured, and a stale row's URL is never dialled.
   */
  function currentTargetRow(instanceId) {
    if (!instanceId || instanceId === currentSelfId()) return null;
    const list = Array.isArray(live.machines) ? live.machines : [];
    for (const machine of list) {
      if (!machine || !machine.enabled || machine.transport === 'reach' || !machine.url) continue;
      if (toText(machine.instanceId) === instanceId) return machine;
    }
    return null;
  }

  /**
   * The ORDERED instance ids this round may dial: the current legitimate rows, minus this box, deduped
   * by instance id, intersected with the admitted scope. Resolved fresh on every call (never memoized)
   * so a scope refresh between calls is honoured. Membership is a Set, so the per-target re-checks
   * below stay cheap.
   */
  function currentTargets() {
    const list = Array.isArray(live.machines) ? live.machines : [];
    const scope = new Set(currentScopeIds());
    if (!scope.size) return [];
    const self = currentSelfId();
    const targets = [];
    const seen = new Set();
    for (const machine of list) {
      if (!machine || !machine.enabled || machine.transport === 'reach' || !machine.url) continue;
      const instanceId = toText(machine.instanceId);
      if (!instanceId || instanceId === self || seen.has(instanceId) || !scope.has(instanceId)) continue;
      seen.add(instanceId);
      targets.push(instanceId);
    }
    return targets;
  }

  /**
   * The CURRENT dial URL of one instance id — the health URL its current registry row joins to, or
   * `null` when that row is gone, unusable, or not dialable at all. Compared against the URL a response
   * CAME FROM, so a row re-pointed while its response was outstanding cannot publish the OLD endpoint's
   * health under the NEW endpoint's identity.
   */
  function currentEndpointUrl(instanceId) {
    const row = currentTargetRow(instanceId);
    if (!row) return null;
    return joinUrl(row.url, HEALTH_PATH) || null;
  }

  /**
   * A SYNCHRONOUS fence — no `await` anywhere in it — for the last check before a request or an
   * in-memory state write: is this target a current, admitted, dialable row RIGHT NOW? Used in the same
   * continuation as the operation it guards, so caller code that ran during an awaited window cannot
   * leave a stale dial or a stale publication behind.
   */
  function isCurrentTarget(instanceId) {
    return currentScopeIds().includes(instanceId) && !!currentTargetRow(instanceId);
  }

  /**
   * The SYNCHRONOUS "may I publish for this target?" check: a current, admitted row AND the endpoint the
   * body came from is still that row's endpoint (`requestedUrl` null/absent means "nothing was dialled"
   * — a non-dialable current row, which the callers treat as unreachable). Deliberately composed of the
   * two checks above and used immediately before every state write and every page, in the same
   * continuation as the effect, so an awaited hand-off cannot publish stale state for a target that was
   * revoked or re-pointed while the helper was resolving.
   */
  function isCurrentEndpoint(instanceId, requestedUrl) {
    if (!isCurrentTarget(instanceId)) return false;
    return !requestedUrl || requestedUrl === currentEndpointUrl(instanceId);
  }

  /**
   * The dispatch/publication fence, re-read LIVE on BOTH sides of the awaited role check. Returns:
   *
   *   'ok'   — the current row is a legitimate, currently-admitted target and this box still leads;
   *   'skip' — THIS target is no longer dialable (withdrawn/disabled/reach/url-less row, changed
   *            identity, or a revoked admission). Conservative, and deliberately a SKIP rather than a
   *            STOP: a peer withdrawing must not starve the still-admitted peers queued behind it;
   *   'stop' — this box no longer leads at all (or the role could not be read), so the round ends:
   *            nothing is dialled and nothing is published from here on.
   *
   * The scope and the row are read AGAIN after `await isLeader()`: a revocation that landed while the
   * role check was resolving must not authorize a request. An already-sent request cannot be undone;
   * no NEW one is issued after a non-'ok' verdict.
   */
  async function dispatchVerdict(instanceId) {
    if (!currentTargetRow(instanceId) || !currentScopeIds().includes(instanceId)) return 'skip';
    let leader = false;
    try {
      leader = !!(await isLeader());
    } catch {
      return 'stop'; // expected: an unreadable role is a LOST authority, never a licence to dial
    }
    if (!leader) return 'stop';
    // Re-read both halves AFTER the await — see the doc block above.
    if (!currentTargetRow(instanceId) || !currentScopeIds().includes(instanceId)) return 'skip';
    return 'ok';
  }

  // Rebuild the memory from the tail of the hub's own JSONL, oldest row first. Rows from the
  // host monitor's own samples (`sample`/`health`/`warn`) share the file and are ignored — only
  // `remote-health` rows carry this watch's state. An unreachable box is NOT remembered as
  // reachable: `reachable` is re-derived on the next answering sweep.
  function rehydrateFromTail(text) {
    // machineId -> the OLDEST `at` seen in the machine's CURRENT degraded stretch. It is the
    // fallback `degradedSince` for a tail that no longer holds the transition row — never 0, never now.
    const stretchOldestAt = new Map();
    for (const row of parseRows(text)) {
      if (!row || typeof row !== 'object' || row.kind !== 'remote-health') continue;
      const machineId = toText(row.machineId);
      if (!machineId) continue;
      const state = row.state === 'degraded' ? 'degraded' : 'healthy';
      const pid = Number.isFinite(row.fseventsdPid) ? row.fseventsdPid : null;
      const at = Number.isFinite(row.at) ? row.at : null;
      states.set(machineId, {
        state,
        reason: typeof row.reason === 'string' ? row.reason : null,
        footprintBytes: Number.isFinite(row.footprintBytes) ? row.footprintBytes : null,
        fseventsdPid: pid,
        at,
        reachable: true,
      });
      if (state === 'degraded' && pid !== null && at !== null) {
        notifiedAt.set(`${machineId}:${pid}`, at);
      }
      // The reminder memory for this row (a `reminder: true` row is not a transition).
      foldReminderFacts(degradedFacts, stretchOldestAt, machineId, row, state, at);
    }
  }

  // Started at construction and awaited at the top of every sweepOnce (already resolved after the
  // first, so later sweeps pay nothing). The IIFE swallows everything: a rehydration failure is
  // exactly the previous behaviour (start clean), never a reason to fail a sweep.
  const rehydrated = (async () => {
    try {
      rehydrateFromTail(toText(await readLogTail(resolvedLogPath, REHYDRATE_MAX_BYTES)));
    } catch (err) {
      // REPORT: a readLogTail that throws is the same class as an unreadable file — nothing is
      // remembered and the watch starts clean; stderr keeps the failure visible.
      console.warn(`[fleet-fsevents] rehydrate failed: ${toText(err && err.message) || toText(err)}`);
    }
  })();

  // REPORT: an unwritable JSONL must not fail the sweep — the page still goes out, and the next
  // transition retries the write. stderr keeps the failure visible.
  async function appendRow(row) {
    try {
      await fs.promises.mkdir(path.dirname(resolvedLogPath), { recursive: true });
      await fs.promises.appendFile(resolvedLogPath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    } catch (err) {
      console.warn(`[fleet-fsevents] log write failed: ${toText(err && err.message) || toText(err)}`);
    }
  }

  // HANDLE at this boundary: a box that cannot answer is unreachable, never a state change — the
  // previous state (if any) is preserved and only `reachable` flips.
  function markUnreachable(machineId) {
    const previous = states.get(machineId);
    if (previous) {
      previous.reachable = false;
      return;
    }
    states.set(machineId, {
      state: null,
      reason: null,
      footprintBytes: null,
      fseventsdPid: null,
      at: null,
      reachable: false,
    });
  }

  const maybeRemind = makeReminder({ degradedFacts, notifiedAt, appendRow, isCurrentEndpoint, notify });

  // ONE box's network read. This function OWNS the dispatch fence, so the LAST scope check and the
  // actual GET sit in the SAME continuation with no `await` between them:
  //
  //   1. build the per-peer credential from the CURRENT row — `peerHeadersFor` is CALLER code, so it
  //      may revoke an admission, demote the role, disable the row or re-point its URL;
  //   2. re-read the CURRENT row, the admission and the role (the awaited window) — `dispatchVerdict`;
  //   3. a FINAL SYNCHRONOUS row/admission/URL validation, then the GET.
  //
  // A row re-pointed during either window is dialled at its CURRENT url — a captured stale row is never
  // dialled, and no request is issued after a revocation that landed in the credential window.
  //
  // Returns `{ kind:'answer', body, url }` when the box answered something this watch understands and
  // `{ kind:'unreachable', url }` for every transport/non-2xx/parse/shape failure — `url` is the URL
  // that was dialled (`null` when nothing could be dialled at all), so the caller can bind the answer to
  // the endpoint it came from. The fence outcomes `{ kind:'skip' }` / `{ kind:'stop' }` pass through
  // unchanged, with the round's SKIP-vs-STOP meaning.
  async function readMachine(instanceId) {
    if (!currentTargetRow(instanceId)) return { kind: 'skip' };
    const headers = { Accept: 'application/json' };
    if (typeof peerHeadersFor === 'function') Object.assign(headers, peerHeadersFor(instanceId) || {});

    // The credential window just closed: the callback above may have withdrawn or re-pointed the row,
    // so the scope, the row and the role are re-read HERE rather than trusted from before the headers.
    const verdict = await dispatchVerdict(instanceId);
    if (verdict === 'stop') return { kind: 'stop' };
    if (verdict !== 'ok') return { kind: 'skip' };

    // FINAL SYNCHRONOUS validation — no `await` between this block and the GET below. A target that
    // just went away is a SKIP (nothing is dialled, nothing is published); a target that is still
    // current but has no dialable URL is the base module's "unreachable" (transport-less watch, or an
    // unparseable url), so a malformed row still records `reachable:false` exactly as before.
    if (!currentScopeIds().includes(instanceId)) return { kind: 'skip' };
    const row = currentTargetRow(instanceId);
    if (!row) return { kind: 'skip' };
    const url = typeof fetchImpl === 'function' ? joinUrl(row.url, HEALTH_PATH) : '';
    if (!url) return { kind: 'unreachable', url: null };

    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers,
        // This box's measured RTO stretches the read; the constant is the floor.
        signal: timeoutSignal(lqWiring.linkBudgetMs(instanceId, FLEET_FSEVENTS_TIMEOUT_MS, FLEET_FSEVENTS_BUDGET)),
      });
    } catch {
      // HANDLE: the box did not answer — unreachable, never a state change.
      return { kind: 'unreachable', url };
    }
    if (!response || !response.ok) return { kind: 'unreachable', url };

    let body;
    try {
      body = await response.json();
    } catch {
      // HANDLE: a body that will not parse is an unreachable box, same class as a transport error.
      return { kind: 'unreachable', url };
    }
    if (!body || typeof body !== 'object' || typeof body.state !== 'string') return { kind: 'unreachable', url };
    return { kind: 'answer', body, url };
  }

  // ONE box's state/row/notification publication. Returns `{ row, verdict }`: `row` is the
  // RemoteHealthRow appended (null for a steady state, and null when the target went away first), and
  // `verdict` is a FRESH fence read taken after the awaited local append — the append is a local write
  // that cannot be undone, but a revocation or a demotion that landed during that window must suppress
  // the PAGE that would follow it.
  //
  // Both ends of it are a SYNCHRONOUS current-target check in the same continuation as the effect they
  // guard — first before the state write, then again immediately before the PAGE. The caller's `fence`
  // (and the fetch before it) awaited caller code, and a helper hand-off must not be able to re-open an
  // admission gap: a target that just went away publishes nothing, not even in-memory state, and pages
  // nobody. `requestedUrl` binds the publication to the endpoint the body came from: a row re-pointed
  // in-flight is not the row this body describes.
  async function publishHealth(instanceId, body, at, fence, requestedUrl) {
    if (!isCurrentEndpoint(instanceId, requestedUrl)) return { row: null, verdict: 'skip' };
    // The box's owner-facing label through the ONE policy — its row's name, else a fixed word, never the id.
    const name = ownerNameOf({ ...(currentTargetRow(instanceId) || {}), instanceId });
    const rawState = body.state === 'degraded' ? 'degraded' : 'healthy';
    const pid = Number.isFinite(body.fseventsdPid) ? body.fseventsdPid : null;
    const footprintBytes = Number.isFinite(body.footprintBytes) ? body.footprintBytes : null;
    const reason = typeof body.reason === 'string' ? body.reason : null;
    const previous = states.get(instanceId) || null;
    const previousState = previous ? previous.state : null;

    if (rawState === 'degraded') {
      states.set(instanceId, { state: 'degraded', reason, footprintBytes, fseventsdPid: pid, at, reachable: true });
      // The steady state (already degraded, same box pid) does not append a transition row, but
      // it DOES re-page once every FLEET_REMIND_MS.
      if (previousState === 'degraded' && previous.fseventsdPid === pid) {
        return maybeRemind(instanceId, name, reason, footprintBytes, pid, at, previous, fence, requestedUrl);
      }
      // healthy OR unknown -> degraded is the page-worthy transition, and so is a NEW fseventsd pid
      // that is degraded again (the user restarted the daemon and it ran away a second time). Either
      // one starts a FRESH 24 h reminder count.
      degradedFacts.set(instanceId, { degradedSince: at, lastReminderAt: 0 });
      const row = {
        kind: 'remote-health', at, machineId: instanceId, machine: name, state: 'degraded', reason, footprintBytes, fseventsdPid: pid,
      };
      await appendRow(row);
      // The awaited window just ended: re-read the fence BEFORE the notification. A revocation or a
      // demotion in this window cannot un-append the row, but it must not page the human either.
      const verdict = await fence();
      // ...and the fence itself awaited caller code, so the page gets its OWN final synchronous
      // re-read (admission + row + the endpoint this body came from) in the same continuation as the
      // notification: a revocation or a re-point that lands in that lingering hand-off pages nobody.
      if (verdict === 'ok' && isCurrentEndpoint(instanceId, requestedUrl)) {
        maybeNotify(notifiedAt, notify, name, reason, footprintBytes, `${instanceId}:${pid}`, at);
      }
      return { row, verdict };
    }

    states.set(instanceId, { state: 'healthy', reason, footprintBytes, fseventsdPid: pid, at, reachable: true });
    // A healthy answer clears both reminder facts — a later degradation starts a fresh count.
    degradedFacts.delete(instanceId);
    // Only a transition OUT of degraded is a row; unknown -> healthy is a steady state.
    if (previousState !== 'degraded') return { row: null, verdict: 'ok' };
    const row = {
      kind: 'remote-health', at, machineId: instanceId, machine: name, state: 'healthy', reason, footprintBytes, fseventsdPid: pid,
    };
    await appendRow(row);
    // Nothing to notify for a recovery, but the fresh verdict still decides whether the round continues.
    return { row, verdict: await fence() };
  }

  // ONE round. Reads the live scope/machines holder at every step, and re-checks the CURRENT row,
  // admission and leadership immediately before each dispatch (inside `readMachine`, whose last check
  // is synchronous with the GET), again after each awaited response, and once more across each local
  // append — so a peer that withdraws mid-round is SKIPPED (its remaining peers still get their turn), a
  // lost local authority ENDS the round, and no stale row or page is published for a target that stopped
  // being admissible — including a row RE-POINTED while its response was outstanding, whose old
  // endpoint's body is never published as the new endpoint's health.
  async function runRound() {
    try {
      await rehydrated;
      const at = Number(now()) || 0;
      // Step 1: at most one round per FLEET_FSEVENTS_MIN_INTERVAL_MS. The stamp lands at the round's
      // start, so a leader check that throws still counts as the round (no hot loop).
      if (at - lastRoundAt < FLEET_FSEVENTS_MIN_INTERVAL_MS) return [];
      lastRoundAt = at;

      // Step 2: only the leader leads. A follower returns before ANY fetch.
      let leader = false;
      try {
        leader = !!(await isLeader());
      } catch (err) {
        // REPORT: a leader check that throws reads as "not the leader" for this round; the next one retries.
        console.warn(`[fleet-fsevents] leader check failed: ${toText(err && err.message) || toText(err)}`);
        leader = false;
      }
      if (!leader) return [];

      // Step 3: the scope (enabled, non-reach, url-bearing, not self, admitted) — resolved per round.
      const targets = currentTargets();

      const rows = [];
      // Sequential on purpose: the pool is small, and a deterministic order makes a round's request
      // count and sequence trivial to reason about (fleet-hub.js:591 has the same shape).
      for (const instanceId of targets) {
        // (1) The dispatch fence lives INSIDE `readMachine`, so the last scope check is in the same
        //     continuation as the GET: credentials are built from the CURRENT row, then the row, the
        //     admission and the role are re-read, then a synchronous check runs immediately before the
        //     request. A withdrawal or a re-point that landed in any of those windows is honoured.
        const answer = await readMachine(instanceId);
        if (answer.kind === 'stop') break;
        if (answer.kind === 'skip') continue;

        // (2) The awaited window just ended: re-check the CURRENT row/scope/role before ANY publication,
        //     and bind the answer to the endpoint it CAME FROM. A row re-pointed while the response was
        //     outstanding still admits this id, so nothing but the URL identity catches it — and the body
        //     belongs to the OLD endpoint, so it is not this row's health. SKIP, not STOP: the peers
        //     queued behind this one are unaffected.
        const verdict = await dispatchVerdict(instanceId);
        if (verdict === 'stop') break;
        if (verdict === 'skip') continue;
        if (answer.url && answer.url !== currentEndpointUrl(instanceId)) continue;

        if (answer.kind !== 'answer') {
          // FINAL SYNCHRONOUS re-read in the same continuation as the in-memory mark: the fence above
          // awaited caller code, and a revocation or a re-point landing in that hand-off must not
          // publish a stale `reachable:false` for a target that is no longer current (or whose body
          // came from an endpoint this row no longer owns).
          if (isCurrentEndpoint(instanceId, answer.url)) markUnreachable(instanceId);
          continue;
        }

        // (3) `publishHealth` takes its OWN fresh verdict across the append window and suppresses the
        //     page if the authority or the target went away while the row was being written, and it
        //     re-checks the current target synchronously before writing any state of its own.
        const published = await publishHealth(instanceId, answer.body, at, () => dispatchVerdict(instanceId), answer.url);
        if (published.row) rows.push(published.row);
        if (published.verdict === 'stop') break;
      }
      return rows;
    } catch (err) {
      // REPORT: a round never throws — a fault here is one missed round, and the next sweep retries.
      console.warn(`[fleet-fsevents] sweep failed: ${toText(err && err.message) || toText(err)}`);
      return [];
    }
  }

  /**
   * The watch's entry point. Refreshes the LIVE scope holder from THIS call (`machines`,
   * `selfInstanceId`, `ambientTargetIds`, `isAdmittedTarget`) and then runs — or JOINS — the one round
   * in flight, resolving with THAT round's rows. Joining is what keeps a hot tick from starting a
   * second loop, and because the holder is read live the joined round's REMAINING dispatches see the
   * newest scope rather than the first caller's closure. A round outside the cadence resolves `[]`.
   */
  function sweepOnce(args = {}) {
    const next = args && typeof args === 'object' ? args : {};
    // scope: EVERY invocation REPLACES all four inputs, and a caller that omits one contributes
    // NOTHING for it — an omitted scope is not "keep the previous grant". (Reading "which keys are
    // present" would let a bare `sweepOnce({ machines })` inherit the admission a previous call had
    // configured, which is exactly the stale-grant failure this scope exists to prevent.)
    live.machines = next.machines;
    live.selfInstanceId = next.selfInstanceId;
    live.ambientTargetIds = next.ambientTargetIds;
    live.isAdmittedTarget = next.isAdmittedTarget;
    if (activeRound) return activeRound;
    activeRound = runRound().finally(() => { activeRound = null; });
    return activeRound;
  }

  function snapshot() {
    const out = {};
    for (const [machineId, record] of states) out[machineId] = { ...record };
    return out;
  }

  return { sweepOnce, snapshot };
}

// ── the production entry ─────────────────────────────────────────────────────────────────────────
// One module singleton: the machine sweep fires often, and the watch owns in-memory state (last
// round, per-machine state, page dedupe) that must survive between ticks. Created on the first call
// with the caller's injected fetchImpl/peerHeadersFor/dataDir/env — NEVER with the scope getters, so
// the scope is re-read per call instead of being frozen into the singleton at construction.
let _singleton = null;

async function sweepAll({ db, fetchImpl, peerHeadersFor, dataDir, env, selfInstanceId, ambientTargetIds, isAdmittedTarget } = {}) {
  if (!_singleton) _singleton = createFleetFsEventsWatch({ fetchImpl, peerHeadersFor, dataDir, env });
  const machines = ((require('./machine-registry').listMachines({ db }) || {}).machines) || [];
  // The population scope rides EVERY call (a live getter in production), so an unconfigured runtime
  // does zero ambient work and a mid-round revocation is honoured by the remaining dispatches.
  return _singleton.sweepOnce({ machines, selfInstanceId, ambientTargetIds, isAdmittedTarget });
}

function _resetFleetFsEventsWatchForTests() {
  _singleton = null;
}

module.exports = {
  FLEET_FSEVENTS_MIN_INTERVAL_MS,
  FLEET_NOTIFY_MIN_GAP_MS,
  FLEET_REMIND_MS,
  FLEET_FSEVENTS_TIMEOUT_MS,
  REMEDY,
  createFleetFsEventsWatch,
  sweepAll,
  defaultReadLogTail,
  // The default transport, exported so a test can prove the
  // unconfigured dial path signs a pool-bearer dial (tests/peer-row-fetch-wiring.test.js).
  defaultPeerFetch,
  _resetFleetFsEventsWatchForTests,
};
